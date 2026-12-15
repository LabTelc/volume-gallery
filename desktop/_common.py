"""Helpers shared by the desktop build scripts (build_frontend.py, fetch_tools.py)."""
import hashlib
import os
import re
import shutil
import subprocess
import sys
import urllib.request
import zipfile
from pathlib import Path
from typing import List, Optional

REPO = Path(__file__).resolve().parents[1]
DESKTOP = REPO / "desktop"
CACHE = DESKTOP / ".cache"          # downloads (kept between runs: checked against their SHA-256 each time)
DOCKERFILE = REPO / "backend" / "Dockerfile"


def log(message: str) -> None:
    print(f"==> {message}", flush=True)


def run(cmd: List[str], cwd: Optional[Path] = None, env: Optional[dict] = None) -> None:
    log(" ".join(cmd) + (f"   (in {cwd})" if cwd else ""))
    # shell=True on Windows only so that npm / bun (.cmd shims) are found; the arguments are ours, not input.
    subprocess.run(cmd, cwd=cwd, check=True, shell=sys.platform == "win32",
                   env={**os.environ, **env} if env else None)


def sha256_of(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        for block in iter(lambda: fh.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def download(url: str, sha256: str, name: Optional[str] = None) -> Path:
    """Downloads `url` into the cache (once) and checks it against `sha256`. A file that does not match is refused."""
    CACHE.mkdir(parents=True, exist_ok=True)
    target = CACHE / (name or url.rsplit("/", 1)[-1])
    if not target.exists() or sha256_of(target) != sha256:
        log(f"download {url}")
        partial = target.with_suffix(target.suffix + ".part")
        with urllib.request.urlopen(url, timeout=120) as resp, open(partial, "wb") as out:
            shutil.copyfileobj(resp, out, 1 << 20)
        got = sha256_of(partial)
        if got != sha256:
            partial.unlink()
            raise SystemExit(f"SHA-256 mismatch for {url}\n  expected {sha256}\n  got      {got}")
        partial.replace(target)
    return target


def extract(archive: Path, dest: Path) -> Path:
    """Unzips into a fresh `dest` (anything there before is removed). Refuses entries that would land outside it."""
    if dest.exists():
        shutil.rmtree(dest)
    dest.mkdir(parents=True)
    root = dest.resolve()
    with zipfile.ZipFile(archive) as zf:
        for member in zf.namelist():
            if not (root / member).resolve().is_relative_to(root):
                raise SystemExit(f"{archive.name}: unsafe path in archive: {member}")
        zf.extractall(dest)
    return dest


def single_child(folder: Path) -> Path:
    """The one top-level folder most release archives have (else the folder itself)."""
    children = [c for c in folder.iterdir()]
    return children[0] if len(children) == 1 and children[0].is_dir() else folder


def copy_tree(src: Path, dst: Path) -> None:
    if dst.exists():
        shutil.rmtree(dst)
    shutil.copytree(src, dst)


def dockerfile_value(pattern: str, what: str) -> str:
    """A pinned version / hash read from backend/Dockerfile, so the desktop build and the image cannot drift apart."""
    match = re.search(pattern, DOCKERFILE.read_text(encoding="utf-8"))
    if not match:
        raise SystemExit(f"Could not find {what} in {DOCKERFILE} (pattern {pattern!r}): update desktop/_common.py")
    return match.group(1)
