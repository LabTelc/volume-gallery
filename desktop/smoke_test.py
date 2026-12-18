"""Smoke test of a built desktop edition (the release workflow runs it; run it locally after a build too):

    python desktop/smoke_test.py desktop/dist/VolumeGallery/VolumeGallery.exe

 1. `VolumeGallery.exe -m app.selfcheck`: every library imports and every converter runs (also proves that the
    frozen `-m` dispatch works, which the mesh conversion depends on).
 2. Starts the program on a throw-away data folder without a browser, signs in with the launch token, and loads the
    gallery, a viewer page and a vendor library.
 3. Full edition: imports a small volume (TIFF stack), a textured mesh (OBJ) and a point cloud (LAS) and waits until
    each is ready, which runs pymeshlab, nxsbuild, nxscompress and PotreeConverter for real (and so proves that the
    files the build leaves out are not needed). Viewer edition: checks that changes are refused.
Then stops it. The edition is read from the build (VolumeGallery_files/edition.txt).
"""
import http.cookiejar
import io
import json
import math
import os
import random
import struct
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid
import zipfile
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


# ------------------------------------------------------------------------------------------- test data (made here)

def tiff_stack_zip() -> bytes:
    import numpy as np
    import tifffile
    z, y, x = np.mgrid[0:48, 0:48, 0:48]
    vol = ((((x - 24) ** 2 + (y - 24) ** 2 + (z - 24) ** 2) < 18 ** 2) * 3000).astype(np.uint16)
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        for i in range(vol.shape[0]):
            one = io.BytesIO()
            tifffile.imwrite(one, vol[i])
            zf.writestr(f"slice_{i:03d}.tif", one.getvalue())
    return buf.getvalue()


def textured_obj() -> dict:
    """A UV sphere with a JPEG texture: OBJ, MTL and the image."""
    from PIL import Image
    n = 24
    lines = ["mtllib sphere.mtl", "usemtl skin"]
    for i in range(n + 1):
        for j in range(n + 1):
            th, ph = math.pi * i / n, 2 * math.pi * j / n
            lines.append(f"v {math.sin(th) * math.cos(ph):.5f} {math.sin(th) * math.sin(ph):.5f} {math.cos(th):.5f}")
            lines.append(f"vt {j / n:.5f} {i / n:.5f}")
    for i in range(n):
        for j in range(n):
            a, b = i * (n + 1) + j + 1, (i + 1) * (n + 1) + j + 1
            lines += [f"f {a}/{a} {b}/{b} {a + 1}/{a + 1}", f"f {a + 1}/{a + 1} {b}/{b} {b + 1}/{b + 1}"]
    jpg = io.BytesIO()
    Image.new("RGB", (128, 128), (40, 150, 90)).save(jpg, "JPEG")
    return {"sphere.obj": "\n".join(lines).encode(), "sphere.mtl": b"newmtl skin\nmap_Kd skin.jpg\n",
            "skin.jpg": jpg.getvalue()}


def las_file(points: int = 3000) -> bytes:
    """A LAS 1.2 file, point format 0, with random points in a 10 m cube."""
    scale = 0.001
    header = bytearray(227)
    struct.pack_into("<4s", header, 0, b"LASF")
    struct.pack_into("<BB", header, 24, 1, 2)
    struct.pack_into("<32s32s", header, 26, b"smoke test", b"smoke_test.py")
    struct.pack_into("<HHH", header, 90, 1, 2026, 227)
    struct.pack_into("<IIBHI", header, 96, 227, 0, 0, 20, points)
    struct.pack_into("<5I", header, 111, points, 0, 0, 0, 0)
    struct.pack_into("<3d3d", header, 131, scale, scale, scale, 0, 0, 0)
    struct.pack_into("<6d", header, 179, 10, 0, 10, 0, 10, 0)
    rnd = random.Random(1)
    body = b"".join(struct.pack("<iiiHBBbBH", rnd.randint(0, 10000), rnd.randint(0, 10000), rnd.randint(0, 10000),
                                100, 0, 0, 0, 0, 0) for _ in range(points))
    return bytes(header) + body


def multipart(fields: dict, files: list) -> tuple:
    """fields: {name: value or [values]}; files: [(field, filename, bytes)] -> (body, content type)."""
    boundary = uuid.uuid4().hex
    out = io.BytesIO()
    for name, values in fields.items():
        for value in values if isinstance(values, list) else [values]:
            out.write(f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'.encode())
    for field, filename, data in files:
        out.write(f'--{boundary}\r\nContent-Disposition: form-data; name="{field}"; filename="{filename}"\r\n'
                  f"Content-Type: application/octet-stream\r\n\r\n".encode())
        out.write(data + b"\r\n")
    out.write(f"--{boundary}--\r\n".encode())
    return out.getvalue(), f"multipart/form-data; boundary={boundary}"


def edition_of(exe: Path) -> str:
    try:
        return (exe.parent / "VolumeGallery_files" / "edition.txt").read_text(encoding="ascii").strip()
    except OSError:
        return "full"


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

        def call(method: str, path: str, expect: int = 200, data: bytes = None, content_type: str = None) -> bytes:
            req = urllib.request.Request(base + path, data=data, method=method,
                                         headers={"X-Requested-With": "vg", **({"Content-Type": content_type} if content_type else {})})
            try:
                with opener.open(req, timeout=120) as resp:
                    status, body = resp.status, resp.read()
            except urllib.error.HTTPError as err:
                status, body = err.code, err.read()
            if status != expect:
                fail(f"{method} {path}: {status}, expected {expect}: {body[:300]!r}")
            print(f"ok  {status} {method} {path}")
            return body

        def get(path: str, expect: int = 200) -> bytes:
            return call("GET", path, expect)

        def post_json(path: str, payload: dict, expect: int = 200) -> dict:
            return json.loads(call("POST", path, expect, json.dumps(payload).encode(), "application/json") or b"{}")

        def post_form(path: str, fields: dict, files: list, expect: int = 200) -> dict:
            body, ctype = multipart(fields, files)
            return json.loads(call("POST", path, expect, body, ctype) or b"{}")

        def wait_ready(kind: str, item_id: int, minutes: int = 10) -> None:
            deadline = time.monotonic() + minutes * 60
            while True:
                item = json.loads(call("GET", f"/api/{kind}/{item_id}"))
                status = item.get("status")
                if status == "ready":
                    print(f"ok  {kind}/{item_id} is ready")
                    return
                if status == "failed" or time.monotonic() > deadline:
                    fail(f"{kind}/{item_id} is {status}: {item.get('status_log') or item.get('error')}")
                time.sleep(2)

        edition = edition_of(exe)
        print(f"edition: {edition}")
        get(f"/api/auth/desktop?token={info['token']}", expect=303)
        me = json.loads(get("/api/auth/me"))
        if me.get("role") != "admin" or bool(me.get("read_only")) != (edition == "viewer"):
            fail(f"signed in as {me}")
        get("/")
        get("/viewers/volume.html")
        get("/vendor/potree/potree.js")
        get("/api/volumes")

        if edition == "viewer":
            post_json("/api/projects", {"title": "Smoke test"}, expect=403)
            post_form("/api/volumes", {"slug": "smoke-volume", "title": "Smoke volume", "project_id": 1},
                      [("tiff_zip", "stack.zip", b"PK")], expect=403)
            post_json("/api/folders", {"name": "Mine"})  # personal: allowed
        else:
            project = post_json("/api/projects", {"title": "Smoke test"})
            pid = project["id"]
            volume = post_form("/api/volumes", {"slug": "smoke-volume", "title": "Smoke volume", "project_id": pid,
                                                "spacing": ["1", "1", "1"]},
                               [("tiff_zip", "stack.zip", tiff_stack_zip())])
            obj = textured_obj()
            mesh = post_form("/api/meshes", {"slug": "smoke-mesh", "title": "Smoke mesh", "project_id": pid},
                             [("mesh_file", "sphere.obj", obj["sphere.obj"]),
                              ("texture_files", "sphere.mtl", obj["sphere.mtl"]),
                              ("texture_files", "skin.jpg", obj["skin.jpg"])])
            cloud = post_form("/api/pointclouds", {"slug": "smoke-cloud", "title": "Smoke cloud", "project_id": pid},
                              [("pointcloud_file", "cloud.las", las_file())])
            wait_ready("volumes", volume["id"])
            wait_ready("meshes", mesh["id"])
            wait_ready("pointclouds", cloud["id"])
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
