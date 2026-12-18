r"""Zips a built desktop edition for a release:

    python desktop/package.py --version 2.6.0 --edition full|viewer [--source-url https://github.com/<owner>/<repo>/tree/v2.6.0]

-> desktop/dist/VolumeGallery-<version>-<edition>-windows-x64.zip (from desktop/dist/<edition>/VolumeGallery, see
VolumeGallery.spec), with one top folder VolumeGallery\ that holds
VolumeGallery.exe, VolumeGallery_files\, README.txt and LICENSE.txt. Unzip it onto the disk; the program makes data\
and processing\ next to itself at its first start (or copy an existing data\ folder there).
"""
import argparse
import zipfile
from pathlib import Path

from _common import DESKTOP, REPO, log

PLACEHOLDER = "https://github.com/<owner>/volume-gallery"
EDITION_LINE = "Edition: <edition>"
EDITION_TEXT = {
    "full": "Edition: full. Imports volumes (TIFF stacks), meshes and point clouds, and edits and manages them.",
    "viewer": ("Edition: viewer. Shows the data on this disk and cannot change it: no imports, no editing, no\n"
               "         deleting. Saved views, animation paths, your own folders and exports (TIFF stacks, images,\n"
               "         PDF reports) still work."),
}


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--version", required=True)
    parser.add_argument("--edition", choices=sorted(EDITION_TEXT), required=True)
    parser.add_argument("--source-url", default=PLACEHOLDER)
    args = parser.parse_args()

    built = DESKTOP / "dist" / args.edition / "VolumeGallery"
    if not (built / "VolumeGallery.exe").exists():
        raise SystemExit(f"{built} has no VolumeGallery.exe: build it with PyInstaller first (see VolumeGallery.spec)")
    edition = (built / "VolumeGallery_files" / "edition.txt").read_text(encoding="ascii").strip()
    if edition != args.edition:
        raise SystemExit(f"{built} was built as the {edition} edition, not {args.edition}")
    version = args.version.removeprefix("v")
    target = DESKTOP / "dist" / f"VolumeGallery-{version}-{args.edition}-windows-x64.zip"
    readme = (DESKTOP / "README-disk.txt").read_text(encoding="utf-8").replace(PLACEHOLDER, args.source_url)
    readme = readme.replace(EDITION_LINE, EDITION_TEXT[args.edition], 1)
    readme = readme.replace("Volume Gallery - desktop edition", f"Volume Gallery {version} - desktop edition", 1)

    top = Path("VolumeGallery")
    with zipfile.ZipFile(target, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6, allowZip64=True) as zf:
        for path in sorted(built.rglob("*")):
            if path.is_file():
                zf.write(path, top / path.relative_to(built))
        zf.writestr(str(top / "README.txt"), readme.replace("\n", "\r\n"))
        zf.writestr(str(top / "LICENSE.txt"), (REPO / "LICENSE").read_text(encoding="utf-8").replace("\n", "\r\n"))
    log(f"{target} ({target.stat().st_size / 1e6:.0f} MB)")


if __name__ == "__main__":
    main()
