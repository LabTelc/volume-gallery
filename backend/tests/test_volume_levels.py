"""How many levels a volume's pyramid gets, and the repair that adds the missing ones to a volume packed with too
few: kiln-render keeps every brick of the coarsest level in its atlas, so a flat volume that stopped at level 0
(2048 x 2048 x 100: 2048 bricks) could not be opened."""
import json
import math

import numpy as np
import pytest

from app.config import settings
from app.helpers import volume as vh
from app.helpers.slices import VolumeSlicesKiln
from app.models import Volume
from app.routers import volumes as volumes_router


def old_max_lod(dims, brick=64):
    return max(0, min(10, int(math.floor(math.log2(max(1, min(dims) / brick))))))


@pytest.mark.parametrize("dims", [
    (2048, 2048, 100), (2048, 2048, 2048), (512, 512, 512), (4000, 300, 200), (10, 10, 10),
    (1000, 1000, 64), (8000, 8000, 30), (300, 70000, 300), (64, 64, 64), (65, 65, 65),
])
def test_coarsest_level_fits_and_no_level_is_lost(dims):
    lod = vh.plan_max_lod(dims)
    assert lod >= old_max_lod(dims)
    assert vh.level_bricks(dims, lod) <= vh.BASE_BRICKS_MAX
    if lod > old_max_lod(dims):  # only as many extra levels as needed
        assert vh.level_bricks(dims, lod - 1) > vh.BASE_BRICKS_MAX


def test_the_reported_volume():
    # "The coarsest level needs 2048 pinned bricks, but the atlas has 1728 slots"
    assert vh.level_bricks((2048, 2048, 100), 0) == 2048
    assert vh.plan_max_lod((2048, 2048, 100)) == 2
    assert vh.level_bricks((2048, 2048, 100), 2) == 64


def flat_volume(seed=1):
    """600 x 600 x 40 (z, y, x = 40, 600, 600): 10 x 10 x 1 = 100 bricks at level 0, more than BASE_BRICKS_MAX."""
    rng = np.random.default_rng(seed)
    return rng.integers(0, 4000, size=(40, 600, 600), dtype=np.uint16)


def pack(out, data, **kw):
    return vh.decompose_tiff_stack(None, out, source=data, scratch_dir=out.parent, log=lambda _m: None, **kw)


def test_new_flat_volume_gets_a_coarser_level(tmp_path):
    assert pack(tmp_path / "vol", flat_volume()) == 1
    meta = json.loads((tmp_path / "vol" / "volume.json").read_text())
    assert [l["bricks"] for l in meta["levels"]] == [[10, 10, 1], [5, 5, 1]]
    assert not vh.needs_more_levels(tmp_path / "vol")


def test_repair_matches_packing_from_scratch(tmp_path):
    data = flat_volume()
    old, fresh = tmp_path / "old", tmp_path / "fresh"
    pack(old, data, max_lod=0)  # as volumes were packed before
    pack(fresh, data)
    assert vh.needs_more_levels(old)
    assert vh.add_coarser_levels(old, tmp_path / "scratch", log=lambda _m: None) == 1
    assert not vh.needs_more_levels(old)
    assert vh.add_coarser_levels(old, tmp_path / "scratch", log=lambda _m: None) is None  # nothing left to do

    a, b = (json.loads((d / "volume.json").read_text()) for d in (old, fresh))
    for key in ("maxLod", "levels", "originalDimensions", "format"):
        assert a[key] == b[key]
    for name in ("lod1.bin", "lod1_index.json", "lod1_index.npy", "lod1_zindex.npy", "lod0.bin"):
        assert (old / name).read_bytes() == (fresh / name).read_bytes(), name
    assert sorted(p.name for p in (tmp_path / "scratch").iterdir()) == []  # its temporary copies are gone

    level1 = VolumeSlicesKiln(old, 1)
    assert (level1.dims["x"], level1.dims["y"], level1.dims["z"]) == (300, 300, 20)
    expected = data.reshape(20, 2, 300, 2, 300, 2).astype(np.float32).mean(axis=(1, 3, 5))
    got = level1.read_brick_core(0, 0, 0)[:20, :64, :64]
    assert np.array_equal(got, np.floor(expected[:, :64, :64] + 0.5).astype(np.uint16))


def test_backfill_updates_the_volume(make_volume, db):
    volume = make_volume("flat", levels=1, with_data=False)
    pack(settings.VOLUMES_DIR / "flat", flat_volume(), max_lod=0)
    volumes_router.backfill_missing_levels()
    db.refresh(volume)
    assert volume.num_lod_levels == 1
    assert not (settings.PROCESSING_DIR / "_levels_flat").exists()
    meta = json.loads((settings.VOLUMES_DIR / "flat" / "volume.json").read_text())
    assert meta["maxLod"] == 1 and len(meta["levels"]) == 2


def test_backfill_leaves_other_volumes_alone(make_volume, db):
    volume = make_volume("cube")  # conftest's stand-in files: no bricks listed
    before = (settings.VOLUMES_DIR / "cube" / "volume.json").read_bytes()
    volumes_router.backfill_missing_levels()
    db.refresh(volume)
    assert volume.num_lod_levels == 2
    assert (settings.VOLUMES_DIR / "cube" / "volume.json").read_bytes() == before
