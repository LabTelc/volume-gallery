r"""Desktop edition: double-click, and the gallery opens in a browser window. See docs/desktop.md.

Run from source:  python -m app.desktop [--root FOLDER] [--port N] [--no-browser] [--keep-running]   (in backend/)
Frozen (PyInstaller): VolumeGallery.exe, with this layout next to it:

    VolumeGallery.exe
    <bundle>\            Python, packages, frontend\, branding\, tools\, fonts\  (PyInstaller's contents_directory)
    data\                the gallery: gallery.db, volumes\, meshes\, ...   (made on first start)
    processing\          scratch space for imports

What it does:
 - points the app at those folders and turns on its desktop mode (config.py: VG_DESKTOP), BEFORE importing it (the app
   reads its settings and creates its folders at import time);
 - keeps the secret key in <data>/.desktop/secret_key, so sign-ins survive a restart;
 - allows one running copy per data folder (a lock file); a second double-click only opens another window;
 - serves on 127.0.0.1 only, on a fixed port when it is free (the browser keeps settings per origin, port included);
 - opens Edge (else Chrome) as an app window with its own profile in %LOCALAPPDATA%, signed in through a one-time-per-
   launch token (desktop_auth.py); without either it falls back to the default browser;
 - quits when that window is closed (unless a conversion is still running: then when it ends), or from the tray icon.

Frozen builds also arrive here for `VolumeGallery.exe -m <module> ...`: helpers/mesh.py runs MeshLab in a child process
as `sys.executable -m app.helpers.mesh_prep`, and in a frozen build sys.executable is this exe.
"""
import argparse
import hashlib
import json
import multiprocessing
import os
import runpy
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import webbrowser
from pathlib import Path
from typing import List, Optional

APP_NAME = "VolumeGallery"
DEFAULT_PORT = 8765
_HANDOFF_SECONDS = 5.0  # a browser process that ends sooner handed the window to one already running


def _frozen() -> bool:
    return bool(getattr(sys, "frozen", False))


def _log(message: str) -> None:
    print(f"[desktop] {message}", flush=True)


# --------------------------------------------------------------------------------------------- frozen `-m` children

def run_module_if_asked(argv: List[str]) -> bool:
    """`<exe> -m package.module args...`: runs that module as __main__ (what `python -m` does) and returns True."""
    if _frozen() and len(argv) >= 3 and argv[1] == "-m":
        # A windowed build starts with sys.stdout/stderr = None even when the parent gave it pipes (helpers/mesh.py
        # reads the child's progress from stdout): attach them to the handles it was given, where there are any.
        for name, fd in (("stdout", 1), ("stderr", 2)):
            if getattr(sys, name) is None:
                try:
                    setattr(sys, name, open(fd, "w", encoding="utf-8", errors="replace", buffering=1, closefd=False))
                except OSError:
                    setattr(sys, name, open(os.devnull, "w"))
        sys.argv = [argv[2], *argv[3:]]
        runpy.run_module(argv[2], run_name="__main__", alter_sys=True)
        return True
    return False


# --------------------------------------------------------------------------------------------- folders and settings

class Layout:
    def __init__(self, root: Path, bundle: Path, frontend: Path, branding: Path):
        self.root = root
        self.bundle = bundle
        self.data = root / "data"
        self.processing = root / "processing"
        self.state = self.data / ".desktop"   # lock, instance file, secret key, log
        self.frontend = frontend
        self.branding = branding
        self.tools = bundle / "tools"
        self.fonts = bundle / "fonts"
        self.edition = edition_of(bundle)


EDITIONS = ("full", "viewer")


def edition_of(bundle: Path) -> str:
    """"full" (imports, editing, the converters) or "viewer" (read-only, no converters: shipped on a disk with its
    data). VG_DESKTOP_EDITION wins; otherwise edition.txt, which desktop/VolumeGallery.spec writes into the bundle.
    Run from source, it is "full"."""
    name = os.environ.get("VG_DESKTOP_EDITION", "").strip().lower()
    if not name:
        try:
            name = (bundle / "edition.txt").read_text(encoding="ascii").strip().lower()
        except OSError:
            name = "full"
    if name not in EDITIONS:
        raise ValueError(f"Unknown edition {name!r}: expected one of {', '.join(EDITIONS)}")
    return name


def resolve_layout(root_arg: Optional[str]) -> Layout:
    if _frozen():
        root = Path(sys.executable).resolve().parent
        bundle = Path(getattr(sys, "_MEIPASS", root))
        frontend, branding = bundle / "frontend", bundle / "branding"
    else:
        repo = Path(__file__).resolve().parents[2]
        root, bundle = repo, repo / "desktop"
        frontend, branding = repo / "frontend" / "dist", repo / "branding"
    if root_arg:
        root = Path(root_arg).expanduser().resolve()
    return Layout(root, bundle, frontend, branding)


def _secret_key(state: Path) -> str:
    path = state / "secret_key"
    try:
        key = path.read_text(encoding="ascii").strip()
        if len(key) >= 32:
            return key
    except OSError:
        pass
    key = secrets.token_hex(32)
    path.write_text(key, encoding="ascii")
    return key


def _first_existing(*candidates: Path) -> Optional[Path]:
    return next((c for c in candidates if c.exists()), None)


def configure_environment(layout: Layout, token: str) -> None:
    """The app's settings for this launch. Folders and tools only where not set already (so they can be overridden);
    the desktop-mode switches always."""
    env = os.environ
    env.update({
        "VG_DESKTOP": "1",
        "VG_DESKTOP_TOKEN": token,
        "VG_REDIS_URL": "",               # conversions run inside this process
        "VG_COOKIE_SECURE": "0",          # plain http on loopback (a secure context for WebGPU all the same)
        "VG_SHARD_ACCEL_REDIRECT": "0",   # no nginx: the app sends the files itself
    })
    env.setdefault("VG_DATA_DIR", str(layout.data))
    env.setdefault("VG_PROCESSING_DIR", str(layout.processing))
    env.setdefault("VG_FRONTEND_DIR", str(layout.frontend))
    env.setdefault("VG_BRANDING_DIR", str(layout.branding))
    if not env.get("VG_SECRET_KEY"):
        env["VG_SECRET_KEY"] = _secret_key(layout.state)
    if layout.edition == "viewer":
        env["VG_READ_ONLY"] = "1"  # app/read_only.py: the disk is shown, never changed
    configure_tools(layout)


def configure_tools(layout: Layout) -> None:
    """The converters and fonts shipped in the bundle (desktop/fetch_tools.py), where not set already."""
    env = os.environ
    exe = ".exe" if os.name == "nt" else ""
    potree = _first_existing(layout.tools / "PotreeConverter" / f"PotreeConverter{exe}")
    if potree:
        env.setdefault("VG_POTREE_CONVERTER_BIN", str(potree))
    nexus = layout.tools / "nexus"
    for var, name in (("VG_NXSBUILD_BIN", "nxsbuild"), ("VG_NXSCOMPRESS_BIN", "nxscompress")):
        tool = _first_existing(nexus / f"{name}{exe}")
        if tool:
            env.setdefault(var, str(tool))
    if (nexus / "plugins").is_dir():
        env.setdefault("QT_PLUGIN_PATH", str(nexus / "plugins"))  # the JPEG plugin nxsbuild writes textures with
    if layout.fonts.is_dir():
        env.setdefault("VG_PDF_FONT_DIR", str(layout.fonts))


# --------------------------------------------------------------------------------------------- one copy per data folder

class InstanceLock:
    """An OS lock on <state>/lock: released by the OS when this process ends, however it ends."""

    def __init__(self, path: Path):
        self.path = path
        self._fh = None

    def acquire(self) -> bool:
        fh = open(self.path, "a+b")
        try:
            if os.name == "nt":
                import msvcrt
                fh.seek(0)
                msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(fh, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            fh.close()
            return False
        self._fh = fh
        return True

    def release(self) -> None:
        if self._fh is not None:
            self._fh.close()  # (closing drops the lock)
            self._fh = None


def _instance_file(layout: Layout) -> Path:
    return layout.state / "instance.json"


def _read_instance(layout: Layout, wait: float) -> Optional[dict]:
    """The running copy's port and token. It may still be starting up: wait for its file and for it to answer."""
    deadline = time.monotonic() + wait
    while True:
        try:
            info = json.loads(_instance_file(layout).read_text(encoding="utf-8"))
            urllib.request.urlopen(f"http://127.0.0.1:{int(info['port'])}/", timeout=2).close()
            return info
        except (OSError, ValueError, KeyError):
            if time.monotonic() > deadline:
                return None
            time.sleep(0.5)


# --------------------------------------------------------------------------------------------- port

def bind_socket(preferred: int) -> socket.socket:
    """A listening-ready socket on 127.0.0.1: the preferred port, else one the OS picks. Bound here and handed to
    uvicorn, so nothing can take the port in between."""
    for port in (preferred, 0):
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):  # (Windows: no other program may bind the same port beside us)
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        try:
            sock.bind(("127.0.0.1", port))
            return sock
        except OSError:
            sock.close()
    raise RuntimeError("no free port on 127.0.0.1")


# --------------------------------------------------------------------------------------------- browser

def _registry_app_path(exe_name: str) -> Optional[Path]:
    if os.name != "nt":
        return None
    import winreg
    key_path = rf"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{exe_name}"
    for hive in (winreg.HKEY_CURRENT_USER, winreg.HKEY_LOCAL_MACHINE):
        try:
            with winreg.OpenKey(hive, key_path) as key:
                value, _ = winreg.QueryValueEx(key, None)
                path = Path(value.strip('"'))
                if path.is_file():
                    return path
        except OSError:
            continue
    return None


def find_app_browser() -> Optional[Path]:
    """Edge first (on every Windows 10/11 machine, and WebGPU-capable), then Chrome."""
    if os.name != "nt":
        return None
    bases = [os.environ.get(v) for v in ("ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA")]
    for exe_name, sub in (("msedge.exe", r"Microsoft\Edge\Application"), ("chrome.exe", r"Google\Chrome\Application")):
        found = _registry_app_path(exe_name) or _first_existing(*(Path(b) / sub / exe_name for b in bases if b))
        if found:
            return found
    return None


def _profile_dir(layout: Layout) -> Path:
    """The browser profile: on this machine's disk (the viewer's brick cache can grow large: not on the USB disk), one
    per gallery (so two disks do not share saved settings)."""
    base = Path(os.environ.get("LOCALAPPDATA") or tempfile.gettempdir()) / APP_NAME
    disk_id = layout.state / "id"
    try:
        ident = disk_id.read_text(encoding="ascii").strip()
    except OSError:
        ident = ""
    if not ident:
        ident = secrets.token_hex(6)
        try:
            disk_id.write_text(ident, encoding="ascii")
        except OSError:  # read-only disk: fall back to the path
            ident = hashlib.sha256(str(layout.data).encode()).hexdigest()[:12]
    return base / f"browser-{ident}"


def open_window(layout: Layout, url: str) -> Optional[subprocess.Popen]:
    """Opens `url` as an app window; returns the browser process when it is ours to watch."""
    browser = find_app_browser()
    if browser is None:
        webbrowser.open(url)
        return None
    cmd = [str(browser), f"--app={url}", f"--user-data-dir={_profile_dir(layout)}",
           "--no-first-run", "--no-default-browser-check"]
    return subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


# --------------------------------------------------------------------------------------------- running work

def busy() -> bool:
    """Whether a conversion or a processing task is running or waiting (quitting now would fail it)."""
    from sqlmodel import Session, select
    from .database import engine
    from .models import AssetStatus, Mesh, PointCloud, ProcessingTask, TaskStatus, Volume
    with Session(engine) as session:
        for model in (Volume, Mesh, PointCloud):
            if session.exec(select(model.id).where(model.status == AssetStatus.processing)).first() is not None:
                return True
        waiting = (TaskStatus.queued, TaskStatus.running)
        return session.exec(
            select(ProcessingTask.id).where(ProcessingTask.status.in_(waiting))  # type: ignore[attr-defined]
        ).first() is not None


# --------------------------------------------------------------------------------------------- tray icon

def start_tray(on_open, on_quit, icon_file: Path):
    """A notification-area icon with Open / Quit, when pystray is installed (the frozen build has it)."""
    try:
        import pystray
        from PIL import Image
    except ImportError:
        return None
    try:
        image = Image.open(icon_file) if icon_file.is_file() else Image.new("RGB", (64, 64), (38, 92, 160))
    except OSError:
        image = Image.new("RGB", (64, 64), (38, 92, 160))
    icon = pystray.Icon(APP_NAME, image, "Volume Gallery", pystray.Menu(
        pystray.MenuItem("Open Volume Gallery", lambda: on_open(), default=True),
        pystray.MenuItem("Quit", lambda: on_quit()),
    ))
    threading.Thread(target=icon.run, name="tray", daemon=True).start()
    return icon


# --------------------------------------------------------------------------------------------- main

def _redirect_output(layout: Layout) -> None:
    """A frozen windowed build has no console (sys.stdout is None, and the first print would fail): log to a file."""
    if sys.stdout is not None and sys.stderr is not None and not _frozen():
        return
    log = layout.state / "desktop.log"
    try:
        if log.exists() and log.stat().st_size > 5 * 1024 * 1024:
            log.replace(log.with_suffix(".log.1"))
        stream = open(log, "a", encoding="utf-8", buffering=1)
    except OSError:
        stream = open(os.devnull, "w")
    if sys.stdout is None or _frozen():
        sys.stdout = stream
    if sys.stderr is None or _frozen():
        sys.stderr = stream


def parse_args(argv: List[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog=APP_NAME, description="Volume Gallery, desktop edition")
    parser.add_argument("--root", help="folder that holds data\\ and processing\\ (default: next to the program)")
    parser.add_argument("--port", type=int, default=int(os.environ.get("VG_DESKTOP_PORT") or DEFAULT_PORT))
    parser.add_argument("--no-browser", action="store_true", help="do not open a window (print the address)")
    parser.add_argument("--keep-running", action="store_true", help="do not quit when the window is closed")
    parser.add_argument("--edition", choices=EDITIONS,
                        help="run as this edition (default: the one this build was made as; from source: full)")
    args = parser.parse_args(argv)
    if args.edition:
        os.environ["VG_DESKTOP_EDITION"] = args.edition
    return args


def main(argv: Optional[List[str]] = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    layout = resolve_layout(args.root)
    layout.state.mkdir(parents=True, exist_ok=True)
    _redirect_output(layout)

    lock = InstanceLock(layout.state / "lock")
    if not lock.acquire():
        info = _read_instance(layout, wait=60)
        if info is None:
            _log("Another copy holds this data folder but does not answer. Close it (Task Manager) and try again.")
            return 1
        url = f"http://127.0.0.1:{info['port']}/api/auth/desktop?token={info['token']}"
        if args.no_browser:
            _log(f"Already running on port {info['port']}. Sign in by opening: {url}")
        else:
            _log(f"Already running on port {info['port']}: opening a window.")
            open_window(layout, url)
        return 0

    token = secrets.token_urlsafe(32)
    configure_environment(layout, token)
    sock = bind_socket(args.port)
    port = sock.getsockname()[1]
    if args.port and port != args.port:
        _log(f"Port {args.port} is taken: using {port} (settings saved in the browser are per port).")

    import uvicorn
    from .main import app  # (only now: the settings above are read at import)

    server = uvicorn.Server(uvicorn.Config(app, log_level="info", access_log=False))
    sign_in_url = f"http://127.0.0.1:{port}/api/auth/desktop?token={token}"
    stopping = threading.Event()
    tray = None

    def request_quit() -> None:
        stopping.set()
        server.should_exit = True

    def open_and_watch() -> None:
        proc = open_window(layout, sign_in_url)
        if proc is None or args.keep_running:
            return
        started = time.monotonic()
        proc.wait()
        if time.monotonic() - started < _HANDOFF_SECONDS or stopping.is_set():
            return  # handed to a browser that was already running: that window is not ours to watch
        while busy():
            _log("Window closed while work is running: the server stays up until it is done (or Quit in the tray).")
            if stopping.wait(30):
                return
        _log("Window closed: stopping.")
        request_quit()

    def after_start() -> None:
        while not server.started:
            if stopping.is_set() or server.should_exit:
                return
            time.sleep(0.1)
        _instance_file(layout).write_text(json.dumps({"pid": os.getpid(), "port": port, "token": token}), "utf-8")
        _log(f"Volume Gallery is running at http://127.0.0.1:{port}/ (data: {layout.data})")
        if args.no_browser:
            _log(f"Sign in by opening: {sign_in_url}")
        else:
            open_and_watch()

    tray = start_tray(lambda: open_window(layout, sign_in_url), request_quit, Path(os.environ["VG_FRONTEND_DIR"]) / "favicon.ico")
    threading.Thread(target=after_start, name="desktop-start", daemon=True).start()
    try:
        server.run(sockets=[sock])
    finally:
        stopping.set()
        try:
            _instance_file(layout).unlink()
        except OSError:
            pass
        if tray is not None:
            tray.stop()
        lock.release()
    return 0


def _show_error(message: str) -> None:
    """A message box, so that a double-click that fails says so (VG_DESKTOP_NO_DIALOG=1: not, for automated runs)."""
    if os.name != "nt" or os.environ.get("VG_DESKTOP_NO_DIALOG") == "1":
        return
    try:
        import ctypes
        ctypes.windll.user32.MessageBoxW(None, message, "Volume Gallery", 0x10)  # MB_ICONERROR
    except Exception:  # noqa: BLE001
        pass


def entry() -> int:
    multiprocessing.freeze_support()
    if run_module_if_asked(sys.argv):
        return 0
    try:
        return main()
    except SystemExit:
        raise
    except BaseException as exc:  # noqa: BLE001 (anything that stops the start: tell the person, log the details)
        import traceback
        traceback.print_exc()
        sys.stdout.flush()
        _show_error(f"Volume Gallery could not start:\n\n{type(exc).__name__}: {exc}\n\n"
                    "Details are in data\\.desktop\\desktop.log next to the program.")
        return 1


if __name__ == "__main__":
    sys.exit(entry())
