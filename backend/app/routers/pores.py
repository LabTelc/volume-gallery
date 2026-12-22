"""Pore analyses of a volume (the viewer's Tools > Pores; helpers/pores.py).

An analysis is a region of kind "pores" (routers/regions.py lists, draws, renames, exports and deletes it like the others): one
region, however many pores it has, that the limit of regions per volume (VG_MAX_REGIONS_PER_VOLUME) does not count. Whoever has
an account and can see the volume starts one; the limits on readers' tasks apply. It is always a task (the Queue page).

    POST /api/volumes/{volume_id}/pores                     start one (PoresWrite); the region comes back, queued
    GET  /api/volumes/{volume_id}/pores/{id}                what was found: summary, sizes, porosity along Z
    GET  /api/volumes/{volume_id}/pores/{id}/rows           the pores, a page at a time (?sort=voxels&descending=true)
    POST /api/volumes/{volume_id}/pores/{id}/csv            a link to all of them as a CSV file (good for a few minutes)
"""
import json

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Request
from fastapi.responses import StreamingResponse
from sqlmodel import Session

from .. import audit, jobs, processing
from ..config import settings
from ..database import get_session
from ..deps import get_current_user
from ..helpers import pores, region_stats, region_voxels
from ..helpers.slices import SliceError
from ..helpers.tiff_export import read_meta
from ..models import ProcessingTask, User, VolumeRegion
from ..schemas import PoreRow, PoreRows, PoresRead, PoresWrite, RegionExportUrl, RegionRead
from ..security import create_file_token
from .regions import (EXPORT_KIND, _base, _clean_name, _download_name, _file_target, _read, _ready_volume, _region, require_account)
from .volumes import _require_download

router = APIRouter(prefix="/api/volumes/{volume_id}/pores", tags=["pores"])


def _store(slug: str, row: VolumeRegion) -> pores.PoreStore:
    if row.kind != region_stats.PORES:
        raise HTTPException(status_code=404, detail="Pore analysis not found")
    try:
        return pores.PoreStore(pores.pores_dir(settings.VOLUMES_DIR / slug, row.id))
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc))


@router.post("", response_model=RegionRead)
def start_analysis(
    volume_id: int, body: PoresWrite, request: Request, background_tasks: BackgroundTasks,
    session: Session = Depends(get_session), user: User = Depends(require_account),
):
    from .processing import _check_active_limit   # (the same limits as the other tasks of readers)
    volume = _ready_volume(session, user, volume_id)
    if settings.READ_ONLY:
        raise HTTPException(status_code=403, detail="This edition of the gallery is read-only")
    name = _clean_name(body.name)
    vol_dir = settings.VOLUMES_DIR / volume.slug
    within = None
    try:
        spec = pores.clean_spec(body.model_dump(), read_meta(vol_dir))
        if body.region_id is not None:
            within = _region(session, volume_id, body.region_id)
            if within.kind == region_stats.PORES:
                raise HTTPException(status_code=400, detail="Pores cannot be looked for inside other pores: choose another region")
            region_voxels.voxels_of_row(vol_dir, within)   # (it has its voxels: a region grown in 3D may still be growing)
            spec.update(region_id=within.id, region_name=within.name)
    except SliceError as exc:
        raise HTTPException(status_code=409, detail=f"The volume's files cannot be read: {exc}")
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    _check_active_limit(session, user)
    row = VolumeRegion(volume_id=volume_id, name=name, kind=region_stats.PORES, spec=json.dumps(spec), color=body.color.lower(),
                       description=body.description.strip(), visible=True, created_by=user.id)
    session.add(row)
    session.flush()
    task = ProcessingTask(
        kind=processing.KIND_PORES, volume_id=volume.id, volume_slug=volume.slug, volume_title=volume.title,
        created_by=user.id, progress_total=1,
        params=json.dumps({"region_id": row.id, "region_name": row.name, "level": spec["level"],
                           "within_kind": within.kind if within else None, "within_spec": within.spec if within else None}),
    )
    processing.add_log(task, f"Queued: pores “{row.name}” at level {spec['level']}")
    session.add(task)
    session.flush()
    row.stats_task_id = task.id
    session.add(row)
    audit.record(session, request, user, "region.create", "volume", volume.id, volume.slug, region_id=row.id, name=row.name, kind=row.kind)
    audit.record(session, request, user, "task.create", "volume", volume.id, volume.slug, kind=task.kind, task_id=task.id, region_id=row.id)
    session.commit()
    session.refresh(task)
    jobs.dispatch(background_tasks, session, "task", task, processing.run_task, task.id)
    session.refresh(row)
    return _read(session, user, row)


@router.get("/{region_id}", response_model=PoresRead)
def get_analysis(volume_id: int, region_id: int, session: Session = Depends(get_session), user: User = Depends(get_current_user)):
    volume = _ready_volume(session, user, volume_id)
    info = _store(volume.slug, _region(session, volume_id, region_id)).info
    return PoresRead(region_id=region_id, summary=info["summary"], histogram=info["histogram"], profile=info["profile"])


@router.get("/{region_id}/rows", response_model=PoreRows)
def get_rows(
    volume_id: int, region_id: int, sort: str = "id", descending: bool = False, offset: int = Query(default=0, ge=0),
    limit: int = Query(default=50, ge=1, le=1000), session: Session = Depends(get_session), user: User = Depends(get_current_user),
):
    volume = _ready_volume(session, user, volume_id)
    store = _store(volume.slug, _region(session, volume_id, region_id))
    table = store.table()
    try:
        ids, rows = pores.rows(table, sort=sort, descending=descending, offset=offset, limit=limit)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    x, y, z = store.info["summary"]["voxel_size"]
    d = pores.diameters(rows["voxels"], x * y * z)
    return PoreRows(total=len(table), offset=offset, rows=[
        PoreRow(id=int(i), voxels=int(r["voxels"]), volume=float(r["voxels"]) * x * y * z, diameter=float(dd),
                center=[float(r["x"]), float(r["y"]), float(r["z"])], mean=float(r["mean"]),
                axes=[float(r["a"]), float(r["b"]), float(r["c"])], edge=bool(r["edge"]))
        for i, r, dd in zip(ids, rows, d)])


@router.post("/{region_id}/csv", response_model=RegionExportUrl)
def csv_link(volume_id: int, region_id: int, request: Request, session: Session = Depends(get_session), user: User = Depends(get_current_user)):
    volume = _ready_volume(session, user, volume_id)
    _require_download(user)
    store = _store(volume.slug, _region(session, volume_id, region_id))
    token = create_file_token(subject=user.username, user=user, asset_id=volume_id, kind=EXPORT_KIND)
    return RegionExportUrl(url=f"{_base(request)}/api/volumes/{volume_id}/pores/files/{token}/{region_id}/pores.csv",
                           voxels=store.info["summary"]["pore_voxels"])


@router.get("/files/{token}/{region_id}/pores.csv")
def csv_file(volume_id: int, token: str, region_id: int):
    volume, (row,) = _file_target(token, volume_id, EXPORT_KIND, region_id)
    store = _store(volume.slug, row)
    return StreamingResponse(pores.csv_lines(store), media_type="text/csv; charset=utf-8",
                             headers={"Content-Disposition": _download_name(f"{volume.title} - {row.name}", "csv")})
