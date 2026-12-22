"""Named regions of interest of a volume (the viewer's Tools > Regions): shapes with a name, colour, description and the
statistics of the voxels inside them (helpers/region_stats.py).

* Everybody who can see the volume sees its regions, share-link guests included (read only).
* Whoever has an account and can see the volume adds regions (at most VG_MAX_REGIONS_PER_VOLUME per volume).
* The person who made a region changes and deletes it; editors and administrators may change and delete every region.
* Statistics (POST .../stats) may be asked for by anybody with an account who sees the volume: they are what the data
  says, whoever asks. A region whose bounding box holds at most VG_REGION_SYNC_VOXELS voxels at the chosen level is
  computed during the request; a larger one becomes a "region_stats" task (the Queue page; the limits on readers'
  tasks apply). Changing the shape clears the statistics and stops a task that was computing them.

    GET    /api/volumes/{volume_id}/regions                 the regions of the volume
    POST   /api/volumes/{volume_id}/regions                 add one
    GET    /api/volumes/{volume_id}/regions/{id}            one (with the state of its statistics)
    PATCH  /api/volumes/{volume_id}/regions/{id}            change name, colour, description, visibility, shape
    DELETE /api/volumes/{volume_id}/regions/{id}
    POST   /api/volumes/{volume_id}/regions/{id}/stats      compute its statistics ({"level": 0})
    GET    /api/volumes/{volume_id}/regions/{id}/mask       a grown region's voxels on its slice (?level=0)
    GET    /api/volumes/{volume_id}/regions/files           where the 3D view reads the regions' label images (a token)
    POST   /api/volumes/{volume_id}/regions/{id}/export     a link to its mask as a file ({"format": "nrrd" | "tiff" | "object", "level"}; tiff: a
                                                         ZIP of one TIFF per slice)
    POST   /api/volumes/{volume_id}/regions/export          a link to every region as OME-Zarr labels in a ZIP ({"level"})
    POST   /api/volumes/{volume_id}/regions/import          a label file (TIFF, NRRD, NIfTI) becomes regions (a task)

Any region can be had as voxels (helpers/region_voxels.py): a shape (turned or not), a grown region, an imported mask. Its
label image (GET .../files/{token}/{id}/labels/{version}/...) is made on the fly from them, a 64^3 chunk at a time, at every
level of the volume; the 3D view (kiln) shows it tinted in the region's colour. The links carry a file token, as the
volume's bricks do, so share-link guests' viewers read them too; an export needs a link that allows downloads.

A grown region (one slice, from a clicked voxel and a range of values) is grown when it is saved: its bounding box goes
into its spec and its statistics at full resolution are stored at once. It cannot become a shape, nor a shape a grown one.
The pores of an analysis (kind "pores", routers/pores.py) are one region of this list, drawn and exported like the others and
not counted by the limit; only their name, colour, description and visibility change here.

A region grown through the volume (spec "mode": "3d") is grown by a "region_grow" task (the Queue page; the limits on
readers' tasks apply) at the level in its spec (at most VG_REGION_GROW_VOXELS voxels, when that is set); its mask is kept beside the volume's
files (helpers/region_grow.py) and GET .../mask?plane=xy&index=k gives its slices. A new range grows it again.
"""
import json
import os
import tempfile
import threading
import time
from collections import OrderedDict
from pathlib import Path

import numpy as np
from typing import List, Optional, Sequence, Tuple

from fastapi import APIRouter, BackgroundTasks, Depends, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, Response, StreamingResponse
from sqlmodel import Session, select
from starlette.background import BackgroundTask

from .. import access, audit, jobs, processing
from ..config import settings
from ..database import engine, get_session
from ..deps import get_current_user, require_roles
from ..helpers import pores, region_export, region_grow, region_object, region_stats, region_voxels
from ..helpers import stats as stats_helper
from ..helpers.slices import SliceError
from ..helpers.tiff_export import read_meta
from ..models import AssetStatus, ProcessingTask, Role, TaskStatus, User, Volume, VolumeRegion
from ..schemas import (TaskRead, RegionExportRequest, RegionExportUrl, RegionFiles, RegionMask, RegionPatch, RegionRead, RegionShape,
                       RegionStats, RegionStatsRequest, RegionWrite)
from ..security import create_file_token
from ..utils import get_utc_now
from .volumes import _can_see_volume, _check_file_token_cached, _require_download

router = APIRouter(prefix="/api/volumes/{volume_id}/regions", tags=["regions"])

MAX_NAME_LENGTH = 120

require_account = require_roles(Role.admin, Role.editor, Role.reader)   # not share-link guests


def _volume_for(session: Session, user: User, volume_id: int) -> Volume:
    volume = session.get(Volume, volume_id)
    if not volume or not _can_see_volume(user, volume, session):
        raise HTTPException(status_code=404, detail="Volume not found")
    return volume


def _ready_volume(session: Session, user: User, volume_id: int) -> Volume:
    volume = _volume_for(session, user, volume_id)
    if volume.status != AssetStatus.ready:
        raise HTTPException(status_code=409, detail="The volume is not ready yet")
    return volume


def _clean_name(name: str) -> str:
    cleaned = " ".join((name or "").split())
    if not cleaned:
        raise HTTPException(status_code=400, detail="A region needs a name")
    if len(cleaned) > MAX_NAME_LENGTH:
        raise HTTPException(status_code=400, detail=f"The name can have at most {MAX_NAME_LENGTH} characters")
    return cleaned


def _clean_shape(volume: Volume, kind: str, spec: RegionShape) -> Tuple[str, Optional[str]]:
    """The shape as stored (JSON text), checked against the volume's size (level 0), and for a grown region its statistics
    at full resolution (JSON text; it is grown here). 400 with the reason otherwise."""
    vol_dir = settings.VOLUMES_DIR / volume.slug
    try:
        meta = read_meta(vol_dir)
        dims = region_stats.level_dims(meta, 0)
        clean = region_stats.clean_spec(kind, spec.model_dump(exclude_none=True), dims)
        stats = None
        if region_stats.is_3d(kind, clean):
            w, h, d = region_stats.level_dims(meta, clean["level"])
            if settings.REGION_GROW_VOXELS and w * h * d > settings.REGION_GROW_VOXELS:
                raise ValueError(f"Level {clean['level']} has {w * h * d:,} voxels, more than the {settings.REGION_GROW_VOXELS:,} a region "
                                 "may be grown in: choose a coarser level")
        elif kind == region_stats.GROWN:
            started = time.monotonic()
            grown = region_stats.grow_plane(vol_dir, clean, 0)
            clean["bbox"] = grown["bbox"]
            acc = region_stats.Accumulator()
            acc.add(grown["values"])
            result = region_stats._result(meta, 0, acc, started)
            result["computed_at"] = get_utc_now().isoformat()
            stats = json.dumps(result)
        elif region_stats.is_slice(kind) and region_stats.voxels_in_box(meta, kind, clean, 0) <= settings.REGION_SYNC_VOXELS:
            # (a slice region is small: its statistics come with it, at full resolution, as a grown one's)
            result = region_voxels.stats_of(vol_dir, region_voxels.voxels_of(vol_dir, kind, clean, meta=meta), 0)
            result["computed_at"] = get_utc_now().isoformat()
            stats = json.dumps(result)
        return json.dumps(clean), stats
    except SliceError as exc:
        raise HTTPException(status_code=409, detail=f"The volume's files cannot be read: {exc}")
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


def _can_edit(user: User, row: VolumeRegion) -> bool:
    if user.role == Role.guest or settings.READ_ONLY:
        return False
    return access.is_staff(user) or (row.created_by is not None and row.created_by == user.id)


def _active_task(session: Session, row: VolumeRegion) -> Optional[ProcessingTask]:
    if not row.stats_task_id:
        return None
    task = session.get(ProcessingTask, row.stats_task_id)
    return task if task is not None and task.status in processing.ACTIVE else None


def _stop_task(session: Session, row: VolumeRegion) -> None:
    """Deletes the task computing the region's statistics, if one is waiting or running (a running one notices and stops)."""
    task = _active_task(session, row)
    if task is not None:
        session.delete(task)
    row.stats_task_id = None


def _failure(task: ProcessingTask) -> str:
    for line in reversed((task.status_log or "").splitlines()):
        if "Failed: " in line:
            return line.split("Failed: ", 1)[1]
    return "The statistics could not be computed"


def _read(session: Session, user: User, row: VolumeRegion) -> RegionRead:
    author = session.get(User, row.created_by) if row.created_by else None
    stats = None
    state, error, task_id, progress = "none", None, None, None
    if row.stats:
        try:
            stats = RegionStats(**stats_helper.normalize(json.loads(row.stats)))   # (rows from before the catalogue too)
            state = "ready"
        except (ValueError, TypeError):
            stats = None
    if row.kind == region_stats.PORES and json.loads(row.spec).get("pores") is not None:
        state = "ready"     # (an analysis that found no pore has no statistics)
    elif stats is None and row.stats_task_id:
        task = session.get(ProcessingTask, row.stats_task_id)
        if task is not None:
            task_id = task.id
            if task.status in processing.ACTIVE:
                state = task.status.value
                if task.status == TaskStatus.running and task.progress_total:
                    progress = min(1.0, task.progress_done / task.progress_total)
            elif task.status == TaskStatus.failed:
                state, error = "failed", _failure(task)
    return RegionRead(
        id=row.id, volume_id=row.volume_id, name=row.name, kind=row.kind, spec=RegionShape(**json.loads(row.spec)),
        color=row.color, description=row.description or "", visible=bool(row.visible),
        stats=stats, stats_state=state, stats_error=error, task_id=task_id, progress=progress,
        mine=user.role != Role.guest and row.created_by == user.id, can_edit=_can_edit(user, row),
        created_by_name=author.username if author else None,
        created_at=row.created_at.isoformat(), updated_at=row.updated_at.isoformat(),
    )


def _without_bbox(spec_json: str) -> dict:
    spec = json.loads(spec_json)
    spec.pop("bbox", None)
    return spec


def _forget_mask(volume: Volume, row: VolumeRegion) -> None:
    if row.kind == region_stats.PORES:
        pores.remove(settings.VOLUMES_DIR / volume.slug, row.id)
    region_grow.mask_path(settings.VOLUMES_DIR / volume.slug, row.id).unlink(missing_ok=True)


def _queue_grow(session: Session, request: Request, user: User, volume: Volume, row: VolumeRegion) -> ProcessingTask:
    """A task that grows the region through the volume (its spec as it is now). The caller commits and dispatches it."""
    from .processing import _check_active_limit   # (the same limits as the other tasks of readers)
    _check_active_limit(session, user)
    spec = json.loads(row.spec)
    task = ProcessingTask(
        kind=processing.KIND_REGION_GROW, volume_id=volume.id, volume_slug=volume.slug, volume_title=volume.title,
        created_by=user.id, progress_total=1,
        params=json.dumps({"region_id": row.id, "region_name": row.name, "spec": row.spec, "level": spec.get("level", 0)}),
    )
    processing.add_log(task, f"Queued: growing region “{row.name}” through the volume at level {spec.get('level', 0)}")
    session.add(task)
    session.flush()
    row.stats = ""
    row.stats_task_id = task.id
    session.add(row)
    audit.record(session, request, user, "task.create", "volume", volume.id, volume.slug, kind=task.kind, task_id=task.id, region_id=row.id)
    return task


def _region(session: Session, volume_id: int, region_id: int) -> VolumeRegion:
    row = session.get(VolumeRegion, region_id)
    if not row or row.volume_id != volume_id:
        raise HTTPException(status_code=404, detail="Region not found")
    return row


def _editable(session: Session, user: User, volume_id: int, region_id: int) -> VolumeRegion:
    row = _region(session, volume_id, region_id)
    if not _can_edit(user, row):
        raise HTTPException(status_code=403, detail="Only the person who made this region (or an editor) can change it")
    return row


@router.get("", response_model=List[RegionRead])
def list_regions(volume_id: int, session: Session = Depends(get_session), user: User = Depends(get_current_user)):
    _volume_for(session, user, volume_id)
    rows = session.exec(select(VolumeRegion).where(VolumeRegion.volume_id == volume_id).order_by(VolumeRegion.id)).all()
    return [_read(session, user, r) for r in rows]


@router.get("/files", response_model=RegionFiles)
def region_files(volume_id: int, request: Request, session: Session = Depends(get_session), user: User = Depends(get_current_user)):
    """The base of the regions' label images for the 3D view: `{labels}/{region id}/labels/{version}/` (any version: it is
    there to start a new cache when the region changes)."""
    _ready_volume(session, user, volume_id)
    token = create_file_token(subject=user.username, user=user, asset_id=volume_id, kind=LABELS_KIND)
    return RegionFiles(labels=f"{_base(request)}/api/volumes/{volume_id}/regions/files/{token}",
                       expires_in_minutes=settings.FILE_TOKEN_EXPIRE_MINUTES)


@router.get("/{region_id}", response_model=RegionRead)
def get_region(volume_id: int, region_id: int, session: Session = Depends(get_session), user: User = Depends(get_current_user)):
    _volume_for(session, user, volume_id)
    return _read(session, user, _region(session, volume_id, region_id))


@router.post("", response_model=RegionRead)
def create_region(
    volume_id: int, payload: RegionWrite, request: Request, background_tasks: BackgroundTasks,
    session: Session = Depends(get_session), user: User = Depends(require_account),
):
    volume = _ready_volume(session, user, volume_id)
    limit = settings.MAX_REGIONS_PER_VOLUME
    if limit:
        count = len(session.exec(select(VolumeRegion.id).where(VolumeRegion.volume_id == volume_id,
                                                               VolumeRegion.kind != region_stats.PORES)).all())
        if count >= limit:
            raise HTTPException(status_code=400, detail=f"A volume can have at most {limit} regions: delete one first")
    name = _clean_name(payload.name)
    if payload.kind == region_stats.MASK:
        raise HTTPException(status_code=400, detail="Regions of this kind come from a file: use Import")
    if payload.kind == region_stats.PORES:
        raise HTTPException(status_code=400, detail="Pores are found by a pore analysis: use Tools > Pores")
    spec, stats = _clean_shape(volume, payload.kind, payload.spec)
    row = VolumeRegion(
        volume_id=volume_id, name=name, kind=payload.kind, spec=spec, stats=stats or "",
        color=payload.color.lower(), description=payload.description.strip(), visible=payload.visible, created_by=user.id,
    )
    session.add(row)
    session.flush()
    audit.record(session, request, user, "region.create", "volume", volume.id, volume.slug, region_id=row.id, name=row.name, kind=row.kind)
    task = _queue_grow(session, request, user, volume, row) if region_stats.is_3d(row.kind, json.loads(row.spec)) else None
    session.commit()
    if task is not None:
        session.refresh(task)
        jobs.dispatch(background_tasks, session, "task", task, processing.run_task, task.id)
    session.refresh(row)
    return _read(session, user, row)


@router.patch("/{region_id}", response_model=RegionRead)
def patch_region(
    volume_id: int, region_id: int, payload: RegionPatch, request: Request, background_tasks: BackgroundTasks,
    session: Session = Depends(get_session), user: User = Depends(require_account),
):
    volume = _volume_for(session, user, volume_id)
    row = _editable(session, user, volume_id, region_id)
    changed = []
    task = None
    if payload.name is not None:
        row.name = _clean_name(payload.name)
        changed.append("name")
    if payload.color is not None:
        row.color = payload.color.lower()
        changed.append("color")
    if payload.description is not None:
        row.description = payload.description.strip()
        changed.append("description")
    if payload.visible is not None:
        row.visible = payload.visible
        changed.append("visible")
    if payload.kind is not None or payload.spec is not None:
        kind = payload.kind or row.kind
        if region_stats.PORES in (row.kind, kind):
            raise HTTPException(status_code=400, detail="The pores of an analysis cannot be changed: start a new one")
        if row.kind == region_stats.MASK or kind == region_stats.MASK:
            raise HTTPException(status_code=400, detail="An imported region's voxels come from its file; they cannot be changed")
        if (kind == region_stats.GROWN) != (row.kind == region_stats.GROWN):
            raise HTTPException(status_code=400, detail="A grown region cannot become a shape, nor a shape a grown region")
        if region_stats.is_slice(kind) != region_stats.is_slice(row.kind):
            raise HTTPException(status_code=400, detail="A slice region cannot become a 3D shape, nor a 3D shape a slice region")
        shape = payload.spec or RegionShape(**json.loads(row.spec))
        spec, stats = _clean_shape(volume, kind, shape)
        if kind != row.kind or _without_bbox(spec) != _without_bbox(row.spec):
            was_3d = region_stats.is_3d(row.kind, json.loads(row.spec))
            row.kind, row.spec = kind, spec
            row.stats = stats or ""       # (they were those of the old shape)
            _stop_task(session, row)
            if was_3d:
                _forget_mask(volume, row)
            if region_stats.is_3d(kind, json.loads(spec)):
                task = _queue_grow(session, request, user, volume, row)
            changed.append("shape")
    if not changed:
        return _read(session, user, row)
    row.updated_at = get_utc_now()
    session.add(row)
    if changed != ["visible"]:
        audit.record(session, request, user, "region.update", "volume", volume.id, volume.slug, region_id=row.id, name=row.name,
                     changed=",".join(changed))
    session.commit()
    if task is not None:
        session.refresh(task)
        jobs.dispatch(background_tasks, session, "task", task, processing.run_task, task.id)
    session.refresh(row)
    return _read(session, user, row)


@router.delete("/{region_id}")
def delete_region(
    volume_id: int, region_id: int, request: Request,
    session: Session = Depends(get_session), user: User = Depends(require_account),
):
    volume = _volume_for(session, user, volume_id)
    row = _editable(session, user, volume_id, region_id)
    _stop_task(session, row)
    _forget_mask(volume, row)
    audit.record(session, request, user, "region.delete", "volume", volume.id, volume.slug, region_id=row.id, name=row.name)
    session.delete(row)
    session.commit()
    return {"ok": True}


@router.post("/{region_id}/stats", response_model=RegionRead)
def compute_stats(
    volume_id: int, region_id: int, body: RegionStatsRequest, request: Request, background_tasks: BackgroundTasks,
    session: Session = Depends(get_session), user: User = Depends(require_account),
):
    """Computes the statistics now (a small region) or queues a task (a large one); the region comes back either way, its
    `stats_state` saying which. Asking again while a task is on its way returns the region as it is. (Also
    POST /api/volumes/{id}/stats with {"selection": {"region_id": ...}}: routers/stats.py.)"""
    volume = _ready_volume(session, user, volume_id)
    row = _region(session, volume_id, region_id)
    stats_for_row(session, request, background_tasks, user, volume, row, body.level, body.keys, body.groups, body.reference_id)
    session.refresh(row)
    return _read(session, user, row)


def reference_of(session: Session, volume: Volume, keys: Sequence[str], reference_id: Optional[int]) -> Optional[dict]:
    """The region that SNR and CNR compare with, as region_stats.compute takes it; None when they are not asked for."""
    if "reference" not in stats_helper.groups_of(keys):
        return None
    if reference_id is None:
        raise HTTPException(status_code=400, detail="Choose the region to compare with")
    row = _region(session, volume.id, reference_id)
    if row.kind == region_stats.PORES:
        raise HTTPException(status_code=400, detail="Pores cannot be the region to compare with")
    return {"id": row.id, "name": row.name, "kind": row.kind, "spec": json.loads(row.spec),
            "mask_path": region_grow.mask_path(settings.VOLUMES_DIR / volume.slug, row.id)}


def stats_for_row(session: Session, request: Request, background_tasks: BackgroundTasks, user: User, volume: Volume,
                  row: VolumeRegion, level: int, keys: Optional[List[str]], groups: Sequence[str] = (), reference_id: Optional[int] = None) -> None:
    """The statistics `keys` and those of `groups` of a saved region at `level`: into its row now (small), or by a region_stats task (large;
    row.stats_task_id). Nothing when a task is already on its way."""
    try:
        keys = stats_helper.keys_of(keys, groups=groups)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    reference = reference_of(session, volume, keys, reference_id)
    if settings.READ_ONLY:
        raise HTTPException(status_code=403, detail="This edition of the gallery is read-only")
    if row.kind == region_stats.PORES:
        raise HTTPException(status_code=400, detail="The statistics of pores come with their analysis")
    if _active_task(session, row) is not None:
        return
    vol_dir = settings.VOLUMES_DIR / volume.slug
    spec = json.loads(row.spec)
    mask = region_grow.mask_path(vol_dir, row.id)
    if region_stats.has_mask(row.kind, spec) and not mask.is_file():
        raise HTTPException(status_code=409, detail="The region has not been grown yet: change its range to grow it again"
                            if row.kind == region_stats.GROWN else "The region's mask is missing: import it again")
    try:
        meta = read_meta(vol_dir)
        voxels = region_stats.voxels_in_box(meta, row.kind, spec, level)
    except SliceError as exc:
        raise HTTPException(status_code=409, detail=f"The volume's files cannot be read: {exc}")
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    if voxels * stats_helper.cost(keys) <= settings.REGION_SYNC_VOXELS:
        try:
            result = region_stats.compute(vol_dir, row.kind, spec, level=level, mask_path=mask, keys=keys, reference=reference)
        except SliceError as exc:
            raise HTTPException(status_code=409, detail=f"The volume's files cannot be read: {exc}")
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc))
        result["computed_at"] = get_utc_now().isoformat()
        row.stats = json.dumps(result)
        row.stats_task_id = None
        session.add(row)
        session.commit()
        return

    from .processing import _check_active_limit   # (the same limits as the other tasks of readers)
    _check_active_limit(session, user)
    task = ProcessingTask(
        kind=processing.KIND_REGION_STATS, volume_id=volume.id, volume_slug=volume.slug, volume_title=volume.title,
        created_by=user.id, progress_total=1,
        params=json.dumps({"region_id": row.id, "region_name": row.name, "kind": row.kind, "spec": row.spec, "level": level, "keys": keys,
                           "reference": {**reference, "mask_path": str(reference["mask_path"])} if reference else None}),
    )
    processing.add_log(task, f"Queued: statistics of region “{row.name}” at level {level} ({voxels:,} voxels in its bounding box)")
    session.add(task)
    session.flush()
    row.stats = ""
    row.stats_task_id = task.id
    session.add(row)
    audit.record(session, request, user, "task.create", "volume", volume.id, volume.slug, kind=task.kind, level=level,
                 task_id=task.id, region_id=row.id)
    session.commit()
    session.refresh(task)
    jobs.dispatch(background_tasks, session, "task", task, processing.run_task, task.id)


def _slice_mask(m, plane: str, index: int, level: int, scale: List[float]) -> RegionMask:
    """The slice `index` (a voxel of level 0) of a mask or of pores (`m.plane`), cropped to its voxels."""
    k = int((index + 0.5) // scale[region_stats.PLANES[plane][2]])
    bits, u0, v0 = m.plane(plane, k)
    if bits.size and bits.any():
        rows, cols = np.nonzero(bits.any(axis=1))[0], np.nonzero(bits.any(axis=0))[0]
        bits = bits[rows[0]:rows[-1] + 1, cols[0]:cols[-1] + 1]
        u0, v0 = u0 + int(cols[0]), v0 + int(rows[0])
    else:
        bits = np.zeros((0, 0), dtype=bool)
    return RegionMask(plane=plane, index=k, level=level, scale=scale, u0=u0, v0=v0, width=int(bits.shape[1]),
                      height=int(bits.shape[0]), runs=region_stats.mask_runs(bits) if bits.size else [])


@router.get("/{region_id}/mask", response_model=RegionMask)
def region_mask(
    volume_id: int, region_id: int, level: int = 0, plane: Optional[str] = None, index: Optional[int] = None,
    session: Session = Depends(get_session), user: User = Depends(get_current_user),
):
    """The voxels of a grown region on its slice, for drawing it in the slice views. A region grown through the volume: its
    voxels on slice `index` (a voxel of level 0, along the normal of `plane`), at the level it was grown at."""
    volume = _ready_volume(session, user, volume_id)
    row = _region(session, volume_id, region_id)
    spec = json.loads(row.spec)
    # The panes ask for many slices at once (a region and plane each): the connection goes back to the pool before the
    # mask is read or the slice grown (the objects keep what was read)
    session.close()
    if row.kind not in (region_stats.GROWN, region_stats.MASK, region_stats.PORES):
        raise HTTPException(status_code=400, detail="Only a grown or imported region has a mask")
    if region_stats.has_mask(row.kind, spec) or row.kind == region_stats.PORES:
        if plane not in region_stats.PLANES or index is None:
            raise HTTPException(status_code=400, detail="Say which slice: plane (xy, xz or yz) and index")
    if row.kind == region_stats.PORES:
        try:
            rv = _voxels(volume.slug, row)
        except (SliceError, ValueError) as exc:
            raise HTTPException(status_code=404, detail=str(exc))
        return _slice_mask(rv, plane, index, rv.store.level, region_stats._scale(rv.meta, rv.store.level))
    if region_stats.has_mask(row.kind, spec):
        path = region_grow.mask_path(settings.VOLUMES_DIR / volume.slug, row.id)
        if not path.is_file():
            raise HTTPException(status_code=404, detail="The region has not been grown yet" if row.kind == region_stats.GROWN
                                else "The region's mask is missing")
        m = region_grow.open_mask(path)
        return _slice_mask(m, plane, index, m.level, m.scale)
    try:
        grown = region_stats.grow_plane(settings.VOLUMES_DIR / volume.slug, spec, level)
    except SliceError as exc:
        raise HTTPException(status_code=409, detail=f"The volume's files cannot be read: {exc}")
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    mask = grown["mask"]
    return RegionMask(plane=spec["plane"], index=grown["index"], level=level, scale=grown["scale"], u0=grown["u0"], v0=grown["v0"],
                      width=int(mask.shape[1]), height=int(mask.shape[0]), runs=region_stats.mask_runs(mask))


# ------------------------------------------------------------------------------------------------ files: labels, export

LABELS_KIND, EXPORT_KIND = "region-labels", "region-export"
_rv_cache: "OrderedDict[Tuple[int, str], region_voxels.RegionVoxels]" = OrderedDict()
_rv_lock = threading.Lock()


def _voxels(volume_slug: str, row: VolumeRegion) -> region_voxels.RegionVoxels:
    """The region as voxels, kept for the next chunks asked for (a region grown on a slice is grown again otherwise)."""
    key = (row.id, f"{row.updated_at.isoformat()}|{row.spec}")
    with _rv_lock:
        rv = _rv_cache.get(key)
        if rv is not None:
            _rv_cache.move_to_end(key)
            return rv
    rv = region_voxels.voxels_of_row(settings.VOLUMES_DIR / volume_slug, row)
    with _rv_lock:
        _rv_cache[key] = rv
        while len(_rv_cache) > 32:
            _rv_cache.popitem(last=False)
    return rv


def _file_target(token: str, volume_id: int, kind: str, region_id: Optional[int] = None):
    """For the routes a file token opens (label images, exports): the token checked first, then the volume and the region
    (or every region of the volume) read in a short session of their own, detached. The slow part that follows (reading
    bricks, making chunks or files) holds no database connection: the label chunks come many at a time (kiln's label
    workers), and a connection held for each of them, beside the one the token check opens, emptied the pool."""
    _check_file_token_cached(token, volume_id, kind)
    with Session(engine) as session:
        volume = session.get(Volume, volume_id)
        if volume is None or volume.status != AssetStatus.ready:
            raise HTTPException(status_code=404, detail="Not found")
        if region_id is None:
            rows = list(session.exec(select(VolumeRegion).where(VolumeRegion.volume_id == volume_id).order_by(VolumeRegion.id)).all())
        else:
            rows = [_region(session, volume_id, region_id)]
        for obj in (volume, *rows):
            session.expunge(obj)
    return volume, rows


def _base(request: Request) -> str:
    return str(request.base_url).rstrip("/")


@router.get("/files/{token}/{region_id}/labels/{version}/{path:path}")
def region_label_file(volume_id: int, token: str, region_id: int, version: str, path: str):
    """A file of the region's OME-Zarr label image (Zarr v2): .zgroup, .zattrs, <level>/.zarray, <level>/<z>/<y>/<x>."""
    volume, (row,) = _file_target(token, volume_id, LABELS_KIND, region_id)
    headers = {"Cache-Control": "private, max-age=3600"}
    try:
        meta = read_meta(settings.VOLUMES_DIR / volume.slug)
        levels = region_export.zarr_levels(meta)
        if path == ".zgroup":
            return Response(json.dumps({"zarr_format": 2}), media_type="application/json", headers=headers)
        if path == ".zattrs":
            return Response(json.dumps(region_export.label_attrs(meta, row.name, row.color, levels), ensure_ascii=False),
                            media_type="application/json", headers=headers)
        parts = path.split("/")
        if not parts[0].isdigit() or int(parts[0]) not in levels:
            raise HTTPException(status_code=404, detail="Not found")
        level = int(parts[0])
        if parts[1:] == [".zarray"]:
            return Response(json.dumps(region_export.label_array(meta, level)), media_type="application/json", headers=headers)
        if len(parts) != 4 or not all(x.isdigit() for x in parts[1:]):
            raise HTTPException(status_code=404, detail="Not found")
        cz, cy, cx = (int(x) for x in parts[1:])
        if not all(0 <= c < -(-n // region_export.CHUNK) for c, n in zip((cz, cy, cx), region_export.label_array(meta, level)["shape"])):
            raise HTTPException(status_code=404, detail="Not found")   # (past the array's edge: really no such chunk)
        try:
            data = region_export.label_chunk(_voxels(volume.slug, row), level, cz, cy, cx)
        except ValueError:   # (not grown yet: nothing to show)
            data = None
    except SliceError:
        raise HTTPException(status_code=404, detail="Not found")
    # A chunk without a voxel of the region: zeros (sent, not a 404: the 3D view asks for every chunk it covers)
    body = region_export.empty_chunk_gz() if data is None else region_export.gzip_bytes(data)
    return Response(body, media_type="application/octet-stream", headers={**headers, "Content-Encoding": "gzip"})


def _export_limit(voxels: int) -> None:
    if settings.REGION_GROW_VOXELS and voxels > settings.REGION_GROW_VOXELS:
        raise HTTPException(status_code=413, detail=f"The file would hold {voxels:,} voxels, more than the "
                            f"{settings.REGION_GROW_VOXELS:,} of one export: choose a coarser level")


@router.post("/{region_id}/export", response_model=RegionExportUrl)
def export_region(
    volume_id: int, region_id: int, body: RegionExportRequest, request: Request,
    session: Session = Depends(get_session), user: User = Depends(get_current_user),
):
    """A link to the region's mask as a file at a level: NRRD (its bounding box, placed in space) or TIFF (the whole
    extent of the level). The link is good for a few minutes; a share link must allow downloads."""
    volume = _ready_volume(session, user, volume_id)
    _require_download(user)
    if body.format not in ("nrrd", "tiff", "object"):
        raise HTTPException(status_code=400, detail="A region is exported as NRRD, TIFF or a VG object; every region at once as Zarr")
    row = _region(session, volume_id, region_id)
    if body.format == "object":
        if not region_object.has_shape(row.kind):
            raise HTTPException(status_code=400, detail="A grown or imported region is a set of voxels, not a shape: export it as NRRD or TIFF")
        token = create_file_token(subject=user.username, user=user, asset_id=volume_id, kind=EXPORT_KIND)
        return RegionExportUrl(url=f"{_base(request)}/api/volumes/{volume_id}/regions/files/{token}/{row.id}/region.vgobj", voxels=0)
    try:
        rv = _voxels(volume.slug, row)
        region_stats.level_dims(rv.meta, body.level)
        voxels = region_export.export_voxels(rv, body.level, whole=body.format == "tiff")
    except SliceError as exc:
        raise HTTPException(status_code=409, detail=f"The volume's files cannot be read: {exc}")
    except ValueError as exc:
        raise HTTPException(status_code=409 if "grown" in str(exc) or "mask" in str(exc) else 400, detail=str(exc))
    if body.format == "nrrd" and not voxels:
        raise HTTPException(status_code=422, detail="The region covers no voxel at this level")
    _export_limit(voxels)
    token = create_file_token(subject=user.username, user=user, asset_id=volume_id, kind=EXPORT_KIND)
    return RegionExportUrl(url=f"{_base(request)}/api/volumes/{volume_id}/regions/files/{token}/{row.id}/region.{body.format}"
                               f"?level={body.level}", voxels=voxels)


@router.post("/export", response_model=RegionExportUrl)
def export_regions(
    volume_id: int, body: RegionExportRequest, request: Request,
    session: Session = Depends(get_session), user: User = Depends(get_current_user),
):
    """A link to every region of the volume as an OME-Zarr label collection (one label image per region, so overlaps
    stay) at a level, in a ZIP; or ("object") to every shape in one VG object file."""
    volume = _ready_volume(session, user, volume_id)
    _require_download(user)
    rows = session.exec(select(VolumeRegion).where(VolumeRegion.volume_id == volume_id, VolumeRegion.kind != region_stats.PORES)
                        .order_by(VolumeRegion.id)).all()   # (pores are exported on their own)
    if not rows:
        raise HTTPException(status_code=404, detail="This volume has no regions")
    if body.format == "object":
        shapes = sum(region_object.has_shape(r.kind) for r in rows)
        if not shapes:
            raise HTTPException(status_code=400, detail="No region here is a shape: grown and imported regions are sets of voxels, "
                                                        "export them as voxels")
        token = create_file_token(subject=user.username, user=user, asset_id=volume_id, kind=EXPORT_KIND)
        return RegionExportUrl(url=f"{_base(request)}/api/volumes/{volume_id}/regions/files/{token}/all.vgobj", voxels=0,
                               left_out=len(rows) - shapes)
    total = 0
    try:
        for row in rows:
            try:
                total += region_export.export_voxels(_voxels(volume.slug, row), body.level, whole=False)
            except ValueError:
                continue   # (not grown yet: left out)
    except SliceError as exc:
        raise HTTPException(status_code=409, detail=f"The volume's files cannot be read: {exc}")
    _export_limit(total)
    token = create_file_token(subject=user.username, user=user, asset_id=volume_id, kind=EXPORT_KIND)
    return RegionExportUrl(url=f"{_base(request)}/api/volumes/{volume_id}/regions/files/{token}/all.zip?level={body.level}",
                           voxels=total)


def _download_name(text: str, ext: str) -> str:
    from urllib.parse import quote
    safe = "".join(c if (c.isascii() and c.isalnum()) or c in "-_." else "_" for c in text).strip("._") or "region"   # (headers are latin-1)
    return f"attachment; filename=\"{safe}.{ext}\"; filename*=UTF-8''{quote(text)}.{ext}"


def _scratch_file(suffix: str) -> Path:
    folder = settings.PROCESSING_DIR / ".tmp"
    folder.mkdir(parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(suffix=suffix, dir=folder)
    os.close(fd)
    return Path(name)


def _object_file(volume: Volume, rows: List[VolumeRegion], name: str) -> Response:
    try:
        meta = read_meta(settings.VOLUMES_DIR / volume.slug)
        data = region_object.to_file(meta, [region_object.to_object(meta, r.kind, json.loads(r.spec), r.name, r.color, r.description or "")
                                            for r in rows])
    except (SliceError, ValueError) as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    return Response(data, media_type="application/octet-stream", headers={"Content-Disposition": _download_name(name, "vgobj")})


@router.get("/files/{token}/all.vgobj")
def regions_object_file(volume_id: int, token: str):
    volume, rows = _file_target(token, volume_id, EXPORT_KIND)
    return _object_file(volume, [r for r in rows if region_object.has_shape(r.kind)], f"{volume.title} regions")


@router.get("/files/{token}/{region_id}/region.{fmt}")
def region_export_file(volume_id: int, token: str, region_id: int, fmt: str, level: int = 0):
    if fmt not in ("nrrd", "tiff", "vgobj"):
        raise HTTPException(status_code=404, detail="Not found")
    volume, (row,) = _file_target(token, volume_id, EXPORT_KIND, region_id)
    if fmt == "vgobj":
        return _object_file(volume, [row], row.name)
    try:
        rv = _voxels(volume.slug, row)
        region_stats.level_dims(rv.meta, level)
        _export_limit(region_export.export_voxels(rv, level, whole=fmt == "tiff"))
    except (SliceError, ValueError) as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    name = f"{volume.title} - {row.name} (level {level})"
    if fmt == "nrrd":
        return StreamingResponse(region_export.nrrd_stream(rv, level, row.name, row.color), media_type="application/octet-stream",
                                 headers={"Content-Disposition": _download_name(name, "nrrd")})
    out = _scratch_file(".zip")
    try:
        region_export.write_tiff_zip(rv, level, out, region_export.safe_name(f"{volume.title}_{row.name}_lod{level}", set()), volume.title, row.name, row.color)
    except Exception:
        out.unlink(missing_ok=True)
        raise
    return FileResponse(out, media_type="application/zip", headers={"Content-Disposition": _download_name(f"{name} TIFF slices", "zip")},
                        background=BackgroundTask(out.unlink, missing_ok=True))


@router.get("/files/{token}/all.zip")
def regions_export_file(volume_id: int, token: str, level: int = 0):
    volume, rows = _file_target(token, volume_id, EXPORT_KIND)
    regions = []
    try:
        for row in rows:
            if row.kind == region_stats.PORES:
                continue
            try:
                rv = _voxels(volume.slug, row)
            except ValueError:
                continue
            region_stats.level_dims(rv.meta, level)
            regions.append((row.name, row.color, rv))
        _export_limit(sum(region_export.export_voxels(rv, level, whole=False) for _n, _c, rv in regions))
    except (SliceError, ValueError) as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    out = _scratch_file(".zip")
    try:
        region_export.write_labels_zip(regions, level, out, volume.title)
    except Exception:
        out.unlink(missing_ok=True)
        raise
    return FileResponse(out, media_type="application/zip",
                        headers={"Content-Disposition": _download_name(f"{volume.title} regions (level {level})", "zip")},
                        background=BackgroundTask(out.unlink, missing_ok=True))


# ------------------------------------------------------------------------------------------------------------ import

IMPORT_CHUNK = 4 * 1024 * 1024


def import_max_bytes() -> int:
    """The largest label file taken: the voxels one import may have, at 4 bytes each, and its header."""
    return settings.REGION_IMPORT_VOXELS * 4 + 64 * 1024 * 1024


@router.post("/import", response_model=TaskRead)
async def import_regions(
    volume_id: int, request: Request, background_tasks: BackgroundTasks, file: UploadFile = File(...),
    session: Session = Depends(get_session), user: User = Depends(require_account),
):
    """A label file (TIFF, NRRD / .seg.nrrd, NIfTI) of the size of the volume or of one of its levels, or a file the exports
    here made (one region, or the ZIP of every region), or a VG object (.vgobj: shapes, for any volume): a "region_import"
    task (the Queue page) makes a region of each of its values."""
    from ..helpers import region_import
    from .processing import _check_active_limit
    volume = _ready_volume(session, user, volume_id)
    if settings.READ_ONLY:
        raise HTTPException(status_code=403, detail="This edition of the gallery is read-only")
    filename = Path(file.filename or "labels").name
    try:
        kind = region_import.kind_of(filename)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    _check_active_limit(session, user)
    folder = settings.PROCESSING_DIR / ".uploads"
    folder.mkdir(parents=True, exist_ok=True)
    ext = ".nii.gz" if filename.lower().endswith(".nii.gz") else Path(filename).suffix.lower()
    fd, name = tempfile.mkstemp(prefix="region-import-", suffix=ext, dir=folder)
    target = Path(name)
    size, limit = 0, import_max_bytes()
    try:
        with os.fdopen(fd, "wb") as out:
            while True:
                chunk = await file.read(IMPORT_CHUNK)
                if not chunk:
                    break
                size += len(chunk)
                if size > limit:
                    raise HTTPException(status_code=413, detail=f"The file is larger than the {limit // 1024 ** 2:,} MB a label file may be")
                out.write(chunk)
    except BaseException:
        target.unlink(missing_ok=True)
        raise
    if not size:
        target.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail="The file is empty")
    task = ProcessingTask(
        kind=processing.KIND_REGION_IMPORT, volume_id=volume.id, volume_slug=volume.slug, volume_title=volume.title,
        created_by=user.id, progress_total=1,
        params=json.dumps({"path": str(target), "filename": filename, "format": kind, "bytes": size}),
    )
    processing.add_log(task, f"Queued: regions from “{filename}” ({size / 1024 ** 2:.1f} MB)")
    session.add(task)
    session.flush()
    audit.record(session, request, user, "task.create", "volume", volume.id, volume.slug, kind=task.kind, task_id=task.id,
                 filename=filename)
    session.commit()
    session.refresh(task)
    jobs.dispatch(background_tasks, session, "task", task, processing.run_task, task.id)
    from .processing import _names, _read as _read_task
    return _read_task(task, user, _names(session, [task]))
