"""Smoke test of a built desktop edition (the release workflow runs it; run it locally after a build too):

    python desktop/smoke_test.py desktop/dist/VolumeGallery/VolumeGallery.exe

 1. `VolumeGallery.exe -m app.selfcheck`: every library imports and every converter runs (also proves that the
    frozen `-m` dispatch works, which the mesh conversion depends on).
 2. Starts the program on a throw-away data folder without a browser, signs in with the launch token, and loads the
    gallery, a viewer page and a vendor library. Then stops it.
"""
import http.cookiejar
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def fail(message: str) -> None:
    raise SystemExit(f"SMOKE TEST FAILED: {message}")


def selfcheck(exe: Path) -> None:
    proc = subprocess.run([str(exe), "-m", "app.selfcheck"], capture_output=True, text=True, timeout=300)
    print(proc.stdout)
    if proc.returncode != 0:
        print(proc.stderr)
        fail(f"selfcheck exited with {proc.returncode}")


def serve(exe: Path) -> None:
    root = Path(tempfile.mkdtemp(prefix="vg-smoke-"))
    env = {**os.environ, "VG_DESKTOP_NO_DIALOG": "1"}  # a failed start must exit, not wait on a message box
    proc = subprocess.Popen([str(exe), "--root", str(root), "--no-browser", "--port", "0"], env=env)
    instance = root / "data" / ".desktop" / "instance.json"
    try:
        deadline = time.monotonic() + 180
        while not instance.exists():
            if proc.poll() is not None:
                fail(f"the program exited with {proc.returncode} during start-up")
            if time.monotonic() > deadline:
                fail("the program did not start within 3 minutes")
            time.sleep(1)
        info = json.loads(instance.read_text(encoding="utf-8"))
        base = f"http://127.0.0.1:{info['port']}"
        jar = http.cookiejar.CookieJar()
        opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar), NoRedirect)

        def get(path: str, expect: int = 200) -> bytes:
            try:
                with opener.open(base + path, timeout=30) as resp:
                    status, body = resp.status, resp.read()
            except urllib.error.HTTPError as err:
                status, body = err.code, err.read()
            if status != expect:
                fail(f"GET {path}: {status}, expected {expect}")
            print(f"ok  {status} GET {path}")
            return body

        get(f"/api/auth/desktop?token={info['token']}", expect=303)
        me = json.loads(get("/api/auth/me"))
        if me.get("role") != "admin":
            fail(f"signed in as {me}")
        get("/")
        get("/viewers/volume.html")
        get("/vendor/potree/potree.js")
        get("/api/volumes")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=30)
        except subprocess.TimeoutExpired:
            proc.kill()
        log = root / "data" / ".desktop" / "desktop.log"
        if log.exists():
            print("---- desktop.log (last 40 lines)")
            print("\n".join(log.read_text(encoding="utf-8", errors="replace").splitlines()[-40:]))
        shutil.rmtree(root, ignore_errors=True)


def main() -> None:
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    exe = Path(sys.argv[1]).resolve()
    selfcheck(exe)
    serve(exe)
    print("SMOKE TEST PASSED")


if __name__ == "__main__":
    main()
