"""The server's filter chain (helpers/slice_filters.py) against what the browser computes.

tests/fixtures/filter_golden.json is written from the browser's CPU reference filters by
frontend/tests/gen-filter-fixtures.mjs: a test image, the parameters of each case as a client might send them, what
the browser makes of them (validated parameters, resolved steps) and the picture it computes. Everything here must
agree with it."""
import json
from pathlib import Path

import numpy as np
import pytest

from app.helpers import slice_filters as sf

GOLDEN = json.loads((Path(__file__).parent / "fixtures" / "filter_golden.json").read_text(encoding="utf-8"))
W, H = GOLDEN["width"], GOLDEN["height"]
IMAGE = np.array(GOLDEN["image"], dtype=np.float64).reshape(H, W)
CTX = GOLDEN["context"]


def close(a, b, rel=1e-6):
    """Equal up to rounding (the golden numbers have 9 significant digits)."""
    if isinstance(a, dict):
        return a.keys() == b.keys() and all(close(a[k], b[k], rel) for k in a)
    if isinstance(a, (list, tuple)):
        return len(a) == len(b) and all(close(x, y, rel) for x, y in zip(a, b))
    if isinstance(a, bool) or isinstance(a, str) or a is None:
        return a == b
    return abs(a - b) <= rel * max(1.0, abs(a), abs(b))


def without_uid(steps):
    return [{k: v for k, v in s.items() if k != "uid"} for s in steps]


@pytest.mark.parametrize("case", GOLDEN["cases"], ids=[c["name"] for c in GOLDEN["cases"]])
def test_case_matches_the_browser(case):
    chain = sf.clean_chain({"v": 1, "items": [{"id": case["raw"]["id"], "enabled": True, "params": case["raw"]["params"]}]})
    # the parameters are brought into their ranges like the Filter panel does it
    assert close(chain["items"][0]["params"], case["coerced"])
    ctx = dict(CTX, texelsPerVoxel=case["texelsPerVoxel"])
    steps = sf.resolve_chain(chain, ctx)
    assert close(without_uid(steps), without_uid(case["steps"]))
    out = sf.apply_steps(IMAGE.copy(), steps)
    expected = np.array(case["output"]).reshape(H, W)
    scale = max(1.0, float(np.abs(expected).max()))
    assert np.abs(out - expected).max() <= 2e-6 * scale, f"max difference {np.abs(out - expected).max()}"


def test_a_chain_of_several_filters_leaves_out_the_off_and_neutral_ones():
    chain = sf.clean_chain(GOLDEN["mixed"]["raw"])
    steps = sf.resolve_chain(chain, dict(CTX, texelsPerVoxel=1))
    assert close(without_uid(steps), without_uid(GOLDEN["mixed"]["steps"]))
    out = sf.apply_steps(IMAGE.copy(), steps)
    assert np.abs(out - np.array(GOLDEN["mixed"]["output"]).reshape(H, W)).max() < 1e-3


def test_statistics_match_the_browser():
    stats = GOLDEN["stats"]
    assert sf.noise_sigma(IMAGE) == pytest.approx(stats["noiseSigma"], rel=1e-8)
    assert sf.plane_extent(IMAGE) == stats["extent"]
    pw = stats["percentileWindow"]
    r = sf.percentile_range(IMAGE.astype(np.uint16))
    assert r["lo"] == pytest.approx(CTX["planeRange"]["lo"], rel=1e-8)
    assert r["hi"] == pytest.approx(CTX["planeRange"]["hi"], rel=1e-8)
    assert (r["lo"] + r["hi"]) / 2 == pytest.approx(pw["center"]) and r["hi"] - r["lo"] == pytest.approx(pw["width"])


def test_slab_matches_the_browser():
    planes = np.array(GOLDEN["slab"]["planes"]).reshape(5, H, W)
    for entry in GOLDEN["slab"]["results"]:
        out = sf.slab_combine(planes, entry["mode"])
        assert np.abs(out - np.array(entry["output"]).reshape(H, W)).max() < 1e-4, entry["mode"]
    idx = GOLDEN["slab"]["indices"]
    assert sf.slab_indices(0, 10, 5) == idx["at0"]
    assert sf.slab_indices(5, 10, 5) == idx["middle"]
    assert sf.slab_indices(9, 10, 5) == idx["end"]
    assert sf.slab_indices(4, 10, 1) == idx["thin"]


def test_every_filter_of_the_registry_has_a_step_or_is_neutral_by_default():
    """A filter added to the browser's list must get a place in resolve_chain / apply_step."""
    for fid in sf.FILTERS:
        chain = sf.clean_chain({"items": [{"id": fid}]})
        for step in sf.resolve_chain(chain, dict(CTX, texelsPerVoxel=1)):
            sf.apply_step(IMAGE.astype(np.float32)[:20, :20].copy() if step["id"] != "ring" else IMAGE.astype(np.float32), step)


# ------------------------------------------------------------------------------------------ validation

def test_unknown_filters_and_malformed_chains_are_refused():
    for bad in (None, [], {}, {"items": "x"}, {"items": [{"id": "../etc"}]}, {"items": [{"id": "analysis"}]}, {"items": [1]}):
        with pytest.raises(sf.ChainError):
            sf.clean_chain(bad)
    with pytest.raises(sf.ChainError):
        sf.clean_chain({"items": [{"id": "median"}] * (sf.MAX_CHAIN_ITEMS + 1)})


def test_parameters_are_clamped_and_unusable_values_keep_the_default():
    c = sf.clean_chain({"items": [{"id": "gaussian", "params": {"sigma": 1e9}}, {"id": "gaussian", "params": {"sigma": "abc"}},
                                  {"id": "gaussian", "params": {"sigma": float("nan"), "nonsense": 1}}, {"id": "bilateral", "params": {"advanced": "true"}}]})
    assert c["items"][0]["params"]["sigma"] == 5
    assert c["items"][1]["params"]["sigma"] == 1  # the default
    assert c["items"][2]["params"] == {"sigma": 1}
    assert c["items"][3]["params"]["advanced"] is True


def test_the_slab_median_is_limited_and_the_slab_describes_itself():
    c = sf.clean_chain({"items": [{"id": "median"}, {"id": "gaussian", "enabled": False}], "source": {"thickness": 31, "mode": "median"}})
    assert c["source"] == {"thickness": sf.SLAB_MEDIAN_MAX, "mode": "median"}
    assert sf.slab_half(c) == 4
    assert sf.describe(c) == ["slab", "median"]


def test_to_dtype_rounds_half_up_and_clips():
    out = sf.to_dtype(np.array([-3.2, 0.49, 0.5, 254.5, 300.0]), np.uint8)
    assert out.tolist() == [0, 0, 1, 255, 255] and out.dtype == np.uint8
<<<<<<< HEAD


def test_a_chain_of_only_clahe_has_an_effect():
    assert sf.has_effect(sf.clean_chain({"items": [{"id": "clahe"}]}))
    assert not sf.has_effect(sf.clean_chain({"items": [{"id": "sharpen", "params": {"strength": 0}}]}))
=======
>>>>>>> 395834abdf3b0673f68fbddd3d6b2cfa59fe664c
