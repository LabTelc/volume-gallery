"""A filtered copy of a volume: the Filter layout's chain applied to every slice, saved as a new volume.

    plan_levels(meta, ...)   what each level of the pyramid would cost (size of the new volume, scratch space)
    run_filter(...)          reads level L slab by slab, filters the slices (XY planes, several at a time), writes the
                             filtered level to a raw file on the processing disk and packs that as a new volume
                             (helpers/volume.py decompose_tiff_stack, the same packer an upload goes through)

The new volume's level 0 is the chosen level of the source (so its voxels are 2^L times larger and its dimensions
smaller); its own pyramid is built from that. The filtered copy is stored in the data type of the source, rounded
and clipped. Memory: a brick layer of the source (64 slices) plus, for a slab source, the next one, plus the working
images of each thread.
"""
import gc
import json
import math
import os
import shutil
import threading
import time
from concurrent.futures import ThreadPoolExecutor, wait
from pathlib import Path
from typing import Callable, Dict, List, Optional

import numpy as np

from . import slice_filters as sf
from .slices import SliceError, VolumeSlicesKiln, file_in
from .tiff_export import _levels, level_spacing, read_meta
from .volume import decompose_tiff_stack

BRICK = 64
# What a pyramid costs beyond its voxel data: per brick an entry of the index and of the sub-index (bytes, rounded up).
_INDEX_BYTES_PER_BRICK = 640
_FIXED_OVERHEAD = 256 * 1024
# The raw file of the filtered level and the next-level files of the packer (an eighth, a sixty-fourth ... of it).
SCRATCH_FACTOR = 1.2


class FilterAborted(Exception):
    """Raised by the guard of a run to stop it (out of space, over its budget); the message is shown to the person."""


def _itemsize(meta: dict) -> int:
    return np.dtype(meta.get("format", "uint8")).itemsize


def plan_levels(vol_dir: Path, meta: Optional[dict] = None, size_factor: float = 1.5) -> List[dict]:
    """For every level: dimensions, voxel size, `estimated_bytes` of the new volume on the data disk and
    `scratch_bytes` on the processing disk. The data estimate is the compressed size of this and all coarser levels of
    the source times `size_factor` (the filtered voxels may compress worse), plus the indexes, and never more than
    the raw voxels of the pyramid. It is made without reading the data (file sizes only)."""
    meta = meta or read_meta(vol_dir)
    itemsize = _itemsize(meta)
    levels = _levels(meta)
    stored = []
    for lv in levels:
        name = lv.get("binFile") or f"lod{lv['lod']}.bin"
        try:
            stored.append(os.stat(file_in(vol_dir, name)).st_size)
        except (OSError, SliceError):
            stored.append(0)
    out = []
    for i, lv in enumerate(levels):
        w, h, d = (int(v) for v in lv["dimensions"])
        raw = w * h * d * itemsize
        tail = range(i, len(levels))
        compressed = sum(stored[j] for j in tail)
        bricks = sum(math.prod(math.ceil(int(c) / BRICK) for c in levels[j]["dimensions"]) for j in tail)
        raw_pyramid = sum(math.prod(int(c) for c in levels[j]["dimensions"]) * itemsize for j in tail)
        estimate = int(min(compressed * size_factor, raw_pyramid * 1.1) + bricks * _INDEX_BYTES_PER_BRICK + _FIXED_OVERHEAD)
        out.append({
            "level": lv["lod"], "dimensions": [w, h, d], "voxel_size": level_spacing(meta, lv["lod"]),
            "estimated_bytes": estimate, "scratch_bytes": int(raw * SCRATCH_FACTOR), "raw_bytes": raw,
        })
    return out


def _dir_bytes(path: Path) -> int:
    total = 0
    for root, _dirs, files in os.walk(path):
        for name in files:
            try:
                total += os.lstat(os.path.join(root, name)).st_size
            except OSError:
                pass
    return total


class _Layers:
    """The source's brick layers along Z, read one after the other, with the `half` slices before and after the one being
    done (for a slab). Reading layer k+1 ahead is what gives a slab its trailing slices."""

    def __init__(self, vs: VolumeSlicesKiln, pool: ThreadPoolExecutor, half: int):
        self.vs, self.pool, self.half = vs, pool, half
        self.w, self.h, self.d = vs.dims["x"], vs.dims["y"], vs.dims["z"]
        self.dtype = np.dtype(vs.source_dtype)
        self.layers = vs.bricks["z"]
        self._tail: Optional[np.ndarray] = None  # the last `half` slices of the layer before

    def read(self, bz: int) -> np.ndarray:
        z0 = bz * BRICK
        z1 = min(self.d, z0 + BRICK)
        slab = np.zeros((z1 - z0, self.h, self.w), dtype=self.dtype)  # empty bricks stay zero

        def fill(coord):
            bx, by = coord
            core = self.vs.read_brick_core(bx, by, bz)
            if core is None:
                return
            y0, x0 = by * BRICK, bx * BRICK
            y1, x1 = min(self.h, y0 + BRICK), min(self.w, x0 + BRICK)
            slab[:, y0:y1, x0:x1] = core[: z1 - z0, : y1 - y0, : x1 - x0]

        list(self.pool.map(fill, ((bx, by) for by in range(self.vs.bricks["y"]) for bx in range(self.vs.bricks["x"]))))
        return slab


def clean_region(region: Optional[dict], dims) -> tuple:
    """(x0, x1, y0, y1, z0, z1): the part of a level that is filtered, half-open, in voxels of that level. `region` is a dict with any of
    those keys (a missing one is the whole extent); numbers are clamped to the volume. ValueError when nothing is left."""
    w, h, d = (int(v) for v in dims)
    region = region or {}
    out = []
    for lo_key, hi_key, n in (("x0", "x1", w), ("y0", "y1", h), ("z0", "z1", d)):
        try:
            lo = int(region.get(lo_key, 0) or 0)
            hi = int(region.get(hi_key, n) if region.get(hi_key) is not None else n)
        except (TypeError, ValueError):
            raise ValueError("The region must be whole numbers")
        lo, hi = max(0, min(n, lo)), max(0, min(n, hi))
        if hi <= lo:
            raise ValueError("The region is empty")
        out += [lo, hi]
    return tuple(out)


def region_fraction(region: tuple, dims) -> float:
    x0, x1, y0, y1, z0, z1 = region
    w, h, d = dims
    return ((x1 - x0) * (y1 - y0) * (z1 - z0)) / float(w * h * d)


class _PlaneFilter:
    """The chain on one slice: what a worker thread does (and what estimate_seconds times)."""

    def __init__(self, chain: dict, tpv: float, window: dict, data_max: float):
        self.chain, self.tpv, self.window, self.data_max = chain, tpv, window, data_max
        used = {it["id"] for it in sf.active_items(chain)}
        self.need_noise = bool(used & {"nlm", "diffusion", "tv", "rl", "rltv"})
        self.need_range = "clahe" in used

    def __call__(self, base: np.ndarray, center: np.ndarray) -> np.ndarray:
        ctx = {
            "texelsPerVoxel": self.tpv, "windowWidth": float(self.window["width"]), "windowCenter": float(self.window["center"]),
            "ringAvailable": True, "dataRange": [0.0, self.data_max],
        }
        if self.need_range:
            ctx["planeRange"] = sf.percentile_range(center)
        if self.need_noise:
            ctx["sigmaNoise"] = sf.noise_sigma(center)
            ctx["extent"] = sf.plane_extent(center)
        return sf.apply_steps(base, sf.resolve_chain(self.chain, ctx))


def _setup(vol_dir: Path, level: int, chain: dict, window: Optional[dict]):
    meta = read_meta(vol_dir)
    vs = VolumeSlicesKiln(vol_dir, level)
    dtype = np.dtype(vs.source_dtype)
    if dtype not in (np.dtype(np.uint8), np.dtype(np.uint16)):
        raise SliceError(f"Unsupported data type {dtype}")
    data_max = float(np.iinfo(dtype).max)
    tpv = min(level_spacing(meta, 0)) / min(level_spacing(meta, level))  # sizes in the chain are in finest voxels
    window = window or {"center": data_max / 2, "width": data_max}
    return meta, vs, dtype, _PlaneFilter(chain, tpv, window, data_max)


#: What packing costs per byte of raw voxels and thread (compression and the index), measured roughly; only used to estimate.
_PACK_BYTES_PER_SECOND = 60e6
_SAMPLE_PIXELS = 1024 * 1024


def estimate_seconds(vol_dir: Path, level: int, chain: dict, *, window: Optional[dict] = None, region: Optional[tuple] = None,
                     threads: int = 4) -> Dict[str, float]:
    """How long a copy would take on this machine, found by filtering one sample: the middle slice of the region, or a central
    piece of it of about one megapixel (scaled up by area), on one thread. Reads a few bricks, so it takes about a second or
    two. Returns {slices, seconds_per_slice, filter_seconds, pack_seconds, seconds}. The real run uses several threads and
    scipy releases the GIL, so this is on the pessimistic side."""
    vol_dir = Path(vol_dir)
    meta, vs, dtype, plane = _setup(vol_dir, level, chain, window)
    w, h, d = vs.dims["x"], vs.dims["y"], vs.dims["z"]
    x0, x1, y0, y1, z0, z1 = region or (0, w, 0, h, 0, d)
    rd = z1 - z0
    side = int(math.sqrt(_SAMPLE_PIXELS))
    cw, ch = min(w, side), min(h, side)
    cx0, cy0 = max(0, (w - cw) // 2), max(0, (h - ch) // 2)
    zmid = z0 + rd // 2
    bz, thickness, half = zmid // BRICK, chain["source"]["thickness"], sf.slab_half(chain)
    piece = np.zeros((min(BRICK, d - bz * BRICK), ch, cw), dtype=dtype)
    for by in range(cy0 // BRICK, (cy0 + ch - 1) // BRICK + 1):
        for bx in range(cx0 // BRICK, (cx0 + cw - 1) // BRICK + 1):
            core = vs.read_brick_core(bx, by, bz)
            if core is None:
                continue
            ys, xs = max(cy0, by * BRICK), max(cx0, bx * BRICK)
            ye, xe = min(cy0 + ch, by * BRICK + core.shape[1]), min(cx0 + cw, bx * BRICK + core.shape[2])
            piece[:, ys - cy0:ye - cy0, xs - cx0:xe - cx0] = core[:piece.shape[0], ys - by * BRICK:ye - by * BRICK, xs - bx * BRICK:xe - bx * BRICK]
    k = min(piece.shape[0] - 1, zmid - bz * BRICK)
    center = piece[k]
    if thickness > 1:
        lo, hi = max(0, k - half), min(piece.shape[0], k + half + 1)
        base = sf.slab_combine(piece[lo:hi], chain["source"]["mode"]).astype(np.float32)
    else:
        base = center.astype(np.float32)
    started = time.perf_counter()
    plane(base, center)
    per_slice = (time.perf_counter() - started) * (w * h) / float(cw * ch)
    workers = max(1, min(threads, os.cpu_count() or 1))
    filter_seconds = per_slice * rd / workers
    pack_seconds = (x1 - x0) * (y1 - y0) * rd * dtype.itemsize / (_PACK_BYTES_PER_SECOND * min(4, workers))
    return {"slices": rd, "seconds_per_slice": per_slice, "filter_seconds": filter_seconds, "pack_seconds": pack_seconds,
            "seconds": filter_seconds + pack_seconds}


def run_filter(
    vol_dir: Path,
    level: int,
    chain: dict,
    *,
    out_dir: Path,
    scratch_dir: Path,
    window: Optional[dict] = None,
    region: Optional[tuple] = None,
    threads: int = 4,
    progress: Optional[Callable[[int, int], None]] = None,
    guard: Optional[Callable[[], None]] = None,
    log: Optional[Callable[[str], None]] = None,
) -> Dict[str, object]:
    """Filters level `level` of the volume in `vol_dir` with `chain` (a clean_chain() result) and writes the new
    volume to `out_dir`. `window` ({center, width}): the window of the screen the chain was tuned in (its strengths are
    relative to it); default is the whole range of the data type. `region` (clean_region()): only these slices and this
    part of each slice are written; every slice is still filtered whole, so what depends on the whole slice (the noise, CLAHE's
    range, ring and stripe profiles, the background of Flatten) is what it is in the full volume. `progress(done, total)`
    counts slices of the filtering first and then the packing, in all 2 x slices; it and `guard()` are called every second
    or two (also while a layer is being filtered, so a stop or a full disk is noticed within a slice or so) and may raise to
    stop the run. Everything the run wrote to `scratch_dir` is deleted at the end. Raises SliceError for an unreadable
    source and ChainError for an unusable chain."""
    log = log or (lambda _m: None)
    guard = guard or (lambda: None)
    progress = progress or (lambda _a, _b: None)
    vol_dir, out_dir, scratch_dir = Path(vol_dir), Path(out_dir), Path(scratch_dir)
    meta, vs, dtype, plane = _setup(vol_dir, level, chain, window)
    w, h, d = vs.dims["x"], vs.dims["y"], vs.dims["z"]
    x0, x1, y0, y1, z0, z1 = region or (0, w, 0, h, 0, d)
    rw, rh, rd = x1 - x0, y1 - y0, z1 - z0
    half = sf.slab_half(chain)
    mode = chain["source"]["mode"]
    thickness = chain["source"]["thickness"]

    scratch_dir.mkdir(parents=True, exist_ok=True)
    raw_path = scratch_dir / "filtered.npy"
    out = np.lib.format.open_memmap(raw_path, mode="w+", dtype=dtype, shape=(rd, rh, rw))
    total = 2 * rd
    spacing = tuple(level_spacing(meta, level))
    abort = threading.Event()
    finished = [0]
    lock = threading.Lock()
    try:
        with ThreadPoolExecutor(max_workers=max(1, threads)) as io_pool, ThreadPoolExecutor(max_workers=max(1, threads)) as work:
            layers = _Layers(vs, io_pool, half)
            count = layers.layers
            first, last = z0 // BRICK, (z1 - 1) // BRICK
            ahead = half > 0  # a slab needs the first slices of the next layer, so that one is read before this is done
            head: Optional[np.ndarray] = layers.read(first - 1)[-half:].copy() if half and first > 0 else None
            cur = layers.read(first)
            nxt = layers.read(first + 1) if ahead and first + 1 < count else None
            for bz in range(first, last + 1):
                base_z, n = bz * BRICK, cur.shape[0]
                tail = nxt[:half] if nxt is not None else None
                parts = [p for p in (head, cur, tail) if p is not None]
                block = np.concatenate(parts, axis=0) if len(parts) > 1 else cur
                offset = base_z - (head.shape[0] if head is not None else 0)

                def one(z: int, block=block, offset=offset) -> None:
                    if abort.is_set():
                        return
                    center = block[z - offset]
                    if thickness > 1:
                        idx = sf.slab_indices(z, d, thickness)
                        base = sf.slab_combine(block[[i - offset for i in idx]], mode).astype(np.float32)
                    else:
                        base = center.astype(np.float32)
                    out[z - z0] = sf.to_dtype(plane(base, center)[y0:y1, x0:x1], dtype)
                    with lock:
                        finished[0] += 1

                futures = [work.submit(one, z) for z in range(max(z0, base_z), min(z1, base_z + n))]
                try:
                    while True:
                        done_now, pending = wait(futures, timeout=1.5, return_when="FIRST_EXCEPTION")
                        for f in done_now:
                            f.result()      # a failed slice stops the run
                        progress(finished[0], total)
                        guard()
                        if not pending:
                            break
                except BaseException:
                    abort.set()
                    for f in futures:
                        f.cancel()
                    raise
                head = cur[-half:].copy() if half else None
                if bz + 1 <= last:
                    cur = nxt if ahead else layers.read(bz + 1)
                    nxt = layers.read(bz + 2) if ahead and bz + 2 < count else None
        out.flush()
        out = None
        log(f"Filtered {rd} slices; packing the new volume")

        state = {"lod": 0}

        def pack_log(message: str) -> None:
            guard()
            text = message.strip()
            if text.startswith("Processing & Packing LOD"):
                state["lod"] = int(text.split("LOD")[1].split()[0])
                return
            if text.startswith("Packed "):
                try:
                    a, b = text.split()[1].split("/")
                    frac = min(1.0, int(a) / max(1, int(b)))
                except ValueError:
                    return
                # the first level is most of the work; each level after it adds half of what is left of the rest
                share = 0.85 * frac if state["lod"] == 0 else 0.85 + 0.15 * (1 - 2.0 ** -state["lod"])
                progress(rd + int(rd * min(0.99, share)), total)

        source = np.load(raw_path, mmap_mode="r")
        max_lod = decompose_tiff_stack(
            scratch_dir, out_dir, spacing=spacing, brick_size=BRICK, workers=max(1, threads), log=pack_log, source=source,
            scratch_dir=scratch_dir,
        )
        source = None
    finally:
        out = source = None  # (a memory-mapped file cannot be deleted on Windows while it is mapped)
        gc.collect()
        shutil.rmtree(scratch_dir, ignore_errors=True)

    # what the packer does not know: the unit of the source's voxel size
    new_json = out_dir / "volume.json"
    new_meta = json.loads(new_json.read_text(encoding="utf-8"))
    if meta.get("unit"):
        new_meta["unit"] = meta["unit"]
        new_json.write_text(json.dumps(new_meta, indent=2), encoding="utf-8")
    progress(total, total)
    return {"max_lod": max_lod, "dimensions": [rw, rh, rd], "levels": len(new_meta.get("levels", [])), "bytes": _dir_bytes(out_dir),
            "voxel_size": list(spacing)}
