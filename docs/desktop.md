# Desktop edition (portable Windows build)

A folder with `VolumeGallery.exe` that runs from an external disk: double-click, and the gallery opens in its own Edge
or Chrome window. There's no Docker, no install and no password. The launcher is `backend/app/desktop.py`.

## Two editions

| Edition | For | What it does | Size (folder / zip) |
|---|---|---|---|
| **full** | you, preparing disks | imports volumes, meshes and point clouds; editing, reports, deleting; ships pymeshlab and the converters | 321 MB / 144 MB |
| **viewer** | the client, on the disk with the data | read-only: browse and view everything, saved views and paths, own folders, exports (TIFF stacks, images, PDF reports); no imports, editing or deleting | 232 MB / 107 MB |

Both read the same `data\` folder, so a disk prepared with the full edition opens unchanged in the viewer. A typical
delivery: import and arrange the data with the full edition, then unzip the viewer onto the client's disk next to
that `data\` folder (replacing the full edition's `VolumeGallery\` program files, or in place of them).

The viewer sets `VG_READ_ONLY=1` (`backend/app/read_only.py`). The server then refuses every change except a short
list of personal ones (saved views and paths, own folders, exports, signing out), so a new endpoint is refused until
it is listed there. The pages treat the local user as a reader, which hides every editing control. The edition is
baked into the build (`VolumeGallery_files\edition.txt`); from source it is `full` unless `--edition viewer` is given.

## Releases (GitHub Actions)

`.github/workflows/desktop-release.yml` builds it on a Windows runner:

* **Publish a release** (Releases → Draft a new release → choose or create a tag such as `v2.6.0` → Publish). The
  workflow builds that tag and attaches `VolumeGallery-2.6.0-full-windows-x64.zip` and
  `VolumeGallery-2.6.0-viewer-windows-x64.zip` to the release (about 30–45 min).
  A *draft* does not trigger it.
* **Try a build without releasing**: Actions → *Desktop edition (Windows)* → Run workflow (any branch). The zips are
  kept as workflow artifacts for 14 days. (The *Run workflow* button appears once the workflow file is on `main`.)

Each run builds the frontend, fetches the converters, runs PyInstaller once per edition, then runs
`desktop/smoke_test.py` against each exe. That script checks that every library imports, that the converters run and
that the frozen `-m` child processes work. It starts the server on a temporary folder, signs in and loads pages. For
the full edition it then imports a small volume, a textured mesh and a point cloud and waits until each is ready; for
the viewer it checks that changes are refused. A build that fails any of this is not uploaded.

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
Microsoft C++ runtime DLLs next to each program, so they run on machines without the Visual C++ Redistributable,
and leaves out what the conversions never use (PotreeConverter's demo page, Nexus' viewer and OpenGL libraries).
The viewer edition needs only the fonts, but the step is the same.

### 3. Python packages (once, in a separate venv)

```powershell
python -m venv desktop/.venv-build
```

```powershell
desktop/.venv-build/Scripts/python -m pip install -r desktop/requirements-desktop.txt
```

### 4. The exe (once per edition)

```powershell
desktop/.venv-build/Scripts/pyinstaller desktop/VolumeGallery.spec --noconfirm --distpath desktop/dist/full --workpath desktop/build/pyinstaller-full -- --edition full
```

```powershell
desktop/.venv-build/Scripts/pyinstaller desktop/VolumeGallery.spec --noconfirm --distpath desktop/dist/viewer --workpath desktop/build/pyinstaller-viewer -- --edition viewer
```

```powershell
python desktop/smoke_test.py desktop/dist/full/VolumeGallery/VolumeGallery.exe
```

```powershell
python desktop/smoke_test.py desktop/dist/viewer/VolumeGallery/VolumeGallery.exe
```

```powershell
python desktop/package.py --version 2.6.0 --edition full
```

```powershell
python desktop/package.py --version 2.6.0 --edition viewer
```

The results are `desktop/dist/<edition>/VolumeGallery/` and the zips in `desktop/dist/` (sizes in the table above).
The spec leaves out what the app never loads in either edition: source maps, Potree's globe and GeoPackage
libraries, MeshLab's ray-tracing filter (embree), software OpenGL, import libraries, tests and translations, and a
second copy of pymeshlab's Qt DLLs.

## Preparing a disk

1. Format the disk as **NTFS**. Use exFAT only if it must also open on a Mac, and never FAT32 (4 GB file limit).
2. Unzip `VolumeGallery-<version>-full-windows-x64.zip` onto it. This gives `E:\VolumeGallery\VolumeGallery.exe`,
   `VolumeGallery_files\`, `README.txt` and `LICENSE.txt`.
3. Data: either start the exe once and import datasets, or copy an existing `data\` folder (a server's
   `VG_DATA_DIR`: `gallery.db`, `volumes\`, `meshes\`, ...) next to the exe. Its accounts are kept, and the desktop
   edition signs in as its first enabled admin.
4. For a client: close the program, delete `VolumeGallery.exe`, `VolumeGallery_files\` and `README.txt`, and unzip
   `VolumeGallery-<version>-viewer-windows-x64.zip` in their place (keep `data\`). You can empty `processing\` too.

## Running from source (no build)

```powershell
cd backend; python -m app.desktop --root C:\temp\vg-disk
```

* `--port N` picks the port (default 8765).
* `--no-browser` prints the sign-in address instead of opening a window.
* `--keep-running` keeps the server up after the window closes.
* `--edition viewer` runs it as the read-only viewer.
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
