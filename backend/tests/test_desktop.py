"""Desktop edition: token sign-in, loopback-only Host, the local admin, and the launcher's helpers (app/desktop.py)."""
import os
import socket

import pytest
from fastapi.testclient import TestClient
from sqlmodel import select

from app import desktop, desktop_auth
from app.config import settings
from app.main import _bootstrap_admin, app
from app.models import Role, User


TOKEN = "desktop-token-0123456789abcdefghijklmnop"


@pytest.fixture
def desktop_mode(monkeypatch):
    monkeypatch.setattr(settings, "DESKTOP_MODE", True)
    monkeypatch.setattr(settings, "DESKTOP_TOKEN", TOKEN)
    monkeypatch.setattr(settings, "COOKIE_SECURE", False)  # what the launcher sets: plain http on loopback


def _local_client(**kw) -> TestClient:
    return TestClient(app, base_url="http://127.0.0.1:8765", client=("127.0.0.1", 50123),
                      headers={"X-Requested-With": "vg"}, follow_redirects=False, **kw)


# --------------------------------------------------------------------------------------------- sign-in

def test_endpoint_does_not_exist_outside_desktop_mode():
    resp = _local_client().get("/api/auth/desktop", params={"token": TOKEN})
    assert resp.status_code == 404


def test_token_signs_in_as_new_local_admin(desktop_mode, db):
    c = _local_client()
    resp = c.get("/api/auth/desktop", params={"token": TOKEN})
    assert resp.status_code == 303 and resp.headers["location"] == "/"
    me = c.get("/api/auth/me")
    assert me.status_code == 200
    assert me.json() == {"username": "local", "role": "admin", "desktop": True}
    user = db.exec(select(User).where(User.username == "local")).one()
    assert user.role == Role.admin and user.password_hash  # not pending: a random password nobody knows


def test_me_has_no_desktop_flag_on_a_server(client, admin, auth):
    assert "desktop" not in client.get("/api/auth/me", headers=auth(admin)).json()


def test_mode_tells_the_sign_in_page_without_a_session(desktop_mode):
    assert _local_client().get("/api/auth/mode").json() == {"desktop": True, "read_only": False}


def test_mode_on_a_server(client):
    assert client.get("/api/auth/mode").json() == {"desktop": False, "read_only": False}


def test_existing_admin_is_reused(desktop_mode, make_user):
    make_user("reader1", Role.reader)
    make_user("boss", Role.admin)
    c = _local_client()
    c.get("/api/auth/desktop", params={"token": TOKEN})
    assert c.get("/api/auth/me").json()["username"] == "boss"


def test_disabled_admin_is_skipped(desktop_mode, make_user, db):
    make_user("old", Role.admin, disabled=True)
    c = _local_client()
    c.get("/api/auth/desktop", params={"token": TOKEN})
    assert c.get("/api/auth/me").json()["username"] == "local"


def test_wrong_token_goes_to_sign_in_page(desktop_mode):
    c = _local_client()
    resp = c.get("/api/auth/desktop", params={"token": "nope"})
    assert resp.status_code == 303 and resp.headers["location"] == "/login.html"
    assert c.get("/api/auth/me").status_code == 401


def test_empty_configured_token_never_matches(desktop_mode, monkeypatch):
    monkeypatch.setattr(settings, "DESKTOP_TOKEN", "")
    assert not desktop_auth.token_matches("")
    resp = _local_client().get("/api/auth/desktop", params={"token": ""})
    assert resp.headers["location"] == "/login.html"


def test_remote_client_gets_404(desktop_mode):
    c = TestClient(app, base_url="http://127.0.0.1:8765", client=("192.168.1.20", 50123), follow_redirects=False)
    assert c.get("/api/auth/desktop", params={"token": TOKEN}).status_code == 404


# --------------------------------------------------------------------------------------------- Host check

@pytest.mark.parametrize("base", ["http://127.0.0.1:8765", "http://localhost:8765"])  # ([::1]: see test_host_allowed)
def test_loopback_hosts_are_served(desktop_mode, base):
    c = TestClient(app, base_url=base, client=("127.0.0.1", 50123))
    assert c.get("/").status_code == 200


def test_other_host_is_refused_in_desktop_mode(desktop_mode):
    # DNS rebinding: a page on evil.example whose name now resolves to 127.0.0.1
    c = TestClient(app, base_url="http://evil.example:8765", client=("127.0.0.1", 50123))
    assert c.get("/").status_code == 403
    assert c.get("/api/auth/desktop", params={"token": TOKEN}).status_code == 403


def test_other_host_is_fine_on_a_server():
    c = TestClient(app, base_url="http://gallery.example")
    assert c.get("/").status_code == 200


@pytest.mark.parametrize("host,ok", [
    ("127.0.0.1:8765", True), ("127.0.0.2", True), ("localhost", True), ("LOCALHOST:1", True), ("[::1]:80", True),
    ("app.localhost:8765", True), ("127.0.0.1.evil.example", False), ("evil.example", False), ("", False),
    (None, False), ("0.0.0.0:8765", False), ("192.168.0.5", False), ("[::1", False),
])
def test_host_allowed(host, ok):
    assert desktop_auth.host_allowed(host) is ok


# --------------------------------------------------------------------------------------------- bootstrap

def test_bootstrap_creates_local_admin_in_desktop_mode(desktop_mode, db):
    _bootstrap_admin()
    users = db.exec(select(User)).all()
    assert [(u.username, u.role) for u in users] == [("local", Role.admin)]


def test_bootstrap_creates_nothing_on_a_server_without_password(db):
    _bootstrap_admin()
    assert db.exec(select(User)).all() == []


# --------------------------------------------------------------------------------------------- launcher helpers

def test_module_dispatch_only_in_frozen_builds(monkeypatch):
    assert desktop.run_module_if_asked(["exe", "-m", "app.does_not_exist"]) is False


def test_module_dispatch_runs_module_when_frozen(monkeypatch, tmp_path):
    (tmp_path / "vg_probe_mod.py").write_text(
        "import sys, pathlib\npathlib.Path(sys.argv[1]).write_text(__name__)\n", encoding="utf-8")
    monkeypatch.syspath_prepend(str(tmp_path))
    monkeypatch.setattr(desktop.sys, "frozen", True, raising=False)
    monkeypatch.setattr(desktop.sys, "argv", list(desktop.sys.argv))
    out = tmp_path / "out.txt"
    assert desktop.run_module_if_asked(["exe", "-m", "vg_probe_mod", str(out)]) is True
    assert out.read_text(encoding="utf-8") == "__main__"


def test_instance_lock_is_exclusive(tmp_path):
    first, second = desktop.InstanceLock(tmp_path / "lock"), desktop.InstanceLock(tmp_path / "lock")
    assert first.acquire()
    try:
        assert not second.acquire()
    finally:
        first.release()
    assert second.acquire()
    second.release()


def test_bind_socket_falls_back_when_port_is_taken():
    taken = desktop.bind_socket(0)
    taken.listen()
    port = taken.getsockname()[1]
    try:
        other = desktop.bind_socket(port)
        try:
            assert other.getsockname()[1] != port
            assert other.getsockname()[0] == "127.0.0.1"
        finally:
            other.close()
    finally:
        taken.close()


def test_configure_environment(monkeypatch, tmp_path):
    for var in ("VG_DESKTOP", "VG_DESKTOP_TOKEN", "VG_COOKIE_SECURE", "VG_SHARD_ACCEL_REDIRECT",
                "VG_DATA_DIR", "VG_PROCESSING_DIR", "VG_FRONTEND_DIR", "VG_BRANDING_DIR", "VG_SECRET_KEY",
                "VG_POTREE_CONVERTER_BIN", "VG_NXSBUILD_BIN", "VG_NXSCOMPRESS_BIN", "QT_PLUGIN_PATH", "VG_PDF_FONT_DIR",
                "VG_READ_ONLY", "VG_DESKTOP_EDITION"):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("VG_REDIS_URL", "redis://somewhere:6379/0")
    bundle = tmp_path / "bundle"
    exe = ".exe" if os.name == "nt" else ""
    (bundle / "tools" / "nexus" / "plugins").mkdir(parents=True)
    (bundle / "tools" / "nexus" / f"nxsbuild{exe}").write_bytes(b"")
    (bundle / "fonts").mkdir()
    layout = desktop.Layout(tmp_path / "disk", bundle, bundle / "frontend", bundle / "branding")
    layout.state.mkdir(parents=True)

    desktop.configure_environment(layout, "tok")
    env = os.environ
    assert env["VG_DESKTOP"] == "1" and env["VG_DESKTOP_TOKEN"] == "tok"
    assert env["VG_REDIS_URL"] == "" and env["VG_COOKIE_SECURE"] == "0"
    assert env["VG_DATA_DIR"] == str(tmp_path / "disk" / "data")
    assert env["VG_NXSBUILD_BIN"].endswith(f"nxsbuild{exe}")
    assert "VG_NXSCOMPRESS_BIN" not in env and "VG_POTREE_CONVERTER_BIN" not in env  # not shipped: left alone
    assert env["QT_PLUGIN_PATH"] == str(bundle / "tools" / "nexus" / "plugins")
    assert env["VG_PDF_FONT_DIR"] == str(bundle / "fonts")
    key = env["VG_SECRET_KEY"]
    assert len(key) >= 32 and (layout.state / "secret_key").read_text(encoding="ascii") == key

    monkeypatch.delenv("VG_SECRET_KEY")
    desktop.configure_environment(layout, "tok2")
    assert os.environ["VG_SECRET_KEY"] == key  # kept across launches
    assert "VG_READ_ONLY" not in os.environ  # the full edition changes things


# ------------------------------------------------------------------------------------------- editions

def test_edition_comes_from_the_bundle(monkeypatch, tmp_path):
    monkeypatch.delenv("VG_DESKTOP_EDITION", raising=False)
    assert desktop.edition_of(tmp_path) == "full"  # no edition.txt: run from source
    (tmp_path / "edition.txt").write_text("viewer\n", encoding="ascii")
    assert desktop.edition_of(tmp_path) == "viewer"
    monkeypatch.setenv("VG_DESKTOP_EDITION", "full")
    assert desktop.edition_of(tmp_path) == "full"  # the variable (and --edition) wins
    monkeypatch.setenv("VG_DESKTOP_EDITION", "editor")
    with pytest.raises(ValueError):
        desktop.edition_of(tmp_path)


def test_edition_argument(monkeypatch):
    monkeypatch.delenv("VG_DESKTOP_EDITION", raising=False)
    desktop.parse_args(["--edition", "viewer"])
    assert os.environ["VG_DESKTOP_EDITION"] == "viewer"


def test_viewer_edition_turns_read_only_on(monkeypatch, tmp_path):
    for var in ("VG_READ_ONLY", "VG_SECRET_KEY", "VG_DATA_DIR", "VG_PROCESSING_DIR", "VG_FRONTEND_DIR", "VG_BRANDING_DIR"):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setenv("VG_DESKTOP_EDITION", "viewer")
    layout = desktop.Layout(tmp_path / "disk", tmp_path / "bundle", tmp_path / "f", tmp_path / "b")
    layout.state.mkdir(parents=True)
    desktop.configure_environment(layout, "tok")
    assert os.environ["VG_READ_ONLY"] == "1"


# ------------------------------------------------------------------------------------------- read-only mode

@pytest.fixture
def read_only(desktop_mode, monkeypatch):
    monkeypatch.setattr(settings, "READ_ONLY", True)


@pytest.mark.parametrize("method,path,ok", [
    ("GET", "/api/projects", True),
    ("HEAD", "/api/volumes/3", True),
    ("POST", "/api/auth/logout", True),
    ("POST", "/api/volumes/3/slices/abc/plan", True),
    ("POST", "/api/volumes/3/slices/abc/blocks", True),
    ("POST", "/api/volumes/3/bookmarks", True),
    ("PUT", "/api/volumes/3/bookmarks/7", True),
    ("DELETE", "/api/volumes/3/paths/7", True),
    ("POST", "/api/folders", True),
    ("PUT", "/api/folders/items", True),
    ("POST", "/api/processing/tiff-export/3", True),
    ("POST", "/api/processing/report-pdf/1", True),
    ("POST", "/api/volumes", False),
    ("PATCH", "/api/volumes/3", False),
    ("DELETE", "/api/volumes/3", False),
    ("DELETE", "/api/projects/1", False),
    ("PUT", "/api/projects/1/report", False),
    ("POST", "/api/projects/1/attachments", False),
    ("PUT", "/api/uploads/volume", False),
    ("POST", "/api/meshes", False),
    ("POST", "/api/pointclouds", False),
    ("POST", "/api/comparisons", False),
    ("POST", "/api/processing/filter-volume/3", False),
    ("DELETE", "/api/processing/tasks/5", False),
    ("PATCH", "/api/volumes/3/bookmarks", False),  # (only POST on the list)
    ("POST", "/api/volumes/3/bookmarks/7/extra", False),
    ("POST", "/api/users", False),
    ("POST", "/api/shares", False),
])
def test_read_only_allowlist(method, path, ok):
    from app import read_only
    assert read_only.allowed(method, path) is ok


def test_read_only_refuses_changes(read_only, make_project):
    c = _local_client()
    c.get("/api/auth/desktop", params={"token": TOKEN})
    project = make_project("p1")
    resp = c.patch(f"/api/projects/{project.id}", json={"title": "Changed"})
    assert resp.status_code == 403 and "read-only" in resp.json()["detail"]
    assert c.post("/api/projects", json={"slug": "p2", "title": "P2"}).status_code == 403
    assert c.get(f"/api/projects/{project.id}").json()["title"] != "Changed"


def test_read_only_still_allows_personal_things(read_only):
    c = _local_client()
    c.get("/api/auth/desktop", params={"token": TOKEN})
    resp = c.post("/api/folders", json={"name": "Mine"})
    assert resp.status_code == 200, resp.text


def test_me_says_read_only(read_only):
    c = _local_client()
    c.get("/api/auth/desktop", params={"token": TOKEN})
    assert c.get("/api/auth/me").json() == {"username": "local", "role": "admin", "desktop": True, "read_only": True}
    assert c.get("/api/auth/mode").json() == {"desktop": True, "read_only": True}


def test_writes_are_fine_without_read_only(desktop_mode, make_project):
    c = _local_client()
    c.get("/api/auth/desktop", params={"token": TOKEN})
    project = make_project("p1")
    assert c.patch(f"/api/projects/{project.id}", json={"title": "Changed"}).status_code == 200
