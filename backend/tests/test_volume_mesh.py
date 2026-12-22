"""Meshes made from a volume: the surface of a threshold range found by marching cubes, brick layer by brick layer
(helpers/volume_mesh.py), and the processing task that makes it a mesh dataset of the volume's project."""
import json
import shutil

import numpy as np
import pytest
import tifffile
from sqlmodel import select

from app import processing
from app.config import settings
from app.helpers import mesh as mesh_helpers, volume_mesh as vm
from app.helpers.volume import decompose_tiff_stack
from app.models import AssetStatus, Mesh, ProcessingTask, ProjectAccess, TaskStatus

W, H, D = 96, 84, 150            # three brick layers along Z, so the seams between them are crossed
CENTRE, RADIUS = (47.3, 41.2, 75.1), 30.0
EDGE = 20000                     # the sphere's surface is where the data crosses this value


def _sphere():
    z, y, x = np.mgrid[0:D, 0:H, 0:W]
    r = np.sqrt((x - CENTRE[0]) ** 2 + (y - CENTRE[1]) ** 2 + (z - CENTRE[2]) ** 2)
    return np.clip(EDGE + EDGE * np.tanh((RADIUS - r) / 2.0), 0, 65535).astype(np.uint16)


@pytest.fixture(scope="module")
def sphere_dir():
    root = settings.DATA_DIR.parent / "mesh-src"
    shutil.rmtree(root, ignore_errors=True)
    (root / "src").mkdir(parents=True)
    vox = _sphere()
    for k in range(D):
        tifffile.imwrite(root / "src" / f"s_{k:04d}.tif", vox[k])
    decompose_tiff_stack(root / "src", root / "vol", spacing=(2, 2, 3), max_lod=1, log=lambda _m: None)
    return root / "vol"


def read_ply(path):
    """(vertices, faces) of the binary PLY write_ply makes."""
    data = path.read_bytes()
    head, body = data.split(b"end_header\n", 1)
    lines = head.decode().splitlines()
    nv = int(next(l for l in lines if l.startswith("element vertex")).split()[-1])
    nf = int(next(l for l in lines if l.startswith("element face")).split()[-1])
    verts = np.frombuffer(body[: nv * 12], dtype="<f4").reshape(nv, 3)
    rec = np.frombuffer(body[nv * 12:], dtype=[("n", "u1"), ("i", "<i4", (3,))], count=nf)
    assert (rec["n"] == 3).all()
    return verts, rec["i"]


def signed_volume(verts, faces):
    a, b, c = (verts[faces[:, i]].astype(np.float64) for i in range(3))
    return float(np.einsum("ij,ij->i", a, np.cross(b, c)).sum() / 6.0)


def open_edges(faces):
    """Edges used by one triangle only (a closed surface has none)."""
    e = np.sort(np.concatenate([faces[:, [0, 1]], faces[:, [1, 2]], faces[:, [2, 0]]]), axis=1)
    _u, counts = np.unique(e, axis=0, return_counts=True)
    return int((counts == 1).sum())


class TestTheSurface:
    def test_a_sphere_is_closed_across_the_layer_seams_faces_outward_and_has_the_right_volume(self, sphere_dir, tmp_path):
        out = tmp_path / "s.ply"
        result = vm.run_surface(sphere_dir, 0, EDGE, None, out, tmp_path / "scratch")
        verts, faces = read_ply(out)
        assert result["faces"] == len(faces) and result["pieces"] == 1
        assert open_edges(faces) == 0
        expected = 4 / 3 * np.pi * RADIUS ** 3 * 2 * 2 * 3          # voxels of 2 x 2 x 3 units
        assert signed_volume(verts, faces) == pytest.approx(expected, rel=0.01)   # positive: the triangles face outward
        # physical coordinates: the centre of voxel i is at (i + 0.5) * size
        centre = verts.mean(axis=0)
        assert centre == pytest.approx([(CENTRE[0] + 0.5) * 2, (CENTRE[1] + 0.5) * 2, (CENTRE[2] + 0.5) * 3], abs=0.3)
        assert not list((tmp_path / "scratch").glob("surface.*"))     # (the layer files are gone)

    def test_a_part_of_the_volume_is_closed_where_it_is_cut_or_left_open(self, sphere_dir, tmp_path):
        region = (0, W, 0, H, 0, 75)                                    # the lower half of the sphere (z < 75.1)
        vm.run_surface(sphere_dir, 0, EDGE, None, tmp_path / "c.ply", tmp_path, region=region)
        verts, faces = read_ply(tmp_path / "c.ply")
        assert open_edges(faces) == 0 and signed_volume(verts, faces) > 0
        vm.run_surface(sphere_dir, 0, EDGE, None, tmp_path / "o.ply", tmp_path, region=region, close=False)
        _v, open_faces = read_ply(tmp_path / "o.ply")
        assert open_edges(open_faces) > 0

    def test_a_range_makes_a_shell_with_two_pieces_and_keep_takes_the_largest(self, sphere_dir, tmp_path):
        result = vm.run_surface(sphere_dir, 0, 10000, 30000, tmp_path / "shell.ply", tmp_path, sigma=1.0)
        assert result["pieces"] == 2 and result["kept"] == 2
        result = vm.run_surface(sphere_dir, 0, 10000, 30000, tmp_path / "outer.ply", tmp_path, sigma=1.0, keep=1)
        verts, faces = read_ply(tmp_path / "outer.ply")
        assert result["kept"] == 1 and result["dropped_faces"] > 0 and open_edges(faces) == 0
        assert verts[:, 0].max() - verts[:, 0].min() > 2 * RADIUS * 2   # the outer surface, wider than the sphere

    def test_nothing_in_range_and_too_many_triangles_stop_with_a_message(self, sphere_dir, tmp_path):
        with pytest.raises(vm.SurfaceAborted, match="no surface"):
            vm.run_surface(sphere_dir, 0, 65000, None, tmp_path / "x.ply", tmp_path)
        with pytest.raises(vm.SurfaceAborted, match="VG_VOLUME_MESH_MAX_FACES"):
            vm.run_surface(sphere_dir, 0, EDGE, None, tmp_path / "x.ply", tmp_path, max_faces=1000)

    def test_the_estimate_from_a_coarser_level_is_close(self, sphere_dir, tmp_path, monkeypatch):
        real = vm.run_surface(sphere_dir, 0, EDGE, None, tmp_path / "s.ply", tmp_path)
        monkeypatch.setattr(vm, "SAMPLE_VOXELS", 200_000)                # level 0 has 1.2 M: the estimate runs on level 1
        est = vm.estimate(sphere_dir, 0, EDGE, None)
        assert est["sample_level"] == 1 and est["pieces"] == 1
        assert est["faces"] == pytest.approx(real["faces"], rel=0.1)
        assert est["fraction"] == pytest.approx(real["inside_voxels"] / real["voxels"], rel=0.05)

    def test_threshold_cleaning(self):
        assert vm.clean_threshold(100, 65535, "uint16") == (100.0, None)     # the top of the range is no bound
        assert vm.clean_threshold(-5, 300, "uint8") == (0.0, None)
        assert vm.clean_threshold(10, 20, "uint8") == (10.0, 20.0)
        with pytest.raises(ValueError):
            vm.clean_threshold(20, 10, "uint8")
        with pytest.raises(ValueError):
            vm.clean_threshold("x", None, "uint8")


# ------------------------------------------------------------------------------------------- the task

@pytest.fixture
def make_sphere(db, sphere_dir, make_project):
    from app.models import Volume

    def _make(slug="ball", project=None):
        project = project or make_project("proj-a")
        shutil.copytree(sphere_dir, settings.VOLUMES_DIR / slug)
        volume = Volume(slug=slug, title="Ball", status=AssetStatus.ready, num_lod_levels=1, project_id=project.id, tags="ct")
        db.add(volume)
        db.commit()
        db.refresh(volume)
        return volume
    return _make


@pytest.fixture
def fake_nexus(monkeypatch):
    """nxsbuild is not on the test machine: the conversion to the viewer's format writes a stand-in file."""
    def convert(work_dir, mesh_dir, log):
        assert (mesh_dir / "_upload.ply").exists()
        (mesh_dir / "mesh.nxz").write_bytes(b"nexus")
        return mesh_dir / "mesh.nxz"
    monkeypatch.setattr(mesh_helpers, "convert_mesh_to_nxz", convert)


def ask(client, headers, volume, **body):
    return client.post(f"/api/processing/volume-mesh/{volume.id}", json={"level": 0, "lo": EDGE, **body}, headers=headers)


class TestTheTask:
    def test_the_mesh_is_a_new_ready_dataset_of_the_project(self, client, make_sphere, editor, auth, db, fake_nexus):
        volume = make_sphere()
        res = ask(client, auth(editor), volume, smooth=3, target_faces=4000, min_faces=10)
        assert res.status_code == 200, res.text
        task = client.get(f"/api/processing/tasks/{res.json()['id']}", headers=auth(editor)).json()
        assert task["status"] == "ready", task["status_log"]
        assert task["kind"] == "volume_mesh" and task["volume_id"] == volume.id and task["expires_at"] is None
        assert task["progress_done"] == task["progress_total"] and task["result_bytes"] > 0
        mesh = db.get(Mesh, task["params"]["mesh_id"])
        db.refresh(mesh)
        assert mesh.status == AssetStatus.ready and mesh.project_id == volume.project_id and mesh.tags == "ct"
        assert mesh.derived_from_id == volume.id and json.loads(mesh.derived_spec)["lo"] == EDGE and mesh.file_extension == "ply"
        assert mesh.title == "Ball mesh \u2265 20000" and "threshold" in mesh.description
        head = (settings.MESHES_DIR / mesh.slug / "_upload.ply").read_bytes().split(b"end_header")[0].decode()
        faces = int(next(l for l in head.splitlines() if l.startswith("element face")).split()[-1])
        assert 3000 < faces <= 4000                                      # simplified (by MeshLab, which wrote the file)
        listed = client.get("/api/meshes", headers=auth(editor)).json()
        assert [m["id"] for m in listed] == [mesh.id]
        # a mesh made here is followed as a task, not listed among the imports
        assert client.get("/api/processing/imports", headers=auth(editor)).json() == []
        from app import workdir
        assert not workdir.job_dir("meshes", mesh.slug).exists()        # the scratch folder is gone

    def test_options_and_estimate(self, client, make_sphere, editor, reader, auth, db):
        volume = make_sphere()
        options = client.get(f"/api/processing/volume-mesh/{volume.id}", headers=auth(editor)).json()
        assert options["can_process"] is True and options["data_type"] == "uint16" and options["data_max"] == 65535
        assert [lv["level"] for lv in options["levels"]] == [0, 1] and options["default_level"] == 0
        est = client.post(f"/api/processing/volume-mesh/{volume.id}/estimate", json={"level": 0, "lo": EDGE}, headers=auth(editor)).json()
        assert est["allowed"] and est["faces"] > 1000 and 0 < est["fraction"] < 0.2 and est["pieces"] == 1

    def test_who_may(self, client, make_sphere, editor, reader, auth, db, make_project, fake_nexus):
        project = make_project("proj-a")
        volume = make_sphere(project=project)
        assert ask(client, auth(reader), volume).status_code == 404               # cannot see it
        db.add(ProjectAccess(project_id=project.id, user_id=reader.id))
        db.commit()
        assert client.get(f"/api/processing/volume-mesh/{volume.id}", headers=auth(reader)).json()["can_process"] is False
        assert ask(client, auth(reader), volume).status_code == 403
        client.patch(f"/api/projects/{project.id}/access/{reader.id}", json={"can_process": True}, headers=auth(editor))
        res = ask(client, auth(reader), volume)
        assert res.status_code == 200, res.text
        assert client.get(f"/api/processing/tasks/{res.json()['id']}", headers=auth(reader)).json()["status"] == "ready"

    def test_bad_requests(self, client, make_sphere, editor, auth, monkeypatch):
        volume = make_sphere()
        assert ask(client, auth(editor), volume, level=5).status_code == 400
        assert ask(client, auth(editor), volume, lo=30000, hi=100).status_code == 422
        assert ask(client, auth(editor), volume, sigma=9).status_code == 422
        assert ask(client, auth(editor), volume, region={"z0": 50, "z1": 50}).status_code == 422
        monkeypatch.setattr(settings, "VOLUME_MESH_MAX_TARGET_FACES", 100)
        assert ask(client, auth(editor), volume, target_faces=1000).status_code == 422

    def test_a_failed_run_keeps_the_row_as_failed_and_stopping_removes_it(self, client, make_sphere, editor, auth, db, monkeypatch, fake_nexus):
        volume = make_sphere()
        failed = ask(client, auth(editor), volume, lo=65000).json()         # nothing above 65000: no surface
        failed = client.get(f"/api/processing/tasks/{failed['id']}", headers=auth(editor)).json()
        assert failed["status"] == "failed" and "no surface" in failed["status_log"][-1]
        mesh = db.get(Mesh, failed["params"]["mesh_id"])
        db.refresh(mesh)
        assert mesh.status == AssetStatus.failed and list((settings.MESHES_DIR / mesh.slug).iterdir()) == []
        # a queued one that is deleted takes its unfinished mesh with it
        monkeypatch.setattr(processing, "run_task", lambda _id: None)
        queued = ask(client, auth(editor), volume, title="Second").json()
        assert queued["status"] == "queued"
        assert client.delete(f"/api/processing/tasks/{queued['id']}", headers=auth(editor)).status_code == 200
        assert db.exec(select(Mesh).where(Mesh.title == "Second")).first() is None
        assert not (settings.MESHES_DIR / queued["params"]["mesh_slug"]).exists()

    def test_deleting_the_source_takes_an_unfinished_mesh_with_it_and_leaves_a_finished_one(
            self, client, make_sphere, editor, auth, db, monkeypatch, fake_nexus):
        volume = make_sphere()
        done = ask(client, auth(editor), volume, title="Done").json()
        real_run_task = processing.run_task
        monkeypatch.setattr(processing, "run_task", lambda _id: None)
        waiting = ask(client, auth(editor), volume, title="Waiting").json()
        assert client.delete(f"/api/volumes/{volume.id}", headers=auth(editor)).status_code == 200
        real_run_task(waiting["id"])                                    # (its row is gone: the job does nothing)
        assert db.get(ProcessingTask, waiting["id"]) is None
        assert db.exec(select(Mesh).where(Mesh.title == "Waiting")).first() is None
        assert not (settings.MESHES_DIR / waiting["params"]["mesh_slug"]).exists()
        kept = db.get(Mesh, done["params"]["mesh_id"])
        db.refresh(kept)
        assert kept.status == AssetStatus.ready and (settings.MESHES_DIR / kept.slug / "mesh.nxz").exists()


# ------------------------------------------------------------------------------------------- inside a region

class TestInsideARegion:
    def test_a_box_region_cuts_the_sphere_and_closes_it(self, sphere_dir, tmp_path):
        from app.helpers import region_stats as rs
        from app.helpers.region_voxels import voxels_of
        # the half of the sphere below z = 75 (voxels 0..74), as a box region of level 0 coordinates
        spec = rs.clean_spec("box", {"center": [W / 2, H / 2, 37.5], "half": [W / 2, H / 2, 37.5]}, (W, H, D))
        rv = voxels_of(sphere_dir, "box", spec)
        out = tmp_path / "half.ply"
        result = vm.run_surface(sphere_dir, 0, EDGE, None, out, tmp_path / "scratch", region=rv.box(0), within=rv)
        verts, faces = read_ply(out)
        assert open_edges(faces) == 0 and result["pieces"] == 1
        half = 4 / 3 * np.pi * RADIUS ** 3 / 2 * 2 * 2 * 3
        assert signed_volume(verts, faces) == pytest.approx(half, rel=0.03)
        # (the cap lies between the last voxel inside, centre 74.5, and the first outside, centre 75.5)
        assert 74.5 * 3 < verts[:, 2].max() <= 75.5 * 3 + 1e-3

    def test_a_turned_box_takes_a_slab_through_the_sphere(self, sphere_dir, tmp_path):
        import math
        from app.helpers import region_stats as rs
        from app.helpers.region_voxels import voxels_of
        # a slab 10 voxels thick through the centre, turned 45 degrees about y
        q = [math.cos(math.pi / 8), 0.0, math.sin(math.pi / 8), 0.0]
        spec = rs.clean_spec("box", {"center": list(CENTRE), "half": [5.0, 60.0, 60.0], "rotation": q}, (W, H, D))
        rv = voxels_of(sphere_dir, "box", spec)
        result = vm.run_surface(sphere_dir, 0, EDGE, None, tmp_path / "slab.ply", tmp_path / "scratch", region=rv.box(0), within=rv)
        assert result["pieces"] == 1
        # the voxels inside both: those of the sphere's threshold that the slab holds
        inside = rv.layers(0, 0, D, (0, W, 0, H))
        assert result["inside_voxels"] == int(((_sphere() >= EDGE) & inside).sum()) > 10000

    def test_the_api_cuts_to_a_region_and_says_so(self, client, make_sphere, editor, auth, db, fake_nexus):
        volume = make_sphere()
        made = client.post(f"/api/volumes/{volume.id}/regions", json={
            "name": "Lower half", "kind": "box", "spec": {"center": [W / 2, H / 2, 37.5], "half": [W / 2, H / 2, 37.5]},
        }, headers=auth(editor))
        assert made.status_code == 200, made.text
        rid = made.json()["id"]
        whole = client.post(f"/api/processing/volume-mesh/{volume.id}/estimate", json={"level": 0, "lo": EDGE}, headers=auth(editor)).json()
        half = client.post(f"/api/processing/volume-mesh/{volume.id}/estimate", json={"level": 0, "lo": EDGE, "region_id": rid},
                           headers=auth(editor)).json()
        assert half["inside_volume"] == pytest.approx(whole["inside_volume"] / 2, rel=0.08)
        res = ask(client, auth(editor), volume, region_id=rid)
        assert res.status_code == 200, res.text
        task = client.get(f"/api/processing/tasks/{res.json()['id']}", headers=auth(editor)).json()
        assert task["status"] == "ready", task["status_log"]
        assert any("Only inside region “Lower half”" in line for line in task["status_log"])
        mesh = db.get(Mesh, task["params"]["mesh_id"])
        assert "inside region “Lower half”" in mesh.description and json.loads(mesh.derived_spec)["region_id"] == rid
        # a region of another volume, or none
        assert ask(client, auth(editor), volume, region_id=rid + 999).status_code == 404
