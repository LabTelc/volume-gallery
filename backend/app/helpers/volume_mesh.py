"""A mesh made from a volume: the voxels inside a range of intensities, turned into a surface.

    plan_levels(vol_dir)           the levels to choose from (dimensions, voxel size)
    estimate(vol_dir, ...)         what a run would make, found by running it on a coarse level (a second or two)
    run_surface(vol_dir, ...)      the whole run: reads a level brick layer by brick layer, finds the surface by
                                   marching cubes, stitches the layers together and writes one binary PLY

The segmentation is a range of intensities [lo, hi] of the stored data (hi may be None: everything above lo). The surface
is the zero crossing of the field

    f(v) = min(v - lo, hi - v)          positive inside the range, negative outside

so it lies where the data crosses lo or hi, interpolated between voxels (marching cubes), not on the voxel faces: a
threshold of the slice views' preview (a tint over the voxels in the range) and the mesh agree. The data may first be
smoothed by a Gaussian of `sigma` voxels (noise makes a rough surface and many small pieces), and the field is padded
with "outside" around the region, so the mesh is closed where the object is cut by the edge of the volume (`close`).

The level is read 64 slices (one brick layer) at a time, with `halo` slices around it for the smoothing; each layer's
triangles go to two files on the processing disk (vertices, faces) as they are made, and the vertices on the plane two
layers share are matched so that the surface has no seam. Pieces smaller than `min_faces` triangles (or all but the
`keep` largest) are dropped at the end, which needs the whole mesh in memory once (VG_VOLUME_MESH_MAX_FACES bounds it).

Coordinates are physical: the centre of voxel (i, j, k) of the chosen level is at ((i + 0.5) sx, (j + 0.5) sy, (k + 0.5) sz)
in the volume's unit, with the level's voxel size (sx, sy, sz), so the mesh lies where the volume is.
"""
import math
import os
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Callable, Dict, List, Optional, Tuple

import numpy as np

from .slices import SliceError, VolumeSlicesKiln
from .tiff_export import _levels, level_spacing, read_meta

BRICK = 64
OUTSIDE = -1.0                 # the field's value in the padding around the region (any negative number would do)
_KEY_SCALE = 4096.0            # vertex positions on a shared plane are matched to 1/4096 of a voxel
SAMPLE_VOXELS = 4_000_000      # the estimate runs on the finest level whose region has at most this many voxels
MAX_SIGMA = 4.0


class SurfaceAborted(Exception):
    """The run was stopped: too many triangles, or the guard said so. The message is shown to the person."""


# -------------------------------------------------------------------------------------------------- choosing

def plan_levels(vol_dir: Path, meta: Optional[dict] = None) -> List[dict]:
    """Every level: {level, dimensions, voxel_size, voxels}, finest first."""
    meta = meta or read_meta(vol_dir)
    out = []
    for lv in _levels(meta):
        w, h, d = (int(v) for v in lv["dimensions"])
        out.append({"level": lv["lod"], "dimensions": [w, h, d], "voxel_size": level_spacing(meta, lv["lod"]), "voxels": w * h * d})
    return out


def dtype_range(dtype) -> Tuple[float, float]:
    """The values a voxel of this type can hold (for float data: the whole float32 range)."""
    dt = np.dtype(dtype)
    if dt.kind in "ui":
        info = np.iinfo(dt)
        return float(info.min), float(info.max)
    return float(np.finfo(np.float32).min), float(np.finfo(np.float32).max)


def clean_threshold(lo, hi, dtype) -> Tuple[float, Optional[float]]:
    """(lo, hi) as numbers in the data's range; hi None (or at the top of the range) means "no upper bound".
    ValueError with a message for the person when the range is empty."""
    dmin, dmax = dtype_range(dtype)
    try:
        lo = float(lo)
        hi = None if hi is None else float(hi)
    except (TypeError, ValueError):
        raise ValueError("The threshold must be a number")
    if not math.isfinite(lo) or (hi is not None and not math.isfinite(hi)):
        raise ValueError("The threshold must be a finite number")
    lo = min(max(lo, dmin), dmax)
    if hi is not None:
        hi = min(max(hi, dmin), dmax)
        if hi < lo:
            raise ValueError("The upper threshold is below the lower one")
        if hi >= dmax:
            hi = None
    return lo, hi


def halo_for(sigma: float) -> int:
    """Slices read beyond each side of a layer so that the smoothing near the seam is the same in both layers."""
    return int(4.0 * sigma + 0.5) + 1 if sigma > 0 else 0


# ----------------------------------------------------------------------------------------------- reading

class _Reader:
    """Reads boxes of one level, assembling them from its bricks; decoded brick layers (cropped to the columns and rows
    that are needed) are kept for the next box, which shares slices with this one."""

    def __init__(self, vs: VolumeSlicesKiln, x0: int, x1: int, y0: int, y1: int, threads: int = 4):
        self.vs = vs
        self.x0, self.x1, self.y0, self.y1 = x0, x1, y0, y1
        self.dtype = np.dtype(vs.source_dtype)
        self.pool = ThreadPoolExecutor(max_workers=max(1, threads))
        self._layers: Dict[int, np.ndarray] = {}

    def close(self) -> None:
        self.pool.shutdown(wait=True)
        self._layers.clear()

    def _layer(self, bz: int) -> np.ndarray:
        got = self._layers.get(bz)
        if got is not None:
            return got
        vs = self.vs
        z0 = bz * BRICK
        z1 = min(vs.dims["z"], z0 + BRICK)
        out = np.zeros((z1 - z0, self.y1 - self.y0, self.x1 - self.x0), dtype=self.dtype)   # empty bricks stay zero

        def fill(coord):
            bx, by = coord
            core = vs.read_brick_core(bx, by, bz)
            if core is None:
                return
            gx0, gy0 = bx * BRICK, by * BRICK
            ax0, ax1 = max(self.x0, gx0), min(self.x1, gx0 + BRICK)
            ay0, ay1 = max(self.y0, gy0), min(self.y1, gy0 + BRICK)
            out[:, ay0 - self.y0:ay1 - self.y0, ax0 - self.x0:ax1 - self.x0] = core[: z1 - z0, ay0 - gy0:ay1 - gy0, ax0 - gx0:ax1 - gx0]

        bxs = range(self.x0 // BRICK, (self.x1 - 1) // BRICK + 1)
        bys = range(self.y0 // BRICK, (self.y1 - 1) // BRICK + 1)
        list(self.pool.map(fill, ((bx, by) for by in bys for bx in bxs)))
        # (keep the newest few: the next box starts in the layer this one ends in)
        for old in sorted(self._layers)[:-2]:
            del self._layers[old]
        self._layers[bz] = out
        return out

    def read(self, z0: int, z1: int) -> np.ndarray:
        """Slices [z0, z1) of the box's columns and rows, as float32."""
        out = np.empty((z1 - z0, self.y1 - self.y0, self.x1 - self.x0), dtype=np.float32)
        z = z0
        while z < z1:
            bz = z // BRICK
            layer = self._layer(bz)
            take = min(z1, (bz + 1) * BRICK) - z
            out[z - z0: z - z0 + take] = layer[z - bz * BRICK: z - bz * BRICK + take]
            z += take
        return out


def _field(block: np.ndarray, lo: float, hi: Optional[float], sigma: float) -> np.ndarray:
    """min(v - lo, hi - v) of a block (smoothed first when sigma > 0), in place where it can."""
    if sigma > 0:
        from scipy.ndimage import gaussian_filter
        block = gaussian_filter(block, sigma=sigma, mode="nearest", truncate=4.0)
    if hi is None:
        block -= lo
        return block
    upper = hi - block
    block -= lo
    np.minimum(block, upper, out=block)
    return block


# ------------------------------------------------------------------------------------------- the surface

class _MeshFiles:
    """The triangles found so far, in two files on the processing disk (float32 x y z per vertex, int32 per face)."""

    def __init__(self, folder: Path, max_faces: int):
        folder.mkdir(parents=True, exist_ok=True)
        self.vpath, self.fpath = folder / "surface.verts", folder / "surface.faces"
        self.vf = open(self.vpath, "wb")
        self.ff = open(self.fpath, "wb")
        self.nv = 0
        self.nf = 0
        self.max_faces = max_faces

    def add(self, verts: np.ndarray, faces: np.ndarray) -> None:
        if self.max_faces and self.nf + len(faces) > self.max_faces:
            raise SurfaceAborted(
                f"The surface has more than {self.max_faces:,} triangles before it is simplified (VG_VOLUME_MESH_MAX_FACES). "
                "Choose a coarser level, smooth more, narrow the threshold or make the mesh of a part of the volume.")
        self.vf.write(np.ascontiguousarray(verts, dtype="<f4").tobytes())
        self.ff.write(np.ascontiguousarray(faces, dtype="<i4").tobytes())
        self.nv += len(verts)
        self.nf += len(faces)

    def close(self) -> None:
        self.vf.close()
        self.ff.close()

    def load(self) -> Tuple[np.ndarray, np.ndarray]:
        verts = np.fromfile(self.vpath, dtype="<f4").reshape(-1, 3) if self.nv else np.zeros((0, 3), np.float32)
        faces = np.fromfile(self.fpath, dtype="<i4").reshape(-1, 3) if self.nf else np.zeros((0, 3), np.int32)
        return verts, faces

    def remove(self) -> None:
        self.close()
        self.vpath.unlink(missing_ok=True)
        self.fpath.unlink(missing_ok=True)


def _plane_keys(verts: np.ndarray) -> np.ndarray:
    """One int64 per vertex for its (y, x) on a plane, to 1/4096 of a voxel."""
    ky = np.rint(verts[:, 1] * _KEY_SCALE).astype(np.int64)
    kx = np.rint(verts[:, 2] * _KEY_SCALE).astype(np.int64)
    return (ky << 32) + kx


def _march(field: np.ndarray):
    """Marching cubes at 0; None when the field does not cross 0 (nothing of the surface is in this block)."""
    from skimage.measure import marching_cubes

    if field.shape[0] < 2 or not (field.min() < 0.0 < field.max()):
        return None
    verts, faces, _normals, _values = marching_cubes(field, level=0.0, allow_degenerate=False)
    if not len(faces):
        return None
    return verts.astype(np.float32, copy=False), faces.astype(np.int32, copy=False)


def surface_layers(vol_dir: Path, level: int, lo: float, hi: Optional[float], *, sigma: float = 0.0,
                   region: Optional[tuple] = None, within=None, close: bool = True, threads: int = 4,
                   on_layer: Callable[[np.ndarray, np.ndarray, int, int], None],
                   progress: Optional[Callable[[int, int], None]] = None) -> dict:
    """Runs marching cubes layer by layer and hands each layer's triangles to on_layer(verts, faces, done, total), with
    the vertices in voxels of the level, (z, y, x), as global indices (the ones on the shared plane already matched to the
    layer before: those of a layer are numbered after all earlier ones, and its faces may use earlier numbers). Returns
    {inside_voxels, voxels, layers}. `within` (a region_voxels.RegionVoxels): only the voxels inside that region count;
    the surface is closed where the object meets the region's edge."""
    vs = VolumeSlicesKiln(Path(vol_dir), level)
    w, h, d = vs.dims["x"], vs.dims["y"], vs.dims["z"]
    x0, x1, y0, y1, z0, z1 = region or (0, w, 0, h, 0, d)
    halo = halo_for(sigma)
    pad = 1 if close else 0
    # the box that is read: the region and a halo for the smoothing, within the volume
    rx0, rx1, ry0, ry1 = max(0, x0 - halo), min(w, x1 + halo), max(0, y0 - halo), min(h, y1 + halo)
    reader = _Reader(vs, rx0, rx1, ry0, ry1, threads)
    ny, nx = y1 - y0, x1 - x0
    planes = (z1 - z0) + 2 * pad              # the planes of the (padded) field
    layers = max(1, math.ceil((planes - 1) / BRICK))
    inside = 0
    count = 0                                  # vertices numbered so far
    prev_keys = prev_ids = None                # the vertices on the last plane of the layer before (sorted keys, their ids)
    try:
        for k in range(layers):
            a = k * BRICK
            b = min(planes - 1, a + BRICK)     # planes a..b (b inclusive: it is the next layer's first)
            field = np.full((b - a + 1, ny + 2 * pad, nx + 2 * pad), OUTSIDE, dtype=np.float32)
            # region slices in this layer (padded plane p is region slice p - pad)
            s0, s1 = max(0, a - pad), min(z1 - z0, b - pad + 1)
            if s1 > s0:
                g0, g1 = z0 + s0, z0 + s1      # slices of the volume
                h0, h1 = max(0, g0 - halo), min(d, g1 + halo)
                block = _field(reader.read(h0, h1), lo, hi, sigma)
                core = block[g0 - h0: g1 - h0, y0 - ry0: y1 - ry0, x0 - rx0: x1 - rx0]
                if within is not None:
                    core = np.where(within.layers(level, g0, g1, (x0, x1, y0, y1)), core, OUTSIDE)
                # (a slice counts once: the plane two layers share is counted by the later one)
                end = s1 if k == layers - 1 else min(s1, b - pad)
                if end > s0:
                    inside += int(np.count_nonzero(core[: end - s0] >= 0))
                field[s0 + pad - a: s1 + pad - a, pad: pad + ny, pad: pad + nx] = core
                del block
            found = _march(field)
            if found is not None:
                verts, faces = found
                verts[:, 0] += a
                n = len(verts)
                ids = np.arange(count, count + n, dtype=np.int64)
                new = np.ones(n, dtype=bool)
                if k > 0 and prev_keys is not None and len(prev_keys):
                    first = np.nonzero(verts[:, 0] == a)[0]
                    if len(first):
                        keys = _plane_keys(verts[first])
                        pos = np.searchsorted(prev_keys, keys)
                        pos[pos >= len(prev_keys)] = 0
                        hit = prev_keys[pos] == keys
                        ids[first[hit]] = prev_ids[pos[hit]]
                        new[first[hit]] = False
                # number the new vertices one after the other, after every earlier one
                renum = np.cumsum(new) - 1 + count
                ids[new] = renum[new]
                count += int(new.sum())
                last = np.nonzero(verts[:, 0] == b)[0]
                if len(last):
                    keys = _plane_keys(verts[last])
                    order = np.argsort(keys, kind="stable")
                    prev_keys, prev_ids = keys[order], ids[last][order]
                else:
                    prev_keys = prev_ids = None
                on_layer(verts[new], ids[faces].astype(np.int64), k + 1, layers)
            else:
                prev_keys = prev_ids = None
            if progress:
                progress(k + 1, layers)
    finally:
        reader.close()
    voxels = (x1 - x0) * (y1 - y0) * (z1 - z0)
    return {"inside_voxels": inside, "voxels": voxels, "layers": layers, "pad": pad, "origin": (z0, y0, x0)}


def _to_physical(verts: np.ndarray, pad: int, origin, spacing) -> np.ndarray:
    """(z, y, x) voxel positions of the padded field -> (x, y, z) in the volume's unit (voxel centres at (i + 0.5) * size)."""
    z0, y0, x0 = origin
    sx, sy, sz = spacing
    out = np.empty_like(verts, dtype=np.float32)
    out[:, 0] = (verts[:, 2] - pad + x0 + 0.5) * sx
    out[:, 1] = (verts[:, 1] - pad + y0 + 0.5) * sy
    out[:, 2] = (verts[:, 0] - pad + z0 + 0.5) * sz
    return out


def component_filter(verts: np.ndarray, faces: np.ndarray, *, min_faces: int = 0, keep: int = 0) -> Tuple[np.ndarray, np.ndarray, dict]:
    """Drops the connected pieces with fewer than `min_faces` triangles and all but the `keep` largest (0: all); removes
    the vertices no face uses. Returns (verts, faces, {pieces, kept, dropped_faces})."""
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components

    nv, nf = len(verts), len(faces)
    if nf == 0:
        return verts, faces, {"pieces": 0, "kept": 0, "dropped_faces": 0}
    rows = np.concatenate([faces[:, 0], faces[:, 1]])
    cols = np.concatenate([faces[:, 1], faces[:, 2]])
    graph = coo_matrix((np.ones(len(rows), dtype=np.int8), (rows, cols)), shape=(nv, nv)).tocsr()
    del rows, cols
    pieces, labels = connected_components(graph, directed=False)
    del graph
    face_label = labels[faces[:, 0]]
    sizes = np.bincount(face_label, minlength=pieces)
    real = np.nonzero(sizes)[0]                      # (labels of vertices no face uses have size 0)
    keep_mask = sizes >= max(1, min_faces)
    if keep and keep < int(keep_mask.sum()):
        order = real[np.argsort(-sizes[real], kind="stable")]
        top = np.zeros(pieces, dtype=bool)
        top[order[:keep]] = True
        keep_mask &= top
    kept_faces = keep_mask[face_label]
    info = {"pieces": int(len(real)), "kept": int(np.count_nonzero(keep_mask[real])), "dropped_faces": int(nf - kept_faces.sum())}
    faces = faces[kept_faces]
    used = np.zeros(nv, dtype=bool)
    used[faces.ravel()] = True
    remap = np.cumsum(used) - 1
    return verts[used], remap[faces].astype(np.int32), info


def write_ply(path: Path, verts: np.ndarray, faces: np.ndarray, comment: str = "") -> int:
    """A binary little-endian PLY of the triangles; returns its size in bytes."""
    path = Path(path)
    header = ["ply", "format binary_little_endian 1.0"]
    if comment:
        header.append(f"comment {comment}")
    header += [f"element vertex {len(verts)}", "property float x", "property float y", "property float z",
               f"element face {len(faces)}", "property list uchar int vertex_indices", "end_header"]
    with open(path, "wb") as f:
        f.write(("\n".join(header) + "\n").encode("ascii"))
        f.write(np.ascontiguousarray(verts, dtype="<f4").tobytes())
        rec = np.empty(len(faces), dtype=[("n", "u1"), ("i", "<i4", (3,))])
        rec["n"] = 3
        rec["i"] = faces
        f.write(rec.tobytes())
    return path.stat().st_size


def run_surface(vol_dir: Path, level: int, lo: float, hi: Optional[float], out_ply: Path, scratch: Path, *,
                sigma: float = 0.0, region: Optional[tuple] = None, within=None, close: bool = True, min_faces: int = 0, keep: int = 0,
                max_faces: int = 0, threads: int = 4, progress: Optional[Callable[[int, int], None]] = None,
                log: Callable[[str], None] = lambda _m: None) -> dict:
    """The surface of a level (see the module's description) written to `out_ply`. `progress(done, total)` counts the
    brick layers. Returns {faces, vertices, pieces, kept, dropped_faces, inside_voxels, voxels, bytes}."""
    vol_dir = Path(vol_dir)
    meta = read_meta(vol_dir)
    spacing = level_spacing(meta, level)
    files = _MeshFiles(Path(scratch), max_faces)

    def on_layer(verts, faces, done, total):
        files.add(verts, faces)

    try:
        stats = surface_layers(vol_dir, level, lo, hi, sigma=sigma, region=region, within=within, close=close, threads=threads,
                               on_layer=on_layer, progress=progress)
        files.close()
        log(f"Marching cubes: {files.nf:,} triangles, {files.nv:,} vertices")
        verts, faces = files.load()
        files.remove()
        if not len(faces):
            raise SurfaceAborted("Nothing of the volume (or of the region) is in the threshold range: there is no surface. "
                                 "Change the threshold.")
        verts = _to_physical(verts, stats["pad"], stats["origin"], spacing)
        # (marching cubes winds the triangles of a (z, y, x) array inward; read as (x, y, z) they face outward)
        verts, faces, info = component_filter(verts, faces, min_faces=min_faces, keep=keep)
        if info["dropped_faces"]:
            log(f"{info['pieces']:,} separate pieces; kept {info['kept']:,} ({info['dropped_faces']:,} triangles of small pieces dropped)")
        else:
            log(f"{info['pieces']:,} separate piece{'s' if info['pieces'] != 1 else ''}")
        if not len(faces):
            raise SurfaceAborted("Every piece of the surface is smaller than the smallest piece to keep. Lower that number.")
        size = write_ply(out_ply, verts, faces, comment="made from a volume by Volume Gallery")
    finally:
        files.remove()
    return {"faces": int(len(faces)), "vertices": int(len(verts)), "bytes": size, **info,
            "inside_voxels": stats["inside_voxels"], "voxels": stats["voxels"]}


# ------------------------------------------------------------------------------------------------ estimate

def _scale_region(region: Optional[tuple], dims_from, dims_to) -> Optional[tuple]:
    """A region of one level in voxels of another (rounded outward)."""
    if region is None:
        return None
    out = []
    for axis in range(3):
        f = dims_to[axis] / dims_from[axis]
        lo, hi = region[2 * axis], region[2 * axis + 1]
        a = max(0, int(math.floor(lo * f)))
        b = min(dims_to[axis], max(a + 1, int(math.ceil(hi * f))))
        out += [a, b]
    return tuple(out)


def estimate(vol_dir: Path, level: int, lo: float, hi: Optional[float], *, sigma: float = 0.0, region: Optional[tuple] = None,
             within=None, close: bool = True, threads: int = 4) -> dict:
    """What a run at `level` would make, from a run of marching cubes over a coarse level (the finest one whose part of
    the volume has at most SAMPLE_VOXELS voxels; the level itself when it is small enough). The number of triangles grows
    with the area of the surface, by 4 per finer level; the time with the voxels. Returns {sample_level, fraction (of the
    voxels inside the range), faces, pieces, seconds, inside_volume (physical, in the unit cubed)}."""
    vol_dir = Path(vol_dir)
    meta = read_meta(vol_dir)
    plans = plan_levels(vol_dir, meta)
    target = next((p for p in plans if p["level"] == level), None)
    if target is None:
        raise SliceError(f"This volume has no level {level}")
    sample = target
    for p in plans:
        if p["level"] < level:
            continue
        r = _scale_region(region, target["dimensions"], p["dimensions"])
        n = math.prod((r[2 * i + 1] - r[2 * i]) for i in range(3)) if r else p["voxels"]
        sample = p
        if n <= SAMPLE_VOXELS:
            break
    s_region = _scale_region(region, target["dimensions"], sample["dimensions"])
    shrink = [target["dimensions"][i] / sample["dimensions"][i] for i in range(3)]
    s_sigma = sigma / (sum(shrink) / 3.0)              # (the same physical smoothing on the coarser grid)
    faces = [0]
    all_verts, all_faces = [], []

    def on_layer(verts, f, done, total):
        faces[0] += len(f)
        all_verts.append(verts)
        all_faces.append(f)

    t0 = time.perf_counter()
    stats = surface_layers(vol_dir, sample["level"], lo, hi, sigma=s_sigma, region=s_region, within=within, close=close, threads=threads,
                           on_layer=on_layer)
    seconds = time.perf_counter() - t0
    pieces = 0
    if all_faces:
        v = np.concatenate(all_verts)
        f = np.concatenate(all_faces).astype(np.int64)
        _v, _f, info = component_filter(v, f)
        pieces = info["pieces"]
    area = shrink[0] * shrink[1] + shrink[1] * shrink[2] + shrink[0] * shrink[2]
    vol_ratio = shrink[0] * shrink[1] * shrink[2]
    fraction = stats["inside_voxels"] / max(1, stats["voxels"])
    sx, sy, sz = level_spacing(meta, sample["level"])
    return {
        "sample_level": sample["level"], "fraction": fraction, "faces": int(faces[0] * area / 3.0),
        "pieces": pieces, "seconds": seconds * vol_ratio * 1.2 + faces[0] * area / 3.0 * 2e-6,
        "inside_volume": stats["inside_voxels"] * sx * sy * sz,
    }
