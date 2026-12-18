"""Fetches the Windows programs and fonts the desktop edition ships, into desktop/build/ (the PyInstaller spec takes
them from there):

    python desktop/fetch_tools.py

 - PotreeConverter (point clouds) -> desktop/build/tools/PotreeConverter/
 - Nexus nxsbuild / nxscompress (meshes; Qt 5, with the JPEG image plugin) -> desktop/build/tools/nexus/
 - DejaVu fonts (the report PDF's default family) -> desktop/build/fonts/

These are the projects' own Windows release builds, of the same versions the Docker image builds from source. Our
nexus patch (backend/nexus-patches) only changes the Linux/macOS code path (#ifndef WIN32), and the Dockerfile's
PotreeConverter edits fix GCC-only build errors, so the official Windows binaries match the image. Keep the versions in
step with backend/Dockerfile when bumping them.

The Microsoft C++ runtime DLLs are copied next to each program (app-local deployment), so a client machine without
the Visual C++ Redistributable can run them. They are taken from this machine's System32 (on GitHub's Windows runners
the redistributable is installed).
"""
import shutil
import sys
from pathlib import Path

from _common import CACHE, DESKTOP, copy_tree, download, extract, log, single_child

BUILD = DESKTOP / "build"

POTREE_CONVERTER = (
    "https://github.com/potree/PotreeConverter/releases/download/2.1.5/PotreeConverter_2.1.5_x64_windows.zip",
    "a05bc3a936e41705649dc41b9ae4300ee5273ed23a3f1845e94690ca142e6248",
)
NEXUS = (
    "https://github.com/cnr-isti-vclab/nexus/releases/download/v2025.05/nexus-windows-x86_64.zip",
    "6a90423c7bf6ee5c6cbdb581c70846a79d0a05fd7225a2e458ba43fc0053aa6f",
)
DEJAVU = (
    "https://github.com/dejavu-fonts/dejavu-fonts/releases/download/version_2_37/dejavu-fonts-ttf-2.37.zip",
    "7576310b219e04159d35ff61dd4a4ec4cdba4f35c00e002a136f00e96a908b0a",
)
# What nexus' portable folder has that the server never uses: the viewer GUI and its installer, and the OpenGL
# libraries (software OpenGL, ANGLE) that only drawing needs. nxsbuild and nxscompress only convert files; tested
# without them on a textured OBJ (build and CORTO compression).
NEXUS_UNUSED = ("nxsview.exe", "nxsedit.exe", "vc_redist.x64.exe", "translations",
                "opengl32sw.dll", "d3dcompiler_47.dll", "libGLESv2.dll", "libEGL.dll")
# PotreeConverter's demo page (copied only with --generate-page, which the app does not use): 48 MB.
POTREE_UNUSED = ("resources",)


def remove(folder: Path, names) -> None:
    for name in names:
        path = folder / name
        if path.is_dir():
            shutil.rmtree(path)
        elif path.exists():
            path.unlink()
VC_RUNTIME = ("vcruntime140.dll", "vcruntime140_1.dll", "msvcp140.dll", "msvcp140_1.dll", "msvcp140_2.dll",
              "concrt140.dll")


def copy_vc_runtime(folder: Path) -> None:
    system32 = Path(r"C:\Windows\System32")
    copied = []
    for name in VC_RUNTIME:
        src = system32 / name
        if src.is_file() and not (folder / name).exists():
            shutil.copy2(src, folder / name)
            copied.append(name)
    if copied:
        log(f"C++ runtime -> {folder.name}: {', '.join(copied)}")
    elif sys.platform == "win32":
        log(f"WARNING: no C++ runtime DLLs found in {system32}")


def require(folder: Path, *names: str) -> None:
    missing = [n for n in names if not (folder / n).exists()]
    if missing:
        raise SystemExit(f"{folder}: missing {missing} (has the release archive changed?)")


def fetch_potree_converter(tools: Path) -> None:
    src = single_child(extract(download(*POTREE_CONVERTER), CACHE / "potreeconverter"))
    dst = tools / "PotreeConverter"
    copy_tree(src, dst)
    require(dst, "PotreeConverter.exe", "resources", "laszip.dll")
    remove(dst, POTREE_UNUSED)
    copy_vc_runtime(dst)
    log(f"PotreeConverter -> {dst}")


def fetch_nexus(tools: Path) -> None:
    src = single_child(extract(download(*NEXUS), CACHE / "nexus"))
    dst = tools / "nexus"
    copy_tree(src, dst)
    remove(dst, NEXUS_UNUSED)
    # (imageformats/qjpeg.dll: nxsbuild writes every texture as JPEG; Qt finds the plugin folders next to the exe)
    require(dst, "nxsbuild.exe", "nxscompress.exe", "Qt5Core.dll", "Qt5Gui.dll", "imageformats/qjpeg.dll")
    copy_vc_runtime(dst)
    log(f"Nexus -> {dst}")


def fetch_fonts(fonts: Path) -> None:
    src = single_child(extract(download(*DEJAVU), CACHE / "dejavu"))
    if fonts.exists():
        shutil.rmtree(fonts)
    fonts.mkdir(parents=True)
    for ttf in (src / "ttf").glob("*.ttf"):
        shutil.copy2(ttf, fonts / ttf.name)
    shutil.copy2(src / "LICENSE", fonts / "LICENSE-DejaVu.txt")
    require(fonts, "DejaVuSans.ttf", "DejaVuSans-Bold.ttf", "DejaVuSans-Oblique.ttf", "DejaVuSans-BoldOblique.ttf")
    log(f"DejaVu fonts -> {fonts}")


def main() -> None:
    tools = BUILD / "tools"
    tools.mkdir(parents=True, exist_ok=True)
    fetch_potree_converter(tools)
    fetch_nexus(tools)
    fetch_fonts(BUILD / "fonts")


if __name__ == "__main__":
    main()
