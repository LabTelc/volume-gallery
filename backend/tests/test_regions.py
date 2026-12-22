"""Named regions of interest of a volume (routers/regions.py) and the statistics of the voxels inside their shapes
(helpers/region_stats.py), checked against numpy on a synthetic volume that crosses brick layers."""
import json
import shutil
from pathlib import Path

import numpy as np
import pytest
import tifffile
from sqlmodel import select

from app import processing
from app.config import settings
from app.helpers import region_stats as rs
from app.helpers.slices import VolumeSlicesKiln
from app.helpers.volume import decompose_tiff_stack
from app.helpers.volume_mesh import _Reader
from app.models import AssetStatus, AuditEvent, ProcessingTask, Volume, VolumeAccess, VolumeRegion

W, H, D = 90, 70, 140            # three brick layers along Z, two along X and Y
SPACING = (2.0, 2.0, 3.0)


def _data():
    z, y, x = np.mgrid[0:D, 0:H, 0:W]
    return ((x * 7 + y * 13 + z * 3) % 5000 + 100).astype(np.uint16)


@pytest.fixture(scope="module")
def src_dir():
    root = settings.DATA_DIR.parent / "region-src"
    shutil.rmtree(root, ignore_errors=True)
    (root / "src").mkdir(parents=True)
    vox = _data()
    for k in range(D):
        tifffile.imwrite(root / "src" / f"s_{k:04d}.tif", vox[k])
    decompose_tiff_stack(root / "src", root / "vol", spacing=SPACING, max_lod=1, log=lambda _m: None)
    return root / "vol"


def reference(kind, spec, data, scale=(1.0, 1.0, 1.0)):
    """(count, mean) of the voxels of `data` whose centres are inside the shape, by brute force."""
    d, h, w = data.shape
    z, y, x = np.mgrid[0:d, 0:h, 0:w].astype(np.float64)
    c, r = spec["center"], spec["half"]
    ux, uy, uz = ((x + 0.5) * scale[0] - c[0]) / r[0], ((y + 0.5) * scale[1] - c[1]) / r[1], ((z + 0.5) * scale[2] - c[2]) / r[2]
    flat = lambda u: (u >= -1) & (u < 1)   # noqa: E731 - the lower face counts, the upper does not
    if kind == "box":
        m = flat(ux) & flat(uy) & flat(uz)
    elif kind == "ellipsoid":
        m = ux ** 2 + uy ** 2 + uz ** 2 <= 1
    else:
        axis = spec.get("axis", "z")
        along, a, b = {"x": (ux, uy, uz), "y": (uy, ux, uz), "z": (uz, ux, uy)}[axis]
        m = flat(along) & (a ** 2 + b ** 2 <= 1)
    vals = data[m].astype(np.float64)
    return int(vals.size), float(vals.mean()) if vals.size else None


def level_data(vol_dir, level):
    vs = VolumeSlicesKiln(Path(vol_dir), level)
    reader = _Reader(vs, 0, vs.dims["x"], 0, vs.dims["y"])
    try:
        return reader.read(0, vs.dims["z"])
    finally:
        reader.close()


# ------------------------------------------------------------------------------------------- the statistics

class TestStatistics:
    SHAPES = [
        ("box", {"center": [40.0, 35.0, 65.0], "half": [10.0, 8.0, 40.0]}),
        ("ellipsoid", {"center": [44.3, 30.7, 70.2], "half": [20.0, 20.0, 50.5]}),
        ("ellipsoid", {"center": [10.0, 60.0, 5.0], "half": [15.0, 15.0, 15.0]}),        # partly outside the volume
        ("cylinder", {"center": [45.0, 35.0, 70.0], "half": [12.5, 30.0, 60.0], "axis": "z"}),
        ("cylinder", {"center": [45.0, 35.0, 70.0], "half": [40.0, 9.0, 20.0], "axis": "x"}),
        ("cylinder", {"center": [45.0, 35.0, 64.0], "half": [9.0, 34.0, 20.0], "axis": "y"}),
    ]

    @pytest.mark.parametrize("kind,spec", SHAPES)
    def test_the_mean_is_that_of_the_voxels_inside(self, src_dir, kind, spec):
        spec = rs.clean_spec(kind, spec, (W, H, D))
        got = rs.compute(src_dir, kind, spec, level=0)
        count, mean = reference(kind, spec, _data())
        assert got["values"]["count"] == count and got["values"]["mean"] == pytest.approx(mean, rel=1e-9)
        assert got["values"]["volume"] == pytest.approx(count * 2 * 2 * 3) and got["level"] == 0 and got["voxel_size"] == list(SPACING)

    def test_a_box_counts_the_voxels_whose_centres_are_inside(self, src_dir):
        spec = rs.clean_spec("box", {"center": [40, 35, 65], "half": [10, 8, 40]}, (W, H, D))
        assert rs.compute(src_dir, "box", spec)["values"]["count"] == 20 * 16 * 80

    @pytest.mark.parametrize("kind,spec", SHAPES[:4])
    def test_a_coarser_level_reads_its_own_voxels(self, src_dir, kind, spec):
        spec = rs.clean_spec(kind, spec, (W, H, D))
        got = rs.compute(src_dir, kind, spec, level=1)
        count, mean = reference(kind, spec, level_data(src_dir, 1), scale=(2.0, 2.0, 2.0))
        assert got["values"]["count"] == count and got["values"]["mean"] == pytest.approx(mean, rel=1e-6)
        assert got["level"] == 1 and got["voxel_size"] == [4.0, 4.0, 6.0]
        fine = rs.compute(src_dir, kind, spec, level=0)
        assert got["values"]["volume"] == pytest.approx(fine["values"]["volume"], rel=0.05)   # about the same region
        if kind == "box":
            assert got["values"]["volume"] == fine["values"]["volume"]                         # (its faces fall on the coarse voxels' centres)

    def test_progress_is_reported_per_brick_layer(self, src_dir):
        seen = []
        spec = rs.clean_spec("box", {"center": [45, 35, 70], "half": [45, 35, 70]}, (W, H, D))
        got = rs.compute(src_dir, "box", spec, progress=lambda d, t: seen.append((d, t)))
        assert seen == [(1, 3), (2, 3), (3, 3)] and got["values"]["count"] == W * H * D

    def test_two_boxes_that_share_a_face_share_no_voxel(self, src_dir):
        a = rs.clean_spec("box", {"center": [20, 20, 20], "half": [10, 10, 10]}, (W, H, D))
        b = rs.clean_spec("box", {"center": [40, 20, 20], "half": [10, 10, 10]}, (W, H, D))
        both = rs.clean_spec("box", {"center": [30, 20, 20], "half": [20, 10, 10]}, (W, H, D))
        for level in (0, 1):
            ca, cb = rs.compute(src_dir, "box", a, level=level)["values"]["count"], rs.compute(src_dir, "box", b, level=level)["values"]["count"]
            assert ca + cb == rs.compute(src_dir, "box", both, level=level)["values"]["count"]

    def test_a_shape_between_voxel_centres_covers_nothing(self, src_dir):
        spec = rs.clean_spec("box", {"center": [10.0, 10.0, 10.0], "half": [0.5, 0.5, 0.5]}, (W, H, D))
        assert rs.compute(src_dir, "box", spec)["values"]["count"] == 1
        spec = rs.clean_spec("box", {"center": [10.0, 10.0, 10.0], "half": [0.5, 0.5, 0.5]}, (W, H, D))
        with pytest.raises(ValueError, match="covers no voxel"):
            rs.compute(src_dir, "box", spec, level=1)      # (no centre of a level-1 voxel is in that one voxel)

    @pytest.mark.parametrize("kind,spec,message", [
        ("box", {"center": [200, 10, 10], "half": [5, 5, 5]}, "outside the volume"),
        ("box", {"center": [10, 10, 10], "half": [0.2, 5, 5]}, "one voxel across"),
        ("box", {"center": [10, 10, 10], "half": [5, 5, 1e6]}, "far larger"),
        ("box", {"center": [10, 10], "half": [5, 5, 5]}, "three numbers"),
        ("cylinder", {"center": [10, 10, 10], "half": [5, 5, 5], "axis": "w"}, "x, y or z"),
        ("blob", {"center": [10, 10, 10], "half": [5, 5, 5]}, "Unknown kind"),
    ])
    def test_bad_shapes_are_refused(self, kind, spec, message):
        with pytest.raises(ValueError, match=message):
            rs.clean_spec(kind, spec, (W, H, D))

    def test_the_stored_form(self):
        assert rs.clean_spec("cylinder", {"center": [1.23456, 2, 3], "half": [4, 5, 6]}, (W, H, D)) == {
            "center": [1.235, 2.0, 3.0], "half": [4.0, 5.0, 6.0], "axis": "z"}
        assert "axis" not in rs.clean_spec("box", {"center": [1, 2, 3], "half": [4, 5, 6], "axis": "x"}, (W, H, D))


# ------------------------------------------------------------------------------------------- the API

@pytest.fixture
def volume(db, src_dir, make_project):
    project = make_project("proj-r")
    shutil.copytree(src_dir, settings.VOLUMES_DIR / "regvol")
    row = Volume(slug="regvol", title="Reg", status=AssetStatus.ready, num_lod_levels=1, project_id=project.id)
    db.add(row)
    db.commit()
    db.refresh(row)
    return row


def grant(db, volume, *users):
    for user in users:
        db.add(VolumeAccess(volume_id=volume.id, user_id=user.id))
    db.commit()


def url(volume, *rest):
    return "/".join([f"/api/volumes/{volume.id}/regions", *[str(r) for r in rest]])


BOX = {"name": "Pore 1", "kind": "box", "spec": {"center": [40, 35, 65], "half": [10, 8, 40]}}


def create(client, headers, volume, expect=200, **body):
    res = client.post(url(volume), json={**BOX, **body}, headers=headers)
    assert res.status_code == expect, res.text
    return res.json()


class TestTheApi:
    def test_add_list_change_and_delete(self, client, editor, auth, volume, db):
        made = create(client, auth(editor), volume, color="#00AAFF", description="  the big one  ")
        assert made["name"] == "Pore 1" and made["color"] == "#00aaff" and made["description"] == "the big one"
        assert {k: v for k, v in made["spec"].items() if v is not None} == {"center": [40.0, 35.0, 65.0], "half": [10.0, 8.0, 40.0]}
        assert made["stats"] is None and made["stats_state"] == "none" and made["mine"] and made["can_edit"] and made["visible"]
        listed = client.get(url(volume), headers=auth(editor)).json()
        assert [r["id"] for r in listed] == [made["id"]]
        res = client.patch(url(volume, made["id"]), json={"name": "  Pore   A ", "visible": False}, headers=auth(editor))
        assert res.status_code == 200 and res.json()["name"] == "Pore A" and res.json()["visible"] is False
        assert client.delete(url(volume, made["id"]), headers=auth(editor)).status_code == 200
        assert client.get(url(volume), headers=auth(editor)).json() == []
        actions = [e.action for e in db.exec(select(AuditEvent)).all()]
        assert actions.count("region.create") == 1 and actions.count("region.update") == 1 and actions.count("region.delete") == 1

    def test_statistics_during_the_request(self, client, editor, auth, volume):
        made = create(client, auth(editor), volume)
        res = client.post(url(volume, made["id"], "stats"), json={}, headers=auth(editor))
        assert res.status_code == 200, res.text
        got = res.json()
        count, mean = reference("box", made["spec"], _data())
        assert got["stats_state"] == "ready" and got["stats"]["values"]["count"] == count and got["stats"]["values"]["mean"] == pytest.approx(mean)
        assert got["stats"]["values"]["volume"] == pytest.approx(count * 12) and got["stats"]["computed_at"]
        again = client.get(url(volume, made["id"]), headers=auth(editor)).json()
        assert again["stats"] == got["stats"]

    def test_a_new_shape_clears_the_statistics_and_a_new_name_does_not(self, client, editor, auth, volume):
        made = create(client, auth(editor), volume)
        client.post(url(volume, made["id"], "stats"), json={}, headers=auth(editor))
        renamed = client.patch(url(volume, made["id"]), json={"name": "B", "color": "#123456"}, headers=auth(editor)).json()
        assert renamed["stats_state"] == "ready"
        same = client.patch(url(volume, made["id"]), json={"spec": BOX["spec"]}, headers=auth(editor)).json()
        assert same["stats_state"] == "ready"                       # (the same shape: nothing to redo)
        moved = client.patch(url(volume, made["id"]), json={"kind": "ellipsoid"}, headers=auth(editor)).json()
        assert moved["kind"] == "ellipsoid" and moved["stats"] is None and moved["stats_state"] == "none"

    def test_a_large_region_is_a_task(self, client, editor, auth, volume, db, monkeypatch):
        monkeypatch.setattr(settings, "REGION_SYNC_VOXELS", 1000)
        made = create(client, auth(editor), volume, kind="cylinder", spec={"center": [45, 35, 70], "half": [30, 30, 60], "axis": "z"})
        res = client.post(url(volume, made["id"], "stats"), json={"level": 0}, headers=auth(editor))
        assert res.status_code == 200, res.text
        assert res.json()["stats_state"] == "queued" and res.json()["task_id"]
        got = client.get(url(volume, made["id"]), headers=auth(editor)).json()   # (the test client ran the task)
        count, mean = reference("cylinder", got["spec"], _data())
        assert got["stats_state"] == "ready" and got["stats"]["values"]["count"] == count and got["stats"]["values"]["mean"] == pytest.approx(mean)
        task = client.get(f"/api/processing/tasks/{res.json()['task_id']}", headers=auth(editor)).json()
        assert task["kind"] == "region_stats" and task["status"] == "ready" and task["expires_at"] is None
        assert task["params"]["result"]["values"]["count"] == count

    def test_a_task_for_a_changed_region_stores_nothing(self, client, editor, auth, volume, db, monkeypatch):
        monkeypatch.setattr(settings, "REGION_SYNC_VOXELS", 1000)
        monkeypatch.setattr("app.jobs.dispatch", lambda *a, **k: None)      # (queued, not run yet)
        made = create(client, auth(editor), volume)
        task_id = client.post(url(volume, made["id"], "stats"), json={}, headers=auth(editor)).json()["task_id"]
        row = db.get(VolumeRegion, made["id"])
        row.spec = json.dumps({"center": [41.0, 35.0, 65.0], "half": [10.0, 8.0, 40.0]})   # changed behind the task's back
        db.add(row)
        db.commit()
        processing.run_task(task_id)
        db.expire_all()
        assert db.get(ProcessingTask, task_id).status.value == "failed" and "changed" in db.get(ProcessingTask, task_id).status_log
        assert db.get(VolumeRegion, made["id"]).stats == ""
        got = client.get(url(volume, made["id"]), headers=auth(editor)).json()
        assert got["stats_state"] == "failed" and "changed" in got["stats_error"]

    def test_changing_or_deleting_a_region_stops_its_task(self, client, editor, auth, volume, db, monkeypatch):
        monkeypatch.setattr(settings, "REGION_SYNC_VOXELS", 1000)
        monkeypatch.setattr("app.jobs.dispatch", lambda *a, **k: None)
        made = create(client, auth(editor), volume)
        first = client.post(url(volume, made["id"], "stats"), json={}, headers=auth(editor)).json()
        assert first["stats_state"] == "queued"
        assert client.post(url(volume, made["id"], "stats"), json={}, headers=auth(editor)).json()["task_id"] == first["task_id"]
        client.patch(url(volume, made["id"]), json={"spec": {"center": [30, 30, 30], "half": [8, 8, 8]}}, headers=auth(editor))
        assert db.get(ProcessingTask, first["task_id"]) is None
        second = client.post(url(volume, made["id"], "stats"), json={}, headers=auth(editor)).json()
        assert second["stats_state"] == "queued" and second["task_id"]
        client.delete(url(volume, made["id"]), headers=auth(editor))
        db.expire_all()
        assert db.get(ProcessingTask, second["task_id"]) is None

    def test_a_reader_may_stop_the_statistics_they_asked_for(self, client, editor, reader, reader2, auth, volume, db, monkeypatch):
        monkeypatch.setattr(settings, "REGION_SYNC_VOXELS", 1000)
        monkeypatch.setattr("app.jobs.dispatch", lambda *a, **k: None)
        grant(db, volume, reader, reader2)
        made = create(client, auth(editor), volume)
        task_id = client.post(url(volume, made["id"], "stats"), json={}, headers=auth(reader)).json()["task_id"]
        assert client.delete(f"/api/processing/tasks/{task_id}", headers=auth(reader2)).status_code == 403
        assert client.delete(f"/api/processing/tasks/{task_id}", headers=auth(reader)).status_code == 200
        assert client.get(url(volume, made["id"]), headers=auth(reader)).json()["stats_state"] == "none"

    def test_who_may_do_what(self, client, editor, admin, reader, reader2, auth, volume, db, create_share, open_share):
        create(client, auth(reader), volume, expect=404)                # a reader without access does not see the volume
        grant(db, volume, reader, reader2)
        mine = create(client, auth(reader), volume, name="Reader's")
        theirs = create(client, auth(editor), volume, name="Editor's")
        # everybody who sees the volume sees every region; a reader may change only their own
        seen = {r["name"]: r for r in client.get(url(volume), headers=auth(reader2)).json()}
        assert set(seen) == {"Reader's", "Editor's"} and not seen["Reader's"]["can_edit"]
        assert client.patch(url(volume, mine["id"]), json={"name": "x"}, headers=auth(reader2)).status_code == 403
        assert client.delete(url(volume, theirs["id"]), headers=auth(reader)).status_code == 403
        assert client.patch(url(volume, theirs["id"]), json={"name": "x"}, headers=auth(reader)).status_code == 403
        # ... but may compute the statistics of any of them
        assert client.post(url(volume, theirs["id"], "stats"), json={}, headers=auth(reader2)).json()["stats_state"] == "ready"
        # editors and admins change every region
        assert client.patch(url(volume, mine["id"]), json={"name": "Renamed"}, headers=auth(editor)).status_code == 200
        assert client.delete(url(volume, mine["id"]), headers=auth(admin)).status_code == 200
        # a guest of a share link sees them, read only
        guest = open_share(create_share(volume.id)["code"])
        listed = client.get(url(volume), headers=guest)
        assert listed.status_code == 200 and [r["name"] for r in listed.json()] == ["Editor's"] and not listed.json()[0]["can_edit"]
        assert client.post(url(volume), json=BOX, headers=guest).status_code == 403
        assert client.post(url(volume, theirs["id"], "stats"), json={}, headers=guest).status_code == 403
        assert client.patch(url(volume, theirs["id"]), json={"name": "x"}, headers=guest).status_code == 403
        # another volume's region is not found through this one
        assert client.get(f"/api/volumes/{volume.id + 1}/regions/{theirs['id']}", headers=auth(editor)).status_code == 404

    def test_bad_requests(self, client, editor, auth, volume, monkeypatch):
        create(client, auth(editor), volume, expect=400, spec={"center": [500, 10, 10], "half": [5, 5, 5]})
        create(client, auth(editor), volume, expect=400, name="   ")
        create(client, auth(editor), volume, expect=422, color="red")
        create(client, auth(editor), volume, expect=422, kind="sphere")
        assert "grown from" in create(client, auth(editor), volume, expect=400, kind="grown")["detail"]
        made = create(client, auth(editor), volume)
        assert client.post(url(volume, made["id"], "stats"), json={"level": 7}, headers=auth(editor)).status_code == 400
        monkeypatch.setattr(settings, "MAX_REGIONS_PER_VOLUME", 1)
        assert "at most 1 regions" in create(client, auth(editor), volume, expect=400)["detail"]

    def test_deleting_the_volume_deletes_its_regions(self, client, editor, admin, auth, volume, db):
        create(client, auth(editor), volume)
        res = client.delete(f"/api/volumes/{volume.id}", headers=auth(admin))
        assert res.status_code == 200, res.text
        assert db.exec(select(VolumeRegion)).all() == []


# ------------------------------------------------------------------------------------------- grown regions (one slice)
#
# Without the modulo (its largest value is below 5000), the synthetic value is 7x + 13y + 3z + 100: a range of values is a
# straight band across each slice, wide enough here to be one connected piece, so its voxels are those in the range.

def band(plane_values, lo, hi):
    m = (plane_values >= lo) & (plane_values <= hi)
    vals = plane_values[m].astype(np.float64)
    return m, int(vals.size), float(vals.mean())


class TestGrown:
    def test_a_slice_grows_to_the_band_of_values_in_range(self, src_dir):
        spec = rs.clean_spec("grown", {"seed": [30.7, 20, 10], "plane": "xy", "lo": 600, "hi": 900}, (W, H, D))
        assert spec == {"seed": [30, 20, 10], "plane": "xy", "lo": 600.0, "hi": 900.0, "connectivity": 4}
        got = rs.compute(src_dir, "grown", spec, level=0)
        m, count, mean = band(_data()[10], 600, 900)
        assert got["values"]["count"] == count and got["values"]["mean"] == pytest.approx(mean, rel=1e-9) and got["values"]["volume"] == pytest.approx(count * 12)
        g = rs.grow_plane(src_dir, spec, 0)
        rows, cols = np.nonzero(m)
        assert g["bbox"] == [[int(cols.min()), int(cols.max()) + 1], [int(rows.min()), int(rows.max()) + 1], [10, 11]]
        assert np.array_equal(g["mask"], m[rows.min():rows.max() + 1, cols.min():cols.max() + 1])

    def test_other_planes_and_level_1(self, src_dir):
        data = _data()
        spec = rs.clean_spec("grown", {"seed": [40, 33, 70], "plane": "xz", "lo": 1000, "hi": 1300}, (W, H, D))
        got = rs.compute(src_dir, "grown", spec, level=0)
        _, count, mean = band(data[:, 33, :], 1000, 1300)
        assert got["values"]["count"] == count and got["values"]["mean"] == pytest.approx(mean)
        spec = rs.clean_spec("grown", {"seed": [40, 33, 70], "plane": "yz", "lo": 1000, "hi": 1300}, (W, H, D))
        _, count, _ = band(data[:, :, 40], 1000, 1300)
        assert rs.compute(src_dir, "grown", spec, level=0)["values"]["count"] == count
        lv1 = level_data(src_dir, 1)
        scale = rs._scale(rs.read_meta(src_dir), 1)
        k = int((70 + 0.5) // scale[2])
        plane = lv1[k]
        spec = rs.clean_spec("grown", {"seed": [40, 33, 70], "plane": "xy", "lo": 900, "hi": 1500}, (W, H, D))
        _, count, mean = band(plane, 900, 1500)
        got = rs.compute(src_dir, "grown", spec, level=1)
        assert got["values"]["count"] == count and got["values"]["mean"] == pytest.approx(mean) and got["level"] == 1

    def test_only_what_is_connected_to_the_seed(self, src_dir):
        # the value 600 is at the seed and elsewhere on the slice, but its neighbours (sides: 7 or 13 apart, corners: 6 or
        # 20) never are: the region is the seed alone, with 4 or 8 connectivity
        assert int((_data()[10] == 600).sum()) > 1
        for conn in (4, 8):
            spec = rs.clean_spec("grown", {"seed": [30, 20, 10], "plane": "xy", "lo": 600, "hi": 600, "connectivity": conn}, (W, H, D))
            assert rs.compute(src_dir, "grown", spec)["values"]["count"] == 1
            assert rs.grow_plane(src_dir, spec)["mask"].shape == (1, 1)
        # a range of 6 joins corner neighbours (x + 1, y - 1) only with 8 connectivity
        spec = rs.clean_spec("grown", {"seed": [30, 20, 10], "plane": "xy", "lo": 594, "hi": 600, "connectivity": 4}, (W, H, D))
        assert rs.compute(src_dir, "grown", spec)["values"]["count"] == 1
        spec["connectivity"] = 8
        assert rs.compute(src_dir, "grown", spec)["values"]["count"] > 1

    def test_bad_recipes(self, src_dir):
        dims = (W, H, D)
        for spec, words in [
            ({"plane": "xy", "lo": 1, "hi": 2}, "grown from"),
            ({"seed": [1, 2, 999], "plane": "xy", "lo": 1, "hi": 2}, "outside the volume"),
            ({"seed": [1, 2, 3], "plane": "ab", "lo": 1, "hi": 2}, "xy, xz or yz"),
            ({"seed": [1, 2, 3], "plane": "xy", "lo": 5, "hi": 2}, "lower to a higher"),
            ({"seed": [1, 2, 3], "plane": "xy", "lo": 1, "hi": 2, "connectivity": 6}, "connectivity"),
        ]:
            with pytest.raises(ValueError, match=words):
                rs.clean_spec("grown", spec, dims)
        spec = rs.clean_spec("grown", {"seed": [30, 20, 10], "plane": "xy", "lo": 0, "hi": 10}, dims)
        with pytest.raises(ValueError, match="outside the range"):
            rs.grow_plane(src_dir, spec)

    def test_runs(self):
        m = np.array([[0, 1, 1], [1, 0, 0], [0, 0, 1]], dtype=bool)
        assert rs.mask_runs(m) == [1, 3, 4, 1]
        assert rs.mask_runs(np.ones((2, 2), bool)) == [0, 4]

    def test_the_api_grows_measures_and_sends_the_mask(self, client, editor, auth, volume):
        body = {"name": "Grown", "kind": "grown", "spec": {"seed": [30, 20, 10], "plane": "xy", "lo": 600, "hi": 900}}
        res = client.post(url(volume), json=body, headers=auth(editor))
        assert res.status_code == 200, res.text
        made = res.json()
        m, count, mean = band(_data()[10], 600, 900)
        assert made["stats_state"] == "ready" and made["stats"]["values"]["count"] == count and made["stats"]["values"]["mean"] == pytest.approx(mean)
        assert made["spec"]["bbox"][2] == [10, 11]
        mask = client.get(url(volume, made["id"], "mask"), headers=auth(editor)).json()
        flat = np.zeros(mask["width"] * mask["height"], bool)
        pos = 0
        for k, run in enumerate(mask["runs"]):
            if k % 2:
                flat[pos:pos + run] = True
            pos += run
        assert int(flat.sum()) == count and mask["plane"] == "xy" and mask["index"] == 10 and mask["level"] == 0
        assert mask["u0"] == made["spec"]["bbox"][0][0] and mask["v0"] == made["spec"]["bbox"][1][0]
        # a new range: grown again, measured again
        res = client.patch(url(volume, made["id"]), json={"spec": {**body["spec"], "hi": 1000}}, headers=auth(editor))
        assert res.status_code == 200 and res.json()["stats"]["values"]["count"] == band(_data()[10], 600, 1000)[1]
        # neither a shape nor a range that leaves the clicked voxel out
        assert client.patch(url(volume, made["id"]), json={"kind": "box", "spec": BOX["spec"]}, headers=auth(editor)).status_code == 400
        bad = client.patch(url(volume, made["id"]), json={"spec": {**body["spec"], "lo": 0, "hi": 10}}, headers=auth(editor))
        assert bad.status_code == 400 and "outside the range" in bad.json()["detail"]
        box = create(client, auth(editor), volume)
        assert client.get(url(volume, box["id"], "mask"), headers=auth(editor)).status_code == 400
        stats = client.post(url(volume, made["id"], "stats"), json={"level": 1}, headers=auth(editor)).json()
        assert stats["stats_state"] == "ready" and stats["stats"]["level"] == 1


# ------------------------------------------------------------------------------------------- grown through the volume
#
# A volume of random blobs (smoothed noise above a threshold), many of which cross the boundaries between the chunks the
# fill streams (made 3 slices thick here), checked against scipy labelling the whole array at once.

BW, BH, BD = 40, 34, 50


def _blobs():
    from scipy import ndimage
    rng = np.random.default_rng(7)
    smooth = ndimage.gaussian_filter(rng.random((BD, BH, BW)), 2.0)
    vox = np.where(smooth > np.quantile(smooth, 0.62), 1000, 100) + rng.integers(0, 50, (BD, BH, BW))
    return vox.astype(np.uint16)


@pytest.fixture(scope="module")
def blob_dir():
    root = settings.DATA_DIR.parent / "region-blobs"
    shutil.rmtree(root, ignore_errors=True)
    (root / "src").mkdir(parents=True)
    vox = _blobs()
    for k in range(BD):
        tifffile.imwrite(root / "src" / f"s_{k:04d}.tif", vox[k])
    decompose_tiff_stack(root / "src", root / "vol", spacing=(1.0, 1.0, 2.0), max_lod=1, log=lambda _m: None)
    return root / "vol"


def blob_reference(data, seed, lo, hi, conn):
    from scipy import ndimage
    structure = ndimage.generate_binary_structure(3, 3 if conn == 8 else 1)
    labels, _ = ndimage.label((data >= lo) & (data <= hi), structure=structure)
    return labels == labels[seed[2], seed[1], seed[0]]


def seed_in_blob(data):
    z, y, x = np.argwhere(data >= 900)[len(np.argwhere(data >= 900)) // 2]
    return [int(x), int(y), int(z)]


class TestGrown3d:
    @pytest.fixture(autouse=True)
    def thin_chunks(self, monkeypatch):
        from app.helpers import region_grow
        monkeypatch.setattr(region_grow, "CHUNK_VOXELS", BW * BH * 3)

    @pytest.mark.parametrize("conn", [4, 8])
    def test_the_fill_is_the_seeds_connected_piece(self, blob_dir, tmp_path, conn):
        from app.helpers import region_grow as rg
        data = _blobs()
        seed = seed_in_blob(data)
        spec = rs.clean_spec("grown", {"seed": seed, "plane": "xy", "lo": 900, "hi": 2000, "connectivity": conn, "mode": "3d"}, (BW, BH, BD))
        assert spec["mode"] == "3d" and spec["level"] == 0
        ticks = []
        got = rg.grow_volume(blob_dir, spec, tmp_path / "m.npz", level=0, progress=lambda d, t: ticks.append((d, t)))
        ref = blob_reference(data, seed, 900, 2000, conn)
        assert got["values"]["count"] == int(ref.sum()) and got["values"]["mean"] == pytest.approx(float(data[ref].mean()))
        assert ref.sum() > 1000 and ticks[-1][0] == ticks[-1][1]
        zs, ys, xs = np.nonzero(ref)
        assert got["bbox"] == [[int(xs.min()), int(xs.max()) + 1], [int(ys.min()), int(ys.max()) + 1], [int(zs.min()), int(zs.max()) + 1]]
        m = rg.Mask(tmp_path / "m.npz")
        whole = np.zeros_like(ref)
        x0, y0, z0 = m.origin
        for k in range(m.size[2]):
            whole[z0 + k, y0:y0 + m.size[1], x0:x0 + m.size[0]] = m.layer(k)
        assert np.array_equal(whole, ref)
        for plane, idx, cut in [("xy", seed[2], ref[seed[2]]), ("xz", seed[1], ref[:, seed[1], :]), ("yz", seed[0], ref[:, :, seed[0]])]:
            bits, u0, v0 = m.plane(plane, idx)
            full = np.zeros_like(cut)
            full[v0:v0 + bits.shape[0], u0:u0 + bits.shape[1]] = bits
            assert np.array_equal(full, cut), plane
        assert m.plane("xy", 999)[0].size == 0
        # its statistics, from the mask, at the level it was grown at and at none other here (max_lod 1: level 1 too)
        again = rs.compute(blob_dir, "grown", {**spec, "bbox": got["bbox"]}, level=0, mask_path=tmp_path / "m.npz")
        assert again["values"]["count"] == got["values"]["count"] and again["values"]["mean"] == pytest.approx(got["values"]["mean"])

    def test_the_corners_join_more(self, blob_dir, tmp_path):
        from app.helpers import region_grow as rg
        data = _blobs()
        seed = seed_in_blob(data)
        counts = [rg.grow_volume(blob_dir, {"seed": seed, "lo": 900, "hi": 2000, "connectivity": c}, tmp_path / f"{c}.npz", level=0)["values"]["count"]
                  for c in (4, 8)]
        assert counts[0] <= counts[1]

    def test_a_mask_grown_coarser_measures_finer_voxels_by_nearest(self, blob_dir, tmp_path):
        from app.helpers import region_grow as rg
        data0, data1 = level_data(blob_dir, 0), level_data(blob_dir, 1)
        seed = seed_in_blob(_blobs())
        spec = {"seed": seed, "lo": 600, "hi": 2000, "connectivity": 8}
        got = rg.grow_volume(blob_dir, spec, tmp_path / "c.npz", level=1)
        scale = rs._scale(rs.read_meta(blob_dir), 1)
        s1 = [min(data1.shape[2 - a] - 1, int((seed[a] + 0.5) // scale[a])) for a in range(3)]
        ref1 = blob_reference(data1, s1, 600, 2000, 8)
        assert got["values"]["count"] == int(ref1.sum())
        fine = rs.compute(blob_dir, "grown", {**spec, "mode": "3d", "bbox": got["bbox"]}, level=0, mask_path=tmp_path / "c.npz")
        z, y, x = np.mgrid[0:data0.shape[0], 0:data0.shape[1], 0:data0.shape[2]]
        iz, iy, ix = [np.minimum(np.floor((c + 0.5) / scale[a]).astype(int), data1.shape[2 - a] - 1) for a, c in ((2, z), (1, y), (0, x))]
        up = ref1[iz, iy, ix]
        assert fine["values"]["count"] == int(up.sum()) and fine["values"]["mean"] == pytest.approx(float(data0[up].mean()))

    def test_limits_and_bad_seeds(self, blob_dir, tmp_path):
        from app.helpers import region_grow as rg
        data = _blobs()
        seed = seed_in_blob(data)
        with pytest.raises(rg.GrowLimit, match="leaked"):
            rg.grow_volume(blob_dir, {"seed": seed, "lo": 0, "hi": 5000}, tmp_path / "x.npz", level=0, max_voxels=100)
        with pytest.raises(ValueError, match="outside the range"):
            rg.grow_volume(blob_dir, {"seed": seed, "lo": 0, "hi": 10}, tmp_path / "x.npz", level=0)
        assert not (tmp_path / "x.npz").exists()
        assert rg.default_level(rs.read_meta(blob_dir), BW * BH * BD) == 0
        assert rg.default_level(rs.read_meta(blob_dir), 1000) == 1
        with pytest.raises(ValueError, match="whole numbers"):
            rs.clean_spec("grown", {"seed": seed, "plane": "xy", "lo": 1, "hi": 2, "mode": "3d", "level": -1}, (BW, BH, BD))

    def test_the_api_grows_by_a_task_and_draws_its_slices(self, client, editor, auth, db, blob_dir, make_project, monkeypatch):
        project = make_project("proj-b")
        shutil.copytree(blob_dir, settings.VOLUMES_DIR / "blobvol")
        vol = Volume(slug="blobvol", title="Blobs", status=AssetStatus.ready, num_lod_levels=1, project_id=project.id)
        db.add(vol)
        db.commit()
        db.refresh(vol)
        data = _blobs()
        seed = seed_in_blob(data)
        spec = {"seed": seed, "plane": "xz", "lo": 900, "hi": 2000, "connectivity": 4, "mode": "3d", "level": 0}
        res = client.post(url(vol), json={"name": "Blob", "kind": "grown", "spec": spec}, headers=auth(editor))
        assert res.status_code == 200, res.text
        made = res.json()
        assert made["stats_state"] == "queued" and made["task_id"]
        got = client.get(url(vol, made["id"]), headers=auth(editor)).json()     # (the test client ran the task)
        ref = blob_reference(data, seed, 900, 2000, 4)
        assert got["stats_state"] == "ready" and got["stats"]["values"]["count"] == int(ref.sum()), got
        assert got["spec"]["bbox"] and got["spec"]["mode"] == "3d"
        path = settings.VOLUMES_DIR / "blobvol" / "regions" / f"{made['id']}.npz"
        assert path.is_file()
        m = client.get(url(vol, made["id"], "mask"), params={"plane": "xy", "index": seed[2]}, headers=auth(editor)).json()
        bits = np.zeros(m["width"] * m["height"], bool)
        pos = 0
        for k, run in enumerate(m["runs"]):
            if k % 2:
                bits[pos:pos + run] = True
            pos += run
        assert int(bits.sum()) == int(ref[seed[2]].sum()) and m["index"] == seed[2]
        empty = client.get(url(vol, made["id"], "mask"), params={"plane": "xy", "index": 999}, headers=auth(editor)).json()
        assert empty["width"] == 0 and empty["runs"] == []
        assert client.get(url(vol, made["id"], "mask"), headers=auth(editor)).status_code == 400
        # statistics again (from the mask), at level 1
        st = client.post(url(vol, made["id"], "stats"), json={"level": 1}, headers=auth(editor)).json()
        assert st["stats_state"] == "ready" and st["stats"]["level"] == 1
        # a new range: grown again by a new task; the same range (with the bounding box sent back): nothing to do
        same = client.patch(url(vol, made["id"]), json={"spec": got["spec"]}, headers=auth(editor)).json()
        assert same["stats_state"] == "ready"
        new = client.patch(url(vol, made["id"]), json={"spec": {**spec, "hi": 3000}}, headers=auth(editor)).json()
        assert new["task_id"] and new["task_id"] != made["task_id"]
        assert client.get(url(vol, made["id"]), headers=auth(editor)).json()["stats_state"] == "ready"
        # a leak: the task fails and says why
        leak = client.patch(url(vol, made["id"]), json={"spec": {**spec, "lo": 0, "max_voxels": 50}}, headers=auth(editor)).json()
        again = client.get(url(vol, made["id"]), headers=auth(editor)).json()
        assert again["stats_state"] == "failed" and "leaked" in again["stats_error"] and leak["task_id"]
        assert not path.exists()
        assert client.post(url(vol, made["id"], "stats"), json={}, headers=auth(editor)).status_code == 409
        # too fine a level
        monkeypatch.setattr(settings, "REGION_GROW_VOXELS", 1000)
        res = client.post(url(vol), json={"name": "B2", "kind": "grown", "spec": spec}, headers=auth(editor))
        assert res.status_code == 400 and "coarser" in res.json()["detail"]
        # deleting the region deletes its mask
        monkeypatch.setattr(settings, "REGION_GROW_VOXELS", 10 ** 9)
        ok = client.post(url(vol), json={"name": "B3", "kind": "grown", "spec": spec}, headers=auth(editor)).json()
        p3 = settings.VOLUMES_DIR / "blobvol" / "regions" / f"{ok['id']}.npz"
        assert p3.is_file()
        assert client.delete(url(vol, ok["id"]), headers=auth(editor)).status_code == 200
        assert not p3.exists()


# ------------------------------------------------------------------------------------------- turned shapes, any region as voxels

def quat(axis, degrees):
    import math
    a = np.asarray(axis, dtype=float) / np.linalg.norm(axis)
    h = math.radians(degrees) / 2
    return [math.cos(h), *(a * math.sin(h))]


def turned_reference(kind, spec, data, scale=(1.0, 1.0, 1.0)):
    """(count, mean, mask) of the voxels whose centres are inside the turned shape, by brute force."""
    d, h, w = data.shape
    z, y, x = np.mgrid[0:d, 0:h, 0:w].astype(np.float64)
    c, r = spec["center"], spec["half"]
    p = [(x + 0.5) * scale[0] - c[0], (y + 0.5) * scale[1] - c[1], (z + 0.5) * scale[2] - c[2]]
    R = rs.rotation_matrix(spec.get("rotation"))
    if R is None:
        R = np.eye(3)
    sp = SPACING                                       # (a turned shape turns in physical space)
    p = [p[i] * sp[i] for i in range(3)]
    ux, uy, uz = [(R[0, j] * p[0] + R[1, j] * p[1] + R[2, j] * p[2]) / (r[j] * sp[j]) for j in range(3)]
    flat = lambda u: (u >= -1) & (u < 1)   # noqa: E731
    if kind == "box":
        m = flat(ux) & flat(uy) & flat(uz)
    elif kind == "ellipsoid":
        m = ux ** 2 + uy ** 2 + uz ** 2 <= 1
    else:
        along, a, b = {"x": (ux, uy, uz), "y": (uy, ux, uz), "z": (uz, ux, uy)}[spec.get("axis", "z")]
        m = flat(along) & (a ** 2 + b ** 2 <= 1)
    vals = data[m].astype(np.float64)
    return int(vals.size), float(vals.mean()) if vals.size else None, m


class TestTurned:
    @pytest.mark.parametrize("kind,spec", [
        ("box", {"center": [45.0, 35.0, 70.0], "half": [20.0, 8.0, 30.0], "rotation": quat([0, 0, 1], 30)}),
        ("box", {"center": [40.5, 30.0, 64.0], "half": [12.0, 15.0, 40.0], "rotation": quat([1, 2, 0.5], 47)}),
        ("ellipsoid", {"center": [45.0, 35.0, 70.0], "half": [25.0, 10.0, 18.0], "rotation": quat([0, 1, 1], 60)}),
        ("cylinder", {"center": [44.0, 36.0, 66.0], "half": [9.0, 30.0, 12.0], "axis": "y", "rotation": quat([1, 0, 0], 35)}),
    ])
    def test_the_mean_is_that_of_the_voxels_inside(self, src_dir, kind, spec):
        clean = rs.clean_spec(kind, spec, (W, H, D))
        assert clean["rotation"]
        count, mean, _m = turned_reference(kind, clean, _data())
        got = rs.compute(src_dir, kind, clean, level=0)
        assert got["values"]["count"] == count and got["values"]["mean"] == pytest.approx(mean, rel=1e-9)
        # level 1: its own voxels, through the same rule
        data1 = level_data(src_dir, 1)
        scale1 = rs._scale(rs.read_meta(src_dir), 1)
        count1, mean1, _m1 = turned_reference(kind, clean, data1, scale1)
        got1 = rs.compute(src_dir, kind, clean, level=1)
        assert got1["values"]["count"] == count1 and got1["values"]["mean"] == pytest.approx(mean1, rel=1e-6)

    def test_a_quarter_turn_about_z_swaps_x_and_y(self, src_dir):
        # (x and y voxels are the same size here; about x, a turn would also scale by the voxels' 2 : 3)
        turned = rs.clean_spec("box", {"center": [45.0, 35.0, 70.0], "half": [20.0, 6.0, 10.0], "rotation": quat([0, 0, 1], 90)}, (W, H, D))
        plain = rs.clean_spec("box", {"center": [45.0, 35.0, 70.0], "half": [6.0, 20.0, 10.0]}, (W, H, D))
        a, b = rs.compute(src_dir, "box", turned), rs.compute(src_dir, "box", plain)
        assert a["values"]["count"] == b["values"]["count"] == 12 * 40 * 20 and a["values"]["mean"] == pytest.approx(b["values"]["mean"])
        assert rs.voxels_in_box(rs.read_meta(src_dir), "box", turned, 0) == 12 * 40 * 20
        # a quarter turn about x: y becomes z physically, 12.4 units of y are 8 voxels of z (of 3 units)
        # (faces off the voxel centres: x 40..50, y 35 +- 9.1 * 3 / 2, z 70 +- 6.2 * 2 / 3)
        about_x = rs.clean_spec("box", {"center": [45.0, 35.0, 70.0], "half": [5.0, 6.2, 9.1], "rotation": quat([1, 0, 0], 90)}, (W, H, D))
        got = rs.compute(src_dir, "box", about_x)
        assert got["values"]["count"] == 10 * 28 * 8

    def test_the_stored_rotation(self):
        dims = (W, H, D)
        base = {"center": [45.0, 35.0, 70.0], "half": [10.0, 10.0, 10.0]}
        assert "rotation" not in rs.clean_spec("box", {**base, "rotation": [1, 0, 0, 0]}, dims)
        assert "rotation" not in rs.clean_spec("box", {**base, "rotation": [-2, 0, 0, 0]}, dims)
        q = rs.clean_spec("box", {**base, "rotation": [0, 0, 0, -3]}, dims)["rotation"]
        assert q == [0.0, 0.0, 0.0, 1.0]           # (unit length, its first component that is not 0 positive)
        with pytest.raises(ValueError, match="quaternion"):
            rs.clean_spec("box", {**base, "rotation": [1, 2]}, dims)
        with pytest.raises(ValueError, match="not all zero"):
            rs.clean_spec("box", {**base, "rotation": [0, 0, 0, 0]}, dims)

    def test_a_turned_shape_reaching_into_the_volume_is_kept(self):
        # a thin box centred outside the volume, turned so that it reaches in
        spec = {"center": [-10.0, 35.0, 70.0], "half": [40.0, 2.0, 2.0], "rotation": quat([0, 0, 1], 10)}
        assert rs.clean_spec("box", spec, (W, H, D))
        with pytest.raises(ValueError, match="outside"):
            rs.clean_spec("box", {**spec, "center": [-50.0, 35.0, 70.0]}, (W, H, D))


class TestAnyRegionAsVoxels:
    def test_layers_of_a_shape_are_the_voxels_inside(self, src_dir):
        from app.helpers.region_voxels import voxels_of
        spec = rs.clean_spec("cylinder", {"center": [44.0, 36.0, 66.0], "half": [9.0, 30.0, 12.0], "axis": "y",
                                          "rotation": quat([1, 0, 0], 35)}, (W, H, D))
        rv = voxels_of(src_dir, "cylinder", spec)
        _c, _m, ref = turned_reference("cylinder", spec, _data())
        x0, x1, y0, y1, z0, z1 = rv.box(0)
        full = np.zeros_like(ref)
        full[z0:z1, y0:y1, x0:x1] = rv.layers(0, z0, z1, (x0, x1, y0, y1))
        assert np.array_equal(full, ref)

    def test_a_region_grown_on_a_slice_is_one_voxel_thick(self, src_dir):
        from app.helpers.region_voxels import voxels_of
        spec = rs.clean_grown({"seed": [30, 20, 10], "plane": "xz", "lo": 500, "hi": 1500}, (W, H, D))
        g = rs.grow_plane(src_dir, spec, 0)
        rv = voxels_of(src_dir, "grown", spec)
        x0, x1, y0, y1, z0, z1 = rv.box(0)
        assert (y0, y1) == (20, 21)
        got = rv.layers(0, z0, z1, (x0, x1, y0, y1))[:, 0, :]        # (z, x)
        assert got.sum() == g["mask"].sum()
        assert np.array_equal(got[g["v0"] - z0: g["v0"] - z0 + g["mask"].shape[0], g["u0"] - x0: g["u0"] - x0 + g["mask"].shape[1]], g["mask"])
        assert rs.compute(src_dir, "grown", spec)["values"]["count"] == g["mask"].sum()

    def test_a_mask_in_memory_saves_and_reads_back(self, tmp_path):
        from app.helpers.region_grow import Mask, open_mask
        inside = np.zeros((5, 6, 20), dtype=bool)
        inside[1:4, 2:5, 11:17] = True
        inside[2, 3, 9] = True
        m = Mask.from_bool(inside, (3, 1, 2), 1, (2.0, 2.0, 2.0))
        # voxels x 9..16 (+3: 12..19), y 2..4 (+1: 3..5), z 1..3 (+2: 3..5); X starts on a multiple of 8
        assert m.origin == [8, 3, 3] and m.size == [12, 3, 3]
        m.save(tmp_path / "m.npz")
        back = open_mask(tmp_path / "m.npz")
        for z in range(back.size[2]):
            layer = back.layer(z)
            gz = back.origin[2] + z - 2
            want = inside[gz, back.origin[1] - 1: back.origin[1] - 1 + back.size[1], :]
            pad = np.zeros((back.size[1], back.size[0]), dtype=bool)
            for xx in range(back.size[0]):
                gx = back.origin[0] + xx - 3
                if 0 <= gx < 20:
                    pad[:, xx] = want[:, gx]
            assert np.array_equal(layer, pad)
        assert back.bbox0() == [[24, 40], [6, 12], [6, 12]]   # (its voxels, x 12..19, in level-0 voxels: twice)


# ------------------------------------------------------------------------------------------- files: labels and export

def path_of(full_url):
    """The path (and query) of a link the API made, for the test client."""
    from urllib.parse import urlsplit
    parts = urlsplit(full_url)
    return parts.path + (f"?{parts.query}" if parts.query else "")


def box_voxels(src_dir, spec, level=0):
    from app.helpers.region_voxels import voxels_of
    rv = voxels_of(src_dir, "box", rs.clean_spec("box", spec, (W, H, D)))
    return rv


class TestFiles:
    def test_the_label_image_of_a_region(self, client, editor, auth, volume, src_dir):
        made = create(client, auth(editor), volume, color="#00ff80")
        base = client.get(url(volume, "files"), headers=auth(editor)).json()["labels"]
        root = f"{path_of(base)}/{made['id']}/labels/v1"
        attrs = client.get(f"{root}/.zattrs").json()
        ms = attrs["multiscales"][0]
        assert [d["path"] for d in ms["datasets"]] == ["0", "1"] and [a["name"] for a in ms["axes"]] == ["z", "y", "x"]
        assert ms["datasets"][0]["coordinateTransformations"][0]["scale"] == [3.0, 2.0, 2.0]
        assert attrs["image-label"]["colors"] == [{"label-value": 1, "rgba": [0, 255, 128, 255]}]
        arr = client.get(f"{root}/0/.zarray").json()
        assert arr["shape"] == [D, H, W] and arr["chunks"] == [64, 64, 64] and arr["dtype"] == "|u1"
        rv = box_voxels(src_dir, BOX["spec"])
        x0, x1, y0, y1, z0, z1 = rv.box(0)                                  # 30..50, 27..43, 25..105
        res = client.get(f"{root}/0/1/0/0")                                  # z 64..127, y 0..63, x 0..63
        assert res.status_code == 200 and res.headers["content-encoding"] == "gzip"
        chunk = np.frombuffer(res.content, dtype=np.uint8).reshape(64, 64, 64)
        want = np.zeros((64, 64, 64), dtype=np.uint8)
        want[0:z1 - 64, y0:y1, x0:x1] = 1
        assert np.array_equal(chunk, want)
        empty = client.get(f"{root}/0/0/1/1")                                # (no voxel of the region: zeros, not a 404)
        assert empty.status_code == 200 and len(empty.content) == 64 ** 3 and not any(empty.content)
        assert client.get(f"{root}/0/9/0/0").status_code == 404             # (past the array's edge)
        assert client.get(f"{root}/7/.zarray").status_code == 404            # (no such level)
        assert client.get(f"{root.replace(base.rsplit('/', 1)[1], 'nonsense')}/.zattrs").status_code == 403

    def test_no_database_connection_is_held_while_a_file_is_made(self, client, editor, auth, volume, monkeypatch):
        # kiln asks for many label chunks at once: each holding a connection while its chunk was made (and the token
        # check opening another) emptied the pool ("QueuePool limit ... reached")
        from app.database import engine
        from app.helpers import region_export
        made = create(client, auth(editor), volume)
        base = client.get(url(volume, "files"), headers=auth(editor)).json()["labels"]
        before = engine.pool.checkedout()       # (what the test's own fixtures hold)
        held = []
        for name in ("label_chunk", "nrrd_stream", "write_tiff_zip", "write_labels_zip"):
            real = getattr(region_export, name)
            def spy(*a, _real=real, **k):
                held.append(engine.pool.checkedout())
                return _real(*a, **k)
            monkeypatch.setattr(region_export, name, spy)
        assert client.get(f"{path_of(base)}/{made['id']}/labels/v1/0/1/0/0").status_code == 200
        for fmt in ("nrrd", "tiff"):
            link = client.post(url(volume, made["id"], "export"), json={"format": fmt, "level": 0}, headers=auth(editor)).json()["url"]
            assert client.get(path_of(link)).status_code == 200
        link = client.post(url(volume, "export"), json={"format": "zarr", "level": 0}, headers=auth(editor)).json()["url"]
        assert client.get(path_of(link)).status_code == 200
        assert len(held) >= 4 and set(held) == {before}

    def test_a_mask_as_nrrd_tiff_and_every_region_as_zarr(self, client, editor, auth, volume, src_dir, tmp_path):
        import io
        import tifffile
        import zipfile
        from app.helpers import region_import
        made = create(client, auth(editor), volume)
        rv = box_voxels(src_dir, BOX["spec"])
        x0, x1, y0, y1, z0, z1 = rv.box(0)
        link = client.post(url(volume, made["id"], "export"), json={"format": "nrrd", "level": 0}, headers=auth(editor))
        assert link.status_code == 200, link.text
        assert link.json()["voxels"] == (x1 - x0) * (y1 - y0) * (z1 - z0)
        res = client.get(path_of(link.json()["url"]))
        assert res.status_code == 200 and "Pore_1" in res.headers["content-disposition"]
        (tmp_path / "m.nrrd").write_bytes(res.content)
        head = res.content.split(b"\n\n", 1)[0].decode()
        assert f"sizes: {x1 - x0} {y1 - y0} {z1 - z0}" in head
        assert f"space origin: ({(x0 + 0.5) * 2:g},{(y0 + 0.5) * 2:g},{(z0 + 0.5) * 3:g})" in head
        (arr, _info), = region_import.read_labels(tmp_path / "m.nrrd", "m.nrrd")
        assert arr.shape == (z1 - z0, y1 - y0, x1 - x0) and arr.all()      # (a box: every voxel of its box)

        link = client.post(url(volume, made["id"], "export"), json={"format": "tiff", "level": 1}, headers=auth(editor)).json()
        res = client.get(path_of(link["url"]))
        assert res.status_code == 200 and res.headers["content-type"] == "application/zip"
        assert "TIFF_slices.zip" in res.headers["content-disposition"]
        (tmp_path / "m.zip").write_bytes(res.content)
        w1, h1, d1 = rs.level_dims(rs.read_meta(src_dir), 1)
        with zipfile.ZipFile(tmp_path / "m.zip") as z:                      # (as the volume's TIFF stack export)
            names = sorted(n for n in z.namelist() if n.endswith(".tif"))
            folder = names[0].split("/")[0]
            assert len(names) == d1 and names[0] == f"{folder}/slice_0000.tif" and names[-1] == f"{folder}/slice_{d1 - 1:04d}.tif"
            assert all(i.compress_type == zipfile.ZIP_DEFLATED for i in z.infolist())
            info = json.loads(z.read(f"{folder}/metadata.json"))
            assert info["dimensions"] == [w1, h1, d1] and info["level"] == 1 and info["region"] == "Pore 1"
            stack = np.stack([tifffile.imread(io.BytesIO(z.read(n))) for n in names])
            assert info["voxelSize"] == [4.0, 4.0, 6.0] and info["unit"] is None   # (no length unit: no resolution tags)
        assert stack.shape == (d1, h1, w1) and set(np.unique(stack)) == {0, 255}
        b = rv.box(1)
        assert (stack == 255).sum() == rv.layers(1, b[4], b[5], b[:4]).sum()
        (lab, _info), = region_import.read_labels(tmp_path / "m.zip", "m.zip")   # (and reads back in)
        assert np.array_equal(lab, stack)

        create(client, auth(editor), volume, name="Pore 1", kind="ellipsoid")    # (the same name: two folders)
        link = client.post(url(volume, "export"), json={"format": "zarr", "level": 1}, headers=auth(editor)).json()
        res = client.get(path_of(link["url"]))
        assert res.status_code == 200
        (tmp_path / "all.zip").write_bytes(res.content)
        with zipfile.ZipFile(tmp_path / "all.zip") as z:
            names = z.namelist()
            labels = json.loads(z.read("Reg_regions.zarr/labels/.zattrs"))["labels"]
            assert labels == ["Pore_1", "Pore_1_2"] and "regions.csv" in names
            assert json.loads(z.read("Reg_regions.zarr/labels/Pore_1/1/.zarray"))["shape"] == [d1, h1, w1]
            assert any(n.startswith("Reg_regions.zarr/labels/Pore_1_2/1/") and n[-1].isdigit() for n in names)

    def test_who_may_export(self, client, editor, auth, volume, create_share, open_share):
        made = create(client, auth(editor), volume)
        guest = open_share(create_share(volume.id)["code"])
        assert client.post(url(volume, made["id"], "export"), json={"format": "nrrd"}, headers=guest).status_code == 403
        # ... yet the 3D view of the guest reads the label image
        base = client.get(url(volume, "files"), headers=guest).json()["labels"]
        assert client.get(f"{path_of(base)}/{made['id']}/labels/v/.zattrs").status_code == 200
        loaded = open_share(create_share(volume.id, can_download=True)["code"])
        assert client.post(url(volume, made["id"], "export"), json={"format": "nrrd"}, headers=loaded).status_code == 200

    def test_an_export_too_large_asks_for_a_coarser_level(self, client, editor, auth, volume, monkeypatch):
        made = create(client, auth(editor), volume)
        monkeypatch.setattr(settings, "REGION_GROW_VOXELS", 1000)
        res = client.post(url(volume, made["id"], "export"), json={"format": "tiff", "level": 0}, headers=auth(editor))
        assert res.status_code == 413 and "coarser level" in res.json()["detail"]


# ------------------------------------------------------------------------------------------------------------ import

def labels_volume(shape=(D, H, W)):
    lab = np.zeros(shape, dtype=np.uint16)
    d, h, w = shape
    lab[d // 4: d // 2, h // 4: h // 2, w // 4: w // 2] = 1
    lab[d // 2: d - 2, 2: h // 3, w // 2: w - 3] = 3
    return lab


def nrrd_bytes(arr, extra=""):
    import gzip as gz
    d, h, w = arr.shape
    head = (f"NRRD0004\ntype: unsigned short\ndimension: 3\nsizes: {w} {h} {d}\nencoding: gzip\nendian: little\n{extra}\n")
    return head.encode() + gz.compress(arr.astype("<u2").tobytes())


def nifti_bytes(arr):
    import struct
    d, h, w = arr.shape
    hdr = bytearray(352)
    struct.pack_into("<i", hdr, 0, 348)
    struct.pack_into("<8h", hdr, 40, 3, w, h, d, 1, 1, 1, 1)
    struct.pack_into("<h", hdr, 70, 512)          # uint16
    struct.pack_into("<h", hdr, 72, 16)
    struct.pack_into("<f", hdr, 108, 352.0)
    hdr[344:348] = b"n+1\x00"
    return bytes(hdr) + arr.astype("<u2").tobytes()


def upload(client, headers, volume, name, data):
    return client.post(url(volume, "import"), files={"file": (name, data, "application/octet-stream")}, headers=headers)


class TestImport:
    def _run(self, client, headers, volume, name, data):
        res = upload(client, headers, volume, name, data)
        assert res.status_code == 200, res.text
        task = client.get(f"/api/processing/tasks/{res.json()['id']}", headers=headers).json()
        return task

    def test_a_zip_of_tiff_slices_is_read_in_the_order_of_their_names(self, tmp_path):
        import io
        import zipfile
        from app.helpers import region_import
        lab = labels_volume((12, 8, 10))
        with zipfile.ZipFile(tmp_path / "seg.zip", "w") as z:
            for k in reversed(range(12)):                                    # (stored out of order; slice_2 before slice_10)
                buf = io.BytesIO()
                tifffile.imwrite(buf, lab[k])
                z.writestr(f"seg/slice_{k}.tif", buf.getvalue())
            z.writestr("seg/metadata.json", "{}")
        (got, _info), = region_import.read_labels(tmp_path / "seg.zip", "seg.zip")
        assert np.array_equal(got, lab)
        with zipfile.ZipFile(tmp_path / "bad.zip", "w") as z:
            z.writestr("notes.txt", "no slices")
        with pytest.raises(ValueError, match="no TIFF slices"):
            region_import.read_labels(tmp_path / "bad.zip", "bad.zip")

    def test_a_tiff_stack_makes_a_region_of_each_value(self, client, editor, auth, volume, src_dir, tmp_path):
        import io
        lab = labels_volume()
        buf = io.BytesIO()
        tifffile.imwrite(buf, lab)
        task = self._run(client, auth(editor), volume, "seg.tif", buf.getvalue())
        assert task["status"] == "ready", task["status_log"]
        assert task["kind"] == "region_import"
        regions = client.get(url(volume), headers=auth(editor)).json()
        assert [(r["name"], r["kind"]) for r in regions] == [("seg 1", "mask"), ("seg 3", "mask")]
        data = _data()
        for r, value in zip(regions, (1, 3)):
            inside = lab == value
            assert r["spec"]["label"] == value and r["spec"]["level"] == 0 and r["spec"]["source"] == "seg.tif"
            assert r["stats"]["values"]["count"] == inside.sum() and r["stats"]["values"]["mean"] == pytest.approx(data[inside].mean())
            zs, ys, xs = np.nonzero(inside)
            assert r["spec"]["bbox"] == [[int(xs.min()), int(xs.max()) + 1], [int(ys.min()), int(ys.max()) + 1],
                                         [int(zs.min()), int(zs.max()) + 1]]
        # slices for the panes, statistics again at level 1, and an imported region cannot change its voxels
        first = regions[0]
        mask = client.get(url(volume, first["id"], "mask") + f"?plane=xy&index={D // 3}", headers=auth(editor)).json()
        assert mask["width"] == W // 2 - W // 4 and mask["height"] == H // 2 - H // 4
        again = client.post(url(volume, first["id"], "stats"), json={"level": 1}, headers=auth(editor)).json()
        assert again["stats_state"] == "ready" and again["stats"]["level"] == 1
        bad = client.patch(url(volume, first["id"]), json={"spec": {"center": [1, 1, 1], "half": [1, 1, 1]}}, headers=auth(editor))
        assert bad.status_code == 400 and "imported" in bad.json()["detail"]
        assert client.patch(url(volume, first["id"]), json={"name": "Grain"}, headers=auth(editor)).status_code == 200
        assert create(client, auth(editor), volume, expect=400, kind="mask")["detail"].startswith("Regions of this kind")
        # deleting it deletes its mask
        from app.helpers.region_grow import mask_path
        path = mask_path(settings.VOLUMES_DIR / volume.slug, first["id"])
        assert path.is_file()
        client.delete(url(volume, first["id"]), headers=auth(editor))
        assert not path.is_file()
        assert not list((settings.PROCESSING_DIR / ".uploads").glob("region-import-*"))   # (the upload is gone)

    def test_a_slicer_segmentation_names_and_colours_them_and_a_coarser_size_is_that_level(self, client, editor, auth, volume, src_dir):
        w1, h1, d1 = rs.level_dims(rs.read_meta(src_dir), 1)
        lab = labels_volume((d1, h1, w1))
        extra = ("Segment0_Name:=Grain\nSegment0_Color:=1 0 0\nSegment0_LabelValue:=1\nSegment0_Layer:=0\n"
                 "Segment1_Name:=Pore\nSegment1_Color:=0 0.5 1\nSegment1_LabelValue:=3\nSegment1_Layer:=0\n")
        task = self._run(client, auth(editor), volume, "scan.seg.nrrd", nrrd_bytes(lab, extra))
        assert task["status"] == "ready", task["status_log"]
        regions = client.get(url(volume), headers=auth(editor)).json()
        assert [(r["name"], r["color"], r["spec"]["level"]) for r in regions] == [("Grain", "#ff0000", 1), ("Pore", "#0080ff", 1)]
        # the statistics were made at level 1; at level 0 the finer voxels count by nearest
        fine = client.post(url(volume, regions[0]["id"], "stats"), json={"level": 0}, headers=auth(editor)).json()["stats"]
        assert fine["values"]["count"] == pytest.approx((lab == 1).sum() * 8, rel=0.05)

    def test_nifti(self, client, editor, auth, volume):
        task = self._run(client, auth(editor), volume, "labels.nii", nifti_bytes(labels_volume()))
        assert task["status"] == "ready", task["status_log"]
        assert [r["name"] for r in client.get(url(volume), headers=auth(editor)).json()] == ["labels 1", "labels 3"]

    def test_what_cannot_be_imported(self, client, editor, reader, auth, volume, db, monkeypatch):
        import io
        buf = io.BytesIO()
        tifffile.imwrite(buf, np.ones((10, 20, 30), dtype=np.uint8))
        task = self._run(client, auth(editor), volume, "small.tif", buf.getvalue())
        assert task["status"] == "failed" and "levels are 90 × 70 × 140" in task["status_log"][-1]
        assert upload(client, auth(editor), volume, "x.png", b"123").status_code == 400
        empty = io.BytesIO()
        tifffile.imwrite(empty, np.zeros((D, H, W), dtype=np.uint8))
        task = self._run(client, auth(editor), volume, "none.tif", empty.getvalue())
        assert task["status"] == "failed" and "no labels" in task["status_log"][-1]
        monkeypatch.setattr(settings, "MAX_REGIONS_PER_VOLUME", 1)
        task = self._run(client, auth(editor), volume, "two.nii", nifti_bytes(labels_volume()))
        assert task["status"] == "failed" and "room for 1 more" in task["status_log"][-1]
        assert client.get(url(volume), headers=auth(editor)).json() == []
        from app.helpers.region_grow import mask_path
        assert not list((settings.VOLUMES_DIR / volume.slug / "regions").glob("*.npz")) if (settings.VOLUMES_DIR / volume.slug / "regions").exists() else True
        assert upload(client, auth(reader), volume, "a.nii", nifti_bytes(labels_volume())).status_code == 404   # (no access)


class TestExportThenImport:
    """What the viewer exports it reads back: the same voxels in the same place, with the region's name and colour."""

    SHAPES = [("Pore é", "#00ff80", "box", BOX["spec"]),
              ("Round, \"one\"", "#ff0080", "ellipsoid", BOX["spec"]),     # (overlaps the first)
              ("Flat", "#0080ff", "rectangle", {"plane": "xy", "index": 70, "thickness": 1, "points": [[5, 6], [80, 66]]})]

    def _file(self, client, headers, volume, region_id, fmt, level):
        target = url(volume, region_id, "export") if region_id else url(volume, "export")
        link = client.post(target, json={"format": fmt, "level": level}, headers=headers)
        assert link.status_code == 200, link.text
        res = client.get(path_of(link.json()["url"]))
        assert res.status_code == 200
        return res.content

    def _import(self, client, headers, volume, name, data):
        before = {r["id"] for r in client.get(url(volume), headers=headers).json()}
        res = upload(client, headers, volume, name, data)
        assert res.status_code == 200, res.text
        task = client.get(f"/api/processing/tasks/{res.json()['id']}", headers=headers).json()
        return task, [r for r in client.get(url(volume), headers=headers).json() if r["id"] not in before]

    def _voxels(self, volume, db, region_id, level):
        from app.helpers.region_voxels import voxels_of_row
        src_dir = settings.VOLUMES_DIR / volume.slug
        rv = voxels_of_row(src_dir, db.get(VolumeRegion, region_id), rs.read_meta(src_dir))
        w, h, d = rs.level_dims(rv.meta, level)
        out = np.zeros((d, h, w), dtype=bool)
        x0, x1, y0, y1, z0, z1 = rv.box(level)
        out[z0:z1, y0:y1, x0:x1] = rv.layers(level, z0, z1, (x0, x1, y0, y1))
        return out

    @pytest.mark.parametrize("level", [0, 1])
    @pytest.mark.parametrize("fmt,ext", [("nrrd", "nrrd"), ("tiff", "zip")])
    def test_one_region(self, client, editor, auth, volume, db, fmt, ext, level):
        name, color, kind, spec = self.SHAPES[1]
        made = create(client, auth(editor), volume, name=name, color=color, kind=kind, spec=spec)
        data = self._file(client, auth(editor), volume, made["id"], fmt, level)
        task, got = self._import(client, auth(editor), volume, f"download.{ext}", data)
        assert task["status"] == "ready", task["status_log"]
        assert [(r["name"], r["color"], r["kind"], r["spec"]["level"]) for r in got] == [(name, color, "mask", level)]
        want = self._voxels(volume, db, made["id"], level)
        assert want.any() and np.array_equal(self._voxels(volume, db, got[0]["id"], level), want)

    @pytest.mark.parametrize("level", [0, 1])
    def test_every_region(self, client, editor, auth, volume, db, level):
        made = [create(client, auth(editor), volume, name=n, color=c, kind=k, spec=s) for n, c, k, s in self.SHAPES]
        data = self._file(client, auth(editor), volume, None, "zarr", level)
        task, got = self._import(client, auth(editor), volume, "all.zip", data)
        assert task["status"] == "ready", task["status_log"]
        want = {m["id"]: self._voxels(volume, db, m["id"], level) for m in made}
        kept = [m for m in made if want[m["id"]].any()]                 # (a thin one may have no voxel at a coarse level)
        assert [(r["name"], r["color"]) for r in got] == [(m["name"], m["color"]) for m in kept] and len(kept) >= 2
        for r, m in zip(got, kept):
            assert np.array_equal(self._voxels(volume, db, r["id"], level), want[m["id"]])
            assert r["stats"]["values"]["count"] == want[m["id"]].sum()

    @pytest.mark.parametrize("level", [0, 1])
    def test_an_nrrd_exported_before_it_said_its_place(self, client, editor, auth, volume, db, level):
        # (placed by its space origin and directions; also a box that has the very size of a coarser level)
        for spec in (BOX["spec"], {"center": [50, 40, 75], "half": [22.5, 17.5, 35]}):
            made = create(client, auth(editor), volume, spec=spec)
            data = self._file(client, auth(editor), volume, made["id"], "nrrd", level)
            head, body = data.split(b"\n\n", 1)
            old = b"\n".join(l for l in head.split(b"\n") if not l.startswith(b"VolumeGallery_")) + b"\n\n" + body
            assert len(old) < len(data)
            task, got = self._import(client, auth(editor), volume, "old.nrrd", old)
            assert task["status"] == "ready", task["status_log"]
            assert np.array_equal(self._voxels(volume, db, got[0]["id"], level), self._voxels(volume, db, made["id"], level))

    def test_a_region_of_a_volume_of_another_size_is_refused(self, client, editor, auth, volume):
        made = create(client, auth(editor), volume)
        data = self._file(client, auth(editor), volume, made["id"], "nrrd", 0)
        other = data.replace(f"VolumeGallery_LevelSize:={W} {H} {D}".encode(), f"VolumeGallery_LevelSize:={W + 1} {H} {D}".encode())
        assert other != data
        task, got = self._import(client, auth(editor), volume, "other.nrrd", other)
        assert task["status"] == "failed" and not got and f"The labels are {W + 1} x" in task["status_log"][-1]


class TestObjects:
    """A region exported as a VG object: its shape by position and size, for any volume."""

    _file, _import = TestExportThenImport._file, TestExportThenImport._import
    TURNED = {"center": [40, 35, 65], "half": [10, 8, 40], "axis": "y", "rotation": [0.9238795, 0, 0.3826834, 0]}
    FLAT = {"plane": "xz", "index": 30, "thickness": 5, "points": [[10, 20], [60, 30.5], [40, 100]]}

    def _meta(self, volume, **changes):
        """The volume's volume.json with other values (a dataset of another size, voxel size or unit)."""
        path = settings.VOLUMES_DIR / volume.slug / "volume.json"
        meta = json.loads(path.read_text(encoding="utf-8"))
        meta.update(changes)
        path.write_text(json.dumps(meta), encoding="utf-8")

    @pytest.mark.parametrize("kind,spec", [("box", BOX["spec"]), ("cylinder", TURNED), ("polygon", FLAT),
                                           ("ellipse", {"plane": "xy", "index": 0, "thickness": 4, "points": [[5, 6], [80, 66]]})])
    def test_a_shape_comes_back_as_the_same_editable_shape(self, client, editor, auth, volume, kind, spec):
        made = create(client, auth(editor), volume, name="Tëst ř µ", color="#00ff80", description="Why", kind=kind, spec=spec)
        data = self._file(client, auth(editor), volume, made["id"], "object", 0)
        doc = json.loads(data)
        assert doc["format"] == "volume-gallery-object" and len(data) < 2000
        if kind == "box":                                       # (physical: voxels of 2 x 2 x 3)
            assert doc["objects"][0]["position"] == [80, 70, 195] and doc["objects"][0]["size"] == [40, 32, 240]
        task, (got,) = self._import(client, auth(editor), volume, "x.vgobj", data)
        assert task["status"] == "ready", task["status_log"]
        assert [got[k] for k in ("name", "color", "description", "kind", "spec")] == [made[k] for k in ("name", "color", "description", "kind", "spec")]
        assert (got["stats"] or {}).get("values") == (made["stats"] or {}).get("values")
        assert client.patch(url(volume, got["id"]), json={"spec": got["spec"]}, headers=auth(editor)).status_code == 200

    def test_in_another_dataset_it_keeps_its_physical_position_and_size(self, client, editor, auth, volume):
        self._meta(volume, unit="um")
        box = create(client, auth(editor), volume)
        flat = create(client, auth(editor), volume, kind="polygon", spec=self.FLAT)
        files = [self._file(client, auth(editor), volume, r["id"], "object", 0) for r in (box, flat)]
        self._meta(volume, unit="mm", voxelSpacing=[0.001, 0.004, 0.003])   # (2 x 2 x 3 um before)
        (_, (b,)), (_, (f,)) = [self._import(client, auth(editor), volume, "x.vgobj", d) for d in files]
        assert b["spec"]["center"] == [80, 17.5, 65] and b["spec"]["half"] == [20, 4, 40]
        assert f["spec"]["points"] == [[20, 20], [120, 30.5], [80, 100]]
        assert f["spec"]["thickness"] == 2 and f["spec"]["index"] == 14      # (56..66 um: slices 14 and 15, 56..64)
        self._meta(volume, unit=None, voxelSpacing=[1, 1, 1])                # (no length here: in voxels)
        task, (v,) = self._import(client, auth(editor), volume, "x.vgobj", files[0])
        assert v["spec"] == box["spec"] and any("kept in voxels" in line for line in task["status_log"])

    @pytest.mark.parametrize("kind,spec", [("box", BOX["spec"]), ("rectangle", {"plane": "xy", "index": 130, "thickness": 1, "points": [[5, 6], [80, 66]]})])
    def test_nothing_is_checked_against_the_dataset(self, client, editor, auth, volume, kind, spec):
        made = create(client, auth(editor), volume, kind=kind, spec=spec)
        data = self._file(client, auth(editor), volume, made["id"], "object", 0)
        self._meta(volume, voxelSpacing=[0.1, 0.1, 0.1])                      # (the volume is now far smaller: all outside)
        task, (got,) = self._import(client, auth(editor), volume, "x.vgobj", data)
        assert task["status"] == "ready" and any("outside this volume" in line for line in task["status_log"])
        res = client.post(url(volume, got["id"], "stats"), json={"level": 0}, headers=auth(editor))
        assert res.status_code == 422                                         # (no voxel to measure: said, not an error)
        back = self._file(client, auth(editor), volume, got["id"], "object", 0)
        assert json.loads(back)["objects"][0]["position"] == pytest.approx(json.loads(data)["objects"][0]["position"], abs=0.11)

    def test_every_shape_in_one_file(self, client, editor, auth, volume, db):
        made = [create(client, auth(editor), volume, name=n, kind=k, spec=s)
                for n, k, s in (("A", "box", BOX["spec"]), ("B", "cylinder", self.TURNED), ("C", "polygon", self.FLAT), ("D", "box", BOX["spec"]))]
        row = db.get(VolumeRegion, made[3]["id"])                             # (voxels: left out, and said)
        row.kind = "mask"
        db.add(row); db.commit()
        ask = lambda: client.post(url(volume, "export"), json={"format": "object"}, headers=auth(editor))   # noqa: E731
        assert ask().json()["left_out"] == 1
        data = self._file(client, auth(editor), volume, None, "object", 0)
        assert [o["name"] for o in json.loads(data)["objects"]] == ["A", "B", "C"]
        task, got = self._import(client, auth(editor), volume, "all.vgobj", data)
        assert task["status"] == "ready", task["status_log"]
        assert [(r["name"], r["kind"], r["spec"]) for r in got] == [(m["name"], m["kind"], m["spec"]) for m in made[:3]]
        for r in made[:3] + got:
            client.delete(url(volume, r["id"]), headers=auth(editor))
        assert ask().status_code == 400 and "No region here is a shape" in ask().json()["detail"]

    def test_what_is_not_an_object(self, client, editor, auth, volume, db):
        made = create(client, auth(editor), volume)
        doc = json.loads(self._file(client, auth(editor), volume, made["id"], "object", 0))
        bad = [b"\x00\x01", b"[]", b"{}", json.dumps({**doc, "version": 99}).encode(), json.dumps({**doc, "objects": []}).encode()]
        for change in ({"kind": "mask"}, {"size": [1, 0, 1]}, {"position": [1, 2]}, {"position": [1, 2, 1e300]}, {"size": "big"}):
            bad.append(json.dumps({**doc, "objects": [doc["objects"][0], {**doc["objects"][0], **change}]}).encode())
        bad.append(json.dumps(doc).replace("[80", "[NaN").encode())
        for data in bad:
            task, got = self._import(client, auth(editor), volume, "x.vgobj", data)
            assert task["status"] == "failed" and not got and "Failed: " in task["status_log"][-1], data[:80]
        row = db.get(VolumeRegion, made["id"])                                # (voxels have no shape to export)
        row.kind = "mask"
        db.add(row); db.commit()
        res = client.post(url(volume, made["id"], "export"), json={"format": "object"}, headers=auth(editor))
        assert res.status_code == 400 and "not a shape" in res.json()["detail"]


# ------------------------------------------------------------------------------------------------------- statistics API

class TestStatisticsApi:
    """helpers/stats.py: one catalogue and accumulator for every region; routers/stats.py: the API."""

    def test_the_accumulator_gives_what_numpy_gives_fed_in_any_chunks_and_merged(self):
        from app.helpers import stats
        rng = np.random.default_rng(3)
        v = rng.integers(30000, 30400, size=100_001).astype(np.uint16)     # (16-bit data far from 0: the shifted sums)
        one = stats.Accumulator()
        for part in np.array_split(v, 7):
            one.add(part)
        halves = [stats.Accumulator(), stats.Accumulator()]
        halves[0].add(v[:40_000]); halves[1].add(v[40_000:])
        halves[0].merge(halves[1])
        for acc in (one, halves[0]):
            got = acc.values(2.0)
            assert got["count"] == v.size and got["volume"] == v.size * 2.0
            assert got["mean"] == pytest.approx(v.mean(), rel=1e-12) and got["sd"] == pytest.approx(v.std(ddof=1), rel=1e-9)
            assert (got["min"], got["max"], got["median"]) == (v.min(), v.max(), np.median(v))
            assert acc.exact() == {"median": True}
        few = stats.Accumulator(["mean"])                                   # (only what is asked, plus count and volume)
        few.add(v)
        assert set(few.values(1.0)) == {"count", "volume", "mean"} and few.exact() == {}
        with pytest.raises(ValueError, match="Unknown statistics: nope"):
            stats.Accumulator(["mean", "nope"])
        assert "area" not in stats.keys_of(["area", "mean"])                # (slice-only: worked out from the shape)

    def test_the_median_of_a_very_large_region_is_taken_from_a_regular_subsample(self, monkeypatch):
        from app.helpers import stats
        monkeypatch.setattr(stats, "SAMPLE_CAP", 1000)
        v = np.arange(10_000, dtype=np.float32)
        acc = stats.Accumulator()
        for part in np.array_split(v, 13):
            acc.add(part)
        assert acc.stride == 16 and acc.exact() == {"median": False}
        assert acc.values(1.0)["median"] == pytest.approx(np.median(v[::16]))   # (every 16th value: no bias)

    def test_statistics_stored_before_the_catalogue_are_read_as_values(self, db, client, editor, auth, volume):
        made = create(client, auth(editor), volume)
        row = db.get(VolumeRegion, made["id"])
        row.stats = json.dumps({"count": 5, "mean": 2.5, "volume": 60.0, "level": 0, "voxel_size": [2, 2, 3], "unit": None,
                                "computed_at": "2026-12-01T00:00:00+00:00", "seconds": 0.1})
        db.add(row); db.commit()
        got = client.get(url(volume, made["id"]), headers=auth(editor)).json()["stats"]
        assert got["values"] == {"count": 5, "volume": 60.0, "mean": 2.5} and got["exact"] == {}

    def test_the_catalogue_and_the_statistics_of_a_region_or_a_shape(self, client, editor, auth, volume, src_dir, create_share, open_share):
        cat = client.get("/api/stats/catalogue").json()["stats"]
        keys = [s["key"] for s in cat]
        assert keys[:4] == ["count", "area", "volume", "mean"] and {"sd", "min", "max", "median"} <= set(keys)
        assert {s["key"]: s["scope"] for s in cat}["perimeter"] == "slice"
        rv = box_voxels(src_dir, BOX["spec"])
        x0, x1, y0, y1, z0, z1 = rv.box(0)
        inside = _data()[z0:z1, y0:y1, x0:x1].astype(np.float64)
        # a saved region: stored in it, every default statistic
        made = create(client, auth(editor), volume)
        res = client.post(f"/api/volumes/{volume.id}/stats", json={"selection": {"region_id": made["id"]}, "level": 0}, headers=auth(editor))
        assert res.status_code == 200, res.text
        got = res.json()
        assert got["state"] == "ready" and got["region_id"] == made["id"]
        v = got["stats"]["values"]
        assert v["count"] == inside.size and v["mean"] == pytest.approx(inside.mean()) and v["sd"] == pytest.approx(inside.std(ddof=1))
        assert (v["min"], v["max"], v["median"]) == (inside.min(), inside.max(), np.median(inside))
        assert client.get(url(volume, made["id"]), headers=auth(editor)).json()["stats"]["values"]["sd"] == pytest.approx(v["sd"])
        # a shape given here: computed, stored nowhere; only the keys asked for
        shape = {"selection": {"kind": "box", "spec": BOX["spec"]}, "keys": ["mean", "max"]}
        res = client.post(f"/api/volumes/{volume.id}/stats", json=shape, headers=auth(editor))
        assert res.status_code == 200, res.text
        assert res.json()["stats"]["values"] == {"count": inside.size, "volume": pytest.approx(inside.size * 12), "mean": pytest.approx(inside.mean()), "max": inside.max()}
        assert client.post(f"/api/volumes/{volume.id}/stats", json={**shape, "keys": ["bogus"]}, headers=auth(editor)).status_code == 400
        assert client.post(f"/api/volumes/{volume.id}/stats", json={"selection": {}}, headers=auth(editor)).status_code == 400
        guest = open_share(create_share(volume.id)["code"])
        assert client.post(f"/api/volumes/{volume.id}/stats", json=shape, headers=guest).status_code == 403

    def test_a_shape_too_large_to_compute_at_once_is_refused_and_a_saved_region_becomes_a_task(self, client, editor, auth, volume, monkeypatch):
        monkeypatch.setattr(settings, "REGION_SYNC_VOXELS", 1000)
        res = client.post(f"/api/volumes/{volume.id}/stats", json={"selection": {"kind": "box", "spec": BOX["spec"]}}, headers=auth(editor))
        assert res.status_code == 413 and "save it as a region" in res.json()["detail"]
        made = create(client, auth(editor), volume)
        res = client.post(f"/api/volumes/{volume.id}/stats", json={"selection": {"region_id": made["id"]}, "keys": ["median"]}, headers=auth(editor))
        assert res.status_code == 200, res.text
        got = res.json()
        assert got["task_id"] and (got["state"] in ("queued", "running") or got["stats"]["values"]["median"] is not None)
        done = client.get(url(volume, made["id"]), headers=auth(editor)).json()
        assert done["stats_state"] == "ready" and set(done["stats"]["values"]) == {"count", "volume", "median"}


def slice_reference(kind, spec, data):
    """The voxels of a slice region by hand, with the viewer's rule (frontend/js/slice/roi.js forEachSpan)."""
    iu, iv, n = rs.PLANES[spec["plane"]]
    pts = np.array(spec["points"], dtype=float)
    dims = data.shape[::-1]                                  # (x, y, z)
    first = spec["index"] - (spec["thickness"] - 1) // 2
    mask = np.zeros(data.shape, dtype=bool)                  # (z, y, x)
    for i in range(dims[iu]):
        for j in range(dims[iv]):
            u, v = i + 0.5, j + 0.5
            if kind == "rectangle":
                ok = pts[:, 0].min() <= u < pts[:, 0].max() and pts[:, 1].min() <= v < pts[:, 1].max()
            elif kind == "ellipse":
                cu, cv = pts[:, 0].mean(), pts[:, 1].mean()
                ru, rv = np.ptp(pts[:, 0]) / 2, np.ptp(pts[:, 1]) / 2
                ok = ((u - cu) / ru) ** 2 + ((v - cv) / rv) ** 2 <= 1
            else:
                xs = sorted(xa + (v - ya) / (yb - ya) * (xb - xa) for (xa, ya), (xb, yb) in zip(pts, np.roll(pts, -1, axis=0))
                            if (ya <= v < yb) or (yb <= v < ya))
                ok = any(xs[k] <= u < xs[k + 1] for k in range(0, len(xs) - 1, 2))
            if not ok:
                continue
            for k in range(max(0, first), min(dims[n], first + spec["thickness"])):
                idx = [0, 0, 0]
                idx[iu], idx[iv], idx[n] = i, j, k
                mask[idx[2], idx[1], idx[0]] = True
    return mask


SLICES = [
    ("rectangle", {"plane": "xy", "index": 70, "thickness": 1, "points": [[10.3, 5.6], [40.5, 30.5]]}),
    ("ellipse", {"plane": "xz", "index": 20, "thickness": 5, "points": [[5, 60], [45, 130]]}),
    ("polygon", {"plane": "yz", "index": 89, "thickness": 4, "points": [[2, 3], [60, 10], [30, 120], [10, 50]]}),
]


class TestSliceRegions:
    """Rectangles, ellipses and polygons drawn on one slice, through a thickness (helpers/region_voxels.SliceVoxels)."""

    @pytest.mark.parametrize("kind,spec", SLICES)
    def test_the_voxels_are_those_the_viewer_measures(self, src_dir, kind, spec):
        from app.helpers import region_voxels as rv
        data = level_data(src_dir, 0)
        clean = rs.clean_spec(kind, spec, data.shape[::-1])
        want = slice_reference(kind, clean, data)
        got = rv.stats_of(src_dir, rv.voxels_of(src_dir, kind, clean), 0)
        vals = data[want].astype(np.float64)
        v = got["values"]
        assert v["count"] == want.sum() > 0
        assert v["mean"] == pytest.approx(vals.mean()) and (v["min"], v["max"]) == (vals.min(), vals.max())
        iu, iv, n = rs.PLANES[clean["plane"]]
        layers = len({int(i) for i in np.argwhere(want)[:, 2 - n]})
        assert v["area"] == pytest.approx(want.sum() / layers * SPACING[iu] * SPACING[iv])     # (one slice's)
        assert v["equivalent_diameter"] == pytest.approx(2 * np.sqrt(v["area"] / np.pi))
        assert v["perimeter"] > 0 and "area" in got["keys"]

    def test_a_thick_region_is_cut_to_the_volume_and_the_shape_is_checked(self, src_dir):
        from app.helpers import region_voxels as rv
        spec = rs.clean_spec("rectangle", {"plane": "xy", "index": 1, "thickness": 7, "points": [[0, 0], [5, 5]]}, (W, H, D))
        assert rv.voxels_of(src_dir, "rectangle", spec).box(0)[4:] == (0, 5)     # (slices -2..4: 0..4 are there)
        for index in (0, 1, D - 1):                                              # (as thick as one likes: the whole volume)
            spec = rs.clean_spec("rectangle", {"plane": "xy", "index": index, "thickness": 10 ** 12, "points": [[0, 0], [5, 5]]}, (W, H, D))
            assert rv.voxels_of(src_dir, "rectangle", spec).box(0)[4:] == (0, D)
        for kind, bad, msg in [
            ("polygon", {"plane": "xy", "index": 1, "points": [[0, 0], [5, 5]]}, "3 to"),
            ("rectangle", {"plane": "xy", "index": 1, "points": [[0, 0], [5, 5], [6, 6]]}, "two opposite corners"),
            ("rectangle", {"plane": "xy", "index": D, "points": [[0, 0], [5, 5]]}, "slice is outside"),
            ("ellipse", {"plane": "xy", "index": 1, "thickness": -3, "points": [[0, 0], [5, 5]]}, "thickness"),
            ("rectangle", {"plane": "xy", "index": 1, "points": [[200, 0], [205, 5]]}, "outside the volume"),
            ("ellipse", {"plane": "ab", "index": 1, "points": [[0, 0], [5, 5]]}, "plane"),
        ]:
            with pytest.raises(ValueError, match=msg):
                rs.clean_spec(kind, bad, (W, H, D))

    def test_saved_with_its_statistics_and_kept_a_slice_region(self, client, db, volume, editor, auth):
        grant(db, volume, editor)
        h = auth(editor)
        kind, spec = SLICES[1]
        r = create(client, h, volume, name="E", kind=kind, spec=spec)
        assert r["kind"] == "ellipse" and r["spec"]["thickness"] == 5 and r["stats"]["level"] == 0
        assert {"count", "area", "perimeter", "sd", "median"} <= set(r["stats"]["values"])
        moved = client.patch(url(volume, r["id"]), json={"kind": "rectangle"}, headers=h)
        assert moved.status_code == 200 and moved.json()["kind"] == "rectangle"
        assert moved.json()["stats"]["values"]["count"] > r["stats"]["values"]["count"]        # (the rectangle around it)
        res = client.patch(url(volume, r["id"]), json={"kind": "box"}, headers=h)
        assert res.status_code == 400 and "slice region" in res.json()["detail"]
        inline = client.post(f"/api/volumes/{volume.id}/stats", headers=h, json={"selection": {"kind": kind, "spec": spec}})
        assert inline.status_code == 200 and inline.json()["stats"]["values"]["count"] == r["stats"]["values"]["count"]
        files = client.get(url(volume, "files"), headers=h)
        assert files.status_code == 200
