# Desktop edition (portable Windows build)

A folder with `VolumeGallery.exe` that runs from an external disk: double-click, and the gallery opens in its own Edge
or Chrome window. There's no Docker, no install and no password. Background and design choices are in
[desktop_packaging_research.md](desktop_packaging_research.md); the launcher is `backend/app/desktop.py`.

## Releases (GitHub Actions)

`.github/workflows/desktop-release.yml` builds it on a Windows runner:

* **Publish a release** (Releases → Draft a new release → choose or create a tag such as `v2.6.0` → Publish). The
  workflow builds that tag and attaches `VolumeGallery-2.6.0-windows-x64.zip` to the release (about 20–30 min).
  A *draft* does not trigger it.
* **Try a build without releasing**: Actions → *Desktop edition (Windows)* → Run workflow (any branch). The zip is
  kept as a workflow artifact for 14 days.

Each run builds the frontend, fetches the converters, runs PyInstaller, then runs `desktop/smoke_test.py` against
the built exe. That script checks that every library imports, that the converters run and that the frozen `-m`
child processes work. It also starts the server on a temporary folder, signs in and loads pages. A build that fails
any of this is not uploaded.

## Building on your own machine (Windows)

You need **Python 3.12**, **git**, **Node 20+** (with npm) and **[Bun](https://bun.sh)**:

```powershell
powershell -c "irm bun.sh/install.ps1 | iex"
```

All commands run from the repository root.

### 1. The frontend

```powershell
python desktop/build_frontend.py
```

This does what the Docker image's build stages do, with the versions and SHA-256 sums read from `backend/Dockerfile`:

1. Downloads kiln-render, applies `backend/kiln-patches`, runs its tests, builds it into
   `frontend/vendor/kiln-render/lib/`.
2. Runs `npm ci` and `npm run build` in `frontend/`, which writes `frontend/dist/`.
3. Adds the 3DHOP and Potree viewer libraries to `frontend/dist/vendor/`.

Downloads are cached in `desktop/.cache/`. Options:
* `--reuse-kiln` skips step 1 when kiln-render is already built (use it when only the frontend changed).
* `--skip-kiln-tests` skips kiln-render's own tests.

This step is also all you need for **local development** with the full frontend: `frontend/dist` is what
`uvicorn app.main:app` and `python -m app.desktop` serve. It works the same on Linux and macOS.

### 2. Converters and fonts

```powershell
python desktop/fetch_tools.py
```

This puts the official Windows builds of PotreeConverter 2.1.5 and Nexus v2025.05 (the versions the Docker image
compiles) into `desktop/build/tools/`, and the DejaVu fonts into `desktop/build/fonts/`. It also copies the
Microsoft C++ runtime DLLs next to each program, so they run on machines without the Visual C++ Redistributable.

### 3. Python packages (once, in a separate venv)

```powershell
python -m venv desktop/.venv-build
```

```powershell
desktop/.venv-build/Scripts/python -m pip install -r desktop/requirements-desktop.txt
```

### 4. The exe

```powershell
desktop/.venv-build/Scripts/pyinstaller desktop/VolumeGallery.spec --noconfirm --distpath desktop/dist --workpath desktop/build/pyinstaller
```

```powershell
python desktop/smoke_test.py desktop/dist/VolumeGallery/VolumeGallery.exe
```

```powershell
python desktop/package.py --version 2.6.0
```

The result is `desktop/dist/VolumeGallery/` (about 570 MB) and the zip next to it (about 220 MB).

## Preparing a disk

1. Format the disk as **NTFS**. Use exFAT only if it must also open on a Mac, and never FAT32 (4 GB file limit).
2. Unzip `VolumeGallery-<version>-windows-x64.zip` onto it. This gives `E:\VolumeGallery\VolumeGallery.exe`,
   `VolumeGallery_files\`, `README.txt` and `LICENSE.txt`.
3. Data: either start the exe once and import datasets, or copy an existing `data\` folder (a server's
   `VG_DATA_DIR`: `gallery.db`, `volumes\`, `meshes\`, ...) next to the exe. Its accounts are kept, and the desktop
   edition signs in as its first enabled admin.

## Running from source (no build)

```powershell
cd backend; python -m app.desktop --root C:\temp\vg-disk
```

* `--port N` picks the port (default 8765).
* `--no-browser` prints the sign-in address instead of opening a window.
* `--keep-running` keeps the server up after the window closes.
* `python -m app.selfcheck` checks the libraries and converters.

## Good to know

* Settings the viewer keeps in the browser (theme, layouts) belong to its address, port included. The program
  therefore always tries port 8765 first, and keeps one browser profile per disk in
  `%LOCALAPPDATA%\VolumeGallery\`, which also holds the viewer's brick cache.
* Logs go to `data\.desktop\desktop.log`. A start that fails shows a message box pointing there.
* The launch token in `data\.desktop\instance.json` signs anyone in. That's fine: whoever can read the disk can
  read `gallery.db` anyway. The server only answers on 127.0.0.1, and only to requests addressed to a loopback name.
* Not code-signed yet: antivirus programs may be suspicious of an unsigned new exe. Signing it (an OV certificate
  or Azure Trusted Signing) is the fix if that becomes a problem.
