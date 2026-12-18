"""The Queue page's list of imports (GET /api/processing/imports): uploaded volumes, meshes and point clouds while they
wait and convert, and for a while after they are ready (a day) or have failed (a week)."""
from datetime import timedelta

from app.config import settings
from app.models import AssetStatus, Mesh, PointCloud, Volume
from app.utils import get_utc_now

URL = "/api/processing/imports"


def listed(client, headers):
    res = client.get(URL, headers=headers)
    assert res.status_code == 200, res.text
    return {(item["kind"], item["slug"]): item for item in res.json()}


def test_lists_converting_and_recently_finished_imports(client, editor, auth, db, make_project, make_volume):
    project = make_project("proj-q", title="Project Q")
    now = get_utc_now()
    make_volume("vol-busy", status=AssetStatus.processing, with_data=False, project=project, created_by=editor.id,
                status_log="10:00:00  Upload received, queued for processing\n10:00:05  Packed 3/40 bricks\n")
    make_volume("vol-done", project=project, created_by=editor.id, finished_at=now - timedelta(hours=2))
    make_volume("vol-old", project=project, created_by=editor.id, finished_at=now - timedelta(hours=30))
    make_volume("vol-legacy", project=project, created_by=editor.id)   # finished before finished_at existed
    db.add(Mesh(slug="mesh-bad", title="Mesh", project_id=project.id, created_by=editor.id, status=AssetStatus.failed,
                finished_at=now - timedelta(days=3), status_log="10:00:00  Failed: MeshLab could not read it\n"))
    db.add(PointCloud(slug="pc-bad-old", title="PC", project_id=project.id, created_by=editor.id,
                      status=AssetStatus.failed, finished_at=now - timedelta(days=8)))
    db.add(PointCloud(slug="pc-wait", title="PC", project_id=project.id, created_by=editor.id, status=AssetStatus.uploaded))
    db.commit()

    items = listed(client, auth(editor))

    assert set(items) == {("volume", "vol-busy"), ("volume", "vol-done"), ("mesh", "mesh-bad"), ("pointcloud", "pc-wait")}
    busy = items[("volume", "vol-busy")]
    assert busy["status"] == "processing"
    assert busy["status_log"][-1].endswith("Packed 3/40 bricks")
    assert busy["project_title"] == "Project Q"
    assert busy["mine"] is True and busy["created_by_name"] == editor.username
    assert items[("mesh", "mesh-bad")]["status_log"][-1].endswith("MeshLab could not read it")
    assert items[("volume", "vol-done")]["finished_at"]


def test_status_log_is_cut_to_its_last_lines(client, editor, auth, make_volume):
    log = "".join(f"10:00:{i:02d}  Packed {i}/50 bricks\n" for i in range(50))
    make_volume("vol-long", status=AssetStatus.processing, with_data=False, created_by=editor.id, status_log=log)
    item = listed(client, auth(editor))[("volume", "vol-long")]
    assert len(item["status_log"]) == 3
    assert item["status_log"][-1].endswith("Packed 49/50 bricks")


def test_filtered_copies_are_not_imports(client, editor, auth, make_volume):
    source = make_volume("vol-src", created_by=editor.id)
    make_volume("vol-copy", status=AssetStatus.processing, with_data=False, created_by=editor.id, derived_from_id=source.id)
    assert ("volume", "vol-copy") not in listed(client, auth(editor))


def test_a_mesh_uploaded_with_a_volume_names_it(client, editor, auth, db, make_volume):
    volume = make_volume("vol-with-mesh", status=AssetStatus.processing, with_data=False, created_by=editor.id, title="CT scan")
    db.add(Mesh(slug="vol-with-mesh-mesh", title="Surface", volume_id=volume.id, created_by=editor.id, status=AssetStatus.processing))
    db.commit()
    item = listed(client, auth(editor))[("mesh", "vol-with-mesh-mesh")]
    assert item["volume_id"] == volume.id and item["volume_title"] == "CT scan"


def test_only_the_uploader_and_editors_see_an_import(client, editor, admin, reader, auth, make_user, make_volume):
    from app.models import Role
    other_editor = make_user("editor2", Role.editor)
    make_volume("vol-mine", status=AssetStatus.processing, with_data=False, created_by=editor.id)

    assert ("volume", "vol-mine") in listed(client, auth(other_editor))
    assert ("volume", "vol-mine") in listed(client, auth(admin))
    # readers do not upload: even one who may see the project sees nothing here
    assert listed(client, auth(reader)) == {}


def test_a_reader_is_not_told_who_uploaded(client, editor, reader, auth, make_volume):
    make_volume("vol-reader", status=AssetStatus.processing, with_data=False, created_by=reader.id)
    item = listed(client, auth(reader))[("volume", "vol-reader")]
    assert item["mine"] is True and item["created_by_name"] is None
    assert listed(client, auth(editor))[("volume", "vol-reader")]["created_by_name"] == reader.username


def test_needs_an_account(client):
    assert client.get(URL).status_code == 401


def test_a_read_only_server_still_answers(client, editor, auth, monkeypatch, make_volume):
    monkeypatch.setattr(settings, "READ_ONLY", True)
    make_volume("vol-ro", created_by=editor.id)   # ready, no finish time: an ordinary dataset on the disk
    assert listed(client, auth(editor)) == {}


def test_a_failed_conversion_records_when_it_ended(db, make_volume):
    from app.routers.volumes import _process_upload, _volume_dir
    volume = make_volume("vol-fails", status=AssetStatus.processing, with_data=False)
    folder = _volume_dir(volume.slug)
    folder.mkdir(parents=True, exist_ok=True)

    _process_upload(volume.id, str(folder), "files", [], (1, 1, 1))   # no slices at all: the conversion fails

    db.expire_all()
    done = db.get(Volume, volume.id)
    assert done.status == AssetStatus.failed
    assert done.finished_at is not None


def test_an_interrupted_conversion_records_when_it_ended(db, make_volume):
    from app.main import _recover_interrupted_jobs
    stuck = make_volume("vol-stuck", status=AssetStatus.processing, with_data=False)
    _recover_interrupted_jobs()
    db.expire_all()
    assert db.get(Volume, stuck.id).finished_at is not None
