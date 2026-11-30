"""The one-off upgrade of a database from before projects existed (app/migrate_projects.py)."""
import pytest

from app import migrate_projects, report_store
from app.config import settings
from app.database import engine
from app.models import (
    AssetStatus, Folder, Mesh, MeshAccess, PointCloud, Project, ProjectAccess, ProjectAttachment, ProjectImage,
    ProjectReport, Volume, VolumeAccess,
)


@pytest.fixture(autouse=True)
def _no_old_backups():
    """The tests count the database copies the upgrade makes next to the database."""
    def clear():
        for copy in settings.DB_PATH.parent.glob(f"{settings.DB_PATH.name}.pre-projects-*"):
            copy.unlink()
    clear()
    yield
    clear()


_LEGACY_TABLES = ("volumereport", "reportimage", "volumeattachment")


@pytest.fixture
def old_database(db, make_volume, make_user):
    """What an old installation holds: shared folders (owner NULL), reports on volumes (text, images, attachments),
    and per-dataset grants. Built on the current schema plus the columns and tables the old one had."""
    with engine.begin() as conn:
        for table in ("volume", "mesh", "pointcloud"):
            conn.exec_driver_sql(f"ALTER TABLE {table} ADD COLUMN folder_id INTEGER")
        for legacy in _LEGACY_TABLES:  # (the tables are not in the metadata: nothing else removes them between tests)
            conn.exec_driver_sql(f"DROP TABLE IF EXISTS {legacy}")
        conn.exec_driver_sql("CREATE TABLE volumereport (id INTEGER PRIMARY KEY, volume_id INTEGER NOT NULL UNIQUE, "
                             "updated_by INTEGER, updated_at DATETIME)")
        conn.exec_driver_sql("CREATE TABLE reportimage (id INTEGER PRIMARY KEY, volume_id INTEGER NOT NULL, filename TEXT, "
                             "stored_name TEXT, content_type TEXT, size INTEGER, created_by INTEGER, created_at DATETIME)")
        conn.exec_driver_sql("CREATE TABLE volumeattachment (id INTEGER PRIMARY KEY, volume_id INTEGER NOT NULL, filename TEXT, "
                             "stored_name TEXT, size INTEGER, content_type TEXT, description TEXT, created_by INTEGER, "
                             "created_at DATETIME)")

    erin, rita, ron = make_user("erin"), make_user("rita"), make_user("ron")
    batch = Folder(name="Batch")
    db.add(batch)
    db.commit()
    scans = Folder(name="Scans", parent_id=batch.id)
    db.add(scans)
    db.commit()

    a1 = make_volume("vol-a1", title="Scan A1", with_data=False, created_by=erin.id)
    a2 = make_volume("vol-a2", title="Scan A2", with_data=False)
    solo = make_volume("vol-solo", title="Solo", with_data=False, description="about solo", has_mesh=True)
    solo_mesh = Mesh(slug="vol-solo-mesh", title="Solo (mesh)", volume_id=solo.id, status=AssetStatus.ready)
    mesh_a = Mesh(slug="mesh-a", title="Mesh A", status=AssetStatus.ready)
    mesh_solo = Mesh(slug="mesh-solo", title="Mesh solo", status=AssetStatus.ready)
    cloud = PointCloud(slug="pc-scans", title="Cloud", status=AssetStatus.ready)
    db.add_all([solo_mesh, mesh_a, mesh_solo, cloud])
    db.commit()
    with engine.begin() as conn:
        for table, row, folder in (("volume", a1, batch), ("volume", a2, batch), ("mesh", mesh_a, batch),
                                   ("pointcloud", cloud, scans)):
            conn.exec_driver_sql(f"UPDATE {table} SET folder_id = ? WHERE id = ?", (folder.id, row.id))

    # reports: a1 flat layout with an image and an attachment; a2 in a report/ folder (both layouts exist in the wild)
    (settings.VOLUMES_DIR / "vol-a1" / "attachments").mkdir(parents=True)
    (settings.VOLUMES_DIR / "vol-a1" / "report.md").write_text("text one", encoding="utf-8")
    (settings.VOLUMES_DIR / "vol-a1" / "5__plot.png").write_bytes(b"PNGDATA")
    (settings.VOLUMES_DIR / "vol-a1" / "attachments" / "7__data.txt").write_bytes(b"attached")
    (settings.VOLUMES_DIR / "vol-a2" / "report").mkdir(parents=True)
    (settings.VOLUMES_DIR / "vol-a2" / "report" / "report.md").write_text("text two", encoding="utf-8")
    (settings.VOLUMES_DIR / "vol-solo").mkdir(parents=True)
    (settings.VOLUMES_DIR / "vol-solo" / "report.md").write_text("solo text", encoding="utf-8")
    with engine.begin() as conn:
        conn.exec_driver_sql("INSERT INTO volumereport (volume_id, updated_by, updated_at) VALUES (?, ?, '2026-03-01 10:00:00.000000')", (a1.id, erin.id))
        conn.exec_driver_sql("INSERT INTO reportimage VALUES (5, ?, 'plot.png', '5__plot.png', 'image/png', 7, ?, '2026-03-01 10:00:00.000000')", (a1.id, erin.id))
        conn.exec_driver_sql("INSERT INTO volumeattachment VALUES (7, ?, 'data.txt', '7__data.txt', 8, 'text/plain', 'the data', ?, '2026-03-01 10:00:00.000000')", (a1.id, erin.id))

    # grants: rita holds EVERYTHING in Batch (and may download its mesh) and the solo volume; ron has one volume of Batch
    # and a view-only grant on a standalone mesh
    db.add_all([
        VolumeAccess(volume_id=a1.id, user_id=rita.id), VolumeAccess(volume_id=a2.id, user_id=rita.id),
        MeshAccess(mesh_id=mesh_a.id, user_id=rita.id, can_download=True), VolumeAccess(volume_id=solo.id, user_id=rita.id),
        VolumeAccess(volume_id=a1.id, user_id=ron.id), MeshAccess(mesh_id=mesh_solo.id, user_id=ron.id, can_download=False),
    ])
    db.commit()
    return dict(erin=erin, rita=rita, ron=ron, a1=a1, a2=a2, solo=solo, solo_mesh=solo_mesh, mesh_a=mesh_a,
                mesh_solo=mesh_solo, cloud=cloud)


def projects_by_slug(db):
    db.expire_all()
    return {p.slug: p for p in db.query(Project).all()}


class TestMigration:
    def test_folders_become_projects_and_loose_datasets_get_their_own(self, db, old_database):
        migrate_projects.migrate(engine)
        projects = projects_by_slug(db)
        assert sorted(projects) == ["batch", "batch-scans", "mesh-solo", "vol-solo"]
        assert {p.slug: p.title for p in projects.values()} == {
            "batch": "Batch", "batch-scans": "Batch / Scans", "mesh-solo": "Mesh solo", "vol-solo": "Solo"}
        o = old_database
        batch = projects["batch"].id
        assert {db.get(Volume, o["a1"].id).project_id, db.get(Volume, o["a2"].id).project_id,
                db.get(Mesh, o["mesh_a"].id).project_id} == {batch}
        assert db.get(PointCloud, o["cloud"].id).project_id == projects["batch-scans"].id
        solo = projects["vol-solo"].id
        assert db.get(Volume, o["solo"].id).project_id == solo
        assert db.get(Mesh, o["solo_mesh"].id).project_id == solo  # made with its volume: goes with it
        assert projects["vol-solo"].description == "about solo"  # a lone dataset keeps what was written about it
        assert db.query(Volume).filter(Volume.project_id.is_(None)).count() == 0
        assert db.query(Mesh).filter(Mesh.project_id.is_(None)).count() == 0

    def test_the_old_shared_folders_are_gone_and_a_backup_was_made(self, db, old_database):
        migrate_projects.migrate(engine)
        assert db.query(Folder).count() == 0
        assert len(list(settings.DB_PATH.parent.glob(f"{settings.DB_PATH.name}.pre-projects-*"))) == 1

    def test_reports_are_merged_and_the_files_move(self, db, old_database):
        migrate_projects.migrate(engine)
        projects_by_slug(db)
        assert report_store.read_text("batch") == "## Scan A1\n\ntext one\n\n## Scan A2\n\ntext two"

    def test_a_single_report_is_kept_as_it_is(self, db, old_database):
        migrate_projects.migrate(engine)
        assert report_store.read_text("vol-solo") == "solo text"

    def test_images_and_attachments_keep_their_ids_and_move(self, db, old_database):
        migrate_projects.migrate(engine)
        batch = projects_by_slug(db)["batch"]
        image = db.get(ProjectImage, 5)
        attachment = db.get(ProjectAttachment, 7)
        assert image.project_id == batch.id and image.stored_name == "5__plot.png"  # `![x](img:5)` stays valid
        assert attachment.project_id == batch.id and attachment.description == "the data"
        assert (settings.PROJECTS_DIR / "batch" / "report" / "5__plot.png").read_bytes() == b"PNGDATA"
        assert (settings.PROJECTS_DIR / "batch" / "attachments" / "7__data.txt").read_bytes() == b"attached"
        assert not (settings.VOLUMES_DIR / "vol-a1" / "5__plot.png").exists()
        assert not (settings.VOLUMES_DIR / "vol-a1" / "report.md").exists()
        assert not (settings.VOLUMES_DIR / "vol-a1" / "attachments" / "7__data.txt").exists()
        assert not (settings.VOLUMES_DIR / "vol-a2" / "report" / "report.md").exists()
        report = db.query(ProjectReport).filter(ProjectReport.project_id == batch.id).one()
        assert report.updated_by == old_database["erin"].id

    def test_access_is_never_widened(self, db, old_database):
        migrate_projects.migrate(engine)
        projects = projects_by_slug(db)
        o = old_database

        def project_grants(user):
            return sorted(p.slug for p in projects.values()
                          if db.query(ProjectAccess).filter_by(project_id=p.id, user_id=user.id).count())

        def dataset_grants(user):
            return sorted([("volume", g.volume_id) for g in db.query(VolumeAccess).filter_by(user_id=user.id)]
                          + [("mesh", g.mesh_id) for g in db.query(MeshAccess).filter_by(user_id=user.id)])

        # rita held every dataset of Batch (and may download its mesh) and the solo volume: project grants, and the
        # dataset grants they replace are gone (so revoking the project revokes everything)
        assert project_grants(o["rita"]) == ["batch", "vol-solo"] and dataset_grants(o["rita"]) == []
        # ron had one volume of Batch and a VIEW-ONLY mesh: both stay dataset grants
        assert project_grants(o["ron"]) == []
        assert dataset_grants(o["ron"]) == sorted([("volume", o["a1"].id), ("mesh", o["mesh_solo"].id)])

    def test_it_runs_once(self, db, old_database):
        migrate_projects.migrate(engine)
        before = (db.query(Project).count(), len(list(settings.DB_PATH.parent.glob("*.pre-projects-*"))))
        migrate_projects.migrate(engine)
        assert (db.query(Project).count(), len(list(settings.DB_PATH.parent.glob("*.pre-projects-*")))) == before

    def test_a_new_or_migrated_database_is_left_alone(self, db, make_project):
        make_project()
        migrate_projects.migrate(engine)
        assert db.query(Project).count() == 1
        assert not list(settings.DB_PATH.parent.glob("*.pre-projects-*"))

    def test_a_failure_stops_cleanly_and_a_second_start_finishes(self, db, old_database, monkeypatch):
        real = report_store.write_text
        calls = {"n": 0}

        def flaky(slug, text, legacy_base=None):
            calls["n"] += 1
            if calls["n"] == 1:
                raise OSError("disk full")
            return real(slug, text, legacy_base)

        monkeypatch.setattr(report_store, "write_text", flaky)
        with pytest.raises(RuntimeError, match="Could not migrate"):
            migrate_projects.migrate(engine)
        # the failed project left nothing behind: no row, no folder, its files still in place
        projects = projects_by_slug(db)
        assert "batch" not in projects and not (settings.PROJECTS_DIR / "batch").exists()
        assert db.get(Volume, old_database["a1"].id).project_id is None
        assert (settings.VOLUMES_DIR / "vol-a1" / "5__plot.png").exists()
        assert db.query(Folder).count() == 2  # the shared folders are dropped only at the very end
        monkeypatch.undo()
        migrate_projects.migrate(engine)
        assert sorted(projects_by_slug(db)) == ["batch", "batch-scans", "mesh-solo", "vol-solo"]
        assert report_store.read_text("batch").startswith("## Scan A1")
        assert db.query(Folder).count() == 0
