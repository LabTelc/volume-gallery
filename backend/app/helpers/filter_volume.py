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
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Callable, Dict, List, Optional

import numpy as np

from . import slice_filters as sf
from .slices import SliceError, VolumeSlicesKiln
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
            stored.append(os.stat(Path(vol_dir) / name).st_size)
        except OSError:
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


def run_filter(
    vol_dir: Path,
    level: int,
    chain: dict,
    *,
    out_dir: Path,
    scratch_dir: Path,
    window: Optional[dict] = None,
    threads: int = 4,
    progress: Optional[Callable[[int, int], None]] = None,
    guard: Optional[Callable[[], None]] = None,
    log: Optional[Callable[[str], None]] = None,
) -> Dict[str, object]:
    """Filters level `level` of the volume in `vol_dir` with `chain` (a clean_chain() result) and writes the new
    volume to `out_dir`. `window` ({center, width}): the window of the screen the chain was tuned in (its strengths are
    relative to it); default is the whole range of the data type. `progress(done, total)` counts slices of the
    filtering first and then the packing, in all 2 x slices. `guard()` is called now and then and may raise to stop
    the run. Everything the run wrote to `scratch_dir` is deleted at the end. Raises SliceError for an unreadable
    source and ChainError for an unusable chain."""
    log = log or (lambda _m: None)
    guard = guard or (lambda: None)
    vol_dir, out_dir, scratch_dir = Path(vol_dir), Path(out_dir), Path(scratch_dir)
    meta = read_meta(vol_dir)
    vs = VolumeSlicesKiln(vol_dir, level)
    w, h, d = vs.dims["x"], vs.dims["y"], vs.dims["z"]
    dtype = np.dtype(vs.source_dtype)
    if dtype not in (np.dtype(np.uint8), np.dtype(np.uint16)):
        raise SliceError(f"Unsupported data type {dtype}")
    data_max = float(np.iinfo(dtype).max)
    sp0, spl = level_spacing(meta, 0), level_spacing(meta, level)
    # texels (voxels of this level) per voxel of the finest level: sizes in the chain are in finest voxels
    tpv = min(sp0) / min(spl)
    if window is None:
        window = {"center": data_max / 2, "width": data_max}
    used = {it["id"] for it in sf.active_items(chain)}
    need_noise = bool(used & {"nlm", "diffusion", "tv", "rl", "rltv"})
    need_range = "clahe" in used
    half = sf.slab_half(chain)
    mode = chain["source"]["mode"]
    thickness = chain["source"]["thickness"]

    scratch_dir.mkdir(parents=True, exist_ok=True)
    raw_path = scratch_dir / "filtered.npy"
    out = np.lib.format.open_memmap(raw_path, mode="w+", dtype=dtype, shape=(d, h, w))
    total = 2 * d
    spacing = tuple(level_spacing(meta, level))
    try:
        with ThreadPoolExecutor(max_workers=max(1, threads)) as io_pool, ThreadPoolExecutor(max_workers=max(1, threads)) as work:
            layers = _Layers(vs, io_pool, half)
            count = layers.layers
            ahead = half > 0  # a slab needs the first slices of the next layer, so that one is read before this is done
            cur = layers.read(0)
            nxt = layers.read(1) if ahead and count > 1 else None
            head: Optional[np.ndarray] = None  # the last `half` slices of the layer before
            done = 0
            for bz in range(count):
                z0, n = bz * BRICK, cur.shape[0]
                tail = nxt[:half] if nxt is not None else None
                parts = [p for p in (head, cur, tail) if p is not None]
                block = np.concatenate(parts, axis=0) if len(parts) > 1 else cur
                offset = z0 - (head.shape[0] if head is not None else 0)

                def one(k: int, block=block, offset=offset, z0=z0) -> None:
                    z = z0 + k
                    center = block[z - offset]
                    if thickness > 1:
                        idx = sf.slab_indices(z, d, thickness)
                        base = sf.slab_combine(block[[i - offset for i in idx]], mode).astype(np.float32)
                    else:
                        base = center.astype(np.float32)
                    ctx = {
                        "texelsPerVoxel": tpv, "windowWidth": float(window["width"]), "windowCenter": float(window["center"]),
                        "ringAvailable": True, "dataRange": [0.0, data_max],
                    }
                    if need_range:
                        ctx["planeRange"] = sf.percentile_range(center)
                    if need_noise:
                        ctx["sigmaNoise"] = sf.noise_sigma(center)
                        ctx["extent"] = sf.plane_extent(center)
                    out[z] = sf.to_dtype(sf.apply_steps(base, sf.resolve_chain(chain, ctx)), dtype)

                list(work.map(one, range(n)))
                done += n
                if progress:
                    progress(done, total)
                guard()
                head = cur[-half:].copy() if half else None
                if bz + 1 < count:
                    cur = nxt if ahead else layers.read(bz + 1)
                    nxt = layers.read(bz + 2) if ahead and bz + 2 < count else None
        out.flush()
        out = None
        log(f"Filtered {d} slices; packing the new volume")

        state = {"lod": 0}

        def pack_log(message: str) -> None:
            guard()
            text = message.strip()
            if text.startswith("Processing & Packing LOD"):
                state["lod"] = int(text.split("LOD")[1].split()[0])
                return
            if text.startswith("Packed ") and progress:
                try:
                    a, b = text.split()[1].split("/")
                    frac = min(1.0, int(a) / max(1, int(b)))
                except ValueError:
                    return
                # the first level is most of the work; each level after it adds half of what is left of the rest
                share = 0.85 * frac if state["lod"] == 0 else 0.85 + 0.15 * (1 - 2.0 ** -state["lod"])
                progress(d + int(d * min(0.99, share)), total)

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
    if progress:
        progress(total, total)
    return {"max_lod": max_lod, "dimensions": [w, h, d], "levels": len(new_meta.get("levels", [])), "bytes": _dir_bytes(out_dir), "voxel_size": list(spacing)}
