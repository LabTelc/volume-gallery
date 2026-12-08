"""How much disk the filtered copies of volumes may take (see helpers/filter_volume.py, routers/processing.py).

A filtered copy is new data, so anybody who may make one could fill the disk. Several layers keep that from happening,
each cheap to check and none depending on the next:

  1. An estimate before anything starts (helpers/filter_volume.plan_levels: file sizes only), so a request that cannot
     fit is refused at once, with the reason, instead of failing hours later.
  2. A floor of free space (VG_FILTER_MIN_FREE_GB) on the data disk and on the processing disk, counted after the copies
     and TIFF stacks that are already queued or running have taken what they reserved. Everybody is held to it.
  3. A budget per reader (VG_FILTER_USER_QUOTA_GB) and per project (VG_FILTER_PROJECT_QUOTA_GB) of what filtered copies
     take in total, counted from the disk (not from the estimates) plus what queued copies reserved. A reader frees
     their budget by deleting copies they made.
  4. A cap on one copy for readers (VG_FILTER_MAX_GB) and on the number of copies waiting or running (VG_FILTER_MAX_ACTIVE).
  5. A reservation: the estimate is stored with the task, so two requests made at the same moment cannot both count on
     the same free space.
  6. A guard while the copy is written (guard()): it stops when the copy grows far beyond its estimate or the free space
     falls below half the floor, and the half-written volume is removed.
  7. The same filter chain on the same level of the same volume is not made twice: the existing copy is returned.

Editors and administrators are not held to the per-user budget and the single-copy cap (they are trusted with the
disk), but they are to the floor, the project budget and the number of active copies.
"""
import json
import os
import shutil
from datetime import datetime, timedelta, timezone
from typing import Dict, List, Optional

from fastapi import HTTPException
from sqlmodel import Session, select

from . import audit, processing
from .config import settings
from .helpers import storage
from .models import AssetStatus, ProcessingTask, Project, Role, User, Volume
from .schemas import FilterCopyRead, FilterQuota, FilterUsage, FilterUsageRow

GB = 1024 ** 3
GUARD_OVERRUN = 1.5            # a copy may grow to this many times its estimate before it is stopped
GUARD_SLACK = 512 * 1024 ** 2  # ... plus this, so tiny volumes with big index overhead are not stopped by rounding


def _limit(gb: float) -> Optional[int]:
    return int(gb * GB) if gb > 0 else None


def active_tasks(session: Session) -> List[ProcessingTask]:
    return session.exec(select(ProcessingTask).where(
        ProcessingTask.kind == processing.KIND_FILTER_VOLUME, ProcessingTask.status.in_(processing.ACTIVE))).all()


def reserved(task: ProcessingTask) -> tuple:
    p = processing.params_of(task)
    return int(p.get("reserve_data") or 0), int(p.get("reserve_scratch") or 0)


def reserved_totals(session: Session) -> tuple:
    """(data bytes, scratch bytes) that copies waiting or running will still take, as their estimates."""
    data = scratch = 0
    for task in active_tasks(session):
        d, s = reserved(task)
        data += d
        scratch += s
    return data, scratch


def derived_used(session: Session, *, user_id: Optional[int] = None, project_id: Optional[int] = None) -> int:
    """What copies take on the data disk: the finished ones as they are on the disk, the waiting and running ones as
    reserved. Only the copies made by `user_id` and/or in `project_id` when given."""
    q = select(Volume).where(Volume.derived_from_id != None)  # noqa: E711
    if user_id is not None:
        q = q.where(Volume.created_by == user_id)
    if project_id is not None:
        q = q.where(Volume.project_id == project_id)
    in_progress = {t.volume_id: t for t in active_tasks(session)}
    total = 0
    for v in session.exec(q).all():
        task = in_progress.get(v.id)
        if task is not None:
            total += reserved(task)[0]
        elif v.status == AssetStatus.ready:
            total += storage.cached_scan("volume", v.slug).bytes
    return total


def free_space(session: Session, pending_export: int = 0) -> tuple:
    """(free bytes on the data disk, free bytes on the processing disk, whether that is the same disk), each after what the
    queued and running copies (and TIFF stacks, `pending_export`) have reserved."""
    data_dir, scratch_dir = settings.VOLUMES_DIR, settings.PROCESSING_DIR
    res_data, res_scratch = reserved_totals(session)
    scratch_root = scratch_dir if scratch_dir.exists() else data_dir
    try:
        shared = os.stat(data_dir).st_dev == os.stat(scratch_root).st_dev
    except OSError:
        shared = False
    free_data = max(0, shutil.disk_usage(data_dir).free - res_data - pending_export - (res_scratch if shared else 0))
    free_scratch = free_data if shared else max(0, shutil.disk_usage(scratch_root).free - res_scratch)
    return free_data, free_scratch, shared


def quota_for(session: Session, user: User, project_id: Optional[int], pending_export: int = 0) -> FilterQuota:
    staff = user.role in (Role.admin, Role.editor)
    free_data, free_scratch, shared = free_space(session, pending_export)
    return FilterQuota(
        user_limit=None if staff else _limit(settings.FILTER_USER_QUOTA_GB),
        user_used=derived_used(session, user_id=user.id),
        project_limit=_limit(settings.FILTER_PROJECT_QUOTA_GB),
        project_used=derived_used(session, project_id=project_id) if project_id else 0,
        max_single=None if staff else _limit(settings.FILTER_MAX_GB),
        free_data=free_data, free_scratch=free_scratch, shared_disk=shared, reserve=int(max(0, settings.FILTER_MIN_FREE_GB) * GB),
        active=len(active_tasks(session)), max_active=settings.FILTER_MAX_ACTIVE or None,
        max_seconds=None if staff or settings.FILTER_MAX_MINUTES <= 0 else settings.FILTER_MAX_MINUTES * 60,
        ttl_days=max(0, settings.FILTER_TTL_DAYS),
    )


def refusal(quota: FilterQuota, estimated: int, scratch: int) -> Optional[tuple]:
    """(status code, message) when a copy needing `estimated` bytes of data and `scratch` of processing space may not be
    made now, else None. The messages say what to do about it."""
    gb = lambda n: f"{n / GB:.1f} GB"  # noqa: E731
    if quota.max_single is not None and estimated > quota.max_single:
        return 413, f"This copy would take about {gb(estimated)}; one copy may take at most {gb(quota.max_single)}. Choose a coarser level."
    if quota.user_limit is not None and quota.user_used + estimated > quota.user_limit:
        left = max(0, quota.user_limit - quota.user_used)
        return 507, (f"Your filtered copies may take {gb(quota.user_limit)} in all and you have {gb(left)} left, "
                     f"but this one would take about {gb(estimated)}. Delete a copy you made, or choose a coarser level.")
    if quota.project_limit is not None and quota.project_used + estimated > quota.project_limit:
        left = max(0, quota.project_limit - quota.project_used)
        return 507, (f"Filtered copies may take {gb(quota.project_limit)} in this project and {gb(left)} of it is left, "
                     f"but this one would take about {gb(estimated)}. Delete a copy that is no longer needed.")
    if quota.shared_disk and quota.free_data - estimated - scratch < quota.reserve:
        return 507, ("There is not enough free disk space for this copy right now (it needs about "
                     f"{gb(estimated + scratch)} including working space, and the server keeps {gb(quota.reserve)} free). "
                     "Try a coarser level, or ask an administrator.")
    if quota.free_data - estimated < quota.reserve:
        return 507, ("There is not enough free disk space for this copy right now (it needs about "
                     f"{gb(estimated)}, and the server keeps {gb(quota.reserve)} free). Try a coarser level, or ask an administrator.")
    if not quota.shared_disk and quota.free_scratch - scratch < quota.reserve:
        return 507, ("There is not enough free working space on the server for this copy right now. Try a coarser level, "
                     "wait for other copies to finish, or ask an administrator.")
    if quota.max_active is not None and quota.active >= quota.max_active:
        return 429, "The server is making as many filtered copies as it may at once. Try again when one has finished."
    return None


def ensure_room(quota: FilterQuota, estimated: int, scratch: int) -> None:
    why = refusal(quota, estimated, scratch)
    if why:
        raise HTTPException(status_code=why[0], detail=why[1])


def make_guard(out_dir, estimate: int):
    """The function a run calls now and then (helpers/filter_volume.run_filter(guard=)): raises processing.TaskError when
    the copy has grown far beyond its estimate or the disk is nearly full."""
    from .helpers.filter_volume import _dir_bytes

    limit = int(estimate * GUARD_OVERRUN) + GUARD_SLACK
    emergency = int(max(0, settings.FILTER_MIN_FREE_GB) * GB / 2)

    def guard() -> None:
        if out_dir.exists() and _dir_bytes(out_dir) > limit:
            raise processing.TaskError(
                f"The copy grew far beyond its estimate ({processing.fmt_bytes(limit)}); it was stopped to protect the disk. "
                "Choose a coarser level, or ask an administrator.")
        if emergency and shutil.disk_usage(out_dir if out_dir.exists() else out_dir.parent).free < emergency:
            raise processing.TaskError("The disk is nearly full; the copy was stopped. Ask an administrator to free space.")

    return guard


def find_existing(session: Session, source_id: int, level: int, chain_key: str, window_key: str, region_key: str = "") -> Optional[Volume]:
    """A copy (finished or being made) of the same volume with the same level, chain and window, if there is one."""
    for v in session.exec(select(Volume).where(Volume.derived_from_id == source_id)).all():
        try:
            spec = json.loads(v.derived_spec or "{}")
        except ValueError:
            continue
        if spec.get("level") == level and spec.get("key") == chain_key and spec.get("window_key") == window_key and spec.get("region_key", "") == region_key \
                and v.status in (AssetStatus.ready, AssetStatus.processing):
            return v
    return None


def spec_of(volume: Volume) -> dict:
    try:
        spec = json.loads(volume.derived_spec or "{}")
        return spec if isinstance(spec, dict) else {}
    except ValueError:
        return {}


def _aware(moment: Optional[datetime]) -> Optional[datetime]:
    return moment if moment is None or moment.tzinfo else moment.replace(tzinfo=timezone.utc)


def expiry_of(volume: Volume, creator: Optional[User]) -> Optional[datetime]:
    """When the time limit (VG_FILTER_TTL_DAYS) deletes this copy: only copies made by readers, and not pinned ones."""
    if settings.FILTER_TTL_DAYS <= 0 or creator is None or creator.role in (Role.admin, Role.editor) or spec_of(volume).get("pinned"):
        return None
    made = _aware(volume.created_at)
    return made + timedelta(days=settings.FILTER_TTL_DAYS) if made else None


def usage(session: Session, pending_export: int = 0) -> FilterUsage:
    """Every filtered copy and what the copies take, per person and per project: the editors' view of the disk."""
    volumes = session.exec(select(Volume).where(Volume.derived_from_id != None)).all()  # noqa: E711
    users = {u.id: u for u in session.exec(select(User)).all()}
    projects = {p.id: p for p in session.exec(select(Project)).all()}
    titles = {v.id: v.title for v in session.exec(select(Volume)).all()}
    in_progress = {t.volume_id: t for t in active_tasks(session)}
    copies, per_user, per_project, total = [], {}, {}, 0
    for v in volumes:
        task = in_progress.get(v.id)
        size = reserved(task)[0] if task is not None else (storage.cached_scan("volume", v.slug).bytes if v.status == AssetStatus.ready else 0)
        creator, spec = users.get(v.created_by), spec_of(v)
        copies.append(FilterCopyRead(
            id=v.id, title=v.title, slug=v.slug, status=v.status.value, project_id=v.project_id,
            project_title=projects[v.project_id].title if v.project_id in projects else None, source_id=v.derived_from_id,
            source_title=titles.get(v.derived_from_id), created_by=v.created_by, created_by_name=creator.username if creator else None,
            created_by_role=creator.role.value if creator else None, created_at=v.created_at, bytes=size,
            filters=[str(f) for f in spec.get("filters", [])], level=spec.get("level"), pinned=bool(spec.get("pinned")),
            expires_at=expiry_of(v, creator),
        ))
        total += size
        for table, key, name in ((per_user, v.created_by, creator.username if creator else "(deleted user)"),
                                 (per_project, v.project_id, projects[v.project_id].title if v.project_id in projects else "(no project)")):
            row = table.setdefault(key, [name, 0, 0])
            row[1] += 1
            row[2] += size
    free_data = free_space(session, pending_export)[0]
    user_limit, project_limit = _limit(settings.FILTER_USER_QUOTA_GB), _limit(settings.FILTER_PROJECT_QUOTA_GB)

    def rows(table, limit_for):
        return sorted((FilterUsageRow(id=k, name=n, count=c, used=b, limit=limit_for(k)) for k, (n, c, b) in table.items()),
                      key=lambda r: -r.used)

    return FilterUsage(
        copies=sorted(copies, key=lambda c: -c.bytes),
        users=rows(per_user, lambda k: None if users.get(k) is None or users[k].role in (Role.admin, Role.editor) else user_limit),
        projects=rows(per_project, lambda _k: project_limit),
        total_used=total, free_data=free_data, reserve=int(max(0, settings.FILTER_MIN_FREE_GB) * GB), reserved_by_queue=reserved_totals(session)[0], ttl_days=max(0, settings.FILTER_TTL_DAYS),
    )


def expire_copies(session: Session, now: Optional[datetime] = None) -> int:
    """Deletes the copies readers made that outlived VG_FILTER_TTL_DAYS and are not pinned (an editor pins one on the
    Processing page). Returns how many. Each deletion is on the audit trail as volume.expire."""
    from .routers.volumes import purge_volume

    if settings.FILTER_TTL_DAYS <= 0:
        return 0
    now = now or datetime.now(timezone.utc)
    removed = 0
    in_progress = {t.volume_id for t in active_tasks(session)}
    for v in session.exec(select(Volume).where(Volume.derived_from_id != None)).all():  # noqa: E711
        if v.id in in_progress or v.status == AssetStatus.processing:
            continue
        when = expiry_of(v, session.get(User, v.created_by) if v.created_by else None)
        if when is not None and when <= now:
            audit.record(session, None, None, "volume.expire", "volume", v.id, v.slug, title=v.title, days=settings.FILTER_TTL_DAYS)
            purge_volume(session, v)
            session.delete(v)
            removed += 1
    session.commit()
    return removed
