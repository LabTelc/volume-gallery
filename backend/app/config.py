import os
import tempfile
from pathlib import Path  # noqa: E402

from . import winos  # noqa: F401  (os.pread on Windows)


class Settings:
    # --- Security ---
    # Generate a real secret with: python -c "import secrets; print(secrets.token_hex(32))"
    # No default: check_secret_key() refuses to start without a real one (see below).
    SECRET_KEY: str = os.environ.get("VG_SECRET_KEY", "")
    ALGORITHM: str = "HS256"
    ACCESS_TOKEN_EXPIRE_MINUTES: int = int(os.environ.get("VG_ACCESS_TOKEN_MINUTES", "480"))
    # Short-lived token used to authorize a single volume-data / mesh download
    FILE_TOKEN_EXPIRE_MINUTES: int = int(os.environ.get("VG_FILE_TOKEN_MINUTES", "30"))
    # --- Browser sessions (cookie; see sessions.py and docs/auth.md) ---
    # Set to 0 ONLY for local development over plain http: the cookie then has no Secure flag and is called
    # "vg_session" instead of "__Host-vg_session" (the __Host- prefix requires Secure).
    COOKIE_SECURE: bool = os.environ.get("VG_COOKIE_SECURE", "1").lower() not in ("0", "false", "no", "off")
    # --- Desktop edition (app/desktop.py sets these; never set them on a server) ---
    # One user on one machine: the server listens on loopback only, answers only to a loopback Host name, and
    # GET /api/auth/desktop?token=VG_DESKTOP_TOKEN signs the browser in as the local admin without a password.
    DESKTOP_MODE: bool = os.environ.get("VG_DESKTOP", "").lower() in ("1", "true", "yes", "on")
    DESKTOP_TOKEN: str = os.environ.get("VG_DESKTOP_TOKEN", "")
    # Nothing on the data disk may change (app/read_only.py): the desktop edition's viewer, shipped with its data.
    READ_ONLY: bool = os.environ.get("VG_READ_ONLY", "").lower() in ("1", "true", "yes", "on")
    # A session ends after this long without a request ...
    SESSION_IDLE_MINUTES: int = int(os.environ.get("VG_SESSION_IDLE_MINUTES", "480"))
    # ... and in any case this long after sign-in.
    SESSION_ABSOLUTE_HOURS: int = int(os.environ.get("VG_SESSION_ABSOLUTE_HOURS", "24"))
    # "Keep me signed in": the cookie gets a Max-Age of REMEMBER_DAYS (also the absolute limit); idle limit in days.
    REMEMBER_DAYS: int = int(os.environ.get("VG_REMEMBER_DAYS", "30"))
    REMEMBER_IDLE_DAYS: int = int(os.environ.get("VG_REMEMBER_IDLE_DAYS", "7"))
    # Bearer tokens for normal users: when on, POST /api/auth/login also returns "access_token" and
    # `Authorization: Bearer <access token>` works (API/CLI clients; or a frontend that is not migrated yet).
    # Off by default: the browser frontend uses the session cookie only. Share-link (guest) tokens are always
    # accepted. See docs/auth.md.
    ALLOW_BEARER_AUTH: bool = os.environ.get("VG_ALLOW_BEARER_AUTH", "0").lower() in ("1", "true", "yes", "on")
    # Failed sign-ins (from the audit log) in the last LOGIN_WINDOW_MINUTES that lock further attempts out: for one
    # account from one address, from one address in all, and for one account from anywhere.
    LOGIN_WINDOW_MINUTES: int = int(os.environ.get("VG_LOGIN_WINDOW_MINUTES", "15"))
    LOGIN_MAX_FAILURES: int = int(os.environ.get("VG_LOGIN_MAX_FAILURES", "5"))
    LOGIN_MAX_FAILURES_PER_IP: int = int(os.environ.get("VG_LOGIN_MAX_FAILURES_PER_IP", "30"))
    LOGIN_MAX_FAILURES_PER_USER: int = int(os.environ.get("VG_LOGIN_MAX_FAILURES_PER_USER", "50"))
    # The per-account limit (failures from anywhere) does not lock out an address the account signed in from
    # successfully within this many days (0 = it locks every address). The other two limits still apply there.
    LOGIN_TRUSTED_DAYS: int = int(os.environ.get("VG_LOGIN_TRUSTED_DAYS", "30"))
    # Extra origins (comma separated, e.g. https://gallery.example.org) from which state-changing requests are
    # accepted besides the one the request itself was made to. Normally empty.
    ALLOWED_ORIGINS: str = os.environ.get("VG_ALLOWED_ORIGINS", "")
    # Content-Security-Policy: "enforce" (default), "report-only" (the browser only reports violations in its console)
    # or "off".
    CSP_MODE: str = os.environ.get("VG_CSP", "enforce").lower()
    # Strict-Transport-Security max-age in seconds, sent on https requests; 0 = not sent. Leave it at 0 while the
    # site uses a self-signed certificate: browsers do not let a user click through a certificate error on an HSTS host.
    HSTS_MAX_AGE: int = int(os.environ.get("VG_HSTS_MAX_AGE", "0"))

    # Shortest password accepted when a password is set or changed
    MIN_PASSWORD_LENGTH: int = int(os.environ.get("VG_MIN_PASSWORD_LENGTH", "8"))
    # How long the link an admin generates (to set a new user's password or to reset one) works, in hours.
    # The audit log (who did what: see audit.py) is kept this many days; 0 keeps it for ever.
    AUDIT_RETENTION_DAYS: int = int(os.environ.get("VG_AUDIT_RETENTION_DAYS", "0"))
    PASSWORD_LINK_HOURS: int = int(os.environ.get("VG_PASSWORD_LINK_HOURS", "72"))

    # --- Share links (/s/<code>) ---
    SHARE_CODE_MIN_LENGTH: int = max(4, int(os.environ.get("VG_SHARE_CODE_MIN_LENGTH", "8")))
    SHARE_CODE_MAX_LENGTH: int = max(8, int(os.environ.get("VG_SHARE_CODE_MAX_LENGTH", "24")))

    # --- Storage ---
    DATA_DIR: Path = Path(os.environ.get("VG_DATA_DIR", "/data"))
    PROJECTS_DIR: Path = DATA_DIR / "projects"
    VOLUMES_DIR: Path = DATA_DIR / "volumes"
    MESHES_DIR: Path = DATA_DIR / "meshes"
    POINTCLOUDS_DIR: Path = DATA_DIR / "pointclouds"
    DB_PATH: Path = DATA_DIR / "gallery.db"

    # Offload sharded binary delivery to nginx via X-Accel-Redirect.
    SHARD_ACCEL_REDIRECT: bool = os.environ.get("VG_SHARD_ACCEL_REDIRECT", "").lower() in (
        "1", "true", "yes", "on"
    )
    SHARD_ACCEL_PREFIX: str = os.environ.get("VG_SHARD_ACCEL_PREFIX", "/_internal_volumes")
    # Same for the files of a project (attachments): the internal nginx location that aliases <data>/projects/.
    PROJECT_ACCEL_PREFIX: str = os.environ.get("VG_PROJECT_ACCEL_PREFIX", "/_internal_projects")
    FILE_META_CACHE_TTL_SECONDS: int = int(os.environ.get("VG_FILE_META_CACHE_TTL_SECONDS", "60"))

    # Largest accepted thumbnail upload (png / jpeg / webp)
    THUMBNAIL_MAX_MB: int = int(os.environ.get("VG_THUMBNAIL_MAX_MB", "5"))

    # Histograms (transfer function backdrop): threads used for the computation, and whether
    # volumes that lack one get it computed in the background at start-up.
    HISTOGRAM_THREADS: int = int(os.environ.get("VG_HISTOGRAM_THREADS") or min(4, os.cpu_count() or 2))  # empty = default
    HISTOGRAM_BACKFILL: bool = os.environ.get("VG_HISTOGRAM_BACKFILL", "1").lower() not in ("0", "false", "no", "off")
    # Volumes packed with too few levels for the viewer (a flat or long volume whose coarsest level does not fit its
    # brick atlas) get the missing coarser levels added in the background at start-up (helpers/volume.py).
    LEVEL_BACKFILL: bool = os.environ.get("VG_LEVEL_BACKFILL", "1").lower() not in ("0", "false", "no", "off")

    # --- Job queue (Redis + RQ) ---
    # When set (e.g. redis://redis:6379/0), uploads are converted by a separate worker process
    # (python -m app.worker) instead of inside the web process. Unset = the old in-process behaviour.
    REDIS_URL: str = os.environ.get("VG_REDIS_URL", "")
    QUEUE_NAME: str = os.environ.get("VG_QUEUE_NAME", "volume-gallery")
    # Longest a queued conversion may run before RQ kills it (hours; 0 = RQ's no-limit)
    JOB_TIMEOUT_SECONDS: float = float(os.environ.get("VG_JOB_TIMEOUT_HOURS", "72")) * 3600

    # Folder with branding.toml and the logo files (see branding/branding.toml). The default is
    # <repo>/branding, which is /branding inside the Docker image.
    BRANDING_DIR: Path = Path(os.environ.get("VG_BRANDING_DIR") or Path(__file__).resolve().parents[2] / "branding")

    PROCESSING_DIR: Path = Path(os.environ.get("VG_PROCESSING_DIR") or "/processing")  # "" (unset in compose) -> default

    # Uploads that nginx has already written to disk and handed over by path (see
    # nginx/nginx.conf.template and routers/uploads.py) wait in <processing>/.uploads (volumes, point
    # clouds) or <data>/.uploads (meshes: the original is kept in the data folder) until the create
    # request claims them. Unclaimed ones (abandoned or failed uploads) are deleted after this long.
    UPLOAD_STAGING_MAX_AGE_HOURS: float = float(os.environ.get("VG_UPLOAD_STAGING_MAX_AGE_HOURS", "24"))

    # --- Slice views (server-extracted planes, see helpers/slices.py) ---
    # RAM for decoded 64-plane slabs, shared by every viewer. A slab of a 2000^3
    # 16-bit volume is ~512 MB, so ~4 slabs fit the default; 0 disables caching
    # (every plane is then read straight from the chunks, ~10-50x slower).
    SLICE_CACHE_MB: int = int(os.environ.get("VG_SLICE_CACHE_MB", "2048"))
    # Slabs decoded in parallel from sharded binary bricks
    SLICE_BUILD_THREADS: int = int(os.environ.get("VG_SLICE_BUILD_THREADS", "2"))
    # zstd level for planes sent to browsers that accept it (1 = fastest)
    SLICE_ZSTD_LEVEL: int = int(os.environ.get("VG_SLICE_ZSTD_LEVEL", "1"))

    # --- Processing tasks (TIFF stacks, see processing.py) ---
    # How long a finished result (the ZIP of a TIFF stack) is kept for download before it is deleted, in hours.
    EXPORT_RETENTION_HOURS: float = float(os.environ.get("VG_EXPORT_RETENTION_HOURS") or "24")
    # Largest TIFF stack that may be requested, in GB of voxel data (0 = no limit). The coarser levels of a
    # volume stay available when the finest is over the limit.
    EXPORT_MAX_GB: float = float(os.environ.get("VG_EXPORT_MAX_GB") or "0")
    # A TIFF stack is refused when it, together with the stacks still queued or being made, would leave less than this
    # many GB free on the data disk (0 = no check). Any reader can ask for stacks: without it they could fill the disk.
    EXPORT_MIN_FREE_GB: float = float(os.environ.get("VG_EXPORT_MIN_FREE_GB") or "10")
    # Threads that decode bricks while a TIFF stack is prepared (empty = the smaller of 4 and the CPU count).
    EXPORT_THREADS: int = int(os.environ.get("VG_EXPORT_THREADS") or min(4, os.cpu_count() or 2))
    # Tasks one reader may have queued or running at the same time (editors and admins are not limited; 0 = no limit).
    TASK_MAX_ACTIVE_PER_USER: int = int(os.environ.get("VG_TASK_MAX_ACTIVE_PER_USER") or "1")
    # Tasks one reader may start in any 24 hours (editors and admins are not limited; 0 = no limit).
    TASK_MAX_PER_DAY: int = int(os.environ.get("VG_TASK_MAX_PER_DAY") or "5")

    # --- Filtered copies of a volume ("Create dataset" in the Filter layout, see helpers/filter_volume.py) ---
    # A new volume made by running the Filter layout's chain over every slice of a volume. It is written to the data
    # disk (the result) and to the processing disk (a raw copy of the filtered level while it is packed), so these
    # limits decide how much room people may use. Editors and administrators are not held to the per-user and
    # per-project budgets, but every copy must leave VG_FILTER_MIN_FREE_GB free on the data disk.
    # Free space that must remain on the data disk after this copy and every copy and TIFF stack already queued or
    # running (GB; 0 = no check). The same floor is applied to the processing disk.
    FILTER_MIN_FREE_GB: float = float(os.environ.get("VG_FILTER_MIN_FREE_GB") or "20")
    # What a reader may keep in filtered copies they made, in all projects together (GB; 0 = no limit). Readers
    # are only those an editor allowed to filter in a project.
    FILTER_USER_QUOTA_GB: float = float(os.environ.get("VG_FILTER_USER_QUOTA_GB") or "20")
    # What filtered copies may take in one project, whoever made them (GB; 0 = no limit; editors are held to it too).
    FILTER_PROJECT_QUOTA_GB: float = float(os.environ.get("VG_FILTER_PROJECT_QUOTA_GB") or "0")
    # The largest single filtered copy a reader may ask for (GB of the estimated result; 0 = no limit).
    FILTER_MAX_GB: float = float(os.environ.get("VG_FILTER_MAX_GB") or "10")
    # Filtered copies that may wait or run at the same time on the whole server (0 = no limit). They need a lot of CPU.
    FILTER_MAX_ACTIVE: int = int(os.environ.get("VG_FILTER_MAX_ACTIVE") or "4")
    # How much bigger than the volume it is made from a filtered copy is assumed to be, when its size is estimated before
    # it is made. Filters that sharpen make noise that compresses badly; 1.5 is on the safe side for them.
    FILTER_SIZE_FACTOR: float = float(os.environ.get("VG_FILTER_SIZE_FACTOR") or "1.5")
    # The longest a reader's single copy may be expected to take (minutes of the server's time, found by filtering a sample
    # slice before the copy is queued; 0 = no limit). Editors are not limited.
    FILTER_MAX_MINUTES: float = float(os.environ.get("VG_FILTER_MAX_MINUTES") or "120")
    # Copies made by readers are deleted this many days after they were made, unless an editor pinned them (0 = never).
    FILTER_TTL_DAYS: int = int(os.environ.get("VG_FILTER_TTL_DAYS") or "0")
    # Threads that filter slices of one copy at the same time (empty = the smaller of 4 and the CPU count).
    FILTER_THREADS: int = int(os.environ.get("VG_FILTER_THREADS") or min(4, os.cpu_count() or 2))

    # --- Meshes made from a volume ("Mesh from volume" in the slice views, see helpers/volume_mesh.py) ---
    # Who may make one, and a reader's time limit, follow the filtered copies (access.can_filter_process,
    # VG_FILTER_MAX_MINUTES). The surface is found by marching cubes, brick layer by brick layer, and held in memory
    # until it is cleaned up and simplified: this many triangles (before simplification) is the most a run may make,
    # about 60 bytes each in memory (0 = no limit). A finer level or a noisy threshold makes more: choose a coarser level,
    # smooth, or a part of the volume.
    VOLUME_MESH_MAX_FACES: int = int(os.environ.get("VG_VOLUME_MESH_MAX_FACES") or "30000000")
    # The largest number of triangles a person may ask the simplified mesh to keep (the viewer streams it, but a
    # download of a huge mesh is of little use).
    VOLUME_MESH_MAX_TARGET_FACES: int = int(os.environ.get("VG_VOLUME_MESH_MAX_TARGET_FACES") or "10000000")

    # --- Saved views ---
    # Bookmarks and camera paths one user may keep per volume (0 = no limit). A bookmark carries a small picture
    # (up to 60 kB), so this also bounds how much one user can put in the database.
    MAX_BOOKMARKS_PER_USER: int = max(0, int(os.environ.get("VG_MAX_BOOKMARKS_PER_USER") or "10"))
    # Named regions of interest of a volume (Tools > Regions): at most so many per volume (0 = no limit), and the
    # statistics of a region whose bounding box holds at most REGION_SYNC_VOXELS voxels (at the level asked for) are
    # computed during the request; a larger one is a task on the Queue page.
    MAX_REGIONS_PER_VOLUME: int = max(0, int(os.environ.get("VG_MAX_REGIONS_PER_VOLUME") or "200"))
    REGION_SYNC_VOXELS: int = max(0, int(os.environ.get("VG_REGION_SYNC_VOXELS") or "32000000"))
    # A region grown through the volume, or exported, may have a level of at most this many voxels (0 = no limit: both are
    # streamed). A label file being imported is held in memory, so it has a limit of its own.
    REGION_GROW_VOXELS: int = max(0, int(os.environ.get("VG_REGION_GROW_VOXELS") or "0"))
    REGION_IMPORT_VOXELS: int = max(1, int(os.environ.get("VG_REGION_IMPORT_VOXELS") or "0") or REGION_GROW_VOXELS or 512_000_000)
    MAX_PATHS_PER_USER: int = max(0, int(os.environ.get("VG_MAX_PATHS_PER_USER") or "5"))

    # Folder with the DejaVu Sans fonts (DejaVuSans.ttf, -Bold, -Oblique, -BoldOblique, DejaVuSansMono.ttf) used for the PDF
    # of a project's report; empty = the usual system folders (the Docker image installs fonts-dejavu-core).
    PDF_FONT_DIR: str = os.environ.get("VG_PDF_FONT_DIR", "")

    # --- Dataset reports ---
    # Largest image that may be added to a report, in MB.
    REPORT_IMAGE_MAX_MB: int = int(os.environ.get("VG_REPORT_IMAGE_MAX_MB") or "20")

    # --- External processing tools ---
    # These binaries are NOT bundled with this app — see README's "Meshes and
    # point clouds" section. Point these at wherever you've placed them
    # (e.g. mounted into /usr/local/bin, or an absolute path) if they're not
    # on PATH under their default names.
    # Longest a converter (nxsbuild, nxscompress, PotreeConverter) may run on an uploaded file before the
    # job is failed: one that hangs on a broken or hostile file would otherwise hold its worker for ever.
    CONVERTER_TIMEOUT_SECONDS: float = float(os.environ.get("VG_CONVERTER_TIMEOUT_HOURS", "24")) * 3600  # 0 = no limit
    NXSBUILD_BIN: str = os.environ.get("VG_NXSBUILD_BIN", "nxsbuild")
    NXSCOMPRESS_BIN: str = os.environ.get("VG_NXSCOMPRESS_BIN", "nxscompress")
    # Longest side, in pixels, of a mesh texture: bigger ones are scaled down while the mesh is converted (browsers and
    # graphics cards limit the size of a texture; 8192 is safe nearly everywhere). 0 keeps them as they are.
    MESH_MAX_TEXTURE_SIZE: int = int(os.environ.get("VG_MESH_MAX_TEXTURE_SIZE", "8192"))
    # Largest file (a texture image, a .mtl) that may be uploaded together with a mesh, in MB
    MESH_EXTRA_MAX_MB: int = int(os.environ.get("VG_MESH_EXTRA_MAX_MB", "256"))
    POTREE_CONVERTER_BIN: str = os.environ.get("VG_POTREE_CONVERTER_BIN", "PotreeConverter") # Must be the full path to the PotreeConverter binary
    if not os.path.exists(POTREE_CONVERTER_BIN):
        POTREE_CONVERTER_BIN = POTREE_CONVERTER_BIN.replace("\\", "/")

    # --- Bootstrap admin (only used on first run, if no users exist) ---
    BOOTSTRAP_ADMIN_USER: str = os.environ.get("VG_ADMIN_USER", "admin")
    BOOTSTRAP_ADMIN_PASSWORD: str = os.environ.get("VG_ADMIN_PASSWORD", "")  # no default password

    # --- Frontend static files ---
    # In the Docker image this is /frontend (see Dockerfile). For local dev
    # (`uvicorn app.main:app --reload` from backend/), fall back to ../frontend/dist, which
    # `npm run build` in frontend/ makes (the pages are bundled by webpack, see the README).
    _default_frontend = "/frontend" if Path("/frontend").exists() else str(
        Path(__file__).resolve().parent.parent.parent / "frontend" / "dist"
    )
    FRONTEND_DIR: str = os.environ.get("VG_FRONTEND_DIR", _default_frontend)

settings = Settings()

_MIN_SECRET_KEY_LENGTH = 32
_PLACEHOLDER_SECRETS = {"change_me_insecure_default", "your-secret-key", "dev-secret-change-me", "changeme", "secret"}


def check_secret_key() -> None:
    """Refuses to start with a missing, short or placeholder VG_SECRET_KEY. Every login and
    download token is signed with it: an empty or well-known key lets anyone forge an admin token
    (docker-compose turns an unset variable into an empty string, which the JWT library accepts)."""
    key = settings.SECRET_KEY
    if len(key) < _MIN_SECRET_KEY_LENGTH or key.strip().lower() in _PLACEHOLDER_SECRETS:
        raise RuntimeError(
            f"VG_SECRET_KEY is missing, too short (< {_MIN_SECRET_KEY_LENGTH} characters) or a placeholder. "
            'Generate one with: python -c "import secrets; print(secrets.token_hex(32))" '
            "(changing it signs everyone out)."
        )
settings.PROJECTS_DIR.mkdir(parents=True, exist_ok=True)
settings.VOLUMES_DIR.mkdir(parents=True, exist_ok=True)
settings.MESHES_DIR.mkdir(parents=True, exist_ok=True)
settings.POINTCLOUDS_DIR.mkdir(parents=True, exist_ok=True)

_tmp = settings.PROCESSING_DIR / ".tmp"
_tmp.mkdir(parents=True, exist_ok=True)
(settings.PROCESSING_DIR / ".uploads").mkdir(parents=True, exist_ok=True)
(settings.DATA_DIR / ".uploads").mkdir(parents=True, exist_ok=True)
tempfile.tempdir = str(_tmp)
os.environ["TMPDIR"] = str(_tmp)
