"""The voxels of a region at any level of its volume, whatever the region is: a shape (box, ellipsoid, cylinder, turned
or not), a region grown on one slice, or a mask (grown through the volume, or imported). Everything that needs a region
as voxels goes through here: its statistics, a mesh made inside it, its export, its label image for the 3D view.

    voxels_of(vol_dir, kind, spec, mask_file)   a RegionVoxels
    rv.box(level)                                the voxels of the level that may be inside: (x0, x1, y0, y1, z0, z1),
                                                 within the level (empty when x1 <= x0, ...)
    rv.layers(level, z0, z1, (x0, x1, y0, y1))   which voxels of slices z0..z1 of that part are inside: bool (z, y, x)
    stats_of(vol_dir, rv, level)                 the statistics of the voxels inside (region_stats._result)

A voxel of a level is inside when its centre is (region_stats.py has the rules for shapes). A mask counts the voxels of
another level by nearest: a voxel is inside when its centre falls in a voxel of the mask.

A shape may be turned: `"rotation": [w, x, y, z]`, a unit quaternion that takes the shape's own axes (along which `half`
and a cylinder's `axis` are given) to the volume's, about its centre. Without it the shape is axis-aligned.
"""
import math
from pathlib import Path
from typing import Callable, Dict, List, Optional, Sequence, Tuple

import numpy as np

from .region_stats import (MASK, PORES, SLICE_KINDS, Accumulator, GROWN, PLANES, _result, _scale, grow_plane, has_mask, inside as _inside_unit,
                           level_dims, rotation_matrix, world_half)
from .slices import VolumeSlicesKiln
from .tiff_export import level_spacing, read_meta
from .volume_mesh import BRICK, _Reader
from . import stats

CHUNK_VOXELS = 16_000_000   # at most this many voxels are read at once


class RegionVoxels:
    meta: dict

    def box(self, level: int) -> Tuple[int, int, int, int, int, int]:
        raise NotImplementedError

    def layers(self, level: int, z0: int, z1: int, xy: Tuple[int, int, int, int]) -> np.ndarray:
        raise NotImplementedError


class ShapeVoxels(RegionVoxels):
    def __init__(self, meta: dict, kind: str, spec: dict):
        self.meta, self.kind, self.spec = meta, kind, spec
        self.R = rotation_matrix(spec.get("rotation"))
        self.center = [float(v) for v in spec["center"]]
        self.half = [float(v) for v in spec["half"]]
        self.sp = level_spacing(meta, 0)     # (a turned shape turns in physical space)

    def box(self, level: int):
        dims = level_dims(self.meta, level)
        scale = _scale(self.meta, level)
        wh = world_half(self.spec, self.sp)
        out = []
        for a in range(3):
            c, r, s = self.center[a], wh[a], scale[a]
            i0 = math.ceil((c - r) / s - 0.5 - 1e-9)
            i1 = math.floor((c + r) / s - 0.5 + 1e-9) + 1
            out += [max(0, i0), min(dims[a], i1)]
        return tuple(out)

    def layers(self, level: int, z0: int, z1: int, xy):
        x0, x1, y0, y1 = xy
        scale = _scale(self.meta, level)
        c, r = self.center, self.half
        dx = (np.arange(x0, x1) + 0.5) * scale[0] - c[0]
        dy = (np.arange(y0, y1) + 0.5) * scale[1] - c[1]
        dz = (np.arange(z0, z1) + 0.5) * scale[2] - c[2]
        if self.R is None:
            return _inside_unit(self.kind, self.spec, (dx / r[0])[None, None, :], (dy / r[1])[None, :, None], (dz / r[2])[:, None, None])
        R, sp = self.R, self.sp
        out = np.empty((z1 - z0, y1 - y0, x1 - x0), dtype=bool)
        px, py, pz = dx[None, :] * sp[0], dy[:, None] * sp[1], dz * sp[2]     # (physical)
        for k in range(z1 - z0):   # (one slice at a time: three float arrays of one slice)
            # the shape's own coordinates: R^T (p - c), physically, in units of its half-sizes
            u = [(R[0, j] * px + R[1, j] * py + R[2, j] * pz[k]) / (r[j] * sp[j]) for j in range(3)]
            out[k] = _inside_unit(self.kind, self.spec, u[0], u[1], u[2])
        return out


class MaskVoxels(RegionVoxels):
    def __init__(self, meta: dict, mask):
        self.meta, self.m = meta, mask

    def _ratio(self, level: int) -> List[float]:
        s = _scale(self.meta, level)
        return [s[a] / self.m.scale[a] for a in range(3)]   # mask voxels per voxel of `level`

    def box(self, level: int):
        dims = level_dims(self.meta, level)
        if self.m.empty:
            return (0, 0, 0, 0, 0, 0)
        ratio = self._ratio(level)
        out = []
        for a in range(3):
            lo = self.m.origin[a] / ratio[a] - 0.5
            hi = (self.m.origin[a] + self.m.size[a]) / ratio[a] - 0.5
            out += [max(0, math.ceil(lo - 1e-9)), min(dims[a], math.floor(hi - 1e-9) + 1)]
        return tuple(out)

    def layers(self, level: int, z0: int, z1: int, xy):
        x0, x1, y0, y1 = xy
        m = self.m
        out = np.zeros((z1 - z0, y1 - y0, x1 - x0), dtype=bool)
        if m.empty or out.size == 0:
            return out
        ratio = self._ratio(level)

        def index(a, idx):   # mask voxel of each voxel's centre, relative to the mask's box; -1: outside it
            i = np.floor((idx + 0.5) * ratio[a]).astype(np.int64) - m.origin[a]
            return np.where((i >= 0) & (i < m.size[a]), i, -1)

        ix, iy, iz = index(0, np.arange(x0, x1)), index(1, np.arange(y0, y1)), index(2, np.arange(z0, z1))
        cols, rows = np.nonzero(ix >= 0)[0], np.nonzero(iy >= 0)[0]
        if not len(cols) or not len(rows):
            return out
        unpacked: Dict[int, np.ndarray] = {}
        for k, z in enumerate(iz):
            if z < 0:
                continue
            layer = unpacked.get(int(z))
            if layer is None:
                layer = unpacked[int(z)] = m.layer(int(z))
            out[k][np.ix_(rows, cols)] = layer[np.ix_(iy[rows], ix[cols])]
        return out


class SliceVoxels(RegionVoxels):
    """A slice region (rectangle, ellipse, polygon on one slice of `plane`, through `thickness` slices centred on `index`).
    In the plane a voxel is inside when its centre is, by the viewer's rule (frontend/js/slice/roi.js forEachSpan): the
    lower edges count and the upper ones do not (a rectangle [a0, a1) x [b0, b1); a polygon even-odd, a row's crossings
    taken half-open); an ellipse with its edge. Along the normal: when its centre falls in the slices
    [index - (thickness - 1) // 2, ... + thickness), cut to the volume."""

    def __init__(self, meta: dict, kind: str, spec: dict):
        self.meta, self.kind, self.spec = meta, kind, spec
        self.iu, self.iv, self.n = PLANES[spec["plane"]]
        self.pts = np.array(spec["points"], dtype=np.float64)
        dims0 = level_dims(meta, 0)
        first = int(spec["index"]) - (int(spec["thickness"]) - 1) // 2
        self.n0, self.n1 = max(0, first), min(dims0[self.n], first + int(spec["thickness"]))   # (level-0 slices)

    def extent(self) -> Tuple[float, float, float, float]:
        """The shape's bounds in the plane (level 0): u0, u1, v0, v1."""
        return float(self.pts[:, 0].min()), float(self.pts[:, 0].max()), float(self.pts[:, 1].min()), float(self.pts[:, 1].max())

    def _range(self, lo: float, hi: float, s: float, size: int) -> Tuple[int, int]:
        # the voxels of a level whose centres (i + 0.5) s lie in [lo, hi] (the ellipse's edge counts: one more at most)
        return max(0, math.ceil(lo / s - 0.5 - 1e-9)), min(size, math.floor(hi / s - 0.5 + 1e-9) + 1)

    def box(self, level: int):
        dims = level_dims(self.meta, level)
        scale = _scale(self.meta, level)
        u0, u1, v0, v1 = self.extent()
        out = [0, 0, 0, 0, 0, 0]
        out[2 * self.iu: 2 * self.iu + 2] = self._range(u0, u1, scale[self.iu], dims[self.iu])
        out[2 * self.iv: 2 * self.iv + 2] = self._range(v0, v1, scale[self.iv], dims[self.iv])
        s = scale[self.n]
        out[2 * self.n: 2 * self.n + 2] = [max(0, math.ceil(self.n0 / s - 0.5 - 1e-9)), min(dims[self.n], math.ceil(self.n1 / s - 0.5 - 1e-9))]
        return tuple(out)

    def plane_mask(self, uc: np.ndarray, vc: np.ndarray) -> np.ndarray:
        """Which of the points (uc[j], vc[i]) (level-0 coordinates of centres) are inside the shape: bool (v, u)."""
        u, v = uc[None, :], vc[:, None]
        if self.kind == "rectangle":
            u0, u1, v0, v1 = self.extent()
            return (u >= u0) & (u < u1) & (v >= v0) & (v < v1)
        if self.kind == "ellipse":
            u0, u1, v0, v1 = self.extent()
            cu, cv, ru, rv = (u0 + u1) / 2, (v0 + v1) / 2, (u1 - u0) / 2, (v1 - v0) / 2
            return ((u - cu) / ru) ** 2 + ((v - cv) / rv) ** 2 <= 1 + 1e-12
        out = np.zeros((vc.size, uc.size), dtype=bool)
        a, b = self.pts, np.roll(self.pts, -1, axis=0)
        for i, y in enumerate(vc):   # (a row at a time: its crossings with the edges, half-open, even-odd)
            cross = ((a[:, 1] <= y) & (y < b[:, 1])) | ((b[:, 1] <= y) & (y < a[:, 1]))
            if not cross.any():
                continue
            xa, ya, xb, yb = a[cross, 0], a[cross, 1], b[cross, 0], b[cross, 1]
            xs = np.sort(xa + (y - ya) / (yb - ya) * (xb - xa))
            for k in range(0, len(xs) - 1, 2):
                out[i] |= (uc >= xs[k]) & (uc < xs[k + 1])
        return out

    def layers(self, level: int, z0: int, z1: int, xy):
        x0, x1, y0, y1 = xy
        scale = _scale(self.meta, level)
        rng = {0: (x0, x1), 1: (y0, y1), 2: (z0, z1)}
        centres = {a: (np.arange(*rng[a]) + 0.5) * scale[a] for a in range(3)}
        flat = self.plane_mask(centres[self.iu], centres[self.iv])                     # (v, u)
        along = (centres[self.n] >= self.n0) & (centres[self.n] < self.n1)
        # (v, u, n) -> (z, y, x)
        cube = flat[:, :, None] & along[None, None, :]
        order = {self.iv: 0, self.iu: 1, self.n: 2}
        return np.transpose(cube, [order[2], order[1], order[0]])

    def geometry(self, level: int, count: int) -> Dict[str, float]:
        """What a slice region has beyond the voxels' statistics: the area on one slice (the voxels counted, per layer of
        the level along the normal), the outline's length, the diameter of the circle of that area (physical units)."""
        sp = level_spacing(self.meta, level)
        sp0 = level_spacing(self.meta, 0)
        b = self.box(level)
        layers = max(1, b[2 * self.n + 1] - b[2 * self.n])
        area = count / layers * sp[self.iu] * sp[self.iv]
        su, sv = sp0[self.iu], sp0[self.iv]
        u0, u1, v0, v1 = self.extent()
        if self.kind == "rectangle":
            perimeter = 2 * ((u1 - u0) * su + (v1 - v0) * sv)
        elif self.kind == "ellipse":
            ru, rv = (u1 - u0) / 2 * su, (v1 - v0) / 2 * sv
            h = ((ru - rv) / (ru + rv)) ** 2
            perimeter = math.pi * (ru + rv) * (1 + 3 * h / (10 + math.sqrt(4 - 3 * h)))   # (Ramanujan)
        else:
            d = (np.roll(self.pts, -1, axis=0) - self.pts) * [su, sv]
            perimeter = float(np.hypot(d[:, 0], d[:, 1]).sum())
        return {"area": area, "perimeter": perimeter, "equivalent_diameter": 2 * math.sqrt(area / math.pi)}


def voxels_of(vol_dir: Path, kind: str, spec: dict, mask_file: Optional[Path] = None, meta: Optional[dict] = None,
              level: int = 0) -> RegionVoxels:
    """The region as voxels (`level`: the one a region grown on a slice is grown at). ValueError when its mask is not there (a region grown in 3D that has not been grown yet)."""
    from .region_grow import Mask, open_mask
    vol_dir = Path(vol_dir)
    meta = meta or read_meta(vol_dir)
    if kind == PORES:   # (mask_file: their folder)
        from .pores import PoreStore, PoreVoxels
        if mask_file is None:
            raise ValueError("The pores have not been found yet")
        return PoreVoxels(meta, PoreStore(mask_file))
    if has_mask(kind, spec):
        if mask_file is None or not Path(mask_file).is_file():
            raise ValueError("The region has not been grown yet" if kind == GROWN else "The region's mask is missing")
        return MaskVoxels(meta, open_mask(Path(mask_file)))
    if kind == GROWN:   # (on one slice: grown again, at full resolution unless told otherwise, a mask one voxel thick)
        g = grow_plane(vol_dir, spec, level)
        iu, iv, n = PLANES[spec["plane"]]
        mask2d = g["mask"]                               # (v, u)
        shape = [1, 1, 1]
        shape[iu], shape[iv] = mask2d.shape[1], mask2d.shape[0]
        origin = [0, 0, 0]
        origin[iu], origin[iv], origin[n] = g["u0"], g["v0"], g["index"]
        if spec["plane"] == "xy":
            vol = mask2d[None, :, :]
        elif spec["plane"] == "xz":
            vol = mask2d[:, None, :]                     # rows z, columns x
        else:
            vol = mask2d[:, :, None]                     # rows z, columns y
        return MaskVoxels(meta, Mask.from_bool(vol, origin, level, g["scale"]))
    if kind in SLICE_KINDS:
        return SliceVoxels(meta, kind, spec)
    return ShapeVoxels(meta, kind, spec)


def slabs(z0: int, z1: int, nxy: int) -> List[Tuple[int, int]]:
    """Slices z0..z1 in pieces that stay within one brick layer and hold at most CHUNK_VOXELS voxels."""
    step = max(1, min(BRICK, CHUNK_VOXELS // max(1, nxy)))
    out = []
    a = z0
    while a < z1:
        b = min(z1, (a // BRICK + 1) * BRICK, a + step)
        out.append((a, b))
        a = b
    return out


def stats_of(vol_dir: Path, rv: RegionVoxels, level: int, *, threads: int = 4,
             progress: Optional[Callable[[int, int], None]] = None, keys=None) -> dict:
    """The statistics of the voxels of `level` inside the region (as region_stats.compute)."""
    import time
    started = time.monotonic()
    x0, x1, y0, y1, z0, z1 = rv.box(level)
    acc = Accumulator(keys)
    more = None
    if stats.groups_of(acc.keys):
        more = stats.compute(vol_dir, rv, level, level_dims(rv.meta, level), acc, threads=threads, progress=progress)
    elif x1 > x0 and y1 > y0 and z1 > z0:
        reader = _Reader(VolumeSlicesKiln(Path(vol_dir), level), x0, x1, y0, y1, threads=threads)
        try:
            parts = slabs(z0, z1, (x1 - x0) * (y1 - y0))
            for k, (a, b) in enumerate(parts):
                inside = rv.layers(level, a, b, (x0, x1, y0, y1))
                if inside.any():
                    acc.add(reader.read(a, b)[inside])
                if progress:
                    progress(k + 1, len(parts))
        finally:
            reader.close()
    res = _result(rv.meta, level, acc, started)
    if more:
        res["values"].update(more.pop("values"))
        res["exact"].update(more.pop("exact"))
        res.update(more)
    if isinstance(rv, SliceVoxels):   # (area, outline: the slice-only statistics of the catalogue)
        extra = {k: v for k, v in rv.geometry(level, acc.count).items() if k in acc.keys}
        res["values"].update(extra)
        res["keys"] = [k for k in stats.keys_of(acc.keys, slice_region=True)]
    return res


def voxels_of_row(vol_dir: Path, row, meta: Optional[dict] = None) -> RegionVoxels:
    """voxels_of for a VolumeRegion row (its kind, spec and mask file)."""
    import json
    from .pores import pores_dir
    from .region_grow import mask_path
    where = pores_dir if row.kind == PORES else mask_path
    return voxels_of(vol_dir, row.kind, json.loads(row.spec), where(vol_dir, row.id), meta)


def clip_to(box: Tuple[int, ...], region: Optional[tuple]) -> tuple:
    """A box (x0, x1, y0, y1, z0, z1) cut to another (None: not cut)."""
    if region is None:
        return tuple(box)
    out = []
    for a in range(3):
        out += [max(box[2 * a], region[2 * a]), min(box[2 * a + 1], region[2 * a + 1])]
    return tuple(out)
