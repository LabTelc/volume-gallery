# PyInstaller spec of the desktop edition. Build (from the repository root, Windows):
#
#   python desktop/build_frontend.py        -> frontend/dist
#   python desktop/fetch_tools.py           -> desktop/build/tools, desktop/build/fonts
#   pyinstaller desktop/VolumeGallery.spec --noconfirm --distpath desktop/dist --workpath desktop/build/pyinstaller
#
# Result: desktop/dist/VolumeGallery/ with VolumeGallery.exe and VolumeGallery_files/ (everything else). One folder,
# not one file: a one-file exe would unpack ~1 GB to %TEMP% at every start (see docs/desktop_packaging_research.md).
from pathlib import Path

from PyInstaller.utils.hooks import collect_all

REPO = Path(SPECPATH).resolve().parent  # noqa: F821 (SPECPATH is given by PyInstaller)
BACKEND = REPO / "backend"
BUILD = REPO / "desktop" / "build"
FRONTEND = REPO / "frontend" / "dist"

for needed, how in ((FRONTEND / "index.html", "python desktop/build_frontend.py"),
                    (FRONTEND / "vendor" / "potree", "python desktop/build_frontend.py"),
                    (BUILD / "tools" / "nexus" / "nxsbuild.exe", "python desktop/fetch_tools.py"),
                    (BUILD / "fonts" / "DejaVuSans.ttf", "python desktop/fetch_tools.py")):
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

datas = [
    # Files the app reads next to its modules (helpers/filter_registry.json, ...)
    *((str(p), str(p.parent.relative_to(BACKEND))) for p in (BACKEND / "app").rglob("*")
      if p.is_file() and p.suffix not in (".py", ".pyc") and "__pycache__" not in p.parts),
    (str(FRONTEND), "frontend"),
    (str(REPO / "branding"), "branding"),
    (str(BUILD / "tools"), "tools"),
    (str(BUILD / "fonts"), "fonts"),
]
binaries = []
# pymeshlab carries its own Qt and MeshLab plugins, loaded at run time: take the whole package.
for package in ("pymeshlab",):
    pkg_datas, pkg_binaries, pkg_hidden = collect_all(package)
    datas += pkg_datas
    binaries += pkg_binaries
    hiddenimports += pkg_hidden

a = Analysis(  # noqa: F821
    [str(REPO / "desktop" / "launch.py")],
    pathex=[str(BACKEND)],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    excludes=["tkinter", "pytest", "IPython", "matplotlib"],
    noarchive=False,
)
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
