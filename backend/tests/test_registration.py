"""Automatic registration of a comparison: the maths on arrays, reading a volume, and the task behind the API."""
import json
import math
import shutil

import numpy as np
import pytest
from scipy import ndimage

from app import processing, registration
from app.config import settings
from app.helpers.volume import decompose_tiff_stack
from app.models import AssetStatus, AuditEvent, Comparison, ProcessingTask, ProjectAccess, Volume
from app.registration import Image, register_images, rotation

SP_A = np.array([10.0, 10.0, 10.0])
SP_B = np.array([15.0, 15.0, 15.0])
DIMS_A = (64, 72, 72)            # z, y, x
DIMS_B = np.array([56, 56, 48])  # x, y, z
AXIS = np.array([0.3, 0.2, 1.0]) / np.linalg.norm([0.3, 0.2, 1.0])


def phantom():
    rng = np.random.default_rng(3)
    d, h, w = DIMS_A
    z, y, x = np.mgrid[0:d, 0:h, 0:w]
    a = np.zeros(DIMS_A, np.float32)
    for _ in range(12):
        cz, cy, cx = rng.uniform([10, 12, 12], [d - 10, h - 12, w - 12])
        r = rng.uniform(4, 9)
        a += rng.uniform(60, 200) * (((z - cz) ** 2 + (y - cy) ** 2 + (x - cx) ** 2) < r * r)
    a += 30 * (((y - h / 2) ** 2 + (x - w / 2) ** 2) < (w / 2 - 3) ** 2)
    return np.clip(a + rng.normal(0, 5, a.shape), 0, 255).astype(np.float32)


def truth():
    """A -> B, micrometres: turned 20 degrees about AXIS, shifted."""
    R = rotation(20 * AXIS)
    c_a = np.array(DIMS_A[::-1]) * SP_A / 2
    t = DIMS_B * SP_B / 2 + np.array([20.0, -30.0, 10.0]) - R @ c_a
    return R, t, c_a


def make_b(a):
    """B: A seen through the true transform, sampled on B's coarser grid."""
    R, t, _ = truth()
    zb, yb, xb = np.mgrid[0:DIMS_B[2], 0:DIMS_B[1], 0:DIMS_B[0]]
    q = np.stack([(xb + .5) * SP_B[0], (yb + .5) * SP_B[1], (zb + .5) * SP_B[2]], -1).reshape(-1, 3)
    p = (q - t) @ R                       # R^T (q - t): the point of A
    ia = p / SP_A - 0.5
    return ndimage.map_coordinates(a, ia[:, ::-1].T, order=1, cval=0).reshape(zb.shape).astype(np.float32)


def off_start(turn=(0, 3, 6), shift=(40, 25, -30)):
    """The true transform, wrong by a turn about A's centre and a shift (what a rough hand alignment leaves)."""
    R, t, c_a = truth()
    M = rotation(turn) @ R
    return {"matrix": M.ravel().tolist(), "translation": (R @ c_a + t - M @ c_a + np.array(shift)).tolist()}


def errors(result):
    """(degrees, micrometres at A's centre) between a result and the truth."""
    R, t, c_a = truth()
    M = np.array(result["matrix"]).reshape(3, 3)
    tr = np.array(result["translation"])
    s = np.cbrt(np.linalg.det(M))
    angle = math.degrees(math.acos(max(-1.0, min(1.0, (np.trace((M / s) @ R.T) - 1) / 2))))
    return angle, float(np.linalg.norm(M @ c_a + tr - (R @ c_a + t)))


@pytest.fixture(scope="module")
def arrays():
    a = phantom()
    return a, make_b(a)


# ---------------------------------------------------------------------------------------------- the maths

class TestMaths:
    def test_rotation_is_a_rotation_by_the_angle(self):
        R = rotation([0, 0, 90])
        assert np.allclose(R @ [1, 0, 0], [0, 1, 0])
        assert np.allclose(rotation([0, 0, 0]), np.eye(3))
        R = rotation(37 * AXIS)
        assert np.allclose(R.T @ R, np.eye(3)) and np.isclose(np.linalg.det(R), 1)
        assert np.isclose(math.degrees(math.acos((np.trace(R) - 1) / 2)), 37)

    def test_similarity_measures(self):
        rng = np.random.default_rng(1)
        v = rng.normal(size=5000)
        assert registration.ncc(v, 3 * v + 2) == pytest.approx(1)
        assert registration.ncc(v, -v) == pytest.approx(-1)
        assert abs(registration.ncc(v, rng.normal(size=5000))) < 0.05
        assert registration.nmi(v, v) > registration.nmi(v, rng.normal(size=5000)) + 0.5

    @pytest.mark.parametrize("mode,metric", [("rigid", "ncc"), ("similarity", "ncc"), ("rigid", "mi")])
    def test_a_rough_alignment_is_refined(self, arrays, mode, metric):
        a, b = arrays
        start = off_start()
        assert errors(start)[0] > 6 and errors(start)[1] > 50
        seen = []
        result = register_images(Image(a, SP_A), Image(b, SP_B), start, mode=mode, metric=metric,
                                 progress=lambda done, total: seen.append((done, total)))
        angle, dist = errors(result)
        assert result["improved"] and result["after"] > result["before"]
        assert angle < 0.5 and dist < 5, (angle, dist)   # (B's voxels are 15 um)
        assert seen and seen[-1][0] == seen[-1][1] and all(d <= t for d, t in seen)
        if mode == "rigid":
            assert np.isclose(np.linalg.det(np.array(result["matrix"]).reshape(3, 3)), 1)
        assert result["turn_deg"] > 5 and result["shift_um"] > 10

    def test_a_large_shift_is_found(self, arrays):
        a, b = arrays
        result = register_images(Image(a, SP_A), Image(b, SP_B), off_start(turn=(0, 0, 4), shift=(110, -80, 60)), mode="rigid")
        assert errors(result)[0] < 0.5 and errors(result)[1] < 5

    def test_a_start_that_misses_b_is_kept(self, arrays):
        a, b = arrays
        start = {"matrix": np.eye(3).ravel().tolist(), "translation": [1e5, 0, 0]}   # B is nowhere near
        result = register_images(Image(a, SP_A), Image(b, SP_B), start, mode="rigid")
        assert not result["improved"] and result["matrix"] == start["matrix"] and result["translation"] == start["translation"]

    def test_cancelling_stops_it(self, arrays):
        a, b = arrays

        def stop(done, total):
            if done > 20:
                raise processing.TaskCancelled()
        with pytest.raises(processing.TaskCancelled):
            register_images(Image(a, SP_A), Image(b, SP_B), off_start(), progress=stop)

    def test_bad_options(self, arrays):
        a, b = arrays
        with pytest.raises(registration.RegistrationError, match="metric"):
            register_images(Image(a, SP_A), Image(b, SP_B), off_start(), metric="psnr")
        with pytest.raises(registration.RegistrationError, match="mode"):
            register_images(Image(a, SP_A), Image(b, SP_B), off_start(), mode="affine")


# --------------------------------------------------------------------------------------- volumes on disk

@pytest.fixture(scope="module")
def stores(arrays):
    """The phantom pair packed as volumes (A in micrometres, B in millimetres: the frames still agree). Kept outside
    the shared pytest temp folder, which other tests clear."""
    root = settings.DATA_DIR.parent / "registration-stores"
    shutil.rmtree(root, ignore_errors=True)
    (root / "tmp").mkdir(parents=True)
    a, b = arrays
    out = {}
    for name, arr, spacing, unit in (("a", a, SP_A, "um"), ("b", b, SP_B / 1000, "mm")):
        decompose_tiff_stack(None, root / name, spacing=tuple(spacing), max_lod=1, log=lambda _m: None,
                             source=np.clip(arr, 0, 255).astype(np.uint8), scratch_dir=root / "tmp")
        meta = json.loads((root / name / "volume.json").read_text())
        meta["unit"] = unit
        (root / name / "volume.json").write_text(json.dumps(meta))
        out[name] = root / name
    return out


class TestReading:
    def test_the_finest_level_that_fits_is_read(self, stores):
        img, level = registration.read_volume(stores["b"], 10 ** 6)
        assert level == 0 and img.data.shape == tuple(DIMS_B[::-1])
        assert np.allclose(img.spacing, SP_B)                   # (millimetres -> micrometres)
        img1, level1 = registration.read_volume(stores["b"], 30_000)
        assert level1 == 1 and np.allclose(np.array(img1.data.shape[::-1]) * img1.spacing, DIMS_B * SP_B)

    def test_reading_and_registering_volumes(self, stores):
        result = registration.register(stores["a"], stores["b"], off_start(), mode="rigid", quality="fast")
        assert result["levels"] == {"a": 0, "b": 0}
        assert errors(result)[0] < 0.6 and errors(result)[1] < 6

    def test_a_missing_volume(self, tmp_path):
        with pytest.raises(registration.RegistrationError, match="metadata"):
            registration.read_volume(tmp_path, 1000)


# ------------------------------------------------------------------------------------------------- the API

@pytest.fixture
def pair(db, make_project, stores):
    project = make_project("proj-r")
    vols = []
    for name, slug in (("a", "reg-a"), ("b", "reg-b")):
        shutil.copytree(stores[name], settings.VOLUMES_DIR / slug)
        v = Volume(slug=slug, title=f"Scan {name.upper()}", status=AssetStatus.ready, num_lod_levels=1, project_id=project.id)
        db.add(v)
        db.commit()
        db.refresh(v)
        vols.append(v)
    c = Comparison(project_id=project.id, volume_a_id=vols[0].id, volume_b_id=vols[1].id)
    db.add(c)
    db.commit()
    db.refresh(c)
    return project, vols[0], vols[1], c


def save(client, headers, c, transform):
    r = client.patch(f"/api/comparisons/{c.id}", json={"transform": transform}, headers=headers)
    assert r.status_code == 200, r.text


class TestApi:
    def test_registration_from_the_saved_alignment(self, client, editor, auth, pair, db):
        _p, a, b, c = pair
        save(client, auth(editor), c, {**off_start(), "mode": "rigid"})
        r = client.post(f"/api/comparisons/{c.id}/register", json={"quality": "fast"}, headers=auth(editor))
        assert r.status_code == 200, r.text
        task_id = r.json()["id"]
        # (no job queue in the tests: the task ran before the response came back)
        rows = client.get(f"/api/comparisons/{c.id}/registrations", headers=auth(editor)).json()
        assert [t["id"] for t in rows] == [task_id]
        task = rows[0]
        assert task["kind"] == "register_volumes" and task["status"] == "ready", task["status_log"]
        assert task["volume_id"] == b.id and task["expires_at"] is None
        assert task["params"]["comparison_id"] == c.id and task["params"]["mode"] == "rigid"
        result = task["params"]["result"]
        assert result["improved"] and errors(result)[0] < 0.6 and errors(result)[1] < 6
        assert any("Similarity (correlation)" in line for line in task["status_log"])
        # the saved alignment is left alone: the compare view offers the result
        saved = client.get(f"/api/comparisons/{c.id}", headers=auth(editor)).json()["transform"]
        assert saved["matrix"] == pytest.approx(off_start()["matrix"])
        assert db.query(AuditEvent).filter(AuditEvent.action == "comparison.register").count() == 1

    def test_a_start_from_the_browser(self, client, editor, auth, pair):
        _p, _a, _b, c = pair
        body = {"start": {**off_start(), "mode": "similarity"}, "metric": "mi"}
        task = client.post(f"/api/comparisons/{c.id}/register", json=body, headers=auth(editor)).json()
        task = client.get(f"/api/processing/tasks/{task['id']}", headers=auth(editor)).json()
        assert task["status"] == "ready", task["status_log"]
        assert task["params"]["metric"] == "mi" and task["params"]["result"]["improved"]

    def test_it_needs_a_start(self, client, editor, auth, pair):
        _p, _a, _b, c = pair
        r = client.post(f"/api/comparisons/{c.id}/register", json={}, headers=auth(editor))
        assert r.status_code == 409 and "roughly" in r.json()["detail"]
        r = client.post(f"/api/comparisons/{c.id}/register", json={"start": {"matrix": [1, 0, 0, 0, 1, 0, 0, 0, -1], "translation": [0, 0, 0]}}, headers=auth(editor))
        assert r.status_code == 422
        r = client.post(f"/api/comparisons/{c.id}/register", json={"start": {**off_start(), "mode": "similarity"}, "mode": "rigid"}, headers=auth(editor))
        assert r.status_code == 200   # (the start has no scale: a rigid registration may start from it)

    def test_who_may(self, client, reader, auth, pair, db, editor):
        project, _a, _b, c = pair
        r = client.post(f"/api/comparisons/{c.id}/register", json={"start": off_start()}, headers=auth(reader))
        assert r.status_code == 403
        save(client, auth(editor), c, off_start())
        task = client.post(f"/api/comparisons/{c.id}/register", json={}, headers=auth(editor)).json()
        # a reader sees the task only when they see the comparison (both volumes)
        assert client.get(f"/api/processing/tasks/{task['id']}", headers=auth(reader)).status_code == 404
        assert client.get(f"/api/comparisons/{c.id}/registrations", headers=auth(reader)).status_code == 404
        assert task["id"] not in [t["id"] for t in client.get("/api/processing/tasks", headers=auth(reader)).json()]
        db.add(ProjectAccess(project_id=project.id, user_id=reader.id))
        db.commit()
        assert client.get(f"/api/processing/tasks/{task['id']}", headers=auth(reader)).status_code == 200
        assert [t["id"] for t in client.get(f"/api/comparisons/{c.id}/registrations", headers=auth(reader)).json()] == [task["id"]]

    def test_a_running_one_is_returned_again(self, client, editor, auth, pair, db):
        _p, _a, b, c = pair
        running = ProcessingTask(kind=processing.KIND_REGISTER, volume_id=b.id, volume_slug=b.slug,
                                 params=json.dumps({"comparison_id": c.id}), status="running")
        db.add(running)
        db.commit()
        r = client.post(f"/api/comparisons/{c.id}/register", json={"start": off_start()}, headers=auth(editor))
        assert r.json()["id"] == running.id

    def test_a_deleted_comparison_fails_the_task(self, client, editor, auth, pair, db):
        _p, _a, b, c = pair
        task = ProcessingTask(kind=processing.KIND_REGISTER, volume_id=b.id, volume_slug=b.slug,
                              params=json.dumps({"comparison_id": c.id + 99, "start": off_start()}))
        db.add(task)
        db.commit()
        processing.run_task(task.id)
        db.refresh(task)
        assert task.status == "failed" and "comparison was deleted" in task.status_log
