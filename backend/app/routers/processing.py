"""Processing tasks (see processing.py): asking for one, watching it, downloading its result.

/api/processing/tasks                          the tasks the signed-in user may see
/api/processing/imports                        uploaded datasets that are converting or finished recently
/api/processing/tasks/{id}                     one task (the Processing page polls it while it runs)
/api/processing/tasks/{id}/download-url        a short-lived link to the result
/api/processing/tiff-export/{volume_id}        GET: the levels to choose from; POST: ask for a TIFF stack of one
/api/processing/filter-volume/{volume_id}      GET: the levels, their cost and the person's budget; POST: make a filtered copy
/api/processing/volume-mesh/{volume_id}        GET: the levels and limits; POST: make a mesh of a threshold of the volume
/api/processing/volume-mesh/{volume_id}/estimate  POST: what that mesh would be (triangles, time), from a coarse level
/api/processing/report-pdf/{project_id}        POST: ask for the report of a project as a PDF (body {font} optional)
/api/processing/report-pdf-fonts               GET: the fonts a PDF can be made in

Who may do what: a filtered copy of a volume (the Filter layout's chain applied to every slice, saved as a new volume
in the same project) is made by editors and administrators and by the readers an editor allowed it for the project
(access.can_filter_process); helpers/filter_volume.py does it and filter_budget.py keeps it from filling the disk.
A mesh made from a volume ("Mesh from volume" of the slice views; helpers/volume_mesh.py) is allowed to the same people as
a filtered copy and becomes a mesh dataset in the volume's project.
Anybody signed in who can see the volume may ask for a TIFF stack, anybody who can see the project may
ask for the PDF of its report; they see the tasks of the volumes and projects they can see and download the results; editors and administrators see every task and may delete (stop) any. A guest of a share
link has no Processing page and cannot ask for tasks.

Imports (uploaded volumes, meshes and point clouds) are listed to whoever uploaded them and to editors and
administrators: while they wait and convert, for IMPORT_READY_HOURS after they are ready and IMPORT_FAILED_DAYS after
they have failed (or until the dataset is deleted). A filtered copy is not an import: its task is listed instead.
"""
import json
from datetime import timedelta
import shutil
from typing import Dict, List, Optional

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request
from sqlmodel import Session, select

from .. import access, audit, filter_budget, jobs, processing
from ..config import settings
from ..database import get_session
from ..deps import require_roles
from ..helpers import filter_volume, report_pdf, slice_filters, tiff_export, volume_mesh
from ..helpers.slices import SliceError
from ..models import AssetStatus, Mesh, PointCloud, ProcessingTask, Project, Role, TaskStatus, User, Volume
from ..schemas import (
    VolumeMeshEstimate, VolumeMeshLevel, VolumeMeshOptions, VolumeMeshParams, VolumeMeshRequest,
    FilterCopyRead, FilterEstimate, ImportRead, FilterEstimateRequest, FilterQuota, FilterUsage, FilterVolumeLevel, PinCopy, FilterVolumeOptions, FilterVolumeRequest, FileAccessUrl, ReportPdfFont, ReportPdfFonts, ReportPdfRequest, TaskRead, TiffExportOptions, TiffExportRequest,
    TiffLevelOption,
)
from ..security import create_file_token
from ..downloads import file_download
from ..utils import get_utc_now
from ..migrate_projects import slugify
from .projects import visible_project
from .volumes import _can_see_volume, _check_file_token, _volume_dir

router = APIRouter(prefix="/api/processing", tags=["processing"])

account = require_roles(Role.admin, Role.editor, Role.reader)  # not a guest of a share link
_EDITORS = (Role.admin, Role.editor)


def _iso(dt) -> Optional[str]:
    dt = processing.aware(dt)
    return dt.isoformat() if dt else None


def _read(task: ProcessingTask, user: User, names: Dict[int, str]) -> TaskRead:
    return TaskRead(
        id=task.id, kind=task.kind, volume_id=task.volume_id, volume_slug=task.volume_slug,
        volume_title=task.volume_title, project_id=task.project_id, project_slug=task.project_slug,
        project_title=task.project_title, params=processing.params_of(task), status=task.status,
        status_log=[line for line in (task.status_log or "").split("\n") if line],
        progress_done=task.progress_done, progress_total=task.progress_total,
        result_bytes=task.result_bytes, download_name=task.download_name,
        mine=task.created_by == user.id,
        created_by_name=names.get(task.created_by) if user.role in _EDITORS else None,
        created_at=_iso(task.created_at), started_at=_iso(task.started_at), finished_at=_iso(task.finished_at),
        expires_at=_iso(task.expires_at),
    )


def _names(session: Session, tasks: List[ProcessingTask]) -> Dict[int, str]:
    ids = {t.created_by for t in tasks if t.created_by}
    if not ids:
        return {}
    return {u.id: u.username for u in session.exec(select(User).where(User.id.in_(ids))).all()}


def _visible(session: Session, user: User, task: ProcessingTask) -> bool:
    if user.role in _EDITORS:
        return True
    if task.kind == processing.KIND_REGISTER:   # (seen by whoever sees the comparison: both volumes)
        from .comparisons import can_see_registration
        return can_see_registration(session, user, task)
    if task.project_id:
        project = session.get(Project, task.project_id)
        return project is not None and access.can_see_project(user, project, session)
    volume = session.get(Volume, task.volume_id)
    return volume is not None and _can_see_volume(user, volume, session)


def _get_task(session: Session, user: User, task_id: int) -> ProcessingTask:
    task = session.get(ProcessingTask, task_id)
    if task is None or not _visible(session, user, task):
        raise HTTPException(status_code=404, detail="Task not found")
    return task


def _token_scope(task: ProcessingTask):
    """(id, kind) a download token of the task's result is made for. The kinds differ so that a token for the result of
    volume 5 can never open that of project 5."""
    return (task.project_id, "project-task-result") if task.project_id else (task.volume_id, "task-result")


def _check_active_limit(session: Session, user: User) -> None:
    """The limits on starting a task, for readers (editors and administrators are not limited): so many waiting or
        running at once (VG_TASK_MAX_ACTIVE_PER_USER) and so many started in the last 24 hours (VG_TASK_MAX_PER_DAY).
        A task asked for again that already exists is returned before this is called, so it does not count."""
    if user.role in _EDITORS:
        return
    limit = settings.TASK_MAX_ACTIVE_PER_USER
    if limit > 0:
        active = session.exec(select(ProcessingTask).where(
            ProcessingTask.created_by == user.id, ProcessingTask.status.in_(processing.ACTIVE))).all()
        if len(active) >= limit:
            raise HTTPException(
                status_code=429,
                detail=("You already have a task waiting or running. Wait until it is finished."
                        if limit == 1 else f"You already have {len(active)} tasks waiting or running. Wait until one is finished."),
            )
    per_day = settings.TASK_MAX_PER_DAY
    if per_day > 0:
        since = get_utc_now() - timedelta(hours=24)
        # (the rows of finished tasks stay for 30 days, and only editors delete them, so this is the whole count)
        started = [t for t in
                   session.exec(select(ProcessingTask).where(ProcessingTask.created_by == user.id)).all()
                   if (processing.aware(t.created_at) or since) >= since]
        if len(started) >= per_day:
            oldest = min(processing.aware(t.created_at) for t in started)
            wait = max(1, int((oldest + timedelta(hours=24) - get_utc_now()).total_seconds() // 60) + 1)
            raise HTTPException(
                status_code=429,
                detail=(f"You can start {per_day} task{'s' if per_day != 1 else ''} a day and have used them. "
                        f"You can start another in {wait // 60} h {wait % 60} min."),
    )


@router.get("/tasks", response_model=List[TaskRead])
def list_tasks(session: Session = Depends(get_session), user: User = Depends(account)):
    processing.cleanup_expired()
    tasks = session.exec(select(ProcessingTask).order_by(ProcessingTask.id.desc())).all()
    if user.role not in _EDITORS:
        tasks = [t for t in tasks if _visible(session, user, t)]  # (the volume's own grant or its project's)
    names = _names(session, tasks)
    return [_read(t, user, names) for t in tasks]


IMPORT_READY_HOURS = 24
IMPORT_FAILED_DAYS = 7
_IMPORT_KINDS = ((Volume, "volume"), (Mesh, "mesh"), (PointCloud, "pointcloud"))


def _listed_import(asset, now) -> bool:
    """Whether the Queue still lists this dataset: always while it waits or converts, for a day after it is ready
    and for a week after it failed. Without a finish time (finished before the column existed) it is not listed."""
    if asset.status in (AssetStatus.uploaded, AssetStatus.processing):
        return True
    finished = processing.aware(asset.finished_at)
    if finished is None:
        return False
    keep = timedelta(hours=IMPORT_READY_HOURS) if asset.status == AssetStatus.ready else timedelta(days=IMPORT_FAILED_DAYS)
    return finished + keep >= now


@router.get("/imports", response_model=List[ImportRead])
def list_imports(session: Session = Depends(get_session), user: User = Depends(account)):
    """The uploaded datasets the signed-in person sees on the Queue page, newest first: their own uploads, and every
    upload for editors and administrators. A read-only server (the desktop viewer) imports nothing, so the list only
    has what was still listed when the disk was written."""
    now = get_utc_now()
    staff = user.role in _EDITORS
    found = []
    for model, kind in _IMPORT_KINDS:
        query = select(model)
        if not staff:
            query = query.where(model.created_by == user.id)
        if model is Volume:
            query = query.where(Volume.derived_from_id.is_(None))   # filtered copies are listed as tasks
        if model is Mesh:
            query = query.where(Mesh.derived_from_id.is_(None))     # (and so are meshes made from a volume)
        found.extend((kind, a) for a in session.exec(query).all() if _listed_import(a, now))
    if not found:
        return []
    project_ids = {a.project_id for _, a in found if a.project_id}
    projects = {p.id: p.title for p in session.exec(select(Project).where(Project.id.in_(project_ids))).all()} if project_ids else {}
    volume_ids = {a.volume_id for k, a in found if k == "mesh" and a.volume_id}
    volumes = {v.id: v.title for v in session.exec(select(Volume).where(Volume.id.in_(volume_ids))).all()} if volume_ids else {}
    names = {}
    if staff:
        ids = {a.created_by for _, a in found if a.created_by}
        names = {u.id: u.username for u in session.exec(select(User).where(User.id.in_(ids))).all()} if ids else {}
    found.sort(key=lambda item: processing.aware(item[1].created_at) or now, reverse=True)
    return [ImportRead(
        kind=kind, id=a.id, slug=a.slug, title=a.title, project_id=a.project_id, project_title=projects.get(a.project_id, ""),
        volume_id=getattr(a, "volume_id", None) if kind == "mesh" else None,
        volume_title=volumes.get(getattr(a, "volume_id", None), "") if kind == "mesh" else "",
        status=a.status, status_log=[line for line in (a.status_log or "").split("\n") if line][-3:],   # (the page shows the last)
        mine=a.created_by == user.id, created_by_name=names.get(a.created_by),
        created_at=_iso(a.created_at), finished_at=_iso(a.finished_at),
    ) for kind, a in found]


@router.get("/tasks/{task_id}", response_model=TaskRead)
def get_task(task_id: int, session: Session = Depends(get_session), user: User = Depends(account)):
    task = _get_task(session, user, task_id)
    return _read(task, user, _names(session, [task]))


@router.delete("/tasks/{task_id}")
def delete_task(
    task_id: int, request: Request, session: Session = Depends(get_session), editor: User = Depends(account),
):
    """Deletes a task and its result. A task that is running stops (the worker notices within a few seconds). Editors
    delete any task; a reader only the filtered copy or mesh they asked for (and the new dataset goes with it while it is
    unfinished: a finished one stays, only the line of the list goes), or the statistics of a region they asked for."""
    task = session.get(ProcessingTask, task_id)
    own_copy = (task is not None and task.kind in processing.DATASET_KINDS + processing.REGION_KINDS
                and task.created_by == editor.id)
    if editor.role not in _EDITORS and not own_copy:
        raise HTTPException(status_code=403, detail=f"Requires one of roles: {[r.value for r in _EDITORS]}")
    if task is None:
        raise HTTPException(status_code=404, detail="Task not found")
    if task.status in processing.ACTIVE:
        processing.discard_dataset(session, task)
    processing.remove_result(task)
    if task.project_id:
        audit.record(session, request, editor, "task.delete", "project", task.project_id, task.project_slug,
                     kind=task.kind, task_id=task.id)
    else:
        audit.record(session, request, editor, "task.delete", "volume", task.volume_id, task.volume_slug,
                     kind=task.kind, task_id=task.id)
    session.delete(task)
    session.commit()
    return {"ok": True}


@router.get("/tasks/{task_id}/download-url", response_model=FileAccessUrl)
def task_download_url(task_id: int, session: Session = Depends(get_session), user: User = Depends(account)):
    task = _get_task(session, user, task_id)
    processing.cleanup_expired()
    session.refresh(task)
    path = processing.result_path(task)
    if task.status == TaskStatus.expired:
        raise HTTPException(status_code=410, detail="This result has been deleted; request it again")
    if task.status != TaskStatus.ready or path is None or not path.is_file():
        raise HTTPException(status_code=409, detail="This result is not ready")
    asset_id, kind = _token_scope(task)
    token = create_file_token(subject=user.username, user=user, asset_id=asset_id, kind=kind)
    return FileAccessUrl(
        url=f"/api/processing/tasks/{task.id}/file/{token}", expires_in_minutes=settings.FILE_TOKEN_EXPIRE_MINUTES,
    )


@router.get("/tasks/{task_id}/file/{token}")
def task_file(task_id: int, token: str, session: Session = Depends(get_session)):
    task = session.get(ProcessingTask, task_id)
    if task is None:
        raise HTTPException(status_code=404, detail="Not found")
    asset_id, kind = _token_scope(task)
    _check_file_token(token, asset_id, kind)
    path = processing.result_path(task)
    if task.status != TaskStatus.ready or path is None:
        raise HTTPException(status_code=404, detail="Not found")
    if task.project_id:   # nginx serves a project's files from another internal location than a volume's
        return file_download(path, (task.project_slug, processing.EXPORTS_DIR, path.name),
                             task.download_name or path.name, prefix=settings.PROJECT_ACCEL_PREFIX)
    return file_download(path, (task.volume_slug, processing.EXPORTS_DIR, path.name), task.download_name or path.name)


# ------------------------------------------------------------------------------------------------ TIFF stacks

def _ready_volume(session: Session, user: User, volume_id: int) -> Volume:
    volume = session.get(Volume, volume_id)
    if not volume or not _can_see_volume(user, volume, session):
        raise HTTPException(status_code=404, detail="Volume not found")
    if volume.status != AssetStatus.ready:
        raise HTTPException(status_code=409, detail="The volume is not ready yet")
    return volume


def _volume_meta(volume: Volume) -> dict:
    try:
        return tiff_export.read_meta(_volume_dir(volume.slug))
    except SliceError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


def _too_big(nbytes: int) -> Optional[str]:
    limit = settings.EXPORT_MAX_GB
    if limit > 0 and nbytes > limit * 1024 ** 3:
        return f"Over the limit of {limit:g} GB for one TIFF stack"
    return None


def _pending_export_bytes(session: Session) -> int:
    """Roughly how much the TIFF stacks still waiting or being made will write (their full size: what a running one has
    written already is counted twice, which errs on the safe side)."""
    total = 0
    for task in session.exec(select(ProcessingTask).where(
            ProcessingTask.kind == processing.KIND_TIFF, ProcessingTask.status.in_(processing.ACTIVE))).all():
        try:
            meta = tiff_export.read_meta(_volume_dir(task.volume_slug))
        except (SliceError, OSError, ValueError):
            continue
        level = processing.params_of(task).get("level")
        total += next((int(o["bytes"]) for o in tiff_export.level_options(meta) if o["level"] == level), 0)
    return total


def _check_disk_room(session: Session, nbytes: int) -> None:
    """507 when this stack, with the ones already queued, would leave less than VG_EXPORT_MIN_FREE_GB free on the data
    disk (the results are kept there until they expire): requests for TIFF stacks must not be able to fill it."""
    reserve = settings.EXPORT_MIN_FREE_GB * 1024 ** 3
    if reserve <= 0:
        return
    free = shutil.disk_usage(settings.VOLUMES_DIR).free
    if free - _pending_export_bytes(session) - filter_budget.reserved_totals(session)[0] - nbytes < reserve:
        raise HTTPException(
            status_code=507,
            detail="There is not enough free disk space for this TIFF stack right now. Try again after other stacks "
                   "have been downloaded and deleted, or ask an administrator.",
        )


def _tasks_of(session: Session, volume_id: int) -> List[ProcessingTask]:
    return session.exec(select(ProcessingTask).where(
        ProcessingTask.kind == processing.KIND_TIFF, ProcessingTask.volume_id == volume_id,
        ProcessingTask.status.in_([TaskStatus.queued, TaskStatus.running, TaskStatus.ready]),
    )).all()


@router.get("/tiff-export/{volume_id}", response_model=TiffExportOptions)
def tiff_export_options(volume_id: int, session: Session = Depends(get_session), user: User = Depends(account)):
    """The levels of the volume a TIFF stack can be made of, with their sizes: level 0 is the full resolution and
    each level after it halves every side."""
    volume = _ready_volume(session, user, volume_id)
    meta = _volume_meta(volume)
    by_level = {processing.params_of(t).get("level"): t for t in _tasks_of(session, volume_id)}
    levels = []
    for option in tiff_export.level_options(meta):
        task = by_level.get(option["level"])
        reason = _too_big(option["bytes"])
        levels.append(TiffLevelOption(
            **option, allowed=reason is None, reason=reason,
            task_id=task.id if task else None, task_status=task.status if task else None,
        ))
    return TiffExportOptions(
        volume_id=volume.id, title=volume.title, data_type=str(meta.get("format", "uint8")),
        unit=(str(meta["unit"]) if meta.get("unit") else None),
        retention_hours=settings.EXPORT_RETENTION_HOURS, levels=levels,
    )


@router.post("/tiff-export/{volume_id}", response_model=TaskRead)
def request_tiff_export(
    volume_id: int,
    body: TiffExportRequest,
    request: Request,
    background_tasks: BackgroundTasks,
    session: Session = Depends(get_session),
    user: User = Depends(account),
):
    """Asks for a TIFF stack of one level. When the same stack is already being made or waits for download, that task
    is returned instead of starting another one."""
    volume = _ready_volume(session, user, volume_id)
    meta = _volume_meta(volume)
    option = next((o for o in tiff_export.level_options(meta) if o["level"] == body.level), None)
    if option is None:
        raise HTTPException(status_code=400, detail=f"This volume has no level {body.level}")
    reason = _too_big(option["bytes"])
    if reason:
        raise HTTPException(status_code=413, detail=reason)

    processing.cleanup_expired()
    for task in _tasks_of(session, volume_id):
        if processing.params_of(task).get("level") == body.level:
            return _read(task, user, _names(session, [task]))

    _check_active_limit(session, user)
    _check_disk_room(session, option["bytes"])

    task = ProcessingTask(
        kind=processing.KIND_TIFF, volume_id=volume.id, volume_slug=volume.slug, volume_title=volume.title,
        params=json.dumps({"level": body.level}), created_by=user.id, progress_total=option["slices"],
    )
    processing.add_log(task, f"Queued: level {body.level}, {option['dimensions'][0]} x {option['dimensions'][1]} x {option['dimensions'][2]} voxels")
    session.add(task)
    session.flush()
    audit.record(session, request, user, "task.create", "volume", volume.id, volume.slug,
                 kind=task.kind, level=body.level, task_id=task.id)
    session.commit()
    session.refresh(task)
    jobs.dispatch(background_tasks, session, "task", task, processing.run_task, task.id)
    return _read(task, user, _names(session, [task]))


# ------------------------------------------------------------------------------------- the PDF of a report

@router.get("/report-pdf-fonts", response_model=ReportPdfFonts)
def report_pdf_fonts(user: User = Depends(account)):
    """The font families installed on this server that a report can be printed in (DejaVu Sans is the default)."""
    return ReportPdfFonts(
        default=report_pdf.DEFAULT_FAMILY,
        fonts=[ReportPdfFont(**f) for f in report_pdf.available_families(settings.PDF_FONT_DIR or None)],
    )


@router.post("/report-pdf/{project_id}", response_model=TaskRead)
def request_report_pdf(
    project_id: int,
    request: Request,
    background_tasks: BackgroundTasks,
    session: Session = Depends(get_session),
    user: User = Depends(account),
    body: Optional[ReportPdfRequest] = None,
):
    """Asks for the report of a project (its text, images and list of attachments) as a PDF, in the font of the body
    (default: DejaVu Sans). A PDF in the same font that is still waiting or being made is returned instead of starting
    another one; a finished one is not reused, because the report may have been edited since. The result is
    downloaded like any other (GET /tasks/{id}/download-url)."""
    project = visible_project(session, user, project_id)
    fonts = {f["id"]: f["label"] for f in report_pdf.available_families(settings.PDF_FONT_DIR or None)}
    font = (body.font if body and body.font else report_pdf.DEFAULT_FAMILY)
    if font not in fonts:
        raise HTTPException(status_code=400, detail=f"This font is not available: {font}")
    processing.cleanup_expired()
    for pending in session.exec(select(ProcessingTask).where(
            ProcessingTask.kind == processing.KIND_REPORT_PDF, ProcessingTask.project_id == project.id,
            ProcessingTask.status.in_(processing.ACTIVE))).all():
        if processing.params_of(pending).get("font", report_pdf.DEFAULT_FAMILY) == font:
            return _read(pending, user, _names(session, [pending]))
    _check_active_limit(session, user)

    task = ProcessingTask(
        kind=processing.KIND_REPORT_PDF, project_id=project.id, project_slug=project.slug,
        project_title=project.title, params=json.dumps({"font": font}), created_by=user.id,
    )
    processing.add_log(task, f"Queued: the report as a PDF in {fonts[font]}")
    session.add(task)
    session.flush()
    audit.record(session, request, user, "task.create", "project", project.id, project.slug,
                 kind=task.kind, font=font, task_id=task.id)
    session.commit()
    session.refresh(task)
    jobs.dispatch(background_tasks, session, "task", task, processing.run_task, task.id)
    return _read(task, user, _names(session, [task]))


# ------------------------------------------------------------------------------------- filtered copies

def _can_filter(session: Session, user: User, volume: Volume) -> bool:
    return access.can_filter_process(session, user, volume)


def _levels_with_reasons(session: Session, user: User, volume: Volume, meta: dict):
    plan = filter_volume.plan_levels(_volume_dir(volume.slug), meta, settings.FILTER_SIZE_FACTOR)
    quota = filter_budget.quota_for(session, user, volume.project_id, _pending_export_bytes(session))
    allowed = _can_filter(session, user, volume)
    levels = []
    for lv in plan:
        why = filter_budget.refusal(quota, lv["estimated_bytes"], lv["scratch_bytes"]) if allowed else None
        levels.append(FilterVolumeLevel(
            level=lv["level"], dimensions=lv["dimensions"], voxel_size=lv["voxel_size"], estimated_bytes=lv["estimated_bytes"],
            scratch_bytes=lv["scratch_bytes"], allowed=allowed and why is None, reason=why[1] if why else None,
        ))
    return levels, quota, allowed


@router.get("/filter-volume/{volume_id}", response_model=FilterVolumeOptions)
def filter_volume_options(volume_id: int, session: Session = Depends(get_session), user: User = Depends(account)):
    """The levels a filtered copy can be made of, what each would take, and what this person may still use. Anybody who
    can see the volume gets the answer; `can_process` says whether they may make one (the Filter layout shows the button
    only then)."""
    volume = _ready_volume(session, user, volume_id)
    meta = _volume_meta(volume)
    levels, quota, allowed = _levels_with_reasons(session, user, volume, meta)
    default = next((lv.level for lv in levels if lv.allowed), levels[0].level)
    return FilterVolumeOptions(
        volume_id=volume.id, title=volume.title, data_type=str(meta.get("format", "uint8")),
        can_process=allowed and not settings.READ_ONLY,
        default_level=default, levels=levels, quota=quota,
    )


def _free_volume_slug(session: Session, wanted: str) -> str:
    candidate, n = wanted, 2
    while session.exec(select(Volume.id).where(Volume.slug == candidate)).first() is not None or _volume_dir(candidate).exists():
        suffix = f"-{n}"
        candidate = wanted[: 63 - len(suffix)] + suffix
        n += 1
    return candidate


def _default_title(source: Volume, chain: dict) -> str:
    names = slice_filters.describe(chain)
    return f"{source.title}_({', '.join(names)})"[:120]


@router.post("/filter-volume/{volume_id}", response_model=TaskRead)
def request_filter_volume(
    volume_id: int, body: FilterVolumeRequest, request: Request, background_tasks: BackgroundTasks,
    session: Session = Depends(get_session), user: User = Depends(account),
):
    """Makes a new volume in the same project by applying the Filter layout's chain to every slice (along Z) of one level of
    this volume. The new volume appears at once, "processing", and the returned task reports the progress; when it is
    done the volume is ready like an uploaded one. Asked again for the same level, chain and window, the existing
    copy's task is returned instead of making another."""
    volume = _ready_volume(session, user, volume_id)
    if not _can_filter(session, user, volume):
        raise HTTPException(status_code=403, detail="You may not make filtered copies in this project. Ask an editor to allow it.")
    try:
        chain = slice_filters.clean_chain(body.chain)
    except slice_filters.ChainError as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    if not slice_filters.has_effect(chain):
        raise HTTPException(status_code=400, detail="The chain changes nothing: switch a filter on, or raise its strength.")
    meta = _volume_meta(volume)
    plan = next((lv for lv in filter_volume.plan_levels(_volume_dir(volume.slug), meta, settings.FILTER_SIZE_FACTOR) if lv["level"] == body.level), None)
    if plan is None:
        raise HTTPException(status_code=400, detail=f"This volume has no level {body.level}")
    if str(meta.get("format", "uint8")) not in ("uint8", "uint16"):
        raise HTTPException(status_code=400, detail="Only 8 and 16 bit volumes can be filtered")

    window = {"center": body.window.center, "width": body.window.width} if body.window else None
    try:
        region = filter_volume.clean_region(body.region.model_dump() if body.region else None, plan["dimensions"])
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    whole = region == (0, plan["dimensions"][0], 0, plan["dimensions"][1], 0, plan["dimensions"][2])
    share = filter_volume.region_fraction(region, plan["dimensions"])
    # only the part that is kept is stored (and held in the working file); the overhead of the indexes stays
    plan = dict(plan, estimated_bytes=int(plan["estimated_bytes"] * share) + filter_volume._FIXED_OVERHEAD, scratch_bytes=int(plan["scratch_bytes"] * share))
    region_key = "" if whole else ",".join(str(v) for v in region)
    chain_key = json.dumps({"items": [[it["id"], it["params"]] for it in slice_filters.active_items(chain)], "source": chain["source"]},
                           sort_keys=True, separators=(",", ":"))
    window_key = f"{window['center']:.6g},{window['width']:.6g}" if window else ""
    processing.cleanup_expired()
    existing = filter_budget.find_existing(session, volume.id, body.level, chain_key, window_key, region_key)
    if existing is not None:
        task = session.exec(select(ProcessingTask).where(
            ProcessingTask.kind == processing.KIND_FILTER_VOLUME, ProcessingTask.volume_id == existing.id)).first()
        if task is not None:
            return _read(task, user, _names(session, [task]))
        raise HTTPException(status_code=409, detail=f"This copy already exists: “{existing.title}”.")

    _check_active_limit(session, user)
    quota = filter_budget.quota_for(session, user, volume.project_id, _pending_export_bytes(session))
    filter_budget.ensure_room(quota, plan["estimated_bytes"], plan["scratch_bytes"])
    if quota.max_seconds is not None:   # a reader's copy may not tie the server up for too long
        seconds = _timed(volume, body.level, chain, window, None if whole else region)["seconds"]
        if seconds > quota.max_seconds:
            raise HTTPException(status_code=413, detail=(
                f"This copy would take about {_minutes(seconds)} on this server; one copy may take at most {_minutes(quota.max_seconds)}. "
                "Choose a coarser level, a smaller region or fewer slow filters."))

    title = (body.title or "").strip() or _default_title(volume, chain)
    slug = _free_volume_slug(session, slugify(title, fallback=volume.slug)[:60])
    new_dir = _volume_dir(slug)
    try:
        new_dir.mkdir(parents=True, exist_ok=False)
    except FileExistsError:
        raise HTTPException(status_code=409, detail="Try again: that name was just taken")
    names = slice_filters.describe(chain)
    w, h, d = plan["dimensions"]
    kept = (region[1] - region[0], region[3] - region[2], region[5] - region[4])
    copy = Volume(
        slug=slug, title=title, project_id=volume.project_id, tags=volume.tags, created_by=user.id, status=AssetStatus.processing,
        description=(f"Made from “{volume.title}” (level {body.level}, {w} x {h} x {d} voxels"
                     + ("" if whole else f", region x {region[0]}-{region[1]}, y {region[2]}-{region[3]}, slices {region[4]}-{region[5]}") + f") with: {', '.join(names)}."),
        status_log=f"{processing._now()}  Queued: filtered copy of “{volume.title}”\n",
        derived_from_id=volume.id,
        derived_spec=json.dumps({"level": body.level, "filters": names, "chain": chain, "window": window, "key": chain_key,
                                 "window_key": window_key, "region": None if whole else list(region), "region_key": region_key,
                                 "estimated_bytes": plan["estimated_bytes"]}),
    )
    session.add(copy)
    session.flush()
    task = ProcessingTask(
        kind=processing.KIND_FILTER_VOLUME, volume_id=copy.id, volume_slug=copy.slug, volume_title=copy.title, created_by=user.id,
        progress_total=2 * kept[2],
        params=json.dumps({
            "source_volume_id": volume.id, "source_slug": volume.slug, "source_title": volume.title, "level": body.level,
            "chain": chain, "filters": names, "window": window, "region": None if whole else list(region),
            "estimated_bytes": plan["estimated_bytes"],
            "reserve_data": plan["estimated_bytes"], "reserve_scratch": plan["scratch_bytes"],
        }),
    )
    processing.add_log(task, f"Queued: level {body.level} ({kept[0]} x {kept[1]} x {kept[2]} voxels), about {processing.fmt_bytes(plan['estimated_bytes'])} on disk")
    session.add(task)
    session.flush()
    audit.record(session, request, user, "volume.create", "volume", copy.id, copy.slug, title=title, derived_from=volume.id, level=body.level, filters=names)
    audit.record(session, request, user, "task.create", "volume", copy.id, copy.slug, kind=task.kind, level=body.level, task_id=task.id)
    session.commit()
    session.refresh(task)
    try:
        jobs.dispatch(background_tasks, session, "task", task, processing.run_task, task.id)
    except HTTPException:   # no job queue: the new volume must not stay "processing" for ever
        processing.discard_dataset(session, task, "the job could not be queued")
        session.commit()
        raise
    return _read(task, user, _names(session, [task]))


def _minutes(seconds: float) -> str:
    return f"{max(1, round(seconds / 60))} min" if seconds >= 90 else f"{max(1, round(seconds))} s"


def _timed(volume: Volume, level: int, chain: dict, window: Optional[dict], region: Optional[tuple]) -> dict:
    try:
        return filter_volume.estimate_seconds(_volume_dir(volume.slug), level, chain, window=window, region=region, threads=settings.FILTER_THREADS)
    except (slice_filters.ChainError, filter_volume.SliceError) as exc:
        raise HTTPException(status_code=400, detail=str(exc))


@router.post("/filter-volume/{volume_id}/estimate", response_model=FilterEstimate)
def estimate_filter_volume(volume_id: int, body: FilterEstimateRequest, session: Session = Depends(get_session), user: User = Depends(account)):
    """How long the copy would take and how much it would take on the disk: one sample slice of the volume is filtered on
    the server (a second or two) and the time is scaled to the region. The Filter layout shows it before the button is
    pressed; a reader's request that would exceed the limit is refused with this number."""
    volume = _ready_volume(session, user, volume_id)
    if not _can_filter(session, user, volume):
        raise HTTPException(status_code=403, detail="You may not make filtered copies in this project. Ask an editor to allow it.")
    try:
        chain = slice_filters.clean_chain(body.chain)
    except slice_filters.ChainError as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    plan = next((lv for lv in filter_volume.plan_levels(_volume_dir(volume.slug), _volume_meta(volume), settings.FILTER_SIZE_FACTOR)
                 if lv["level"] == body.level), None)
    if plan is None:
        raise HTTPException(status_code=400, detail=f"This volume has no level {body.level}")
    try:
        region = filter_volume.clean_region(body.region.model_dump() if body.region else None, plan["dimensions"])
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    window = {"center": body.window.center, "width": body.window.width} if body.window else None
    timed = _timed(volume, body.level, chain, window, region)
    quota = filter_budget.quota_for(session, user, volume.project_id, _pending_export_bytes(session))
    over = quota.max_seconds is not None and timed["seconds"] > quota.max_seconds
    share = filter_volume.region_fraction(region, plan["dimensions"])
    return FilterEstimate(
        slices=timed["slices"], seconds=timed["seconds"], filter_seconds=timed["filter_seconds"], pack_seconds=timed["pack_seconds"],
        estimated_bytes=int(plan["estimated_bytes"] * share) + filter_volume._FIXED_OVERHEAD, limit_seconds=quota.max_seconds, allowed=not over,
        reason=f"It would take about {_minutes(timed['seconds'])}; one copy may take at most {_minutes(quota.max_seconds)}." if over else None,
    )


@router.get("/filter-usage", response_model=FilterUsage)
def filter_usage(session: Session = Depends(get_session), _editor: User = Depends(require_roles(*_EDITORS))):
    """For editors: every filtered copy with its size, who made it and when it expires, and the totals per person and per project."""
    return filter_budget.usage(session, _pending_export_bytes(session))


@router.patch("/filter-copies/{volume_id}")
def pin_filter_copy(volume_id: int, body: PinCopy, request: Request, session: Session = Depends(get_session),
                    editor: User = Depends(require_roles(*_EDITORS))):
    """Pins a filtered copy (the time limit VG_FILTER_TTL_DAYS does not delete it) or unpins it."""
    volume = session.get(Volume, volume_id)
    if volume is None or volume.derived_from_id is None:
        raise HTTPException(status_code=404, detail="Filtered copy not found")
    spec = filter_budget.spec_of(volume)
    if bool(spec.get("pinned")) != body.pinned:
        spec["pinned"] = body.pinned
        volume.derived_spec = json.dumps(spec)
        session.add(volume)
        audit.record(session, request, editor, "volume.pin", "volume", volume.id, volume.slug, pinned=body.pinned)
        session.commit()
    return {"ok": True, "pinned": body.pinned}


# --------------------------------------------------------------------------------- meshes made from a volume

_DEFAULT_MESH_VOXELS = 256 * 1024 ** 2   # the finest level with at most this many voxels is offered first


def _mesh_levels(volume: Volume) -> List[dict]:
    try:
        return volume_mesh.plan_levels(_volume_dir(volume.slug))
    except SliceError as exc:
        raise HTTPException(status_code=404, detail=str(exc))


def _mesh_within(session: Session, volume: Volume, region_id: Optional[int], level: int):
    """(the region as voxels, its row) of a mesh made inside a region of the volume, or (None, None)."""
    if region_id is None:
        return None, None
    from ..helpers import region_voxels
    from ..models import VolumeRegion
    row = session.get(VolumeRegion, region_id)
    if row is None or row.volume_id != volume.id:
        raise HTTPException(status_code=404, detail="Region not found")
    try:
        return region_voxels.voxels_of_row(_volume_dir(volume.slug), row), row
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=f"Region “{row.name}”: {exc}")


def _mesh_inputs(volume: Volume, body: VolumeMeshParams, meta: dict, within=None):
    """(plan of the level, lo, hi, region or None) of a request; 400 / 422 with a message for what is wrong. `within` (a
    region of the volume as voxels) cuts the part to the region's bounding box."""
    plan = next((lv for lv in _mesh_levels(volume) if lv["level"] == body.level), None)
    if plan is None:
        raise HTTPException(status_code=400, detail=f"This volume has no level {body.level}")
    try:
        lo, hi = volume_mesh.clean_threshold(body.lo, body.hi, meta.get("format", "uint8"))
        region = filter_volume.clean_region(body.region.model_dump() if body.region else None, plan["dimensions"])
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    if within is not None:
        from ..helpers.region_voxels import clip_to
        region = clip_to(within.box(body.level), region)
        if any(region[2 * a + 1] <= region[2 * a] for a in range(3)):
            raise HTTPException(status_code=422, detail="The region covers no voxel of this level (in the part chosen)")
    whole = region == (0, plan["dimensions"][0], 0, plan["dimensions"][1], 0, plan["dimensions"][2])
    return plan, lo, hi, None if whole else region


def _mesh_estimate(volume: Volume, body: VolumeMeshParams, lo: float, hi: Optional[float], region, within=None) -> dict:
    try:
        return volume_mesh.estimate(_volume_dir(volume.slug), body.level, lo, hi, sigma=body.sigma, region=region,
                                    within=within, close=body.close, threads=settings.FILTER_THREADS)
    except SliceError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


def _mesh_refusal(estimate: dict, limit_seconds: Optional[float]) -> Optional[str]:
    if settings.VOLUME_MESH_MAX_FACES and estimate["faces"] > settings.VOLUME_MESH_MAX_FACES:
        return (f"The surface would have about {estimate['faces']:,} triangles, more than the {settings.VOLUME_MESH_MAX_FACES:,} "
                "this server makes at once. Choose a coarser level, smooth, or make the mesh of a part of the volume.")
    if limit_seconds is not None and estimate["seconds"] > limit_seconds:
        return f"It would take about {_minutes(estimate['seconds'])}; one mesh may take at most {_minutes(limit_seconds)}."
    return None


@router.get("/volume-mesh/{volume_id}", response_model=VolumeMeshOptions)
def volume_mesh_options(volume_id: int, session: Session = Depends(get_session), user: User = Depends(account)):
    """The levels a mesh can be made of and the limits. Anybody who can see the volume gets the answer; `can_process`
    says whether they may make one (the slice views show the button only then)."""
    volume = _ready_volume(session, user, volume_id)
    meta = _volume_meta(volume)
    levels = _mesh_levels(volume)
    dtype = str(meta.get("format", "uint8"))
    dmin, dmax = volume_mesh.dtype_range(dtype)
    default = next((lv["level"] for lv in levels if lv["voxels"] <= _DEFAULT_MESH_VOXELS), levels[-1]["level"])
    quota = filter_budget.quota_for(session, user, volume.project_id, _pending_export_bytes(session))
    return VolumeMeshOptions(
        volume_id=volume.id, title=volume.title, data_type=dtype, data_min=dmin, data_max=dmax,
        unit=(str(meta["unit"]) if meta.get("unit") else None),
        can_process=_can_filter(session, user, volume) and not settings.READ_ONLY,
        default_level=default, levels=[VolumeMeshLevel(**lv) for lv in levels],
        max_faces=settings.VOLUME_MESH_MAX_FACES, max_target_faces=settings.VOLUME_MESH_MAX_TARGET_FACES,
        limit_seconds=quota.max_seconds,
    )


@router.post("/volume-mesh/{volume_id}/estimate", response_model=VolumeMeshEstimate)
def estimate_volume_mesh(volume_id: int, body: VolumeMeshParams, session: Session = Depends(get_session), user: User = Depends(account)):
    """What the mesh would be: the surface is found on a coarse level of the volume (a second or two on the server) and
    the number of triangles and the time scaled to the chosen level. Shown before the button is pressed."""
    volume = _ready_volume(session, user, volume_id)
    if not _can_filter(session, user, volume):
        raise HTTPException(status_code=403, detail="You may not make meshes in this project. Ask an editor to allow it.")
    within, _row = _mesh_within(session, volume, body.region_id, body.level)
    _plan, lo, hi, region = _mesh_inputs(volume, body, _volume_meta(volume), within)
    found = _mesh_estimate(volume, body, lo, hi, region, within)
    limit = filter_budget.quota_for(session, user, volume.project_id, _pending_export_bytes(session)).max_seconds
    why = _mesh_refusal(found, limit)
    return VolumeMeshEstimate(**found, limit_seconds=limit, allowed=why is None, reason=why)


def _free_mesh_slug(session: Session, wanted: str) -> str:
    candidate, n = wanted, 2
    while (session.exec(select(Mesh.id).where(Mesh.slug == candidate)).first() is not None
           or (settings.MESHES_DIR / candidate).exists()):
        suffix = f"-{n}"
        candidate = wanted[: 63 - len(suffix)] + suffix
        n += 1
    return candidate


def _threshold_text(lo: float, hi: Optional[float]) -> str:
    return f"{lo:g}\u2013{hi:g}" if hi is not None else f"\u2265 {lo:g}"


@router.post("/volume-mesh/{volume_id}", response_model=TaskRead)
def request_volume_mesh(
    volume_id: int, body: VolumeMeshRequest, request: Request, background_tasks: BackgroundTasks,
    session: Session = Depends(get_session), user: User = Depends(account),
):
    """Makes a new mesh in the volume's project from the surface of the voxels whose values are in [lo, hi] (hi empty:
    above lo) at one level of the volume. The mesh appears at once, "processing", and the returned task reports the
    progress; when it is done the mesh is ready like an uploaded one (its download is the simplified PLY)."""
    volume = _ready_volume(session, user, volume_id)
    if not _can_filter(session, user, volume):
        raise HTTPException(status_code=403, detail="You may not make meshes in this project. Ask an editor to allow it.")
    if settings.READ_ONLY:
        raise HTTPException(status_code=403, detail="This server is read-only")
    if body.target_faces > settings.VOLUME_MESH_MAX_TARGET_FACES:
        raise HTTPException(status_code=422, detail=f"The simplified mesh may keep at most {settings.VOLUME_MESH_MAX_TARGET_FACES:,} triangles")
    meta = _volume_meta(volume)
    within, region_row = _mesh_within(session, volume, body.region_id, body.level)
    plan, lo, hi, region = _mesh_inputs(volume, body, meta, within)
    _check_active_limit(session, user)
    if shutil.disk_usage(settings.MESHES_DIR if settings.MESHES_DIR.exists() else settings.DATA_DIR).free < 2 * 1024 ** 3:
        raise HTTPException(status_code=507, detail="There is not enough free disk space for a new mesh. Ask an administrator.")
    limit = filter_budget.quota_for(session, user, volume.project_id, _pending_export_bytes(session)).max_seconds
    if limit is not None or plan["voxels"] > volume_mesh.SAMPLE_VOXELS:   # (refuse what cannot work before it is queued)
        why = _mesh_refusal(_mesh_estimate(volume, body, lo, hi, region, within), limit)
        if why:
            raise HTTPException(status_code=413, detail=why)

    title = (body.title or "").strip() or f"{volume.title} mesh {_threshold_text(lo, hi)}"[:120]
    slug = _free_mesh_slug(session, slugify(title, fallback=f"{volume.slug}-mesh")[:60])
    mesh_dir = settings.MESHES_DIR / slug
    try:
        mesh_dir.mkdir(parents=True, exist_ok=False)
    except FileExistsError:
        raise HTTPException(status_code=409, detail="Try again: that name was just taken")
    from .. import workdir
    workdir.prepare_work_dir("meshes", slug, mesh_dir)
    w, h, d = plan["dimensions"]
    spec = {"level": body.level, "lo": lo, "hi": hi, "sigma": body.sigma, "region": list(region) if region else None,
            "region_id": region_row.id if region_row else None, "region_name": region_row.name if region_row else None,
            "close": body.close, "min_faces": body.min_faces, "keep": body.keep, "smooth": body.smooth, "target_faces": body.target_faces}
    how = [f"threshold {_threshold_text(lo, hi)}"]
    if body.sigma:
        how.append(f"smoothed by {body.sigma:g} voxels")
    if region_row is not None:
        how.append(f"inside region “{region_row.name}”")
    elif region:
        how.append(f"region x {region[0]}-{region[1]}, y {region[2]}-{region[3]}, slices {region[4]}-{region[5]}")
    if body.keep:
        how.append(f"the {body.keep} largest piece{'s' if body.keep != 1 else ''}")
    elif body.min_faces:
        how.append(f"pieces of at least {body.min_faces} triangles")
    if body.target_faces:
        how.append(f"at most {body.target_faces:,} triangles")
    mesh = Mesh(
        slug=slug, title=title, project_id=volume.project_id, tags=volume.tags, created_by=user.id, status=AssetStatus.processing,
        file_extension="ply", derived_from_id=volume.id, derived_spec=json.dumps(spec),
        description=f"Surface of “{volume.title}” (level {body.level}, {w} x {h} x {d} voxels): {', '.join(how)}.",
        status_log=f"{processing._now()}  Queued: mesh of “{volume.title}”\n",
    )
    session.add(mesh)
    session.flush()
    task = ProcessingTask(
        kind=processing.KIND_VOLUME_MESH, volume_id=volume.id, volume_slug=volume.slug, volume_title=volume.title,
        created_by=user.id, progress_total=max(1, -(-(d - 1) // 64)) + 2,
        params=json.dumps({**spec, "mesh_id": mesh.id, "mesh_slug": slug, "mesh_title": title}),
    )
    processing.add_log(task, f"Queued: mesh “{title}” from level {body.level} ({w} x {h} x {d} voxels)")
    session.add(task)
    session.flush()
    audit.record(session, request, user, "mesh.create", "mesh", mesh.id, mesh.slug, title=title, derived_from=volume.id, level=body.level)
    audit.record(session, request, user, "task.create", "volume", volume.id, volume.slug, kind=task.kind, level=body.level, task_id=task.id)
    session.commit()
    session.refresh(task)
    try:
        jobs.dispatch(background_tasks, session, "task", task, processing.run_task, task.id)
    except HTTPException:   # no job queue: the new mesh must not stay "processing" for ever
        processing.discard_dataset(session, task, "the job could not be queued")
        session.commit()
        raise
    return _read(task, user, _names(session, [task]))
