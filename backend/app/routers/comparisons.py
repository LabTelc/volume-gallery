"""Dual dataset comparison: two volumes of one project, aligned by the person ("Align datasets") and shown side by side.

/api/comparisons                 GET: the comparisons the signed-in person can see (?project_id=, ?volume_id= narrow it)
                                 POST: make one (editors): {volume_a_id, volume_b_id, title?}
/api/comparisons/{id}            GET: one; PATCH: rename, save the alignment, mark it aligned (editors); DELETE (editors)
/api/comparisons/{id}/register   POST (editors): refine the alignment on the server, as a processing task (registration.py)
/api/comparisons/{id}/registrations   GET: its registration tasks, newest first (the compare view offers the latest result)

Who may do what: a comparison is visible to whoever can see BOTH of its volumes (their own grants, their project's, or a
share link of the project); only editors and administrators make, align and delete them. The alignment is computed in
the browser and applied live; the server checks it and works out the landmark residuals (see comparisons.py). Deleting
a volume deletes the comparisons it is part of.
"""
import json
from typing import Dict, List, Optional

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Request
from sqlmodel import Session, select

from .. import access, audit, comparisons, jobs, processing
from ..config import settings
from ..database import get_session
from ..deps import get_current_user, require_roles
from ..models import AssetStatus, Comparison, ProcessingTask, Role, TaskStatus, User, Volume
from ..schemas import (
    ComparisonCreate, ComparisonRead, ComparisonTransform, ComparisonUpdate, ComparisonVolume, RegistrationRequest, TaskRead,
)
from ..utils import get_utc_now
from .volumes import _volume_dir

router = APIRouter(prefix="/api/comparisons", tags=["comparisons"])

_EDITORS = (Role.admin, Role.editor)
require_editor = require_roles(*_EDITORS)


def _extent(volume: Volume) -> Optional[List[float]]:
    return comparisons.physical_extent(_volume_dir(volume.slug))


def _vol(volume: Volume) -> ComparisonVolume:
    return ComparisonVolume(id=volume.id, slug=volume.slug, title=volume.title, status=volume.status, extent_um=_extent(volume))


def _names(session: Session, rows: List[Comparison]) -> Dict[int, str]:
    ids = {i for c in rows for i in (c.created_by, c.updated_by) if i}
    if not ids:
        return {}
    return {u.id: u.username for u in session.exec(select(User).where(User.id.in_(ids))).all()}


def _read(session: Session, user: User, c: Comparison, a: Volume, b: Volume, names: Dict[int, str]) -> ComparisonRead:
    transform = comparisons.parse(c.transform)
    res, rms = comparisons.residuals(transform) if transform else ([], None)
    staff = access.is_staff(user)
    project_title = access.project_titles(user, session, [c.project_id]).get(c.project_id) if c.project_id else None
    return ComparisonRead(
        id=c.id, title=c.title or f"{a.title} ↔ {b.title}",
        project_id=c.project_id if project_title is not None else None, project_title=project_title,
        volume_a=_vol(a), volume_b=_vol(b), status=c.status if c.status in comparisons.STATUSES else "draft",
        transform=ComparisonTransform(**transform) if transform else None,
        scale=comparisons.scale_of(transform["matrix"]) if transform else None,
        residuals=res, rms=rms, can_edit=staff and not settings.READ_ONLY,
        created_by_name=names.get(c.created_by) if staff else None,
        updated_by_name=names.get(c.updated_by) if staff else None,
        created_at=c.created_at, updated_at=c.updated_at,
    )


def _pair(session: Session, user: User, c: Comparison):
    """Both volumes, when `user` may see both; else None."""
    a, b = session.get(Volume, c.volume_a_id), session.get(Volume, c.volume_b_id)
    if a is None or b is None:
        return None
    if not (access.can_see_dataset(user, "volume", a, session) and access.can_see_dataset(user, "volume", b, session)):
        return None
    return a, b


def _get(session: Session, user: User, comparison_id: int):
    c = session.get(Comparison, comparison_id)
    pair = _pair(session, user, c) if c is not None else None
    if pair is None:
        raise HTTPException(status_code=404, detail="Comparison not found")
    return c, pair[0], pair[1]


@router.get("", response_model=List[ComparisonRead])
def list_comparisons(
    project_id: Optional[int] = Query(None), volume_id: Optional[int] = Query(None),
    session: Session = Depends(get_session), user: User = Depends(get_current_user),
):
    stmt = select(Comparison).order_by(Comparison.id.desc())
    if project_id is not None:
        stmt = stmt.where(Comparison.project_id == project_id)
    if volume_id is not None:
        stmt = stmt.where((Comparison.volume_a_id == volume_id) | (Comparison.volume_b_id == volume_id))
    rows = session.exec(stmt).all()
    names = _names(session, rows)
    out = []
    for c in rows:
        pair = _pair(session, user, c)
        if pair is not None:
            out.append(_read(session, user, c, pair[0], pair[1], names))
    return out


@router.post("", response_model=ComparisonRead)
def create_comparison(
    body: ComparisonCreate, request: Request, session: Session = Depends(get_session), editor: User = Depends(require_editor),
):
    """Pairs two ready volumes of the same project. Asked again for the same pair (A, B), the existing comparison is
    returned instead of making another."""
    if body.volume_a_id == body.volume_b_id:
        raise HTTPException(status_code=400, detail="Choose two different volumes")
    a, b = session.get(Volume, body.volume_a_id), session.get(Volume, body.volume_b_id)
    if a is None or b is None:
        raise HTTPException(status_code=404, detail="Volume not found")
    if a.project_id is None or a.project_id != b.project_id:
        raise HTTPException(status_code=400, detail="Both volumes must belong to the same project")
    if a.status != AssetStatus.ready or b.status != AssetStatus.ready:
        raise HTTPException(status_code=409, detail="Both volumes must be ready")
    existing = session.exec(select(Comparison).where(
        Comparison.volume_a_id == a.id, Comparison.volume_b_id == b.id)).first()
    if existing is not None:
        return _read(session, editor, existing, a, b, _names(session, [existing]))
    c = Comparison(project_id=a.project_id, volume_a_id=a.id, volume_b_id=b.id, title=(body.title or "").strip(),
                   created_by=editor.id, updated_by=editor.id)
    session.add(c)
    session.flush()
    audit.record(session, request, editor, "comparison.create", "volume", a.id, a.slug, comparison_id=c.id,
                 volume_b=b.id, volume_b_slug=b.slug)
    session.commit()
    session.refresh(c)
    return _read(session, editor, c, a, b, _names(session, [c]))


@router.get("/{comparison_id}", response_model=ComparisonRead)
def get_comparison(comparison_id: int, session: Session = Depends(get_session), user: User = Depends(get_current_user)):
    c, a, b = _get(session, user, comparison_id)
    return _read(session, user, c, a, b, _names(session, [c]))


@router.patch("/{comparison_id}", response_model=ComparisonRead)
def update_comparison(
    comparison_id: int, body: ComparisonUpdate, request: Request,
    session: Session = Depends(get_session), editor: User = Depends(require_editor),
):
    """Renames it, saves the alignment (`transform`) and/or sets its status. "aligned" needs a saved transform."""
    c, a, b = _get(session, editor, comparison_id)
    changed = {}
    if body.title is not None:
        c.title = body.title.strip()
        changed["title"] = c.title
    if body.transform is not None:
        try:
            cleaned = comparisons.clean_transform(body.transform.model_dump(), _extent(a), _extent(b))
        except comparisons.TransformError as exc:
            raise HTTPException(status_code=422, detail=str(exc))
        c.transform = json.dumps(cleaned)
        _res, rms = comparisons.residuals(cleaned)
        changed.update(mode=cleaned["mode"], landmarks=len(cleaned["landmarks"]), rms_um=None if rms is None else round(rms, 3))
    if body.status is not None:
        if body.status == "aligned" and not comparisons.parse(c.transform):
            raise HTTPException(status_code=409, detail="Save an alignment first")
        c.status = body.status
        changed["status"] = c.status
    if changed:
        c.updated_by = editor.id
        c.updated_at = get_utc_now()
        session.add(c)
        audit.record(session, request, editor, "comparison.update", "volume", a.id, a.slug, comparison_id=c.id, **changed)
        session.commit()
        session.refresh(c)
    return _read(session, editor, c, a, b, _names(session, [c]))


@router.delete("/{comparison_id}")
def delete_comparison(
    comparison_id: int, request: Request, session: Session = Depends(get_session), editor: User = Depends(require_editor),
):
    c, a, _b = _get(session, editor, comparison_id)
    audit.record(session, request, editor, "comparison.delete", "volume", a.id, a.slug, comparison_id=c.id, volume_b=c.volume_b_id)
    session.delete(c)
    session.commit()
    return {"ok": True}


# --------------------------------------------------------------------------------------- automatic registration

def registration_tasks(session: Session, comparison_id: int) -> List[ProcessingTask]:
    rows = session.exec(select(ProcessingTask).where(ProcessingTask.kind == processing.KIND_REGISTER)
                        .order_by(ProcessingTask.id.desc())).all()
    return [t for t in rows if processing.params_of(t).get("comparison_id") == comparison_id]


def can_see_registration(session: Session, user: User, task: ProcessingTask) -> bool:
    """A registration task is seen by whoever sees its comparison (both volumes)."""
    c = session.get(Comparison, int(processing.params_of(task).get("comparison_id") or 0))
    return c is not None and _pair(session, user, c) is not None


@router.post("/{comparison_id}/register", response_model=TaskRead)
def register_comparison(
    comparison_id: int, body: RegistrationRequest, request: Request, background_tasks: BackgroundTasks,
    session: Session = Depends(get_session), editor: User = Depends(require_editor),
):
    """Starts a registration of B to A from `start` (or the saved alignment). While one of this comparison is waiting
    or running, that one is returned instead."""
    from .processing import _names as task_names, _read as task_read

    c, a, b = _get(session, editor, comparison_id)
    if a.status != AssetStatus.ready or b.status != AssetStatus.ready:
        raise HTTPException(status_code=409, detail="Both volumes must be ready")
    raw = body.start.model_dump() if body.start is not None else comparisons.parse(c.transform)
    if not raw:
        raise HTTPException(status_code=409, detail="Align B to A roughly first (matching points or by hand): the registration starts from there")
    try:
        start = comparisons.clean_transform(raw, _extent(a), _extent(b))
    except comparisons.TransformError as exc:
        raise HTTPException(status_code=422, detail=str(exc))
    for task in registration_tasks(session, c.id):
        if task.status in processing.ACTIVE:
            return task_read(task, editor, task_names(session, [task]))
    mode = body.mode or start["mode"]
    if mode == "rigid" and abs(comparisons.scale_of(start["matrix"]) - 1.0) > 1e-6:
        raise HTTPException(status_code=422, detail="A rigid registration needs a start without a scale")
    params = {"comparison_id": c.id, "comparison_title": c.title or f"{a.title} ↔ {b.title}", "volume_a_id": a.id,
              "volume_a_title": a.title, "start": start, "mode": mode, "metric": body.metric, "quality": body.quality}
    task = ProcessingTask(kind=processing.KIND_REGISTER, volume_id=b.id, volume_slug=b.slug, volume_title=b.title,
                          params=json.dumps(params), created_by=editor.id)
    processing.add_log(task, f"Queued: {mode}, {'correlation' if body.metric == 'ncc' else 'mutual information'}, {body.quality}")
    session.add(task)
    session.flush()
    audit.record(session, request, editor, "comparison.register", "volume", a.id, a.slug, comparison_id=c.id,
                 task_id=task.id, mode=mode, metric=body.metric, quality=body.quality)
    session.commit()
    session.refresh(task)
    jobs.dispatch(background_tasks, session, "task", task, processing.run_task, task.id)
    session.refresh(task)
    return task_read(task, editor, task_names(session, [task]))


@router.get("/{comparison_id}/registrations", response_model=List[TaskRead])
def list_registrations(comparison_id: int, session: Session = Depends(get_session), user: User = Depends(get_current_user)):
    from .processing import _names as task_names, _read as task_read

    c, _a, _b = _get(session, user, comparison_id)
    tasks = registration_tasks(session, c.id)[:10]
    names = task_names(session, tasks)
    return [task_read(t, user, names) for t in tasks]
