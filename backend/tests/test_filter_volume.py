"""Filtered copies of a volume: the Filter layout's chain applied to every slice on the server, saved as a new volume;
who may ask for one; and the limits that keep them from filling the disk."""
import json
import shutil
import zipfile
import io

import numpy as np
import pytest
import tifffile
from sqlmodel import select

from app import filter_budget, processing
from app.config import settings
from app.helpers import filter_volume, slice_filters as sf, tiff_export
from app.helpers.volume import decompose_tiff_stack
from app.models import AssetStatus, ProcessingTask, ProjectAccess, TaskStatus, Volume

@pytest.fixture(autouse=True)
def _no_floor(monkeypatch):
    """The floor of free disk space (VG_FILTER_MIN_FREE_GB, 20 GB by default) is for the tests of the floor itself: the
    machine that runs the tests may have less than that free."""
    monkeypatch.setattr(settings, "FILTER_MIN_FREE_GB", 0)


W, H, D = 90, 70, 70   # more than one brick layer along Z, and not multiples of the brick size


@pytest.fixture(scope="module")
def source_voxels():
    root = settings.DATA_DIR.parent / "filter-src"
    shutil.rmtree(root, ignore_errors=True)
    (root / "src").mkdir(parents=True)
    rng = np.random.default_rng(3)
    z, y, x = np.mgrid[0:D, 0:H, 0:W]
    base = 9000 + 6000 * np.exp(-(((x - 45) ** 2 + (y - 35) ** 2 + (z - 35) ** 2) / 600.0))
    voxels = np.clip(base + rng.normal(0, 400, base.shape), 0, 65535).astype(np.uint16)
    for k in range(D):
        tifffile.imwrite(root / "src" / f"s_{k:04d}.tif", voxels[k])
    decompose_tiff_stack(root / "src", root / "vol", spacing=(10, 10, 20), max_lod=1, log=lambda _m: None)
    meta = json.loads((root / "vol" / "volume.json").read_text())
    meta["unit"] = "um"
    (root / "vol" / "volume.json").write_text(json.dumps(meta))
    return root / "vol", voxels


@pytest.fixture
def make_scan(db, source_voxels, make_project):
    def _make(slug="scan-a", project=None, **fields):
        project = project or make_project("proj-a")
        shutil.copytree(source_voxels[0], settings.VOLUMES_DIR / slug)
        volume = Volume(slug=slug, title=fields.pop("title", "Scan A"), status=AssetStatus.ready, num_lod_levels=1, project_id=project.id, **fields)
        db.add(volume)
        db.commit()
        db.refresh(volume)
        return volume
    return _make


def chain(*items, **source):
    return {"v": 1, "items": [{"id": i, "enabled": True, "params": p} for i, p in items], "source": source}


def ask(client, headers, volume, body_chain, level=0, **extra):
    return client.post(f"/api/processing/filter-volume/{volume.id}", json={"chain": body_chain, "level": level, **extra}, headers=headers)


def slices_of(slug, level=0):
    """The voxels of a stored volume, read back through the TIFF exporter."""
    out = settings.DATA_DIR.parent / f"readback-{slug}.zip"
    tiff_export.export_tiff_zip(settings.VOLUMES_DIR / slug, level, out, name="v")
    with zipfile.ZipFile(out) as zf:
        names = sorted(n for n in zf.namelist() if n.endswith(".tif"))
        stack = np.stack([tifffile.imread(io.BytesIO(zf.read(n))) for n in names])
    out.unlink()
    return stack


def expected(voxels, steps_chain, level=0, window=None):
    """What the browser's chain would make of each slice, by calling the filters directly."""
    c = sf.clean_chain(steps_chain)
    out = []
    ctx = {"texelsPerVoxel": 1.0, "windowWidth": 65535.0, "windowCenter": 32767.5, "dataRange": [0.0, 65535.0], "ringAvailable": True}
    for k in range(voxels.shape[0]):
        out.append(sf.to_dtype(sf.apply_steps(voxels[k].astype(np.float32), sf.resolve_chain(c, ctx)), np.uint16))
    return np.stack(out)


class TestTheFilteredVolume:
    def test_every_slice_is_what_the_chain_makes_of_it(self, make_scan, source_voxels, tmp_path_factory):
        make_scan()
        c = sf.clean_chain(chain(("median", {"size": 3}), ("gaussian", {"sigma": 1.5})))
        out_dir = settings.VOLUMES_DIR / "copy-a"
        result = filter_volume.run_filter(settings.VOLUMES_DIR / "scan-a", 0, c, out_dir=out_dir, scratch_dir=settings.DATA_DIR.parent / "scratch-a", threads=2)
        assert result["dimensions"] == [W, H, D] and result["max_lod"] == 0 and result["bytes"] > 0
        got = slices_of("copy-a")
        want = expected(source_voxels[1], chain(("median", {"size": 3}), ("gaussian", {"sigma": 1.5})))
        assert got.shape == want.shape and np.array_equal(got, want)
        assert not (settings.DATA_DIR.parent / "scratch-a").exists()          # the raw working copy is gone
        meta = json.loads((out_dir / "volume.json").read_text())
        assert meta["voxelSpacing"] == [10.0, 10.0, 20.0] and meta["unit"] == "um"

    def test_a_coarser_level_makes_a_smaller_volume_with_larger_voxels(self, make_scan, source_voxels):
        make_scan()
        c = sf.clean_chain(chain(("gaussian", {"sigma": 2})))
        out_dir = settings.VOLUMES_DIR / "copy-l1"
        filter_volume.run_filter(settings.VOLUMES_DIR / "scan-a", 1, c, out_dir=out_dir, scratch_dir=settings.DATA_DIR.parent / "scratch-b", threads=2)
        coarse = slices_of("scan-a", 1)
        got = slices_of("copy-l1")
        assert got.shape == coarse.shape and (coarse.shape[2], coarse.shape[1], coarse.shape[0]) != (W, H, D)
        assert json.loads((out_dir / "volume.json").read_text())["voxelSpacing"] == [20.0, 20.0, 40.0]
        # sizes in the chain are in finest voxels: sigma 2 at a level of half the resolution is sigma 1 texel
        want = np.stack([sf.to_dtype(sf.apply_steps(s.astype(np.float32), [{"id": "gaussian", "sigma": 1.0}]), np.uint16) for s in coarse])
        assert np.array_equal(got, want)

    def test_a_slab_reaches_over_the_border_between_two_brick_layers(self, make_scan, source_voxels):
        make_scan()
        c = sf.clean_chain(chain(thickness=5, mode="average"))
        out_dir = settings.VOLUMES_DIR / "copy-slab"
        filter_volume.run_filter(settings.VOLUMES_DIR / "scan-a", 0, c, out_dir=out_dir, scratch_dir=settings.DATA_DIR.parent / "scratch-c", threads=2)
        got = slices_of("copy-slab")
        vox = source_voxels[1].astype(np.float64)
        for z in (0, 1, 61, 62, 63, 64, 65, D - 2, D - 1):    # the ends (thinner slab) and both sides of z = 64
            lo, hi = max(0, z - 2), min(D, z + 3)
            want = sf.to_dtype(vox[lo:hi].mean(axis=0).astype(np.float32), np.uint16)
            assert np.array_equal(got[z], want), z

    def test_the_guard_stops_a_copy_that_outgrows_its_estimate_or_a_disk_that_fills(self, monkeypatch):
        folder = settings.DATA_DIR.parent / "guarded"
        folder.mkdir(exist_ok=True)
        (folder / "big.bin").write_bytes(b"\0" * (4 * 1024 ** 2))
        monkeypatch.setattr(settings, "FILTER_MIN_FREE_GB", 0)
        monkeypatch.setattr(filter_budget, "GUARD_SLACK", 1024)
        with pytest.raises(processing.TaskError, match="grew far beyond"):
            filter_budget.make_guard(folder, 1024)()
        filter_budget.make_guard(folder, 4 * 1024 ** 2)()          # within its estimate: fine
        monkeypatch.setattr(settings, "FILTER_MIN_FREE_GB", 20)
        monkeypatch.setattr(filter_budget.shutil, "disk_usage", lambda _p: shutil._ntuple_diskusage(100 * 1024 ** 3, 95 * 1024 ** 3, 5 * 1024 ** 3))
        with pytest.raises(processing.TaskError, match="nearly full"):
            filter_budget.make_guard(folder, 4 * 1024 ** 2)()

    def test_estimates_never_exceed_the_raw_pyramid_and_scratch_covers_the_raw_level(self, make_scan):
        make_scan()
        plan = filter_volume.plan_levels(settings.VOLUMES_DIR / "scan-a")
        assert [p["level"] for p in plan] == [0, 1]
        assert plan[0]["scratch_bytes"] >= W * H * D * 2 and plan[1]["scratch_bytes"] < plan[0]["scratch_bytes"] / 4
        assert 0 < plan[1]["estimated_bytes"] < plan[0]["estimated_bytes"]
        assert plan[0]["estimated_bytes"] <= (W * H * D * 2 * 1.2) * 1.2 + 4 * 1024 ** 2


class TestWho:
    def test_the_options_say_whether_this_person_may_make_a_copy(self, client, make_scan, editor, reader, auth, db, make_project):
        project = make_project("proj-a")
        volume = make_scan(project=project)
        db.add(ProjectAccess(project_id=project.id, user_id=reader.id))
        db.commit()
        as_reader = client.get(f"/api/processing/filter-volume/{volume.id}", headers=auth(reader)).json()
        assert as_reader["can_process"] is False and not any(l["allowed"] for l in as_reader["levels"])
        as_editor = client.get(f"/api/processing/filter-volume/{volume.id}", headers=auth(editor)).json()
        assert as_editor["can_process"] is True and as_editor["levels"][0]["allowed"] and as_editor["data_type"] == "uint16"
        assert as_editor["quota"]["user_limit"] is None and as_editor["quota"]["max_single"] is None   # editors are not held to the reader budget

    def test_a_reader_cannot_without_the_grant_and_can_with_it(self, client, make_scan, editor, reader, auth, db, make_project):
        project = make_project("proj-a")
        volume = make_scan(project=project)
        db.add(ProjectAccess(project_id=project.id, user_id=reader.id))
        db.commit()
        assert ask(client, auth(reader), volume, chain(("gaussian", {"sigma": 1}))).status_code == 403
        assert client.patch(f"/api/projects/{project.id}/access/{reader.id}", json={"can_process": True}, headers=auth(editor)).status_code == 200
        assert client.patch(f"/api/projects/{project.id}/access/{reader.id}", json={"can_process": True}, headers=auth(reader)).status_code == 403
        task = ask(client, auth(reader), volume, chain(("gaussian", {"sigma": 1}))).json()
        task = client.get(f"/api/processing/tasks/{task['id']}", headers=auth(reader)).json()
        assert task["status"] == "ready", task["status_log"]
        # the grant is what lets them; taking the project away takes it away
        client.delete(f"/api/projects/{project.id}/access/{reader.id}", headers=auth(editor))
        assert ask(client, auth(reader), volume, chain(("gaussian", {"sigma": 2}))).status_code in (403, 404)

    def test_the_grant_is_listed_and_can_be_given_with_the_access(self, client, make_scan, editor, reader, reader2, auth, make_project):
        project = make_project("proj-a")
        client.post(f"/api/projects/{project.id}/access", json={"user_id": reader.id, "can_process": True}, headers=auth(editor))
        client.post(f"/api/projects/{project.id}/access", json={"user_id": reader2.id}, headers=auth(editor))
        rows = {r["username"]: r["can_process"] for r in client.get(f"/api/projects/{project.id}/access", headers=auth(editor)).json()}
        assert rows == {reader.username: True, reader2.username: False}
        client.post(f"/api/projects/{project.id}/access", json={"user_id": reader2.id, "can_process": True}, headers=auth(editor))  # an existing grant is changed
        assert {r["username"]: r["can_process"] for r in client.get(f"/api/projects/{project.id}/access", headers=auth(editor)).json()}[reader2.username] is True
        assert client.patch(f"/api/projects/{project.id}/access/99999", json={"can_process": True}, headers=auth(editor)).status_code == 404

    def test_a_reader_cannot_reach_a_volume_outside_their_projects(self, client, make_scan, reader, auth):
        volume = make_scan()
        assert ask(client, auth(reader), volume, chain(("gaussian", {"sigma": 1}))).status_code == 404


class TestMakingACopy:
    def test_the_copy_is_a_new_ready_volume_in_the_same_project(self, client, make_scan, editor, auth, db, make_project):
        project = make_project("proj-a")
        volume = make_scan(project=project, tags="ct,wheel")
        task = ask(client, auth(editor), volume, chain(("median", {"size": 3}), ("gaussian", {"sigma": 1.2})), window={"center": 30000, "width": 40000})
        assert task.status_code == 200, task.text
        task = client.get(f"/api/processing/tasks/{task.json()['id']}", headers=auth(editor)).json()
        assert task["status"] == "ready", task["status_log"]
        assert task["progress_done"] == task["progress_total"] and task["expires_at"] is None
        assert task["result_bytes"] > 0 and task["params"]["filters"] == ["median", "gaussian"]
        copy = db.get(Volume, task["volume_id"])
        db.refresh(copy)
        assert copy.title == "Scan A_(median, gaussian)" and copy.project_id == project.id and copy.tags == "ct,wheel"
        assert copy.status == AssetStatus.ready and copy.derived_from_id == volume.id and copy.num_lod_levels == 0
        got = client.get(f"/api/volumes/{copy.id}", headers=auth(editor)).json()
        assert got["derived_from_id"] == volume.id and got["derived_from_title"] == "Scan A" and got["derived_filters"] == ["median", "gaussian"]
        assert got["project_id"] == project.id

    def test_the_person_may_choose_the_name_and_the_level(self, client, make_scan, editor, auth, db):
        volume = make_scan()
        task = ask(client, auth(editor), volume, chain(("gaussian", {"sigma": 2})), level=1, title="Smoothed, coarse").json()
        task = client.get(f"/api/processing/tasks/{task['id']}", headers=auth(editor)).json()
        assert task["status"] == "ready" and task["volume_title"] == "Smoothed, coarse"
        assert db.get(Volume, task["volume_id"]).slug.startswith("smoothed-coarse")
        assert task["params"]["level"] == 1

    def test_asking_again_for_the_same_copy_returns_it(self, client, make_scan, editor, auth, db):
        volume = make_scan()
        c = chain(("gaussian", {"sigma": 1.5}))
        first = ask(client, auth(editor), volume, c).json()
        again = ask(client, auth(editor), volume, c).json()
        assert again["id"] == first["id"] and len(db.exec(select(Volume).where(Volume.derived_from_id == volume.id)).all()) == 1
        assert ask(client, auth(editor), volume, chain(("gaussian", {"sigma": 2}))).json()["id"] != first["id"]

    def test_bad_requests(self, client, make_scan, editor, auth):
        volume = make_scan()
        assert ask(client, auth(editor), volume, chain(("nonsense", {}))).status_code == 422
        assert ask(client, auth(editor), volume, {"items": "x"}).status_code == 422
        assert ask(client, auth(editor), volume, chain(("sharpen", {"strength": 0}))).status_code == 400    # changes nothing
        assert ask(client, auth(editor), volume, chain(("gaussian", {"sigma": 1})), level=7).status_code == 400
        assert ask(client, auth(editor), volume, chain(("gaussian", {"sigma": 1})), window={"center": 1, "width": 0}).status_code == 422

    def test_a_failed_copy_keeps_its_row_but_not_its_files(self, client, make_scan, editor, auth, db, monkeypatch):
        volume = make_scan()
        real_run = filter_volume.run_filter
        monkeypatch.setattr(filter_volume, "run_filter", lambda *a, **k: (_ for _ in ()).throw(processing.TaskError("boom")))
        task = ask(client, auth(editor), volume, chain(("gaussian", {"sigma": 1}))).json()
        task = client.get(f"/api/processing/tasks/{task['id']}", headers=auth(editor)).json()
        assert task["status"] == "failed"
        copy = db.get(Volume, task["volume_id"])
        db.refresh(copy)
        assert copy.status == AssetStatus.failed and "boom" in copy.status_log
        assert list((settings.VOLUMES_DIR / copy.slug).iterdir()) == []
        # and the same copy may be asked for again
        monkeypatch.setattr(filter_volume, "run_filter", real_run)
        assert ask(client, auth(editor), volume, chain(("gaussian", {"sigma": 1}))).status_code == 200

    def test_deleting_the_source_while_waiting_fails_the_copy_not_the_server(self, client, make_scan, editor, auth, db, monkeypatch):
        volume = make_scan()
        real_run_task = processing.run_task
        monkeypatch.setattr(processing, "run_task", lambda _id: None)   # the job does not run yet
        task = ask(client, auth(editor), volume, chain(("gaussian", {"sigma": 1}))).json()
        assert task["status"] == "queued"
        client.delete(f"/api/volumes/{volume.id}", headers=auth(editor))
        real_run_task(task["id"])
        row = db.get(ProcessingTask, task["id"])
        db.refresh(row)
        assert row.status == TaskStatus.failed and "gone" in row.status_log


class TestKeepingTheDiskFromFillingUp:
    def test_a_reader_has_a_budget_and_a_single_copy_cap(self, client, make_scan, editor, reader, auth, db, make_project, monkeypatch):
        project = make_project("proj-a")
        volume = make_scan(project=project)
        db.add(ProjectAccess(project_id=project.id, user_id=reader.id, can_process=True))
        db.commit()
        plan = filter_volume.plan_levels(settings.VOLUMES_DIR / "scan-a", size_factor=settings.FILTER_SIZE_FACTOR)
        c = chain(("gaussian", {"sigma": 1}))
        monkeypatch.setattr(settings, "FILTER_MAX_GB", (plan[0]["estimated_bytes"] - 1) / 1024 ** 3)
        assert ask(client, auth(reader), volume, c).status_code == 413
        assert ask(client, auth(editor), volume, c).status_code == 200            # editors are not held to the cap
        monkeypatch.setattr(settings, "FILTER_MAX_GB", 0)
        monkeypatch.setattr(settings, "FILTER_USER_QUOTA_GB", plan[0]["estimated_bytes"] * 1.5 / 1024 ** 3)
        assert ask(client, auth(reader), volume, chain(("gaussian", {"sigma": 2}))).status_code == 200
        second = ask(client, auth(reader), volume, chain(("gaussian", {"sigma": 3})))
        assert second.status_code == 507 and "Delete a copy you made" in second.json()["detail"]
        opts = client.get(f"/api/processing/filter-volume/{volume.id}", headers=auth(reader)).json()
        assert opts["quota"]["user_used"] > 0 and not opts["levels"][0]["allowed"] and opts["levels"][1]["allowed"]

    def test_deleting_a_copy_frees_the_budget_and_only_the_creator_may(self, client, make_scan, editor, reader, reader2, auth, db, make_project, monkeypatch):
        project = make_project("proj-a")
        volume = make_scan(project=project)
        for u in (reader, reader2):
            db.add(ProjectAccess(project_id=project.id, user_id=u.id, can_process=True))
        db.commit()
        level1 = filter_volume.plan_levels(settings.VOLUMES_DIR / "scan-a", size_factor=settings.FILTER_SIZE_FACTOR)[1]["estimated_bytes"]
        monkeypatch.setattr(settings, "FILTER_USER_QUOTA_GB", level1 * 2 / 1024 ** 3)
        task = ask(client, auth(reader), volume, chain(("gaussian", {"sigma": 1})), level=1).json()
        copy_id = task["volume_id"]
        assert client.delete(f"/api/volumes/{copy_id}", headers=auth(reader2)).status_code == 403
        assert client.delete(f"/api/volumes/{volume.id}", headers=auth(reader)).status_code == 403   # an uploaded volume is not theirs to delete
        listed = {v["id"]: v for v in client.get("/api/volumes", headers=auth(reader)).json()}
        assert listed[copy_id]["can_delete"] is True and listed[volume.id]["can_delete"] is False
        assert client.delete(f"/api/volumes/{copy_id}", headers=auth(reader)).status_code == 200
        assert db.get(Volume, copy_id) is None and not (settings.VOLUMES_DIR / task["volume_slug"]).exists()

    def test_the_floor_of_free_space_holds_for_editors_too(self, client, make_scan, editor, auth, monkeypatch):
        volume = make_scan()
        monkeypatch.setattr(settings, "FILTER_MIN_FREE_GB", 20)
        monkeypatch.setattr(filter_budget.shutil, "disk_usage", lambda _p: shutil._ntuple_diskusage(100 * 1024 ** 3, 100 * 1024 ** 3 - 10 * 1024 ** 2, 10 * 1024 ** 2))
        r = ask(client, auth(editor), volume, chain(("gaussian", {"sigma": 1})))
        assert r.status_code == 507 and "not enough free disk space" in r.json()["detail"]

    def test_a_queued_copy_reserves_its_room_so_two_requests_cannot_share_it(self, client, make_scan, editor, auth, db, monkeypatch):
        volume = make_scan()
        monkeypatch.setattr(processing, "run_task", lambda _id: None)    # stays queued
        plan = filter_volume.plan_levels(settings.VOLUMES_DIR / "scan-a", size_factor=settings.FILTER_SIZE_FACTOR)[0]
        free = 3 * (plan["estimated_bytes"] + plan["scratch_bytes"])
        monkeypatch.setattr(settings, "FILTER_MIN_FREE_GB", 0.0001)
        reserve = int(0.0001 * 1024 ** 3)
        monkeypatch.setattr(filter_budget.shutil, "disk_usage", lambda _p: shutil._ntuple_diskusage(free * 10, 0, free + reserve))
        # (the data and processing folders of the tests share one disk, so a copy needs its data and its working space)
        statuses = [ask(client, auth(editor), volume, chain(("gaussian", {"sigma": s}))).status_code for s in (1, 2, 3, 4)]
        assert statuses[0] == 200 and 507 in statuses

    def test_the_number_of_copies_at_once_is_limited(self, client, make_scan, editor, auth, monkeypatch):
        volume = make_scan()
        monkeypatch.setattr(processing, "run_task", lambda _id: None)
        monkeypatch.setattr(settings, "FILTER_MAX_ACTIVE", 1)
        assert ask(client, auth(editor), volume, chain(("gaussian", {"sigma": 1}))).status_code == 200
        r = ask(client, auth(editor), volume, chain(("gaussian", {"sigma": 2})))
        assert r.status_code == 429

    def test_stopping_an_unfinished_copy_deletes_it_and_a_finished_one_stays(self, client, make_scan, editor, auth, db, monkeypatch):
        volume = make_scan()
        real_run_task = processing.run_task
        monkeypatch.setattr(processing, "run_task", lambda _id: None)
        waiting = ask(client, auth(editor), volume, chain(("gaussian", {"sigma": 1}))).json()
        assert client.delete(f"/api/processing/tasks/{waiting['id']}", headers=auth(editor)).status_code == 200
        assert db.get(Volume, waiting["volume_id"]) is None and not (settings.VOLUMES_DIR / waiting["volume_slug"]).exists()
        monkeypatch.setattr(processing, "run_task", real_run_task)
        done = ask(client, auth(editor), volume, chain(("gaussian", {"sigma": 2}))).json()
        assert client.delete(f"/api/processing/tasks/{done['id']}", headers=auth(editor)).status_code == 200
        db.expire_all()
        assert db.get(Volume, done["volume_id"]).status == AssetStatus.ready      # the line of the list went, the volume stays


class TestOldDatabases:
    def test_the_columns_of_filtered_datasets_and_of_the_grant_are_added(self, tmp_path):
        from sqlalchemy import create_engine
        from app import database
        engine = create_engine(f"sqlite:///{tmp_path / 'old.db'}")
        with engine.begin() as conn:
            conn.exec_driver_sql("CREATE TABLE volume (id INTEGER PRIMARY KEY, slug TEXT)")
            conn.exec_driver_sql("CREATE TABLE projectaccess (id INTEGER PRIMARY KEY, project_id INTEGER, user_id INTEGER)")
            conn.exec_driver_sql("INSERT INTO projectaccess (project_id, user_id) VALUES (1, 2)")
            conn.exec_driver_sql("INSERT INTO volume (slug) VALUES ('legacy')")
        real = database.engine
        database.engine = engine
        try:
            database._add_missing_columns()
        finally:
            database.engine = real
        with engine.connect() as conn:
            assert tuple(conn.exec_driver_sql("SELECT can_process FROM projectaccess").one()) == (0,)   # nobody gets the permission by an upgrade
            assert tuple(conn.exec_driver_sql("SELECT derived_from_id, derived_spec FROM volume").one()) == (None, "")


class TestARegionAndTheClock:
    def test_only_the_region_is_filtered_and_kept(self, make_scan, source_voxels):
        make_scan()
        c = sf.clean_chain(chain(("median", {"size": 3}), thickness=3, mode="average"))
        region = filter_volume.clean_region({"x0": 10, "x1": 60, "y0": 5, "y1": 40, "z0": 60, "z1": 68}, (W, H, D))   # reaches over the brick border at 64
        out_dir = settings.VOLUMES_DIR / "copy-region"
        result = filter_volume.run_filter(settings.VOLUMES_DIR / "scan-a", 0, c, out_dir=out_dir, scratch_dir=settings.DATA_DIR.parent / "scratch-r", region=region, threads=2)
        assert result["dimensions"] == [50, 35, 8]
        got = slices_of("copy-region")
        full = expected(source_voxels[1], chain(("median", {"size": 3}), thickness=3, mode="average"))   # (the slab is not in `expected`)
        vox = source_voxels[1].astype(np.float32)
        for k, z in enumerate(range(60, 68)):
            lo, hi = max(0, z - 1), min(D, z + 2)
            base = vox[lo:hi].mean(axis=0, dtype=np.float64).astype(np.float32)
            want = sf.to_dtype(sf.apply_steps(base, [{"id": "median", "radius": 1}]), np.uint16)[5:40, 10:60]
            assert np.array_equal(got[k], want), z

    def test_a_region_is_clamped_and_must_not_be_empty(self):
        assert filter_volume.clean_region(None, (W, H, D)) == (0, W, 0, H, 0, D)
        assert filter_volume.clean_region({"x0": -5, "x1": 9999, "z0": 10}, (W, H, D)) == (0, W, 0, H, 10, D)
        for bad in ({"z0": 40, "z1": 40}, {"x0": 80, "x1": 10}, {"y0": "a"}):
            with pytest.raises(ValueError):
                filter_volume.clean_region(bad, (W, H, D))
        assert filter_volume.region_fraction((0, W, 0, H, 0, D // 2), (W, H, D)) == pytest.approx(0.5)

    def test_a_stop_is_noticed_while_a_layer_is_being_filtered(self, make_scan, monkeypatch):
        import time
        make_scan()
        real = sf.apply_steps
        monkeypatch.setattr(sf, "apply_steps", lambda img, steps: (time.sleep(0.25), real(img, steps))[1])   # slices that take their time
        calls = []

        def progress(done, total):
            calls.append(done)
            if len(calls) == 2:
                raise processing.TaskCancelled()

        started = time.monotonic()
        with pytest.raises(processing.TaskCancelled):
            filter_volume.run_filter(settings.VOLUMES_DIR / "scan-a", 0, sf.clean_chain(chain(("gaussian", {"sigma": 1}))), out_dir=settings.VOLUMES_DIR / "copy-stop",
                                     scratch_dir=settings.DATA_DIR.parent / "scratch-s", threads=1, progress=progress)
        assert calls[-1] < 64 and time.monotonic() - started < 10      # not after the layer's 64 slices (16 s)
        assert not (settings.DATA_DIR.parent / "scratch-s").exists()

    def test_the_estimate_times_a_sample_and_scales_it(self, make_scan):
        make_scan()
        fast = filter_volume.estimate_seconds(settings.VOLUMES_DIR / "scan-a", 0, sf.clean_chain(chain(("gaussian", {"sigma": 1}))), threads=2)
        slow = filter_volume.estimate_seconds(settings.VOLUMES_DIR / "scan-a", 0, sf.clean_chain(chain(("bilateral", {"advanced": True, "radius": 6, "range": 5}))), threads=2)
        half = filter_volume.estimate_seconds(settings.VOLUMES_DIR / "scan-a", 0, sf.clean_chain(chain(("gaussian", {"sigma": 1}))), region=(0, W, 0, H, 0, D // 2), threads=2)
        assert fast["slices"] == D and half["slices"] == D // 2 and fast["seconds"] > 0
        assert slow["seconds_per_slice"] > fast["seconds_per_slice"]

    def test_a_reader_is_refused_a_copy_that_would_take_too_long_and_the_editor_is_not(self, client, make_scan, editor, reader, auth, db, make_project, monkeypatch):
        project = make_project("proj-a")
        volume = make_scan(project=project)
        db.add(ProjectAccess(project_id=project.id, user_id=reader.id, can_process=True))
        db.commit()
        monkeypatch.setattr(settings, "FILTER_MAX_MINUTES", 0.00001)       # 0.6 ms
        c = chain(("bilateral", {"advanced": True, "radius": 4, "range": 5}))
        r = ask(client, auth(reader), volume, c)
        assert r.status_code == 413 and "may take at most" in r.json()["detail"]
        est = client.post(f"/api/processing/filter-volume/{volume.id}/estimate", json={"chain": c, "level": 0}, headers=auth(reader)).json()
        assert est["allowed"] is False and est["limit_seconds"] and est["slices"] == D and est["estimated_bytes"] > 0
        est = client.post(f"/api/processing/filter-volume/{volume.id}/estimate", json={"chain": c, "level": 0}, headers=auth(editor)).json()
        assert est["allowed"] is True and est["limit_seconds"] is None
        assert client.post(f"/api/processing/filter-volume/{volume.id}/estimate", json={"chain": c, "level": 0, "region": {"z0": 50, "z1": 50}}, headers=auth(editor)).status_code == 422

    def test_a_region_request_makes_a_smaller_dataset_and_is_a_different_copy(self, client, make_scan, editor, auth, db):
        volume = make_scan()
        c = chain(("gaussian", {"sigma": 1}))
        whole = ask(client, auth(editor), volume, c).json()
        part = ask(client, auth(editor), volume, c, region={"z0": 10, "z1": 30, "x0": 0, "x1": 50}).json()
        assert part["id"] != whole["id"]
        part = client.get(f"/api/processing/tasks/{part['id']}", headers=auth(editor)).json()
        assert part["status"] == "ready" and part["progress_total"] == 40
        assert part["params"]["estimated_bytes"] < client.get(f"/api/processing/tasks/{whole['id']}", headers=auth(editor)).json()["params"]["estimated_bytes"]
        again = ask(client, auth(editor), volume, c, region={"z0": 10, "z1": 30, "x0": 0, "x1": 50}).json()
        assert again["id"] == part["id"]
        assert slices_of(part["volume_slug"]).shape == (20, H, 50)


class TestWhatCopiesTake:
    def test_the_editors_see_every_copy_with_its_owner_and_size(self, client, make_scan, editor, reader, auth, db, make_project):
        project = make_project("proj-a")
        volume = make_scan(project=project)
        db.add(ProjectAccess(project_id=project.id, user_id=reader.id, can_process=True))
        db.commit()
        ask(client, auth(reader), volume, chain(("gaussian", {"sigma": 1})))
        ask(client, auth(editor), volume, chain(("gaussian", {"sigma": 2})))
        assert client.get("/api/processing/filter-usage", headers=auth(reader)).status_code == 403
        usage = client.get("/api/processing/filter-usage", headers=auth(editor)).json()
        assert len(usage["copies"]) == 2 and usage["total_used"] == sum(c["bytes"] for c in usage["copies"]) > 0
        by_name = {u["name"]: u for u in usage["users"]}
        assert by_name[reader.username]["count"] == 1 and by_name[reader.username]["limit"] == int(settings.FILTER_USER_QUOTA_GB * 1024 ** 3)
        assert by_name[editor.username]["limit"] is None
        assert usage["projects"][0]["count"] == 2 and usage["copies"][0]["source_title"] == "Scan A"

    def test_old_copies_of_readers_expire_unless_pinned_and_editors_copies_never_do(self, client, make_scan, editor, reader, auth, db, make_project, monkeypatch):
        from datetime import timedelta
        from app.models import AuditEvent
        project = make_project("proj-a")
        volume = make_scan(project=project)
        db.add(ProjectAccess(project_id=project.id, user_id=reader.id, can_process=True))
        db.commit()
        ids = {n: ask(client, auth(u), volume, chain(("gaussian", {"sigma": s}))).json()["volume_id"] for n, u, s in (("old", reader, 1), ("pinned", reader, 2), ("editor", editor, 3))}
        assert filter_budget.expire_copies(db) == 0                         # no time limit set
        monkeypatch.setattr(settings, "FILTER_TTL_DAYS", 30)
        for vid in ids.values():
            v = db.get(Volume, vid)
            v.created_at = v.created_at - timedelta(days=40)
            db.add(v)
        db.commit()
        assert client.patch(f"/api/processing/filter-copies/{ids['pinned']}", json={"pinned": True}, headers=auth(reader)).status_code == 403
        assert client.patch(f"/api/processing/filter-copies/{ids['pinned']}", json={"pinned": True}, headers=auth(editor)).status_code == 200
        usage = {c["id"]: c for c in client.get("/api/processing/filter-usage", headers=auth(editor)).json()["copies"]}
        assert usage[ids["old"]]["expires_at"] is not None and usage[ids["pinned"]]["expires_at"] is None and usage[ids["editor"]]["expires_at"] is None
        old_slug = db.get(Volume, ids["old"]).slug
        assert (settings.VOLUMES_DIR / old_slug).exists()
        assert filter_budget.expire_copies(db) == 1
        db.expire_all()
        assert db.get(Volume, ids["old"]) is None and not (settings.VOLUMES_DIR / old_slug).exists()
        assert db.get(Volume, ids["pinned"]) is not None and db.get(Volume, ids["editor"]) is not None
        events = [e for e in db.exec(select(AuditEvent)).all() if e.action == "volume.expire"]
        assert len(events) == 1 and events[0].target_id == ids["old"]


def test_volume_json_file_names_cannot_leave_the_volume_folder(tmp_path):
    """binFile / indexFile in volume.json are data: one pointing outside the volume's folder is refused, and a level is an int."""
    from app.helpers.slices import SliceError, VolumeSlicesKiln, file_in

    root = tmp_path / "vol"
    root.mkdir()
    (tmp_path / "outside.bin").write_bytes(b"x")
    assert file_in(root, "lod0.bin") == (root / "lod0.bin").absolute()
    assert file_in(root, "sub/lod0.bin") == (root / "sub" / "lod0.bin").absolute()
    for bad in ("../outside.bin", "..", "", str(tmp_path / "outside.bin")):
        with pytest.raises(SliceError):
            file_in(root, bad)

    level = {"lod": 0, "dimensions": [4, 4, 4], "bricks": [1, 1, 1], "binFile": "../outside.bin", "indexFile": "lod0_index.json"}
    (root / "volume.json").write_text(json.dumps({"brickSize": 64, "format": "uint8", "levels": [level]}), encoding="utf-8")
    with pytest.raises(SliceError, match="Invalid file name"):
        VolumeSlicesKiln(root, 0)
    for bad_level in ("0", 0.0, True, "../x"):
        with pytest.raises(SliceError, match="integer"):
            VolumeSlicesKiln(root, bad_level)
