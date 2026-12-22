from typing import Dict, Literal, Optional, List
from datetime import datetime
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from .models import Role, AssetStatus, TaskStatus


class Token(BaseModel):
    access_token: str
    token_type: str = "bearer"
    role: Role
    username: str


class SessionInfo(BaseModel):
    """Who is signed in (GET /api/auth/me) and what a sign-in answers with. The browser's credential is the HttpOnly
    cookie, which scripts cannot read: this is all the frontend gets to know. `access_token`/`token_type` are only
    present while VG_ALLOW_BEARER_AUTH is on (API / CLI clients). `desktop` is true in the desktop edition only
    (VG_DESKTOP; the frontend then leaves out what a single local user has no use for), absent otherwise."""
    username: str
    role: Role
    access_token: Optional[str] = None
    token_type: Optional[str] = None
    desktop: Optional[bool] = None
    read_only: Optional[bool] = None  # VG_READ_ONLY (the desktop viewer): the UI offers no changes


class UserCreate(BaseModel):
    """A new account has no password: the response carries the link with which its user sets one."""
    username: str = Field(min_length=1, max_length=150)
    role: Role = Role.reader

    @field_validator("username")
    @classmethod
    def _strip_username(cls, v: str) -> str:
        v = v.strip()
        if not v:
            raise ValueError("Username must not be empty")
        return v


class UserRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: int
    username: str
    role: Role
    disabled: bool
    pending: bool = False  # created by an admin, no password set yet


class UserLink(BaseModel):
    """What an admin gets after creating an account or asking for a password reset: the one-time token (the
    page builds the link /set-password.html#token=<token> from it). It is shown once; only its hash is kept."""
    user: UserRead
    token: str
    purpose: Literal["setup", "reset"]
    expires_at: datetime


class SetPasswordCheck(BaseModel):
    token: str


class SetPasswordInfo(BaseModel):
    username: str
    purpose: Literal["setup", "reset"]
    expires_at: datetime


class SetPassword(BaseModel):
    token: str
    password: str


class PasswordChange(BaseModel):
    current_password: str
    new_password: str


class AuditEventRead(BaseModel):
    id: int
    at: datetime
    actor_id: Optional[int] = None
    actor_name: str = ""
    action: str
    target_type: str = ""
    target_id: Optional[int] = None
    target_name: str = ""
    detail: dict = {}
    ip: str = ""


class AuditPage(BaseModel):
    events: List[AuditEventRead]
    next_before: Optional[int] = None  # pass as `before` for the next (older) page; None at the end


class UserUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")  # (an admin no longer sets other people's passwords: they use a link)
    role: Optional[Role] = None
    disabled: Optional[bool] = None


class AssetRead(BaseModel):
    id: int
    slug: str
    title: str
    description: str
    created_at: str
    status: AssetStatus
    status_log: List[str] = []
    can_download: bool = False
    # True when a thumbnail image is stored: fetch it from <asset api>/{id}/thumbnail
    has_thumbnail: bool = False
    # The project the dataset belongs to, only for someone who may see that project (else None, so a user who was
    # given just this dataset never learns that the project exists).
    project_id: Optional[int] = None
    project_title: Optional[str] = None
    tags: List[str] = []


class VolumeRead(AssetRead):
    has_mesh: bool
    # Processing state of the attached mesh (it goes through the regular mesh
    # pipeline); None when the volume has no mesh or only a legacy raw file.
    mesh_status: Optional[AssetStatus] = None
    mesh_status_log: List[str] = []
    num_lod_levels: Optional[int] = None
    # Set for a volume made by the Filter layout's "Create dataset": the volume it was made from (None when that was
    # deleted or the reader may not see it) and the names of the filters that were applied.
    derived_from_id: Optional[int] = None
    derived_from_title: Optional[str] = None
    derived_filters: List[str] = []
    derived_level: Optional[int] = None
    # whether the signed-in person may delete this volume although they are not an editor (they made it)
    can_delete: bool = False


class AssetUpdate(BaseModel):
    """Editable details of a dataset or project. Only the fields that are sent are changed."""
    title: Optional[str] = None
    description: Optional[str] = None
    tags: Optional[List[str]] = None


class FolderRead(BaseModel):
    id: int
    name: str
    parent_id: Optional[int] = None


class FolderCreate(BaseModel):
    name: str
    parent_id: Optional[int] = None


class FolderUpdate(BaseModel):
    """Only the fields that are sent are changed; `"parent_id": null` moves the folder to the top level."""
    name: Optional[str] = None
    parent_id: Optional[int] = None


class FolderItemRef(BaseModel):
    item_type: Literal["project", "volume", "mesh", "pointcloud"]
    item_id: int


class FolderItemRead(FolderItemRef):
    folder_id: int


class FolderItemMove(FolderItemRef):
    """Files an item in one of the caller's folders; `"folder_id": null` takes it out (back to the top level)."""
    folder_id: Optional[int] = None


# ---------- projects ----------

class ProjectCreate(BaseModel):
    title: str
    slug: Optional[str] = None        # made from the title when absent
    description: str = ""
    tags: List[str] = []


class ProjectDatasetRead(BaseModel):
    type: Literal["volume", "mesh", "pointcloud"]
    id: int
    slug: str
    title: str
    description: str = ""
    status: AssetStatus
    has_thumbnail: bool = False
    tags: List[str] = []
    created_at: str
    derived_from_id: Optional[int] = None   # a filtered copy of that volume (the Filter layout's Create dataset)


class ProjectRead(BaseModel):
    id: int
    slug: str
    title: str
    description: str = ""
    tags: List[str] = []
    created_at: str
    # True when the project has its own thumbnail or one of its datasets has: fetch it from /api/projects/{id}/thumbnail
    has_thumbnail: bool = False
    has_report: bool = False
    dataset_count: int = 0
    datasets: List[ProjectDatasetRead] = []


class AssetStatusRead(BaseModel):
    id: int
    status: AssetStatus
    status_log: List[str] = []


class MeshRead(AssetRead):
    pass


class PointCloudRead(AssetRead):
    pass


class AccessGrant(BaseModel):
    user_id: int
    can_download: bool = False
    can_process: bool = False   # projects only: may also make filtered copies of the project's volumes


class ProjectGrantRead(UserRead):
    """A person with access to a project, and whether an editor also allowed them to make filtered copies."""
    can_process: bool = False


class ProcessGrant(BaseModel):
    can_process: bool


class GrantedUserRead(BaseModel):
    id: int
    username: str
    can_download: bool = False


class FileAccessUrl(BaseModel):
    url: str
    expires_in_minutes: int
    version: Optional[str] = None


class ShareConfigRead(BaseModel):
    min_length: int
    max_length: int
    suggested_code: str


class ShareLinkCreate(BaseModel):
    code: Optional[str] = None
    asset_type: str  # "project" | "volume" | "mesh" | "pointcloud"
    asset_id: int
    expires_in_minutes: int = 1440  # default 24 hours; 0 = never expires
    view_query: str = ""
    can_download: bool = False
    min_lod: Optional[int] = None


class ShareLinkRead(BaseModel):
    id: int
    code: str
    url: str
    asset_type: str
    asset_id: int
    view_query: str = ""
    can_download: bool = False
    min_lod: Optional[int] = None
    created_at: str
    expires_at: str
    never_expires: bool = False
    revoked: bool = False
    expired: bool = False
    views_count: int = 0


# ---------- saved ways of showing a volume (camera paths etc.) ----------

class KeyTfPoint(BaseModel):
    x: float = Field(ge=0, le=1)
    y: float = Field(ge=0, le=1)


class KeyTfStop(BaseModel):
    pos: float = Field(ge=0, le=1)
    color: str = Field(pattern=r"^#[0-9a-fA-F]{6}$")


class KeyTf(BaseModel):
    """The transfer function a view of a camera path carries: colour map (a built-in preset, or "custom" with
    colour stops), opacity curve, window and density. Between two views these blend."""
    preset: Literal["coolwarm", "grayscale", "grayscale-inverted", "hot", "cool", "viridis", "plasma", "seismic", "custom"]
    colorStops: Optional[List[KeyTfStop]] = Field(default=None, min_length=2, max_length=64)
    points: List[KeyTfPoint] = Field(min_length=2, max_length=64)
    windowCenter: Optional[float] = Field(default=None, ge=0, le=1)
    windowWidth: Optional[float] = Field(default=None, gt=0, le=1)
    densityScale: Optional[float] = Field(default=None, gt=0, le=100)

    @model_validator(mode="after")
    def _custom_needs_stops(self):
        if self.preset == "custom" and not self.colorStops:
            raise ValueError('the "custom" colour map needs colour stops')
        return self


class CropShapeSpec(BaseModel):
    """One crop shape (a plane, cube, cylinder or sphere) as the 3D view's Crop panel has it: `center` is a fraction
    (0..1) of the volume box, `size` is in units of the volume's longest side, `rotation` is Euler degrees."""
    type: Literal["plane", "box", "cylinder", "sphere"]
    mode: Literal["inside", "outside"] = "inside"      # which part is removed
    enabled: bool = True
    center: List[float] = Field(min_length=3, max_length=3)
    size: List[float] = Field(min_length=3, max_length=3)
    rotation: List[float] = Field(min_length=3, max_length=3)

    @model_validator(mode="after")
    def _ranges(self):
        if any(not (0.0 <= x <= 1.0) for x in self.center):
            raise ValueError("a crop shape's centre is a fraction between 0 and 1")
        if any(not (0.0 <= x <= 1.0) for x in self.size):
            raise ValueError("a crop shape's size is a fraction between 0 and 1")
        if any(not (-360.0 <= x <= 360.0) for x in self.rotation):  # NaN fails these too
            raise ValueError("a crop shape's rotation is in degrees, between -360 and 360")
        return self


class PoseSpec(BaseModel):
    """A camera pose of the 3D view: eye = target + back * distance; `up` is the camera's up vector."""
    back: List[float] = Field(min_length=3, max_length=3)
    up: List[float] = Field(min_length=3, max_length=3)
    distance: float = Field(gt=0, lt=1e9)
    target: List[float] = Field(min_length=3, max_length=3)
    name: Optional[str] = Field(default=None, max_length=80)     # where it came from, e.g. a bookmark's name
    # The clipping box of the 3D view at this pose, as fractions (0..1) of the volume along x, y, z. Both or
    # neither: a pose without a box leaves the clipping as it is.
    clipMin: Optional[List[float]] = Field(default=None, min_length=3, max_length=3)
    clipMax: Optional[List[float]] = Field(default=None, min_length=3, max_length=3)
    # The transfer function at this pose; a pose without one leaves it as it is.
    tf: Optional[KeyTf] = None
    # The crop shapes that are on at this pose (an empty list: no cropping); a pose without the field leaves them as
    # they are. At most one shape per kind.
    crop: Optional[List[CropShapeSpec]] = Field(default=None, max_length=4)
    # When this view is reached, as a fraction 0..1 of one pass of the path (all views have it, or none: then they
    # are spread evenly).
    at: Optional[float] = Field(default=None, ge=0, le=1)

    @field_validator("back", "up", "target")
    @classmethod
    def _finite(cls, v):
        if any(x != x or abs(x) > 1e9 for x in v):  # NaN or absurdly large
            raise ValueError("coordinates must be finite numbers")
        return v

    @field_validator("clipMin", "clipMax")
    @classmethod
    def _fractions(cls, v):
        if v is not None and any(not (0.0 <= x <= 1.0) for x in v):  # NaN fails this too
            raise ValueError("clipping bounds are fractions between 0 and 1")
        return v

    @field_validator("crop")
    @classmethod
    def _one_per_kind(cls, v):
        if v is not None and len({s.type for s in v}) != len(v):
            raise ValueError("a view has at most one crop shape of each kind")
        return v

    @model_validator(mode="after")
    def _clip_pair(self):
        if (self.clipMin is None) != (self.clipMax is None):
            raise ValueError("clipMin and clipMax go together")
        if self.clipMin is not None and any(lo > hi for lo, hi in zip(self.clipMin, self.clipMax)):
            raise ValueError("clipMin must not be above clipMax")
        return self


class PlaybackSpec(BaseModel):
    """How to show a volume on screen: a 3D turntable, a 3D camera path or a sweep through the slices."""
    kind: Literal["turntable", "path", "slices"]
    duration: float = Field(default=20, ge=1, le=3600)          # seconds for one pass (3D)
    end: Literal["stop", "return", "pingpong"] = "return"       # what happens at the end of a pass
    ease: Literal["smooth", "linear"] = "smooth"
    angle: float = Field(default=360, ge=1, le=3600)             # turntable: degrees per pass
    direction: Literal[1, -1] = 1
    # turntable: what it turns about. "up" is the viewer's up axis through the point looked at; the others run through
    # the centre of the volume: its x, y, z axes, the vertical / horizontal of the screen, the line of sight.
    turn_axis: Literal["up", "x", "y", "z", "screen-up", "screen-right", "view"] = "up"
    keys: List[PoseSpec] = Field(default_factory=list, max_length=200)
    start: Optional[PoseSpec] = None                             # turntable: begin from this view (else the current one)
    axis: Optional[Literal["xy", "xz", "yz"]] = None             # slice sweep
    from_index: int = Field(default=0, ge=0, le=1_000_000)
    to_index: int = Field(default=0, ge=0, le=1_000_000)
    step: int = Field(default=1, ge=1, le=100_000)
    speed: float = Field(default=10, gt=0, le=240)               # slices per second
    preload: bool = True                                         # 3D: load the data of the whole path before playing (never used for slices)
    pause_on_touch: bool = True

    @model_validator(mode="after")
    def _key_times(self):
        timed = [k.at for k in self.keys if k.at is not None]
        if timed and len(timed) != len(self.keys):
            raise ValueError("either all views of a path have a time or none")
        if any(b < a for a, b in zip(timed, timed[1:])):
            raise ValueError("the views of a path must be in time order")
        return self


class SavedShortLink(BaseModel):
    """The short link (/s/<code>) that opens a bookmark or a saved path (one at most), shown to editors and admins."""
    id: int
    code: str
    expires_at: str
    never_expires: bool = False
    views_count: int = 0


class PathWrite(BaseModel):
    name: str
    spec: PlaybackSpec
    is_public: Optional[bool] = None      # on create: None = private; on update: None = unchanged


class PathPatch(BaseModel):
    """Changes the name and/or who can open a saved path, without sending the path again."""
    name: Optional[str] = None
    is_public: Optional[bool] = None


class PathRead(BaseModel):
    id: int
    name: str
    spec: PlaybackSpec
    is_public: bool = False
    mine: bool = False                    # made by the caller
    can_edit: bool = False                # the caller may rename, change or delete it
    short_links: int = 0                  # short /s/ links that open it and still work (shown to those who can edit it)
    short_link: Optional[SavedShortLink] = None   # the (newest) working one, for editors and admins
    created_at: str
    updated_at: str
    created_by_name: Optional[str] = None


# ---------- saved views (bookmarks) ----------

class TfPoint(BaseModel):
    x: float
    y: float


class TfColorStop(BaseModel):
    """One colour stop of a custom colour map (kiln-render patch 0007): position 0..1 and #rrggbb."""
    pos: float = Field(ge=0, le=1)
    color: str = Field(pattern=r"^#[0-9a-fA-F]{6}$")


class BookmarkOptions(BaseModel):
    """The 3D render settings of a view, named as the viewer names them."""
    mode: Optional[Literal["dvr", "mip", "iso", "lod"]] = None
    windowCenter: Optional[float] = None
    windowWidth: Optional[float] = None
    densityScale: Optional[float] = None
    isoValue: Optional[float] = None
    tfPreset: Optional[str] = Field(default=None, max_length=40)
    tfPoints: Optional[List[TfPoint]] = Field(default=None, max_length=64)
    tfColorStops: Optional[List[TfColorStop]] = Field(default=None, max_length=64)   # the colours when tfPreset is "custom"
    upAxis: Optional[Literal["x", "y", "z", "-x", "-y", "-z"]] = None
    cam: Optional[List[float]] = Field(default=None, max_length=12)   # 3, 6 or 12 numbers (a rolled view has 12)
    clipMin: Optional[List[float]] = Field(default=None, min_length=3, max_length=3)
    clipMax: Optional[List[float]] = Field(default=None, min_length=3, max_length=3)
    # The crop shapes of the 3D view (all kinds, switched on or off, as the viewer reports them); a bookmark made
    # before they were saved has none and leaves the cropping as it is when it is opened.
    crop: Optional[List[CropShapeSpec]] = Field(default=None, max_length=4)
    showWireframe: Optional[bool] = None
    showAxis: Optional[bool] = None

    @field_validator("crop")
    @classmethod
    def _crop_one_per_kind(cls, v):
        if v is not None and len({s.type for s in v}) != len(v):
            raise ValueError("a view has at most one crop shape of each kind")
        return v

    @field_validator("cam")
    @classmethod
    def _cam_len(cls, v):
        if v is not None and len(v) not in (3, 6, 12):
            raise ValueError("cam has 3, 6 or 12 numbers")
        return v


ANNOTATION_PARAMS = ("meas", "roi", "notes")  # the slice views' parameters that hold what a person drew or wrote (see frontend/js/slice/cursor.js)
ANNOTATION_PARAM_LIMIT = 20000


class BookmarkSpec(BaseModel):
    options: BookmarkOptions
    pose: Optional[PoseSpec] = None                  # the camera as a pose: what a path uses as a keyframe
    min_level: Optional[int] = Field(default=None, ge=0, le=64)
    slices: Optional[dict[str, str]] = None          # the slice views' own parameters (layout, cursor, window, ...)
    thumb: Optional[str] = Field(default=None, max_length=60000)

    @field_validator("slices")
    @classmethod
    def _slices_small(cls, v):
        # The measurements, regions of interest and pinned notes of the slice views travel in the same dict; they may be longer
        # than the other parameters (20 notes of 140 characters, percent-encoded, are about 17000 characters).
        if v is not None and (len(v) > 20 or any(len(k) > 20 or len(x) > (ANNOTATION_PARAM_LIMIT if k in ANNOTATION_PARAMS else 4000) for k, x in v.items())):
            raise ValueError("slice parameters too large")
        return v

    @field_validator("thumb")
    @classmethod
    def _thumb_is_jpeg(cls, v):
        if v is not None and not v.startswith("data:image/jpeg;base64,"):
            raise ValueError("the thumbnail must be a JPEG data URL")
        return v


class BookmarkWrite(BaseModel):
    name: str
    spec: BookmarkSpec
    is_public: Optional[bool] = None      # on create: None = private; on update: None = unchanged


class BookmarkPatch(BaseModel):
    """Changes the name and/or who can open a bookmark, without sending its view again."""
    name: Optional[str] = None
    is_public: Optional[bool] = None


class BookmarkRead(BaseModel):
    id: int
    name: str
    spec: BookmarkSpec
    is_public: bool = False
    mine: bool = False                    # made by the caller
    can_edit: bool = False                # the caller may rename, change or delete it
    short_links: int = 0                  # short /s/ links that open it and still work (shown to those who can edit it)
    short_link: Optional[SavedShortLink] = None   # the (newest) working one, for editors and admins
    created_at: str
    updated_at: str
    created_by_name: Optional[str] = None


# ---------- named regions of interest of a volume (routers/regions.py, helpers/region_stats.py) ----------

RegionKind = Literal["box", "ellipsoid", "cylinder", "grown", "mask", "pores", "rectangle", "ellipse", "polygon"]
_HEX_COLOR = r"^#[0-9a-fA-F]{6}$"


class RegionShape(BaseModel):
    """In voxel coordinates of level 0 (voxel i covers [i, i + 1)); see helpers/region_stats.py. A shape has `center` and
    `half` (and `axis`, a cylinder; `rotation` when turned); a grown region `seed`, `plane`, `lo`, `hi`, `connectivity` (and
    `bbox`, the server's); an imported one (kind "mask") `level`, `bbox`, `label` and `source`, all the server's; a slice region
    (rectangle, ellipse, polygon) `plane`, `index` (its slice), `thickness` (slices, centred on it) and `points` ([u, v] in
    the plane's axes: two opposite corners, or a polygon's corners); the pores of an analysis (kind "pores") their settings
    (PoresWrite), `bbox`, and what was found (`pores`, `porosity`), all the server's."""
    center: Optional[List[float]] = Field(default=None, min_length=3, max_length=3)
    half: Optional[List[float]] = Field(default=None, min_length=3, max_length=3)
    axis: Optional[Literal["x", "y", "z"]] = None    # cylinders
    seed: Optional[List[float]] = Field(default=None, min_length=3, max_length=3)
    plane: Optional[Literal["xy", "xz", "yz"]] = None
    lo: Optional[float] = None
    hi: Optional[float] = None
    connectivity: Optional[int] = None
    bbox: Optional[List[List[int]]] = None
    mode: Optional[Literal["slice", "3d"]] = None     # grown: on its slice (default) or through the volume
    level: Optional[int] = Field(default=None, ge=0, le=64)   # grown in 3D: the level it is grown at
    max_voxels: Optional[int] = Field(default=None, ge=1)     # grown in 3D: stop when it would be larger
    rotation: Optional[List[float]] = Field(default=None, min_length=4, max_length=4)   # shapes: turned (quaternion w x y z)
    label: Optional[int] = None                               # imported: the value of its voxels in the file
    source: Optional[str] = None                              # imported: the file's name
    index: Optional[float] = None                             # slice regions: the slice (level 0, along the plane's normal)
    thickness: Optional[int] = Field(default=None, ge=1)   # slice regions: how many slices, centred on `index`
    points: Optional[List[List[float]]] = Field(default=None, max_length=64)   # slice regions: [u, v] each
    sigma: Optional[float] = None                             # pores: the smoothing before the threshold (voxels of `level`)
    min_voxels: Optional[int] = None                          # pores: smaller voids are not counted
    edge: Optional[Literal["drop", "keep"]] = None            # pores: voids that reach the edge of what is analysed
    region_id: Optional[int] = None                           # pores: only inside this region (its name as it was then)
    region_name: Optional[str] = None
    split: Optional[bool] = None                              # pores: what else was asked for (PoresWrite)
    split_radius: Optional[int] = None
    shape: Optional[bool] = None
    network: Optional[bool] = None
    thickness_map: Optional[bool] = None
    spatial: Optional[bool] = None
    pores: Optional[int] = None                               # pores: how many were found
    porosity: Optional[float] = None                          # pores: 0..1


class RegionWrite(BaseModel):
    name: str = Field(max_length=200)
    kind: RegionKind
    spec: RegionShape
    color: str = Field(default="#ffb020", pattern=_HEX_COLOR)
    description: str = Field(default="", max_length=4000)
    visible: bool = True


class RegionPatch(BaseModel):
    """Only what is given changes. A new `spec` (or `kind`) makes the statistics out of date: they are cleared."""
    name: Optional[str] = Field(default=None, max_length=200)
    kind: Optional[RegionKind] = None
    spec: Optional[RegionShape] = None
    color: Optional[str] = Field(default=None, pattern=_HEX_COLOR)
    description: Optional[str] = Field(default=None, max_length=4000)
    visible: Optional[bool] = None


class RegionExportRequest(BaseModel):
    # object: the shape itself (.vgobj, its position and size), at no level (one region, or every shape in one file); zarr: every region, as OME-Zarr labels in a ZIP
    format: Literal["nrrd", "tiff", "object", "zarr"] = "nrrd"
    level: int = Field(default=0, ge=0, le=64)


class RegionFiles(BaseModel):
    """Where the 3D view reads the regions' label images: `{labels}/{region id}/{version}/` is an OME-Zarr label image."""
    labels: str
    expires_in_minutes: int


class RegionExportUrl(BaseModel):
    url: str
    voxels: int
    left_out: int = 0       # every region as VG objects: how many have no shape (grown, imported) and are not in the file


class RegionStatsRequest(BaseModel):
    level: int = Field(default=0, ge=0, le=64)      # the level the statistics are computed at (0: full resolution)
    keys: Optional[List[str]] = Field(default=None, max_length=200)  # which (GET /api/stats/catalogue); None: the default ones
    groups: List[str] = Field(default=[], max_length=16)             # and every one of these groups (the catalogue's)
    reference_id: Optional[int] = None                               # the region the "reference" group compares with


class StatsCurve(BaseModel):
    x: List[float]
    y: List[float]


class StatsReference(BaseModel):
    id: Optional[int] = None
    name: str


class StatsSettings(BaseModel):
    groups: List[str] = []                       # beyond the basic ones
    gray_levels: Optional[int] = None            # textures: the steps the values were put in
    reference: Optional[StatsReference] = None   # what SNR and CNR were taken against


class RegionStats(BaseModel):
    """The statistics of a set of voxels (helpers/stats.py), for every kind of region: `values` by catalogue key (count,
    volume, mean, sd, min, max, median ...; volume in the volume's unit cubed), `exact` false for one taken from a
    subsample (the median of a very large region)."""
    values: Dict[str, Optional[float]]
    exact: Dict[str, bool] = {}
    keys: List[str] = []
    level: int
    voxel_size: List[float]
    unit: Optional[str] = None
    computed_at: str
    seconds: Optional[float] = None
    # power_spectrum (cycles per unit of length), autocorrelation (by distance), radial_profile (0 centre, 1 outermost)
    curves: Dict[str, StatsCurve] = {}
    settings: Optional[StatsSettings] = None


class StatDef(BaseModel):
    key: str
    label: str
    title: str
    kind: Literal["count", "value", "length", "area", "volume", "per_length"]
    scope: Literal["all", "slice"]
    default: bool
    group: str = "basic"


class StatsCatalogue(BaseModel):
    stats: List[StatDef]


class StatsSelection(BaseModel):
    """Which voxels: a saved region (`region_id`), or a shape given here (`kind` box, ellipsoid, cylinder, rectangle, ellipse
    or polygon and its `spec`, as a region's)."""
    region_id: Optional[int] = None
    kind: Optional[Literal["box", "ellipsoid", "cylinder", "rectangle", "ellipse", "polygon"]] = None
    spec: Optional[RegionShape] = None


class StatsRequest(BaseModel):
    selection: StatsSelection
    level: int = Field(default=0, ge=0, le=64)
    keys: Optional[List[str]] = Field(default=None, max_length=200)
    groups: List[str] = Field(default=[], max_length=16)
    reference_id: Optional[int] = None


class StatsResponse(BaseModel):
    """`ready` with `stats`, or (a saved region too large to compute in the request) `queued` / `running` with the task
    that computes them into the region (`task_id`; GET the region, or the task, to follow it)."""
    state: Literal["ready", "queued", "running"]
    stats: Optional[RegionStats] = None
    task_id: Optional[int] = None
    region_id: Optional[int] = None


class PoresWrite(BaseModel):
    """A pore analysis to run (helpers/pores.py): the voids whose smoothed value is in [lo, hi] (lo None: up to hi)."""
    name: str = Field(max_length=200)
    color: str = Field(default="#4cc9f0", pattern=_HEX_COLOR)
    description: str = Field(default="", max_length=4000)
    level: int = Field(default=0, ge=0, le=64)
    lo: Optional[float] = None
    hi: float
    sigma: float = 0
    min_voxels: int = 27
    connectivity: Literal[6, 26] = 26
    edge: Literal["drop", "keep"] = "drop"
    region_id: Optional[int] = None
    split: bool = False               # cut the voids where they are narrow (SNOW): a pore is then a part of a void
    split_radius: int = 4             # ... with centres at least so many voxels apart (2..12)
    shape: bool = False               # surface and sphericity of each pore
    network: bool = False             # the throats between the split pores
    thickness_map: bool = False       # the local thickness (the largest sphere inside the void at each place)
    spatial: bool = False             # the two-point correlation and the porosity by the size of the sample


class PoresMethods(BaseModel):
    """What this server can do beyond finding the pores."""
    porespy: bool                     # split, network, thickness_map and spatial


class PoresThickness(BaseModel):
    diameter: List[float]
    volume: List[float]               # the void volume of each


class PoresCorrelation(BaseModel):
    distance: List[float]
    probability: List[float]


class PoresRev(BaseModel):
    size: List[float]                 # the side of the cubes
    mean: List[float]                 # their porosity: the mean, and where the middle 90 % of them are
    low: List[float]
    high: List[float]


class PoresSpatial(BaseModel):
    """Measured in the largest box without the air around the sample; long scans are thinned out (`voxel_size`)."""
    box: List[int]                    # voxels of `voxel_size`, x y z
    voxel_size: float
    porosity: float
    correlation: PoresCorrelation
    rev: PoresRev


class PoresSummary(BaseModel):
    """Volumes and lengths in the volume's unit."""
    pores: int
    pore_voxels: int
    analysed_voxels: int              # without the voids left out as the outside
    porosity: Optional[float] = None  # 0..1
    pore_volume: float
    analysed_volume: float
    outside_voxels: int
    small_voids: int                  # voids below min_voxels: counted as material
    small_voxels: int
    at_edge: int
    diameter_min: Optional[float] = None      # equivalent diameters: of the sphere of the same volume
    diameter_median: Optional[float] = None
    diameter_max: Optional[float] = None
    voids: Optional[int] = None               # split: how many voids the pores were cut from
    surface: Optional[float] = None
    sphericity_median: Optional[float] = None
    throats: Optional[int] = None
    throats_mean: Optional[float] = None      # per pore
    throat_median: Optional[float] = None     # the diameter of the largest sphere that passes
    thickness_mean: Optional[float] = None
    voxel_size: List[float]
    unit: Optional[str] = None


class PoresHistogram(BaseModel):
    edges: List[float]                # equivalent diameter, one more than there are bins
    counts: List[int]
    volumes: List[float]


class PoresProfile(BaseModel):
    z: List[float]                    # level-0 slices
    porosity: List[Optional[float]]


class PoresRead(BaseModel):
    region_id: int
    summary: PoresSummary
    histogram: PoresHistogram
    profile: PoresProfile
    thickness: Optional[PoresThickness] = None
    spatial: Optional[PoresSpatial] = None


class PoreRow(BaseModel):
    id: int
    voxels: int
    volume: float
    diameter: float
    center: List[float]               # the centroid, in voxel coordinates of level 0
    mean: float
    axes: List[float]                 # of the ellipsoid with the same second moments, longest first
    edge: bool
    void: Optional[int] = None        # split: the void it is a part of
    area: Optional[float] = None
    sphericity: Optional[float] = None
    inscribed: Optional[float] = None         # the diameter of the largest sphere inside
    thickness: Optional[float] = None         # the mean local thickness
    throats: Optional[int] = None


class PoreRows(BaseModel):
    total: int
    offset: int
    rows: List[PoreRow]


class ThroatRow(BaseModel):
    id: int
    a: int                            # the two pores it joins
    b: int
    area: float
    inscribed: float
    length: float                     # between the pores' centroids
    center: List[float]               # in voxel coordinates of level 0


class ThroatRows(BaseModel):
    total: int
    offset: int
    rows: List[ThroatRow]


class RegionMask(BaseModel):
    """A grown region on its slice at `level`: the crop [u0, u0 + width) x [v0, v0 + height) of the slice `index` (along
    the plane's normal), as run lengths read row by row (v), starting with a run of voxels outside."""
    plane: str
    index: int
    level: int
    scale: List[float]                              # level-0 voxels per voxel of the level (x, y, z)
    u0: int
    v0: int
    width: int
    height: int
    runs: List[int]


class RegionRead(BaseModel):
    id: int
    volume_id: int
    name: str
    kind: RegionKind
    spec: RegionShape
    color: str
    description: str = ""
    visible: bool = True
    stats: Optional[RegionStats] = None
    # "none" (not computed, or the shape changed since), "ready", "queued" / "running" (a task computes them: task_id),
    # "failed" (stats_error says why)
    stats_state: Literal["none", "ready", "queued", "running", "failed"] = "none"
    stats_error: Optional[str] = None
    task_id: Optional[int] = None
    progress: Optional[float] = None                # 0..1 while a task runs
    mine: bool = False
    can_edit: bool = False
    created_by_name: Optional[str] = None
    created_at: str
    updated_at: str


# ---------- administration: share links with statistics, and disk usage ----------

class ShareStatsRead(BaseModel):
    views_total: int
    views_24h: int
    views_7d: int
    views_30d: int
    first_viewed_at: Optional[str] = None     # from the view log, which starts when this was introduced
    last_viewed_at: Optional[str] = None
    daily: List[int]                          # views per day over the last 14 days, oldest first, today last


class RelatedAssetRead(BaseModel):
    type: str
    id: int
    title: str
    slug: str
    bytes: Optional[int] = None               # on disk


class ShareAssetRead(BaseModel):
    type: str
    id: int
    exists: bool                              # False when the asset was deleted after the link was made
    title: Optional[str] = None
    slug: Optional[str] = None
    status: Optional[str] = None
    bytes: Optional[int] = None               # on disk
    created_by_name: Optional[str] = None
    has_thumbnail: bool = False


class ShareAdminRead(BaseModel):
    id: int
    code: str
    url: str
    state: Literal["active", "expired", "revoked"]
    created_at: str
    expires_at: str
    never_expires: bool
    seconds_left: Optional[int] = None        # None for a link that never expires or has ended
    created_by_name: Optional[str] = None
    can_download: bool
    min_lod: Optional[int] = None
    view_query: str = ""
    asset: ShareAssetRead
    stats: ShareStatsRead
    related: List[RelatedAssetRead] = Field(default_factory=list)   # a volume's meshes, or a mesh's volume
    paths_count: int = 0                      # saved paths / bookmarks of the volume (what a link may open)
    bookmarks_count: int = 0
    sibling_links: int = 0                    # other share links to the same asset


class ShareAdminSummary(BaseModel):
    total: int
    active: int
    expired: int
    revoked: int
    never_expire: int
    orphaned: int                             # links whose asset no longer exists
    views_total: int
    views_24h: int
    views_7d: int
    views_30d: int
    assets_shared: int
    bytes_shared: int                         # on disk, each shared asset counted once


class ShareAdminOverview(BaseModel):
    summary: ShareAdminSummary
    shares: List[ShareAdminRead]


class DiskRead(BaseModel):
    total: int
    used: int
    free: int


class StorageEntryRead(BaseModel):
    key: str
    label: str
    bytes: int                                # on disk
    apparent_bytes: int                       # sum of the file sizes
    files: int


class AssetStorageRead(BaseModel):
    asset_type: str
    asset_id: int
    slug: str
    bytes: int
    apparent_bytes: int
    files: int
    entries: List[StorageEntryRead]
    raw_bytes: Optional[int] = None           # volumes: the full-resolution voxels without compression
    ratio: Optional[float] = None             # raw_bytes / the LOD 0 bricks
    disk: Optional[DiskRead] = None           # administrators only
    data_bytes: Optional[int] = None          # administrators only: everything the assets of this kind take


class StorageAssetRow(BaseModel):
    type: str
    id: int
    title: str
    slug: str
    status: str
    bytes: int
    files: int


class StorageLeftover(BaseModel):
    type: str
    slug: str
    bytes: int
    files: int


class StorageOverviewRead(BaseModel):
    disk: Optional[DiskRead] = None
    processing_disk: Optional[DiskRead] = None   # None when the scratch folder is on the same disk
    kind_bytes: dict[str, int]                   # project / volume / mesh / pointcloud
    database_bytes: int
    staging_bytes: int                           # uploads waiting to be claimed
    processing_bytes: int                        # scratch space of running conversions
    assets: List[StorageAssetRow]
    leftovers: List[StorageLeftover]             # folders in the data directory that no asset points at
    missing: List[StorageAssetRow]               # ready assets whose folder is gone
    scanned_at: str


# ---------- project report page ----------

MAX_REPORT_CHARS = 1_000_000


class AttachmentRead(BaseModel):
    id: int
    filename: str
    size: int
    content_type: str = ""
    description: str = ""
    created_at: str
    created_by_name: Optional[str] = None
    preview: str = ""   # image, pdf, audio, video or text when the browser may show the file ("" = download only)


class AttachmentUpdate(BaseModel):
    """Only the fields that are sent are changed."""
    filename: Optional[str] = Field(default=None, max_length=255)
    description: Optional[str] = Field(default=None, max_length=2000)


class ReportImageRead(BaseModel):
    id: int
    filename: str
    content_type: str
    size: int
    created_at: str


class ReportRead(BaseModel):
    project_id: int
    markdown: str = ""
    updated_at: Optional[str] = None
    updated_by_name: Optional[str] = None
    attachments: List[AttachmentRead] = []
    # the images uploaded for the text: the page finds an image the text gives by its file name among them
    images: List[ReportImageRead] = []
    # False for a share link that does not allow downloads (the list is shown, the files cannot be taken)
    can_download: bool = True


class ReportWrite(BaseModel):
    markdown: str = Field(max_length=MAX_REPORT_CHARS)


# ---------- processing tasks ----------

class TaskRead(BaseModel):
    mine: bool = False   # the signed-in person asked for it (a reader may stop their own filtered copy)
    id: int
    kind: str
    volume_id: int                   # 0 for a task of a project
    volume_slug: str
    volume_title: str
    project_id: Optional[int] = None
    project_slug: str = ""
    project_title: str = ""
    params: dict = {}
    status: TaskStatus
    status_log: List[str] = []
    progress_done: int = 0
    progress_total: int = 0
    result_bytes: Optional[int] = None
    download_name: Optional[str] = None
    # who asked: only editors and administrators are told
    created_by_name: Optional[str] = None
    created_at: str
    started_at: Optional[str] = None
    finished_at: Optional[str] = None
    expires_at: Optional[str] = None


class ImportRead(BaseModel):
    """An uploaded dataset as the Queue page lists it (GET /api/processing/imports): while it waits or converts, and
    for a while after it is ready or has failed."""
    kind: str                        # "volume" | "mesh" | "pointcloud"
    id: int
    slug: str
    title: str
    project_id: Optional[int] = None
    project_title: str = ""
    volume_id: Optional[int] = None  # a mesh uploaded with a volume: that volume
    volume_title: str = ""
    status: AssetStatus
    status_log: List[str] = []       # its last few lines
    mine: bool = False
    created_by_name: Optional[str] = None   # only editors and administrators are told
    created_at: Optional[str] = None
    finished_at: Optional[str] = None


class TiffLevelOption(BaseModel):
    level: int
    dimensions: List[int]            # x, y, z in voxels
    voxel_size: List[float]          # x, y, z in the volume's unit
    slices: int
    bytes: int                       # about the size of the ZIP
    allowed: bool = True
    reason: Optional[str] = None     # why it is not allowed
    task_id: Optional[int] = None    # a task for this level that is queued, running or ready
    task_status: Optional[TaskStatus] = None


class TiffExportOptions(BaseModel):
    volume_id: int
    title: str
    data_type: str
    unit: Optional[str] = None
    retention_hours: float
    levels: List[TiffLevelOption]


class TiffExportRequest(BaseModel):
    level: int = Field(ge=0, le=64)


class ReportPdfRequest(BaseModel):
    """What to make the PDF of a report with; the whole body is optional (the default font is then used)."""
    font: Optional[str] = Field(default=None, max_length=40)   # an id of ReportPdfFonts.fonts


class ReportPdfFont(BaseModel):
    id: str
    label: str


class ReportPdfFonts(BaseModel):
    default: str
    fonts: List[ReportPdfFont]


# ---------- filtered copies of a volume ----------

class FilterVolumeLevel(BaseModel):
    level: int
    dimensions: List[int]
    voxel_size: List[float]
    estimated_bytes: int             # the new volume on the data disk (an estimate, on the safe side)
    scratch_bytes: int               # what the processing disk holds while it is made
    allowed: bool = True
    reason: Optional[str] = None     # why this level is not allowed for this person right now


class FilterQuota(BaseModel):
    """What the person may still use, in bytes (None: no limit)."""
    user_limit: Optional[int] = None
    user_used: int = 0
    project_limit: Optional[int] = None
    project_used: int = 0
    max_single: Optional[int] = None
    free_data: int = 0
    free_scratch: int = 0
    reserve: int = 0                 # what must stay free
    shared_disk: bool = False        # the processing folder is on the data disk: one pool of free space
    active: int = 0                  # copies waiting or running on the server
    max_active: Optional[int] = None
    max_seconds: Optional[float] = None   # the longest a copy of this person may take (None: no limit)
    ttl_days: int = 0                     # a reader's copies are deleted after this many days unless pinned (0: never)


class FilterVolumeOptions(BaseModel):
    volume_id: int
    title: str
    data_type: str
    can_process: bool                # this person may make filtered copies of this volume
    default_level: int
    levels: List[FilterVolumeLevel]
    quota: FilterQuota
    slice_axis: str = "z"


class FilterWindow(BaseModel):
    center: float
    width: float = Field(gt=0)


class FilterRegion(BaseModel):
    """The part of a level to filter and keep, half-open, in voxels of that level (empty: the whole extent)."""
    x0: Optional[int] = None
    x1: Optional[int] = None
    y0: Optional[int] = None
    y1: Optional[int] = None
    z0: Optional[int] = None
    z1: Optional[int] = None


class FilterEstimateRequest(BaseModel):
    chain: dict
    level: int = Field(ge=0, le=64)
    window: Optional[FilterWindow] = None
    region: Optional[FilterRegion] = None


class FilterEstimate(BaseModel):
    slices: int
    seconds: float                   # filtering and packing together, on this server
    filter_seconds: float
    pack_seconds: float
    estimated_bytes: int             # for this region
    limit_seconds: Optional[float] = None
    allowed: bool = True
    reason: Optional[str] = None


class VolumeMeshLevel(BaseModel):
    level: int
    dimensions: List[int]
    voxel_size: List[float]
    voxels: int


class VolumeMeshOptions(BaseModel):
    """What "Mesh from volume" offers for one volume (GET /api/processing/volume-mesh/{id})."""
    volume_id: int
    title: str
    data_type: str
    data_min: float                  # the values the data type can hold (the threshold is clamped to them)
    data_max: float
    unit: Optional[str] = None
    can_process: bool                # this person may make meshes of this volume (as for filtered copies)
    default_level: int
    levels: List[VolumeMeshLevel]
    max_faces: int                   # the most triangles a run may find before it is simplified (0: no limit)
    max_target_faces: int            # the most triangles the simplified mesh may keep
    limit_seconds: Optional[float] = None   # how long one run of this person may take (readers), None: no limit


class VolumeMeshParams(BaseModel):
    """What decides the surface: a level, the threshold range [lo, hi] in the data's own values (hi empty: everything above
    lo), the smoothing before the threshold (Gaussian, in voxels of the level), a part of the volume, and whether the
    surface is closed where the object meets the edge of that part."""
    level: int = Field(ge=0, le=64)
    lo: float
    hi: Optional[float] = None
    sigma: float = Field(default=0.0, ge=0.0, le=4.0)
    region: Optional[FilterRegion] = None
    region_id: Optional[int] = None  # only the voxels inside this region of the volume (Tools > Regions)
    close: bool = True


class VolumeMeshEstimate(BaseModel):
    sample_level: int                # the level the estimate was run on
    fraction: float                  # share of the voxels (of the region) in the threshold range
    inside_volume: float             # their volume, in the volume's unit cubed
    faces: int                       # triangles the surface is expected to have, before it is simplified
    pieces: int                      # separate pieces in the sample (noise makes many)
    seconds: float
    limit_seconds: Optional[float] = None
    allowed: bool = True
    reason: Optional[str] = None


class VolumeMeshRequest(VolumeMeshParams):
    title: Optional[str] = Field(default=None, max_length=120)   # empty: "<volume> mesh <lo>-<hi>"
    min_faces: int = Field(default=0, ge=0, le=100_000_000)     # drop pieces with fewer triangles
    keep: int = Field(default=0, ge=0, le=1_000_000)            # keep only the largest pieces (0: all)
    smooth: int = Field(default=0, ge=0, le=100)                 # Taubin steps after marching cubes
    target_faces: int = Field(default=0, ge=0)                   # simplify to this many triangles (0: keep all)


class FilterVolumeRequest(BaseModel):
    chain: dict                      # serializeChain() of the Filter layout: {v, items, source}
    level: int = Field(ge=0, le=64)
    title: Optional[str] = Field(default=None, max_length=120)   # empty: <title>_(<filters>)
    window: Optional[FilterWindow] = None                        # the window on the screen (strengths are relative to it)
    region: Optional[FilterRegion] = None                        # only these slices / this part of each slice (default: all)


class FilterCopyRead(BaseModel):
    """A filtered copy, for the editors' view of what filtered copies take on the disk."""
    id: int
    title: str
    slug: str
    status: str
    project_id: Optional[int] = None
    project_title: Optional[str] = None
    source_id: Optional[int] = None
    source_title: Optional[str] = None
    created_by: Optional[int] = None
    created_by_name: Optional[str] = None
    created_by_role: Optional[str] = None
    created_at: datetime
    bytes: int = 0
    filters: List[str] = []
    level: Optional[int] = None
    pinned: bool = False
    expires_at: Optional[datetime] = None   # when the time limit will delete it (None: never)


class FilterUsageRow(BaseModel):
    id: Optional[int] = None
    name: str
    count: int
    used: int
    limit: Optional[int] = None


class FilterUsage(BaseModel):
    copies: List[FilterCopyRead]
    users: List[FilterUsageRow]
    projects: List[FilterUsageRow]
    total_used: int
    free_data: int
    reserve: int
    reserved_by_queue: int
    ttl_days: int


class PinCopy(BaseModel):
    pinned: bool


# ---------- dual dataset comparison (models.Comparison, routers/comparisons.py) ----------

class ComparisonCreate(BaseModel):
    volume_a_id: int
    volume_b_id: int
    title: Optional[str] = Field(default=None, max_length=200)


class ComparisonLandmark(BaseModel):
    a: List[float]   # micrometres in A's frame
    b: List[float]   # micrometres in B's frame


class ComparisonTransform(BaseModel):
    """p_B = matrix * p_A + translation, micrometres (see comparisons.py)."""
    matrix: List[float]
    translation: List[float]
    mode: Literal["rigid", "similarity"] = "similarity"
    landmarks: List[ComparisonLandmark] = []


class RegistrationRequest(BaseModel):
    """Asks the server to refine a comparison's alignment (registration.py). `start`: the alignment to start from (what
    the compare view shows, saved or not); without it, the saved one."""
    start: Optional[ComparisonTransform] = None
    mode: Optional[Literal["rigid", "similarity"]] = None   # default: the start's
    metric: Literal["ncc", "mi"] = "ncc"
    quality: Literal["fast", "fine"] = "fast"


class ComparisonUpdate(BaseModel):
    title: Optional[str] = Field(default=None, max_length=200)
    transform: Optional[ComparisonTransform] = None
    status: Optional[Literal["draft", "aligned"]] = None


class ComparisonVolume(BaseModel):
    id: int
    slug: str
    title: str
    status: AssetStatus
    extent_um: Optional[List[float]] = None   # the volume's size in micrometres (x, y, z)


class ComparisonRead(BaseModel):
    id: int
    title: str
    project_id: Optional[int] = None
    project_title: Optional[str] = None
    volume_a: ComparisonVolume
    volume_b: ComparisonVolume
    status: Literal["draft", "aligned"]
    transform: Optional[ComparisonTransform] = None
    scale: Optional[float] = None
    residuals: List[float] = []       # per landmark pair, micrometres
    rms: Optional[float] = None
    can_edit: bool = False
    created_by_name: Optional[str] = None
    updated_by_name: Optional[str] = None
    created_at: datetime
    updated_at: datetime
