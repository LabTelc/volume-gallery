"""Pore analyses (helpers/pores.py, routers/pores.py), checked against scipy on the whole volume at once: a sample with air
around it, pores across slab, chunk and brick borders, a pore open to the outside, and specks of noise."""
import csv
import io
import json
import shutil

import numpy as np
import pytest
import tifffile
from scipy import ndimage
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components

from app import processing
from app.config import settings
from app.helpers import pore_blocks, pores, region_grow, region_stats as rs, region_voxels
from app.helpers.region_export import nrrd_stream
from app.helpers.tiff_export import read_meta
from app.helpers.volume import decompose_tiff_stack
from app.models import AssetStatus, ProcessingTask, Volume, VolumeRegion

W, H, D = 100, 80, 140
SPACING = (2.0, 2.0, 3.0)
AIR, SOLID = 1000, 9000
SPHERES = [(30, 30, 40, 6), (62, 40, 64, 9), (50, 25, 100, 4), (40, 52, 16, 5), (70, 50, 111, 3), (45, 40, 32, 2)]   # x, y, z, r


def _data():
    z, y, x = np.mgrid[0:D, 0:H, 0:W]
    vox = np.where((x - 50) ** 2 + (y - 40) ** 2 <= 36 ** 2, SOLID, AIR)          # (a rod along Z, with air around it)
    for cx, cy, cz, r in SPHERES:
        vox[(x - cx) ** 2 + (y - cy) ** 2 + (z - cz) ** 2 <= r * r] = AIR
    vox[20:120, 40, 20] = AIR                                                    # a thin crack along Z over many slabs
    vox[80, 40, 14:26] = AIR                                                     # ... and one that opens to the outside
    vox[90, 60:62, 50] = AIR                                                     # a speck of two voxels
    vox[95, 60, 50] = vox[96, 61, 51] = AIR                                      # two voxels that touch by a corner
    return (vox + (x * 7 + y * 13 + z * 3) % 200).astype(np.uint16)


@pytest.fixture(scope="module")
def src_dir():
    root = settings.DATA_DIR.parent / "pores-src"
    shutil.rmtree(root, ignore_errors=True)
    (root / "src").mkdir(parents=True)
    vox = _data()
    for k in range(D):
        tifffile.imwrite(root / "src" / f"s_{k:04d}.tif", vox[k])
    decompose_tiff_stack(root / "src", root / "vol", spacing=SPACING, max_lod=2, log=lambda _m: None)
    return root / "vol"


@pytest.fixture(params=[32_000_000, W * H * 2, 1], ids=["thick slabs", "2 slices", "1 slice"])
def slab(request, monkeypatch):
    monkeypatch.setattr(pores, "SLAB_VOXELS", request.param)


def spec_of(src_dir, **kw):
    return pores.clean_spec({"hi": 5000, "min_voxels": 1, **kw}, read_meta(src_dir))


def reference(data, *, hi=5000, sigma=0.0, connectivity=26, least=1, drop=True, inside=None):
    """(label image numbered by size, analysed voxels, number of small voids) of the whole volume at once."""
    v = data.astype(np.float32)
    if sigma:
        v = ndimage.gaussian_filter(v, sigma, mode="nearest", truncate=4.0)
    inside = np.ones(data.shape, bool) if inside is None else inside
    void = (v <= hi) & inside
    lab, n = ndimage.label(void, ndimage.generate_binary_structure(3, 3 if connectivity == 26 else 1))
    count = np.bincount(lab.ravel(), minlength=n + 1)
    edge = inside & ~ndimage.binary_erosion(inside, ndimage.generate_binary_structure(3, 1), border_value=0)
    at_edge = np.zeros(n + 1, bool)
    at_edge[lab[edge & void]] = True
    at_edge[0] = False
    out = at_edge if drop else np.zeros(n + 1, bool)
    keep = (count >= least) & ~out
    keep[0] = False
    small = ~keep & ~out
    small[0] = False
    return np.where(keep[lab], lab, 0), int(inside.sum() - count[out].sum()), int(small.sum()), at_edge


def same_partition(a, b):
    """Two label images with the same pores, whatever their numbers."""
    if not np.array_equal(a > 0, b > 0):
        return False
    pairs = np.unique(np.stack([a[a > 0], b[a > 0]], axis=1), axis=0)
    return len(pairs) == len(np.unique(pairs[:, 0])) == len(np.unique(pairs[:, 1]))


def run(src_dir, tmp_path, spec, within=None):
    result = pores.analyse(src_dir, spec, tmp_path / "p", within=within)
    store = pores.PoreStore(tmp_path / "p")
    w, h, d = rs.level_dims(read_meta(src_dir), spec["level"])
    return result, store, store.labels(spec["level"], (0, w), (0, h), (0, d))


class TestAnalysis:
    @pytest.mark.parametrize("kw", [{}, {"connectivity": 6}, {"edge": "keep"}, {"min_voxels": 20}, {"sigma": 0.8}])
    def test_the_pores_are_those_of_the_whole_volume_at_once(self, src_dir, tmp_path, slab, kw):
        spec = spec_of(src_dir, **kw)
        result, store, got = run(src_dir, tmp_path, spec)
        want, analysed, small, _ = reference(_data(), sigma=spec["sigma"], connectivity=spec["connectivity"],
                                             least=spec["min_voxels"], drop=spec["edge"] == "drop")
        assert same_partition(got, want)
        s = result["summary"]
        assert s["analysed_voxels"] == analysed and s["pore_voxels"] == int((want > 0).sum()) and s["small_voids"] == small
        assert s["porosity"] == pytest.approx((want > 0).sum() / analysed)
        zs, ys, xs = np.nonzero(want)
        assert result["bbox"] == [[xs.min(), xs.max() + 1], [ys.min(), ys.max() + 1], [zs.min(), zs.max() + 1]]
        assert result["stats"]["values"]["mean"] == pytest.approx(_data()[want > 0].mean())

    def test_the_table_measures_each_pore(self, src_dir, tmp_path, slab):
        _r, store, got = run(src_dir, tmp_path, spec_of(src_dir))
        table, data = store.table(), _data()
        assert list(table["voxels"]) == sorted(table["voxels"], reverse=True)       # (the largest is number 1)
        assert np.array_equal(np.bincount(got.ravel())[1:], table["voxels"])
        for i, row in enumerate(table):
            z, y, x = np.nonzero(got == i + 1)
            assert (row["x"], row["y"], row["z"]) == pytest.approx((x.mean() + 0.5, y.mean() + 0.5, z.mean() + 0.5))
            assert row["mean"] == pytest.approx(data[z, y, x].mean(), rel=1e-6)
        ball = table[got[64, 40, 62] - 1]                                            # the sphere of radius 9 voxels
        assert (ball["c"], ball["a"]) == pytest.approx((2 * 9 * 2, 2 * 9 * 3), rel=0.04)   # (2 and 3 units a voxel)

    def test_one_voxel_is_as_large_as_a_voxel(self, src_dir, tmp_path):
        _r, store, _got = run(src_dir, tmp_path, spec_of(src_dir, connectivity=6))
        row = store.table()[-1]
        assert row["voxels"] == 1
        assert (row["a"], row["b"], row["c"]) == pytest.approx([2 * np.sqrt(5 / 12) * s for s in (3, 2, 2)], rel=1e-5)

    def test_air_around_the_sample_is_neither_pore_nor_material(self, src_dir, tmp_path):
        r, _s, got = run(src_dir, tmp_path, spec_of(src_dir))
        assert not got[:, 0, 0].any() and not got[80, 40, 14:26].any()               # (the open crack goes with the air)
        assert r["summary"]["outside_voxels"] + r["summary"]["analysed_voxels"] == W * H * D
        kept, store, got = run(src_dir, tmp_path, spec_of(src_dir, edge="keep"))
        assert got[0, 0, 0] == 1 and store.table()[0]["edge"] and kept["summary"]["outside_voxels"] == 0

    @pytest.mark.parametrize("edge", ["drop", "keep"])
    def test_inside_a_region(self, src_dir, tmp_path, slab, edge):
        meta = read_meta(src_dir)
        shape = rs.clean_spec("cylinder", {"center": [50, 40, 60], "half": [25, 25, 45], "axis": "z"}, (W, H, D))
        rv = region_voxels.voxels_of(src_dir, "cylinder", shape)
        inside = np.zeros((D, H, W), bool)
        x0, x1, y0, y1, z0, z1 = rv.box(0)
        inside[z0:z1, y0:y1, x0:x1] = rv.layers(0, z0, z1, (x0, x1, y0, y1))
        r, _s, got = run(src_dir, tmp_path, pores.clean_spec({"hi": 5000, "sigma": 0.8, "edge": edge}, meta), within=rv)
        want, analysed, _n, _e = reference(_data(), sigma=0.8, drop=edge == "drop", inside=inside)
        assert same_partition(got, want) and r["summary"]["analysed_voxels"] == analysed and want.any()

    def test_a_range_with_a_lower_end(self, src_dir, tmp_path):
        r, _s, _g = run(src_dir, tmp_path, spec_of(src_dir, lo=SOLID, hi=65535, edge="keep"))   # (the material itself)
        assert r["summary"]["pore_voxels"] == int((_data() >= SOLID).sum())

    def test_nothing_found(self, src_dir, tmp_path):
        r, store, got = run(src_dir, tmp_path, spec_of(src_dir, hi=10))
        assert r["summary"]["pores"] == 0 and r["summary"]["porosity"] == 0 and r["bbox"] is None and r["stats"] is None
        assert not got.any() and store.info["histogram"]["counts"] == []
        rv = pores.PoreVoxels(read_meta(src_dir), store)
        assert rv.box(0) == (0, 0, 0, 0, 0, 0) and rv.plane("xy", 5)[0].size == 0

    def test_the_histogram_and_the_profile_add_up(self, src_dir, tmp_path):
        r, store, got = run(src_dir, tmp_path, spec_of(src_dir))
        h, p, s = store.info["histogram"], store.info["profile"], r["summary"]
        assert sum(h["counts"]) == s["pores"] and sum(h["volumes"]) == pytest.approx(s["pore_volume"])
        assert len(p["z"]) == D and p["porosity"][64] > p["porosity"][5] == 0

    def test_a_run_that_fails_leaves_nothing(self, src_dir, tmp_path):
        def stop(done, total):
            if done > total // 2:
                raise processing.TaskCancelled()
        with pytest.raises(processing.TaskCancelled):
            pores.analyse(src_dir, spec_of(src_dir), tmp_path / "p", progress=stop)
        assert not (tmp_path / "p").exists()

    def test_too_many_pieces(self, src_dir, tmp_path, monkeypatch):
        monkeypatch.setattr(pores, "MAX_PIECES", 3)
        with pytest.raises(pores.PoresError, match="Smooth the data"):
            pores.analyse(src_dir, spec_of(src_dir), tmp_path / "p")

    @pytest.mark.parametrize("bad", [{"hi": None}, {"hi": float("nan")}, {"lo": 6000}, {"sigma": 9}, {"min_voxels": -1},
                                     {"connectivity": 18}, {"edge": "x"}, {"level": 9}])
    def test_settings_that_cannot_be_used(self, src_dir, bad):
        with pytest.raises(ValueError):
            spec_of(src_dir, **bad)


class TestReading:
    @pytest.fixture(scope="class")
    def rv(self, src_dir, tmp_path_factory):
        folder = tmp_path_factory.mktemp("pores") / "p"
        pores.analyse(src_dir, spec_of(src_dir), folder)
        return pores.PoreVoxels(read_meta(src_dir), pores.PoreStore(folder))

    def test_coarser_levels_take_the_voxel_at_their_centre(self, src_dir, rv):
        full = rv.numbers(0, 0, D, (0, W, 0, H))
        for level in (1, 2):
            w, h, d = rs.level_dims(rv.meta, level)
            s = 2 ** level
            z, y, x = (np.minimum(np.arange(n) * s + s // 2, m - 1) for n, m in ((d, D), (h, H), (w, W)))
            got = rv.numbers(level, 0, d, (0, w, 0, h))
            inner = tuple(slice(0, m // s) for m in (D, H, W))     # (whole voxels; at an odd end the centre may lie outside)
            assert np.array_equal(got[inner], full[np.ix_(z, y, x)][inner]) and got.any()

    def test_a_finer_level_than_the_analysed_one(self, src_dir, tmp_path):
        pores.analyse(src_dir, spec_of(src_dir, level=1), tmp_path / "p")
        rv = pores.PoreVoxels(read_meta(src_dir), pores.PoreStore(tmp_path / "p"))
        w, h, d = rs.level_dims(rv.meta, 1)
        coarse = rv.numbers(1, 0, d, (0, w, 0, h))
        fine = rv.numbers(0, 0, D, (0, W, 0, H))
        assert fine.any() and np.array_equal(fine, coarse.repeat(2, 0).repeat(2, 1).repeat(2, 2)[:D, :H, :W])

    @pytest.mark.parametrize("plane", ["xy", "xz", "yz"])
    def test_slices(self, rv, plane):
        full = rv.numbers(0, 0, D, (0, W, 0, H)) > 0
        for k in (20, 40, 62, 64):
            want = {"xy": lambda: full[k], "xz": lambda: full[:, k], "yz": lambda: full[:, :, k]}[plane]()
            bits, u0, v0 = rv.plane(plane, k)
            got = np.zeros_like(want)
            got[v0:v0 + bits.shape[0], u0:u0 + bits.shape[1]] = bits
            assert np.array_equal(got, want)

    def test_nrrd_has_the_numbers(self, rv):
        import gzip
        head, _, body = b"".join(nrrd_stream(rv, 0, "Pores")).partition(b"\n\n")
        assert b"type: uint32" in head and b"endian: little" in head
        x0, x1, y0, y1, z0, z1 = rv.box(0)
        got = np.frombuffer(gzip.decompress(body), "<u4").reshape(z1 - z0, y1 - y0, x1 - x0)
        assert np.array_equal(got, rv.numbers(0, z0, z1, (x0, x1, y0, y1)))

    def test_rows_are_sorted_and_paged(self, rv):
        table = rv.store.table()
        ids, rows = pores.rows(table, sort="z", descending=True, offset=1, limit=2)
        assert list(ids) == list(np.argsort(-table["z"], kind="stable")[1:3] + 1) and np.array_equal(rows, table[ids - 1])
        assert list(pores.rows(table, descending=True, limit=1)[0]) == [len(table)]
        with pytest.raises(ValueError):
            pores.rows(table, sort="nothing")


def test_seams_are_joined_as_by_sorting_rows():
    rng = np.random.default_rng(0)
    for _ in range(20):
        a, b = rng.integers(0, 6, (2, 9, 11)).astype(np.int64)
        a[a > 0] += 2 ** 31            # (beyond 32 bits signed)
        for dy, dx in region_grow._join_offsets(8):
            want = {(int(a[y, x]), int(b[y + dy, x + dx])) for y in range(9) for x in range(11)
                    if 0 <= y + dy < 9 and 0 <= x + dx < 11 and a[y, x] and b[y + dy, x + dx]}
            assert [tuple(p) for p in region_grow._shifted_pairs(a, b, dy, dx).tolist()] == sorted(want)


@pytest.mark.parametrize("connectivity", [4, 8])
def test_the_seam_joins_what_the_whole_joins(connectivity):
    rng = np.random.default_rng(1)
    structure = ndimage.generate_binary_structure(3, 3 if connectivity == 8 else 1)
    for density in (0.1, 0.3, 0.6):
        void = rng.random((2, 40, 40)) < density
        parts = [ndimage.label(void[k:k + 1], structure)[0] for k in (0, 1)]
        n = parts[0].max()
        parts[1] = np.where(parts[1] > 0, parts[1] + n, 0)
        both = np.concatenate(parts)
        pairs = region_grow.seam_pairs(parts[0][0].astype(np.int64), parts[1][0].astype(np.int64), region_grow._join_offsets(connectivity))
        nodes = int(both.max()) + 1
        p = np.concatenate([np.empty((0, 2), np.int64), *pairs])
        graph = coo_matrix((np.ones(len(p)), (p[:, 0], p[:, 1])), shape=(nodes, nodes))
        joined = connected_components(graph, directed=False)[1] + 1
        assert same_partition(np.where(both > 0, joined[both], 0), ndimage.label(void, structure)[0])


# --------------------------------------------------------------------------------------------------- the API

@pytest.fixture
def admin_headers(auth, admin):
    return auth(admin)


BODY = {"name": "Voids", "hi": 5000, "min_voxels": 3}


@pytest.fixture
def volume(db, admin, src_dir):
    folder = settings.VOLUMES_DIR / "porous"
    shutil.rmtree(folder, ignore_errors=True)
    shutil.copytree(src_dir, folder)
    v = Volume(slug="porous", title="Porous", status=AssetStatus.ready, created_by=admin.id)
    db.add(v)
    db.commit()
    db.refresh(v)
    yield v
    shutil.rmtree(folder, ignore_errors=True)


def start(client, volume, headers, **kw):
    r = client.post(f"/api/volumes/{volume.id}/pores", json={**BODY, **kw}, headers=headers)
    assert r.status_code == 200, r.text
    return client.get(f"/api/volumes/{volume.id}/regions/{r.json()['id']}", headers=headers).json()


class TestApi:
    def test_an_analysis_is_one_region_with_all_its_pores(self, client, volume, admin_headers):
        r = start(client, volume, admin_headers)
        assert r["kind"] == "pores" and r["stats_state"] == "ready" and r["spec"]["pores"] == len(SPHERES) and 0 < r["spec"]["porosity"] < 0.1
        assert [q["id"] for q in client.get(f"/api/volumes/{volume.id}/regions", headers=admin_headers).json()] == [r["id"]]
        base = f"/api/volumes/{volume.id}/pores/{r['id']}"
        found = client.get(base, headers=admin_headers).json()
        assert found["summary"]["pores"] == r["spec"]["pores"] and sum(found["histogram"]["counts"]) == r["spec"]["pores"]
        page = client.get(f"{base}/rows?sort=voxels&descending=true&limit=3", headers=admin_headers).json()
        assert page["total"] == r["spec"]["pores"] and [p["id"] for p in page["rows"]] == [1, 2, 3]
        assert client.get(f"{base}/rows?sort=bogus", headers=admin_headers).status_code == 400
        url = client.post(f"{base}/csv", headers=admin_headers).json()["url"]
        lines = list(csv.DictReader(io.StringIO(client.get(url).text)))
        assert len(lines) == r["spec"]["pores"] and int(lines[0]["voxels"]) == page["rows"][0]["voxels"]
        x_key = next(k for k in lines[0] if k.startswith("x_"))
        assert float(lines[0][x_key]) == pytest.approx(page["rows"][0]["center"][0] * 2, rel=1e-5)

    def test_it_is_drawn_and_exported_as_the_other_regions(self, client, volume, admin_headers):
        r = start(client, volume, admin_headers)
        base = f"/api/volumes/{volume.id}/regions"
        m = client.get(f"{base}/{r['id']}/mask?plane=xy&index=64", headers=admin_headers).json()
        assert m["width"] and m["runs"] and m["level"] == 0
        labels = client.get(f"{base}/files", headers=admin_headers).json()["labels"]
        for level in (0, 1):
            chunk = client.get(f"{labels}/{r['id']}/labels/v/{level}/{'0/0/0' if level else '1/0/0'}")
            assert chunk.status_code == 200 and set(chunk.content) == {0, 1}
        for fmt in ("nrrd", "tiff"):
            e = client.post(f"{base}/{r['id']}/export", json={"format": fmt, "level": 0}, headers=admin_headers)
            assert e.status_code == 200 and client.get(e.json()["url"]).status_code == 200
        assert client.post(f"{base}/export", json={"format": "zarr", "level": 0}, headers=admin_headers).status_code == 404   # (no other region)

    def test_the_limit_of_regions_does_not_count_pores(self, client, volume, admin_headers, monkeypatch):
        monkeypatch.setattr(settings, "MAX_REGIONS_PER_VOLUME", 1)
        box = {"name": "Box", "kind": "box", "spec": {"center": [50, 40, 60], "half": [10, 10, 10]}}
        for _ in range(3):
            start(client, volume, admin_headers)
        assert client.post(f"/api/volumes/{volume.id}/regions", json=box, headers=admin_headers).status_code == 200
        assert client.post(f"/api/volumes/{volume.id}/regions", json=box, headers=admin_headers).status_code == 400
        start(client, volume, admin_headers)            # (nor does the limit stop an analysis)

    def test_only_its_name_and_looks_change(self, client, volume, admin_headers):
        r = start(client, volume, admin_headers)
        url = f"/api/volumes/{volume.id}/regions/{r['id']}"
        assert client.patch(url, json={"name": "Renamed", "color": "#112233"}, headers=admin_headers).json()["name"] == "Renamed"
        assert client.patch(url, json={"spec": {"hi": 1}}, headers=admin_headers).status_code == 400
        assert client.patch(url, json={"kind": "box"}, headers=admin_headers).status_code == 400
        assert client.post(f"{url}/stats", json={"level": 0}, headers=admin_headers).status_code == 400
        assert client.post(f"/api/volumes/{volume.id}/regions", json={"name": "x", "kind": "pores", "spec": {}}, headers=admin_headers).status_code == 400

    def test_deleting_it_deletes_its_files(self, client, volume, admin_headers):
        r = start(client, volume, admin_headers)
        folder = pores.pores_dir(settings.VOLUMES_DIR / volume.slug, r["id"])
        assert (folder / "table.npy").is_file()
        assert client.delete(f"/api/volumes/{volume.id}/regions/{r['id']}", headers=admin_headers).status_code == 200
        assert not folder.exists() and client.get(f"/api/volumes/{volume.id}/pores/{r['id']}", headers=admin_headers).status_code == 404

    def test_inside_a_region_and_what_cannot_be_one(self, client, volume, admin_headers, db):
        box = client.post(f"/api/volumes/{volume.id}/regions", headers=admin_headers,
                          json={"name": "Core", "kind": "box", "spec": {"center": [50, 40, 60], "half": [20, 20, 40]}}).json()
        r = start(client, volume, admin_headers, region_id=box["id"], edge="keep")
        assert r["spec"]["region_name"] == "Core" and r["spec"]["bbox"][0][0] >= 30
        url = f"/api/volumes/{volume.id}/pores"
        assert client.post(url, json={**BODY, "region_id": r["id"]}, headers=admin_headers).status_code == 400
        assert client.post(url, json={**BODY, "region_id": 999}, headers=admin_headers).status_code == 404
        # the region changed while the analysis waited
        task = db.get(ProcessingTask, db.get(VolumeRegion, r["id"]).stats_task_id or 0)
        assert task is None                               # (done: the row no longer points at it)
        row = VolumeRegion(volume_id=volume.id, name="Late", kind="pores", spec=json.dumps({**r["spec"], "region_id": box["id"]}))
        db.add(row)
        db.commit()
        t = ProcessingTask(kind=processing.KIND_PORES, volume_id=volume.id, params=json.dumps(
            {"region_id": row.id, "within_kind": "box", "within_spec": "another shape"}))
        db.add(t)
        db.commit()
        processing.run_task(t.id)
        db.refresh(t)
        assert t.status.value == "failed" and "was changed" in t.status_log

    def test_no_pore_is_a_result_too(self, client, volume, admin_headers):
        r = start(client, volume, admin_headers, hi=10)
        assert r["stats_state"] == "ready" and r["stats"] is None and r["spec"]["pores"] == 0
        base = f"/api/volumes/{volume.id}"
        assert client.get(f"{base}/regions/{r['id']}/mask?plane=xy&index=3", headers=admin_headers).json()["runs"] == []
        assert client.get(f"{base}/pores/{r['id']}/rows", headers=admin_headers).json()["rows"] == []

    def test_who_may(self, client, volume, reader, auth, monkeypatch, admin_headers):
        url = f"/api/volumes/{volume.id}/pores"
        assert client.post(url, json=BODY).status_code == 401
        assert client.post(url, json=BODY, headers=auth(reader)).status_code == 404       # (not given access)
        assert client.post(url, json={**BODY, "name": " "}, headers=admin_headers).status_code == 400
        assert client.post(url, json={**BODY, "sigma": 40}, headers=admin_headers).status_code == 400
        monkeypatch.setattr(settings, "READ_ONLY", True)
        assert client.post(url, json=BODY, headers=admin_headers).status_code == 403


# ------------------------------------------------------------------------------------------- with PoreSpy (pore_blocks.py)

ALL = {"split": True, "shape": True, "network": True, "thickness_map": True, "spatial": True}


def _balls(shape, balls):
    z, y, x = np.ogrid[tuple(slice(0, n) for n in shape)]
    out = np.zeros(shape, bool)
    for cz, cy, cx, r in balls:
        out |= (z - cz) ** 2 + (y - cy) ** 2 + (x - cx) ** 2 <= r * r
    return out


#: Pairs of spheres that overlap a little (one pore each after the split), one alone, on and off the borders of the blocks
PAIRS = [(40, 40, 32, 12), (40, 40, 52, 11), (90, 64, 64, 10), (106, 64, 64, 9), (64, 96, 100, 11), (64, 80, 100, 10)]
ALONE = [(24, 96, 30, 8)]


@pytest.fixture(scope="module")
def foam_dir():
    root = settings.DATA_DIR.parent / "pores-foam"
    shutil.rmtree(root, ignore_errors=True)
    (root / "src").mkdir(parents=True)
    vox = np.where(_balls((130, 120, 126), PAIRS + ALONE), AIR, SOLID).astype(np.uint16)
    for k in range(len(vox)):
        tifffile.imwrite(root / "src" / f"s_{k:04d}.tif", vox[k])
    decompose_tiff_stack(root / "src", root / "vol", spacing=(2.0, 2.0, 2.0), max_lod=2, log=lambda _m: None)
    return root / "vol"


class TestShape:
    """Needs no PoreSpy, nor voxels of equal sides."""

    def test_surface_and_sphericity(self, src_dir, tmp_path, monkeypatch):
        want = None
        for core in ((64, 384, 384), (16, 32, 32)):
            monkeypatch.setattr(pore_blocks, "CORE", core)
            _r, store, got = run(src_dir, tmp_path, spec_of(src_dir, shape=True))
            t = store.table()
            want = t if want is None else want
            assert t["area"] == pytest.approx(want["area"], rel=1e-6)             # (the blocks add up to the same)
        assert 0.9 < t[got[64, 40, 62] - 1]["sphericity"] <= 1

    def test_a_sphere_has_the_surface_of_a_sphere(self, foam_dir, tmp_path):
        _r, store, got = run(foam_dir, tmp_path, spec_of(foam_dir, shape=True))
        row = store.table()[got[24, 96, 30] - 1]
        assert row["area"] == pytest.approx(4 * np.pi * (8 * 2) ** 2, rel=0.03) and row["sphericity"] > 0.98
        assert store.table()[got[40, 40, 32] - 1]["sphericity"] < 0.93               # (two spheres in one)


class TestWithoutPoreSpy:
    def test_the_server_says_so(self, src_dir, foam_dir, client, volume, admin_headers, monkeypatch):
        monkeypatch.setattr(pore_blocks, "available", lambda: False)
        url = f"/api/volumes/{volume.id}/pores"
        assert client.get(f"{url}/methods", headers=admin_headers).json() == {"porespy": False}
        for key in ("split", "thickness_map", "spatial"):
            r = client.post(url, json={**BODY, key: True}, headers=admin_headers)
            assert r.status_code == 400 and "PoreSpy" in r.json()["detail"]
        assert start(client, volume, admin_headers, shape=True)["stats_state"] == "ready"


class TestWithPoreSpy:
    @pytest.fixture(autouse=True)
    def _needs(self):
        pytest.importorskip("porespy")

    @pytest.mark.parametrize("core", [(512, 512, 512), (64, 64, 64), (32, 48, 40)], ids=["whole", "blocks", "small blocks"])
    def test_touching_pores_are_split(self, foam_dir, tmp_path, monkeypatch, core):
        monkeypatch.setattr(pore_blocks, "CORE", core)
        r, store, got = run(foam_dir, tmp_path, spec_of(foam_dir, **ALL))
        t, balls = store.table(), PAIRS + ALONE
        assert r["summary"]["pores"] == len(balls) and r["summary"]["voids"] == 4 and r["summary"]["throats"] == 3
        ids = [int(got[b[:3]]) for b in balls]
        assert sorted(ids) == list(range(1, len(balls) + 1))                      # (each centre is in a pore of its own)
        assert np.array_equal(got > 0, _balls(got.shape, balls)) and np.array_equal(np.bincount(got.ravel())[1:], t["voxels"])
        for b, i in zip(balls, ids):
            assert t["inscribed"][i - 1] == pytest.approx(2 * 2 * b[3], rel=0.1)
        assert [int(t["throats"][i - 1]) for i in ids] == [1] * 6 + [0]
        assert t["void"][ids[0] - 1] == t["void"][ids[1] - 1] != t["void"][ids[2] - 1]
        throats = store.throats()
        assert {(int(x["a"]), int(x["b"])) for x in throats} == {tuple(sorted(ids[k:k + 2])) for k in (0, 2, 4)}
        x = next(x for x in throats if {int(x["a"]), int(x["b"])} == set(ids[:2]))
        assert x["length"] == pytest.approx(2 * 20, rel=0.1) and (x["y"], x["z"]) == pytest.approx((40.5, 40.5), abs=0.6)
        along = (12 ** 2 - 11 ** 2 + 20 ** 2) / 40                                 # (where the spheres meet, from the first)
        assert x["x"] == pytest.approx(32.5 + along, abs=1.5) and x["area"] == pytest.approx(np.pi * (12 ** 2 - along ** 2) * 4, rel=0.3)
        assert store.labels(1, (0, 63), (0, 60), (0, 65)).any() and not (tmp_path / "p" / "voids").exists()

    def test_the_thickness_is_that_of_the_whole_at_once(self, foam_dir, tmp_path, monkeypatch):
        import porespy
        monkeypatch.setattr(pore_blocks, "CORE", (32, 48, 40))
        r, store, got = run(foam_dir, tmp_path, spec_of(foam_dir, thickness_map=True))
        lt = porespy.filters.local_thickness(got > 0, method="bf")
        want = np.bincount(lt[got > 0].astype(int))
        found = store.info["thickness"]
        assert found["diameter"] == [4.0 * k for k in np.nonzero(want)[0]] and found["volume"] == [8.0 * v for v in want if v]
        row = store.table()[got[24, 96, 30] - 1]
        assert row["thickness"] == pytest.approx(4 * lt[got == got[24, 96, 30]].mean(), rel=1e-5)

    def test_pieces_smaller_than_a_pore_join_their_neighbour(self, foam_dir, tmp_path):
        r, store, _got = run(foam_dir, tmp_path, spec_of(foam_dir, split=True, min_voxels=4000))
        t = store.table()
        assert r["summary"]["pores"] == 4 - 1 + 1 and t["voxels"].min() >= 4000   # (the lone one is too small and gone)

    def test_spatial_statistics_leave_the_air_around_out(self):
        rng = np.random.default_rng(0)
        room = np.zeros((60, 70, 70), bool)
        room[:, 10:60, 12:58] = True
        void = room & (ndimage.gaussian_filter(rng.normal(size=room.shape), 2) < -0.05)
        got = pore_blocks.spatial(void, room, 2.0, 2)
        assert got["box"] == [46, 50, 60] and got["porosity"] == pytest.approx(void[room].mean())
        p = got["correlation"]["probability"]
        assert p[0] == pytest.approx(got["porosity"], rel=0.02) and p[-1] == pytest.approx(got["porosity"] ** 2, rel=0.25)
        rev = got["rev"]
        assert rev["high"][0] - rev["low"][0] > 3 * (rev["high"][-1] - rev["low"][-1]) and rev["size"][-1] <= 92
        assert pore_blocks.spatial(void[:10], room[:10], 2.0, 2) is None

    @pytest.mark.parametrize("kw, message", [({"network": True}, "split"), ({"split": True, "split_radius": 40}, "2 to 12"),
                                             ({"split": True, "split_radius": "x"}, "numbers")])
    def test_settings_that_cannot_be_used(self, foam_dir, kw, message):
        with pytest.raises(ValueError, match=message):
            spec_of(foam_dir, **kw)

    def test_voxels_of_unequal_sides_and_voids_too_wide(self, src_dir, foam_dir, tmp_path, monkeypatch):
        with pytest.raises(ValueError, match="equal width"):
            spec_of(src_dir, split=True)
        monkeypatch.setattr(pore_blocks, "MAX_RADIUS", 5)
        with pytest.raises(pores.PoresError, match="coarser level"):
            pores.analyse(foam_dir, spec_of(foam_dir, split=True), tmp_path / "p")
        assert not (tmp_path / "p").exists()

    def test_nothing_to_split(self, foam_dir, tmp_path):
        r, store, got = run(foam_dir, tmp_path, spec_of(foam_dir, hi=10, **ALL))
        assert r["summary"]["pores"] == 0 and not got.any() and not len(store.throats()) and store.info["spatial"] is None

    def test_a_run_stopped_in_the_middle_leaves_nothing(self, foam_dir, tmp_path):
        for at in (0.4, 0.7, 0.95):
            def stop(done, total):
                if done > at * total:
                    raise processing.TaskCancelled()
            with pytest.raises(processing.TaskCancelled):
                pores.analyse(foam_dir, spec_of(foam_dir, **ALL), tmp_path / "p", progress=stop)
            assert not (tmp_path / "p").exists()

    def test_through_the_api(self, client, db, admin, foam_dir, admin_headers):
        folder = settings.VOLUMES_DIR / "foam"
        shutil.rmtree(folder, ignore_errors=True)
        shutil.copytree(foam_dir, folder)
        v = Volume(slug="foam", title="Foam", status=AssetStatus.ready, created_by=admin.id)
        db.add(v)
        db.commit()
        db.refresh(v)
        r = start(client, v, admin_headers, **ALL)
        assert r["stats_state"] == "ready" and r["spec"]["split"] and r["spec"]["thickness_map"] and r["spec"]["pores"] == 7
        base = f"/api/volumes/{v.id}/pores/{r['id']}"
        found = client.get(base, headers=admin_headers).json()
        assert found["summary"]["throats"] == 3 and found["thickness"]["diameter"] and found["spatial"]["rev"]["size"]
        row = client.get(f"{base}/rows?sort=sphericity&limit=1", headers=admin_headers).json()["rows"][0]
        assert 0 < row["sphericity"] <= 1 and row["throats"] is not None and row["void"] and row["thickness"]
        page = client.get(f"{base}/throats?sort=area&descending=true&limit=2", headers=admin_headers).json()
        assert page["total"] == 3 and page["rows"][0]["area"] >= page["rows"][1]["area"] and page["rows"][0]["a"] < page["rows"][0]["b"]
        for table, n, key in (("pores", 7, "sphericity"), ("throats", 3, "pore_2")):
            url = client.post(f"{base}/csv?table={table}", headers=admin_headers).json()["url"]
            lines = list(csv.DictReader(io.StringIO(client.get(url).text)))
            assert len(lines) == n and lines[0][key]
        plain = start(client, v, admin_headers)
        base = f"/api/volumes/{v.id}/pores/{plain['id']}"
        assert client.post(f"{base}/csv?table=throats", headers=admin_headers).status_code == 404
        assert client.get(f"{base}/throats", headers=admin_headers).json()["total"] == 0
        assert client.get(f"{base}/rows?sort=sphericity", headers=admin_headers).status_code == 400
        shutil.rmtree(folder, ignore_errors=True)
