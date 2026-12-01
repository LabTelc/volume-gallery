"""Plans of slice planes (helpers/slices.py, plan_plane): which blocks a plane's image reads from."""
import random
import shutil

import numpy as np
import pytest
import tifffile

from app.config import settings
from app.helpers import slices
from app.helpers.volume import decompose_tiff_stack

W, H, D = 70, 50, 40   # not multiples of the block size (16 on the finest level)


@pytest.fixture(scope="module")
def store():
    root = settings.DATA_DIR.parent / "plan-volume"
    shutil.rmtree(root, ignore_errors=True)
    (root / "src").mkdir(parents=True)
    rng = np.random.default_rng(3)
    for z in range(D):
        tifffile.imwrite(root / "src" / f"s_{z:04d}.tif", rng.integers(1, 60000, size=(H, W)).astype(np.uint16))
    decompose_tiff_stack(root / "src", root / "vol", max_lod=1, log=lambda _m: None)
    return slices.VolumeSlicesKiln(root / "vol", 0)


def general(store, monkeypatch, *args):
    """The plan worked out pixel by pixel (the path every tilted plane takes)."""
    with monkeypatch.context() as m:
        m.setattr(slices, "_aligned_axes", lambda du, dv: None)
        return store.plan_plane(*args)


def test_axis_aligned_plans_are_the_same_as_pixel_by_pixel(store, monkeypatch):
    rng = random.Random(5)
    frames = [((1, 0, 0), (0, 1, 0)), ((1, 0, 0), (0, 0, 1)), ((0, 1, 0), (0, 0, 1)), ((-1, 0, 0), (0, 1, 0)),
              ((0, -1, 0), (0, 0, -1)), ((0, 0, 1), (1, 0, 0))]
    for _ in range(120):
        u, v = rng.choice(frames)
        normal = 3 - u.index(next(c for c in u if c)) - v.index(next(c for c in v if c))
        origin = [rng.uniform(-40, 110) for _ in range(3)]
        if rng.random() < 0.7:
            origin[normal] = rng.choice([rng.randint(0, 39), 15, 16, 31, 32]) + 0.5   # a voxel slice, as the panes ask
        args = (tuple(origin), u, v, rng.choice([1.0, 0.5, 0.37, 2.0, 3.3]), rng.randint(1, 150), rng.randint(1, 150))
        fast = store.plan_plane(*args)
        assert fast["blocks"] == general(store, monkeypatch, *args)["blocks"], args
        assert fast["totalWeight"] == general(store, monkeypatch, *args)["totalWeight"]


def test_a_slice_on_a_block_boundary_reads_one_layer_of_blocks(store, monkeypatch):
    for z in (15, 16, 31, 32, 20):   # 16 and 32 start a block layer, 15 and 31 end one
        for plan in (store.plan_plane((0, 0, z + 0.5), (1, 0, 0), (0, 1, 0), 1.0, W, H),
                     general(store, monkeypatch, (0, 0, z + 0.5), (1, 0, 0), (0, 1, 0), 1.0, W, H)):
            layers = set(plan["blocks"][2::4])
            assert layers == {z // 16}, (z, layers)
    # off a voxel (a sample between two slices) both layers are read, as before
    plan = store.plan_plane((0, 0, 16.2), (1, 0, 0), (0, 1, 0), 1.0, W, H)
    assert set(plan["blocks"][2::4]) == {0, 1}


def test_a_tilted_plane_still_takes_the_general_path(store):
    c, s = np.cos(0.3), np.sin(0.3)
    assert slices._aligned_axes(np.array([c, 0, s]), np.array([0, 1, 0])) is None
    plan = store.plan_plane((0, 0, 10), (c, 0, s), (0, 1, 0), 1.0, 60, 40)
    assert len(set(plan["blocks"][2::4])) > 1
