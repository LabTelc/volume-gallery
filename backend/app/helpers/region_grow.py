"""Growing a region through the whole volume (Tools > Regions > Grow, "in 3D"): the voxels connected to a clicked voxel (the
seed) whose values are in a range, at one level of the volume, and the mask they make.

    default_level(meta, max_voxels)       the finest level of at most `max_voxels` voxels (where growing starts by default)
    grow_volume(vol_dir, spec, out_path)  the flood fill; writes the mask, returns its statistics and bounding box
    Mask(path)                            a mask written by grow_volume: its slices (for drawing) and its voxels (for statistics)

The fill streams the level in chunks of slices along Z (a few million voxels each, so memory stays small whatever the size
of the volume) and reads it twice:

1. Each chunk is labelled (scipy.ndimage.label: the pieces of the chunk that are in range and connected inside it), and the
   pieces of its first slice are joined to those of the previous chunk's last slice they touch. The pieces and the joins
   make a graph whose connected components (scipy.sparse.csgraph) are the 3D connected pieces; the seed's is the region.
   Its size is known now, before anything is written: a region larger than the limit stops here (it has leaked).
2. Each chunk is labelled again (the same labels: the labelling is deterministic) and the voxels of the seed's component
   are written as bits, and measured.

Connectivity: 4 (sides only) is 6-connectivity in 3D, 8 (corners too) is 26-connectivity.

The mask file (`.npz`) holds the region's bounding box at its level: bits packed along X (np.packbits; X starts on a
multiple of 8), `origin` (x, y, z of the first voxel), `size` (its width, height and depth in voxels), `level`, and `scale`
(level-0 voxels per voxel of that level, x y z).
"""
import math
import os
import shutil
import threading
import time
from collections import OrderedDict
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple

import numpy as np

from .region_stats import Accumulator, PLANES, _result, _scale, level_dims
from .slices import VolumeSlicesKiln
from .tiff_export import _levels, read_meta
from .volume_mesh import _Reader

CHUNK_VOXELS = 16_000_000     # the voxels of one chunk of slices (its labels take 4 bytes each, its values 4 more)


def mask_path(vol_dir: Path, region_id: int) -> Path:
    """Where the mask of a region grown through the volume is kept (beside the volume's files; it goes with them)."""
    return Path(vol_dir) / "regions" / f"{int(region_id)}.npz"


def default_level(meta: dict, max_voxels: int) -> int:
    """The finest level of at most `max_voxels` voxels (the coarsest one when none is that small)."""
    levels = sorted(int(lv["lod"]) for lv in _levels(meta))
    for lv in levels:
        w, h, d = level_dims(meta, lv)
        if w * h * d <= max_voxels:
            return lv
    return levels[-1]


def _structure(connectivity: int):
    from scipy import ndimage
    return ndimage.generate_binary_structure(3, 3 if connectivity == 8 else 1)


def _join_offsets(connectivity: int) -> List[Tuple[int, int]]:
    """How a voxel of one slice touches the voxels of the next: straight across, or (corners too) the 3 x 3 around."""
    if connectivity != 8:
        return [(0, 0)]
    return [(0, 0)] + [(dy, dx) for dy in (-1, 0, 1) for dx in (-1, 0, 1) if dy or dx]


def _shifted_pairs(a: np.ndarray, b: np.ndarray, dy: int, dx: int) -> np.ndarray:
    """Pairs (a[y, x], b[y + dy, x + dx]) where both are pieces (> 0)."""
    h, w = a.shape
    ys = slice(max(0, -dy), min(h, h - dy))
    xs = slice(max(0, -dx), min(w, w - dx))
    ys2 = slice(ys.start + dy, ys.stop + dy)
    xs2 = slice(xs.start + dx, xs.stop + dx)
    pa, pb = a[ys, xs], b[ys2, xs2]
    both = (pa > 0) & (pb > 0)
    # (a pair as one number: sorting rows, np.unique(axis=0), takes some 40 times as long. Pieces are numbered below 2^32)
    keys = (pa[both].astype(np.uint64) << np.uint64(32)) | pb[both].astype(np.uint64)
    if not keys.size:
        return np.empty((0, 2), dtype=np.int64)
    keys = np.unique(keys[np.concatenate(([True], keys[1:] != keys[:-1]))])   # (runs of the same pair first: most of them)
    return np.stack([keys >> np.uint64(32), keys & np.uint64(0xFFFFFFFF)], axis=1).astype(np.int64)


def seam_pairs(a: np.ndarray, b: np.ndarray, offsets: List[Tuple[int, int]]) -> List[np.ndarray]:
    """The pieces of slice `a` and of the next slice `b` that touch (`offsets`: _join_offsets). Where the voxel straight across
    is in a piece too, it is a neighbour, on its own slice, of all the others a voxel touches there, so the corners only
    count where it is not: a small part of a large void."""
    out = []
    lonely = None
    for dy, dx in offsets:
        if dy or dx:
            if lonely is None:
                lonely = np.where(b > 0, 0, a)
                if not lonely.any():
                    break
            p = _shifted_pairs(lonely, b, dy, dx)
        else:
            p = _shifted_pairs(a, b, 0, 0)
        if len(p):
            out.append(p)
    return out


class GrowLimit(ValueError):
    """The region would be larger than the limit it was given."""


def grow_volume(
    vol_dir: Path, spec: dict, out_path: Path, *, level: int, max_voxels: Optional[int] = None, threads: int = 4,
    progress: Optional[Callable[[int, int], None]] = None,
) -> dict:
    """Grows the region (a clean grown spec: seed, lo, hi, connectivity) at `level` and writes its mask to `out_path`.
    Returns the statistics at that level (as region_stats.compute) plus `bbox` (level 0, half-open, x y z).
    ValueError when the seed's value is out of the range; GrowLimit when it would have more than `max_voxels` voxels."""
    from scipy import ndimage
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components

    started = time.monotonic()
    vol_dir, out_path = Path(vol_dir), Path(out_path)
    meta = read_meta(vol_dir)
    W, H, D = level_dims(meta, level)
    scale = _scale(meta, level)
    seed = [min((W, H, D)[a] - 1, int(math.floor((spec["seed"][a] + 0.5) / scale[a]))) for a in range(3)]
    lo, hi, conn = float(spec["lo"]), float(spec["hi"]), int(spec.get("connectivity") or 4)
    structure, offsets = _structure(conn), _join_offsets(conn)
    step = max(1, min(D, CHUNK_VOXELS // max(1, W * H)))
    edges = list(range(0, D, step)) + [D]
    chunks = list(zip(edges[:-1], edges[1:]))
    total = 2 * len(chunks)
    done = [0]

    def tick():
        done[0] += 1
        if progress:
            progress(done[0], total)

    vs = VolumeSlicesKiln(vol_dir, level)
    reader = _Reader(vs, 0, W, 0, H, threads=threads)
    try:
        def labelled(a: int, b: int):
            values = reader.read(a, b)
            labels, n = ndimage.label((values >= lo) & (values <= hi), structure=structure)
            return values, labels, n

        # 1. pieces per chunk, joined across chunks
        offsets_of: List[int] = []
        counts: List[np.ndarray] = [np.zeros(1, dtype=np.int64)]   # (id 0: outside every piece)
        pairs: List[np.ndarray] = []
        next_id = 1
        prev_last: Optional[np.ndarray] = None
        seed_id = 0
        for a, b in chunks:
            _values, labels, n = labelled(a, b)
            off = next_id - 1
            offsets_of.append(off)
            counts.append(np.bincount(labels.ravel(), minlength=n + 1)[1:].astype(np.int64))
            glob = np.where(labels > 0, labels + off, 0)
            if prev_last is not None:
                pairs += seam_pairs(prev_last, glob[0], offsets)
            if a <= seed[2] < b:
                seed_id = int(glob[seed[2] - a, seed[1], seed[0]])
                if not seed_id:
                    v = float(_values[seed[2] - a, seed[1], seed[0]])
                    raise ValueError(f"The clicked voxel's value ({v:g}) is outside the range {lo:g} to {hi:g}")
            prev_last = glob[-1].copy()
            next_id += n
            del labels, glob, _values
            tick()
        size_all = np.concatenate(counts)
        edges_ = np.concatenate(pairs) if pairs else np.empty((0, 2), dtype=np.int64)
        graph = coo_matrix((np.ones(len(edges_), dtype=np.int8), (edges_[:, 0], edges_[:, 1])), shape=(next_id, next_id)).tocsr()
        _, comp = connected_components(graph, directed=False)
        keep = comp == comp[seed_id]
        keep[0] = False
        count = int(size_all[keep].sum())
        if max_voxels and count > max_voxels:
            raise GrowLimit(f"The region grows to {count:,} voxels, more than the limit of {max_voxels:,}: it has probably leaked "
                            "out of the object (narrow the range, or raise the limit)")

        # 2. the seed's component: bits and statistics
        out_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_dir = out_path.parent / f".{out_path.stem}-{os.getpid()}-{threading.get_ident()}"
        shutil.rmtree(tmp_dir, ignore_errors=True)
        tmp_dir.mkdir(parents=True)
        try:
            wb = (W + 7) // 8
            packed = np.lib.format.open_memmap(tmp_dir / "bits.npy", mode="w+", dtype=np.uint8, shape=(D, H, wb))
            acc = Accumulator()
            box = [[W, 0], [H, 0], [D, 0]]
            for (a, b), off in zip(chunks, offsets_of):
                values, labels, _n = labelled(a, b)
                inside = keep[np.where(labels > 0, labels + off, 0)]
                packed[a:b] = np.packbits(inside, axis=2)
                if inside.any():
                    acc.add(values[inside])
                    zs = np.nonzero(inside.any(axis=(1, 2)))[0]
                    ys = np.nonzero(inside.any(axis=(0, 2)))[0]
                    xs = np.nonzero(inside.any(axis=(0, 1)))[0]
                    box[0] = [min(box[0][0], int(xs[0])), max(box[0][1], int(xs[-1]) + 1)]
                    box[1] = [min(box[1][0], int(ys[0])), max(box[1][1], int(ys[-1]) + 1)]
                    box[2] = [min(box[2][0], a + int(zs[0])), max(box[2][1], a + int(zs[-1]) + 1)]
                del values, labels, inside
                tick()
            x0 = (box[0][0] // 8) * 8
            crop = np.array(packed[box[2][0]:box[2][1], box[1][0]:box[1][1], x0 // 8:(box[0][1] + 7) // 8])   # (a copy: the file goes)
            packed.flush()
            del packed
            part = out_path.with_suffix(".part.npz")
            np.savez_compressed(part, bits=crop, origin=np.array([x0, box[1][0], box[2][0]]),
                                size=np.array([box[0][1] - x0, box[1][1] - box[1][0], box[2][1] - box[2][0]]),
                                level=np.array(level), scale=np.array(scale, dtype=np.float64))
            os.replace(part, out_path)
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)
    finally:
        reader.close()
    result = _result(meta, level, acc, started)
    result["bbox"] = [[int(math.floor(box[k][0] * scale[k] + 1e-9)), int(math.ceil(box[k][1] * scale[k] - 1e-9))] for k in range(3)]
    return result


# --------------------------------------------------------------------------------------------------- reading masks

class Mask:
    """A mask grow_volume wrote. Coordinates are those of its level unless said otherwise."""

    def __init__(self, path: Optional[Path] = None):
        if path is None:   # (from_bool fills it in)
            return
        with np.load(Path(path)) as z:
            self.bits = z["bits"]
            self.origin = [int(v) for v in z["origin"]]
            self.size = [int(v) for v in z["size"]]
            self.level = int(z["level"])
            self.scale = [float(v) for v in z["scale"]]

    @classmethod
    def from_bool(cls, inside: np.ndarray, origin, level: int, scale) -> "Mask":
        """A mask (in memory) of the booleans `inside` (z, y, x) whose first voxel is `origin` (x, y, z) of `level`, cropped
        to its voxels (an empty one keeps a size of 0)."""
        m = cls()
        m.level, m.scale = int(level), [float(v) for v in scale]
        zs = np.nonzero(inside.any(axis=(1, 2)))[0]
        if not len(zs):
            m.bits, m.origin, m.size = np.zeros((0, 0, 0), dtype=np.uint8), [0, 0, 0], [0, 0, 0]
            return m
        ys = np.nonzero(inside.any(axis=(0, 2)))[0]
        xs = np.nonzero(inside.any(axis=(0, 1)))[0]
        gx0 = int(origin[0]) + int(xs[0])
        x0 = (gx0 // 8) * 8                       # (X starts on a multiple of 8, as in the files)
        x1 = int(origin[0]) + int(xs[-1]) + 1
        crop = np.zeros((int(zs[-1]) - int(zs[0]) + 1, int(ys[-1]) - int(ys[0]) + 1, x1 - x0), dtype=bool)
        crop[:, :, gx0 - x0:] = inside[zs[0]:zs[-1] + 1, ys[0]:ys[-1] + 1, xs[0]:xs[-1] + 1]
        m.bits = np.packbits(crop, axis=2)
        m.origin = [x0, int(origin[1]) + int(ys[0]), int(origin[2]) + int(zs[0])]
        m.size = [x1 - x0, crop.shape[1], crop.shape[0]]
        return m

    @property
    def empty(self) -> bool:
        return not all(self.size)

    def save(self, path: Path) -> None:
        """Writes the mask as grow_volume does (through a temporary file: a reader never sees half of it)."""
        path = Path(path)
        path.parent.mkdir(parents=True, exist_ok=True)
        part = path.with_suffix(".part.npz")
        np.savez_compressed(part, bits=self.bits, origin=np.array(self.origin), size=np.array(self.size),
                            level=np.array(self.level), scale=np.array(self.scale, dtype=np.float64))
        os.replace(part, path)

    def bbox0(self) -> List[List[int]]:
        """Its bounding box in level-0 voxels (half-open, x y z): that of its voxels (its box starts X on a multiple of 8)."""
        lo, hi = list(self.origin), [self.origin[k] + self.size[k] for k in range(3)]
        if not self.empty:
            cols = np.nonzero(np.unpackbits(np.bitwise_or.reduce(self.bits.reshape(-1, self.bits.shape[2]), axis=0),
                                            count=self.size[0]))[0]
            if len(cols):
                lo[0], hi[0] = self.origin[0] + int(cols[0]), self.origin[0] + int(cols[-1]) + 1
        return [[int(math.floor(lo[k] * self.scale[k] + 1e-9)), int(math.ceil(hi[k] * self.scale[k] - 1e-9))] for k in range(3)]

    def layer(self, z: int) -> np.ndarray:
        """Slice z of the bounding box (relative to it) as booleans (rows y, columns x)."""
        return np.unpackbits(self.bits[z], axis=1, count=self.size[0]).astype(bool)

    def plane(self, plane: str, index: int) -> Tuple[np.ndarray, int, int]:
        """The slice `index` (along the plane's normal, in the mask level's voxels) as booleans (rows v, columns u) cropped to
        the bounding box, and where it starts (u0, v0). An empty array when the slice misses the region."""
        iu, iv, n = PLANES[plane]
        k = index - self.origin[n]
        if not 0 <= k < self.size[n]:
            return np.zeros((0, 0), dtype=bool), 0, 0
        if plane == "xy":
            out = self.layer(k)
        elif plane == "xz":
            out = np.unpackbits(self.bits[:, k, :], axis=1, count=self.size[0]).astype(bool)        # (z, x)
        else:
            byte, bit = divmod(k, 8)                                                                 # (X starts on a byte)
            out = ((self.bits[:, :, byte] >> (7 - bit)) & 1).astype(bool)                           # (z, y)
        return out, self.origin[iu], self.origin[iv]


_cache: "OrderedDict[Tuple[str, int], Mask]" = OrderedDict()
_cache_lock = threading.Lock()


def open_mask(path: Path) -> Mask:
    """A Mask, kept for the next slices asked for (a few masks; a rewritten file is read again)."""
    path = Path(path)
    key = (str(path), path.stat().st_mtime_ns)
    with _cache_lock:
        m = _cache.get(key)
        if m is not None:
            _cache.move_to_end(key)
            return m
    m = Mask(path)
    with _cache_lock:
        _cache[key] = m
        while len(_cache) > 8:
            _cache.popitem(last=False)
    return m


def mask_stats(vol_dir: Path, path: Path, *, level: int, threads: int = 4,
               progress: Optional[Callable[[int, int], None]] = None) -> dict:
    """The statistics of the voxels of `level` whose centres fall in a voxel of the mask (nearest: a mask grown at a coarser
    level counts every finer voxel inside its voxels). As region_stats.compute."""
    from .region_voxels import MaskVoxels, stats_of
    return stats_of(vol_dir, MaskVoxels(read_meta(vol_dir), open_mask(path)), level, threads=threads, progress=progress)
