import enum
from datetime import datetime
from typing import Optional

from sqlalchemy import UniqueConstraint
from sqlmodel import Field, SQLModel, DateTime

from .utils import get_utc_now


class Role(str, enum.Enum):
    admin = "admin"
    editor = "editor"
    reader = "reader"
    guest = "guest"


class AssetStatus(str, enum.Enum):
    uploaded = "uploaded"
    processing = "processing"
    ready = "ready"
    failed = "failed"


class User(SQLModel, table=True):
    id: Optional[int] = Field(default=None, primary_key=True)
    username: str = Field(index=True, unique=True)
    password_hash: str
    role: Role = Field(default=Role.reader)
    created_at: datetime = Field(
        default_factory=get_utc_now,
        sa_type=DateTime(timezone=True)
    )
    disabled: bool = Field(default=False)

    @property
    def pending(self) -> bool:
        """An account an admin created that its user has not set a password for yet (it cannot sign in)."""
        return not self.password_hash


class UserToken(SQLModel, table=True):
    """A one-time link for setting a password (see invites.py). Only the hash of the token is kept."""
    id: Optional[int] = Field(default=None, primary_key=True)
    user_id: int = Field(foreign_key="user.id", index=True)
    purpose: str  # invites.PURPOSE_SETUP | PURPOSE_RESET
    token_hash: str = Field(index=True, unique=True)
    created_by: Optional[int] = Field(default=None, foreign_key="user.id")
    created_at: datetime = Field(
        default_factory=get_utc_now,
        sa_type=DateTime(timezone=True)
    )
    expires_at: datetime = Field(sa_type=DateTime(timezone=True))
    used_at: Optional[datetime] = Field(default=None, sa_type=DateTime(timezone=True))


class UserSession(SQLModel, table=True):
    """A browser sign-in (see sessions.py). The cookie holds a random id; only its SHA-256 is kept here, so a copy of
    the database is no use for signing in. The role is NOT stored: it is read from the user on every request, so a
    role change or a disabled account takes effect at once."""
    id: Optional[int] = Field(default=None, primary_key=True)
    token_hash: str = Field(index=True, unique=True)
    user_id: int = Field(foreign_key="user.id", index=True)
    created_at: datetime = Field(default_factory=get_utc_now, sa_type=DateTime(timezone=True))
    last_seen_at: datetime = Field(default_factory=get_utc_now, sa_type=DateTime(timezone=True))
    expires_at: datetime = Field(sa_type=DateTime(timezone=True))  # absolute end, whatever the activity
    remember: bool = Field(default=False)  # "keep me signed in": the cookie carries a Max-Age
    pwv: str = ""  # fingerprint of the password the session was started with: another password ends it, however it was set
    ip: str = ""


class AuditEvent(SQLModel, table=True):
    """One line of the audit log (see audit.py): who did what to what, when, from where. Append-only. Names are
    copied in and there are no foreign keys, so a line stays readable after the user or the item it mentions is
    deleted."""
    id: Optional[int] = Field(default=None, primary_key=True)
    at: datetime = Field(default_factory=get_utc_now, sa_type=DateTime(timezone=True), index=True)
    actor_id: Optional[int] = Field(default=None, index=True)
    actor_name: str = ""          # "" when nobody was signed in (a failed login)
    action: str = Field(index=True)   # "user.create", "volume.delete", ... (audit.py lists them)
    target_type: str = ""         # "user", "project", "volume", "mesh", "pointcloud", "share"
    target_id: Optional[int] = None
    target_name: str = ""
    detail: str = ""              # JSON object with what else is worth knowing (old and new role, ...)
    ip: str = ""


class AssetBase(SQLModel):
    slug: str = Field(index=True, unique=True)
    title: str
    description: str = Field(default="")
    thumbnail_path: Optional[str] = Field(default=None)
    created_by: Optional[int] = Field(default=None, foreign_key="user.id")
    created_at: datetime = Field(
        default_factory=get_utc_now,
        sa_type=DateTime(timezone=True)
    )
    status: AssetStatus = Field(default=AssetStatus.ready)
    status_log: str = Field(default="")
    # When processing ended (ready or failed). The Queue page lists finished imports for a while after it
    # (routers/processing.py, /imports); a dataset finished before this column existed has none and is not listed.
    finished_at: Optional[datetime] = Field(default=None, sa_type=DateTime(timezone=True))
    # The project the dataset belongs to (see Project). Every dataset has one; the column is nullable only so that
    # a database made before projects existed can be opened and migrated (migrate_projects.py).
    project_id: Optional[int] = Field(default=None, foreign_key="project.id", index=True)
    # Tags (comma-separated; see organize.clean_tags).
    tags: str = Field(default="")


class Project(SQLModel, table=True):
    """The base unit of the gallery: one report (text, images, attachments) and any number of datasets (volumes,
    meshes, point clouds). Its own files live in <projects>/<slug>/ (report/, attachments/, the thumbnail); the
    datasets keep their folders under <volumes>, <meshes> and <pointclouds>."""
    id: Optional[int] = Field(default=None, primary_key=True)
    slug: str = Field(index=True, unique=True)
    title: str
    description: str = Field(default="")
    thumbnail_path: Optional[str] = Field(default=None)
    tags: str = Field(default="")
    created_by: Optional[int] = Field(default=None, foreign_key="user.id")
    created_at: datetime = Field(
        default_factory=get_utc_now,
        sa_type=DateTime(timezone=True)
    )


class ProjectAccess(SQLModel, table=True):
    """Grants a reader visibility into a project: its report and every dataset in it. `can_process` also lets the
    reader make filtered copies of the project's volumes (the Filter layout's "Create dataset"); an editor sets it."""
    id: Optional[int] = Field(default=None, primary_key=True)
    project_id: int = Field(foreign_key="project.id", index=True)
    user_id: int = Field(foreign_key="user.id", index=True)
    can_process: bool = Field(default=False)
    granted_by: Optional[int] = Field(default=None, foreign_key="user.id")
    granted_at: datetime = Field(
        default_factory=get_utc_now,
        sa_type=DateTime(timezone=True)
    )


class Folder(SQLModel, table=True):
    """A personal folder: only its owner sees it. Folders nest (parent_id) and hold projects and datasets
    (FolderItem). A folder only orders what its owner can see; it never grants access to anything."""
    id: Optional[int] = Field(default=None, primary_key=True)
    name: str
    parent_id: Optional[int] = Field(default=None, foreign_key="folder.id", index=True)
    # NULL only for the shared folders of a database from before projects existed (dropped by migrate_projects.py)
    owner_id: Optional[int] = Field(default=None, foreign_key="user.id", index=True)
    created_by: Optional[int] = Field(default=None, foreign_key="user.id")
    created_at: datetime = Field(
        default_factory=get_utc_now,
        sa_type=DateTime(timezone=True)
    )


class FolderItem(SQLModel, table=True):
    """Files a project or dataset in one of its owner's folders. An item sits in at most one folder per user
    (no row = the user's top level). `item_type` is "project" | "volume" | "mesh" | "pointcloud"; there is no
    foreign key (it is polymorphic), so deleting an item removes its rows (organize.forget_item)."""
    __table_args__ = (UniqueConstraint("owner_id", "item_type", "item_id", name="uq_folderitem_owner_item"),)
    id: Optional[int] = Field(default=None, primary_key=True)
    folder_id: int = Field(foreign_key="folder.id", index=True)
    owner_id: int = Field(foreign_key="user.id", index=True)
    item_type: str
    item_id: int


class AssetAccessBase(SQLModel):
    """Shared fields for asset access control."""
    user_id: int = Field(foreign_key="user.id", index=True)
    granted_by: Optional[int] = Field(default=None, foreign_key="user.id")
    granted_at: datetime = Field(
        default_factory=get_utc_now,
        sa_type=DateTime(timezone=True)
    )


class Volume(AssetBase, table=True):
    id: Optional[int] = Field(default=None, primary_key=True)
    has_mesh: bool = Field(default=False)
    num_lod_levels: Optional[int] = Field(default=None)
    # A volume made from another one by the Filter layout's "Create dataset" (helpers/filter_volume.py): the volume it
    # was made from and how (JSON: {level, filters, chain, window, estimated_bytes}). Both are empty for an uploaded
    # volume. The source may be deleted later; then derived_from_id keeps its number but points at nothing.
    derived_from_id: Optional[int] = Field(default=None, index=True)
    derived_spec: str = Field(default="")


class VolumeAccess(AssetAccessBase, table=True):
    """Grants a reader visibility into a volume."""
    id: Optional[int] = Field(default=None, primary_key=True)
    volume_id: int = Field(foreign_key="volume.id", index=True)


class AnimationPath(SQLModel, table=True):
    """A saved way of showing a volume on screen (camera path, turntable or slice sweep). Like a ViewBookmark it
    belongs to the user who made it (`created_by`) and is private unless `is_public` is set, and a short link
    (/s/<code>) to it is a ShareLink whose view_query names it ("play=<id>"). Rows made before paths had owners
    (created_by is None) were visible to everybody and stay public. `spec` is the validated PlaybackSpec as JSON text."""
    id: Optional[int] = Field(default=None, primary_key=True)
    volume_id: int = Field(foreign_key="volume.id", index=True)
    name: str
    spec: str
    is_public: bool = Field(default=False)
    created_by: Optional[int] = Field(default=None, foreign_key="user.id", index=True)
    created_at: datetime = Field(default_factory=get_utc_now, sa_type=DateTime(timezone=True))
    updated_at: datetime = Field(default_factory=get_utc_now, sa_type=DateTime(timezone=True))


class ViewBookmark(SQLModel, table=True):
    """A saved view of a volume (camera, render settings, slice position). Every bookmark is kept here and belongs to
    the user who made it (`created_by`). It is private (only its owner opens it) unless `is_public` is set, and then
    everybody who can see the volume can open it. A short link (/s/<code>) to a bookmark is a ShareLink whose
    view_query names it ("bookmark=<id>"). `spec` is the validated BookmarkSpec as JSON text.
    Rows made before bookmarks had owners (created_by is None) were all visible to everybody and stay public."""
    id: Optional[int] = Field(default=None, primary_key=True)
    volume_id: int = Field(foreign_key="volume.id", index=True)
    name: str
    spec: str
    is_public: bool = Field(default=False)
    created_by: Optional[int] = Field(default=None, foreign_key="user.id", index=True)
    created_at: datetime = Field(default_factory=get_utc_now, sa_type=DateTime(timezone=True))
    updated_at: datetime = Field(default_factory=get_utc_now, sa_type=DateTime(timezone=True))


class VolumeRegion(SQLModel, table=True):
    """A named region of a volume, in 3D (Tools > Regions of the viewer): a shape (box, ellipsoid, cylinder; see
    helpers/region_stats.py for `spec`) with a colour, a description and the statistics of the voxels inside it.
    Everybody who can see the volume sees its regions; whoever has an account adds them, and changes and deletes their
    own (editors and administrators: all). `visible` is how it opens (each viewer can hide it for themselves).
    The pores of an analysis (kind "pores", helpers/pores.py) are ONE region, however many they are.
    `stats` is JSON ({count, mean, volume, level, voxel_size, unit, computed_at}) or empty: not computed, or the shape
    changed since; `stats_task_id` is the task that computes them when that is too long for a request."""
    id: Optional[int] = Field(default=None, primary_key=True)
    volume_id: int = Field(foreign_key="volume.id", index=True)
    name: str
    color: str = Field(default="#ffb020")
    description: str = Field(default="")
    kind: str
    spec: str
    visible: bool = Field(default=True)
    stats: str = Field(default="")
    stats_task_id: Optional[int] = Field(default=None)
    created_by: Optional[int] = Field(default=None, foreign_key="user.id", index=True)
    created_at: datetime = Field(default_factory=get_utc_now, sa_type=DateTime(timezone=True))
    updated_at: datetime = Field(default_factory=get_utc_now, sa_type=DateTime(timezone=True))


class Mesh(AssetBase, table=True):
    id: Optional[int] = Field(default=None, primary_key=True)
    file_extension: Optional[str] = Field(default="stl")  # file extension, e.g. "stl" or "ply"
    volume_id: Optional[int] = Field(default=None, foreign_key="volume.id", index=True)
    # A mesh made from a volume by "Mesh from volume" (helpers/volume_mesh.py): the volume it was made from and how (JSON:
    # {level, lo, hi, sigma, region, ...}). Both are empty for an uploaded mesh. Unlike volume_id (a mesh uploaded WITH a
    # volume, reached only through it), such a mesh is a dataset of its own in the project; the source may be deleted later.
    derived_from_id: Optional[int] = Field(default=None, index=True)
    derived_spec: str = Field(default="")


class MeshAccess(AssetAccessBase, table=True):
    """Grants a reader visibility into a mesh."""
    id: Optional[int] = Field(default=None, primary_key=True)
    mesh_id: int = Field(foreign_key="mesh.id", index=True)
    can_download: bool = Field(default=False)


class PointCloud(AssetBase, table=True):
    id: Optional[int] = Field(default=None, primary_key=True)
    has_mesh: bool = Field(default=False)


class PointCloudAccess(AssetAccessBase, table=True):
    """Grants a reader visibility into a point cloud."""
    id: Optional[int] = Field(default=None, primary_key=True)
    pointcloud_id: int = Field(foreign_key="pointcloud.id", index=True)


class ShareLink(SQLModel, table=True):
    """Time-limited named/shortened share link granting guest access to one dataset, or to a whole project (its
    report and all its datasets)."""
    id: Optional[int] = Field(default=None, primary_key=True)
    code: str = Field(index=True, unique=True)
    asset_type: str = Field(index=True)  # "project" | "volume" | "mesh" | "pointcloud"
    asset_id: int = Field(index=True)
    view_query: str = Field(default="")
    can_download: bool = Field(default=False)
    min_lod: Optional[int] = Field(default=None)
    created_by: Optional[int] = Field(default=None, foreign_key="user.id")
    created_at: datetime = Field(
        default_factory=get_utc_now,
        sa_type=DateTime(timezone=True)
    )
    expires_at: datetime = Field(
        sa_type=DateTime(timezone=True),
        index=True
    )
    revoked: bool = Field(default=False)
    views_count: int = Field(default=0)


class ShareView(SQLModel, table=True):
    """One opening of a share link (/s/<code>): the log behind the statistics on the admin's Shares page.
    Deleted with its link; old rows are pruned (see routers/shares.py)."""
    id: Optional[int] = Field(default=None, primary_key=True)
    share_id: int = Field(index=True)
    viewed_at: datetime = Field(
        default_factory=get_utc_now,
        sa_type=DateTime(timezone=True),
        index=True,
    )


# ---------- project report page: attachments and images ----------

class ProjectAttachment(SQLModel, table=True):
    """A file an editor attached to a project (a PDF report, raw data, a calibration file, ...). Everybody who can
    see the project sees the list; downloading follows the same rules as downloading a mesh. The file lives in
    <projects>/<slug>/attachments/<stored_name>."""
    id: Optional[int] = Field(default=None, primary_key=True)
    project_id: int = Field(foreign_key="project.id", index=True)
    filename: str                      # the name shown, and the name the browser saves it under
    stored_name: str                   # the file's name on disk (<id>__<safe filename>)
    size: int = 0
    content_type: str = ""             # as the browser reported it; informational only, downloads are always octet-stream
    description: str = ""
    created_by: Optional[int] = Field(default=None, foreign_key="user.id")
    created_at: datetime = Field(default_factory=get_utc_now, sa_type=DateTime(timezone=True))


class ProjectReport(SQLModel, table=True):
    """Who saved a project's report text last, and when (one row per project, made when the first text is saved). The
    markdown itself is the file <projects>/<slug>/report/report.md (see report_store.py), not a column."""
    id: Optional[int] = Field(default=None, primary_key=True)
    project_id: int = Field(foreign_key="project.id", unique=True, index=True)
    updated_by: Optional[int] = Field(default=None, foreign_key="user.id")
    updated_at: datetime = Field(default_factory=get_utc_now, sa_type=DateTime(timezone=True))


class ProjectImage(SQLModel, table=True):
    """An image used in a report's text (written as ![caption](img:<id>)). Lives in <projects>/<slug>/report/<stored_name>."""
    id: Optional[int] = Field(default=None, primary_key=True)
    project_id: int = Field(foreign_key="project.id", index=True)
    filename: str
    stored_name: str
    content_type: str                  # detected from the file itself, never taken from the upload
    size: int = 0
    created_by: Optional[int] = Field(default=None, foreign_key="user.id")
    created_at: datetime = Field(default_factory=get_utc_now, sa_type=DateTime(timezone=True))


# ---------- dual dataset comparison ----------

class Comparison(SQLModel, table=True):
    """Two volumes of one project shown side by side (the compare view, viewers/compare.html), and how B lies relative
    to A: the "Align datasets" task. The alignment is user-guided (landmark pairs and/or a manual nudge, done in the
    browser) and is applied live by the viewer; nothing is resampled or written to disk (see comparisons.py).
    `transform` is JSON: {"matrix": [9] (= s * Q, row-major), "translation": [3], "mode": "rigid" | "similarity",
    "landmarks": [{"a": [x, y, z], "b": [x, y, z]}]}, all in micrometres of each volume's own physical frame (the
    corner of its first voxel is the origin), mapping a point of A to the same point of B: p_B = matrix * p_A + t.
    Visible to whoever can see both volumes; made, aligned and deleted by editors."""
    id: Optional[int] = Field(default=None, primary_key=True)
    project_id: Optional[int] = Field(default=None, foreign_key="project.id", index=True)
    volume_a_id: int = Field(foreign_key="volume.id", index=True)
    volume_b_id: int = Field(foreign_key="volume.id", index=True)
    title: str = Field(default="")
    transform: str = Field(default="")       # "" until the first alignment is saved: then B is placed centre on centre
    status: str = Field(default="draft")     # "draft" (not aligned yet) | "aligned"
    created_by: Optional[int] = Field(default=None, foreign_key="user.id")
    created_at: datetime = Field(default_factory=get_utc_now, sa_type=DateTime(timezone=True))
    updated_by: Optional[int] = Field(default=None, foreign_key="user.id")
    updated_at: datetime = Field(default_factory=get_utc_now, sa_type=DateTime(timezone=True))


# ---------- processing tasks ----------

class TaskStatus(str, enum.Enum):
    queued = "queued"
    running = "running"
    ready = "ready"
    failed = "failed"
    expired = "expired"      # it finished, and its result has been deleted after VG_EXPORT_RETENTION_HOURS


class ProcessingTask(SQLModel, table=True):
    """Work done on a volume or a project in the background whose result is a file to download (see processing.py).
    `kind` names what is done (\"tiff_export\" of a volume, \"report_pdf\" of a project), `params` holds its settings as
    JSON. The title and slug of the volume (or project) are copied in, so a line stays readable in the list while it is
    renamed. A task of a project has project_id set and volume_id 0; its result is kept in <projects>/<slug>/exports/."""
    id: Optional[int] = Field(default=None, primary_key=True)
    kind: str = Field(index=True)
    volume_id: int = Field(default=0, index=True)   # 0 for a task of a project (the column predates those: NOT NULL)
    volume_slug: str = ""
    volume_title: str = ""
    project_id: Optional[int] = Field(default=None, index=True)   # set for the tasks of a project ("report_pdf")
    project_slug: str = ""
    project_title: str = ""
    params: str = Field(default="{}")
    status: TaskStatus = Field(default=TaskStatus.queued, index=True)
    status_log: str = Field(default="")
    progress_done: int = 0
    progress_total: int = 0
    result_name: Optional[str] = None      # file name inside <volumes>/<slug>/exports/ while the result exists
    download_name: Optional[str] = None    # the name the browser saves it under
    result_bytes: Optional[int] = None
    created_by: Optional[int] = Field(default=None, foreign_key="user.id")
    created_at: datetime = Field(default_factory=get_utc_now, sa_type=DateTime(timezone=True))
    started_at: Optional[datetime] = Field(default=None, sa_type=DateTime(timezone=True))
    finished_at: Optional[datetime] = Field(default=None, sa_type=DateTime(timezone=True))
    expires_at: Optional[datetime] = Field(default=None, sa_type=DateTime(timezone=True))

    def queue_failed(self, message: str) -> None:
        """Called by jobs.dispatch when the job could not be queued."""
        self.status = TaskStatus.failed
        self.status_log = (self.status_log or "") + f"{message}\n"
