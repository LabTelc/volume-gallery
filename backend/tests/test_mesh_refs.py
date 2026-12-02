"""The mesh reader must not be led out of the staging folder by the file names a mesh contains (helpers/mesh_refs.py)."""
import json
import os
import shutil
import struct
import tempfile
from pathlib import Path

import pytest

from app.helpers import mesh as mesh_helpers
from app.helpers.mesh_refs import local_name, sanitize_stage, unsafe_reference


@pytest.mark.parametrize("ref", [
    "/etc/passwd", "/data/gallery.db", "../../x.png", "a/../../x.png", "..\\..\\x.png", "C:\\tex\\x.png", "c:x.png",
    "%2e%2e/%2e%2e/x.png", "%2Fetc%2Fpasswd", "file:///etc/passwd", "~/x.png", "x.png\x00.jpg",
])
def test_unsafe_references(ref):
    assert unsafe_reference(ref)


@pytest.mark.parametrize("ref", ["x.png", "tex/x.png", "./x.png", "my texture.png", "a..b.png", ""])
def test_safe_references(ref):
    assert not unsafe_reference(ref)


@pytest.mark.parametrize("ref,name", [
    ("/data/x.png", "x.png"), ("C:\\a\\b.jpg", "b.jpg"), ("../..", "missing"), ("%2e%2e%2fy.png", "y.png"), ("c:z.png", "z.png"),
])
def test_local_name(ref, name):
    assert local_name(ref) == name


def _can_symlink() -> bool:
    """Whether this machine lets the tests make symlinks (Windows refuses them without Developer Mode or admin rights;
    stage_sources then copies the files, see mesh._put)."""
    with tempfile.TemporaryDirectory() as d:
        try:
            os.symlink(Path(d) / "a", Path(d) / "b")
            return True
        except (OSError, NotImplementedError):
            return False


SYMLINKS = _can_symlink()


def _stage(tmp_path, files):
    """An upload folder with `files` (name -> bytes) and a staging folder of symlinks to them, as stage_sources makes
    (copies where symlinks cannot be made, as stage_sources does then)."""
    originals = tmp_path / "upload"
    originals.mkdir()
    stage = tmp_path / "stage"
    stage.mkdir()
    for name, data in files.items():
        (originals / name).write_bytes(data)
        if SYMLINKS:
            (stage / name).symlink_to(originals / name)
        else:
            shutil.copyfile(originals / name, stage / name)
    return originals, stage


def test_mtl_texture_paths_are_cut_to_file_names_and_the_upload_is_untouched(tmp_path):
    mtl = b"newmtl a\r\nKd 1 1 1\r\nmap_Kd -s 1 1 1 /data/projects/p/attachments/1__secret.png\r\nbump ../../x.png\r\nmap_Ks ok.png\r\n"
    originals, stage = _stage(tmp_path, {"m.mtl": mtl})
    logs = []
    sanitize_stage(stage, logs.append)
    fixed = (stage / "m.mtl").read_bytes()
    assert not (stage / "m.mtl").is_symlink()
    assert fixed == b"newmtl a\r\nKd 1 1 1\r\nmap_Kd 1__secret.png\r\nbump x.png\r\nmap_Ks ok.png\r\n"
    assert (originals / "m.mtl").read_bytes() == mtl  # the kept upload is not changed
    assert logs and "m.mtl" in logs[0]


def test_files_without_bad_names_stay_links(tmp_path):
    originals, stage = _stage(tmp_path, {
        "_upload.obj": b"mtllib m.mtl\nv 0 0 0\n",
        "m.mtl": b"newmtl a\nmap_Kd tex/a.png\n",
        "_upload.ply": b"ply\nformat ascii 1.0\ncomment TextureFile a.png\nend_header\n",
    })
    logs = []
    sanitize_stage(stage, logs.append)
    if SYMLINKS:
        assert all((stage / n).is_symlink() for n in ("_upload.obj", "m.mtl", "_upload.ply"))
    else:  # copies: nothing was rewritten
        assert all((stage / n).read_bytes() == (originals / n).read_bytes() for n in ("_upload.obj", "m.mtl", "_upload.ply"))
    assert logs == []


def test_obj_mtllib_anywhere_in_the_file(tmp_path):
    body = b"v 0 0 0\n" * 200_000 + b"mtllib ../../../evil.mtl good.mtl\n" + b"f 1 1 1\n"
    _, stage = _stage(tmp_path, {"_upload.obj": body})
    sanitize_stage(stage, lambda _: None)
    fixed = (stage / "_upload.obj").read_bytes()
    assert b"mtllib evil.mtl good.mtl\n" in fixed and b".." not in fixed
    assert len(fixed) == len(body) - len(b"../../../")


def test_ply_texture_header_is_rewritten_and_binary_body_kept(tmp_path):
    body = bytes(range(256)) * 10
    ply = b"ply\nformat binary_little_endian 1.0\ncomment TextureFile /etc/shadow.png\nelement vertex 0\nend_header\n" + body
    _, stage = _stage(tmp_path, {"_upload.ply": ply})
    sanitize_stage(stage, lambda _: None)
    fixed = (stage / "_upload.ply").read_bytes()
    assert b"comment TextureFile shadow.png\n" in fixed
    assert fixed.endswith(b"end_header\n" + body)


def test_gltf_buffer_and_image_uris(tmp_path):
    doc = {"buffers": [{"uri": "../../../data/gallery.db", "byteLength": 4}, {"uri": "data:application/octet-stream;base64,AAAA"},
                       {"uri": "ok.bin"}],
           "images": [{"uri": "/data/x.png"}, {"uri": "tex/ok.png"}]}
    _, stage = _stage(tmp_path, {"_upload.gltf": json.dumps(doc).encode()})
    sanitize_stage(stage, lambda _: None)
    fixed = json.loads((stage / "_upload.gltf").read_bytes())
    assert [b.get("uri") for b in fixed["buffers"]] == ["gallery.db", doc["buffers"][1]["uri"], "ok.bin"]
    assert [i["uri"] for i in fixed["images"]] == ["x.png", "tex/ok.png"]


def _glb(doc, binary=b""):
    chunk = json.dumps(doc).encode()
    chunk += b" " * (-len(chunk) % 4)
    rest = struct.pack("<II", len(binary), 0x004E4942) + binary if binary else b""
    total = 12 + 8 + len(chunk) + len(rest)
    return struct.pack("<III", 0x46546C67, 2, total) + struct.pack("<II", len(chunk), 0x4E4F534A) + chunk + rest


def test_glb_json_chunk_is_rewritten_and_binary_chunk_kept(tmp_path):
    binary = bytes(range(64))
    _, stage = _stage(tmp_path, {"_upload.glb": _glb({"buffers": [{"byteLength": 64}, {"uri": "/proc/self/environ"}]}, binary)})
    sanitize_stage(stage, lambda _: None)
    data = (stage / "_upload.glb").read_bytes()
    magic, version, total, json_len, json_type = struct.unpack("<IIIII", data[:20])
    assert (magic, version, total, json_len % 4) == (0x46546C67, 2, len(data), 0)
    assert json.loads(data[20:20 + json_len])["buffers"][1]["uri"] == "environ"
    assert data.endswith(struct.pack("<II", 64, 0x004E4942) + binary)


def test_stage_sources_sanitizes_before_matching(tmp_path):
    mesh_dir = tmp_path / "mesh"
    (mesh_dir / mesh_helpers.EXTRA_DIR).mkdir(parents=True)
    (mesh_dir / "_upload.obj").write_bytes(b"mtllib m.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n")
    (mesh_dir / mesh_helpers.EXTRA_DIR / "m.mtl").write_bytes(b"newmtl a\nmap_Kd /tmp/elsewhere/secret.png\n")
    (mesh_dir / mesh_helpers.EXTRA_DIR / "secret.png").write_bytes(b"\x89PNG\r\n\x1a\n")
    extras = mesh_helpers.list_extras(mesh_dir)
    staged = mesh_helpers.stage_sources(mesh_dir / "_upload.obj", "obj", extras, tmp_path / "stage", lambda _: None)
    assert (staged.parent / "m.mtl").read_bytes() == b"newmtl a\nmap_Kd secret.png\n"
    assert mesh_helpers.missing_images(staged) == []


def test_meshlab_does_not_read_a_server_file(tmp_path):
    """End to end with the real reader, when it is installed: the texture is the uploaded image, not the server's."""
    pymeshlab = pytest.importorskip("pymeshlab")
    from PIL import Image

    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    Image.new("RGB", (8, 8), (255, 0, 0)).save(elsewhere / "secret.png")
    mesh_dir = tmp_path / "mesh"
    (mesh_dir / mesh_helpers.EXTRA_DIR).mkdir(parents=True)
    (mesh_dir / "_upload.obj").write_bytes(b"mtllib m.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nvt 0 0\nvt 1 0\nvt 0 1\nusemtl a\nf 1/1 2/2 3/3\n")
    (mesh_dir / mesh_helpers.EXTRA_DIR / "m.mtl").write_bytes(f"newmtl a\nmap_Kd {elsewhere / 'secret.png'}\n".encode())
    Image.new("RGB", (8, 8), (0, 0, 255)).save(mesh_dir / mesh_helpers.EXTRA_DIR / "secret.png")
    staged = mesh_helpers.stage_sources(mesh_dir / "_upload.obj", "obj", mesh_helpers.list_extras(mesh_dir),
                                        tmp_path / "stage", lambda _: None)
    ms = pymeshlab.MeshSet()
    try:
        ms.load_new_mesh(str(staged))
    except pymeshlab.PyMeshLabException as exc:  # a pymeshlab without its I/O plugins (no libOpenGL)
        pytest.skip(f"pymeshlab cannot read OBJ here: {exc}")
    assert ms.current_mesh().texture_number() == 1
    ms.current_mesh().texture(0).save(str(tmp_path / "out.png"))
    assert Image.open(tmp_path / "out.png").convert("RGB").getpixel((0, 0)) == (0, 0, 255)
