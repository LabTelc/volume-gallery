from contextlib import asynccontextmanager
import re
import threading
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from sqlmodel import Session, select

from .database import init_db, engine
from .models import User, Role, Volume, Mesh, PointCloud, AssetStatus
from .security import hash_password, validate_new_password
from .config import settings, check_secret_key
from . import audit, desktop_auth, sessions, workdir, jobs, processing
from .utils import _now, get_utc_now
from .routers import auth, users, volumes, meshes, pointclouds, branding, shares, uploads, folders, paths, bookmarks, admin, regions, pores
from .routers import attachments, projects, reports, processing as processing_router, comparisons as comparisons_router
from .routers import stats as stats_router
from .web_security import SecurityMiddleware


# Values that example files ship (.env.example, truenas_app.yml) or that are guessed first. The bootstrap admin is
# the most powerful account there is: the app refuses to create it with one of these.
_PLACEHOLDER_PASSWORDS = {
    "changeme", "change_me", "change-me", "changeit", "your-password", "your_password", "yourpassword",
    "password", "password1", "passw0rd", "admin", "administrator", "admin123", "secret", "letmein", "welcome",
    "12345678", "123456789", "1234567890", "qwerty123", "qwertyuiop",
}


def check_bootstrap_password(username: str, password: str) -> None:
    """Raises RuntimeError (the app does not start) when VG_ADMIN_PASSWORD would create a weak first admin: shorter
    than VG_MIN_PASSWORD_LENGTH, an example value, or the user name itself."""
    try:
        validate_new_password(password)
    except ValueError as exc:
        raise RuntimeError(f"VG_ADMIN_PASSWORD is not acceptable for the first admin account: {exc}") from None
    normalised = password.strip().lower()
    if normalised in _PLACEHOLDER_PASSWORDS or normalised == (username or "").strip().lower():
        raise RuntimeError(
            "VG_ADMIN_PASSWORD is an example value or the user name: set a real password in .env "
            "(it is only used to create the first admin account)."
        )


def _bootstrap_admin():
    with Session(engine) as session:
        has_any_user = session.exec(select(User)).first()
        if has_any_user:
            return
        password = settings.BOOTSTRAP_ADMIN_PASSWORD
        if settings.DESKTOP_MODE and not password:
            desktop_auth.local_admin(session)  # signed in to by token, never by password (desktop_auth.py)
            return
        if not password:
            print(
                "[volume-gallery] WARNING: no users exist and VG_ADMIN_PASSWORD is not set. "
                "Set it in the environment and restart to create the first admin account."
            )
            return
        check_bootstrap_password(settings.BOOTSTRAP_ADMIN_USER, password)
        admin = User(
            username=settings.BOOTSTRAP_ADMIN_USER,
            password_hash=hash_password(password),
            role=Role.admin,
        )
        session.add(admin)
        session.commit()
        print(f"[volume-gallery] Created bootstrap admin user '{admin.username}'.")


def _recover_interrupted_jobs():
    """Without a job queue, uploads are processed by background tasks inside this process, so a
    restart (routine under Docker: redeploys, `docker compose up --build`,
    host reboots) kills any job in flight. Nothing is processing at startup,
    so mark such assets failed — the gallery would otherwise show them as
    "processing" forever — and clear the scratch space they left behind.

    With a queue (VG_REDIS_URL) the jobs live in the worker and survive a restart of this
    process, so this is the worker's job instead (app/worker.py), and only when it starts.
    `live` are (kind, slug) pairs whose job is still queued/running; they are left alone."""
    live = jobs.live_assets() if jobs.enabled() else set()
    keep = set(live)  # scratch folders still in use: assets waiting for their TIFF slices, or with a live job
    with Session(engine) as session:
        for model, kind, label in (
            (Volume, "volumes", "volume"), (Mesh, "meshes", "mesh"), (PointCloud, "pointclouds", "point cloud"),
        ):
            for asset in session.exec(select(model)).all():
                if asset.status == AssetStatus.processing and (kind, asset.slug) not in live:
                    asset.status = AssetStatus.failed
                    asset.finished_at = get_utc_now()
                    asset.status_log = (asset.status_log or "") + (
                        f"{_now()}  Failed: processing was interrupted by a server restart — "
                        "delete this entry and upload it again\n"
                    )
                    session.add(asset)
                    print(f"[volume-gallery] Marked interrupted {label} '{asset.slug}' as failed.")
                elif asset.status == AssetStatus.uploaded:
                    keep.add((kind, asset.slug))
        session.commit()
    processing.recover_interrupted(jobs.live_task_ids() if jobs.enabled() else set())
    workdir.clear_stale(keep, clear_tmp=not jobs.enabled())  # the web process spools uploads in .tmp
    workdir.sweep_staging()  # staged uploads (see routers/uploads.py) that nobody claimed


@asynccontextmanager
async def lifespan(app: FastAPI):
    check_secret_key()
    init_db()
    with Session(engine) as session:
        audit.prune(session)  # (VG_AUDIT_RETENTION_DAYS; the default keeps everything)
        sessions.purge_expired(session)  # browser sessions that ran out while the server was off
    _bootstrap_admin()
    if not jobs.enabled():  # with a queue the worker does this at its start (app/worker.py)
        _recover_interrupted_jobs()
    else:
        workdir.sweep_staging()
    processing.cleanup_expired()  # results whose retention ran out while the server was off
    processing.start_cleanup_thread()
    if settings.HISTOGRAM_BACKFILL:  # not on the startup path: a big volume can take minutes
        threading.Thread(target=volumes.backfill_missing_histograms, name="histogram-backfill", daemon=True).start()
    if settings.LEVEL_BACKFILL:  # reads and packs a whole level: minutes for a big volume
        threading.Thread(target=volumes.backfill_missing_levels, name="level-backfill", daemon=True).start()
    print(f"[volume-gallery] Processing uploads in {settings.PROCESSING_DIR}; results are stored in {settings.DATA_DIR}.")
    yield


app = FastAPI(title="Volume Gallery", lifespan=lifespan)
# CSRF check for state-changing /api requests and the security headers (see web_security.py). There is deliberately no
# CORS middleware: the API is same-origin only.
app.add_middleware(SecurityMiddleware)

app.include_router(branding.router)
app.include_router(auth.router)
app.include_router(users.router)
app.include_router(projects.router)
app.include_router(volumes.router)
app.include_router(meshes.router)
app.include_router(pointclouds.router)
app.include_router(shares.router)
app.include_router(uploads.router)
app.include_router(folders.router)
app.include_router(paths.router)
app.include_router(bookmarks.router)
app.include_router(regions.router)
app.include_router(pores.router)
app.include_router(stats_router.router)
app.include_router(attachments.router)
app.include_router(reports.router)
app.include_router(processing_router.router)
app.include_router(comparisons_router.router)
app.include_router(admin.router)

class FrontendFiles(StaticFiles):
    """The bundled frontend (webpack, see frontend/webpack.config.js). A file whose name carries the hash of its
    content (js/volume.3fa9c0d1b2e4.js, css/style.9bd1e0c4a7f2.css) never changes under that name: browsers may
    keep it for good. The HTML pages are what names those files, so they are revalidated on every visit (an ETag
    makes that a 304 when nothing changed). Anything else (/vendor) keeps StaticFiles' defaults."""

    _HASHED = re.compile(r"\.[0-9a-f]{12}\.(?:js|css)(?:\.map)?$")

    def file_response(self, full_path, *args, **kwargs):
        response = super().file_response(full_path, *args, **kwargs)
        name = Path(full_path).name
        if self._HASHED.search(name):
            response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        elif name.endswith((".html", ".css")):  # (.css: the plain css/style.css that the pages the server writes use)
            response.headers["Cache-Control"] = "no-cache"
        return response


# Serve the frontend (single-page-ish static site) at the root.
@app.get("/js/sw.js", include_in_schema=False)
def service_worker():
    """The brick-cache service worker lives in /js but is registered with scope "/" (it has to
    control the viewer page); browsers refuse that unless the script is served with this header."""
    return FileResponse(
        Path(settings.FRONTEND_DIR) / "js" / "sw.js",
        media_type="text/javascript",
        headers={"Service-Worker-Allowed": "/", "Cache-Control": "no-cache"},
    )


app.mount("/", FrontendFiles(directory=settings.FRONTEND_DIR, html=True), name="frontend")
