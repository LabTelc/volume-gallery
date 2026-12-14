"""Automatic registration of a comparison (models.Comparison): the server refines the alignment a person made by hand.

The person aligns B to A in the compare view (landmark pairs and/or a manual nudge, js/compare/transform.js); that
alignment is the starting point here, and this module improves it by comparing the two volumes' voxels. The result
is a transform of the same kind (p_B = s * Q * p_A + t, micrometres, see comparisons.py), handed back to the compare
view, where the person looks at it and saves it or not: a registration never overwrites a saved alignment.

How:
  * Both volumes are read at the finest pyramid level that has at most `max_voxels` voxels (a coarse copy: the
    alignment is refined to a fraction of a voxel of that level, not of the full resolution). Voxel i of a level is
    at (i + 0.5) * extent / dims in micrometres, so the frames are those of the compare view at every level.
  * A (fixed) gives the sample points: up to SAMPLES voxels of its foreground (Otsu threshold, dilated so the edges,
    which carry the alignment, are in), drawn at random with a fixed seed (a run can be repeated).
  * The transform is the starting one with a correction applied in A, about the samples' centroid c:
        T(p) = T0(c + s * R(w) * (p - c) + d)
    w a rotation vector (degrees), d a shift (micrometres), s a scale (only for "similarity"). B is interpolated
    (trilinear) where T puts each sample, and the samples' similarity is maximised: normalised cross-correlation
    ("ncc": the same kind of data, e.g. two CT scans) or normalised mutual information ("mi": different contrast).
  * Powell's method (no gradients; bounded: at most MAX_TURN degrees, MAX_SHIFT of A's size and SCALE_RANGE from the
    start) runs on a pyramid of both volumes, coarse to fine (each stage starts where the last ended).
A start that is far off (more than a few tens of degrees, or more than a quarter of the volume) is not what this is
for: align roughly by hand first. The result is only kept when it is better than the start.

Pure numpy / scipy: no database; processing.py runs it as a task ("register_volumes") and stores what it returns.
"""
import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, List, Optional, Sequence

import numpy as np
from scipy import ndimage, optimize

from .comparisons import unit_factor

METRICS = ("ncc", "mi")
MODES = ("rigid", "similarity")
QUALITY_VOXELS = {"fast": 128 ** 3, "fine": 256 ** 3}   # the most voxels read of each volume
SAMPLES = 60_000
STAGE_FACTORS = (8, 4, 2, 1)    # pyramid of the level read (each stage at least MIN_STAGE_DIM voxels along every side)
MIN_STAGE_DIM = 10
EVALS_PER_STAGE = 400           # metric evaluations at most per stage
MAX_TURN = 30.0                 # degrees the correction may turn B
MAX_SHIFT = 0.25                # of A's largest side
SCALE_RANGE = (0.8, 1.25)       # of the start's scale
MIN_OVERLAP = 0.25              # of the samples that must land inside B
MI_BINS = 32


class RegistrationError(Exception):
    """The registration cannot be done; the message is shown to the person."""


@dataclass
class Image:
    """A volume (or a coarser copy of it) as float32 (z, y, x) with its voxel size in micrometres (x, y, z)."""
    data: np.ndarray
    spacing: np.ndarray

    def downsample(self, f: int) -> "Image":
        if f == 1:
            return self
        d, h, w = (n // f for n in self.data.shape)
        cut = self.data[: d * f, : h * f, : w * f]
        mean = cut.reshape(d, f, h, f, w, f).mean(axis=(1, 3, 5), dtype=np.float32)
        return Image(np.ascontiguousarray(mean), self.spacing * f)


# ------------------------------------------------------------------------------------------- reading a volume

def read_volume(vol_dir: Path, max_voxels: int) -> tuple:
    """(Image, level): the finest level of the volume in `vol_dir` with at most `max_voxels` voxels (the coarsest
    when none is that small). Raises RegistrationError when it cannot be read."""
    from .helpers.slices import SliceError, VolumeSlicesKiln

    try:
        meta = json.loads((Path(vol_dir) / "volume.json").read_text(encoding="utf-8"))
        levels = sorted((lv for lv in meta["levels"] if isinstance(lv, dict) and isinstance(lv.get("lod"), int)),
                        key=lambda lv: lv["lod"])
        dims0 = meta.get("originalDimensions") or levels[0]["dimensions"]
        spacing0 = meta.get("voxelSpacing") or [1.0, 1.0, 1.0]
    except (OSError, ValueError, KeyError, IndexError, TypeError) as exc:
        raise RegistrationError(f"Cannot read the volume's metadata: {exc}") from exc
    if not levels:
        raise RegistrationError("The volume has no levels")
    k = unit_factor(meta.get("unit"))
    extent = np.array([float(dims0[i]) * float(spacing0[i] or 1.0) * k for i in range(3)])
    fitting = [lv for lv in levels if int(np.prod(lv["dimensions"])) <= max_voxels]
    level = (fitting[0] if fitting else levels[-1])["lod"]
    try:
        vs = VolumeSlicesKiln(Path(vol_dir), level)
    except SliceError as exc:
        raise RegistrationError(str(exc)) from exc
    w, h, d = vs.dims["x"], vs.dims["y"], vs.dims["z"]
    brick = vs.brick_size
    data = np.zeros((d, h, w), dtype=np.float32)   # (empty bricks stay zero)
    for bz in range(vs.bricks["z"]):
        for by in range(vs.bricks["y"]):
            for bx in range(vs.bricks["x"]):
                core = vs.read_brick_core(bx, by, bz)
                if core is None:
                    continue
                z0, y0, x0 = bz * brick, by * brick, bx * brick
                z1, y1, x1 = min(d, z0 + brick), min(h, y0 + brick), min(w, x0 + brick)
                data[z0:z1, y0:y1, x0:x1] = core[: z1 - z0, : y1 - y0, : x1 - x0]
    return Image(data, extent / np.array([w, h, d], dtype=np.float64)), level


# ------------------------------------------------------------------------------------------------- the maths

def rotation(w_deg: Sequence[float]) -> np.ndarray:
    """The rotation about the axis w by |w| degrees (Rodrigues)."""
    w = np.radians(np.asarray(w_deg, dtype=np.float64))
    theta = float(np.linalg.norm(w))
    if theta < 1e-12:
        return np.eye(3)
    kx, ky, kz = w / theta
    K = np.array([[0, -kz, ky], [kz, 0, -kx], [-ky, kx, 0]])
    return np.eye(3) + math.sin(theta) * K + (1 - math.cos(theta)) * (K @ K)


def compose(M0: np.ndarray, t0: np.ndarray, c: np.ndarray, x: np.ndarray, with_scale: bool):
    """(M, t) of T(p) = T0(c + s R(w) (p - c) + d) for x = (w (3, degrees), d (3, micrometres)[, log s])."""
    s = math.exp(float(x[6])) if with_scale else 1.0
    C = s * rotation(x[0:3])
    M = M0 @ C
    t = M0 @ (c - C @ c + np.asarray(x[3:6], dtype=np.float64)) + t0
    return M, t


def otsu(values: np.ndarray, bins: int = 256) -> float:
    lo, hi = float(values.min()), float(values.max())
    if hi <= lo:
        return lo
    hist, edges = np.histogram(values, bins=bins, range=(lo, hi))
    p = hist.astype(np.float64) / max(1, hist.sum())
    centres = (edges[:-1] + edges[1:]) / 2
    w0 = np.cumsum(p)
    m = np.cumsum(p * centres)
    mt = m[-1]
    with np.errstate(divide="ignore", invalid="ignore"):
        between = (mt * w0 - m) ** 2 / (w0 * (1 - w0))
    between[~np.isfinite(between)] = 0
    return float(centres[int(np.argmax(between))])


def ncc(a: np.ndarray, b: np.ndarray) -> float:
    a = a - a.mean()
    b = b - b.mean()
    den = math.sqrt(float((a * a).sum()) * float((b * b).sum()))
    return float((a * b).sum()) / den if den > 0 else 0.0


def nmi(a: np.ndarray, b: np.ndarray, bins: int = MI_BINS) -> float:
    """Normalised mutual information (H(a) + H(b)) / H(a, b): 1 (independent) to 2 (one determines the other)."""
    def scaled(v):
        lo, hi = np.percentile(v, [0.5, 99.5])
        return np.clip((v - lo) / (hi - lo if hi > lo else 1.0), 0, 1 - 1e-9)
    ia = (scaled(a) * bins).astype(np.int64)
    ib = (scaled(b) * bins).astype(np.int64)
    joint = np.bincount(ia * bins + ib, minlength=bins * bins).astype(np.float64)
    joint /= joint.sum()
    pa, pb = joint.reshape(bins, bins).sum(1), joint.reshape(bins, bins).sum(0)

    def h(p):
        p = p[p > 0]
        return float(-(p * np.log(p)).sum())
    hj = h(joint)
    return (h(pa) + h(pb)) / hj if hj > 0 else 1.0


SIMILARITY = {"ncc": ncc, "mi": nmi}


def _samples(img: Image, n: int, rng: np.random.Generator):
    """Points of the foreground of `img` (micrometres, x y z) and their values."""
    data = img.data
    mask = data > otsu(data[:: max(1, data.shape[0] // 64)].ravel())
    mask = ndimage.binary_dilation(mask, iterations=2)
    idx = np.argwhere(mask)
    if len(idx) < 500:   # (no foreground to speak of: everything)
        idx = np.argwhere(np.ones_like(data, dtype=bool))
    if len(idx) > n:
        idx = idx[rng.choice(len(idx), n, replace=False)]
    values = data[idx[:, 0], idx[:, 1], idx[:, 2]].astype(np.float64)
    points = (idx[:, ::-1].astype(np.float64) + 0.5) * img.spacing
    return points, values


class _Stage:
    """One level of the pyramid: the samples of A and the cost of a correction x."""

    def __init__(self, a: Image, b: Image, M0, t0, c, metric: str, with_scale: bool, rng, tick):
        self.b = b
        self.points, self.values = _samples(a, SAMPLES, rng)
        self.M0, self.t0, self.c = M0, t0, c
        self.similarity = SIMILARITY[metric]
        self.with_scale = with_scale
        self.tick = tick
        self.limit = np.array(b.data.shape[::-1], dtype=np.float64) - 1  # (x, y, z) voxel index range of B

    def score(self, x) -> tuple:
        """(similarity, fraction of the samples inside B)."""
        M, t = compose(self.M0, self.t0, self.c, x, self.with_scale)
        q = (self.points @ M.T + t) / self.b.spacing - 0.5   # B voxel coordinates (x, y, z)
        inside = np.all((q >= 0) & (q <= self.limit), axis=1)
        frac = float(inside.mean())
        if inside.sum() < 100:
            return -1.0, frac
        coords = q[inside][:, ::-1].T   # (z, y, x) rows for map_coordinates
        vb = ndimage.map_coordinates(self.b.data, coords, order=1, mode="nearest")
        return self.similarity(self.values[inside], vb), frac

    def cost(self, x) -> float:
        self.tick()
        sim, frac = self.score(x)
        if frac < MIN_OVERLAP:
            return 2.0 + (MIN_OVERLAP - frac)   # (worse than any similarity)
        return -sim + 0.05 * (1.0 - frac)


def best_shift(a: Image, b: Image, M0: np.ndarray, t0: np.ndarray, max_shift: float) -> np.ndarray:
    """The shift d (micrometres, in A) for which T0(p + d) puts B best on A, searched over every shift at once: B is
    resampled on A's grid through T0, and the peak of the two images' cross-correlation (by FFT) is where B's copy
    has to move. Finds a large shift that a local search would not (similar features nearby trap it)."""
    d, h, w = a.data.shape
    zz, yy, xx = np.meshgrid(np.arange(d), np.arange(h), np.arange(w), indexing="ij")
    p = np.stack([(xx + 0.5) * a.spacing[0], (yy + 0.5) * a.spacing[1], (zz + 0.5) * a.spacing[2]], -1).reshape(-1, 3)
    q = (p @ M0.T + t0) / b.spacing - 0.5
    warped = ndimage.map_coordinates(b.data, q[:, ::-1].T, order=1, mode="constant", cval=np.nan).reshape(d, h, w)
    valid = np.isfinite(warped)
    if valid.sum() < 100:
        return np.zeros(3)
    fa = a.data - a.data.mean()
    fb = np.where(valid, warped - np.nanmean(warped), 0.0)
    shape = [2 * n for n in fa.shape]
    corr = np.fft.irfftn(np.conj(np.fft.rfftn(fa, shape)) * np.fft.rfftn(fb, shape), shape)
    k = np.array(np.indices(shape)).reshape(3, -1).T   # (z, y, x) lags, wrapped to negative halves
    k = np.where(k >= np.array(shape) // 2, k - np.array(shape), k)
    lag_um = k[:, ::-1] * a.spacing                    # (x, y, z) micrometres
    allowed = np.all(np.abs(lag_um) <= max_shift, axis=1)
    flat = corr.ravel()
    best = int(np.argmax(np.where(allowed, flat, -np.inf)))
    return lag_um[best].astype(np.float64)


def register_images(
    a: Image, b: Image, start: dict, *, mode: str = "similarity", metric: str = "ncc",
    progress: Optional[Callable[[int, int], None]] = None, log: Optional[Callable[[str], None]] = None,
    seed: int = 0,
) -> dict:
    """Refines `start` ({matrix (9), translation (3)}: A -> B, micrometres) so that B matches A. Returns
    {matrix, translation, improved, metric, before, after, turn_deg, shift_um, scale_change, stages}: `before` and
    `after` are the similarity of the start and the result on the finest stage; when the result is not better,
    `improved` is False and the transform is the start's."""
    if metric not in METRICS:
        raise RegistrationError(f"metric must be one of {list(METRICS)}")
    if mode not in MODES:
        raise RegistrationError(f"mode must be one of {list(MODES)}")
    log = log or (lambda _m: None)
    M0 = np.asarray(start["matrix"], dtype=np.float64).reshape(3, 3)
    t0 = np.asarray(start["translation"], dtype=np.float64)
    with_scale = mode == "similarity"
    rng = np.random.default_rng(seed)
    extent = np.array(a.data.shape[::-1]) * a.spacing
    c = extent / 2.0

    factors = [f for f in STAGE_FACTORS if min(a.data.shape) // f >= MIN_STAGE_DIM and min(b.data.shape) // f >= MIN_STAGE_DIM] or [1]
    total = EVALS_PER_STAGE * len(factors) + EVALS_PER_STAGE // 2 + 2
    done = [0]

    def tick() -> None:
        done[0] += 1
        if progress:
            progress(min(done[0], total - 1), total)

    n = 7 if with_scale else 6
    x = np.zeros(n)
    shift = MAX_SHIFT * float(extent.max())
    bounds = [(-MAX_TURN, MAX_TURN)] * 3 + [(-shift, shift)] * 3
    if with_scale:
        bounds.append((math.log(SCALE_RANGE[0]), math.log(SCALE_RANGE[1])))
    stages: List[dict] = []
    stage = None
    for f in factors:
        sa = a.downsample(f)
        sb = b.downsample(f)
        if f > 1 or len(factors) == 1:   # (smoothing keeps the coarse stages from snagging on details and noise)
            sigma = 1.0 if f == factors[0] else 0.5
            sa = Image(ndimage.gaussian_filter(sa.data, sigma), sa.spacing)
            sb = Image(ndimage.gaussian_filter(sb.data, sigma), sb.spacing)
        stage = _Stage(sa, sb, M0, t0, c, metric, with_scale, rng, tick)
        if not stages:   # the samples' centroid is the centre the correction turns about
            c = stage.points.mean(axis=0)
            stage.c = c
        voxel = float(sb.spacing.max())
        if not stages:   # first the shift alone: a start that is off by a lot is mostly off by a shift
            shift_only = lambda d: stage.cost(np.concatenate([x[:3], d, x[6:]]))  # noqa: E731
            guess = np.clip(best_shift(sa, sb, M0, t0, shift), -shift, shift)
            if shift_only(guess) < shift_only(x[3:6]):
                x = np.concatenate([x[:3], guess, x[6:]])
                log(f"Global shift search: {np.linalg.norm(guess):.1f} µm")
            res = optimize.minimize(shift_only, x[3:6], method="Powell", bounds=bounds[3:6],
                                    options={"direc": np.diag([2.0 * voxel] * 3), "xtol": 1e-2, "ftol": 1e-4, "maxfev": EVALS_PER_STAGE // 2})
            x = np.concatenate([x[:3], np.clip(res.x, -shift, shift), x[6:]])
        steps = [2.0 * f / factors[-1]] * 3 + [2.0 * voxel] * 3 + ([0.02] if with_scale else [])
        res = optimize.minimize(
            stage.cost, x, method="Powell", bounds=bounds,
            options={"direc": np.diag(steps), "xtol": 1e-3, "ftol": 1e-5, "maxfev": EVALS_PER_STAGE},
        )
        x = np.clip(res.x, [lo for lo, _ in bounds], [hi for _, hi in bounds])
        value, frac = stage.score(x)
        stages.append({"factor": f, "voxel_um": round(voxel, 4), "evaluations": int(res.nfev), "similarity": round(value, 5),
                       "overlap": round(frac, 3)})
        log(f"Stage 1/{f}: similarity {value:.4f} after {res.nfev} evaluations")

    before, _ = stage.score(np.zeros(n))
    after, overlap = stage.score(x)
    tick()
    improved = after > before + 1e-6 and overlap >= MIN_OVERLAP
    if improved:
        M, t = compose(M0, t0, c, x, with_scale)
    else:
        M, t, x = M0, t0, np.zeros(n)
    # how far the result moved B from the start: the turn of the correction and where A's centroid lands in B
    moved = float(np.linalg.norm((M @ c + t) - (M0 @ c + t0)))
    turn = float(np.linalg.norm(x[0:3]))
    if progress:
        progress(total, total)
    return {
        "matrix": [float(v) for v in M.ravel()], "translation": [float(v) for v in t],
        "improved": bool(improved), "metric": metric, "before": round(float(before), 5), "after": round(float(after), 5),
        "turn_deg": round(turn, 3), "shift_um": round(moved, 3),
        "scale_change": round(math.exp(float(x[6])), 6) if with_scale else 1.0, "stages": stages,
    }


def register(vol_a: Path, vol_b: Path, start: dict, *, mode: str = "similarity", metric: str = "ncc", quality: str = "fast",
             progress=None, log=None) -> dict:
    """Reads both volumes and registers them (register_images); also returns the levels read."""
    max_voxels = QUALITY_VOXELS.get(quality)
    if max_voxels is None:
        raise RegistrationError(f"quality must be one of {list(QUALITY_VOXELS)}")
    log = log or (lambda _m: None)
    a, level_a = read_volume(vol_a, max_voxels)
    b, level_b = read_volume(vol_b, max_voxels)
    log(f"Read A at level {level_a} ({' x '.join(map(str, a.data.shape[::-1]))} voxels) and B at level {level_b} "
        f"({' x '.join(map(str, b.data.shape[::-1]))} voxels)")
    result = register_images(a, b, start, mode=mode, metric=metric, progress=progress, log=log)
    result["levels"] = {"a": level_a, "b": level_b}
    return result
