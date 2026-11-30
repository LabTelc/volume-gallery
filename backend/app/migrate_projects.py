"""One-off upgrade of a database made before projects existed (see models.Project).

Before: every volume, mesh and point cloud stood alone (optionally filed in a shared gallery folder), and every
volume had its own report, attachments and report images (<volumes>/<slug>/report.md, the report images, attachments/).

After: a project holds one report and its datasets. This module builds the projects:

* every shared folder that directly holds datasets becomes ONE project (titled with the folder's path, "A / B"); its
  datasets move into it;
* every dataset outside any folder becomes a project of its own (same slug and title);
* a mesh made together with a volume (Mesh.volume_id) goes with its volume;
* the reports of the volumes of one project are merged into the project's report: with one text it is taken as it
  is, with several each gets a "## <volume title>" heading. Images and attachments keep their ids, so the
  `![x](img:<id>)` references in the texts stay valid; their files are copied into <projects>/<slug>/ and the old
  copies deleted once the project is committed;
* access never widens: grants on datasets stay as they are, except that a user who holds a grant on every dataset of
  a project (and, for a mesh, may download it) gets a project grant instead, which is exactly what they could see
  before (plus the report that belonged to those volumes anyway);
* the old shared folders are dropped (the projects carry their grouping; folders are personal now and start empty).

It runs at start-up, does nothing on a database that is already migrated or new, makes a copy of the database first
(gallery.db.pre-projects-<time>), and commits project by project, so a failure stops the start-up with everything
before it done and the rest still pending: fix the cause and start again. The old tables (volumeattachment,
volumereport, reportimage) are left in the file, unused.
"""
import logging
import re
import shutil
import sqlite3
from datetime import datetime
from pathlib import Path
from typing import Dict, List, Optional, Tuple

from sqlalchemy import delete, text
from sqlmodel import Session, select

from . import report_store
from .config import settings
from .models import (
    Folder, Mesh, MeshAccess, PointCloud, PointCloudAccess, Project, ProjectAccess, ProjectAttachment, ProjectImage,
    ProjectReport, Volume, VolumeAccess,
)
from .utils import SLUG_RE, get_utc_now

log = logging.getLogger("volume-gallery.migrate")

_KIND_MODEL = {"volume": Volume, "mesh": Mesh, "pointcloud": PointCloud}
_KIND_DIR = {"volume": lambda: settings.VOLUMES_DIR, "mesh": lambda: settings.MESHES_DIR,
             "pointcloud": lambda: settings.POINTCLOUDS_DIR}


def slugify(text_: str, fallback: str = "project") -> str:
    s = re.sub(r"[^a-z0-9_-]+", "-", (text_ or "").lower()).strip("-_")[:60].strip("-_")
    if len(s) < 2:
        s = fallback
    return s


def free_slug(session: Session, wanted: str) -> str:
    candidate, n = wanted, 2
    while (session.exec(select(Project.id).where(Project.slug == candidate)).first() is not None
           or (settings.PROJECTS_DIR / candidate).exists()):
        suffix = f"-{n}"
        candidate = wanted[: 63 - len(suffix)] + suffix
        n += 1
    assert SLUG_RE.fullmatch(candidate), candidate
    return candidate


def _tables(engine) -> set:
    with engine.connect() as conn:
        return {r[0] for r in conn.exec_driver_sql("SELECT name FROM sqlite_master WHERE type='table'")}


def _columns(engine, table: str) -> set:
    with engine.connect() as conn:
        return {r[1] for r in conn.exec_driver_sql(f"PRAGMA table_info({table})")}


def backup_database() -> Optional[Path]:
    """A consistent copy of the SQLite file next to it. Raises if it cannot be made: nothing is migrated then."""
    dest = settings.DB_PATH.with_name(f"{settings.DB_PATH.name}.pre-projects-{datetime.now().strftime('%Y%m%d-%H%M%S')}")
    src = sqlite3.connect(str(settings.DB_PATH))
    try:
        dst = sqlite3.connect(str(dest))
        try:
            src.backup(dst)
        finally:
            dst.close()
    finally:
        src.close()
    return dest


def _folder_paths(folders: Dict[int, Folder]) -> Dict[int, str]:
    out = {}
    for fid in folders:
        names, seen, cur = [], set(), fid
        while cur is not None and cur in folders and cur not in seen:
            seen.add(cur)
            names.insert(0, folders[cur].name)
            cur = folders[cur].parent_id
        out[fid] = " / ".join(names)
    return out


def _legacy_folder_ids(engine) -> Dict[Tuple[str, int], int]:
    out = {}
    tables = _tables(engine)
    for kind, model in _KIND_MODEL.items():
        table = model.__tablename__
        if table not in tables or "folder_id" not in _columns(engine, table):
            continue
        with engine.connect() as conn:
            for rid, fid in conn.exec_driver_sql(f"SELECT id, folder_id FROM {table} WHERE folder_id IS NOT NULL"):
                out[(kind, rid)] = fid
    return out


def migrate(engine) -> None:
    with Session(engine) as probe:
        pending = {kind: probe.exec(select(model).where(model.project_id.is_(None))).all()
                   for kind, model in _KIND_MODEL.items()}
        old_folders = probe.exec(select(Folder).where(Folder.owner_id.is_(None))).all()
    if not any(pending.values()) and not old_folders:
        return

    backup = backup_database()
    log.warning("migrating to projects; a copy of the database is in %s", backup)

    tables = _tables(engine)
    with Session(engine) as session:
        folders = {f.id: f for f in session.exec(select(Folder)).all()}
        paths = _folder_paths(folders)
        folder_of = _legacy_folder_ids(engine)

        # --- groups: (title, slug wanted, [(kind, row)], from_folder)
        children: Dict[int, List[Mesh]] = {}
        loose_meshes: List[Mesh] = []
        volume_ids = {v.id for v in pending["volume"]}
        all_volume_ids = {i for i in session.exec(select(Volume.id)).all()}
        for m in pending["mesh"]:
            if m.volume_id is not None and m.volume_id in all_volume_ids:
                children.setdefault(m.volume_id, []).append(m)
            else:
                loose_meshes.append(m)
        # (a mesh made with a volume that already has a project cannot occur: projects come from this migration only)

        by_folder: Dict[int, List[Tuple[str, object]]] = {}
        singles: List[Tuple[str, object]] = []
        for kind, rows in (("volume", pending["volume"]), ("mesh", loose_meshes), ("pointcloud", pending["pointcloud"])):
            for row in rows:
                fid = folder_of.get((kind, row.id))
                if fid is not None and fid in folders:
                    by_folder.setdefault(fid, []).append((kind, row))
                else:
                    singles.append((kind, row))

        groups = []
        for fid in sorted(by_folder, key=lambda f: paths[f].lower()):
            groups.append((paths[fid], slugify(paths[fid]), sorted(by_folder[fid], key=lambda kr: kr[1].created_at), True))
        for kind, row in sorted(singles, key=lambda kr: kr[1].created_at):
            groups.append((row.title, row.slug, [(kind, row)], False))

        for title, wanted, members, from_folder in groups:
            _migrate_group(session, tables, title, wanted, members, from_folder, children)

        # --- the shared folders are gone: their grouping is the projects now
        session.exec(delete(Folder).where(Folder.owner_id.is_(None)))
        session.commit()
    log.warning("migration to projects done: %d project(s) made", len(groups))


def _legacy_rows(session: Session, tables: set, table: str, volume_id: int) -> list:
    if table not in tables:
        return []
    return list(session.connection().exec_driver_sql(
        f"SELECT * FROM {table} WHERE volume_id = ? ORDER BY id", (volume_id,)).mappings().all())


def _migrate_group(session, tables, title, wanted, members, from_folder, children) -> None:
    slug = free_slug(session, wanted)
    pdir = settings.PROJECTS_DIR / slug
    created_by = next((r.created_by for _, r in members if r.created_by is not None), None)
    project = Project(
        slug=slug, title=title[:200], created_by=created_by,
        created_at=min(r.created_at for _, r in members),
    )
    if not from_folder:  # one dataset, one project: it keeps what its owner wrote about it
        project.description = members[0][1].description
        project.tags = members[0][1].tags
    copied: List[Path] = []   # old files to delete once the project is committed
    try:
        session.add(project)
        session.flush()
        pdir.mkdir(parents=True, exist_ok=False)

        texts, last_report = [], None
        for kind, row in members:
            row.project_id = project.id
            session.add(row)
            for mesh in (children.get(row.id, []) if kind == "volume" else []):
                mesh.project_id = project.id
                session.add(mesh)
            if kind != "volume":
                continue
            vdir = settings.VOLUMES_DIR / row.slug
            text_ = report_store.read_text(row.slug, settings.VOLUMES_DIR)
            if text_.strip():
                texts.append((row.title, text_))
                copied.append(report_store.report_path(row.slug, settings.VOLUMES_DIR))
            for rep in _legacy_rows(session, tables, "volumereport", row.id):
                if last_report is None or (rep["updated_at"] or "") > (last_report["updated_at"] or ""):
                    last_report = rep
            # (the old layout: report images beside the volume's own files, attachments in attachments/)
            for table, model, old_sub, new_sub in (("reportimage", ProjectImage, "", "report"),
                                                   ("volumeattachment", ProjectAttachment, "attachments", "attachments")):
                for old in _legacy_rows(session, tables, table, row.id):
                    values = {k: v for k, v in old.items() if k != "volume_id"}
                    if isinstance(values.get("created_at"), str):
                        values["created_at"] = datetime.fromisoformat(values["created_at"])
                    session.add(model(project_id=project.id, **values))
                    src = vdir / old_sub / old["stored_name"]
                    if not src.is_file() and old_sub == "":
                        src = vdir / "report" / old["stored_name"]  # (images may have been kept in a report/ folder)
                    if src.is_file():
                        dst = pdir / new_sub / old["stored_name"]
                        dst.parent.mkdir(parents=True, exist_ok=True)
                        shutil.copy2(src, dst)
                        if dst.stat().st_size != src.stat().st_size:
                            raise OSError(f"copy of {src} differs from the original")
                        copied.append(src)

        if texts:
            merged = texts[0][1] if len(texts) == 1 else "\n\n".join(f"## {t}\n\n{body.strip()}" for t, body in texts)
            report_store.write_text(slug, merged)
            if report_store.read_text(slug) != merged:
                raise OSError("read-back of the merged report differs from what was written")
        if texts or last_report is not None:
            updated_at = last_report["updated_at"] if last_report else None
            session.add(ProjectReport(
                project_id=project.id, updated_by=last_report["updated_by"] if last_report else None,
                updated_at=datetime.fromisoformat(updated_at) if isinstance(updated_at, str) and updated_at else get_utc_now(),
            ))

        _promote_grants(session, project, members)
        session.commit()
    except BaseException as exc:
        session.rollback()
        shutil.rmtree(pdir, ignore_errors=True)
        raise RuntimeError(
            f"Could not migrate '{title}' to a project: {exc}. Earlier projects are done and a copy of the database "
            "was made before the start; fix the problem and start again."
        ) from exc

    for src in copied:  # the project is committed: the old copies are not needed
        src.unlink(missing_ok=True)
    for kind, row in members:
        if kind == "volume":
            for sub_dir in ("attachments", "report"):
                try:
                    (settings.VOLUMES_DIR / row.slug / sub_dir).rmdir()  # only when empty
                except OSError:
                    pass


def _promote_grants(session: Session, project: Project, members) -> None:
    """A user who holds a grant on every dataset of the project (and may download each mesh) gets the project grant;
    their dataset grants are then redundant and removed, so that revoking the project takes everything away."""
    grants = {"volume": (VolumeAccess, "volume_id"), "mesh": (MeshAccess, "mesh_id"), "pointcloud": (PointCloudAccess, "pointcloud_id")}
    holders: Optional[set] = None
    rows_by_user: Dict[int, list] = {}
    for kind, row in members:
        model, col = grants[kind]
        rows = session.exec(select(model).where(getattr(model, col) == row.id)).all()
        ok = set()
        for g in rows:
            if kind == "mesh" and not g.can_download:
                continue  # the project grant allows downloads: do not widen
            ok.add(g.user_id)
        holders = ok if holders is None else holders & ok
        for g in rows:
            rows_by_user.setdefault(g.user_id, []).append(g)
    for user_id in sorted(holders or ()):
        granted_by = next((g.granted_by for g in rows_by_user[user_id] if g.granted_by), None)
        session.add(ProjectAccess(project_id=project.id, user_id=user_id, granted_by=granted_by))
        for g in rows_by_user[user_id]:
            session.delete(g)
