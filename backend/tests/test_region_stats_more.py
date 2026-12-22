"""The statistics beyond the basic ones (helpers/stats_more.py): against SciPy and scikit-image, against textures counted by
hand, on fields whose frequencies are known, and through the API."""
import itertools
import math
import shutil

import numpy as np
import pytest
import tifffile
from scipy import ndimage, stats as ss

from app.config import settings
from app.helpers import region_stats as rs, region_voxels, stats, stats_more
from app.helpers.volume import decompose_tiff_stack
from app.models import AssetStatus, Volume

W, H, D = 60, 52, 44
SPACING = (2.0, 2.0, 2.0)
ALL = [g for g in stats.GROUPS if g != "reference"]
ELLIPSOID = {"center": [30, 26, 21], "half": [22, 15, 17], "rotation": [0.9, 0.2, 0.3, 0.1]}


def _data():
    rng = np.random.default_rng(5)
    f = ndimage.gaussian_filter(rng.normal(size=(D, H, W)), 1.5)
    return np.clip(30000 + f / f.std() * 3000 + rng.normal(0, 900, f.shape), 0, 65535).astype(np.uint16)


def _volume(name, data, spacing=SPACING):
    root = settings.DATA_DIR.parent / f"stats-{name}"
    shutil.rmtree(root, ignore_errors=True)
    (root / "src").mkdir(parents=True)
    for k in range(len(data)):
        tifffile.imwrite(root / "src" / f"s_{k:04d}.tif", data[k])
    decompose_tiff_stack(root / "src", root / "vol", spacing=spacing, max_lod=1, log=lambda _m: None)
    return root / "vol"


@pytest.fixture(scope="module")
def vol_dir():
    return _volume("noise", _data())


def measure(vol_dir, kind, spec, dims=(W, H, D), groups=ALL, **kw):
    spec = rs.clean_spec(kind, spec, dims)
    return rs.compute(vol_dir, kind, spec, keys=stats.keys_of(None, groups=groups), **kw)


def mask_of(vol_dir, kind, spec, dims=(W, H, D)):
    rv = region_voxels.voxels_of(vol_dir, kind, rs.clean_spec(kind, spec, dims))
    x0, x1, y0, y1, z0, z1 = rv.box(0)
    out = np.zeros(dims[::-1], bool)
    out[z0:z1, y0:y1, x0:x1] = rv.layers(0, z0, z1, (x0, x1, y0, y1))
    return out


def box(x0, x1, y0, y1, z0, z1):
    return {"center": [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2], "half": [(x1 - x0) / 2, (y1 - y0) / 2, (z1 - z0) / 2]}


@pytest.fixture(scope="module")
def ellipsoid(vol_dir):
    return measure(vol_dir, "ellipsoid", ELLIPSOID), _data().astype(np.float64), mask_of(vol_dir, "ellipsoid", ELLIPSOID)


def test_every_statistic_of_the_catalogue_is_computed(ellipsoid):
    r = ellipsoid[0]
    want = {s.key for s in stats.CATALOGUE if s.scope == "all" and s.group != "reference"}
    assert {k for k, v in r["values"].items() if v is not None} == want == set(r["keys"])
    assert r["settings"] == {"groups": ALL, "gray_levels": 32} and set(r["curves"]) == {"power_spectrum", "autocorrelation", "radial_profile"}
    assert len({s.key for s in stats.CATALOGUE}) == len(stats.CATALOGUE)


def test_the_distribution_is_that_of_scipy(ellipsoid):
    g, v, m = ellipsoid[0]["values"], ellipsoid[1], ellipsoid[2]
    x = v[m]
    want = {"trimmed_mean": ss.trim_mean(x, 0.1), "mode": ss.mode(x).mode, "variance": x.var(ddof=1), "mad": ss.median_abs_deviation(x),
            "iqr": ss.iqr(x), "cv": x.std(ddof=1) / x.mean(), "range": np.ptp(x), "skewness": ss.skew(x), "kurtosis": ss.kurtosis(x),
            "mean_abs_deviation": abs(x - x.mean()).mean(), "energy": (x ** 2).sum(), "rms": np.sqrt((x ** 2).mean()),
            **{f"p{p}": np.percentile(x, p) for p in (1, 5, 10, 25, 75, 90, 95, 99)}}
    share = np.histogram(x, 32)[0] / x.size
    want.update(entropy=ss.entropy(share, base=2), uniformity=(share ** 2).sum(), differential_entropy=ss.entropy(share, base=2) + math.log2(np.ptp(x) / 32))
    for k, w in want.items():
        assert g[k] == pytest.approx(w, rel=1e-8), k
    assert abs(g["huber_mean"] - x.mean()) < 0.05 * x.std()


def test_a_huber_mean_is_not_moved_by_a_few_wrong_values(vol_dir):
    d = stats_more.Distribution(np.dtype(np.uint16))
    v = np.concatenate([np.arange(900, 1101), np.full(10, 60000)]).astype(np.uint16)
    d.add(v)
    d.close(None, 1)
    assert abs(d.huber(d.quantile(0.5), ss.median_abs_deviation(v)) - 1000) < 15 < v.mean() - 1000


def test_scaling_the_values_leaves_the_shape_of_the_distribution_and_the_textures():
    v = _data()[:20, :30, :30]
    a, b = (measure(_volume(n, d), "box", box(2, 28, 2, 28, 2, 18), (30, 30, 20))["values"] for n, d in
            (("a", v), ("b", (v // 2 * 2 // 2 + 500).astype(np.uint16))))
    same = ["skewness", "kurtosis", "entropy", "morans_i", "autocorrelation_length", "high_low_ratio"] + [s.key for s in stats.CATALOGUE if s.group == "texture"]
    for k in same:
        assert a[k] == pytest.approx(b[k], rel=0.02, abs=0.02), k
    assert abs(a["cv"] / b["cv"] - 1) > 0.02


def test_gradients_and_local_windows_use_the_values_around_the_region(ellipsoid):
    g, v, m = ellipsoid[0]["values"], ellipsoid[1], ellipsoid[2]
    grad = np.sqrt(sum(a ** 2 for a in np.gradient(v)))[m]
    sobel = np.sqrt(sum((ndimage.sobel(v, axis=a, mode="nearest") / 32) ** 2 for a in range(3)))[m]
    mean = ndimage.uniform_filter(v, 5, mode="nearest")
    sd = np.sqrt(ndimage.uniform_filter(v ** 2, 5, mode="nearest") - mean ** 2)
    spread = ndimage.percentile_filter(v, 100, 3, mode="nearest") - ndimage.percentile_filter(v, 0, 3, mode="nearest")
    want = {"gradient_mean": grad.mean(), "gradient_sd": grad.std(), "sobel_mean": sobel.mean(), "local_sd": sd[m].mean(),
            "laplacian_variance": ndimage.laplace(v, mode="nearest")[m].var(), "local_mean_sd": mean[m].std(), "local_range": spread[m].mean()}
    for k, w in want.items():
        assert g[k] == pytest.approx(w, rel=1e-5), k


def test_a_ramp_has_its_slope_whatever_the_voxels_sides():
    z, y, x = np.mgrid[0:20, 0:24, 0:24]
    r = measure(_volume("ramp", (1000 + 40 * z).astype(np.uint16), (2.0, 2.0, 8.0)), "box", box(0, 24, 0, 24, 0, 20), (24, 24, 20), ["sharpness"])["values"]
    assert r["gradient_mean"] == pytest.approx(10) and r["gradient_sd"] == pytest.approx(0, abs=1e-3)      # (40 in 8 units: 10 in 2)


def by_hand(lev):
    """The texture features of a small array of grey levels (0: outside), written out from their definitions."""
    dirs = stats_more.DIRECTIONS
    at = {tuple(p): int(lev[tuple(p)]) for p in np.argwhere(lev)}
    n = len(at)
    out = {}
    glcm, glrlm = [], []
    for d in dirs:
        pairs = [(a, at[q]) for p, a in at.items() if (q := tuple(np.add(p, d))) in at]
        pairs += [(b, a) for a, b in pairs]
        if pairs:
            i, j = np.array(pairs, float).T
            counts = np.array([pairs.count(p) for p in set(pairs)]) / len(pairs)
            mu = i.mean()
            glcm.append([((i - j) ** 2).mean(), abs(i - j).mean(), (1 / (1 + (i - j) ** 2)).mean(), (counts ** 2).sum(),
                         ((i - mu) * (j - mu)).mean() / i.var(), ((i + j - 2 * mu) ** 3).mean(), ((i + j - 2 * mu) ** 4).mean()])
        runs = []
        for p, a in at.items():
            if at.get(tuple(np.subtract(p, d))) != a:
                k, q = 1, tuple(np.add(p, d))
                while at.get(q) == a:
                    k, q = k + 1, tuple(np.add(q, d))
                runs.append((a, k))
        length = np.array([k for _, k in runs], float)
        by_level = np.bincount([a for a, _ in runs])
        glrlm.append([(1 / length ** 2).mean(), (length ** 2).mean(), (by_level ** 2).sum() / len(runs) ** 2, len(runs) / n])
    out.update(zip([f"glcm_{k}" for k in ("contrast", "dissimilarity", "homogeneity", "asm", "correlation", "cluster_shade", "cluster_prominence")], np.mean(glcm, axis=0)))
    out.update(zip([f"glrlm_{k}" for k in ("short_run_emphasis", "long_run_emphasis", "gray_nonuniformity", "run_percentage")], np.mean(glrlm, axis=0)))
    zones = []
    for g in np.unique(lev[lev > 0]):
        lab, count = ndimage.label(lev == g, np.ones((3, 3, 3)))
        zones += [(int(g), int(s)) for s in np.bincount(lab.ravel())[1:]]
    level, size = np.array(zones, float).T
    out.update(glszm_small_zone_emphasis=(1 / size ** 2).mean(), glszm_large_zone_emphasis=(size ** 2).mean(), glszm_zone_percentage=len(zones) / n,
               glszm_low_gray_emphasis=(1 / level ** 2).mean(), glszm_gray_nonuniformity=(np.bincount(level.astype(int)) ** 2).sum() / len(zones) ** 2,
               glszm_size_nonuniformity=(np.bincount(size.astype(int)) ** 2).sum() / len(zones) ** 2)
    around = [d for d in itertools.product((-1, 0, 1), repeat=3) if any(d)]
    near = {p: [at[q] for d in around if (q := tuple(np.add(p, d))) in at] for p in at}
    dep = np.array([1 + sum(b == at[p] for b in v) for p, v in near.items()], float)
    out.update(gldm_small_dependence=(1 / dep ** 2).mean(), gldm_large_dependence=(dep ** 2).mean(), gldm_dependence_nonuniformity=(np.bincount(dep.astype(int)) ** 2).sum() / n ** 2)
    s, count = np.zeros(33), np.zeros(33)
    for p, v in near.items():
        if v:
            count[at[p]] += 1
            s[at[p]] += abs(at[p] - np.mean(v))
    out["ngtdm_coarseness"] = 1 / (count / count.sum() * s).sum()
    return out


@pytest.mark.parametrize("chunk", [16_000_000, 1], ids=["whole", "slice by slice"])
def test_textures_are_those_counted_by_hand(vol_dir, monkeypatch, chunk):
    spec = {"center": [14, 12, 11], "half": [5, 6, 4.5]}
    monkeypatch.setattr(stats_more, "LEVELS", 6)               # (zones and runs of some size)
    monkeypatch.setattr(region_voxels, "CHUNK_VOXELS", chunk)
    got = measure(vol_dir, "ellipsoid", spec)["values"]
    m, v = mask_of(vol_dir, "ellipsoid", spec), _data().astype(float)
    lo, hi = v[m].min(), v[m].max()
    lev = np.where(m, np.minimum((v - lo) / (hi - lo) * 6, 5).astype(int) + 1, 0)
    for k, w in by_hand(lev).items():
        assert got[k] == pytest.approx(w, rel=1e-9), k


@pytest.mark.parametrize("chunk", [150_000, 1])
def test_the_size_of_the_slabs_changes_nothing(vol_dir, ellipsoid, monkeypatch, chunk):
    monkeypatch.setattr(region_voxels, "CHUNK_VOXELS", chunk)
    seen = []
    again = measure(vol_dir, "ellipsoid", ELLIPSOID, progress=lambda k, n: seen.append((k, n)))
    for k, v in ellipsoid[0]["values"].items():
        assert again["values"][k] == pytest.approx(v, rel=1e-6), k
    assert [k for k, _ in seen] == list(range(1, seen[-1][1] + 1))


def test_the_geometry_of_an_ellipsoid(ellipsoid):
    from skimage import measure as sk
    g, v, m = ellipsoid[0]["values"], ellipsoid[1], ellipsoid[2]
    assert [g["axis_1"], g["axis_2"], g["axis_3"]] == pytest.approx([88, 68, 60], rel=0.02)
    assert g["elongation"] == pytest.approx(68 / 88, rel=0.02) and g["flatness"] == pytest.approx(60 / 88, rel=0.02)
    assert g["feret_max"] == pytest.approx(88, abs=5) and g["sphere_diameter"] == pytest.approx((88 * 68 * 60) ** (1 / 3), rel=0.01)
    p = 1.6075
    a, b, c = 44, 34, 30
    assert g["surface_area"] == pytest.approx(4 * np.pi * (((a * b) ** p + (a * c) ** p + (b * c) ** p) / 3) ** (1 / p), rel=0.02)
    assert g["inertia_1"] == pytest.approx((b * b + c * c) / 5, rel=0.03) and g["inertia_3"] == pytest.approx((a * a + b * b) / 5, rel=0.03)
    props = sk.regionprops(m.astype(int), intensity_image=v - v[m].min())[0]
    for name, at in (("centroid", props.centroid), ("mass_center", props.centroid_weighted)):
        assert [g[f"{name}_{x}"] for x in "zyx"] == pytest.approx([2 * (q + 0.5) for q in at], rel=1e-6)
    for i, x in enumerate("zyx"):
        assert g[f"extent_{x}"] == 2 * (props.bbox[i + 3] - props.bbox[i])


@pytest.mark.parametrize("chunk", [16_000_000, 1], ids=["whole", "slice by slice"])
def test_the_euler_number_and_the_surface_add_up_over_slabs(monkeypatch, chunk):
    from skimage import measure as sk
    monkeypatch.setattr(region_voxels, "CHUNK_VOXELS", chunk)
    m = ndimage.gaussian_filter(np.random.default_rng(2).normal(size=(24, 26, 28)), 1.2) > 0.05
    m[0], m[-1] = True, True                                     # (up to the ends of the volume)

    class Rv(region_voxels.RegionVoxels):
        meta = None

        def box(self, level):
            return 0, 28, 0, 26, 0, 24

        def layers(self, level, z0, z1, xy):
            return m[z0:z1, xy[2]:xy[3], xy[0]:xy[1]]

    shape = stats_more.Shape((1.0, 1.0, 1.0), (0, 28, 0, 26, 0, 24), 0.0, True)
    for a, b in region_voxels.slabs(0, 24, 28 * 26):
        core = (slice(0, b - a), slice(None), slice(None))
        shape.add(stats_more.Slab(m[a:b].astype(np.float32), m[a:b], core, a, b, None))
    got = shape.values()
    assert got["euler"] == sk.euler_number(m, connectivity=3)
    if chunk > 1:
        type(shape).seen = got["surface_area"]
    else:
        assert got["surface_area"] == pytest.approx(type(shape).seen, rel=1e-12)


def test_a_box_has_its_own_measures(vol_dir):
    g = measure(vol_dir, "box", box(5, 25, 5, 15, 5, 15), groups=["shape"])["values"]
    assert (g["extent_x"], g["extent_y"], g["extent_z"], g["euler"]) == (40, 20, 20, 1)
    assert g["feret_max"] == pytest.approx(math.sqrt(40 ** 2 + 2 * 20 ** 2))
    assert g["surface_area"] == pytest.approx(2 * (2 * 40 * 20 + 20 * 20)) and g["surface_to_volume"] == pytest.approx(0.25)
    assert g["inertia_1"] == pytest.approx(2 * 20 ** 2 / 12) and g["inertia_3"] == pytest.approx((40 ** 2 + 20 ** 2) / 12)


def test_a_wave_and_a_smooth_field_have_the_frequencies_they_were_made_with():
    z, y, x = np.mgrid[0:64, 0:64, 0:64]
    r = measure(_volume("wave", (30000 + 5000 * np.sin(2 * np.pi * x / 16)).astype(np.uint16)), "box", box(0, 64, 0, 64, 0, 64), (64,) * 3, ["frequency"])
    c = r["curves"]["power_spectrum"]
    assert c["x"][int(np.argmax(c["y"]))] == pytest.approx(1 / 32, abs=0.006)                   # (16 voxels of 2)
    assert r["values"]["high_low_ratio"] < 1e-4 and r["exact"] == {"median": True}
    f = ndimage.gaussian_filter(np.random.default_rng(1).normal(size=(80, 80, 80)), 3, mode="wrap")
    r = measure(_volume("smooth", (30000 + f / f.std() * 3000).astype(np.uint16)), "ellipsoid", {"center": [40] * 3, "half": [38] * 3}, (80,) * 3, ["frequency"])
    assert r["values"]["autocorrelation_length"] == pytest.approx(2 * 3 * 2, rel=0.15)          # (exp(-r^2 / 4 s^2): 1/e at 2 s)
    white = measure(_volume("white", np.random.default_rng(0).integers(1000, 2000, (64,) * 3).astype(np.uint16)), "box", box(0, 64, 0, 64, 0, 64), (64,) * 3, ["frequency"])
    y = np.array(white["curves"]["power_spectrum"]["y"][4:])
    assert y.mean() == pytest.approx(1000 ** 2 / 12, rel=0.05) and y.std() < 0.15 * y.mean()    # (flat, at the variance)
    assert white["values"]["wavelet_energy_1"] == pytest.approx(7 / 8, abs=0.02) and white["values"]["autocorrelation_length"] < 2


def test_a_large_region_is_sampled_by_cubes(vol_dir, ellipsoid, monkeypatch):
    monkeypatch.setattr(stats_more, "TILE", 20)
    tiles, everything = stats_more._tiles((0, 60, 3, 52, 0, 15))
    assert len(tiles) == 4 and not everything and all(b[1] - b[0] == 20 and b[3] - b[2] == 20 and (b[4], b[5]) == (0, 15) for b in tiles)
    assert all(0 <= b[0] and b[1] <= 60 and 3 <= b[2] and b[3] <= 52 for b in tiles)
    r = measure(vol_dir, "box", box(0, W, 0, H, 0, D), groups=["frequency"])
    assert r["exact"]["high_low_ratio"] is False and r["values"]["autocorrelation_length"] == pytest.approx(ellipsoid[0]["values"]["autocorrelation_length"], rel=0.3)


def test_likeness_of_neighbours_and_core_and_rim(ellipsoid):
    g, v, m = ellipsoid[0]["values"], ellipsoid[1], ellipsoid[2]
    d = v - v[m].mean()
    products = squares = n = 0
    for a in range(3):
        p, q = [slice(None)] * 3, [slice(None)] * 3
        p[a], q[a] = slice(None, -1), slice(1, None)
        both = m[tuple(p)] & m[tuple(q)]
        x, y = d[tuple(p)][both], d[tuple(q)][both]
        products, squares, n = products + (x * y).sum(), squares + ((x - y) ** 2).sum(), n + len(x)
    assert g["morans_i"] == pytest.approx(products / n / (d[m] ** 2).mean()) and g["gearys_c"] == pytest.approx((m.sum() - 1) * squares / (2 * n * (d[m] ** 2).sum()))
    z, y, x = np.mgrid[0:40, 0:40, 0:40] + 0.5
    r2 = (x - 20) ** 2 + (y - 20) ** 2 + (z - 20) ** 2
    r = measure(_volume("rim", np.where(r2 < 12 ** 2, 2000, 1000).astype(np.uint16)), "ellipsoid", {"center": [20] * 3, "half": [19] * 3}, (40,) * 3, ["spatial"])
    k = r["values"]
    assert k["core_mean"] == pytest.approx(2000, rel=1e-3) and k["rim_mean"] == pytest.approx(1000) and k["core_rim_ratio"] == pytest.approx(2, rel=1e-3)
    assert k["mass_offset"] == pytest.approx(0, abs=1e-6) and r["curves"]["radial_profile"]["y"][0] == pytest.approx(2000)


@pytest.mark.parametrize("kind, spec", [
    ("rectangle", {"plane": "xy", "index": 5, "thickness": 1, "points": [[4, 4], [40, 30]]}),
    ("polygon", {"plane": "xz", "index": 7, "thickness": 1, "points": [[4, 4], [40, 5], [20, 30]]}),
    ("rectangle", {"plane": "yz", "index": 0, "thickness": 500, "points": [[0, 0], [H, D]]}),
    ("box", box(3, 4, 3, 4, 3, 4)), ("box", box(3, 40, 3, 4, 3, 4)),
    ("grown", {"seed": [20, 20, 10], "plane": "xy", "lo": 0, "hi": 65535, "connectivity": 8})],
    ids=["one slice", "polygon across", "the whole volume", "one voxel", "a line", "grown"])
@pytest.mark.parametrize("level", [0, 1])
def test_thin_regions_and_coarser_levels(vol_dir, kind, spec, level):
    if level and kind == "box":
        pytest.skip("smaller than a voxel there")
    r = measure(vol_dir, kind, spec, level=level)
    plain = rs.compute(vol_dir, kind, rs.clean_spec(kind, spec, (W, H, D)), level=level)
    assert r["values"]["count"] == plain["values"]["count"] and r["values"]["mean"] == pytest.approx(plain["values"]["mean"])
    assert all(v is None or math.isfinite(v) for v in r["values"].values())
    if plain["values"]["count"] == 1:
        assert r["values"]["glcm_contrast"] is None and r["values"]["morans_i"] is None and r["values"]["kurtosis"] is None
        assert r["values"]["glszm_zone_percentage"] == 1


def test_a_region_of_one_value():
    r = measure(_volume("flat", np.full((12, 12, 12), 700, np.uint16)), "box", box(1, 11, 1, 11, 1, 11), (12,) * 3)["values"]
    assert (r["entropy"], r["uniformity"], r["variance"], r["glcm_contrast"], r["glcm_homogeneity"], r["huber_mean"]) == (0, 1, 0, 0, 1, 700)
    assert r["skewness"] is None and r["morans_i"] is None and r["high_low_ratio"] is None and r["mass_offset"] == 0
    assert r["glszm_large_zone_emphasis"] == 1000 ** 2


def test_values_that_are_not_whole_numbers_are_sampled(monkeypatch):
    monkeypatch.setattr(stats, "SAMPLE_CAP", 4000)
    x = (_data()[:24, :32, :32] / 65535 - 0.5).astype(np.float32).ravel()
    acc, d = stats.Accumulator(["p90"]), stats_more.Distribution(x.dtype)
    for part in np.array_split(x, 5):
        acc.add(part)
        d.add(part)
    d.close(np.concatenate(acc._sample), acc.stride)
    g = stats_more.intensity(d, acc)
    assert not d.exact and g["energy"] == pytest.approx((x.astype(float) ** 2).sum())
    assert g["p90"] == pytest.approx(np.percentile(x, 90), abs=float(0.1 * x.std())) and g["mode"] == pytest.approx(np.median(x), abs=float(x.std()))


class TestApi:
    @pytest.fixture
    def admin_headers(self, auth, admin):
        return auth(admin)

    @pytest.fixture
    def volume(self, db, admin, vol_dir):
        folder = settings.VOLUMES_DIR / "stats-more"
        shutil.rmtree(folder, ignore_errors=True)
        shutil.copytree(vol_dir, folder)
        v = Volume(slug="stats-more", title="Stats", status=AssetStatus.ready, created_by=admin.id)
        db.add(v)
        db.commit()
        db.refresh(v)
        yield v
        shutil.rmtree(folder, ignore_errors=True)

    def _region(self, client, volume, headers, name, spec):
        r = client.post(f"/api/volumes/{volume.id}/regions", json={"name": name, "kind": "box", "spec": spec}, headers=headers)
        assert r.status_code < 300, r.text
        return r.json()["id"]

    @pytest.mark.parametrize("queued", [False, True])
    def test_groups_and_a_reference_region(self, client, volume, admin_headers, monkeypatch, queued):
        one = self._region(client, volume, admin_headers, "Sample", box(5, 30, 5, 30, 5, 30))
        other = self._region(client, volume, admin_headers, "Air", box(35, 55, 35, 50, 5, 30))
        if queued:                                             # (ten times what the basic ones cost: a task sooner)
            monkeypatch.setattr(settings, "REGION_SYNC_VOXELS", 25 ** 3 * 5)
        base = f"/api/volumes/{volume.id}/regions/{one}"
        r = client.post(f"{base}/stats", json={"level": 0, "groups": ["shape", "frequency", "reference"], "reference_id": other}, headers=admin_headers)
        assert r.status_code == 200, r.text
        assert (r.json()["task_id"] is not None) == queued
        got = client.get(base, headers=admin_headers).json()["stats"]
        v, d = got["values"], _data().astype(float)
        a, b = d[5:30, 5:30, 5:30], d[5:30, 35:50, 35:55]
        assert v["snr"] == pytest.approx(a.mean() / b.std(ddof=1)) and v["cnr"] == pytest.approx(abs(a.mean() - b.mean()) / b.std(ddof=1))
        assert v["reference_mean"] == pytest.approx(b.mean()) and v["extent_x"] == 50 and "glcm_contrast" not in v and v["median"] == np.median(a)
        assert got["settings"]["reference"] == {"id": other, "name": "Air"} and got["settings"]["groups"] == ["reference", "frequency", "shape"]
        assert len(got["curves"]["autocorrelation"]["x"]) == len(got["curves"]["autocorrelation"]["y"]) > 10

    def test_single_statistics_and_what_is_refused(self, client, volume, admin_headers):
        shape = {"selection": {"kind": "box", "spec": box(5, 30, 5, 30, 5, 30)}}
        url = f"/api/volumes/{volume.id}/stats"
        r = client.post(url, json={**shape, "keys": ["p90", "glcm_contrast"]}, headers=admin_headers).json()["stats"]
        assert set(r["values"]) == {"count", "volume", "p90", "glcm_contrast"} and r["curves"] == {}
        for body, code in (({"groups": ["nope"]}, 400), ({"groups": ["reference"]}, 400), ({"groups": ["reference"], "reference_id": 10 ** 6}, 404)):
            assert client.post(url, json={**shape, **body}, headers=admin_headers).status_code == code
        cat = client.get("/api/stats/catalogue").json()["stats"]
        assert {s["group"] for s in cat} == {"basic", *stats.GROUPS} and all(s["default"] == (s["group"] == "basic") for s in cat)
