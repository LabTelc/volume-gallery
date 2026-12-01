"""Keeps the mesh reader inside the folder a mesh was staged in.

A mesh can name other files: an OBJ its .mtl (`mtllib`), an .mtl its texture images (`map_Kd`, `bump`, ...), a PLY
its texture (`comment TextureFile`), a glTF / GLB its buffers and images (`uri`). MeshLab opens whatever is named,
so a name such as `/data/gallery.db`, `../../../etc/passwd` or `C:\\x.png` would make the conversion read a file of
the server and put its bytes into the mesh that every viewer downloads (an image as the texture, any file as the
vertices of a glTF buffer).

sanitize_stage() runs on the staging folder before the reader starts. Every reference that could leave the folder
(absolute, a drive letter or URL scheme, a `..` segment, also after %-decoding) is replaced by its bare file name, so
the reader looks next to the mesh, where the files that were uploaded with it are (see mesh.stage_sources). The
staged files are symlinks to the upload kept in the data folder: a file that needs a change is replaced by a fixed
copy, the link (and the original upload) are left alone. Files without such references are not touched or copied.
"""
import json
import re
import shutil
import struct
from pathlib import Path
from typing import Callable, List, Optional, Tuple
from urllib.parse import unquote

_SCHEME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")
_OBJ_MTLLIB_RE = re.compile(rb"^(\s*mtllib\s+)(.+?)(\s*)$", re.IGNORECASE)
_PLY_TEXTURE_RE = re.compile(rb"^(\s*comment\s+TextureFile\s+)(.+?)(\s*)$", re.IGNORECASE)
_MAX_PLY_HEADER = 1 << 20      # a PLY header is a few hundred bytes; this is a generous bound
_MAX_TEXT_SIDECAR = 64 << 20   # .mtl / .gltf files are small; anything bigger is not read whole
_GLB_MAGIC = 0x46546C67        # "glTF"
_GLB_JSON = 0x4E4F534A         # "JSON"


def unsafe_reference(ref: str) -> bool:
    """True when a file name taken from a mesh could point outside the folder the mesh is in."""
    raw = (ref or "").strip().strip('"').strip("'")
    if not raw:
        return False
    for candidate in (raw, unquote(raw)):
        c = candidate.replace("\\", "/")
        if "\x00" in c or c.startswith(("/", "~")) or _SCHEME_RE.match(c):
            return True
        if ".." in c.split("/"):
            return True
    return False


def local_name(ref: str) -> str:
    """The bare file name a reference is reduced to (never empty, "." or "..")."""
    raw = (ref or "").strip().strip('"').strip("'")
    name = unquote(raw).replace("\\", "/").rsplit("/", 1)[-1].replace("\x00", "")
    name = re.sub(r"^[A-Za-z]:", "", name)  # "C:x.png"
    return name if name not in ("", ".", "..") else "missing"


# ------------------------------------------------------------------------------------------- rewriting

def _replace_with(path: Path, write: Callable[[object], None]) -> None:
    """Writes a new file at `path` with `write(out)`. The staged path is usually a symlink to the original upload:
    the link is removed first, so the original is never written to."""
    tmp = path.with_name(path.name + ".sanitized")
    with open(tmp, "wb") as out:
        write(out)
    path.unlink(missing_ok=True)
    tmp.replace(path)


def _fix_lines(path: Path, pattern: re.Pattern, limit: Optional[int] = None) -> List[str]:
    """For OBJ `mtllib` lines: scans the whole file (a line may come anywhere); rewrites only when one is unsafe."""
    bad: List[str] = []
    with open(path, "rb") as f:
        for line in f:
            m = pattern.match(line.rstrip(b"\r\n"))
            if m and any(unsafe_reference(t) for t in m.group(2).decode("utf-8", "replace").split()):
                bad.append(m.group(2).decode("utf-8", "replace"))
    if not bad:
        return []

    def write(out) -> None:
        with open(path, "rb") as f:
            for line in f:
                body = line.rstrip(b"\r\n")
                end = line[len(body):]
                m = pattern.match(body)
                if m:
                    names = [local_name(t) for t in m.group(2).decode("utf-8", "replace").split()]
                    body = m.group(1) + " ".join(names).encode("utf-8") + m.group(3)
                out.write(body + end)

    _replace_with(path, write)
    return bad


def _fix_mtl(path: Path) -> List[str]:
    """Any statement of a material library whose arguments name a file outside the folder keeps only the bare name
    of its last argument (texture options before it are dropped: the reader would otherwise see the full path)."""
    if path.stat().st_size > _MAX_TEXT_SIDECAR:
        raise ValueError(f"{path.name} is too large for a material library")
    lines = path.read_bytes().decode("utf-8", "replace").splitlines(keepends=True)
    bad: List[str] = []
    out_lines = []
    for line in lines:
        body = line.rstrip("\r\n")
        end = line[len(body):]
        parts = body.split()
        if parts and not parts[0].startswith("#") and len(parts) > 1 and any(unsafe_reference(t) for t in parts[1:]):
            bad.append(" ".join(parts[1:]))
            indent = body[: len(body) - len(body.lstrip())]
            body = f"{indent}{parts[0]} {local_name(parts[-1])}"
        out_lines.append(body + end)
    if bad:
        data = "".join(out_lines).encode("utf-8")
        _replace_with(path, lambda out: out.write(data))
    return bad


def _ply_header(path: Path) -> Tuple[bytes, int]:
    """(header bytes up to and including the `end_header` line, its length)."""
    with open(path, "rb") as f:
        head = f.read(_MAX_PLY_HEADER)
    m = re.search(rb"end_header[^\n]*\n", head)
    if not m:
        return head, -1
    return head[: m.end()], m.end()


def _fix_ply(path: Path) -> List[str]:
    header, size = _ply_header(path)
    if size < 0:
        return []  # not a PLY the reader will accept anyway
    bad: List[str] = []
    new_lines = []
    for line in header.splitlines(keepends=True):
        body = line.rstrip(b"\r\n")
        end = line[len(body):]
        m = _PLY_TEXTURE_RE.match(body)
        if m and unsafe_reference(m.group(2).decode("utf-8", "replace")):
            ref = m.group(2).decode("utf-8", "replace")
            bad.append(ref)
            body = m.group(1) + local_name(ref).encode("utf-8") + m.group(3)
        new_lines.append(body + end)
    if not bad:
        return []
    new_header = b"".join(new_lines)

    def write(out) -> None:
        out.write(new_header)
        with open(path, "rb") as f:
            f.seek(size)
            shutil.copyfileobj(f, out, 8 << 20)

    _replace_with(path, write)
    return bad


def _fix_gltf_doc(doc) -> List[str]:
    bad: List[str] = []
    if not isinstance(doc, dict):
        return bad
    for key in ("buffers", "images"):
        items = doc.get(key)
        if not isinstance(items, list):
            continue
        for item in items:
            uri = item.get("uri") if isinstance(item, dict) else None
            if isinstance(uri, str) and not uri.startswith("data:") and unsafe_reference(uri):
                bad.append(uri)
                item["uri"] = local_name(uri)
    return bad


def _fix_gltf(path: Path) -> List[str]:
    if path.stat().st_size > _MAX_TEXT_SIDECAR:
        raise ValueError(f"{path.name} is too large for a glTF file (use .glb for embedded data)")
    try:
        doc = json.loads(path.read_bytes().decode("utf-8-sig"))
    except ValueError:
        return []  # the reader will refuse it
    bad = _fix_gltf_doc(doc)
    if bad:
        data = json.dumps(doc).encode("utf-8")
        _replace_with(path, lambda out: out.write(data))
    return bad


def _fix_glb(path: Path) -> List[str]:
    with open(path, "rb") as f:
        head = f.read(20)
        if len(head) < 20:
            return []
        magic, version, _total, json_len, json_type = struct.unpack("<IIIII", head)
        if magic != _GLB_MAGIC or json_type != _GLB_JSON or json_len > _MAX_TEXT_SIDECAR:
            return []
        try:
            doc = json.loads(f.read(json_len).decode("utf-8"))
        except ValueError:
            return []
    bad = _fix_gltf_doc(doc)
    if not bad:
        return []
    chunk = json.dumps(doc).encode("utf-8")
    chunk += b" " * (-len(chunk) % 4)  # JSON chunks are padded with spaces to 4 bytes
    rest_at = 20 + json_len
    rest_len = path.stat().st_size - rest_at
    total = 12 + 8 + len(chunk) + rest_len

    def write(out) -> None:
        out.write(struct.pack("<III", _GLB_MAGIC, version, total))
        out.write(struct.pack("<II", len(chunk), _GLB_JSON))
        out.write(chunk)
        with open(path, "rb") as f:
            f.seek(rest_at)
            shutil.copyfileobj(f, out, 8 << 20)

    _replace_with(path, write)
    return bad


_FIXERS = {
    ".obj": lambda p: _fix_lines(p, _OBJ_MTLLIB_RE),
    ".mtl": _fix_mtl,
    ".ply": _fix_ply,
    ".gltf": _fix_gltf,
    ".glb": _fix_glb,
}


def sanitize_stage(stage: Path, log: Callable[[str], None]) -> None:
    """Rewrites, in every file of the staging folder that can name other files, the names that point outside it."""
    for path in sorted(stage.iterdir()):
        fixer = _FIXERS.get(path.suffix.lower())
        if fixer is None or not path.is_file():
            continue
        bad = fixer(path)
        if bad:
            shown = ", ".join(repr(b) for b in bad[:3]) + (" ..." if len(bad) > 3 else "")
            log(f"{path.name} names files outside the upload ({shown}): only their file names are used")
