"""Dual dataset comparison: pairing two volumes, saving a user-guided alignment, who sees what."""
import json
import math

import pytest
from sqlmodel import select

from app import comparisons
from app.models import AssetStatus, AuditEvent, Comparison, ProjectAccess, VolumeAccess


def rot_z(deg):
    c, s = math.cos(math.radians(deg)), math.sin(math.radians(deg))
    return [c, -s, 0.0, s, c, 0.0, 0.0, 0.0, 1.0]


@pytest.fixture
def pair(make_project, make_volume):
    project = make_project("proj-a")
    a = make_volume("scan-a", project=project, title="Scan A")
    b = make_volume("scan-b", project=project, title="Scan B")
    return project, a, b


def create(client, headers, a, b, expect=200, **extra):
    r = client.post("/api/comparisons", json={"volume_a_id": a.id, "volume_b_id": b.id, **extra}, headers=headers)
    assert r.status_code == expect, r.text
    return r.json()


# ------------------------------------------------------------------------------------------------- unit maths

class TestMaths:
    def test_unit_factor(self):
        assert comparisons.unit_factor("mm") == 1000
        assert comparisons.unit_factor("micrometer") == 1
        assert comparisons.unit_factor(None) == 1
        assert comparisons.unit_factor("parsec") == 1

    def test_residuals_of_an_exact_fit_are_zero(self):
        m = [2 * c for c in rot_z(30)]
        lms = [{"a": p, "b": None} for p in ([0, 0, 0], [10, 0, 0], [0, 10, 0], [3, 4, 5])]
        t = {"matrix": m, "translation": [1, 2, 3]}
        for lm in lms:
            lm["b"] = comparisons.apply(t, lm["a"])
        res, rms = comparisons.residuals({**t, "landmarks": lms})
        assert all(r < 1e-9 for r in res) and rms < 1e-9

    def test_residual_is_the_distance(self):
        res, rms = comparisons.residuals({"matrix": [1, 0, 0, 0, 1, 0, 0, 0, 1], "translation": [0, 0, 0],
                                          "landmarks": [{"a": [0, 0, 0], "b": [3, 4, 0]}, {"a": [1, 1, 1], "b": [1, 1, 1]}]})
        assert res == [5.0, 0.0] and rms == pytest.approx(math.sqrt(12.5))

    @pytest.mark.parametrize("matrix,why", [
        ([1, 0, 0, 0, 1, 0, 0, 0, -1], "mirror"),
        ([1, 0.2, 0, 0, 1, 0, 0, 0, 1], "rotation"),
        ([2, 0, 0, 0, 1, 0, 0, 0, 1], "rotation"),
        ([0, 0, 0, 0, 0, 0, 0, 0, 0], "scale"),
    ])
    def test_refuses_what_is_not_a_similarity(self, matrix, why):
        with pytest.raises(comparisons.TransformError, match=why):
            comparisons.clean_transform({"matrix": matrix, "translation": [0, 0, 0]})

    def test_rigid_has_no_scale(self):
        with pytest.raises(comparisons.TransformError, match="rigid"):
            comparisons.clean_transform({"matrix": [1.5 * c for c in rot_z(10)], "translation": [0, 0, 0], "mode": "rigid"})
        ok = comparisons.clean_transform({"matrix": rot_z(10), "translation": [0, 0, 0], "mode": "rigid"})
        assert ok["mode"] == "rigid"

    def test_landmarks_must_lie_in_the_volumes(self):
        ext = [100.0, 100.0, 100.0]
        with pytest.raises(comparisons.TransformError, match="outside volume B"):
            comparisons.clean_transform({"matrix": rot_z(0), "translation": [0, 0, 0],
                                         "landmarks": [{"a": [1, 1, 1], "b": [500, 1, 1]}]}, ext, ext)
        with pytest.raises(comparisons.TransformError, match="far outside"):
            comparisons.clean_transform({"matrix": rot_z(0), "translation": [1e6, 0, 0]}, ext, ext)
        with pytest.raises(comparisons.TransformError, match="finite"):
            comparisons.clean_transform({"matrix": rot_z(0), "translation": [float("nan"), 0, 0]})

    def test_physical_extent_reads_volume_json(self, tmp_path):
        (tmp_path / "volume.json").write_text(json.dumps({"originalDimensions": [10, 20, 30], "voxelSpacing": [0.5, 0.5, 2], "unit": "mm"}))
        assert comparisons.physical_extent(tmp_path) == [5000.0, 10000.0, 60000.0]
        assert comparisons.physical_extent(tmp_path / "missing") is None


# ------------------------------------------------------------------------------------------------- the API

class TestCreate:
    def test_editor_pairs_two_volumes(self, client, auth, editor, pair, db):
        project, a, b = pair
        body = create(client, auth(editor), a, b)
        assert body["volume_a"]["id"] == a.id and body["volume_b"]["id"] == b.id
        assert body["status"] == "draft" and body["transform"] is None and body["can_edit"] is True
        assert body["title"] == "Scan A ↔ Scan B" and body["project_id"] == project.id
        assert body["volume_a"]["extent_um"] == [128.0, 128.0, 128.0]
        assert db.exec(select(AuditEvent).where(AuditEvent.action == "comparison.create")).first() is not None
        # asked again: the same comparison
        assert create(client, auth(editor), a, b)["id"] == body["id"]

    def test_reader_may_not_create(self, client, auth, reader, pair, db):
        project, a, b = pair
        db.add(ProjectAccess(project_id=project.id, user_id=reader.id))
        db.commit()
        create(client, auth(reader), a, b, expect=403)

    def test_refusals(self, client, auth, editor, pair, make_project, make_volume):
        _project, a, b = pair
        create(client, auth(editor), a, a, expect=400)
        other = make_volume("scan-c", project=make_project("proj-b"))
        create(client, auth(editor), a, other, expect=400)
        busy = make_volume("scan-d", project=a.project_id, status=AssetStatus.processing)
        create(client, auth(editor), a, busy, expect=409)
        r = client.post("/api/comparisons", json={"volume_a_id": a.id, "volume_b_id": 9999}, headers=auth(editor))
        assert r.status_code == 404


class TestAlign:
    def transform(self, landmarks=True):
        t = {"matrix": [1.2 * c for c in rot_z(15)], "translation": [20.0, -3.0, 2.0], "mode": "similarity"}
        if landmarks:
            pts = [[10, 10, 10], [60, 10, 20], [10, 60, 30], [40, 40, 60]]
            t["landmarks"] = [{"a": p, "b": comparisons.apply(t, p)} for p in pts]
            t["landmarks"][0]["b"][0] += 1.0   # one pair is 1 um off
        return t

    def test_save_alignment_and_mark_aligned(self, client, auth, editor, pair, db):
        _p, a, b = pair
        cid = create(client, auth(editor), a, b)["id"]
        r = client.patch(f"/api/comparisons/{cid}", json={"status": "aligned"}, headers=auth(editor))
        assert r.status_code == 409   # nothing saved yet
        r = client.patch(f"/api/comparisons/{cid}", json={"transform": self.transform(), "status": "aligned"}, headers=auth(editor))
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["status"] == "aligned" and body["scale"] == pytest.approx(1.2)
        assert body["residuals"][0] == pytest.approx(1.0) and all(x < 1e-6 for x in body["residuals"][1:])
        assert body["rms"] == pytest.approx(0.5)
        stored = json.loads(db.get(Comparison, cid).transform)
        assert len(stored["landmarks"]) == 4 and stored["mode"] == "similarity"
        detail = json.loads(db.exec(select(AuditEvent).where(AuditEvent.action == "comparison.update")).first().detail)
        assert detail["landmarks"] == 4 and detail["status"] == "aligned"

    def test_bad_transform_is_refused(self, client, auth, editor, pair):
        _p, a, b = pair
        cid = create(client, auth(editor), a, b)["id"]
        bad = self.transform(landmarks=False)
        bad["matrix"][8] = -bad["matrix"][8]
        r = client.patch(f"/api/comparisons/{cid}", json={"transform": bad}, headers=auth(editor))
        assert r.status_code == 422 and "mirror" in r.text

    def test_too_many_landmarks(self, client, auth, editor, pair):
        _p, a, b = pair
        cid = create(client, auth(editor), a, b)["id"]
        t = self.transform(landmarks=False)
        t["landmarks"] = [{"a": [1, 1, 1], "b": [1, 1, 1]}] * (comparisons.MAX_LANDMARKS + 1)
        assert client.patch(f"/api/comparisons/{cid}", json={"transform": t}, headers=auth(editor)).status_code == 422

    def test_reader_may_not_align(self, client, auth, editor, reader, pair, db):
        project, a, b = pair
        db.add(ProjectAccess(project_id=project.id, user_id=reader.id, can_process=True))
        db.commit()
        cid = create(client, auth(editor), a, b)["id"]
        assert client.patch(f"/api/comparisons/{cid}", json={"title": "x"}, headers=auth(reader)).status_code == 403
        assert client.delete(f"/api/comparisons/{cid}", headers=auth(reader)).status_code == 403


class TestVisibility:
    def test_reader_needs_both_volumes(self, client, auth, editor, reader, pair, db):
        project, a, b = pair
        cid = create(client, auth(editor), a, b)["id"]
        assert client.get(f"/api/comparisons/{cid}", headers=auth(reader)).status_code == 404
        db.add(VolumeAccess(volume_id=a.id, user_id=reader.id))
        db.commit()
        assert client.get(f"/api/comparisons/{cid}", headers=auth(reader)).status_code == 404
        assert client.get("/api/comparisons", headers=auth(reader)).json() == []
        db.add(VolumeAccess(volume_id=b.id, user_id=reader.id))
        db.commit()
        body = client.get(f"/api/comparisons/{cid}", headers=auth(reader)).json()
        assert body["can_edit"] is False and body["created_by_name"] is None
        assert body["project_id"] is None   # a dataset grant does not show the project

    def test_project_grant_shows_it_and_filters(self, client, auth, editor, reader, pair, db, make_volume):
        project, a, b = pair
        c = make_volume("scan-c", project=project)
        cid = create(client, auth(editor), a, b)["id"]
        create(client, auth(editor), b, c)
        db.add(ProjectAccess(project_id=project.id, user_id=reader.id))
        db.commit()
        rows = client.get(f"/api/comparisons?project_id={project.id}", headers=auth(reader)).json()
        assert len(rows) == 2 and rows[0]["project_title"] == "PROJ-A"
        rows = client.get(f"/api/comparisons?volume_id={a.id}", headers=auth(reader)).json()
        assert [r["id"] for r in rows] == [cid]

    def test_project_share_link_opens_the_compare_view(self, client, auth, editor, pair, create_share, open_share, make_project, make_volume):
        project, a, b = pair
        cid = create(client, auth(editor), a, b)["id"]
        share = create_share(project.id, asset_type="project", expires_in_minutes=60, view_query=f"cmp={cid}&mode=blend")
        r = client.get(f"/s/{share['code']}", follow_redirects=False)
        assert r.status_code == 302 and r.headers["location"].startswith(f"/viewers/compare.html?id={project.id}&cmp={cid}&mode=blend")
        guest = open_share(share["code"])
        assert client.get(f"/api/comparisons/{cid}", headers=guest).json()["can_edit"] is False
        # a volume's link (or another project's) cannot name it
        create_share(a.id, view_query=f"cmp={cid}", expect=400)
        other = make_project("proj-b")
        create_share(other.id, asset_type="project", view_query=f"cmp={cid}", expect=400)

    def test_volume_share_guest_does_not_see_it(self, client, auth, editor, pair, create_share, open_share):
        _project, a, b = pair
        cid = create(client, auth(editor), a, b)["id"]
        guest = open_share(create_share(a.id, expires_in_minutes=60)["code"])
        assert client.get(f"/api/comparisons/{cid}", headers=guest).status_code == 404


class TestHousekeeping:
    def test_deleting_a_volume_deletes_its_comparisons(self, client, auth, editor, pair, db):
        _p, a, b = pair
        cid = create(client, auth(editor), a, b)["id"]
        assert client.delete(f"/api/volumes/{b.id}", headers=auth(editor)).status_code == 200
        db.expire_all()
        assert db.get(Comparison, cid) is None

    def test_delete(self, client, auth, editor, pair, db):
        _p, a, b = pair
        cid = create(client, auth(editor), a, b)["id"]
        assert client.delete(f"/api/comparisons/{cid}", headers=auth(editor)).status_code == 200
        assert client.get(f"/api/comparisons/{cid}", headers=auth(editor)).status_code == 404
        assert db.exec(select(AuditEvent).where(AuditEvent.action == "comparison.delete")).first() is not None

