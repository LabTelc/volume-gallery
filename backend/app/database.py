import logging

from sqlmodel import SQLModel, create_engine, Session
from . import report_store
from .config import settings

log = logging.getLogger("volume-gallery.database")

engine = create_engine(f"sqlite:///{settings.DB_PATH}", connect_args={"check_same_thread": False, "timeout": 30})


# Columns added after the first release. create_all() only creates missing tables, it never
# alters existing ones, so a database made by an older version gets these added here.
_ADDED_COLUMNS = {
    table: (("project_id", "INTEGER"), ("tags", "TEXT NOT NULL DEFAULT ''"))
    for table in ("volume", "mesh", "pointcloud")
}
for _table in ("volume", "mesh", "pointcloud"):  # when processing ended (the Queue lists recent imports)
    _ADDED_COLUMNS[_table] = _ADDED_COLUMNS[_table] + (("finished_at", "DATETIME"),)
_ADDED_COLUMNS["folder"] = (("owner_id", "INTEGER"),)
# Bookmarks used to be visible to everybody who sees the volume; they are private by default now, so the rows that
# exist when the column is added become public (DEFAULT 1) and keep working as before. (New rows always carry a value.)
_ADDED_COLUMNS["viewbookmark"] = (("is_public", "BOOLEAN NOT NULL DEFAULT 1"),)
_ADDED_COLUMNS["animationpath"] = (("is_public", "BOOLEAN NOT NULL DEFAULT 1"),)  # (same for the saved paths)
_ADDED_COLUMNS["volume"] += (("derived_from_id", "INTEGER"), ("derived_spec", "TEXT NOT NULL DEFAULT ''"))
_ADDED_COLUMNS["mesh"] += (("derived_from_id", "INTEGER"), ("derived_spec", "TEXT NOT NULL DEFAULT ''"))   # (meshes made from a volume)
_ADDED_COLUMNS["projectaccess"] = (("can_process", "BOOLEAN NOT NULL DEFAULT 0"),)
_ADDED_COLUMNS["processingtask"] = (
    ("project_id", "INTEGER"), ("project_slug", "TEXT NOT NULL DEFAULT ''"), ("project_title", "TEXT NOT NULL DEFAULT ''"),
)


def _add_missing_columns():
    with engine.begin() as conn:
        existing_tables = {row[0] for row in conn.exec_driver_sql("SELECT name FROM sqlite_master WHERE type='table'")}
        for table, columns in _ADDED_COLUMNS.items():
            if table not in existing_tables:
                continue
            existing = {row[1] for row in conn.exec_driver_sql(f"PRAGMA table_info({table})")}
            for name, ddl in columns:
                if name not in existing:
                    conn.exec_driver_sql(f"ALTER TABLE {table} ADD COLUMN {name} {ddl}")
            for name, _ddl in columns:
                if name.endswith("_id"):
                    conn.exec_driver_sql(f"CREATE INDEX IF NOT EXISTS ix_{table}_{name} ON {table} ({name})")


def _migrate_report_text():
    """Moves the report texts out of the database. Older versions kept them in volumereport.markdown; now each one is
    the file <volumes>/<slug>/report/report.md (report_store.py). Every text is written and read back first, and only
    then is the column dropped, so a failure (a full or read-only disk) stops the start-up with the texts still in the
    database; run again after fixing it. A file that already exists is kept, not overwritten. Does nothing once the
    column is gone."""
    def has_column(conn):
        return "markdown" in {row[1] for row in conn.exec_driver_sql("PRAGMA table_info(volumereport)")}

    with engine.connect() as conn:
        if not has_column(conn):
            return
        rows = conn.exec_driver_sql(
            "SELECT r.volume_id, r.markdown, v.slug FROM volumereport r LEFT JOIN volume v ON v.id = r.volume_id"
        ).all()
    moved = 0
    for volume_id, text, slug in rows:
        if slug is None:
            log.warning("report text of volume %s dropped: the volume no longer exists", volume_id)
            continue
        if not text:
            continue
        path = report_store.report_path(slug, settings.VOLUMES_DIR)
        try:
            if path.exists():
                if report_store.read_text(slug, settings.VOLUMES_DIR) != text:
                    log.warning("%s already exists and differs from the database text; the file is kept", path)
                continue
            report_store.write_text(slug, text, settings.VOLUMES_DIR)
            if report_store.read_text(slug, settings.VOLUMES_DIR) != text:
                raise OSError("read-back differs from what was written")
        except (OSError, UnicodeError) as exc:
            raise RuntimeError(
                f"Could not move the report text of volume '{slug}' to {path}: {exc}. "
                "Nothing was removed from the database; fix the problem and start again."
            ) from exc
        moved += 1
    with engine.begin() as conn:
        if not has_column(conn):  # another process did it meanwhile
            return
        try:
            conn.exec_driver_sql("ALTER TABLE volumereport DROP COLUMN markdown")
        except Exception:
            if has_column(conn):
                raise
    if moved:
        log.warning("moved %d report text(s) from the database to <volume>/report.md", moved)


def init_db():
    SQLModel.metadata.create_all(engine)
    _add_missing_columns()
    _migrate_report_text()
    from . import migrate_projects  # (imported here: it needs the engine's models and this module's settings only)
    migrate_projects.migrate(engine)


def get_session():
    with Session(engine) as session:
        yield session