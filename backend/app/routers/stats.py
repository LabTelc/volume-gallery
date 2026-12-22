"""Statistics of voxels, for every kind of region (helpers/stats.py holds the catalogue and the accumulator).

    GET  /api/stats/catalogue           the statistics there are: key, label, title, kind (how a value is shown), group, scope
                                        (all, or slice: worked out from a slice region's shape), default
    POST /api/volumes/{id}/stats        {selection, level, keys, groups, reference_id}: the statistics of a saved region ({"region_id"}: stored in
                                        it, as POST .../regions/{id}/stats; a large one by a task) or of a shape given here
                                        ({"kind": "box" | "ellipsoid" | "cylinder", "spec": {...}}: computed in the request,
                                        stored nowhere; larger than VG_REGION_SYNC_VOXELS: 413, save it as a region)

Accounts only (as the regions' statistics), not share-link guests. A shape given here is read only: allowed in the
read-only edition too.
"""
import json
import time

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request
from sqlmodel import Session

from ..config import settings
from ..database import get_session
from ..helpers import region_stats, stats as stats_helper
from ..helpers.slices import SliceError
from ..helpers.tiff_export import read_meta
from ..models import User
from ..schemas import RegionStats, StatsCatalogue, StatsRequest, StatsResponse
from ..utils import get_utc_now
from .regions import _read, _ready_volume, _region, reference_of, require_account, stats_for_row

router = APIRouter(tags=["stats"])


@router.get("/api/stats/catalogue", response_model=StatsCatalogue)
def stats_catalogue():
    return StatsCatalogue(stats=stats_helper.catalogue())


@router.post("/api/volumes/{volume_id}/stats", response_model=StatsResponse)
def volume_stats(
    volume_id: int, body: StatsRequest, request: Request, background_tasks: BackgroundTasks,
    session: Session = Depends(get_session), user: User = Depends(require_account),
):
    volume = _ready_volume(session, user, volume_id)
    sel = body.selection
    if sel.region_id is not None:
        row = _region(session, volume_id, sel.region_id)
        stats_for_row(session, request, background_tasks, user, volume, row, body.level, body.keys, body.groups, body.reference_id)
        session.refresh(row)
        read = _read(session, user, row)
        if read.stats_state == "failed":
            raise HTTPException(status_code=422, detail=read.stats_error or "The statistics could not be computed")
        state = "ready" if read.stats_state == "ready" else read.stats_state
        return StatsResponse(state=state, stats=read.stats if state == "ready" else None, task_id=read.task_id, region_id=row.id)

    if sel.kind is None or sel.spec is None:
        raise HTTPException(status_code=400, detail="Give a saved region (region_id) or a shape (kind and spec)")
    try:
        keys = stats_helper.keys_of(body.keys, groups=body.groups)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    reference = reference_of(session, volume, keys, body.reference_id)
    vol_dir = settings.VOLUMES_DIR / volume.slug
    try:
        meta = read_meta(vol_dir)
        spec = region_stats.clean_spec(sel.kind, sel.spec.model_dump(exclude_none=True), region_stats.level_dims(meta, 0))
        voxels = region_stats.voxels_in_box(meta, sel.kind, spec, body.level)
        most = settings.REGION_SYNC_VOXELS // stats_helper.cost(keys)
        if voxels > most:
            raise HTTPException(status_code=413, detail=f"The shape's box has {voxels:,} voxels at level {body.level}, more than "
                                f"{most:,} computed at once: save it as a region (its statistics are then "
                                "computed by a task) or choose a coarser level")
        started = time.monotonic()
        result = region_stats.compute(vol_dir, sel.kind, spec, level=body.level, keys=keys, reference=reference)
    except SliceError as exc:
        raise HTTPException(status_code=409, detail=f"The volume's files cannot be read: {exc}")
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    result["computed_at"] = get_utc_now().isoformat()
    result["seconds"] = round(time.monotonic() - started, 3)
    return StatsResponse(state="ready", stats=RegionStats(**result))
