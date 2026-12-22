"""Regions of a volume (3D; slice regions are the viewer's, frontend/js/slice/roi.js) defined by a shape, and the statistics of the voxels inside them.

    clean_spec(kind, spec, dims)       a shape as the person gave it -> the stored form (ValueError with a message)
    voxels_in_box(...)                 how many voxels of a level the shape's bounding box holds (the cost of a run)
    compute(vol_dir, kind, spec, ...)  the statistics: reads the level brick layer by brick layer, only the bricks of the
                                       shape's bounding box, and tests each voxel's centre against the shape

A shape is given in **voxel coordinates of level 0** (continuous: voxel i covers [i, i + 1), its centre is
at i + 0.5), so it does not depend on the level the statistics are computed at:

    {"center": [cx, cy, cz], "half": [rx, ry, rz]}                  box, ellipsoid (a sphere has equal radii)
    {"center": [...], "half": [...], "axis": "x" | "y" | "z"}      cylinder: `half` along `axis` is half its length, the
                                                                    other two are the radii of its (elliptic) cross-section
    ... "rotation": [w, x, y, z]                                    turned (optional): a unit quaternion taking the shape's
                                                                    own axes (those of `half` and `axis`) to the volume's,
                                                                    in physical space (with the voxel size): its own axis j
                                                                    is half[j] voxels of the volume's axis j long

A voxel of level L is inside when its centre is: voxel i of an axis whose level-L voxel is s times the size of level 0's
has its centre at (i + 0.5) s in level-0 coordinates. Flat faces (a box's, a cylinder's ends) include their lower side
and not their upper one, like the 2D regions of the slice views: two boxes that share a face share no voxel, and a box
whose faces fall on voxel centres keeps its size at every level. The curved surfaces include their boundary. Voxels
outside the volume are not counted (a shape may reach beyond the volume, as long as some of it is inside).

A **grown** region (kind "grown", this slice only for now) is the voxels of one slice connected to a clicked voxel (the seed)
whose values are in a range, found again from its recipe whenever it is needed (grow_plane), so nothing but the recipe is
stored:

    {"seed": [x, y, z], "plane": "xy" | "xz" | "yz", "lo": a, "hi": b, "connectivity": 4 | 8,
     "bbox": [[x0, x1], [y0, y1], [z0, z1]]}

or, grown through the whole volume (`"mode": "3d"`, helpers/region_grow.py), with the level it is grown at and an optional
limit on its voxels (`"level": L, "max_voxels": n`). A 3D region is grown once, by a task, into a mask file; its statistics
read that mask (`mask_path`).

The seed is a voxel of level 0 (whole numbers) and picks the slice (its coordinate along the plane's normal); a voxel is in
when lo <= value <= hi and it is connected to the seed through such voxels (4: by their sides; 8: corners too). `bbox`
(half-open, level 0) is written by the server when it grows the region. At a coarser level the same recipe runs on that
level's slice through the seed.

The statistics are those of the stored values (no window, no filter). For now: count, mean, and the volume the voxels
fill (count times the level's voxel volume, in the volume's unit cubed); the accumulator is where more go later.
"""
import math
import time
from pathlib import Path
from typing import Callable, Dict, List, Optional, Sequence, Tuple

import numpy as np

from .slices import VolumeSlicesKiln
from .tiff_export import _levels, level_spacing, read_meta
from . import stats
from .stats import Accumulator
from .volume_mesh import BRICK, _Reader

SHAPE_KINDS = ("box", "ellipsoid", "cylinder")
GROWN = "grown"
MASK = "mask"           # an imported region (Import): its voxels are a mask file, like a region grown in 3D; only the server makes them
PORES = "pores"         # the pores of an analysis (helpers/pores.py): one region whose voxels carry the pores' numbers; made by its task only
# Slice regions: a rectangle, an ellipse (the one inside the rectangle of its two corners) or a polygon drawn on one slice of a
# plane, through `thickness` slices centred on `index`: {plane, index, thickness, points: [[u, v], ...]} in level-0
# coordinates of the plane's axes (region_voxels.SliceVoxels has the rule for which voxels are inside)
SLICE_KINDS = ("rectangle", "ellipse", "polygon")
KINDS = SHAPE_KINDS + (GROWN, MASK, PORES) + SLICE_KINDS
MAX_POLYGON_POINTS = 64
AXES = ("x", "y", "z")
PLANES = {"xy": (0, 1, 2), "xz": (0, 2, 1), "yz": (1, 2, 0)}   # the axes (u, v, normal) of each plane, as indices of x, y, z
MIN_HALF = 0.5          # the smallest half-size: one voxel across
MAX_REACH = 4.0         # a half-size may be at most this many times the volume's size along its axis


def level_dims(meta: dict, level: int) -> Tuple[int, int, int]:
    for lv in _levels(meta):
        if lv["lod"] == level:
            w, h, d = (int(v) for v in lv["dimensions"])
            return w, h, d
    raise ValueError(f"This volume has no level {level}")


def clean_spec(kind: str, spec: dict, dims: Tuple[int, int, int]) -> dict:
    """The shape in its stored form: numbers rounded to 1/1000 of a voxel, the axis of a cylinder ("z" when not given).
    `dims` are level 0's. ValueError with a message for the person when it is not a shape, or lies outside the volume."""
    if kind not in KINDS:
        raise ValueError(f"Unknown kind of region: {kind!r}")
    if not isinstance(spec, dict):
        raise ValueError("The shape is missing")
    if kind == GROWN:
        return clean_grown(spec, dims)
    if kind == PORES:
        raise ValueError("Pores are found by a pore analysis; they cannot be drawn")
    if kind == MASK:
        raise ValueError("An imported region's voxels come from the file it was imported from; they cannot be changed")
    if kind in SLICE_KINDS:
        return clean_slice(kind, spec, dims)
    try:
        center = [float(v) for v in spec.get("center")]
        half = [float(v) for v in spec.get("half")]
    except (TypeError, ValueError):
        raise ValueError("The shape needs a centre and a size (three numbers each)")
    if len(center) != 3 or len(half) != 3 or not all(math.isfinite(v) for v in center + half):
        raise ValueError("The shape needs a centre and a size (three numbers each)")
    rotation = clean_rotation(spec.get("rotation"))
    reach = world_half({"half": half, "rotation": rotation})
    for a in range(3):
        if half[a] < MIN_HALF:
            raise ValueError("The shape must be at least one voxel across")
        if half[a] > MAX_REACH * max(dims):
            raise ValueError("The shape is far larger than the volume")
        if center[a] + reach[a] <= 0 or center[a] - reach[a] >= dims[a]:
            raise ValueError("The shape lies outside the volume")
    out = {"center": [round(v, 3) for v in center], "half": [round(v, 3) for v in half]}
    if rotation:
        out["rotation"] = rotation
    if kind == "cylinder":
        axis = spec.get("axis") or "z"
        if axis not in AXES:
            raise ValueError("The axis of a cylinder is x, y or z")
        out["axis"] = axis
    return out


def clean_grown(spec: dict, dims: Tuple[int, int, int]) -> dict:
    """A grown region's recipe in its stored form (without `bbox`, which grow_plane finds)."""
    try:
        seed = [float(v) for v in spec.get("seed")]
    except (TypeError, ValueError):
        raise ValueError("A grown region needs the voxel it was grown from (three numbers)")
    if len(seed) != 3 or not all(math.isfinite(v) for v in seed):
        raise ValueError("A grown region needs the voxel it was grown from (three numbers)")
    seed = [int(math.floor(v)) for v in seed]
    if not all(0 <= seed[a] < dims[a] for a in range(3)):
        raise ValueError("The voxel the region was grown from is outside the volume")
    plane = spec.get("plane")
    if plane not in PLANES:
        raise ValueError("A grown region's slice must be xy, xz or yz")
    try:
        lo, hi = float(spec.get("lo")), float(spec.get("hi"))
    except (TypeError, ValueError):
        raise ValueError("A grown region needs the range of values it takes in (two numbers)")
    if not (math.isfinite(lo) and math.isfinite(hi)) or lo > hi:
        raise ValueError("The range of values must go from a lower to a higher number")
    connectivity = int(spec.get("connectivity") or 4)
    if connectivity not in (4, 8):
        raise ValueError("The connectivity is 4 (by the sides) or 8 (corners too)")
    out = {"seed": seed, "plane": plane, "lo": round(lo, 6), "hi": round(hi, 6), "connectivity": connectivity}
    mode = spec.get("mode") or "slice"
    if mode not in ("slice", "3d"):
        raise ValueError("A grown region grows on its slice or through the volume (\"slice\" or \"3d\")")
    if mode == "3d":
        try:
            level = int(spec.get("level") or 0)
            limit = int(spec["max_voxels"]) if spec.get("max_voxels") not in (None, "", 0) else None
        except (TypeError, ValueError):
            raise ValueError("The level and the limit of a grown region are whole numbers")
        if level < 0 or (limit is not None and limit < 1):
            raise ValueError("The level and the limit of a grown region are whole numbers")
        out.update(mode="3d", level=level)
        if limit:
            out["max_voxels"] = limit
    return out


def clean_slice(kind: str, spec: dict, dims: Tuple[int, int, int]) -> dict:
    """A slice region in its stored form: points rounded to 1/100 of a voxel (as the viewer's), the slice a whole
    number, the thickness 1 slice or more (no more than reaches both ends of the volume)."""
    plane = spec.get("plane")
    if plane not in PLANES:
        raise ValueError("A slice region's plane must be xy, xz or yz")
    iu, iv, n = PLANES[plane]
    try:
        index = int(math.floor(float(spec.get("index"))))
        thickness = int(round(float(spec.get("thickness") or 1)))
        points = [[float(p[0]), float(p[1])] for p in spec.get("points")]
    except (TypeError, ValueError, OverflowError, IndexError, KeyError):
        raise ValueError("A slice region needs its slice (index), its thickness and its points ([u, v] each)")
    if not 0 <= index < dims[n]:
        raise ValueError("The region's slice is outside the volume")
    if thickness < 1:
        raise ValueError("The thickness is at least one slice")
    thickness = min(thickness, 2 * dims[n] + 1)      # (from any slice that reaches both ends)
    if not all(math.isfinite(v) for p in points for v in p):
        raise ValueError("The points must be numbers")
    if kind == "polygon":
        if not 3 <= len(points) <= MAX_POLYGON_POINTS:
            raise ValueError(f"A polygon has 3 to {MAX_POLYGON_POINTS} corners")
    elif len(points) != 2:
        raise ValueError("A rectangle or an ellipse is given by two opposite corners")
    us, vs = [p[0] for p in points], [p[1] for p in points]
    if max(us) - min(us) < 0.5 or max(vs) - min(vs) < 0.5:
        raise ValueError("The region must be at least half a voxel across")
    if max(us) <= 0 or min(us) >= dims[iu] or max(vs) <= 0 or min(vs) >= dims[iv]:
        raise ValueError("The region lies outside the volume")
    return {"plane": plane, "index": index, "thickness": thickness, "points": [[round(u, 2), round(v, 2)] for u, v in points]}


def is_slice(kind: str) -> bool:
    return kind in SLICE_KINDS


def is_3d(kind: str, spec: dict) -> bool:
    return kind == GROWN and spec.get("mode") == "3d"


def has_mask(kind: str, spec: dict) -> bool:
    """Whether the region's voxels are a mask file (helpers/region_grow.mask_path): grown in 3D, or imported."""
    return kind == MASK or is_3d(kind, spec)


def rotation_matrix(q: Optional[Sequence[float]]) -> Optional[np.ndarray]:
    """R (3 x 3) of a quaternion [w, x, y, z]: volume = R @ shape. None for no rotation."""
    if not q:
        return None
    w, x, y, z = (float(v) for v in q)
    n = math.sqrt(w * w + x * x + y * y + z * z)
    if not n:
        return None
    w, x, y, z = w / n, x / n, y / n, z / n
    return np.array([
        [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
        [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
        [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)],
    ])


def clean_rotation(q) -> Optional[List[float]]:
    """A rotation as stored: a unit quaternion whose first component that is not 0 is positive, rounded; None when it turns by less than 0.01 degree.
    ValueError when it is not four numbers."""
    if q in (None, [], ()):
        return None
    try:
        v = [float(a) for a in q]
    except (TypeError, ValueError):
        raise ValueError("A rotation is four numbers (a quaternion w, x, y, z)")
    if len(v) != 4 or not all(math.isfinite(a) for a in v):
        raise ValueError("A rotation is four numbers (a quaternion w, x, y, z)")
    n = math.sqrt(sum(a * a for a in v))
    if n < 1e-9:
        raise ValueError("A rotation is four numbers (a quaternion w, x, y, z), not all zero")
    v = [a / n for a in v]
    lead = next(a for a in v if abs(a) > 1e-12)   # (q and -q turn alike: the first that is not 0 is made positive)
    if lead < 0:
        v = [-a for a in v]
    if 2 * math.degrees(math.acos(min(1.0, v[0]))) < 0.01:
        return None
    return [round(a, 7) for a in v]


def world_half(spec: dict, spacing: Sequence[float] = (1.0, 1.0, 1.0)) -> List[float]:
    """Half the size of the shape's bounding box along x, y, z (level-0 voxels): its `half` when it is not turned. A turned
    shape turns in physical space: its own axis j is `half[j]` voxels of the volume's axis j long (`spacing`: level 0's)."""
    half = [float(v) for v in spec["half"]]
    R = rotation_matrix(spec.get("rotation"))
    if R is None:
        return half
    return [float(sum(abs(R[i, j]) * spacing[j] * half[j] for j in range(3)) / spacing[i]) for i in range(3)]


def grow_plane(vol_dir: Path, spec: dict, level: int = 0) -> dict:
    """Grows the region on its slice at `level`: {mask (bool, rows v, columns u, cropped to the region), u0, v0 (where the
    crop starts), index (the slice, along the normal), values (the stored values inside, 1D), scale (level-0 voxels per
    voxel, x y z), bbox (level 0, half-open, x y z)}. ValueError when the seed's own value is outside the range."""
    from scipy import ndimage

    meta = read_meta(vol_dir)
    dims = level_dims(meta, level)
    scale = _scale(meta, level)
    iu, iv, n = PLANES[spec["plane"]]
    seed = [min(dims[a] - 1, int(math.floor((spec["seed"][a] + 0.5) / scale[a]))) for a in range(3)]
    vs = VolumeSlicesKiln(Path(vol_dir), level)   # (not the shared, cached readers: this one's file closes when it goes)
    plane = vs.get_plane(spec["plane"], seed[n])[0]
    del vs
    inside_range = (plane >= spec["lo"]) & (plane <= spec["hi"])
    su, sv = seed[iu], seed[iv]
    if not inside_range[sv, su]:
        raise ValueError(f"The clicked voxel's value ({plane[sv, su]:g}) is outside the range {spec['lo']:g} to {spec['hi']:g}")
    structure = ndimage.generate_binary_structure(2, 2 if spec.get("connectivity") == 8 else 1)
    labels, _ = ndimage.label(inside_range, structure=structure)
    region = labels == labels[sv, su]
    rows, cols = np.nonzero(np.any(region, axis=1))[0], np.nonzero(np.any(region, axis=0))[0]
    v0, v1, u0, u1 = int(rows[0]), int(rows[-1]) + 1, int(cols[0]), int(cols[-1]) + 1
    mask = region[v0:v1, u0:u1]
    box = [None, None, None]
    box[iu], box[iv], box[n] = (u0, u1), (v0, v1), (seed[n], seed[n] + 1)
    bbox = [[int(math.floor(a * scale[k] + 1e-9)), int(math.ceil(b * scale[k] - 1e-9))] for k, (a, b) in enumerate(box)]
    return {"mask": mask, "u0": u0, "v0": v0, "index": seed[n], "values": plane[v0:v1, u0:u1][mask], "scale": scale, "bbox": bbox}


def mask_runs(mask: np.ndarray) -> List[int]:
    """Run lengths of a boolean array read row by row, starting with a run of False (which may be 0)."""
    flat = np.concatenate(([False], mask.ravel(), [False])).astype(np.int8)
    edges = np.nonzero(np.diff(flat))[0]          # where it changes: starts and ends of the True runs
    out, last = [], 0
    for k in range(0, len(edges), 2):
        out += [int(edges[k] - last), int(edges[k + 1] - edges[k])]
        last = edges[k + 1]
    return out


def _scale(meta: dict, level: int) -> List[float]:
    """How many level-0 voxels one voxel of the level spans, per axis."""
    s0, sl = level_spacing(meta, 0), level_spacing(meta, level)
    return [sl[a] / s0[a] if s0[a] else 1.0 for a in range(3)]


def bounds(spec: dict, dims: Tuple[int, int, int], scale: List[float], spacing: Sequence[float] = (1.0, 1.0, 1.0)) -> Tuple[Tuple[int, int], ...]:
    """[i0, i1) per axis (x, y, z): the voxels of the level whose centres may be inside the shape's bounding box."""
    out = []
    reach = world_half(spec, spacing)
    for a in range(3):
        c, r, s = spec["center"][a], reach[a], scale[a]
        i0 = math.ceil((c - r) / s - 0.5 - 1e-9)
        i1 = math.floor((c + r) / s - 0.5 + 1e-9) + 1
        out.append((max(0, i0), min(dims[a], i1)))
    return tuple(out)


def voxels_in_box(meta: dict, kind: str, spec: dict, level: int) -> int:
    dims = level_dims(meta, level)
    if has_mask(kind, spec):
        scale = _scale(meta, level)
        b = spec.get("bbox") or [[0, 0]] * 3
        n = 1
        for a in range(3):
            n *= max(0, math.ceil(b[a][1] / scale[a]) - math.floor(b[a][0] / scale[a]))
        return n
    if kind == GROWN:   # (one slice: always cheap enough to do during the request)
        iu, iv, _ = PLANES[spec["plane"]]
        return dims[iu] * dims[iv]
    if kind in SLICE_KINDS:
        from .region_voxels import SliceVoxels
        x0, x1, y0, y1, z0, z1 = SliceVoxels(meta, kind, spec).box(level)
        return max(0, x1 - x0) * max(0, y1 - y0) * max(0, z1 - z0)
    (x0, x1), (y0, y1), (z0, z1) = bounds(spec, dims, _scale(meta, level), level_spacing(meta, 0))
    return max(0, x1 - x0) * max(0, y1 - y0) * max(0, z1 - z0)


def inside(kind: str, spec: dict, ux: np.ndarray, uy: np.ndarray, uz: np.ndarray) -> np.ndarray:
    """Which voxels are inside, from their centres' offsets from the shape's centre in units of its half-sizes
    (ux along x, broadcast as (1, 1, nx); uy (1, ny, 1); uz (nz, 1, 1)). A boolean array (nz, ny, nx)."""
    def flat(u):   # between two flat faces: the lower one counts, the upper one does not
        return (u >= -1) & (u < 1)

    if kind == "box":
        return flat(uz) & flat(uy) & flat(ux)
    if kind == "ellipsoid":
        return uz * uz + uy * uy + ux * ux <= 1
    axis = spec.get("axis", "z")
    if axis == "z":
        return flat(uz) & (uy * uy + ux * ux <= 1)
    if axis == "y":
        return flat(uy) & (uz * uz + ux * ux <= 1)
    return flat(ux) & (uz * uz + uy * uy <= 1)


def compute(
    vol_dir: Path, kind: str, spec: dict, *, level: int = 0, threads: int = 4,
    progress: Optional[Callable[[int, int], None]] = None, mask_path: Optional[Path] = None, keys: Optional[Sequence[str]] = None,
    reference: Optional[dict] = None,
) -> dict:
    """The statistics `keys` (helpers/stats.py; None: the default ones) of the voxels of `level` inside the shape (spec as
    clean_spec made it), as stats.result. ValueError when the shape covers no voxel of the level. `reference` ({id, name, kind,
    spec, mask_path}): another region of the volume that the "reference" statistics compare with."""
    started = time.monotonic()
    meta = read_meta(vol_dir)
    if keys is not None and stats.groups_of(keys):
        from .region_voxels import stats_of, voxels_of
        if "reference" in stats.groups_of(keys):
            if not reference:
                raise ValueError("Choose the region to compare with")
            keys = sorted({*keys, "mean"})
        out = stats_of(vol_dir, voxels_of(vol_dir, kind, spec, mask_path, meta, level=level), level, threads=threads, progress=progress, keys=keys)
        if "reference" in stats.groups_of(keys):
            try:
                other = compute(vol_dir, reference["kind"], reference["spec"], level=level, threads=threads,
                                mask_path=reference.get("mask_path"), keys=["mean", "sd"])
            except ValueError as exc:
                raise ValueError(f"The region to compare with cannot be measured: {exc}") from exc
            stats.against(out, other, reference["name"], reference["id"])
            out["seconds"] = round(time.monotonic() - started, 3)
        return out
    if has_mask(kind, spec) or spec.get("rotation") or kind in SLICE_KINDS:
        from .region_voxels import stats_of, voxels_of
        return stats_of(vol_dir, voxels_of(vol_dir, kind, spec, mask_path, meta), level, threads=threads, progress=progress, keys=keys)
    if kind == GROWN:
        grown = grow_plane(vol_dir, spec, level)
        acc = Accumulator(keys)
        acc.add(grown["values"])
        if progress:
            progress(1, 1)
        return _result(meta, level, acc, started)
    dims = level_dims(meta, level)
    scale = _scale(meta, level)
    (x0, x1), (y0, y1), (z0, z1) = bounds(spec, dims, scale)
    acc = Accumulator(keys)
    if x1 > x0 and y1 > y0 and z1 > z0:
        c, r = spec["center"], spec["half"]
        ux = (((np.arange(x0, x1) + 0.5) * scale[0] - c[0]) / r[0])[None, None, :]
        uy = (((np.arange(y0, y1) + 0.5) * scale[1] - c[1]) / r[1])[None, :, None]
        vs = VolumeSlicesKiln(Path(vol_dir), level)
        reader = _Reader(vs, x0, x1, y0, y1, threads=threads)
        try:
            # (one brick layer at a time, aligned to the bricks: each layer is read once)
            edges = sorted({z0, z1, *range((z0 // BRICK + 1) * BRICK, z1, BRICK)})
            total = len(edges) - 1
            for k in range(total):
                a, b = edges[k], edges[k + 1]
                uz = (((np.arange(a, b) + 0.5) * scale[2] - c[2]) / r[2])[:, None, None]
                mask = inside(kind, spec, ux, uy, uz)
                if mask.any():
                    acc.add(reader.read(a, b)[mask])
                if progress:
                    progress(k + 1, total)
        finally:
            reader.close()
    return _result(meta, level, acc, started)


def _result(meta: dict, level: int, acc: Accumulator, started: float) -> dict:
    """The result object of helpers/stats.py ({values, exact, keys, level, voxel_size, unit, seconds}). ValueError when no
    voxel was inside."""
    if not acc.count:
        raise ValueError("The region covers no voxel at this level (it is smaller than a voxel, or outside the volume)")
    return stats.result(acc, level_spacing(meta, level), level, str(meta["unit"]) if meta.get("unit") else None,
                        time.monotonic() - started)
