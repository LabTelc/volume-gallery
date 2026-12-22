"""Pores of a volume (Tools > Pores): the voids in a range of values, told apart, numbered and measured.

    analyse(vol_dir, spec, out_dir, ...)   the whole run; writes a pore folder, returns its summary and statistics
    PoreStore(folder)                      a pore folder: its label image (any level, any slice) and its table
    PoreVoxels(meta, store)                the pores as a region's voxels (region_voxels.RegionVoxels)

A pore is a set of connected voxels whose value, smoothed by a Gaussian of `sigma` voxels, is in [lo, hi] (lo None: anything
up to hi), with at least `min_voxels` voxels. The analysis may be kept inside a region. With `edge` "drop" a void that
reaches the edge of what is analysed (the volume's faces, or the region's surface) is not a pore but the outside: the air
around a sample. It counts neither as pore nor as material. With "keep" it is a pore, marked in the table.

    porosity = pore voxels / (voxels analysed - voxels of the outside)

Voids smaller than `min_voxels` count as material (their number and volume are in the summary).

The level is streamed in slabs of a few slices, so memory depends on the size of a slice and not on their number. Two passes:

1. Each slab is labelled (scipy.ndimage.label) and its pieces counted. A piece that is too small and touches neither the
   slab before nor the one after is dropped at once (noise makes millions of them); the others are joined across the slabs
   (region_grow.seam_pairs, scipy.sparse.csgraph) into voids, which are numbered from the largest (1).
2. Each slab is labelled again (the same labels); the pores' numbers are written and their voxels measured.

On request (`split`, `shape`, `network`, `thickness_map`, `spatial`; pore_blocks.py, most of it with PoreSpy) more passes follow over
the label image: they split the voids where they are narrow, so that a pore is a part of a void, and measure more of them. A
split image is numbered and measured by one more pass over the slabs.

All pores of an analysis are ONE region (kind "pores") whose voxels carry numbers, so a hundred thousand of them are one row, one
layer in the 3D view and one entry in the list; the limit of regions per volume does not count them. The folder,
`<volume>/regions/<id>.pores/`:

    labels<L>.bin, labels<L>.npy   the label image at level L (the analysed level and every coarser one, by nearest voxel):
                                   zlib-compressed chunks of CHUNK (z, y, x) uint32, and the (offset, size) of each; a chunk
                                   without a pore has size 0
    table.npy                      one row per pore (TABLE_DTYPE and the EXTRA columns asked for); row i is pore i + 1
    throats.npy                    `network`: one row per two pores that touch (pore_blocks.THROAT_DTYPE)
    info.json                      the settings, the summary, the size histogram, the porosity along Z, and what `thickness_map` and
                                   `spatial` found
"""
import json
import math
import shutil
import time
import zlib
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Callable, Dict, Iterator, List, Optional, Tuple

import numpy as np

from . import pore_blocks
from .region_grow import _join_offsets, seam_pairs
from .region_stats import PLANES, _result, _scale, level_dims
from .region_voxels import RegionVoxels
from .slices import VolumeSlicesKiln
from .stats import Accumulator
from .tiff_export import _levels, level_spacing, read_meta
from .volume_mesh import _Reader, halo_for

CHUNK = (16, 64, 64)            # z, y, x: thin along Z, so that writing holds 16 slices of labels
SLAB_VOXELS = 32_000_000        # the voxels of one slab, at most (its slices divide CHUNK[0])
MAX_PIECES = 40_000_000         # pieces joined across slabs (some 50 bytes each)
MAX_SIGMA = 4.0
SIZE_BINS = 24
PROFILE_POINTS = 400
EDGE_MODES = ("drop", "keep")

TABLE_DTYPE = np.dtype([
    ("voxels", "<i8"),
    ("x", "<f8"), ("y", "<f8"), ("z", "<f8"),       # the centroid, in voxel coordinates of level 0
    ("mean", "<f4"),                                # the mean stored value
    ("a", "<f4"), ("b", "<f4"), ("c", "<f4"),       # the axes of the ellipsoid with the same second moments, longest first
    ("edge", "?"),                                  # reaches the edge of what was analysed
])
EXTRA = {                       # more columns, by what asks for them
    "split": [("void", "<i4"), ("inscribed", "<f4")],       # the void it was cut from; the largest sphere inside (diameter)
    "shape": [("area", "<f4"), ("sphericity", "<f4")],
    "network": [("throats", "<i4")],                        # how many pores it touches
    "thickness_map": [("inscribed", "<f4"), ("thickness", "<f4")],     # the mean local thickness
}
METHODS = ("split", "shape", "network", "thickness_map", "spatial")
NEED_PORESPY = ("split", "network", "thickness_map", "spatial")


class PoresError(ValueError):
    """The analysis cannot be done as asked; the message is shown to the person."""


def pores_dir(vol_dir: Path, region_id: int) -> Path:
    """Where the pores of a region of kind "pores" are kept (beside the volume's files; they go with them)."""
    return Path(vol_dir) / "regions" / f"{int(region_id)}.pores"


def remove(vol_dir: Path, region_id: int) -> None:
    """Deletes the pores of a region, with what a run that was cut short left of them."""
    shutil.rmtree(pores_dir(vol_dir, region_id), ignore_errors=True)
    for left in (Path(vol_dir) / "regions").glob(f".{int(region_id)}.pores.*"):
        shutil.rmtree(left, ignore_errors=True)


def clean_spec(spec: dict, meta: dict) -> dict:
    """The settings in their stored form. ValueError with a message for the person when they cannot be used."""
    level = int(spec.get("level") or 0)
    level_dims(meta, level)
    try:
        hi = float(spec.get("hi"))
        lo = None if spec.get("lo") is None else float(spec["lo"])
        sigma = float(spec.get("sigma") or 0)
        min_voxels = int(spec.get("min_voxels") or 1)
        connectivity = int(spec.get("connectivity") or 26)
    except (TypeError, ValueError):
        raise ValueError("The settings of a pore analysis must be numbers")
    if not math.isfinite(hi) or (lo is not None and not math.isfinite(lo)):
        raise ValueError("The threshold must be a finite number")
    if lo is not None and lo > hi:
        raise ValueError("The upper threshold is below the lower one")
    if not 0 <= sigma <= MAX_SIGMA:
        raise ValueError(f"The smoothing is 0 to {MAX_SIGMA:g} voxels")
    if min_voxels < 1:
        raise ValueError("The smallest pore has at least one voxel")
    if connectivity not in (6, 26):
        raise ValueError("The connectivity is 6 (by the faces) or 26 (corners too)")
    edge = spec.get("edge") or "drop"
    if edge not in EDGE_MODES:
        raise ValueError("Voids at the edge are left out (\"drop\") or kept (\"keep\")")
    out = {"level": level, "hi": round(hi, 6), "sigma": round(sigma, 3), "min_voxels": min_voxels,
           "connectivity": connectivity, "edge": edge}
    if lo is not None:
        out["lo"] = round(lo, 6)
    out.update({k: True for k in METHODS if spec.get(k)})
    if out.get("network") and not out.get("split"):
        raise ValueError("A pore network needs the pores split")
    if any(out.get(k) for k in NEED_PORESPY):
        if not pore_blocks.available():
            raise ValueError("Splitting, networks, local thickness and spatial statistics need PoreSpy, which this server does not have")
        if not pore_blocks.equal_sides(level_spacing(meta, level)):
            raise ValueError("Splitting, networks, local thickness and spatial statistics need voxels of equal width, height and depth")
    if out.get("split"):
        try:
            radius = int(spec.get("split_radius") or 4)
        except (TypeError, ValueError):
            raise ValueError("The settings of a pore analysis must be numbers")
        low, high = pore_blocks.SPLIT_RADIUS
        if not low <= radius <= high:
            raise ValueError(f"The distance between pore centres is {low} to {high} voxels")
        out["split_radius"] = radius
    return out


def table_dtype(spec: dict) -> np.dtype:
    """The columns of the table of an analysis."""
    names, out = set(TABLE_DTYPE.names), list(TABLE_DTYPE.descr)
    for method, columns in EXTRA.items():
        for column in columns if spec.get(method) else ():
            if column[0] not in names:
                names.add(column[0])
                out.append(column)
    return np.dtype(out)


# ------------------------------------------------------------------------------------------------ writing labels

class _LevelWriter:
    """Writes one level of the label image. It is given consecutive slices of the analysed box (z ascending) and holds the
    chunk layer they fall in."""

    def __init__(self, folder: Path, level: int, dims: Tuple[int, int, int], box: Tuple[int, int, int, int]):
        w, h, d = dims
        self.shape = tuple(-(-n // c) for n, c in zip((d, h, w), CHUNK))
        self.index = np.zeros(self.shape + (2,), dtype=np.uint64)
        self.path = folder / f"labels{level}.npy"
        self.f = open(folder / f"labels{level}.bin", "wb")
        self.at = 0
        self.x0, self.x1, self.y0, self.y1 = box
        self.cx0, self.cy0 = self.x0 // CHUNK[2], self.y0 // CHUNK[1]
        self.ncx = max(0, -(-self.x1 // CHUNK[2]) - self.cx0)
        self.ncy = max(0, -(-self.y1 // CHUNK[1]) - self.cy0)
        self.buf = np.zeros((CHUNK[0], self.ncy * CHUNK[1], self.ncx * CHUNK[2]), dtype=np.uint32)
        self.cz: Optional[int] = None
        self.dirty = False

    def add(self, z: int, labels: np.ndarray) -> None:
        cz = z // CHUNK[0]
        if cz != self.cz:
            self.flush()
            self.cz = cz
        if labels.size and labels.any():
            oy, ox = self.y0 - self.cy0 * CHUNK[1], self.x0 - self.cx0 * CHUNK[2]
            self.buf[z - cz * CHUNK[0], oy:oy + labels.shape[0], ox:ox + labels.shape[1]] = labels
            self.dirty = True

    def flush(self) -> None:
        if not self.dirty:
            return
        filled = self.buf.reshape(CHUNK[0], self.ncy, CHUNK[1], self.ncx, CHUNK[2]).any(axis=(0, 2, 4))
        for j, i in zip(*np.nonzero(filled)):
            chunk = self.buf[:, j * CHUNK[1]:(j + 1) * CHUNK[1], i * CHUNK[2]:(i + 1) * CHUNK[2]]
            data = zlib.compress(np.ascontiguousarray(chunk).astype("<u4", copy=False), 1)
            self.f.write(data)
            self.index[self.cz, self.cy0 + j, self.cx0 + i] = (self.at, len(data))
            self.at += len(data)
        self.buf[:] = 0
        self.dirty = False

    def close(self, save: bool) -> None:
        try:
            if save:
                self.flush()
                np.save(self.path, self.index)
        finally:
            self.f.close()


class _LabelWriter:
    """The label image at the analysed level and every coarser one: a coarser voxel takes the number of the voxel its centre
    falls in (as region_voxels.MaskVoxels does)."""

    def __init__(self, folder: Path, meta: dict, level: int, box: Tuple[int, int, int, int, int, int]):
        self.box = box
        x0, x1, y0, y1, z0, z1 = box
        base = _scale(meta, level)
        self.levels = []
        for lv in sorted(int(v["lod"]) for v in _levels(meta)):
            if lv < level:
                continue
            dims = level_dims(meta, lv)
            ratio = [s / b for s, b in zip(_scale(meta, lv), base)]

            def picked(a: int, lo: int, hi: int) -> Tuple[np.ndarray, int]:
                i = np.floor((np.arange(dims[a]) + 0.5) * ratio[a] + 1e-9).astype(np.int64)
                keep = np.nonzero((i >= lo) & (i < hi))[0]
                return i[keep], int(keep[0]) if len(keep) else 0

            (ix, fx), (iy, fy), (iz, fz) = picked(0, x0, x1), picked(1, y0, y1), picked(2, z0, z1)
            if len(ix) and len(iy) and len(iz):
                writer = _LevelWriter(folder, lv, dims, (fx, fx + len(ix), fy, fy + len(iy)))
                same = lv == level
                self.levels.append((writer, None if same else np.ix_(iy - y0, ix - x0), {int(z): fz + k for k, z in enumerate(iz)}))
            else:   # (the box falls between the centres of this level's voxels)
                self.levels.append((_LevelWriter(folder, lv, dims, (0, 0, 0, 0)), None, {}))

    def add(self, z: int, labels: np.ndarray) -> None:
        for writer, pick, rows in self.levels:
            k = rows.get(z)
            if k is not None:
                writer.add(k, labels if pick is None else labels[pick])

    def close(self, save: bool) -> None:
        for writer, _pick, _rows in self.levels:
            writer.close(save)


# --------------------------------------------------------------------------------------------------- the analysis

def _smooth(block: np.ndarray, sigma: float, pool: ThreadPoolExecutor, threads: int) -> np.ndarray:
    """gaussian_filter of the block, in bands along Y at the same time (scipy lets the other threads run)."""
    from scipy.ndimage import gaussian_filter
    ny = block.shape[1]
    halo = halo_for(sigma)
    bands = min(max(1, threads), max(1, ny // max(32, 2 * halo)))
    if bands == 1:
        return gaussian_filter(block, sigma=sigma, mode="nearest", truncate=4.0)
    out = np.empty_like(block)
    cuts = [ny * k // bands for k in range(bands + 1)]

    def band(k: int) -> None:
        a, b = cuts[k], cuts[k + 1]
        lo, hi = max(0, a - halo), min(ny, b + halo)
        out[:, a:b] = gaussian_filter(block[:, lo:hi], sigma=sigma, mode="nearest", truncate=4.0)[:, a - lo:b - lo]

    list(pool.map(band, range(bands)))
    return out


def _slabs(z0: int, z1: int, nxy: int) -> List[Tuple[int, int]]:
    """Slices z0..z1 in pieces that never cross a chunk layer of the label image."""
    step = CHUNK[0]
    while step > 1 and step * nxy > SLAB_VOXELS:
        step //= 2
    edges = sorted({z0, z1, *range((z0 // step + 1) * step, z1, step)})
    return list(zip(edges[:-1], edges[1:]))


class _Slabs:
    """Reads the analysed box slab by slab: the stored values, which voxels are analysed, which are voids, which lie at the edge."""

    def __init__(self, vol_dir: Path, meta: dict, spec: dict, within: Optional[RegionVoxels], threads: int):
        self.level = spec["level"]
        self.dims = level_dims(meta, self.level)
        self.lo, self.hi, self.sigma = spec.get("lo"), spec["hi"], spec["sigma"]
        self.within, self.threads = within, threads
        self.box = tuple(within.box(self.level)) if within is not None else (0, self.dims[0], 0, self.dims[1], 0, self.dims[2])
        x0, x1, y0, y1, z0, z1 = self.box
        if x1 <= x0 or y1 <= y0 or z1 <= z0:
            raise PoresError("The region covers no voxel at this level (it is smaller than a voxel, or outside the volume)")
        self.halo = h = halo_for(self.sigma)
        self.rx, self.ry = (max(0, x0 - h), min(self.dims[0], x1 + h)), (max(0, y0 - h), min(self.dims[1], y1 + h))
        self.parts = _slabs(z0, z1, (x1 - x0) * (y1 - y0))
        self.pool = ThreadPoolExecutor(max_workers=max(1, threads))
        self.reader = _Reader(VolumeSlicesKiln(vol_dir, self.level), *self.rx, *self.ry, threads=threads)

    def close(self) -> None:
        self.reader.close()
        self.pool.shutdown(wait=True)

    def inside(self, a: int, b: int) -> Optional[np.ndarray]:
        """Which voxels of slices a..b are analysed (None: all of them)."""
        return None if self.within is None else self.within.layers(self.level, a, b, self.box[:4])

    def read(self, a: int, b: int) -> Tuple[np.ndarray, Optional[np.ndarray], np.ndarray]:
        """(stored values, analysed or None, voids) of slices a..b of the box."""
        x0, x1, y0, y1 = self.box[:4]
        za, zb = max(0, a - self.halo), min(self.dims[2], b + self.halo)
        block = self.reader.read(za, zb)
        cut = (slice(a - za, b - za), slice(y0 - self.ry[0], y1 - self.ry[0]), slice(x0 - self.rx[0], x1 - self.rx[0]))
        raw = block[cut]
        tested = _smooth(block, self.sigma, self.pool, self.threads)[cut] if self.sigma > 0 else raw
        void = tested <= self.hi
        if self.lo is not None:
            void &= tested >= self.lo
        inside = self.inside(a, b)
        if inside is not None:
            void &= inside
        return raw, inside, void

    def values(self, a: int, b: int) -> np.ndarray:
        """The stored values of slices a..b of the box."""
        x0, x1, y0, y1 = self.box[:4]
        return self.reader.read(a, b)[:, y0 - self.ry[0]:y1 - self.ry[0], x0 - self.rx[0]:x1 - self.rx[0]]

    def edge(self, a: int, b: int, inside: Optional[np.ndarray]) -> np.ndarray:
        """The analysed voxels of slices a..b with a side on a voxel that is not analysed (or on the end of the volume)."""
        x0, x1, y0, y1, z0, z1 = self.box
        shape = (b - a, y1 - y0, x1 - x0)
        if inside is None:
            out = np.zeros(shape, dtype=bool)
            out[:, 0] = out[:, -1] = True
            out[:, :, 0] = out[:, :, -1] = True
            if a == z0:
                out[0] = True
            if b == z1:
                out[-1] = True
            return out
        full = np.zeros((shape[0] + 2, shape[1] + 2, shape[2] + 2), dtype=bool)
        full[1:-1, 1:-1, 1:-1] = inside
        if a > z0:
            full[0, 1:-1, 1:-1] = self.inside(a - 1, a)[0]
        if b < z1:
            full[-1, 1:-1, 1:-1] = self.inside(b, b + 1)[0]
        c = slice(1, -1)
        surrounded = (full[:-2, c, c] & full[2:, c, c] & full[c, :-2, c] & full[c, 2:, c] & full[c, c, :-2] & full[c, c, 2:])
        return inside & ~surrounded


def _measure(labels: np.ndarray, wanted: np.ndarray, raw: np.ndarray, z: int) -> np.ndarray:
    """Sums over the voxels of the pieces `wanted` (a bool per label): value, z, y, x, zz, yy, xx, zy, zx, yx, per label."""
    flat = labels.ravel()
    at = np.flatnonzero(wanted[flat])
    lab = flat[at]
    kz, ky, kx = np.unravel_index(at, labels.shape)
    fz, fy, fx = kz.astype(np.float64) + z, ky.astype(np.float64), kx.astype(np.float64)
    n = len(wanted)
    weights = (raw.ravel()[at].astype(np.float64), fz, fy, fx, fz * fz, fy * fy, fx * fx, fz * fy, fz * fx, fy * fx)
    return np.stack([np.bincount(lab, w, minlength=n) for w in weights], axis=1)


def _axes(count: np.ndarray, sums: np.ndarray, spacing: Tuple[float, float, float]) -> np.ndarray:
    """The full axes (longest first, physical) of the ellipsoid with each pore's second moments; a voxel counts as a small
    box, so a pore of one voxel has the size of a voxel."""
    sx, sy, sz = spacing
    scale = (sz, sy, sx)
    mean = sums[:, 1:4] / count[:, None]
    cov = np.empty((len(count), 3, 3))
    for (i, j), k in {(0, 0): 4, (1, 1): 5, (2, 2): 6, (0, 1): 7, (0, 2): 8, (1, 2): 9}.items():
        c = (sums[:, k] / count - mean[:, i] * mean[:, j] + (1 / 12 if i == j else 0)) * scale[i] * scale[j]
        cov[:, i, j] = cov[:, j, i] = c
    return 2 * np.sqrt(5 * np.maximum(np.linalg.eigvalsh(cov)[:, ::-1], 0)) if len(count) else np.zeros((0, 3))


def _split_pass(slabs: _Slabs, pieces: "PoreStoreLabels", number: np.ndarray, n: int, box, writer: _LabelWriter,
                tick: Callable[[float], None]) -> Tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Writes the split pores with their numbers: (voxels, sums as _measure, whether it reaches the edge) of each of the `n`."""
    count, sums, edge = np.zeros(n + 1, np.int64), np.zeros((n + 1, 10)), np.zeros(n + 1, bool)
    x0, x1, y0, y1 = slabs.box[:4]
    wanted = np.arange(n + 1) > 0
    parts = [(max(a, box[4]), min(b, box[5])) for a, b in slabs.parts if a < box[5] and b > box[4]]
    for k, (a, b) in enumerate(parts):
        numbers = number[pieces.labels(slabs.level, (x0, x1), (y0, y1), (a, b))]
        count += np.bincount(numbers.ravel(), minlength=n + 1)
        sums += _measure(numbers, wanted, slabs.values(a, b), a)
        edge[numbers[slabs.edge(a, b, slabs.inside(a, b))]] = True
        for i in range(b - a):
            writer.add(a + i, numbers[i])
        tick((k + 1) / len(parts))
    return count[1:], sums[1:], edge[1:]


def diameters(voxels: np.ndarray, voxel_volume: float) -> np.ndarray:
    """The diameters of the spheres of the same volumes."""
    return np.cbrt(6 * np.asarray(voxels, dtype=np.float64) * voxel_volume / math.pi)


def _histogram(voxels: np.ndarray, voxel_volume: float) -> dict:
    """The pores by equivalent diameter, in bins of equal ratio: their number and their volume."""
    if not len(voxels):
        return {"edges": [], "counts": [], "volumes": []}
    d = diameters(voxels, voxel_volume)
    lo, hi = float(d.min()), float(d.max())
    edges = np.geomspace(lo, hi, SIZE_BINS + 1) if hi > lo * 1.0001 else np.array([lo * 0.95, hi * 1.05])
    k = np.clip(np.searchsorted(edges, d, side="right") - 1, 0, len(edges) - 2)
    n = len(edges) - 1
    return {"edges": [float(v) for v in edges], "counts": np.bincount(k, minlength=n).tolist(),
            "volumes": [float(v) for v in np.bincount(k, voxels * voxel_volume, minlength=n)]}


def _profile(first: int, pore: np.ndarray, total: np.ndarray, scale_z: float) -> dict:
    """Porosity along Z: `z` (level-0 slice of the middle of each point) and `porosity` (null where nothing was analysed)."""
    step = max(1, math.ceil(len(pore) / PROFILE_POINTS))
    z, value = [], []
    for a in range(0, len(pore), step):
        t = int(total[a:a + step].sum())
        z.append(round((first + a + min(step, len(pore) - a) / 2) * scale_z, 2))
        value.append(float(pore[a:a + step].sum()) / t if t else None)
    return {"z": z, "porosity": value}


def analyse(
    vol_dir: Path, spec: dict, out_dir: Path, *, within: Optional[RegionVoxels] = None, threads: int = 4,
    progress: Optional[Callable[[int, int], None]] = None,
) -> dict:
    """Finds the pores (`spec` as clean_spec made it) and writes them to the folder `out_dir` (made here; removed again when
    the run does not finish). Returns {summary, bbox (level 0, half-open, x y z; None without pores), stats (of the stored
    values in the pores, as region_stats.compute; None without pores), seconds}."""
    from scipy import ndimage
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components

    started = time.monotonic()
    vol_dir, out_dir = Path(vol_dir), Path(out_dir)
    meta = read_meta(vol_dir)
    level, drop, least = spec["level"], spec["edge"] == "drop", spec["min_voxels"]
    spacing, scale = level_spacing(meta, level), _scale(meta, level)
    corners = spec["connectivity"] == 26
    structure = ndimage.generate_binary_structure(3, 3 if corners else 1)
    offsets = _join_offsets(8 if corners else 4)
    slabs = _Slabs(vol_dir, meta, spec, within, threads)
    writer: Optional[_LabelWriter] = None
    done = False
    split, extra = bool(spec.get("split")), any(spec.get(k) for k in ("split", "shape", "network", "thickness_map"))
    first = 0.35 if extra else 1.0       # (the share of the work of the first two passes, roughly)
    last = 0.85 if split else 1.0

    def tick(share: float) -> None:
        if progress:
            progress(int(1000 * share), 1000)

    try:
        # 1. the pieces of each slab, and which of them are one void. Node 0 is nothing; the nodes of a slab follow those of
        # the slab before. node_of[slab][label] is a piece's node, or 0 for one dropped at once.
        node_of: List[np.ndarray] = []
        counts, edges = [np.zeros(1, np.int64)], [np.zeros(1, bool)]
        pairs: List[np.ndarray] = []
        nodes = 1
        small_n = small_voxels = 0
        before: Optional[np.ndarray] = None
        for k, (a, b) in enumerate(slabs.parts):
            raw, inside, void = slabs.read(a, b)
            labels, n = ndimage.label(void, structure=structure)
            count = np.bincount(labels.ravel(), minlength=n + 1).astype(np.int64)
            count[0] = 0
            at_edge = np.zeros(n + 1, dtype=bool)
            at_edge[labels[slabs.edge(a, b, inside) & void]] = True
            keep = count >= least
            keep[at_edge] = True      # (it may belong to the outside, whatever its size)
            keep[labels[0]] = True
            keep[labels[-1]] = True
            keep[0] = False
            small_n += int(n - keep.sum())
            small_voxels += int(count[~keep].sum())
            to_node = np.zeros(n + 1, dtype=np.int64)
            made = int(keep.sum())
            to_node[keep] = np.arange(nodes, nodes + made)
            node_of.append(to_node.astype(np.uint32))
            counts.append(count[keep])
            edges.append(at_edge[keep])
            if before is not None:
                pairs += seam_pairs(before, to_node[labels[0]], offsets)
            before = to_node[labels[-1]]
            nodes += made
            if nodes > MAX_PIECES:
                raise PoresError(f"The range breaks into more than {MAX_PIECES:,} pieces: it is mostly noise. Smooth the data more, "
                                 "lower the threshold, or choose a coarser level")
            del raw, inside, void, labels
            tick(first * (k + 1) / (2 * len(slabs.parts)))

        count = np.concatenate(counts)
        edge = np.concatenate(edges)
        joins = np.concatenate(pairs) if pairs else np.empty((0, 2), dtype=np.int64)
        del counts, edges, pairs
        graph = coo_matrix((np.ones(len(joins), dtype=np.int8), (joins[:, 0], joins[:, 1])), shape=(nodes, nodes)).tocsr()
        voids, void_of = connected_components(graph, directed=False)
        v_count = np.bincount(void_of, count, minlength=voids).astype(np.int64)
        v_edge = np.bincount(void_of, edge, minlength=voids) > 0
        del graph, joins
        outside = v_edge & drop
        outside[void_of[0]] = False
        pore = (v_count >= least) & ~outside
        pore[void_of[0]] = False
        small = ~pore & ~outside
        small[void_of[0]] = False
        small_n += int(small.sum())
        small_voxels += int(v_count[small].sum())
        order = np.nonzero(pore)[0]
        order = order[np.argsort(-v_count[order], kind="stable")]       # (the largest is number 1)
        number = np.zeros(voids, dtype=np.uint32)
        number[order] = np.arange(1, len(order) + 1, dtype=np.uint32)
        node_number, node_outside = number[void_of], outside[void_of]

        x0, x1, y0, y1, z0, z1 = slabs.box

        # 2. the numbers, and what is under them
        p_count, p_sums = v_count[order], np.zeros((len(order), 10))
        shutil.rmtree(out_dir, ignore_errors=True)
        out_dir.mkdir(parents=True)
        voids_dir = out_dir / "voids" if split else out_dir
        voids_dir.mkdir(exist_ok=True)
        writer = _LabelWriter(voids_dir, meta, level, slabs.box)
        acc = Accumulator()
        in_pores, analysed = np.zeros(z1 - z0, dtype=np.int64), np.zeros(z1 - z0, dtype=np.int64)
        low, high = [x1, y1, z1], [0, 0, 0]
        step = 1       # (for `spatial`, every step-th voxel along each axis)
        while spec.get("spatial") and math.prod(-(-n // step) for n in (x1 - x0, y1 - y0, z1 - z0)) > pore_blocks.SPATIAL_VOXELS:
            step += 1
        void_at: List[np.ndarray] = []
        room_at: List[np.ndarray] = []
        for k, (a, b) in enumerate(slabs.parts):
            raw, inside, void = slabs.read(a, b)
            labels, _n = ndimage.label(void, structure=structure)
            node = node_of[k]
            number_of = node_number[node]
            numbers = number_of[labels]
            mine = np.flatnonzero(number_of)
            if len(mine) and not split:       # (a pore may have several pieces in one slab)
                np.add.at(p_sums, number_of[mine] - 1, _measure(labels, number_of > 0, raw, a)[mine])
            left_out = node_outside[node]
            for i in range(b - a):
                z = a + i
                mine = numbers[i]
                hit = mine > 0
                in_pores[z - z0] = np.count_nonzero(hit)
                room = hit.size if inside is None else np.count_nonzero(inside[i])
                analysed[z - z0] = room - (np.count_nonzero(left_out[labels[i]]) if drop else 0)
                if in_pores[z - z0]:
                    ys, xs = np.nonzero(hit.any(axis=1))[0], np.nonzero(hit.any(axis=0))[0]
                    low = [min(low[0], x0 + int(xs[0])), min(low[1], y0 + int(ys[0])), min(low[2], z)]
                    high = [max(high[0], x0 + int(xs[-1]) + 1), max(high[1], y0 + int(ys[-1]) + 1), max(high[2], z + 1)]
                    acc.add(raw[i][hit])
                writer.add(z, mine)
                if spec.get("spatial") and (z - z0) % step == 0:
                    thin = (slice(None, None, step),) * 2
                    room_z = np.ones(hit[thin].shape, bool) if inside is None else inside[i][thin].copy()
                    if drop:
                        room_z &= ~left_out[labels[i][thin]]
                    void_at.append(hit[thin].copy())
                    room_at.append(room_z)
            node_of[k] = None
            del raw, inside, void, labels, numbers
            tick(first * (len(slabs.parts) + k + 1) / (2 * len(slabs.parts)))

        writer.close(True)
        writer = None
        found = None
        p_edge, voids_found = v_edge[order], len(order)
        if extra and len(order):
            whole = PoreStoreLabels(voids_dir)
            box = (low[0], high[0], low[1], high[1], low[2], high[2])
            levels = [(int(v["lod"]), level_dims(meta, int(v["lod"])), _scale(meta, int(v["lod"]))[0] / scale[0])
                      for v in _levels(meta) if int(v["lod"]) >= level]
            pieces_dir = out_dir / "pieces"
            pieces = None
            if split:
                pieces_dir.mkdir()
                pieces = _LevelWriter(pieces_dir, level, slabs.dims, box[:4])
            try:
                found = pore_blocks.refine(
                    whole, spec, level=level, levels=levels, dims=slabs.dims, box=box, spacing=spacing, scale=scale, count=p_count,
                    writer=pieces.add if split else None, threads=threads, tick=lambda v: tick(first + (last - first) * v), error=PoresError)
            finally:
                if pieces is not None:
                    pieces.close(True)
            if split:
                writer = _LabelWriter(out_dir, meta, level, slabs.box)
                p_count, p_sums, p_edge = _split_pass(slabs, PoreStoreLabels(pieces_dir), found.number, len(found.voxels), box, writer,
                                                      lambda v: tick(last + (1 - last) * v))
                writer.close(True)
                writer = None
        elif split:      # (nothing to split: the empty image is the result)
            for f in voids_dir.iterdir():
                f.replace(out_dir / f.name)
        for left in ("voids", "pieces"):
            shutil.rmtree(out_dir / left, ignore_errors=True)

        table = np.zeros(len(p_count), dtype=table_dtype(spec))
        if len(table):
            table["voxels"] = p_count
            table["mean"] = p_sums[:, 0] / p_count
            for name, i, start, s in (("z", 1, 0, scale[2]), ("y", 2, y0, scale[1]), ("x", 3, x0, scale[0])):
                table[name] = (p_sums[:, i] / p_count + start + 0.5) * s
            table["a"], table["b"], table["c"] = _axes(p_count, p_sums, spacing).T
            table["edge"] = p_edge
        voxel = float(np.prod(spacing))
        d = diameters(table["voxels"], voxel)
        pore_voxels, all_voxels = int(in_pores.sum()), int(analysed.sum())
        summary = {
            "pores": len(table), "pore_voxels": pore_voxels, "analysed_voxels": all_voxels,
            "porosity": pore_voxels / all_voxels if all_voxels else None,
            "pore_volume": pore_voxels * voxel, "analysed_volume": all_voxels * voxel,
            "outside_voxels": int(v_count[outside].sum()), "small_voids": small_n, "small_voxels": small_voxels,
            "at_edge": int(table["edge"].sum()),
            "diameter_median": float(np.median(d)) if len(d) else None, "diameter_max": float(d.max()) if len(d) else None,
            "diameter_min": float(d.min()) if len(d) else None,
            "voxel_size": [float(v) for v in spacing], "unit": str(meta["unit"]) if meta.get("unit") else None,
        }
        info = {}
        if found is not None:
            for name in ("void", "inscribed", "area", "thickness"):
                if name in table.dtype.names and getattr(found, name) is not None:
                    table[name] = getattr(found, name)
            if "sphericity" in table.dtype.names:
                table["sphericity"] = pore_blocks.sphericity(table["voxels"] * voxel, table["area"])
                summary.update(surface=float(table["area"].astype(np.float64).sum()), sphericity_median=float(np.median(table["sphericity"])))
            if found.throats is not None:
                throats = found.throats
                a, b = throats["a"] - 1, throats["b"] - 1
                place = np.stack([table[n] * v for n, v in zip("xyz", level_spacing(meta, 0))], axis=1)
                throats["length"] = np.linalg.norm(place[a] - place[b], axis=1)
                table["throats"] = np.bincount(np.r_[a, b], minlength=len(table))
                np.save(out_dir / "throats.npy", throats)
                summary.update(throats=len(throats), throats_mean=float(table["throats"].mean()),
                               throat_median=float(np.median(throats["inscribed"])) if len(throats) else None)
            if found.thickness_counts is not None:
                radii = found.thickness_counts
                r = np.nonzero(radii)[0]
                info["thickness"] = {"diameter": [float(2 * k * spacing[0]) for k in r], "volume": [float(radii[k] * voxel) for k in r]}
                summary["thickness_mean"] = float(2 * spacing[0] * (radii * np.arange(len(radii))).sum() / radii.sum())
        if split:
            summary["voids"] = voids_found
        if spec.get("spatial"):
            info["spatial"] = pore_blocks.spatial(np.stack(void_at), np.stack(room_at), step * spacing[0], threads)
            del void_at, room_at
        bbox = None
        if len(table):
            bbox = [[int(math.floor(low[a] * scale[a] + 1e-9)), int(math.ceil(high[a] * scale[a] - 1e-9))] for a in range(3)]
        info = {**info, "version": 2, "bbox": bbox, "spacing0": [float(v) for v in level_spacing(meta, 0)], "chunk": list(CHUNK), "level": level, "spec": spec, "summary": summary,
                "histogram": _histogram(table["voxels"], voxel), "profile": _profile(z0, in_pores, analysed, scale[2])}
        np.save(out_dir / "table.npy", table)
        (out_dir / "info.json").write_text(json.dumps(info), encoding="utf-8")
        done = True
    finally:
        slabs.close()
        if writer is not None:
            writer.close(False)
        if not done:
            shutil.rmtree(out_dir, ignore_errors=True)
    return {"summary": summary, "bbox": bbox, "stats": _result(meta, level, acc, started) if len(table) else None,
            "seconds": round(time.monotonic() - started, 3)}


# --------------------------------------------------------------------------------------------------- reading them

class PoreStoreLabels:
    """A stored label image. Files are opened for each read, so a folder can be deleted while a store of it is kept."""

    def __init__(self, folder: Path):
        self.folder = Path(folder)
        self._index: Dict[int, np.ndarray] = {}

    def index(self, level: int) -> np.ndarray:
        got = self._index.get(level)
        if got is None:
            got = self._index[level] = np.load(self.folder / f"labels{level}.npy")
        return got

    def labels(self, level: int, x: Tuple[int, int], y: Tuple[int, int], z: Tuple[int, int]) -> np.ndarray:
        """The pores' numbers in a part of a stored level (uint32, z y x; 0: no pore)."""
        out = np.zeros((max(0, z[1] - z[0]), max(0, y[1] - y[0]), max(0, x[1] - x[0])), dtype=np.uint32)
        if not out.size:
            return out
        index = self.index(level)
        lo = [r[0] // c for r, c in zip((z, y, x), CHUNK)]
        hi = [(r[1] - 1) // c + 1 for r, c in zip((z, y, x), CHUNK)]
        part = index[lo[0]:hi[0], lo[1]:hi[1], lo[2]:hi[2]]
        filled = np.argwhere(part[..., 1] > 0)
        if not len(filled):
            return out
        with open(self.folder / f"labels{level}.bin", "rb") as f:
            for rel in filled:
                offset, size = (int(v) for v in part[tuple(rel)])
                f.seek(offset)
                chunk = np.frombuffer(zlib.decompress(f.read(size)), dtype="<u4").reshape(CHUNK)
                src, dst = [], []
                for r, c, k in zip((z, y, x), CHUNK, (rel + lo).tolist()):
                    a, b = max(r[0], k * c), min(r[1], (k + 1) * c)
                    src.append(slice(a - k * c, b - k * c))
                    dst.append(slice(a - r[0], b - r[0]))
                out[tuple(dst)] = chunk[tuple(src)]
        return out


class PoreStore(PoreStoreLabels):
    """A pore folder."""

    def __init__(self, folder: Path):
        super().__init__(folder)
        try:
            self.info = json.loads((self.folder / "info.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raise ValueError("The pores have not been found yet")
        self.level = int(self.info["level"])

    def table(self) -> np.ndarray:
        return np.load(self.folder / "table.npy")

    def throats(self) -> np.ndarray:
        """The throats of the pore network (none when the analysis had no network)."""
        path = self.folder / "throats.npy"
        return np.load(path) if path.is_file() else np.zeros(0, pore_blocks.THROAT_DTYPE)


class PoreVoxels(RegionVoxels):
    """The pores as the voxels of a region. A level finer than the analysed one takes the voxel its centre falls in."""

    def __init__(self, meta: dict, store: PoreStore):
        self.meta, self.store = meta, store
        self.shape = level_dims(meta, store.level)

    def box(self, level: int):
        w, h, d = level_dims(self.meta, level)
        bbox = self.store.info.get("bbox")
        if not bbox:
            return (0, 0, 0, 0, 0, 0)
        scale = _scale(self.meta, level)
        out: List[int] = []
        for a, n in enumerate((w, h, d)):
            out += [max(0, math.floor(bbox[a][0] / scale[a])), min(n, math.ceil(bbox[a][1] / scale[a]))]
        return tuple(out)

    def numbers(self, level: int, z0: int, z1: int, xy: Tuple[int, int, int, int]) -> np.ndarray:
        """The pores' numbers of slices z0..z1 of a part of the level (uint32; 0: no pore)."""
        x0, x1, y0, y1 = xy
        base = self.store.level
        if level >= base:
            return self.store.labels(level, (x0, x1), (y0, y1), (z0, z1))
        ratio = [s / b for s, b in zip(_scale(self.meta, level), _scale(self.meta, base))]
        ix, iy, iz = (np.minimum(np.floor((np.arange(lo, hi) + 0.5) * ratio[a] + 1e-9).astype(np.int64), self.shape[a] - 1)
                      for a, (lo, hi) in enumerate(((x0, x1), (y0, y1), (z0, z1))))
        if not (len(ix) and len(iy) and len(iz)):
            return np.zeros((len(iz), len(iy), len(ix)), dtype=np.uint32)
        got = self.store.labels(base, (int(ix[0]), int(ix[-1]) + 1), (int(iy[0]), int(iy[-1]) + 1), (int(iz[0]), int(iz[-1]) + 1))
        return got[np.ix_(iz - iz[0], iy - iy[0], ix - ix[0])]

    def layers(self, level: int, z0: int, z1: int, xy):
        return self.numbers(level, z0, z1, xy) > 0

    def plane(self, plane: str, index: int) -> Tuple[np.ndarray, int, int]:
        """The slice `index` (along the plane's normal, in voxels of the analysed level) as booleans (rows v, columns u)
        and where it starts (u0, v0), as region_grow.Mask.plane."""
        level = self.store.level
        iu, iv, n = PLANES[plane]
        box = [list(p) for p in zip(self.box(level)[::2], self.box(level)[1::2])]
        if not box[n][0] <= index < box[n][1]:
            return np.zeros((0, 0), dtype=bool), 0, 0
        box[n] = [index, index + 1]
        x, y, z = (tuple(b) for b in box)
        return self.store.labels(level, x, y, z).squeeze(axis=2 - n) > 0, box[iu][0], box[iv][0]


def rows(table: np.ndarray, *, sort: str = "id", descending: bool = False, offset: int = 0, limit: int = 100) -> Tuple[np.ndarray, np.ndarray]:
    """(numbers, rows) of a page of the table (or of the throats), sorted by "id" or one of its columns."""
    if sort != "id" and sort not in table.dtype.names:
        raise ValueError(f"The pores cannot be sorted by {sort!r}")
    ids = np.arange(1, len(table) + 1)
    if sort != "id":
        key = table[sort]
        order = np.argsort(-key.astype(np.float64) if descending else key, kind="stable")
    else:
        order = ids[::-1] - 1 if descending else ids - 1
    order = order[offset:offset + limit]
    return ids[order], table[order]


def csv_lines(store: PoreStore) -> Iterator[str]:
    """The table as CSV text, some thousand pores at a time. Positions are physical, from the corner of the volume."""
    summary = store.info["summary"]
    unit = summary.get("unit") or "unit"
    sp0 = store.info["spacing0"]
    voxel = float(np.prod(summary["voxel_size"]))
    table = store.table()
    more = [(name, head) for name, head in (
        ("area", f"surface_{unit}2"), ("sphericity", "sphericity"), ("inscribed", f"inscribed_diameter_{unit}"),
        ("thickness", f"mean_thickness_{unit}"), ("throats", "throats"), ("void", "void")) if name in table.dtype.names]
    yield (f"pore,voxels,volume_{unit}3,equivalent_diameter_{unit},x_{unit},y_{unit},z_{unit},mean_value,"
           f"axis_a_{unit},axis_b_{unit},axis_c_{unit},at_edge{''.join(',' + head for _n, head in more)}\n")
    for a in range(0, len(table), 5000):
        part = table[a:a + 5000]
        d = diameters(part["voxels"], voxel)
        yield "".join(
            f"{a + i + 1},{r['voxels']},{r['voxels'] * voxel:.7g},{d[i]:.6g},{r['x'] * sp0[0]:.7g},{r['y'] * sp0[1]:.7g},"
            f"{r['z'] * sp0[2]:.7g},{r['mean']:.6g},{r['a']:.5g},{r['b']:.5g},{r['c']:.5g},{int(r['edge'])}"
            f"{''.join(f',{r[name]:.6g}' for name, _h in more)}\n"
            for i, r in enumerate(part))


def throat_csv_lines(store: PoreStore) -> Iterator[str]:
    """The throats as CSV text: the two pores each joins (their numbers in the pores' own CSV), and its size."""
    unit = store.info["summary"].get("unit") or "unit"
    sp0 = store.info["spacing0"]
    yield f"throat,pore_1,pore_2,area_{unit}2,inscribed_diameter_{unit},length_{unit},x_{unit},y_{unit},z_{unit}\n"
    throats = store.throats()
    for a in range(0, len(throats), 5000):
        yield "".join(
            f"{a + i + 1},{r['a']},{r['b']},{r['area']:.6g},{r['inscribed']:.6g},{r['length']:.6g},{r['x'] * sp0[0]:.7g},"
            f"{r['y'] * sp0[1]:.7g},{r['z'] * sp0[2]:.7g}\n" for i, r in enumerate(throats[a:a + 5000]))
