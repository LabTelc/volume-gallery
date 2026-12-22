# PyInstaller spec of the desktop edition. Build (from the repository root, Windows):
#
#   python desktop/build_frontend.py        -> frontend/dist
#   python desktop/fetch_tools.py           -> desktop/build/tools, desktop/build/fonts (the full edition only)
#   pyinstaller desktop/VolumeGallery.spec --noconfirm --distpath desktop/dist/full \
#       --workpath desktop/build/pyinstaller-full -- --edition full
#
# Editions (after the `--`; default full):
#   full    imports (volumes, meshes, point clouds), editing, the converters and pymeshlab
#   viewer  read-only (VG_READ_ONLY, app/read_only.py), shipped on a disk with its data: no converters, no pymeshlab
# Use a --distpath and --workpath per edition, as above.
#
# Result: <distpath>/VolumeGallery/ with VolumeGallery.exe and VolumeGallery_files/ (everything else). One folder,
# not one file: a one-file exe would unpack ~1 GB to %TEMP% at every start (see docs/desktop.md).
import argparse
import os
from pathlib import Path

from PyInstaller.utils.hooks import collect_all

_parser = argparse.ArgumentParser(prog="VolumeGallery.spec")
_parser.add_argument("--edition", choices=("full", "viewer"), default=os.environ.get("VG_BUILD_EDITION", "full"))
EDITION = _parser.parse_known_args()[0].edition
FULL = EDITION == "full"
print(f"VolumeGallery.spec: building the {EDITION} edition")

REPO = Path(SPECPATH).resolve().parent  # noqa: F821 (SPECPATH is given by PyInstaller)
BACKEND = REPO / "backend"
BUILD = REPO / "desktop" / "build"
FRONTEND = REPO / "frontend" / "dist"

for needed, how in ((FRONTEND / "index.html", "python desktop/build_frontend.py"),
                    (FRONTEND / "vendor" / "potree", "python desktop/build_frontend.py"),
                    (BUILD / "tools" / "nexus" / "nxsbuild.exe", "python desktop/fetch_tools.py"),
                    (BUILD / "fonts" / "DejaVuSans.ttf", "python desktop/fetch_tools.py")):
    if not FULL and "tools" in needed.parts:
        continue
    if not needed.exists():
        raise SystemExit(f"{needed} is missing: run `{how}` first")

# Every module of the app, found on disk (not by importing it: importing app.config creates data folders). Some are
# only ever imported by name: helpers/mesh_prep runs as `VolumeGallery.exe -m app.helpers.mesh_prep`.
hiddenimports = sorted(
    "app." + ".".join(p.relative_to(BACKEND / "app").with_suffix("").parts).removesuffix(".__init__")
    for p in (BACKEND / "app").rglob("*.py")
)
hiddenimports = ["app"] + [m for m in hiddenimports if m != "app.__init__"]
hiddenimports += [
    "uvicorn.logging", "uvicorn.loops.auto", "uvicorn.loops.asyncio", "uvicorn.protocols.http.auto",
    "uvicorn.protocols.http.h11_impl", "uvicorn.protocols.http.httptools_impl", "uvicorn.protocols.websockets.auto",
    "uvicorn.lifespan.on", "uvicorn.lifespan.off",
    "pystray._win32",
]

# The edition, read by the launcher (app/desktop.py, edition_of)
EDITION_DIR = BUILD / f"edition-{EDITION}"
EDITION_DIR.mkdir(parents=True, exist_ok=True)
(EDITION_DIR / "edition.txt").write_text(EDITION + "\n", encoding="ascii")

datas = [
    # Files the app reads next to its modules (helpers/filter_registry.json, ...)
    *((str(p), str(p.parent.relative_to(BACKEND))) for p in (BACKEND / "app").rglob("*")
      if p.is_file() and p.suffix not in (".py", ".pyc") and "__pycache__" not in p.parts),
    (str(FRONTEND), "frontend"),
    (str(REPO / "branding"), "branding"),
    (str(BUILD / "fonts"), "fonts"),            # the PDF of a report: both editions
    (str(EDITION_DIR / "edition.txt"), "."),
]
binaries = []
excludes = ["tkinter", "pytest", "IPython", "matplotlib"]
# The server's pore tools (backend/requirements-pores.txt), should they be installed where this is built
excludes += ["porespy", "numba", "llvmlite", "vtk", "vtkmodules", "pyvista", "pandas", "edt", "cc3d"]
if FULL:
    datas.append((str(BUILD / "tools"), "tools"))
    # pymeshlab carries its own Qt and MeshLab plugins, loaded at run time: take the whole package.
    for package in ("pymeshlab",):
        pkg_datas, pkg_binaries, pkg_hidden = collect_all(package)
        datas += pkg_datas
        binaries += pkg_binaries
        hiddenimports += pkg_hidden
else:
    excludes.append("pymeshlab")  # only mesh imports use it (helpers/mesh_prep.py, imported there lazily)

a = Analysis(  # noqa: F821
    [str(REPO / "desktop" / "launch.py")],
    pathex=[str(BACKEND)],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    excludes=excludes,
    noarchive=False,
)


# What the app never loads, left out of both editions (measured: about 130 MB of the full edition). Matched on the
# path inside VolumeGallery_files, with forward slashes.
_DROP_PREFIXES = (
    "frontend/vendor/libs/Cesium/",      # Potree's globe view: not used
    "frontend/vendor/libs/geopackage/",  # Potree's GeoPackage loader: not used
    "frontend/vendor/libs/sql.js/",      # (only the GeoPackage loader needs it)
    "pymeshlab/tests/",
    "pymeshlab/translations/",           # the MeshLab GUI's languages
)
_DROP_FILES = {
    "pymeshlab/embree4.dll",              # 35 MB, only for the ray-tracing filters (filter_embree): not used
    "pymeshlab/lib/plugins/filter_embree.dll",
    "pymeshlab/opengl32sw.dll",           # 20 MB software OpenGL: pymeshlab converts files, it draws nothing
}


def _norm(dest: str) -> str:
    return dest.replace("\\", "/")


def _keep(dest: str) -> bool:
    if dest.endswith(".js.map"):                               # source maps: only for debugging in a browser
        return False
    if dest.startswith("pymeshlab/") and dest.endswith(".lib"):  # import libraries: only for compiling against it
        return False
    return dest not in _DROP_FILES and not dest.startswith(_DROP_PREFIXES)


# pymeshlab's Qt DLLs end up twice: in pymeshlab/ (where pmeshlab.pyd loads them from) and at the top level, where
# nothing loads them. Only these names are deduplicated (not, say, the VC++ runtime, which Python itself needs).
_QT_LIKE = ("qt5", "libglesv2", "libegl")


def _prune(toc):
    kept = [e for e in toc if _keep(_norm(e[0]))]
    beside = {_norm(e[0])[len("pymeshlab/"):].lower() for e in kept
              if _norm(e[0]).startswith("pymeshlab/") and _norm(e[0]).count("/") == 1}
    return [e for e in kept
            if not ("/" not in _norm(e[0]) and e[0].lower() in beside and e[0].lower().startswith(_QT_LIKE))]


a.datas = _prune(a.datas)
a.binaries = _prune(a.binaries)
pyz = PYZ(a.pure)  # noqa: F821

exe = EXE(  # noqa: F821
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="VolumeGallery",
    icon=str(REPO / "frontend" / "favicon.ico"),
    console=False,                       # no console window: the log is data\.desktop\desktop.log
    contents_directory="VolumeGallery_files",
    upx=False,                           # UPX-packed DLLs are a classic antivirus false positive
)
coll = COLLECT(  # noqa: F821
    exe,
    a.binaries,
    a.datas,
    name="VolumeGallery",
    upx=False,
)
