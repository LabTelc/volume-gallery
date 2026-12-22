"""Processing tasks: work done on a volume in the background whose result is a file to download.

A person asks for a task (a TIFF stack of one resolution level of a volume, or the PDF of a project's report; see
routers/processing.py); a row in
models.ProcessingTask records it and the work is queued like the conversions of uploads (jobs.dispatch: on the
Redis worker, or as a background task of the web process when there is no queue). The row follows the work
(queued -> running -> ready | failed), carries its progress for the Processing page, and says when the result will
be deleted: a result is kept VG_EXPORT_RETENTION_HOURS after it was made, then its file is removed and the row
becomes "expired" (rows of expired and failed tasks are forgotten after FORGET_AFTER).

    <volumes>/<slug>/exports/t<task id>.zip      the result of a task, in the volume's folder: it is deleted
                                                 with the volume, counted in its disk usage, and served by
                                                 nginx from the same place as the volume's other files
    <projects>/<slug>/exports/t<task id>.pdf     the same for a task of a project (the PDF of its report)

A mesh made from a volume ("volume_mesh", helpers/volume_mesh.py) is like a filtered copy: its result is a new mesh in
the volume's project (the task's volume_id is the SOURCE volume, params["mesh_id"] the new mesh).

A registration of a comparison ("register_volumes", registration.py) has no file either: the transform it found is
kept in the task's params ("result") and the compare view offers it to the person.

A new kind of task is added by writing a function `runner(session, task, progress)` that does the work, fills in
`task.result_name`, `task.result_bytes` and `task.download_name` and calls `progress(done, total)` now and then
(it raises TaskCancelled when somebody deleted the task: let it pass; a half-written file is the runner's to
remove, remove_result does it), by registering it in RUNNERS and by adding
an endpoint that creates the task (routers/processing.py). Nothing else needs to change.
"""
import json
import os
import shutil
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable, Dict, Iterable, Optional

from sqlmodel import Session, select

from .config import settings
from .database import engine
from . import report_store
from .helpers import report_pdf, tiff_export
from .helpers.slices import SliceError
from .models import AssetStatus, Mesh, ProcessingTask, Project, ProjectAttachment, ProjectImage, ProjectReport, TaskStatus, User, Volume, VolumeRegion
from .utils import _now, get_utc_now

KIND_TIFF = "tiff_export"
KIND_REPORT_PDF = "report_pdf"
KIND_FILTER_VOLUME = "filter_volume"   # a new volume made by filtering every slice of another (helpers/filter_volume.py)
KIND_REGISTER = "register_volumes"     # the automatic registration of a comparison (registration.py)
KIND_VOLUME_MESH = "volume_mesh"       # a new mesh made from the surface of a threshold of a volume (helpers/volume_mesh.py)
KIND_REGION_STATS = "region_stats"     # the statistics of a large region (helpers/region_stats.py, routers/regions.py)
KIND_REGION_GROW = "region_grow"       # a region grown through the whole volume, and its mask (helpers/region_grow.py)
KIND_REGION_IMPORT = "region_import"   # regions made from a label file (helpers/region_import.py)
KIND_PORES = "pores"                   # the pores of a volume, as one region of numbered voxels (helpers/pores.py)
REGION_KINDS = (KIND_REGION_STATS, KIND_REGION_GROW, KIND_REGION_IMPORT, KIND_PORES)
REGION_COLORS = ("#ffb020", "#4cc9f0", "#f72585", "#7bd389", "#b388ff", "#ff6b6b", "#ffd166", "#06d6a0")   # (as the panel's)
#: Kinds whose result is not a file to download: the new dataset stays; the task row only records how it was made.
DATASET_KINDS = (KIND_FILTER_VOLUME, KIND_VOLUME_MESH)
#: Kinds with no file at all: what they found is kept in the task's params ("result") and does not expire.
NO_FILE_KINDS = DATASET_KINDS + (KIND_REGISTER,) + REGION_KINDS
EXPORTS_DIR = "exports"
ACTIVE = (TaskStatus.queued, TaskStatus.running)
FORGET_AFTER = timedelta(days=30)   # how long the rows of expired and failed tasks stay in the list
_PROGRESS_EVERY = 1.0               # seconds between two writes of a task's progress to the database
_FREE_SPACE_MARGIN = 64 * 1024 ** 2  # bytes that must stay free beyond what a result needs


class TaskCancelled(Exception):
    """The task was deleted while it ran."""


class TaskError(Exception):
    """A task that cannot be done; the message is shown to the person."""


def exports_dir(slug: str) -> Path:
    return settings.VOLUMES_DIR / slug / EXPORTS_DIR


def project_exports_dir(slug: str) -> Path:
    return settings.PROJECTS_DIR / slug / EXPORTS_DIR


def folder_of(task: ProcessingTask) -> Path:
    """The folder a task's result is kept in: the exports folder of its project, or of its volume."""
    return project_exports_dir(task.project_slug) if task.project_id else exports_dir(task.volume_slug)


def result_path(task: ProcessingTask) -> Optional[Path]:
    return folder_of(task) / task.result_name if task.result_name else None


def params_of(task: ProcessingTask) -> dict:
    try:
        value = json.loads(task.params or "{}")
        return value if isinstance(value, dict) else {}
    except ValueError:
        return {}


def aware(dt: Optional[datetime]) -> Optional[datetime]:
    """SQLite hands datetimes back without their time zone: they are all UTC."""
    if dt is None:
        return None
    return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt.astimezone(timezone.utc)


def fmt_bytes(n: float) -> str:
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024 or unit == "GB":
            return f"{n:.0f} {unit}" if unit == "B" else f"{n:.1f} {unit}"
        n /= 1024
    return f"{n:.1f} GB"


def add_log(task: ProcessingTask, message: str) -> None:
    task.status_log = (task.status_log or "") + f"{_now()}  {message}\n"


def remove_result(task: ProcessingTask) -> None:
    """Deletes the task's result file and whatever a run of it left half-written (t<id>.zip is where the
    TIFF stack goes, t<id>.pdf the PDF of a report; a task that has not finished has no result_name yet)."""
    folder = folder_of(task)
    names = {f"t{task.id}.zip", f"t{task.id}.pdf"}
    if task.result_name:
        names.add(task.result_name)
    for name in names:
        (folder / name).unlink(missing_ok=True)
        (folder / f"{name}.partial").unlink(missing_ok=True)


# ----------------------------------------------------------------------------------------- the kinds of task

def _run_tiff_export(session: Session, task: ProcessingTask, progress: Callable[[int, int], None]) -> None:
    level = int(params_of(task).get("level", 0))
    vol_dir = settings.VOLUMES_DIR / task.volume_slug
    try:
        meta = tiff_export.read_meta(vol_dir)
        option = next((o for o in tiff_export.level_options(meta) if o["level"] == level), None)
    except SliceError as exc:
        raise TaskError(str(exc)) from exc
    if option is None:
        raise TaskError(f"This volume has no level {level}")
    target_dir = exports_dir(task.volume_slug)
    target_dir.mkdir(parents=True, exist_ok=True)
    free = shutil.disk_usage(target_dir).free
    if free < option["bytes"] + _FREE_SPACE_MARGIN:
        raise TaskError(
            f"Not enough free disk space: the stack needs about {fmt_bytes(option['bytes'])} and {fmt_bytes(free)} "
            "is free. Choose a coarser level, or ask the administrator to free space."
        )
    w, h, d = option["dimensions"]
    add_log(task, f"Writing level {level} ({w} x {h} x {d} voxels, about {fmt_bytes(option['bytes'])})")
    session.add(task)
    session.commit()
    out = target_dir / f"t{task.id}.zip"
    try:
        size = tiff_export.export_tiff_zip(
            vol_dir, level, out, name=f"{task.volume_slug}_lod{level}", title=task.volume_title,
            threads=settings.EXPORT_THREADS, progress=progress,
        )
    except SliceError as exc:
        raise TaskError(str(exc)) from exc
    task.result_name = out.name
    task.result_bytes = size
    task.download_name = tiff_export.download_name(task.volume_slug, level)


def _run_report_pdf(session: Session, task: ProcessingTask, progress: Callable[[int, int], None]) -> None:
    project = session.get(Project, task.project_id) if task.project_id else None
    if project is None:
        raise TaskError("The project no longer exists")
    task.project_slug, task.project_title = project.slug, project.title
    try:
        markdown = report_store.read_text(project.slug)
    except OSError as exc:
        raise TaskError(f"Could not read the report: {exc}") from exc
    report = session.exec(select(ProjectReport).where(ProjectReport.project_id == project.id)).first()
    editor = session.get(User, report.updated_by) if report and report.updated_by else None
    attachments = session.exec(select(ProjectAttachment).where(ProjectAttachment.project_id == project.id)
                               .order_by(ProjectAttachment.id)).all()
    images_dir = report_store.report_path(project.slug).parent
    image_names = {im.filename: im.id for im in session.exec(
        select(ProjectImage).where(ProjectImage.project_id == project.id).order_by(ProjectImage.id)).all()}

    def load_image(image_id: int) -> Optional[bytes]:
        """The bytes of an image uploaded to THIS project's report (an id of another project's is not found)."""
        image = session.get(ProjectImage, image_id)
        if image is None or image.project_id != project.id or Path(image.stored_name).name != image.stored_name:
            return None
        try:
            return (images_dir / image.stored_name).read_bytes()
        except OSError:
            return None

    target_dir = project_exports_dir(project.slug)
    target_dir.mkdir(parents=True, exist_ok=True)
    if shutil.disk_usage(target_dir).free < _FREE_SPACE_MARGIN:
        raise TaskError("Not enough free disk space for the PDF. Ask the administrator to free space.")
    add_log(task, "Rendering the report")
    session.add(task)
    session.commit()
    document = report_pdf.ReportDocument(
        title=project.title, markdown=markdown, description=project.description or "",
        tags=[t for t in (project.tags or "").split(",") if t],
        attachments=[report_pdf.Attachment(a.filename, a.size or 0, a.description or "") for a in attachments],
        updated_at=report.updated_at if report else None, updated_by=editor.username if editor else None,
        generated_at=get_utc_now(), image_loader=load_image, image_names=image_names,
    )
    out = target_dir / f"t{task.id}.pdf"
    try:
        size = report_pdf.render_report_pdf(
            document, out, progress=progress, font_dir=settings.PDF_FONT_DIR or None,
            family=str(params_of(task).get("font") or report_pdf.DEFAULT_FAMILY),
        )
    except OSError as exc:
        raise TaskError(f"Could not write the PDF: {exc}") from exc
    task.result_name = out.name
    task.result_bytes = size
    task.download_name = report_pdf.download_name(project.slug)


def _run_filter_volume(session: Session, task: ProcessingTask, progress: Callable[[int, int], None]) -> None:
    """Filters every slice of a volume and packs the result as the new volume the task's row (volume_id) stands for."""
    from . import filter_budget, workdir
    from .helpers import filter_volume, slice_filters
    from .routers.volumes import _invalidate_volume_cache

    params = params_of(task)
    target = session.get(Volume, task.volume_id)
    if target is None:
        raise TaskCancelled()
    source = session.get(Volume, int(params.get("source_volume_id") or 0))
    if source is None or source.status != AssetStatus.ready:
        raise TaskError("The volume this copy is made from is gone or no longer ready")
    try:
        chain = slice_filters.clean_chain(params.get("chain"))
    except slice_filters.ChainError as exc:
        raise TaskError(str(exc)) from exc
    level = int(params.get("level", 0))
    out_dir = settings.VOLUMES_DIR / target.slug
    scratch = workdir.work_dir_for("volumes", target.slug, out_dir)

    def log(message: str) -> None:
        print(f"[Task {task.id}] {message}")
        if message.startswith("Filtered "):
            add_log(task, message)
            session.add(task)
            session.commit()

    add_log(task, f"Filtering level {level} of '{source.title}' with {', '.join(slice_filters.describe(chain)) or 'no filter'}")
    session.add(task)
    session.commit()
    try:
        result = filter_volume.run_filter(
            settings.VOLUMES_DIR / source.slug, level, chain, out_dir=out_dir, scratch_dir=scratch, window=params.get("window"),
            region=tuple(params["region"]) if params.get("region") else None, threads=settings.FILTER_THREADS, progress=progress,
            guard=filter_budget.make_guard(out_dir, int(params.get("estimated_bytes") or 0)), log=log,
        )
    except slice_filters.ChainError as exc:
        raise TaskError(str(exc)) from exc
    except SliceError as exc:
        raise TaskError(str(exc)) from exc
    session.refresh(target)
    target.num_lod_levels = result["max_lod"]
    target.status = AssetStatus.ready
    target.finished_at = get_utc_now()
    target.status_log = (target.status_log or "") + f"{_now()}  Ready\n"
    session.add(target)
    task.result_bytes = int(result["bytes"])
    _invalidate_volume_cache(target.id)


def _run_volume_mesh(session: Session, task: ProcessingTask, progress: Callable[[int, int], None]) -> None:
    """Finds the surface of the threshold range of the source volume (task.volume_id) and makes it the mesh the task's
    params name (mesh_id): marching cubes to a PLY on the processing disk, then MeshLab's smoothing and simplification
    into the mesh's _upload.ply (what a download gives), then the usual conversion to the viewer's Nexus file."""
    from . import workdir
    from .helpers import mesh as mesh_helpers, volume_mesh

    params = params_of(task)
    mesh = session.get(Mesh, int(params.get("mesh_id") or 0))
    if mesh is None:
        raise TaskCancelled()
    source = session.get(Volume, task.volume_id)
    if source is None or source.status != AssetStatus.ready:
        raise TaskError("The volume this mesh is made from is gone or no longer ready")
    level = int(params.get("level", 0))
    mesh_dir = settings.MESHES_DIR / mesh.slug
    mesh_dir.mkdir(parents=True, exist_ok=True)
    scratch = workdir.work_dir_for("meshes", mesh.slug, mesh_dir)
    scratch.mkdir(parents=True, exist_ok=True)
    steps = [0]

    def log(message: str) -> None:
        print(f"[Task {task.id}] {message}")
        add_log(task, message)
        mesh.status_log = (mesh.status_log or "") + f"{_now()}  {message}\n"
        session.add(task)
        session.add(mesh)
        session.commit()

    def layer_progress(done: int, total: int) -> None:
        steps[0] = total
        progress(done, total + 2)   # (+ the clean-up and the conversion)

    hi = params.get("hi")
    log(f"Surface of level {level} of '{source.title}' where the data is "
        + (f"between {params['lo']:g} and {hi:g}" if hi is not None else f"above {params['lo']:g}")
        + (f", smoothed by {params.get('sigma', 0):g} voxels" if params.get("sigma") else ""))
    raw = scratch / "surface.ply"
    within = None
    if params.get("region_id"):
        from .helpers import region_voxels
        region = session.get(VolumeRegion, int(params["region_id"]))
        if region is None or region.volume_id != source.id:
            raise TaskError(f"The region “{params.get('region_name') or params['region_id']}” the mesh is cut to was deleted")
        try:
            within = region_voxels.voxels_of_row(settings.VOLUMES_DIR / source.slug, region)
        except ValueError as exc:
            raise TaskError(f"Region “{region.name}”: {exc}") from exc
        log(f"Only inside region “{region.name}”")
    try:
        result = volume_mesh.run_surface(
            settings.VOLUMES_DIR / source.slug, level, float(params["lo"]), None if hi is None else float(hi), raw, scratch,
            sigma=float(params.get("sigma") or 0), region=tuple(params["region"]) if params.get("region") else None, within=within,
            close=bool(params.get("close", True)), min_faces=int(params.get("min_faces") or 0), keep=int(params.get("keep") or 0),
            max_faces=settings.VOLUME_MESH_MAX_FACES, threads=settings.FILTER_THREADS, progress=layer_progress, log=log,
        )
    except volume_mesh.SurfaceAborted as exc:
        raise TaskError(str(exc)) from exc
    except SliceError as exc:
        raise TaskError(str(exc)) from exc
    upload = mesh_dir / "_upload.ply"
    smooth, target = int(params.get("smooth") or 0), int(params.get("target_faces") or 0)
    try:
        if smooth or (target and result["faces"] > target):
            mesh_helpers.simplify_mesh(raw, upload, scratch, smooth=smooth, target_faces=target, log=log)
            raw.unlink(missing_ok=True)
        else:
            shutil.move(str(raw), str(upload))
        progress(steps[0] + 1, steps[0] + 2)
        log("Converting to the viewer's multi-resolution format")
        mesh_helpers.convert_mesh_to_nxz(scratch, mesh_dir, log)
    except ValueError as exc:
        raise TaskError(str(exc)) from exc
    finally:
        workdir.discard_job("meshes", mesh.slug)
    session.refresh(mesh)
    mesh.status = AssetStatus.ready
    mesh.finished_at = get_utc_now()
    mesh.status_log = (mesh.status_log or "") + f"{_now()}  Ready\n"
    session.add(mesh)
    task.result_bytes = sum(f.stat().st_size for f in (upload, mesh_dir / mesh_helpers.OUTPUT_FILE) if f.exists())


def _run_register(session: Session, task: ProcessingTask, progress: Callable[[int, int], None]) -> None:
    """Registers volume B of a comparison to its volume A, starting from the alignment the person made (params
    "start"); the refined transform goes in params["result"] for the compare view to offer (nothing else changes)."""
    from . import comparisons, registration
    from .models import Comparison

    params = params_of(task)
    comparison = session.get(Comparison, int(params.get("comparison_id") or 0))
    if comparison is None:
        raise TaskError("The comparison was deleted")
    a, b = session.get(Volume, comparison.volume_a_id), session.get(Volume, comparison.volume_b_id)
    if a is None or b is None or a.status != AssetStatus.ready or b.status != AssetStatus.ready:
        raise TaskError("Both volumes of the comparison must exist and be ready")
    dir_a, dir_b = settings.VOLUMES_DIR / a.slug, settings.VOLUMES_DIR / b.slug
    extent_a, extent_b = comparisons.physical_extent(dir_a), comparisons.physical_extent(dir_b)
    try:
        start = comparisons.clean_transform(params.get("start") or {}, extent_a, extent_b)
    except comparisons.TransformError as exc:
        raise TaskError(f"The starting alignment is not valid: {exc}") from exc
    mode = params.get("mode") or start["mode"]

    def log(message: str) -> None:
        print(f"[Task {task.id}] {message}")
        add_log(task, message)
        session.add(task)
        session.commit()

    log(f"Registering '{b.title}' to '{a.title}' ({mode}, {params.get('metric', 'ncc')}, {params.get('quality', 'fast')})")
    try:
        result = registration.register(dir_a, dir_b, start, mode=mode, metric=params.get("metric", "ncc"),
                                       quality=params.get("quality", "fast"), progress=progress, log=log)
    except registration.RegistrationError as exc:
        raise TaskError(str(exc)) from exc
    try:
        cleaned = comparisons.clean_transform({"matrix": result["matrix"], "translation": result["translation"], "mode": mode,
                                               "landmarks": start["landmarks"]}, extent_a, extent_b)
    except comparisons.TransformError as exc:
        raise TaskError(f"The registration ended outside what an alignment may be: {exc}") from exc
    res, rms = comparisons.residuals(cleaned)
    result.update(matrix=cleaned["matrix"], translation=cleaned["translation"], mode=mode, rms=rms)
    params["result"] = result
    task.params = json.dumps(params)
    task.result_bytes = 0
    name = "correlation" if result["metric"] == "ncc" else "mutual information"
    add_log(task, (f"Similarity ({name}) {result['before']:.4f} -> {result['after']:.4f}: B turned {result['turn_deg']:.2f}°, "
                   f"moved {result['shift_um']:.1f} µm" if result["improved"] else
                   f"The alignment could not be improved (similarity ({name}) {result['before']:.4f})"))


def _run_region_stats(session: Session, task: ProcessingTask, progress: Callable[[int, int], None]) -> None:
    """The statistics of a region that is too large to compute during a request. They go in the region's
    row (and in params["result"]); a region changed or deleted meanwhile gets nothing (its shape is not the one measured)."""
    from .helpers import region_stats
    from .models import VolumeRegion

    params = params_of(task)
    region_id = int(params.get("region_id") or 0)

    def current() -> VolumeRegion:
        row = session.get(VolumeRegion, region_id)
        if row is not None:
            session.refresh(row)
        if row is None or row.volume_id != task.volume_id:
            raise TaskError("The region was deleted")
        if row.kind != params.get("kind") or row.spec != params.get("spec"):
            raise TaskError("The region was changed: compute its statistics again")
        return row

    region = current()
    volume = session.get(Volume, task.volume_id)
    if volume is None or volume.status != AssetStatus.ready:
        raise TaskError("The volume is not ready")
    level = int(params.get("level") or 0)
    add_log(task, f"Region “{region.name}” ({region.kind}) at level {level}")
    session.add(task)
    session.commit()
    try:
        from .helpers.region_grow import mask_path
        vol_dir = settings.VOLUMES_DIR / volume.slug
        result = region_stats.compute(vol_dir, region.kind, json.loads(region.spec), level=level, progress=progress,
                                      mask_path=mask_path(vol_dir, region.id), keys=params.get("keys"), reference=params.get("reference"))
    except (ValueError, SliceError) as exc:
        raise TaskError(str(exc)) from exc
    region = current()
    result["computed_at"] = get_utc_now().isoformat()
    region.stats = json.dumps(result)
    session.add(region)
    params["result"] = result
    task.params = json.dumps(params)
    task.result_bytes = 0
    values = result["values"]
    mean = f"mean {values['mean']:.6g} of " if values.get("mean") is not None else ""
    add_log(task, f"Statistics: {mean}{values['count']:,} voxels ({result['seconds']:.1f} s)")


def _run_region_grow(session: Session, task: ProcessingTask, progress: Callable[[int, int], None]) -> None:
    """Grows a region through the whole volume (helpers/region_grow.py): its mask goes beside the volume's files, its bounding
    box into its spec and its statistics (at the level it was grown at) into its row. A region changed or deleted meanwhile
    gets nothing."""
    from .helpers import region_grow
    from .models import VolumeRegion

    params = params_of(task)
    region_id = int(params.get("region_id") or 0)

    def current() -> VolumeRegion:
        row = session.get(VolumeRegion, region_id)
        if row is not None:
            session.refresh(row)
        if row is None or row.volume_id != task.volume_id:
            raise TaskError("The region was deleted")
        if row.spec != params.get("spec"):
            raise TaskError("The region was changed: it is grown again by a new task")
        return row

    region = current()
    volume = session.get(Volume, task.volume_id)
    if volume is None or volume.status != AssetStatus.ready:
        raise TaskError("The volume is not ready")
    spec = json.loads(region.spec)
    level = int(spec.get("level") or 0)
    add_log(task, f"Region “{region.name}”: values {spec['lo']:g} to {spec['hi']:g} from voxel "
                  f"{', '.join(str(v) for v in spec['seed'])}, at level {level}")
    session.add(task)
    session.commit()
    vol_dir = settings.VOLUMES_DIR / volume.slug
    final = region_grow.mask_path(vol_dir, region.id)
    tmp = final.with_name(f"{region.id}.task{task.id}.npz")
    try:
        try:
            result = region_grow.grow_volume(vol_dir, spec, tmp, level=level, max_voxels=spec.get("max_voxels"), progress=progress)
        except (ValueError, SliceError) as exc:
            raise TaskError(str(exc)) from exc
        region = current()
        os.replace(tmp, final)
    finally:
        tmp.unlink(missing_ok=True)
    spec["bbox"] = result.pop("bbox")
    region.spec = json.dumps(spec)
    result["computed_at"] = get_utc_now().isoformat()
    region.stats = json.dumps(result)
    region.stats_task_id = None
    session.add(region)
    params["result"] = result
    task.params = json.dumps(params)
    task.result_bytes = 0
    add_log(task, f"Grown: {result['values']['count']:,} voxels, mean {result['values']['mean']:.6g} ({result['seconds']:.1f} s)")


def _run_pores(session: Session, task: ProcessingTask, progress: Callable[[int, int], None]) -> None:
    """Finds the pores of a volume (helpers/pores.py): their folder goes beside the volume's files, what was found into the
    region's spec and the statistics of the values in the pores into its row. A region deleted meanwhile gets nothing."""
    from .helpers import pores, region_voxels

    params = params_of(task)
    region_id = int(params.get("region_id") or 0)

    def current() -> VolumeRegion:
        row = session.get(VolumeRegion, region_id)
        if row is not None:
            session.refresh(row)
        if row is None or row.volume_id != task.volume_id:
            raise TaskError("The pore analysis was deleted")
        return row

    row = current()
    volume = session.get(Volume, task.volume_id)
    if volume is None or volume.status != AssetStatus.ready:
        raise TaskError("The volume is not ready")
    spec = json.loads(row.spec)
    vol_dir = settings.VOLUMES_DIR / volume.slug
    within = None
    if spec.get("region_id"):
        region = session.get(VolumeRegion, int(spec["region_id"]))
        if region is None or region.volume_id != volume.id:
            raise TaskError("The region the pores were to be found in was deleted")
        if region.kind != params.get("within_kind") or region.spec != params.get("within_spec"):
            raise TaskError("The region the pores were to be found in was changed: start the analysis again")
        try:
            within = region_voxels.voxels_of_row(vol_dir, region)
        except (ValueError, SliceError) as exc:
            raise TaskError(f"Region “{region.name}”: {exc}") from exc
    low = f"{spec['lo']:g} to " if spec.get("lo") is not None else "up to "
    add_log(task, f"Pores “{row.name}”: values {low}{spec['hi']:g}, smoothing {spec['sigma']:g}, at least {spec['min_voxels']:,} voxels, "
                  f"at level {spec['level']}" + (f", inside “{spec.get('region_name')}”" if within is not None else "")
                  + "".join(f", {words}" for key, words in (
                      ("split", "touching pores split"), ("shape", "shapes"), ("network", "pore network"),
                      ("thickness_map", "local thickness"), ("spatial", "spatial statistics")) if spec.get(key)))
    session.add(task)
    session.commit()
    pores.remove(vol_dir, row.id)
    final = pores.pores_dir(vol_dir, row.id)
    tmp = final.with_name(f".{row.id}.pores.{task.id}")
    try:
        try:
            result = pores.analyse(vol_dir, spec, tmp, within=within, threads=settings.FILTER_THREADS, progress=progress)
        except (ValueError, SliceError) as exc:
            raise TaskError(str(exc)) from exc
        row = current()
        os.replace(tmp, final)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    summary = result["summary"]
    spec.update(pores=summary["pores"], porosity=summary["porosity"])
    if result["bbox"]:
        spec["bbox"] = result["bbox"]
    row.spec = json.dumps(spec)
    if result["stats"]:
        row.stats = json.dumps({**result["stats"], "computed_at": get_utc_now().isoformat()})
    row.stats_task_id = None
    row.updated_at = get_utc_now()
    session.add(row)
    params["result"] = summary
    task.params = json.dumps(params)
    task.result_bytes = 0
    share = f", porosity {100 * summary['porosity']:.3g} %" if summary["porosity"] is not None else ""
    parts = f" in {summary['voids']:,} voids" if "voids" in summary else ""
    add_log(task, f"Found {summary['pores']:,} pores{parts}{share} ({result['seconds']:.1f} s)")


def discard_dataset(session: Session, task: ProcessingTask, reason: Optional[str] = None) -> None:
    """What a filtered copy that did not finish leaves behind. With a `reason` (it failed) the volume stays in the
    list as failed, its files removed; without (it was stopped) the volume is deleted as if it had never been made."""
    from . import workdir

    if task.kind == KIND_VOLUME_MESH:
        _discard_mesh(session, task, reason)
        return
    if task.kind != KIND_FILTER_VOLUME:
        return
    volume = session.get(Volume, task.volume_id)
    folder = settings.VOLUMES_DIR / task.volume_slug
    workdir.discard_job("volumes", task.volume_slug)
    if volume is None:
        shutil.rmtree(folder, ignore_errors=True)
        return
    shutil.rmtree(folder, ignore_errors=True)
    if reason is None:
        session.delete(volume)
        return
    folder.mkdir(parents=True, exist_ok=True)  # (the folder keeps the slug for the failed row)
    volume.status = AssetStatus.failed
    volume.finished_at = get_utc_now()
    volume.status_log = (volume.status_log or "") + f"{_now()}  Failed: {reason}\n"
    session.add(volume)


def _discard_mesh(session: Session, task: ProcessingTask, reason: Optional[str]) -> None:
    """discard_dataset for a mesh made from a volume: its files go; without a reason (stopped) the mesh row too, with one
    (failed) the row stays, failed, with the reason in its log."""
    from . import workdir

    mesh = session.get(Mesh, int(params_of(task).get("mesh_id") or 0))
    slug = mesh.slug if mesh is not None else str(params_of(task).get("mesh_slug") or "")
    if not slug:
        return
    workdir.discard_job("meshes", slug)
    folder = settings.MESHES_DIR / slug
    shutil.rmtree(folder, ignore_errors=True)
    if mesh is None:
        return
    if reason is None:
        session.delete(mesh)
        return
    folder.mkdir(parents=True, exist_ok=True)   # (the folder keeps the slug for the failed row)
    mesh.status = AssetStatus.failed
    mesh.finished_at = get_utc_now()
    mesh.status_log = (mesh.status_log or "") + f"{_now()}  Failed: {reason}\n"
    session.add(mesh)


def _import_objects(session: Session, task: ProcessingTask, volume: Volume, upload: Path,
                    progress: Callable[[int, int], None]) -> None:
    """The shapes of a VG object file (helpers/region_object.py) as regions of the volume, placed by their position and
    size: nothing is checked against the volume. A slice region gets its statistics, as one drawn in the viewer does."""
    from .helpers import region_object, region_stats, region_voxels
    from .helpers.tiff_export import read_meta

    vol_dir = settings.VOLUMES_DIR / volume.slug
    try:
        if upload.stat().st_size > region_object.MAX_BYTES:
            raise ValueError("The file is too large for a VG object")
        meta = read_meta(vol_dir)
        objects, notes = region_object.read_objects(upload.read_bytes(), meta)
    except (ValueError, SliceError) as exc:
        raise TaskError(str(exc)) from exc
    _check_region_room(session, volume, len(objects), "object")
    made = []
    for i, o in enumerate(objects):
        row = VolumeRegion(volume_id=volume.id, name=o["name"], kind=o["kind"], spec=json.dumps(o["spec"]),
                           color=o["color"] or REGION_COLORS[i % len(REGION_COLORS)], description=o["description"],
                           visible=True, created_by=task.created_by)
        size = region_stats.voxels_in_box(meta, o["kind"], o["spec"], 0)
        if not size:
            notes.append(f"{o['name']} lies outside this volume or between its voxels: it covers none of them")
        elif region_stats.is_slice(o["kind"]) and size <= settings.REGION_SYNC_VOXELS:
            result = region_voxels.stats_of(vol_dir, region_voxels.voxels_of(vol_dir, o["kind"], o["spec"], meta=meta), 0)
            result["computed_at"] = get_utc_now().isoformat()
            row.stats = json.dumps(result)
        made.append(row)
        progress(i + 1, len(objects))
    session.add_all(made)                          # (after the last progress, which commits: all or none)
    session.flush()
    params = params_of(task)
    params["result"] = {"regions": [r.id for r in made], "level": 0}
    task.params = json.dumps(params)
    task.result_bytes = 0
    for note in notes[:20]:
        add_log(task, note)
    add_log(task, f"Made {len(made):,} region{'s' if len(made) != 1 else ''}: " + ", ".join(r.name for r in made[:12])
            + (" …" if len(made) > 12 else ""))


def _check_region_room(session: Session, volume: Volume, found: int, what: str) -> None:
    if not settings.MAX_REGIONS_PER_VOLUME:
        return
    existing = len(session.exec(select(VolumeRegion.id).where(VolumeRegion.volume_id == volume.id,
                                                              VolumeRegion.kind != "pores")).all())   # (pores do not count)
    room = settings.MAX_REGIONS_PER_VOLUME - existing
    if found > room:
        raise TaskError(f"The file has {found:,} {what}{'s' if found != 1 else ''}; the volume has room for {max(0, room):,} more regions "
                        f"(at most {settings.MAX_REGIONS_PER_VOLUME:,})")


def _run_region_import(session: Session, task: ProcessingTask, progress: Callable[[int, int], None]) -> None:
    """Makes a region (kind "mask") of each value of an uploaded label file (helpers/region_import.py): its mask beside the
    volume's files, its statistics at the level the labels have. All or none: a failure leaves no region behind."""
    from .helpers import region_grow, region_import, region_stats, region_voxels
    from .helpers.tiff_export import read_meta

    params = params_of(task)
    upload = Path(str(params.get("path") or ""))
    filename = str(params.get("filename") or upload.name)
    volume = session.get(Volume, task.volume_id)
    try:
        if volume is None or volume.status != AssetStatus.ready:
            raise TaskError("The volume is not ready")
        if not upload.is_file():
            raise TaskError("The uploaded file is gone: import it again")
        if region_import.kind_of(filename) == "object":
            _import_objects(session, task, volume, upload, progress)
            return
        vol_dir = settings.VOLUMES_DIR / volume.slug
        try:
            meta = read_meta(vol_dir)
            parts = region_import.open_parts(upload, filename, meta)
        except (ValueError, SliceError) as exc:
            raise TaskError(str(exc)) from exc
        largest = max((p.voxels for p in parts), default=0)   # (one part is in memory at a time)
        if largest > settings.REGION_IMPORT_VOXELS:
            raise TaskError(f"The labels have {largest:,} voxels, more than the {settings.REGION_IMPORT_VOXELS:,} "
                            "one import may have: export them at a coarser level of the volume")
        found = sum(len(p.values) for p in parts)
        if not found:
            raise TaskError("The file has no labels: every voxel is 0")
        _check_region_room(session, volume, found, "label")
        levels = sorted({p.level for p in parts})
        add_log(task, f"{found:,} label{'s' if found != 1 else ''} at level {', '.join(map(str, levels))} of the volume")
        session.add(task)
        session.commit()
        stem = region_import._name_of(filename)
        made, written = [], []
        total = found * 2
        step = 0
        try:
            for li, part in enumerate(parts):
                for value, mask in region_import.split(part.load(), part.level, region_stats._scale(meta, part.level),
                                                       part.values, part.origin):
                    entry = part.info.get(value, {})
                    name = (entry.get("name") or (f"{stem} {value}" if found > 1 else stem))[:120]
                    color = entry.get("color") or REGION_COLORS[len(made) % len(REGION_COLORS)]
                    spec = {"level": part.level, "bbox": mask.bbox0(), "label": value, "source": filename[:200]}
                    row = VolumeRegion(volume_id=volume.id, name=name, kind=region_stats.MASK, spec=json.dumps(spec), color=color,
                                       description=f"Imported from {filename}" + (f" (layer {li + 1}, value {value})" if len(parts) > 1
                                                                                  else f" (value {value})"),
                                       visible=True, created_by=task.created_by)
                    session.add(row)
                    session.flush()
                    path = region_grow.mask_path(vol_dir, row.id)
                    mask.save(path)
                    written.append(path)
                    made.append(row)
                    step += 1
                    progress(step, total)
            del parts
            for row in made:   # (the statistics, at the labels' level)
                rv = region_voxels.voxels_of_row(vol_dir, row, meta)
                result = region_voxels.stats_of(vol_dir, rv, json.loads(row.spec)["level"])
                result["computed_at"] = get_utc_now().isoformat()
                row.stats = json.dumps(result)
                session.add(row)
                step += 1
                progress(step, total)
            params["result"] = {"regions": [r.id for r in made], "level": levels[0]}
            task.params = json.dumps(params)
            task.result_bytes = 0
            add_log(task, f"Made {len(made):,} region{'s' if len(made) != 1 else ''}: " + ", ".join(r.name for r in made[:12])
                    + (" …" if len(made) > 12 else ""))
        except BaseException:
            session.rollback()
            for path in written:
                path.unlink(missing_ok=True)
            raise
    finally:
        upload.unlink(missing_ok=True)


RUNNERS: Dict[str, Callable[[Session, ProcessingTask, Callable[[int, int], None]], None]] = {
    KIND_TIFF: _run_tiff_export,
    KIND_REPORT_PDF: _run_report_pdf,
    KIND_FILTER_VOLUME: _run_filter_volume,
    KIND_REGISTER: _run_register,
    KIND_VOLUME_MESH: _run_volume_mesh,
    KIND_REGION_STATS: _run_region_stats,
    KIND_REGION_GROW: _run_region_grow,
    KIND_REGION_IMPORT: _run_region_import,
    KIND_PORES: _run_pores,
}


# ---------------------------------------------------------------------------------------------- running a task

def run_task(task_id: int) -> None:
    """Does a task. This is what the job queue (or the web process, without a queue) runs; it opens its own
    database session. Whatever happens, the task ends up ready or failed, or gone (when it was deleted)."""
    with Session(engine) as session:
        task = session.get(ProcessingTask, task_id)
        if task is None or task.status != TaskStatus.queued:
            return
        runner = RUNNERS.get(task.kind)
        task.status = TaskStatus.running
        task.started_at = get_utc_now()
        add_log(task, "Started")
        session.add(task)
        session.commit()
        print(f"[Task {task_id}] {task.kind} of '{task.project_slug or task.volume_slug}' started")

        last = [0.0]

        def progress(done: int, total: int) -> None:
            now = time.monotonic()
            if now - last[0] < _PROGRESS_EVERY and done < total:
                return
            last[0] = now
            if session.exec(select(ProcessingTask.id).where(ProcessingTask.id == task_id)).first() is None:
                raise TaskCancelled()  # deleted: the runner stops (and removes what it wrote)
            task.progress_done, task.progress_total = done, total
            session.add(task)
            session.commit()

        try:
            if runner is None:
                raise TaskError(f"Unknown kind of task: {task.kind}")
            runner(session, task, progress)
            task.status = TaskStatus.ready
            task.finished_at = get_utc_now()
            task.expires_at = None if task.kind in NO_FILE_KINDS else task.finished_at + timedelta(hours=settings.EXPORT_RETENTION_HOURS)
            task.progress_done = task.progress_total = max(task.progress_total, task.progress_done)
            add_log(task, "Ready" if task.kind in (KIND_REGISTER,) + REGION_KINDS else f"Ready ({fmt_bytes(task.result_bytes or 0)})")
        except TaskCancelled:
            remove_result(task)
            discard_dataset(session, task)
            session.commit()
            print(f"[Task {task_id}] cancelled")
            return
        except Exception as exc:  # noqa: BLE001 - the message is the point: it is shown to the person
            session.rollback()
            if session.get(ProcessingTask, task_id) is None:  # deleted while it ran
                return
            task = session.get(ProcessingTask, task_id)
            remove_result(task)
            discard_dataset(session, task, str(exc) if isinstance(exc, TaskError) else f"{type(exc).__name__}: {exc}")
            task.status = TaskStatus.failed
            task.finished_at = get_utc_now()
            add_log(task, f"Failed: {exc}" if isinstance(exc, TaskError) else f"Failed: {type(exc).__name__}: {exc}")
            print(f"[Task {task_id}] failed: {exc!r}")
        leftover = result_path(task)
        try:
            session.add(task)
            session.commit()
        except Exception:  # noqa: BLE001 - the row was deleted between the last check and now
            session.rollback()
            if leftover is not None:
                leftover.unlink(missing_ok=True)


# ----------------------------------------------------------------------------------------------- housekeeping

def cleanup_expired(now: Optional[datetime] = None) -> int:
    """Deletes the results that have outlived their retention (the task becomes "expired"), forgets old rows of
    expired and failed tasks and removes files in the exports folders that no task owns (left by a crash).
    Returns how many results were deleted."""
    now = now or get_utc_now()
    removed = 0
    with Session(engine) as session:
        for task in session.exec(select(ProcessingTask).where(ProcessingTask.status == TaskStatus.ready)).all():
            expires = aware(task.expires_at)
            if expires is not None and expires <= now:
                remove_result(task)
                task.status = TaskStatus.expired
                task.result_name = None
                add_log(task, "Result deleted (retention time over)")
                session.add(task)
                removed += 1
        for task in session.exec(select(ProcessingTask).where(
                ProcessingTask.status.in_([TaskStatus.expired, TaskStatus.failed]))).all():
            ended = aware(task.finished_at) or aware(task.created_at)
            if ended is not None and now - ended > FORGET_AFTER:
                remove_result(task)
                session.delete(task)
        for task in session.exec(select(ProcessingTask).where(
                ProcessingTask.kind.in_(NO_FILE_KINDS), ProcessingTask.status == TaskStatus.ready)).all():
            ended = aware(task.finished_at) or aware(task.created_at)
            if ended is not None and now - ended > FORGET_AFTER:   # (only the record: a new volume stays)
                session.delete(task)
        from . import filter_budget   # (the time limit of filtered copies made by readers; off unless VG_FILTER_TTL_DAYS is set)

        filter_budget.expire_copies(session, now)
        session.commit()
        owned = {(str(folder_of(t)), t.result_name) for t in session.exec(select(ProcessingTask)).all() if t.result_name}
    sweep_orphans(owned)
    return removed


def sweep_orphans(owned: Iterable[tuple]) -> None:
    """Deletes what is in the exports folder of a volume or project but belongs to no task. `owned` holds the
    (folder, file name) of every result a task has. Partial files of a running task are left alone (they are only
    this old when a crash left them: the folder is checked at start-up too)."""
    owned = set(owned)
    cutoff = time.time() - 3600
    for base in (settings.VOLUMES_DIR, settings.PROJECTS_DIR):
        if not base.is_dir():
            continue
        for item in base.iterdir():
            folder = item / EXPORTS_DIR
            if not folder.is_dir():
                continue
            for child in folder.iterdir():
                try:
                    if (str(folder), child.name) in owned or child.stat().st_mtime > cutoff:
                        continue
                    child.unlink()
                except OSError:
                    pass


def recover_interrupted(live_ids: Optional[set] = None) -> None:
    """At start-up: a task that is queued or running while nothing works on it (the server was restarted; with a
    queue: its job is gone) failed. `live_ids` are the tasks whose job is still queued or running."""
    live_ids = live_ids or set()
    with Session(engine) as session:
        for task in session.exec(select(ProcessingTask).where(ProcessingTask.status.in_(ACTIVE))).all():
            if task.id in live_ids:
                continue
            remove_result(task)
            discard_dataset(session, task, "processing was interrupted by a server restart")
            task.status = TaskStatus.failed
            task.finished_at = get_utc_now()
            add_log(task, "Failed: processing was interrupted by a server restart. Request it again.")
            session.add(task)
            print(f"[volume-gallery] Marked interrupted task {task.id} ({task.kind}, "
                  f"'{task.project_slug or task.volume_slug}') as failed.")
        session.commit()


_CLEANUP_EVERY = 600.0  # seconds


def start_cleanup_thread() -> threading.Thread:
    """A background thread of the web process that deletes expired results every few minutes."""
    def loop() -> None:
        while True:
            time.sleep(_CLEANUP_EVERY)
            try:
                cleanup_expired()
            except Exception as exc:  # noqa: BLE001 - housekeeping must never take the server down
                print(f"[volume-gallery] Cleaning up processing results failed: {exc!r}")

    thread = threading.Thread(target=loop, name="task-cleanup", daemon=True)
    thread.start()
    return thread
