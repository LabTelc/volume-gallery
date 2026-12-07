"""The Filter layout's filter chain, done on the server: one 2D slice in, one 2D slice out.

The browser shows a filtered copy of the slice on the screen (frontend/js/slice/filter-*.js) and never changes the
volume. "Create dataset" (routers/processing.py, helpers/filter_volume.py) applies the same chain to every slice of a
volume and saves the result as a new volume. So that the new volume is what the person saw while tuning the chain,
this module is a port of the browser's CPU reference filters, step by step:

    clean_chain(raw)            validates a chain sent by a client: only known filters, every parameter brought into
                                its range exactly as the Filter panel does (js/slice/filter-chain.js coerceParam)
    resolve_chain(chain, ctx)   turns the parameters (sizes in finest voxels, strengths relative to the window) into
                                what a filter works with on this slice (sizes in texels, strengths in data units)
    apply_steps(image, steps)   runs the steps in order on a float image

The list of filters and their parameter ranges is read from filter_registry.json, which is generated from the
browser's own list (frontend/tests/gen-filter-fixtures.mjs). backend/tests/fixtures/filter_golden.json holds what the
browser's references compute for a test image; tests/test_slice_filters.py checks this module against it, so a
difference between the two implementations is found by the tests, not by a person comparing pictures.

Everything here is 2D: the slices are taken along Z (XY planes), the way the volume is stored and the only
orientation in which ring suppression makes sense. Filters work in float32 (the tests in float64); edges are clamped
like in the browser ("nearest").
"""
import json
import math
from pathlib import Path
from typing import Dict, List, Optional, Sequence

import numpy as np
from scipy import ndimage

REGISTRY_PATH = Path(__file__).with_name("filter_registry.json")
REGISTRY: dict = json.loads(REGISTRY_PATH.read_text(encoding="utf-8"))
FILTERS: Dict[str, dict] = {f["id"]: f for f in REGISTRY["filters"]}
SOURCE_PARAMS: List[dict] = REGISTRY["source"]["params"]
MIN_SIGMA_TEXELS: float = REGISTRY["minSigmaTexels"]
MAX_KERNEL_RADIUS: int = REGISTRY["maxKernelRadius"]
CLAHE_TILES: Dict[str, int] = REGISTRY["claheTiles"]
SLAB_MEDIAN_MAX: int = REGISTRY["slabMedianMax"]
MAX_CHAIN_ITEMS = 24

#: Filters that cost a lot per slice: the page asks for a confirmation before a whole volume is done with them.
HEAVY_IDS = frozenset(f["id"] for f in REGISTRY["filters"] if f["heavy"])


class ChainError(ValueError):
    """A chain that cannot be used; the message is shown to the person."""


def _js_round(x: float) -> int:
    """Math.round: halves go up."""
    return int(math.floor(x + 0.5))


def _round6(v):
    return float(f"{v:.6g}") if isinstance(v, float) else v


def _clamp(v, lo, hi):
    return min(hi, max(lo, v))


# ------------------------------------------------------------------------------------------------ the chain

def _coerce(param: dict, value):
    """js/slice/filter-chain.js coerceParam: a value brought into its parameter's schema; None when unusable."""
    if param.get("type") == "bool":
        if value is True or value in ("true", 1, "1") and not isinstance(value, bool):
            return True
        if value is False or value in ("false", 0, "0") and not isinstance(value, bool):
            return False
        return None
    options = param.get("options")
    if options and isinstance(param["default"], str):
        return value if isinstance(value, str) and value in options else None
    if isinstance(value, bool) or not isinstance(value, (int, float, str)):
        return None
    try:
        v = float(value)
    except ValueError:
        return None
    if not math.isfinite(v):
        return None
    if options:  # a choice of numbers: the nearest one (the first of two equally near)
        best = options[0]
        for o in options:
            if abs(o - v) < abs(best - v):
                best = o
        return best
    c = _clamp(v, param["min"], param["max"])
    if param.get("odd"):
        return _clamp(2 * _js_round((c - 1) / 2) + 1, param["min"], param["max"])
    return c


def _params(schema: Sequence[dict], given) -> dict:
    out = {p["key"]: p["default"] for p in schema}
    if isinstance(given, dict):
        by_key = {p["key"]: p for p in schema}
        for key, value in given.items():
            p = by_key.get(key)
            if p is None:
                continue
            v = _coerce(p, value)
            if v is not None:
                out[key] = v
    return out


def clean_chain(raw) -> dict:
    """A chain as a client sends it ({v, items: [{id, enabled, params}], source: {thickness, mode}}) brought into the
    shape the filters need: {items: [{id, enabled, params}], source: {thickness, mode}}. Every parameter is
    coerced into its range; one that is missing keeps its default. Raises ChainError for what cannot be a chain."""
    if not isinstance(raw, dict) or not isinstance(raw.get("items"), list):
        raise ChainError("The filter chain is missing")
    if len(raw["items"]) > MAX_CHAIN_ITEMS:
        raise ChainError(f"A chain may have at most {MAX_CHAIN_ITEMS} filters")
    items = []
    for entry in raw["items"]:
        fid = entry.get("id") if isinstance(entry, dict) else None
        if fid not in FILTERS:
            raise ChainError(f"Unknown filter: {str(fid)[:40]!r}")
        items.append({"id": fid, "enabled": entry.get("enabled") is not False, "params": _params(FILTERS[fid]["params"], entry.get("params"))})
    source = _params(SOURCE_PARAMS, raw.get("source"))
    if source["mode"] == "median" and source["thickness"] > SLAB_MEDIAN_MAX:
        source["thickness"] = SLAB_MEDIAN_MAX
    return {"items": items, "source": source}


def active_items(chain: dict) -> List[dict]:
    return [it for it in chain["items"] if it["enabled"]]


def describe(chain: dict) -> List[str]:
    """The names of what a chain does, in order (the enabled filters, and the slab): they name the new dataset."""
    names = [it["id"] for it in active_items(chain)]
    if chain["source"]["thickness"] > 1:
        names.insert(0, "slab")
    return names


def slab_half(chain: dict) -> int:
    """How many slices on each side of a slice the chain reads (0: the slice alone)."""
    return chain["source"]["thickness"] // 2 if chain["source"]["thickness"] > 1 else 0


def has_effect(chain: dict, ctx: Optional[dict] = None) -> bool:
    """Whether the chain would change anything (a chain of neutral filters, or none, makes a copy)."""
    probe = dict(ctx or {})
    probe.setdefault("texelsPerVoxel", 1.0)
<<<<<<< HEAD
    probe.setdefault("planeRange", {"lo": 0.0, "hi": 1.0})  # (CLAHE has a step only where a slice has a range)
=======
>>>>>>> 395834abdf3b0673f68fbddd3d6b2cfa59fe664c
    return bool(resolve_chain(chain, probe)) or chain["source"]["thickness"] > 1


def resolve_chain(chain: dict, ctx: dict) -> List[dict]:
    """js/slice/filter-chain.js resolveChain. `ctx`: texelsPerVoxel, windowWidth, windowCenter, planeRange
    ({lo, hi} | None), ringAvailable, sigmaNoise, extent ({min, max}), dataRange ([lo, hi] | None)."""
    tpv = ctx.get("texelsPerVoxel", 1.0)
    ww = ctx.get("windowWidth", 1.0)
    wc = ctx.get("windowCenter", 0.0)
    plane_range = ctx.get("planeRange")
    ring_ok = ctx.get("ringAvailable", True)
    extent = ctx.get("extent") or {"min": 0.0, "max": 1.0}
    data_range = ctx.get("dataRange")
    noise = max(ctx.get("sigmaNoise", 1.0), 1e-6 * max(extent["max"] - extent["min"], 1))
    steps: List[dict] = []
    for uid, it in enumerate(chain["items"], 1):
        if not it["enabled"]:
            continue
        p, fid = it["params"], it["id"]
        if fid == "median":
            radius = _clamp(_js_round(((p["size"] - 1) / 2) * tpv), 0, 3)
            if radius > 0:
                steps.append({"id": "median", "radius": radius})
        elif fid == "gaussian":
            sigma = p["sigma"] * tpv
            if sigma >= MIN_SIGMA_TEXELS:
                steps.append({"id": "gaussian", "sigma": _round6(min(sigma, MAX_KERNEL_RADIUS / 3))})
        elif fid == "sharpen":
            if p["strength"] != 0:
                steps.append({"id": "sharpen", "strength": _round6(float(p["strength"]))})
        elif fid == "unsharp":
            sigma = p["sigma"] * tpv
            if p["amount"] != 0 and sigma >= MIN_SIGMA_TEXELS:
                steps.append({"id": "unsharp", "amount": _round6(float(p["amount"])), "sigma": _round6(min(sigma, MAX_KERNEL_RADIUS / 3)),
                              "threshold": _round6(float((p["threshold"] / 100) * ww))})
        elif fid == "flatten":
            if p["method"] == "ball":
                steps.append({"id": "rollingball", "radius": _round6(float(max(p["ball"] * tpv, 1))), "mode": p["mode"]})
            else:
                steps.append({"id": "flatten", "sigma": _round6(float(max(p["radius"] * tpv, 1))), "mode": p["mode"]})
        elif fid == "bilateral":
            s = p["strength"] / 100
            if not p["advanced"] and s == 0:
                continue
            radius = p["radius"] if p["advanced"] else _js_round(1 + 5 * s)
            pct = p["range"] if p["advanced"] else 2 + 28 * s
            steps.append({"id": "bilateral", "radius": int(radius), "sigmaSpace": radius / 2,
                          "sigmaRange": _round6(float(max((pct / 100) * ww, 1e-6)))})
        elif fid == "guided":
            steps.append({"id": "guided", "radius": max(1, _js_round(p["radius"] * tpv)),
                          "eps": _round6(float(max(((p["eps"] / 100) * ww) ** 2, 1e-12))), "shift": _round6(float(wc))})
        elif fid == "clahe":
            if plane_range and plane_range["hi"] > plane_range["lo"]:
                steps.append({"id": "clahe", "clip": _round6(float(p["clip"])), "tiles": CLAHE_TILES.get(p["tiles"], 8),
                              "lo": _round6(float(plane_range["lo"])), "hi": _round6(float(plane_range["hi"]))})
        elif fid == "multiscale":
            if p["fine"] != 1 or p["medium"] != 1 or p["coarse"] != 1:
                steps.append({"id": "multiscale", "fine": _round6(float(p["fine"])), "medium": _round6(float(p["medium"])),
                              "coarse": _round6(float(p["coarse"])), "s1": _round6(1 * tpv), "s2": _round6(3 * tpv), "s3": _round6(8 * tpv)})
        elif fid == "ring":
            if ring_ok and p["strength"] != 0:
                steps.append({"id": "ring", "strength": _round6(float(p["strength"])), "smooth": int(p["smooth"]), "cx": _round6(float(p["cx"])),
                              "cy": _round6(float(p["cy"]))})
        elif fid == "destripe":
            if p["strength"] != 0:
                steps.append({"id": "destripe", "rows": p["direction"] == "rows", "width": int(p["width"]), "strength": _round6(float(p["strength"]))})
        elif fid == "vancittert":
            lo, hi = data_range if data_range else (-3.4e38, 3.4e38)
            steps.append({"id": "vancittert", "sigma": _round6(float(max(p["sigma"] * tpv, MIN_SIGMA_TEXELS))), "iterations": int(p["iterations"]),
                          "lo": lo, "hi": hi})
        elif fid == "nlm":
            steps.append({"id": "nlm", "heavy": True, "uid": uid, "patch": int(p["patch"]), "search": int(p["search"]),
                          "strength": _round6(float(p["strength"])), "sigma": _round6(float(noise))})
        elif fid == "diffusion":
            steps.append({"id": "diffusion", "heavy": True, "uid": uid, "iterations": int(p["iterations"]), "kappa": _round6(float(p["threshold"] * noise))})
        elif fid == "tv":
            steps.append({"id": "tv", "heavy": True, "uid": uid, "iterations": int(p["iterations"]), "lambda": _round6(float(p["strength"] * noise))})
        elif fid in ("rl", "rltv"):
            rng = max(extent["max"] - extent["min"], 1e-6)
            steps.append({"id": "rl", "heavy": True, "uid": uid, "sigma": _round6(float(max(p["sigma"] * tpv, MIN_SIGMA_TEXELS))),
                          "iterations": int(p["iterations"]), "eps": _round6(float(1e-6 * rng)),
                          "shift": _round6(float(-extent["min"] if extent["min"] < 0 else 0)),
                          "lambda": _round6(float(p["lambda"])) if fid == "rltv" else 0})
    return steps


# ------------------------------------------------------------------------------------------- the statistics

def noise_sigma(img: np.ndarray) -> float:
    """Immerkaer's estimate of a slice's noise on every second pixel of each row and column (see noiseSigma in
    js/slice/filter-heavy-kernels.js): sqrt(pi / 2) / (6 n) * sum |I * N|. 0 for an image too small to tell."""
    d = np.asarray(img, dtype=np.float64)[::2, ::2]
    if d.shape[0] < 3 or d.shape[1] < 3:
        return 0.0
    v = (d[:-2, :-2] - 2 * d[:-2, 1:-1] + d[:-2, 2:] - 2 * d[1:-1, :-2] + 4 * d[1:-1, 1:-1] - 2 * d[1:-1, 2:]
         + d[2:, :-2] - 2 * d[2:, 1:-1] + d[2:, 2:])
    return float(math.sqrt(math.pi / 2) / (6 * v.size) * np.abs(v).sum())


def plane_extent(img: np.ndarray) -> dict:
    finite = img[np.isfinite(img)] if img.dtype.kind == "f" else img
    if finite.size == 0:
        return {"min": 0.0, "max": 0.0}
    return {"min": float(finite.min()), "max": float(finite.max())}


def percentile_range(img: np.ndarray, lo: float = 0.5, hi: float = 99.5) -> Optional[dict]:
    """The slice's lo / hi percentiles as {lo, hi} (percentileWindow in js/slice/filter-kernels.js, for the integer
    data types a volume has: one histogram bin per value)."""
    if img.dtype not in (np.uint8, np.uint16):
        raise ValueError("percentile_range is for uint8 and uint16 slices")
    bins = 256 if img.dtype == np.uint8 else 65536
    hist = np.bincount(img.ravel(), minlength=bins)
    n = int(hist.sum())
    if n == 0:
        return None
    cum = np.cumsum(hist)

    def find(p: float) -> int:
        want = _clamp(p, 0, 100) / 100 * n
        hit = np.nonzero((cum >= want) & (cum > 0))[0]
        return int(hit[0]) if hit.size else bins - 1

    a, z = find(lo), find(hi)
    if z - a <= 0:
        center, width = float(a), 1.0
    else:
        center, width = (a + z) / 2, float(z - a)
    return {"lo": center - width / 2, "hi": center + width / 2}


# ----------------------------------------------------------------------------------------------- the filters

def gaussian_kernel(sigma: float) -> np.ndarray:
    """The whole (symmetric) kernel of gaussianKernel() in js/slice/filter-kernels.js."""
    if not sigma > 0:
        return np.array([1.0])
    r = max(1, min(MAX_KERNEL_RADIUS, int(math.ceil(3 * sigma))))
    k = np.arange(r + 1, dtype=np.float64)
    w = np.exp(-(k * k) / (2 * sigma * sigma))
    total = w[0] + 2 * w[1:].sum()
    w /= total
    return np.concatenate([w[:0:-1], w])


def gaussian(img: np.ndarray, sigma: float) -> np.ndarray:
    k = gaussian_kernel(sigma).astype(img.dtype)
    if k.size == 1:
        return img.copy()
    return ndimage.convolve1d(ndimage.convolve1d(img, k, axis=1, mode="nearest"), k, axis=0, mode="nearest")


def median(img: np.ndarray, radius: int) -> np.ndarray:
    return ndimage.median_filter(img, size=2 * radius + 1, mode="nearest")


def sharpen(img: np.ndarray, strength: float) -> np.ndarray:
    p = np.pad(img, 1, mode="edge")
    lap = 4 * img - p[:-2, 1:-1] - p[2:, 1:-1] - p[1:-1, :-2] - p[1:-1, 2:]
    return img + (strength * lap) / 4


def _smoothstep(e0: float, e1: float, x: np.ndarray) -> np.ndarray:
    t = np.clip((x - e0) / (e1 - e0), 0, 1)
    return t * t * (3 - 2 * t)


def unsharp(img: np.ndarray, amount: float, sigma: float, threshold: float = 0.0) -> np.ndarray:
    d = img - gaussian(img, sigma)
    if threshold > 0:
        d = d * _smoothstep(0, threshold, np.abs(d))
    return img + amount * d


def _levels(sigma: float, max_sigma: float) -> int:
    k = 0
    while sigma / 2 ** k > max_sigma and k < 16:
        k += 1
    return k


def _downsample2(img: np.ndarray) -> np.ndarray:
    h, w = img.shape
    if h % 2 or w % 2:
        img = np.pad(img, ((0, h % 2), (0, w % 2)), mode="edge")
    H, W = img.shape[0] // 2, img.shape[1] // 2
    return img.reshape(H, 2, W, 2).sum(axis=(1, 3)) / 4


def _axis_interp(n_src: int, n_dst: int, f: float):
    c = (np.arange(n_dst) + 0.5) / f - 0.5
    i0 = np.floor(c).astype(np.int64)
    t = c - i0
    return np.clip(i0, 0, n_src - 1), np.clip(i0 + 1, 0, n_src - 1), t


def _upsample_to(level: np.ndarray, w: int, h: int, k: int) -> np.ndarray:
    """A level (halved k times) read back at full size, bilinearly, texel i covering [i, i + 1)."""
    f = 2 ** k
    y0, y1, ty = _axis_interp(level.shape[0], h, f)
    x0, x1, tx = _axis_interp(level.shape[1], w, f)
    tx = tx.astype(level.dtype)
    ty = ty.astype(level.dtype)[:, None]
    top, bottom = level[y0], level[y1]
    a = top[:, x0] + (top[:, x1] - top[:, x0]) * tx
    c = bottom[:, x0] + (bottom[:, x1] - bottom[:, x0]) * tx
    return a * (1 - ty) + c * ty


def _pyramid_blur(img: np.ndarray, sigma: float, max_sigma: float):
    """A large Gaussian blur as the browser makes it: halved k times, blurred there, read back bilinearly.
    Returns (full-size blur, the blurred coarse level)."""
    k = _levels(sigma, max_sigma)
    lvl = img
    for _ in range(k):
        lvl = _downsample2(lvl)
    coarse = gaussian(lvl, sigma / 2 ** k)
    return _upsample_to(coarse, img.shape[1], img.shape[0], k), coarse


def _flatten_apply(img: np.ndarray, background: np.ndarray, mean: float, mode: str) -> np.ndarray:
    eps = 1e-6 * max(abs(mean), 1)
    if mode == "divide":
        return img * mean / np.maximum(background, eps)
    return img - background + mean


def flatten(img: np.ndarray, sigma: float, mode: str = "subtract") -> np.ndarray:
    full, coarse = _pyramid_blur(img, sigma, 8)
    return _flatten_apply(img, full, float(coarse.mean(dtype=np.float64)), mode)


def _line_extremum(img: np.ndarray, dx: int, dy: int, half: int, is_max: bool) -> np.ndarray:
    out = img.copy()
    h, w = img.shape
    op = np.maximum if is_max else np.minimum
    for t in range(-half, half + 1):
        if t == 0:
            continue
        ox, oy = t * dx, t * dy
        xs0, xs1, ys0, ys1 = max(0, -ox), min(w, w - ox), max(0, -oy), min(h, h - oy)
        if xs0 >= xs1 or ys0 >= ys1:
            continue
        dst = out[ys0:ys1, xs0:xs1]
        op(dst, img[ys0 + oy:ys1 + oy, xs0 + ox:xs1 + ox], out=dst)
    return out


def _octagon_morph(img: np.ndarray, radius: float, is_max: bool) -> np.ndarray:
    a = max(0, _js_round((math.sqrt(2) - 1) * radius))
    b = max(0, _js_round((1 - math.sqrt(0.5)) * radius))
    cur = img
    for i, (dx, dy) in enumerate(((1, 0), (0, 1), (1, 1), (1, -1))):
        cur = _line_extremum(cur, dx, dy, a if i < 2 else b, is_max)
    return cur


def rolling_ball(img: np.ndarray, radius: float, mode: str = "subtract") -> np.ndarray:
    k = _levels(radius, 16)
    lvl = img
    for _ in range(k):
        lvl = _downsample2(lvl)
    r = radius / 2 ** k
    opened = _octagon_morph(_octagon_morph(lvl, r, False), r, True)
    background = _upsample_to(opened, img.shape[1], img.shape[0], k)
    return _flatten_apply(img, background, float(opened.mean(dtype=np.float64)), mode)


def bilateral(img: np.ndarray, radius: int, sigma_space: float, sigma_range: float) -> np.ndarray:
    h, w = img.shape
    padded = np.pad(img, radius, mode="edge")
    ks = 1 / (2 * sigma_space * sigma_space)
    kr = 1 / (2 * sigma_range * sigma_range)
    sw = np.zeros_like(img)
    sv = np.zeros_like(img)
    for dy in range(-radius, radius + 1):
        for dx in range(-radius, radius + 1):
            q = padded[radius + dy:radius + dy + h, radius + dx:radius + dx + w]
            wt = np.exp(-(dx * dx + dy * dy) * ks - (q - img) ** 2 * kr)
            sw += wt
            sv += wt * q
    return sv / sw


def _box_mean(img: np.ndarray, r: int) -> np.ndarray:
    return ndimage.uniform_filter(img, size=2 * r + 1, mode="nearest")


def guided(img: np.ndarray, radius: int, eps: float, shift: float = 0.0) -> np.ndarray:
    i = img.astype(np.float64) - shift
    mean = _box_mean(i, radius)
    corr = _box_mean(i * i, radius)
    v = np.maximum(corr - mean * mean, 0)
    a = v / (v + eps)
    b = mean - a * mean
    out = _box_mean(a, radius) * i + _box_mean(b, radius) + shift
    return out.astype(img.dtype)


def clahe(img: np.ndarray, clip: float, tiles: int, lo: float, hi: float) -> np.ndarray:
    """Local contrast in the fixed range [lo, hi]: per tile a clip-limited equalisation curve, each pixel the bilinear
    mix of the curves of the four tiles around it; values outside the range pass unchanged."""
    bins = 256
    h, w = img.shape
    size = int(math.ceil(max(w, h) / tiles))
    nx, ny = int(math.ceil(w / size)), int(math.ceil(h / size))
    span = hi - lo
    x = img.astype(np.float64)
    inside = (x >= lo) & (x <= hi)
    tile_of = (np.arange(h) // size)[:, None] * nx + (np.arange(w) // size)[None, :]
    bin_of = np.minimum(bins - 1, np.floor(((x - lo) / span) * bins)).astype(np.int64)
    counts = np.bincount((tile_of * bins + bin_of)[inside], minlength=nx * ny * bins).reshape(nx * ny, bins).astype(np.float64)
    n = counts.sum(axis=1)
    safe_n = np.where(n > 0, n, 1.0)
    limit = clip * n / bins
    add = np.maximum(0, counts - limit[:, None]).sum(axis=1) / bins
    inc = (np.minimum(counts, limit[:, None]) + add[:, None]) / safe_n[:, None]
    curves = np.zeros((nx * ny, bins + 1))
    curves[:, 1:] = np.cumsum(inc, axis=1)
    empty = n == 0
    if empty.any():
        curves[empty] = np.arange(bins + 1) / bins

    out = img.astype(np.float64).copy()
    yy, xx = np.nonzero(inside)
    t = (x[yy, xx] - lo) / span
    fb = t * bins
    b = np.minimum(bins - 1, np.floor(fb)).astype(np.int64)
    frac = fb - b

    gy = (yy + 0.5) / size - 0.5
    y0 = np.floor(gy)
    fy = gy - y0
    ya, yb = np.clip(y0, 0, ny - 1).astype(np.int64), np.clip(y0 + 1, 0, ny - 1).astype(np.int64)
    gx = (xx + 0.5) / size - 0.5
    x0 = np.floor(gx)
    fx = gx - x0
    xa, xb = np.clip(x0, 0, nx - 1).astype(np.int64), np.clip(x0 + 1, 0, nx - 1).astype(np.int64)

    def c(i, j):
        e = curves[j * nx + i]
        lo_v = np.take_along_axis(e, b[:, None], axis=1)[:, 0]
        hi_v = np.take_along_axis(e, b[:, None] + 1, axis=1)[:, 0]
        return lo_v + frac * (hi_v - lo_v)

    f = (c(xa, ya) * (1 - fx) + c(xb, ya) * fx) * (1 - fy) + (c(xa, yb) * (1 - fx) + c(xb, yb) * fx) * fy
    out[yy, xx] = lo + f * span
    return out.astype(img.dtype)


def multiscale(img: np.ndarray, fine: float, medium: float, coarse: float, s1: float, s2: float, s3: float) -> np.ndarray:
    l1 = _pyramid_blur(img, s1, 4)[0]
    l2 = _pyramid_blur(img, s2, 4)[0]
    l3 = _pyramid_blur(img, s3, 4)[0]
    return l3 + coarse * (l2 - l3) + medium * (l1 - l2) + fine * (img - l1)


# ----------------------------------------------------------------------- profiles: ring and stripe removal

PROFILE_MIN_SAMPLES = 8


def _robust_mean_groups(values: np.ndarray, group: np.ndarray, n_groups: int):
    """Per group the mean of the values within 2.5 standard deviations of the plain mean (robustMean in
    js/slice/filter-kernels.js). Returns (means, valid): a group with fewer than PROFILE_MIN_SAMPLES values is invalid."""
    n = np.bincount(group, minlength=n_groups).astype(np.float64)
    s = np.bincount(group, weights=values, minlength=n_groups)
    s2 = np.bincount(group, weights=values * values, minlength=n_groups)
    safe = np.where(n > 0, n, 1.0)
    m = s / safe
    sd = np.sqrt(np.maximum(0, s2 / safe - m * m))
    keep = np.abs(values - m[group]) <= 2.5 * sd[group]
    rn = np.bincount(group[keep], minlength=n_groups).astype(np.float64)
    rs = np.bincount(group[keep], weights=values[keep], minlength=n_groups)
    mean = np.where(rn > 0, rs / np.where(rn > 0, rn, 1.0), m)
    return mean, n >= PROFILE_MIN_SAMPLES


def _profile_fit(profile: np.ndarray, valid: np.ndarray, width: int) -> np.ndarray:
    """A weighted local linear fit (Gaussian weights, sigma = width / 6) of the valid neighbours, read at each entry."""
    n = profile.size
    r = int(max(1, (width - 1) // 2))
    sigma = max(width / 6, 0.5)
    S = np.zeros(n)
    Sk = np.zeros(n)
    Skk = np.zeros(n)
    Sm = np.zeros(n)
    Skm = np.zeros(n)
    prof = np.where(valid, profile, 0.0)
    for k in range(-r, r + 1):
        lo, hi = max(0, -k), min(n, n - k)  # entries i whose neighbour i + k exists
        if lo >= hi:
            continue
        wt = math.exp(-(k * k) / (2 * sigma * sigma))
        ok = valid[lo + k:hi + k]
        w = np.where(ok, wt, 0.0)
        m = prof[lo + k:hi + k]
        S[lo:hi] += w
        Sk[lo:hi] += w * k
        Skk[lo:hi] += w * k * k
        Sm[lo:hi] += w * m
        Skm[lo:hi] += w * k * m
    det = S * Skk - Sk * Sk
    with np.errstate(divide="ignore", invalid="ignore"):
        linear = (Sm * Skk - Sk * Skm) / det
        mean = Sm / S
    return np.where(S == 0, 0.0, np.where(det > 1e-9 * S * S, linear, mean))


def _profile_residual(profile: np.ndarray, valid: np.ndarray, width: int, passes: int = 3) -> np.ndarray:
    smooth = _profile_fit(profile, valid, width)
    for _ in range(1, passes):
        cnt = int(valid.sum())
        mad = float(np.abs(profile - smooth)[valid].sum())
        lim = 2.5 * (mad / cnt if cnt else 0)
        clipped = np.where(valid, smooth + np.clip(profile - smooth, -lim, lim), 0.0)
        smooth = _profile_fit(clipped, valid, width)
    return np.where(valid, profile - smooth, 0.0)


def destripe(img: np.ndarray, rows: bool, width: int, strength: float) -> np.ndarray:
    x = img.astype(np.float64)
    axis = 1 if rows else 0  # the profile has one value per row (rows) or per column
    n, length = (img.shape[0], img.shape[1]) if rows else (img.shape[1], img.shape[0])
    if length < PROFILE_MIN_SAMPLES:
        return img.copy()
    values = x.ravel() if rows else x.T.ravel()
    group = np.repeat(np.arange(n), length)
    mean, valid = _robust_mean_groups(values, group, n)
    stripe = _profile_residual(mean, valid, width)
    shape = (n, 1) if rows else (1, n)
    return (img - strength * stripe.reshape(shape)).astype(img.dtype)


def _bilinear_at(img: np.ndarray, px: np.ndarray, py: np.ndarray) -> np.ndarray:
    h, w = img.shape
    fx, fy = px - 0.5, py - 0.5
    x0, y0 = np.floor(fx), np.floor(fy)
    tx, ty = fx - x0, fy - y0
    xa, xb = np.clip(x0, 0, w - 1).astype(np.int64), np.clip(x0 + 1, 0, w - 1).astype(np.int64)
    ya, yb = np.clip(y0, 0, h - 1).astype(np.int64), np.clip(y0 + 1, 0, h - 1).astype(np.int64)
    a, b, c, d = img[ya, xa], img[ya, xb], img[yb, xa], img[yb, xb]
    return (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty


_RING_CHUNK = 1 << 21  # samples handled at a time (a few tens of MB)


def ring(img: np.ndarray, strength: float, smooth: int, cx: float, cy: float) -> np.ndarray:
    """Ring suppression: per radius the robust mean of the circle's samples; ring = that profile minus its smooth
    version; out = v - strength * ring(r) (linear between radii). cx, cy: the centre as fractions of width and height."""
    h, w = img.shape
    x = img.astype(np.float64)
    Cx, Cy = cx * w, cy * h
    R = int(math.ceil(max(math.hypot(Cx, Cy), math.hypot(w - Cx, Cy), math.hypot(Cx, h - Cy), math.hypot(w - Cx, h - Cy))))
    radii = np.arange(R + 1)
    counts = np.maximum(64, np.floor(2 * math.pi * radii + 0.5).astype(np.int64))
    profile = np.zeros(R + 1)
    valid = np.zeros(R + 1, dtype=bool)
    start = 0
    while start <= R:
        stop, total = start, 0
        while stop <= R and (total == 0 or total + counts[stop] <= _RING_CHUNK):
            total += int(counts[stop])
            stop += 1
        r_chunk, n_chunk = radii[start:stop], counts[start:stop]
        group = np.repeat(np.arange(stop - start), n_chunk)
        first = np.cumsum(n_chunk) - n_chunk
        j = np.arange(total) - np.repeat(first, n_chunk)
        theta = (2 * math.pi * j) / np.repeat(n_chunk, n_chunk)
        rr = np.repeat(r_chunk, n_chunk)
        px, py = Cx + rr * np.cos(theta), Cy + rr * np.sin(theta)
        inside = (px >= 0) & (py >= 0) & (px <= w) & (py <= h)
        mean, ok = _robust_mean_groups(_bilinear_at(x, px[inside], py[inside]), group[inside], stop - start)
        profile[start:stop], valid[start:stop] = mean, ok
        start = stop
    residual = _profile_residual(profile, valid, smooth)
    d = np.hypot(np.arange(w)[None, :] + 0.5 - Cx, np.arange(h)[:, None] + 0.5 - Cy)
    i0 = np.minimum(R, np.floor(d)).astype(np.int64)
    i1 = np.minimum(R, i0 + 1)
    t = d - np.floor(d)
    return (x - strength * (residual[i0] * (1 - t) + residual[i1] * t)).astype(img.dtype)


# ------------------------------------------------------------------------------------------ heavy filters

def van_cittert(img: np.ndarray, sigma: float, iterations: int, lo: float, hi: float) -> np.ndarray:
    x = img.copy()
    for _ in range(iterations):
        x = np.clip(x + (img - gaussian(x, sigma)), lo, hi)
    return x


def nlm(img: np.ndarray, patch: int, search: int, strength: float, sigma: float) -> np.ndarray:
    """Non-local means: each pixel the mean of the pixels of its search window, weighted by how alike their patches are."""
    h, w = img.shape
    pr, sr = (patch - 1) // 2, (search - 1) // 2
    m = pr + sr
    padded = np.pad(img, m, mode="edge")
    s2 = max(sigma, 1e-12) ** 2
    k = 1 / (strength * strength * s2)
    base = padded[m - pr:m + h + pr, m - pr:m + w + pr]
    sw = np.zeros_like(img)
    sv = np.zeros_like(img)
    for qy in range(-sr, sr + 1):
        for qx in range(-sr, sr + 1):
            moved = padded[m - pr + qy:m + h + pr + qy, m - pr + qx:m + w + pr + qx]
            d = ndimage.uniform_filter((base - moved) ** 2, size=patch, mode="constant")[pr:pr + h, pr:pr + w]
            wt = np.exp(-np.maximum(d - 2 * s2, 0) * k)
            sw += wt
            sv += wt * padded[m + qy:m + qy + h, m + qx:m + qx + w]
    return sv / sw


def diffusion(img: np.ndarray, iterations: int, kappa: float, dt: float = 0.15) -> np.ndarray:
    x = img.copy()
    k2 = 1 / (kappa * kappa)
    for _ in range(iterations):
        p = np.pad(x, 1, mode="edge")
        s = np.zeros_like(x)
        for nb in (p[1:-1, 2:], p[1:-1, :-2], p[2:, 1:-1], p[:-2, 1:-1]):
            d = nb - x
            s += d / (1 + d * d * k2)
        x = x + dt * s
    return x


def _grad(u: np.ndarray):
    gx = np.zeros_like(u)
    gy = np.zeros_like(u)
    gx[:, :-1] = u[:, 1:] - u[:, :-1]
    gy[:-1, :] = u[1:, :] - u[:-1, :]
    return gx, gy


def _div(px: np.ndarray, py: np.ndarray) -> np.ndarray:
    ax = np.empty_like(px)
    ay = np.empty_like(py)
    ax[:, 0] = px[:, 0]
    ax[:, 1:-1] = px[:, 1:-1] - px[:, :-2]
    ax[:, -1] = -px[:, -2]
    ay[0, :] = py[0, :]
    ay[1:-1, :] = py[1:-1, :] - py[:-2, :]
    ay[-1, :] = -py[-2, :]
    return ax + ay


def tv(img: np.ndarray, lam: float, iterations: int, tau: float = 0.125) -> np.ndarray:
    """Total-variation denoising by Chambolle's dual projection."""
    lam = max(lam, 1e-12)
    px = np.zeros_like(img)
    py = np.zeros_like(img)
    for _ in range(iterations):
        gx, gy = _grad(_div(px, py) - img / lam)
        d = 1 + tau * np.hypot(gx, gy)
        px = (px + tau * gx) / d
        py = (py + tau * gy) / d
    return img - lam * _div(px, py)


def _curvature(x: np.ndarray) -> np.ndarray:
    gx, gy = _grad(x)
    m = np.hypot(gx, gy)
    safe = np.where(m > 0, m, 1.0)
    return _div(np.where(m > 0, gx / safe, 0.0), np.where(m > 0, gy / safe, 0.0))


def richardson_lucy(img: np.ndarray, sigma: float, iterations: int, eps: float, shift: float = 0.0, lam: float = 0.0) -> np.ndarray:
    v = img + shift
    x = v.copy()
    for _ in range(iterations):
        c = gaussian(v / np.maximum(gaussian(x, sigma), eps), sigma)
        reg = np.maximum(1 - lam * _curvature(x), 0.1) if lam > 0 else 1.0
        x = np.maximum(0, (x * c) / reg)
    return x - shift


# --------------------------------------------------------------------------------------------- the chain

def apply_step(img: np.ndarray, step: dict) -> np.ndarray:
    sid = step["id"]
    if sid == "median":
        return median(img, step["radius"])
    if sid == "gaussian":
        return gaussian(img, step["sigma"])
    if sid == "sharpen":
        return sharpen(img, step["strength"])
    if sid == "unsharp":
        return unsharp(img, step["amount"], step["sigma"], step["threshold"])
    if sid == "flatten":
        return flatten(img, step["sigma"], step["mode"])
    if sid == "rollingball":
        return rolling_ball(img, step["radius"], step["mode"])
    if sid == "bilateral":
        return bilateral(img, step["radius"], step["sigmaSpace"], step["sigmaRange"])
    if sid == "guided":
        return guided(img, step["radius"], step["eps"], step["shift"])
    if sid == "clahe":
        return clahe(img, step["clip"], step["tiles"], step["lo"], step["hi"])
    if sid == "multiscale":
        return multiscale(img, step["fine"], step["medium"], step["coarse"], step["s1"], step["s2"], step["s3"])
    if sid == "ring":
        return ring(img, step["strength"], step["smooth"], step["cx"], step["cy"])
    if sid == "destripe":
        return destripe(img, step["rows"], step["width"], step["strength"])
    if sid == "vancittert":
        return van_cittert(img, step["sigma"], step["iterations"], step["lo"], step["hi"])
    if sid == "nlm":
        return nlm(img, step["patch"], step["search"], step["strength"], step["sigma"])
    if sid == "diffusion":
        return diffusion(img, step["iterations"], step["kappa"])
    if sid == "tv":
        return tv(img, step["lambda"], step["iterations"])
    if sid == "rl":
        return richardson_lucy(img, step["sigma"], step["iterations"], step["eps"], step["shift"], step["lambda"])
    raise ChainError(f"Unknown step: {sid}")


def apply_steps(img: np.ndarray, steps: Sequence[dict]) -> np.ndarray:
    for step in steps:
        img = apply_step(img, step)
    return img


def slab_indices(index: int, count: int, thickness: int) -> List[int]:
    """The slices of a slab: `thickness` (odd) slices centred on `index`; at the ends only the ones that exist."""
    half = max(1, thickness) // 2
    return [k for k in range(index - half, index + half + 1) if 0 <= k < count]


def slab_combine(planes: np.ndarray, mode: str) -> np.ndarray:
    """planes: (n, h, w). mode: average | max | min | median."""
    if mode == "max":
        return planes.max(axis=0)
    if mode == "min":
        return planes.min(axis=0)
    if mode == "median":
        return np.median(planes, axis=0)
    return planes.mean(axis=0, dtype=np.float64).astype(planes.dtype if planes.dtype.kind == "f" else np.float32)


def to_dtype(img: np.ndarray, dtype) -> np.ndarray:
    """A filtered image stored as the volume's data type: rounded half up and clipped to its range."""
    info = np.iinfo(dtype)
    return np.clip(np.floor(img + 0.5), info.min, info.max).astype(dtype)
