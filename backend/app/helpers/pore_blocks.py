"""What Tools > Pores can do beyond finding the voids (pores.py): split them, and measure their shape, throats and thickness.

    available()               whether PoreSpy is installed (the server has it, the desktop edition has not)
    refine(voids, ...)        splits the voids and measures them, block by block; returns a Refined
    spatial(void, room, ...)  the two-point correlation and the porosity of samples of growing size

It works on the label image the first two passes of pores.analyse wrote, at the analysed level.

Splitting is SNOW (Gostick 2017; porespy.filters): the centres of the pores are the peaks of the distance to the material, less
the peaks on saddles and those inside the sphere of a larger one, and a watershed of the distance from these centres cuts the
void where it is narrow. It is done in blocks that overlap by `halo` voxels, twice over:

1. the peaks of each block; those in its core (the part no other block has) are kept, and touching ones are one centre. So the
   centres have the same numbers in every block, and nothing needs matching afterwards;
2. the watershed of each block from these centres; its core is kept. What no centre reached is a piece of its own for now.

The distance within a block's core is exact when the halo is at least the radius of the largest sphere that fits in a void;
the halo is a little over twice that, for the peaks and the thickness near the core's border. The radius is measured first, on
a coarse level. At last pieces no centre reached, and those smaller than `min_voxels`, join the neighbour they touch most.

Areas are counted, not meshed (Cauchy-Crofton: the lines through neighbouring voxels, in 13 directions, that cross the surface),
which adds up over blocks: a sphere of radius 5 voxels comes out 2 % small, one of 10 or more within 0.5 %; a box along the
axes some 10 % small. The local thickness (Hildebrand & Rüegsegger 1997; porespy) of a void voxel is the diameter of the
largest sphere inside the void that covers it, in steps of two voxels.

PoreSpy's distances are in voxels, so whatever uses it needs voxels as long as they are wide and high (EQUAL).
"""
import importlib.util
import math
import threading
from concurrent.futures import ThreadPoolExecutor
from functools import lru_cache
from pathlib import Path
from typing import Callable, List, Optional, Tuple

import numpy as np

EQUAL = 0.01                    # how much the sides of a voxel may differ
CORE = (64, 384, 384)           # z, y, x: the part of a block that is its own
BLOCK_BUDGET = 160_000_000      # voxels of all blocks worked on at the same time, with their halos (some 25 bytes each)
RADIUS_VOXELS = 48_000_000      # the largest level the radius is measured on
MAX_RADIUS = 64                 # voxels: a wider void needs too large a halo
SPATIAL_VOXELS = 32_000_000     # the samples `spatial` works on, at most
SPATIAL_MIN = 24                # ... and the shortest side it needs
SPLIT_RADIUS = (2, 12)
REV_SAMPLES = 1500
REV_BINS = 20

THROAT_DTYPE = np.dtype([
    ("a", "<i4"), ("b", "<i4"),                     # the pores it joins, a < b
    ("area", "<f4"),
    ("inscribed", "<f4"),                           # the diameter of the largest sphere that passes
    ("length", "<f4"),                              # from the centroid of a to that of b
    ("x", "<f8"), ("y", "<f8"), ("z", "<f8"),       # its centre, in voxel coordinates of level 0
])

_numba_lock = threading.Lock()   # (numba's simplest threading layer does not bear calls from two threads)


def available() -> bool:
    return importlib.util.find_spec("porespy") is not None


def equal_sides(spacing) -> bool:
    return max(spacing) <= min(spacing) * (1 + EQUAL)


def _porespy(threads: int):
    import porespy
    porespy.settings.tqdm["disable"] = True
    porespy.settings.ncores = max(1, threads)
    return porespy


# ------------------------------------------------------------------------------------------------------- surfaces

@lru_cache(maxsize=8)
def _directions(spacing: Tuple[float, float, float]) -> List[Tuple[Tuple[int, int, int], float]]:
    """The 26 neighbours of a voxel (dz, dy, dx) and the area one crossing on the way to each stands for: the share of all
    directions nearest to that one, times 2 V / length (S = 2 x the mean number of crossings per area across the lines)."""
    sx, sy, sz = spacing
    steps = [(z, y, x) for z in (-1, 0, 1) for y in (-1, 0, 1) for x in (-1, 0, 1) if (z, y, x) > (0, 0, 0)]
    vectors = np.array(steps, dtype=float) * (sz, sy, sx)
    length = np.linalg.norm(vectors, axis=1)
    n = 100_000
    i = np.arange(n) + 0.5
    polar, turn = np.arccos(1 - 2 * i / n), np.pi * (1 + 5 ** 0.5) * i
    sphere = np.stack([np.cos(polar), np.sin(polar) * np.cos(turn), np.sin(polar) * np.sin(turn)], axis=1)
    share = np.bincount(np.abs(sphere @ (vectors / length[:, None]).T).argmax(axis=1), minlength=13) / n
    out = []
    for step, w, d in zip(steps, share, length):
        area = float(2 * w * sx * sy * sz / d)
        out += [(step, area), (tuple(-v for v in step), area)]
    return out


class _Surfaces:
    """Adds up, over consecutive layers of a label image, the area of each piece and what lies between two that touch."""

    def __init__(self, spacing, contacts: bool, origin: Tuple[int, int, int]):
        self.directions = _directions(tuple(float(s) for s in spacing))
        self.contacts, self.origin = contacts, origin       # origin: z, y, x of the first voxel
        self.area = np.zeros(1)
        self.z = origin[0]
        self.kept: Optional[Tuple[np.ndarray, Optional[np.ndarray]]] = None
        self.found: List[Tuple[np.ndarray, np.ndarray, np.ndarray]] = []

    def add(self, labels: np.ndarray, dt: Optional[np.ndarray], pieces: int) -> None:
        self._count(labels, dt, pieces)
        self.z += len(labels)

    def close(self, pieces: int) -> None:
        if self.kept is not None:
            zero = np.zeros((1,) + self.kept[0].shape[1:], dtype=self.kept[0].dtype)
            self._count(zero, None if self.kept[1] is None else zero.astype(np.float32), pieces)

    def _count(self, labels, dt, pieces) -> None:
        # the last slice waits for the next layer, so that every voxel is seen with all its neighbours
        kept = self.kept or (np.zeros((2,) + labels.shape[1:], labels.dtype),
                             None if dt is None else np.zeros((2,) + labels.shape[1:], np.float32))
        first = self.z - 2
        full = np.pad(np.concatenate([kept[0], labels]), ((0, 0), (1, 1), (1, 1)))
        depth = np.pad(np.concatenate([kept[1], dt]), ((0, 0), (1, 1), (1, 1))) if dt is not None else None
        self.kept = (full[-2:, 1:-1, 1:-1].copy(), None if depth is None else depth[-2:, 1:-1, 1:-1].copy())
        if len(self.area) < pieces + 1:
            self.area = np.concatenate([self.area, np.zeros(pieces + 1 - len(self.area))])
        ny, nx = full.shape[1:]
        flat = full.ravel()
        at = np.flatnonzero(full[1:-1]) + ny * nx
        mine = flat[at]
        keys, sums, tops = [], [], []
        for (dz, dy, dx), area in self.directions:
            step = (dz * ny + dy) * nx + dx
            other = flat[at + step]
            here = np.flatnonzero(other != mine)
            a, b = mine[here], other[here]
            self.area += np.bincount(a, minlength=len(self.area)) * area
            if not self.contacts:
                continue
            here = here[b > a]
            if not len(here):
                continue
            a, b, p = mine[here], other[here], at[here]
            z, y, x = np.unravel_index(p, full.shape)
            key, inverse = np.unique(a.astype(np.uint64) << np.uint64(32) | b.astype(np.uint64), return_inverse=True)
            n = len(key)
            total = np.stack([np.bincount(inverse, w, minlength=n) for w in (
                np.full(len(p), area), (z + dz / 2 + first) * area, (y - 1 + dy / 2) * area, (x - 1 + dx / 2) * area)], axis=1)
            top = np.zeros(n, np.float32)
            if depth is not None:
                np.maximum.at(top, inverse, np.minimum(depth.ravel()[p], depth.ravel()[p + step]))
            keys.append(key), sums.append(total), tops.append(top)
        if keys:
            self.found.append(_merged(np.concatenate(keys), np.concatenate(sums), np.concatenate(tops)))

    def pairs(self) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
        """(key a << 32 | b, [area, area z, area y, area x], the largest distance to the material) of each two that touch."""
        if not self.found:
            return np.zeros(0, np.uint64), np.zeros((0, 4)), np.zeros(0, np.float32)
        return _merged(*(np.concatenate(v) for v in zip(*self.found)))


def _merged(key, total, top):
    key, inverse = np.unique(key, return_inverse=True)
    sums = np.stack([np.bincount(inverse, total[:, k], minlength=len(key)) for k in range(total.shape[1])], axis=1)
    most = np.zeros(len(key), np.float32)
    np.maximum.at(most, inverse, top)
    return key, sums, most


def sphericity(volume: np.ndarray, area: np.ndarray) -> np.ndarray:
    """The surface of the sphere of the same volume over the pore's own (1: a sphere)."""
    with np.errstate(divide="ignore", invalid="ignore"):
        return np.nan_to_num(np.minimum(1, np.pi ** (1 / 3) * (6 * np.asarray(volume, float)) ** (2 / 3) / area))


# --------------------------------------------------------------------------------------------------------- blocks

class Refined:
    """What `refine` found, per pore (index 0: number 1, the largest) unless said otherwise."""
    number: Optional[np.ndarray] = None       # piece in the split image -> pore number (split only)
    void: Optional[np.ndarray] = None         # the void each pore was cut from
    voxels: Optional[np.ndarray] = None
    area: Optional[np.ndarray] = None
    inscribed: Optional[np.ndarray] = None    # diameters, physical
    thickness: Optional[np.ndarray] = None    # mean over the pore's voxels
    thickness_counts: Optional[np.ndarray] = None    # void voxels by radius in voxels (all pores together)
    throats: Optional[np.ndarray] = None      # THROAT_DTYPE without `length`


class _Blocks:
    """The blocks of the box of all voids. A block is read with its halo; beyond the volume the void goes on, beyond the
    analysed voids there is material."""

    def __init__(self, voids, level: int, dims, box, halo: int, threads: int):
        self.voids, self.level, self.dims, self.box, self.halo = voids, level, dims, box, halo
        x0, x1, y0, y1, z0, z1 = box
        cut = lambda lo, hi, step: list(zip(*(lambda e: (e[:-1], e[1:]))(sorted({lo, hi, *range((lo // step + 1) * step, hi, step)}))))
        self.layers = cut(z0, z1, CORE[0])
        self.tiles = [(ys, xs) for ys in cut(y0, y1, CORE[1]) for xs in cut(x0, x1, CORE[2])]
        largest = np.prod([min(c + 2 * halo, n) for c, n in zip(CORE, dims[::-1])], dtype=np.int64)
        self.pool = ThreadPoolExecutor(max_workers=max(1, min(threads, int(BLOCK_BUDGET // largest))))

    def read(self, core) -> Tuple[Optional[np.ndarray], tuple, tuple]:
        """(the labels with the halo, or None when the core has none; where that starts, z y x; the core in it)."""
        spans = [(max(0, a - self.halo), min(n, b + self.halo)) for (a, b), n in zip(core, self.dims[::-1])]
        inner = tuple(slice(a - s[0], b - s[0]) for (a, b), s in zip(core, spans))
        labels = self.voids.labels(self.level, spans[2], spans[1], spans[0])
        return (labels if labels[inner].any() else None), tuple(s[0] for s in spans), inner

    def close(self) -> None:
        self.pool.shutdown(wait=True, cancel_futures=True)


def largest_radius(voids, level: int, levels: List[Tuple[int, Tuple[int, int, int], float]], box) -> float:
    """At least the radius (voxels of `level`) of the largest sphere inside a void. `levels`: (level, dims, voxel in voxels of
    `level`) of the stored ones."""
    from edt import edt
    for lv, dims, ratio in sorted(levels):
        x, y, z = ((max(0, int(box[2 * a] / ratio) - 1), min(dims[a], math.ceil(box[2 * a + 1] / ratio) + 1)) for a in range(3))
        size = (x[1] - x[0]) * (y[1] - y[0]) * (z[1] - z[0])
        if size <= RADIUS_VOXELS:
            break
    found = float(edt(voids.labels(lv, x, y, z) > 0, parallel=2).max(initial=0))
    return found if lv == level else (found + math.sqrt(3)) * ratio


def _centres(blocks: _Blocks, ps, radius: int, corners: bool, tick) -> Tuple[np.ndarray, np.ndarray]:
    """The voxels (z, y, x; sorted) of the pores' centres, and the number of the centre each is of."""
    from edt import edt
    from scipy.ndimage import gaussian_filter
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components
    from scipy.spatial import cKDTree

    def peaks(core):
        labels, at, inner = blocks.read(core)
        if labels is None:
            return np.zeros((0, 3), np.int64)
        void = labels > 0
        dt = edt(void, parallel=1)
        found = ps.filters.find_peaks(dt=gaussian_filter(dt, 0.4) * void, r_max=radius)
        found = ps.filters.trim_saddle_points(peaks=found, dt=dt)
        found = ps.filters.trim_nearby_peaks(peaks=found, dt=dt)
        return np.argwhere(found[inner]) + [a + s.start for a, s in zip(at, inner)]

    parts = []
    for k, layer in enumerate(blocks.layers):
        parts += list(blocks.pool.map(peaks, [(layer, *tile) for tile in blocks.tiles]))
        tick(k)
    voxels = np.concatenate(parts).astype(np.int64)
    if not len(voxels):
        return voxels, np.zeros(0, np.int64)
    voxels = voxels[np.lexsort(voxels.T[::-1])]
    near = cKDTree(voxels).query_pairs(1.8 if corners else 1.1, output_type="ndarray")
    graph = coo_matrix((np.ones(len(near), np.int8), (near[:, 0], near[:, 1])), shape=(len(voxels),) * 2)
    return voxels, connected_components(graph, directed=False)[1].astype(np.int64) + 1


def _join(count: np.ndarray, loose: np.ndarray, least: int, key: np.ndarray, area: np.ndarray) -> np.ndarray:
    """Which piece each piece ends up in: a loose one, or one below `least`, joins the neighbour it touches most, until every
    piece is large enough or has no neighbour."""
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components
    n = len(count)
    root = np.arange(n)
    a0, b0 = (key >> np.uint64(32)).astype(np.int64), (key & np.uint64(0xFFFFFFFF)).astype(np.int64)
    while True:
        size, tied = np.bincount(root, count, minlength=n), np.bincount(root, ~loose, minlength=n) == 0
        wants = (size > 0) & (tied | (size < least))
        a, b = root[a0], root[b0]
        here = (a != b) & (wants[a] | wants[b])
        if not here.any():
            return root
        both, inverse = np.unique(np.stack([a[here], b[here]], axis=1), axis=0, return_inverse=True)
        weight = np.bincount(inverse.ravel(), area[here], minlength=len(both))
        one, other, weight = np.r_[both[:, 0], both[:, 1]], np.r_[both[:, 1], both[:, 0]], np.r_[weight, weight]
        mine = wants[one]
        one, other, weight = one[mine], other[mine], weight[mine]
        order = np.lexsort((other, -weight, one))
        first = order[np.r_[True, one[order][1:] != one[order][:-1]]]
        joined = connected_components(coo_matrix((np.ones(len(first), np.int8), (one[first], other[first])), shape=(n, n)), directed=False)[1]
        lowest = np.full(joined.max() + 1, n)
        np.minimum.at(lowest, joined, np.arange(n))
        root = lowest[joined[root]]


def refine(voids, spec: dict, *, level: int, levels, dims, box, spacing, scale, count: np.ndarray, writer: Callable, threads: int,
           tick: Callable[[float], None], error: type) -> Refined:
    """`voids`: the label image of the first passes, whose pores have `count` voxels, in `box` (x0 x1 y0 y1 z0 z1). `writer(z,
    labels)` is given the slices of the split image (split only), `tick` the share done."""
    from scipy import ndimage

    split, thick, network, shape = (bool(spec.get(k)) for k in ("split", "thickness_map", "network", "shape"))
    corners, deep = spec["connectivity"] == 26, split or thick
    x0, x1, y0, y1, z0, z1 = box
    out = Refined()
    halo = 0
    if deep:
        ps = _porespy(threads)
        from edt import edt
        reach = largest_radius(voids, level, levels, box)
        if reach > MAX_RADIUS:
            raise error(f"A void is some {2 * reach:.0f} voxels wide at this level: splitting and local thickness work up to {2 * MAX_RADIUS}. "
                        "Choose a coarser level, or leave out the voids at the edge")
        halo = math.ceil(2 * reach) + 2
        if split:
            halo = max(halo + spec["split_radius"], 24)
    blocks = _Blocks(voids, level, dims, box, halo, threads)
    try:
        layers = len(blocks.layers)
        share = 0.5 if split else 0.0
        centres = numbers = None
        if split:
            centres, numbers = _centres(blocks, ps, spec["split_radius"], corners, lambda k: tick(share * (k + 1) / layers))
        pieces = int(numbers.max(initial=0)) if split else len(count)
        tied = pieces                                     # (pieces above this one were reached from no centre)
        structure = ndimage.generate_binary_structure(3, 3 if corners else 1)

        def work(core):
            labels, at, inner = blocks.read(core)
            if labels is None:
                return None
            if not deep:
                return labels[inner], None, None, None, 0
            void = labels > 0
            dt = edt(void, parallel=1)
            own, loose, found = labels[inner], None, 0
            if split:
                from skimage.segmentation import watershed
                lo, hi = np.searchsorted(centres[:, 0], [at[0], at[0] + labels.shape[0]])
                rel = centres[lo:hi] - at
                keep = ((rel >= 0) & (rel < labels.shape)).all(axis=1)
                markers = np.zeros(labels.shape, dtype=np.int32)
                markers[tuple(rel[keep].T)] = numbers[lo:hi][keep]
                if keep.any():
                    markers = watershed(-dt, markers, mask=void, connectivity=structure)
                own = markers[inner].astype(np.uint32)
                loose, found = ndimage.label((own == 0) & void[inner], structure)
            lt = None
            if thick:
                import numba
                with _numba_lock:
                    numba.set_num_threads(max(1, min(threads, numba.config.NUMBA_NUM_THREADS)))
                    lt = ps.filters.local_thickness(void, dt=dt, method="bf")[inner].astype(np.uint8)
            return own, dt[inner], lt, loose, found

        size = (y1 - y0, x1 - x0)
        surfaces = _Surfaces(spacing, split, (z0, y0, x0)) if split or shape else None
        voxels, widest, spread = np.zeros(1), np.zeros(1, np.float32), np.zeros(1)
        parent = np.zeros(1, np.int64)
        radii = np.zeros(256, np.int64)
        for k, (a, b) in enumerate(blocks.layers):
            whole = np.zeros((b - a, *size), dtype=np.uint32)
            depth = np.zeros(whole.shape, np.float32) if deep else None
            covers = np.zeros(whole.shape, np.uint8) if thick else None
            for (ys, xs), got in zip(blocks.tiles, blocks.pool.map(work, [((a, b), *tile) for tile in blocks.tiles])):
                if got is None:
                    continue
                own, dt, lt, loose, found = got
                at = (slice(None), slice(ys[0] - y0, ys[1] - y0), slice(xs[0] - x0, xs[1] - x0))
                if found:
                    hit = loose > 0
                    own[hit] = loose[hit] + pieces
                    pieces += found
                whole[at] = own
                if deep:
                    depth[at] = dt
                if thick:
                    covers[at] = lt
            where = np.flatnonzero(whole)
            mine = whole.ravel()[where]
            voxels, widest, spread, parent = (np.concatenate([v, np.zeros(pieces + 1 - len(v), v.dtype)]) for v in (voxels, widest, spread, parent))
            voxels += np.bincount(mine, minlength=pieces + 1)
            if deep:
                np.maximum.at(widest, mine, depth.ravel()[where])
            if thick:
                r = covers.ravel()[where]
                spread += np.bincount(mine, r, minlength=pieces + 1)
                radii += np.bincount(r, minlength=256)
            if surfaces is not None:
                surfaces.add(whole, depth if network else None, pieces)
            if split:
                parent[mine] = voids.labels(level, (x0, x1), (y0, y1), (a, b)).ravel()[where]
                for i in range(b - a):
                    writer(a + i, whole[i])
            tick(share + (1 - share) * (k + 1) / layers)
        if surfaces is not None:
            surfaces.close(pieces)
    finally:
        blocks.close()

    side = float(spacing[0])
    area = surfaces.area if surfaces is not None else None
    if not split:
        out.voxels = voxels[1:].astype(np.int64)
        out.area = area[1:] if shape else None
        if thick:
            out.inscribed, out.thickness = 2 * side * widest[1:], 2 * side * spread[1:] / np.maximum(1, voxels[1:])
    else:
        key, between, top = surfaces.pairs()
        root = _join(voxels, np.arange(pieces + 1) > tied, spec["min_voxels"], key, between[:, 0])
        total = np.bincount(root, voxels, minlength=pieces + 1)
        order = np.nonzero(total)[0]
        order = order[np.lexsort((order, -total[order]))]
        rank = np.zeros(pieces + 1, dtype=np.uint32)
        rank[order] = np.arange(1, len(order) + 1, dtype=np.uint32)
        out.number, out.void, out.voxels = rank[root], parent[order], total[order].astype(np.int64)
        a, b = out.number[(key >> np.uint64(32)).astype(np.int64)], out.number[(key & np.uint64(0xFFFFFFFF)).astype(np.int64)]
        if shape:
            inner = np.bincount(root[(key >> np.uint64(32)).astype(np.int64)][a == b], between[a == b, 0], minlength=pieces + 1)
            out.area = (np.bincount(root, area, minlength=pieces + 1) - 2 * inner)[order]
        most = np.zeros(pieces + 1, np.float32)
        np.maximum.at(most, root, widest)
        out.inscribed = 2 * side * most[order]
        if thick:
            out.thickness = 2 * side * np.bincount(root, spread, minlength=pieces + 1)[order] / total[order]
        if network:
            apart = a != b
            a, b = np.minimum(a, b)[apart].astype(np.uint64), np.maximum(a, b)[apart].astype(np.uint64)
            key, sums, top = _merged(a << np.uint64(32) | b, between[apart], top[apart])
            t = np.zeros(len(key), THROAT_DTYPE)
            t["a"], t["b"] = key >> np.uint64(32), key & np.uint64(0xFFFFFFFF)
            t["area"], t["inscribed"] = sums[:, 0], 2 * side * top
            for name, i, first, s in (("z", 1, 0, scale[2]), ("y", 2, y0, scale[1]), ("x", 3, x0, scale[0])):
                t[name] = (sums[:, i] / sums[:, 0] + first + 0.5) * s
            out.throats = t
    if thick:
        out.thickness_counts = np.trim_zeros(radii, "b")
    return out


# -------------------------------------------------------------------------------------------------------- spatial

def clear_box(room: np.ndarray) -> Tuple[slice, ...]:
    """A box with nothing but `room`: the largest cube, grown along each axis for as long as it stays clear."""
    from scipy.ndimage import distance_transform_cdt
    far = distance_transform_cdt(np.pad(room, 1), metric="chessboard")[1:-1, 1:-1, 1:-1]
    centre, r = np.unravel_index(far.argmax(), far.shape), int(far.max()) - 1
    if r < 0:
        return (slice(0, 0),) * 3
    lo, hi = [int(c) - r for c in centre], [int(c) + r + 1 for c in centre]
    growing = True
    while growing:
        growing = False
        for a in range(3):
            for end, step in ((lo, -1), (hi, 1)):
                at = end[a] - 1 if step < 0 else end[a]
                if not 0 <= at < room.shape[a]:
                    continue
                face = tuple(at if k == a else slice(lo[k], hi[k]) for k in range(3))
                if room[face].all():
                    end[a] += step
                    growing = True
    return tuple(slice(a, b) for a, b in zip(lo, hi))


def spatial(void: np.ndarray, room: np.ndarray, side: float, threads: int) -> Optional[dict]:
    """How the pores are spread, in the largest box of `room` (analysed voxels, without the air around the sample). `side`: of a
    voxel of these arrays. None when that box is too small.

    correlation: the chance that two points a distance apart are both void (from the porosity, falling to its square)
    rev:         the porosity of cubes at random places, by their size: mean, and the range the middle 90 % of them are in"""
    box = clear_box(room)
    im = void[box]
    if min(im.shape) < SPATIAL_MIN or not im.any():
        return None
    ps = _porespy(threads)
    two = ps.metrics.two_point_correlation(im, voxel_size=side, bins=80)
    good = np.isfinite(two.probability_scaled)
    rng = np.random.default_rng(0)
    low, high = 8, min(im.shape)
    cubes = []
    for n in rng.integers(low, high + 1, REV_SAMPLES):
        at = [int(rng.integers(0, s - n + 1)) for s in im.shape]
        cubes.append(tuple(slice(a, a + int(n)) for a in at))
    rev = ps.metrics.rev_porosity(im, slices=cubes)
    sides = np.cbrt(rev.volume)
    edges = np.linspace(low, high + 1, min(REV_BINS, high - low + 1) + 1)
    rows = []
    for a, b in zip(edges[:-1], edges[1:]):
        p = rev.porosity[(sides > a - 0.5) & (sides <= b - 0.5)]
        if len(p) >= 5:
            rows.append([float((a + b - 1) / 2 * side), float(p.mean()), *(float(v) for v in np.percentile(p, [5, 95]))])
    return {
        "box": [int(v) for v in im.shape[::-1]], "voxel_size": float(side), "porosity": float(im.mean()),
        "correlation": {"distance": [float(v) for v in two.distance[good]], "probability": [float(v) for v in two.probability_scaled[good]]},
        "rev": {"size": [r[0] for r in rows], "mean": [r[1] for r in rows], "low": [r[2] for r in rows], "high": [r[3] for r in rows]},
    }
