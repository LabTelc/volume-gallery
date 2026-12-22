"""The statistics beyond the basic ones (helpers/stats.py has the catalogue, where each belongs to a group):

    intensity   location, spread, shape and quantiles of the distribution
    sharpness   gradients, Laplacian, local means and spreads
    texture     GLCM, GLRLM, GLSZM, GLDM and NGTDM (the definitions of pyradiomics / IBSI)
    frequency   power spectrum, autocorrelation, wavelet energies
    shape       surface, sphericity, extents, axes, moments of inertia, Euler characteristic
    spatial     centre of mass, core and rim, Moran's I and Geary's C

    analyse(vol_dir, rv, level, groups, acc, ...)   {values, exact, curves, settings} for the voxels of a region

A region may be as large as the volume: all of it but `frequency` is added up layer by layer (`Slabs`), so the memory depends
on the size of a slice. What needs the whole region first (its mean, its range of values, its centre) comes from a first
pass, so there are two at most. Frequencies are taken from up to TILES cubes of at most TILE voxels a side, spread over the
region; a region that fits in one is taken whole.

Texture: the values are put in LEVELS equal steps from the region's smallest to its largest value (IBSI's fixed bin number), so
that gain and offset of the scanner do not matter. Neighbours are the 26 around a voxel, in voxels whatever their size, at a
distance of one; only voxels of the region count. GLCM (symmetric) and GLRLM features are computed for each of the 13
directions and averaged; a direction in which the region has no pair is left out.

Sharpness: from the volume's own values around the region too, so its border makes no edge.
"""
import math
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Callable, Dict, Iterable, List, Optional, Sequence, Tuple

import numpy as np
from scipy import ndimage

from .slices import VolumeSlicesKiln
from .tiff_export import level_spacing
from .volume_mesh import _Reader

LEVELS = 32                 # grey levels of the textures and of the entropies
TRIM = 0.1                  # the share cut from each end for the trimmed mean
HUBER = 1.345               # the Huber mean's bend, in robust standard deviations
TILE, TILES = 192, 8        # cubes for the frequencies: the side, and how many
SHELLS = 200                # fine steps of the radius (the profile and the core and rim are made from them)
PROFILE = 20                # steps of the profile that is shown
WAVELET, WAVELET_LEVELS = "db2", 3
HALO = 2                    # slices and voxels read around a slab (a 5 x 5 x 5 window)

GROUPS = ("intensity", "sharpness", "texture", "frequency", "shape", "spatial")
#: The 13 directions (dz, dy, dx) to half of the 26 neighbours
DIRECTIONS = [(z, y, x) for z in (0, 1) for y in (-1, 0, 1) for x in (-1, 0, 1) if (z, y, x) > (0, 0, 0)]


def _ratio(a: float, b: float) -> Optional[float]:
    return float(a / b) if b else None


# ------------------------------------------------------------------------------------------------ the distribution

class Distribution:
    """The values of a region as (value, how often): every one of them for whole numbers of up to 16 bits, else a regular
    subsample of the accumulator's size."""

    def __init__(self, dtype: np.dtype):
        self.whole = dtype.kind in "iu" and dtype.itemsize <= 2
        if self.whole:
            self.low = int(np.iinfo(dtype).min)
            self.counts = np.zeros(int(np.iinfo(dtype).max) - self.low + 1, np.int64)
        self.exact = self.whole

    def add(self, values: np.ndarray) -> None:
        if self.whole:
            self.counts += np.bincount(values.astype(np.int32) - self.low, minlength=len(self.counts))

    def close(self, sample: Optional[np.ndarray], stride: int) -> None:
        if self.whole:
            at = np.flatnonzero(self.counts)
            self.x, self.c = (at + self.low).astype(np.float64), self.counts[at]
        else:
            self.x, self.c = np.unique(sample.astype(np.float64), return_counts=True)
            self.exact = stride == 1
        self.n = int(self.c.sum())
        self.cum = np.cumsum(self.c)

    def _at(self, i) -> np.ndarray:
        return self.x[np.searchsorted(self.cum, i, side="right")]

    def quantile(self, q: float) -> float:
        """As np.quantile (linear)."""
        pos = (self.n - 1) * q
        i = math.floor(pos)
        a, b = float(self._at(i)), float(self._at(min(i + 1, self.n - 1)))
        return a + (b - a) * (pos - i)

    def median_of(self, x: np.ndarray) -> float:
        """The median of a function of the values, given at self.x."""
        order = np.argsort(x, kind="stable")
        cum = np.cumsum(self.c[order])
        lo, hi = np.searchsorted(cum, [(self.n - 1) // 2, self.n // 2], side="right")
        return float((x[order[lo]] + x[order[hi]]) / 2)

    def trimmed_mean(self) -> float:
        """As scipy.stats.trim_mean: whole values are cut."""
        cut = int(TRIM * self.n)
        kept = np.clip(self.cum, cut, self.n - cut) - np.clip(self.cum - self.c, cut, self.n - cut)
        return float(np.dot(kept, self.x) / kept.sum())

    def huber(self, median: float, mad: float) -> float:
        scale = 1.4826 * mad
        if not scale:
            return median
        at = median
        for _ in range(100):
            far = np.abs(self.x - at) / scale
            w = self.c * np.minimum(1, HUBER / np.maximum(far, 1e-12))
            new = float(np.dot(w, self.x) / w.sum())
            if abs(new - at) < 1e-9 * scale:
                return new
            at = new
        return at

    def mode(self) -> float:
        if self.whole:
            return float(self.x[np.argmax(self.c)])
        counts, edges = np.histogram(self.x, 256, weights=self.c)
        k = int(np.argmax(counts))
        return float((edges[k] + edges[k + 1]) / 2)

    def shares(self) -> Tuple[np.ndarray, float]:
        """The shares of the values in the LEVELS steps, and the width of a step."""
        lo, width = _steps(self.x[0], self.x[-1])
        p = np.bincount(_level(self.x, lo, width) - 1, self.c, minlength=LEVELS) / self.n
        return p, width


def _steps(lo: float, hi: float) -> Tuple[float, float]:
    return float(lo), float(hi - lo) / LEVELS


def _level(values: np.ndarray, lo: float, width: float) -> np.ndarray:
    """The grey level 1..LEVELS of each value."""
    if not width:
        return np.ones(values.shape, np.uint8)
    return (np.clip(np.floor((values - lo) / width), 0, LEVELS - 1) + 1).astype(np.uint8)


def entropy(p: np.ndarray) -> float:
    p = p[p > 0]
    return float(max(0.0, -(p * np.log2(p)).sum()))


def intensity(dist: Distribution, acc) -> Dict[str, Optional[float]]:
    x, c, n = dist.x, dist.c, dist.n
    mean = float(np.dot(c, x) / n)
    d = x - mean
    m2, m3, m4 = (float(np.dot(c, d ** k) / n) for k in (2, 3, 4))
    true_mean = acc.ref + acc.s1 / acc.count
    var = max(0.0, acc.s2 - acc.s1 * acc.s1 / acc.count) / max(1, acc.count - 1)
    q = {p: dist.quantile(p / 100) for p in (1, 5, 10, 25, 50, 75, 90, 95, 99)}
    mad = dist.median_of(np.abs(x - q[50]))
    p, width = dist.shares()
    energy = acc.s2 + 2 * acc.ref * acc.s1 + acc.count * acc.ref * acc.ref
    out = {
        "trimmed_mean": dist.trimmed_mean(), "mode": dist.mode(), "huber_mean": dist.huber(q[50], mad),
        "variance": var, "mad": mad, "iqr": q[75] - q[25], "cv": _ratio(math.sqrt(var), abs(true_mean)), "range": acc.max - acc.min,
        "mean_abs_deviation": float(np.dot(c, np.abs(d)) / n), "uniformity": float((p ** 2).sum()),
        "skewness": _ratio(m3, m2 ** 1.5), "kurtosis": m4 / m2 ** 2 - 3 if m2 else None, "entropy": entropy(p),
        "differential_entropy": entropy(p) + math.log2(width) if width else None,
        "tail_ratio": _ratio(q[99] - q[50], q[50] - q[1]), "energy": energy, "rms": math.sqrt(max(0.0, energy / acc.count)),
    }
    return {**out, **{f"p{k}": v for k, v in q.items() if k != 50}}


# ------------------------------------------------------------------------------------------------ slab by slab

class Slab:
    """Slices [z0, z1) of a region's box with a border: `values` and `inside` reach HALO voxels further on every side, as far
    as the volume does (`core`: where the slab itself is in them)."""

    def __init__(self, values, inside, core, z0, z1, whole):
        self.values, self.inside, self.core, self.z0, self.z1 = values, inside, core, z0, z1
        self.whole = whole          # `inside` padded with False where the volume ends: one voxel around the core
        self.mask = inside[core]


class Sharpness:
    def __init__(self, spacing: Sequence[float], pool: ThreadPoolExecutor):
        self.pool = pool
        least = min(spacing)
        self.per = [least / spacing[a] for a in (2, 1, 0)]      # (z, y, x: a change per smallest voxel side)
        self.n = 0
        self.sums = np.zeros(9)

    def add(self, s: Slab) -> None:
        v, at = s.values, s.mask
        n = int(np.count_nonzero(at))
        if not n:
            return

        def inner(a):
            return a[s.core][at].astype(np.float64)

        first = float(v[s.core][at][0])                         # (sums of squares: about a value of the region)

        def length(derivative, scale):
            total = np.zeros_like(v)
            for a in range(3):
                total += (derivative(a) * (self.per[a] * scale)) ** 2
            return inner(np.sqrt(total))

        def windows():
            base = (v - first).astype(np.float64)
            mean = ndimage.uniform_filter(base, 5, mode="nearest")
            square = ndimage.uniform_filter(base ** 2, 5, mode="nearest")
            return inner(np.sqrt(np.maximum(0, square - mean ** 2))), mean[s.core][at] + first

        jobs = [self.pool.submit(*job) for job in (
            (length, lambda a: np.gradient(v, axis=a) if v.shape[a] > 1 else np.zeros_like(v), 1),
            (length, lambda a: ndimage.sobel(v, axis=a, mode="nearest"), 1 / 32),
            (lambda: inner(ndimage.laplace(v - first, mode="nearest")),),
            (lambda: inner(ndimage.maximum_filter(v, 3, mode="nearest") - ndimage.minimum_filter(v, 3, mode="nearest")),),
            (windows,))]
        grad, sobel, lap, spread, (sd, local) = (j.result() for j in jobs)
        self.n += n
        self.sums += [grad.sum(), np.dot(grad, grad), sobel.sum(), lap.sum(), np.dot(lap, lap), sd.sum(), spread.sum(), local.sum(), np.dot(local, local)]

    def values(self) -> Dict[str, Optional[float]]:
        g, g2, so, lp, lp2, sd, spread, lm, lm2 = self.sums / self.n
        return {"gradient_mean": g, "gradient_sd": math.sqrt(max(0.0, g2 - g * g)), "sobel_mean": so, "laplacian_variance": max(0.0, lp2 - lp * lp),
                "local_sd": sd, "local_mean_sd": math.sqrt(max(0.0, lm2 - lm * lm)), "local_range": spread}


class Texture:
    """Adds up the five matrices, or what their features need of them, over consecutive slabs."""

    def __init__(self, lo: float, hi: float, pool: ThreadPoolExecutor):
        self.pool = pool
        self.lo, self.width = _steps(lo, hi)
        n = LEVELS + 1
        self.cooc = np.zeros((13, n, n), np.int64)
        self.runs = np.zeros((13, n), np.int64)                # runs by level
        self.run_sums = np.zeros((13, 2))                      # the sums of 1 / length^2 and length^2
        self.zones = np.zeros(n, np.int64)
        self.zone_sizes: Dict[int, int] = {}                   # how many zones of each size
        self.dependence = np.zeros((n, 27), np.int64)          # voxels by level and equal neighbours
        self.tone = np.zeros((n, 2))                           # NGTDM: voxels with a neighbour, summed difference to their mean
        self.count = np.zeros(n, np.int64)
        self.last: Optional[np.ndarray] = None                 # the last slice (padded), and what is still open in it:
        self.open_runs: List[np.ndarray] = []
        self.open_ids: Optional[np.ndarray] = None
        self.open_sizes = np.zeros(1, np.int64)
        self.open_levels = np.zeros(1, np.int64)

    def add(self, s: Slab) -> None:
        lev = np.where(s.whole["inside"], _level(s.whole["values"], self.lo, self.width), 0).astype(np.uint8)    # (one voxel more on every side)
        core = lev[1:-1, 1:-1, 1:-1]
        self.count += np.bincount(core.ravel(), minlength=LEVELS + 1)
        flat = lev[1:-1].copy()                                # (the slab's slices, with a border of zeros in x and y)
        flat[:, [0, -1]] = 0
        flat[:, :, [0, -1]] = 0
        jobs = [self.pool.submit(*job) for job in ((self._pairs, lev), (self._neighbours, lev), (self._runs, flat), (self._zones, core))]
        for j in jobs:                                         # (each adds to numbers of its own)
            j.result()

    def _pairs(self, lev: np.ndarray) -> None:
        n = LEVELS + 1
        same = np.zeros(lev.shape, np.uint8)
        for k, (dz, dy, dx) in enumerate(DIRECTIONS):
            a = tuple(slice(max(0, -d), m - max(0, d)) for d, m in zip((dz, dy, dx), lev.shape))
            b = tuple(slice(max(0, d), m - max(0, -d)) for d, m in zip((dz, dy, dx), lev.shape))
            here, there = lev[a], lev[b]
            equal = (here == there).astype(np.uint8)
            same[a] += equal
            same[b] += equal
            # (pairs that start in the slab's own slices: each is counted by one slab)
            own = slice(1, -1) if not dz else slice(1, None)
            code = here[own].astype(np.uint16) * n + there[own]
            self.cooc[k] += np.bincount(code.ravel(), minlength=n * n).reshape(n, n)
        c = (slice(1, -1),) * 3
        self.dependence += np.bincount(lev[c].ravel().astype(np.int32) * 27 + same[c].ravel(), minlength=n * 27).reshape(n, 27)

    def _neighbours(self, lev: np.ndarray) -> None:
        def around(a):   # the sum over the 3 x 3 x 3 voxels, for the inner ones
            a = a[:-2] + a[1:-1] + a[2:]
            a = a[:, :-2] + a[:, 1:-1] + a[:, 2:]
            return a[:, :, :-2] + a[:, :, 1:-1] + a[:, :, 2:]

        core = lev[1:-1, 1:-1, 1:-1]
        at = np.flatnonzero(core)
        level = core.ravel()[at].astype(np.int64)
        near = around((lev > 0).astype(np.int16)).ravel()[at] - 1
        total = around(lev.astype(np.int16)).ravel()[at] - level
        some = near > 0
        level = level[some]
        self.tone[:, 0] += np.bincount(level, minlength=LEVELS + 1)
        self.tone[:, 1] += np.bincount(level, np.abs(level - total[some] / near[some]), minlength=LEVELS + 1)

    def _ended(self, k: int, level: np.ndarray, length: np.ndarray) -> None:
        self.runs[k] += np.bincount(level, minlength=LEVELS + 1)
        size = length.astype(np.float64) ** 2
        self.run_sums[k] += [(1 / size).sum(), size.sum()]

    def _runs(self, flat: np.ndarray) -> None:
        nz, ny, nx = flat.shape
        for k, (dz, dy, dx) in enumerate(DIRECTIONS):
            if dz:
                continue
            # read along the direction: every `step`-th voxel, column after column (the border keeps lines apart)
            step = dy * nx + dx
            line = flat.ravel()
            if step > 1:
                line = np.concatenate([np.zeros(step, np.uint8), line, np.zeros(-len(line) % step, np.uint8)]).reshape(-1, step).T.ravel()
            starts = np.flatnonzero(np.concatenate([[True], line[1:] != line[:-1]]))
            length = np.diff(np.concatenate([starts, [len(line)]]))
            level = line[starts]
            self._ended(k, level[level > 0], length[level > 0])
        if self.last is None:
            self.last = np.zeros((ny, nx), np.uint8)
            self.open_runs = [np.zeros((ny, nx), np.int32) for d in DIRECTIONS if d[0]]
        across = [(k, d) for k, d in enumerate(DIRECTIONS) if d[0]]
        for plane in flat:
            for j, (k, (_, dy, dx)) in enumerate(across):
                length = self.open_runs[j]
                goes_on = self.last == np.roll(plane, (-dy, -dx), (0, 1))
                over = np.flatnonzero((self.last > 0) & ~goes_on)
                if len(over):
                    self._ended(k, self.last.ravel()[over], length.ravel()[over])
                self.open_runs[j] = np.where(plane > 0, np.roll(np.where(goes_on, length, 0), (dy, dx), (0, 1)) + 1, 0).astype(np.int32)
            self.last = plane

    def _zones(self, core: np.ndarray) -> None:
        from skimage.measure import label
        ids, n = label(core, background=0, connectivity=3, return_num=True)
        sizes = np.bincount(ids.ravel(), minlength=n + 1)
        levels = np.zeros(n + 1, np.int64)
        levels[ids.ravel()] = core.ravel()
        old = len(self.open_sizes) - 1
        sizes[0] = levels[0] = 0
        if old:
            from scipy.sparse import coo_matrix
            from scipy.sparse.csgraph import connected_components
            before, first = np.pad(self.open_ids, 1), ids[0]
            links = []
            for dy in (0, 1, 2):
                for dx in (0, 1, 2):
                    o = before[dy:dy + first.shape[0], dx:dx + first.shape[1]]
                    hit = (o > 0) & (first > 0) & (self.open_levels[o] == core[0])
                    links.append(np.unique(o[hit].astype(np.int64) * (n + 1) + first[hit]))
            links = np.unique(np.concatenate(links))
            total = old + n
            _, group = connected_components(coo_matrix((np.ones(len(links), np.int8), (links // (n + 1) - 1, old + links % (n + 1) - 1)), (total, total)), directed=False)
            size = np.bincount(group, np.concatenate([self.open_sizes[1:], sizes[1:]])).astype(np.int64)
            level = np.zeros(len(size), np.int64)
            level[group] = np.concatenate([self.open_levels[1:], levels[1:]])
            of = np.concatenate([[-1], group[old:]])
        else:
            size, level, of = sizes[1:].astype(np.int64), levels[1:], np.arange(-1, n)
        last = of[ids[-1]]                                      # the zones the next slab may go on with
        still = np.zeros(len(size), bool)
        still[last[last >= 0]] = True
        self._closed(size[~still], level[~still])
        number = np.where(still, np.cumsum(still), 0)
        self.open_ids = np.where(last >= 0, number[last], 0) if len(size) else np.zeros_like(last)
        self.open_sizes, self.open_levels = np.concatenate([[0], size[still]]), np.concatenate([[0], level[still]])

    def _closed(self, size: np.ndarray, level: np.ndarray) -> None:
        self.zones += np.bincount(level, minlength=LEVELS + 1)
        for s, c in zip(*(v.tolist() for v in np.unique(size, return_counts=True))):
            self.zone_sizes[s] = self.zone_sizes.get(s, 0) + c

    def values(self) -> Dict[str, Optional[float]]:
        if self.last is not None:                               # (what reaches the last slice ends there)
            self._runs(np.zeros((1,) + self.last.shape, np.uint8))
            self._closed(self.open_sizes[1:], self.open_levels[1:])
            self.last, self.open_sizes = None, np.zeros(1, np.int64)
        voxels = int(self.count[1:].sum())
        return {**self._glcm(), **self._glrlm(voxels), **self._glszm(voxels), **self._gldm(voxels), **self._ngtdm()}

    def _glcm(self):
        i = np.arange(1, LEVELS + 1, dtype=np.float64)
        rows = []
        for m in self.cooc[:, 1:, 1:]:
            p = (m + m.T).astype(np.float64)
            if not p.sum():
                continue
            p /= p.sum()
            side = p.sum(axis=0)
            mean = float((side * i).sum())
            var = float((side * (i - mean) ** 2).sum())
            far = np.abs(i[:, None] - i[None, :])
            both = i[:, None] + i[None, :] - 2 * mean
            asm = float((p ** 2).sum())
            rows.append([(p * far ** 2).sum(), (p * far).sum(), (p / (1 + far ** 2)).sum(), asm, math.sqrt(asm),
                         float((p * np.outer(i - mean, i - mean)).sum()) / var if var > 1e-12 else 1.0, (p * both ** 3).sum(), (p * both ** 4).sum()])
        names = ("contrast", "dissimilarity", "homogeneity", "asm", "energy", "correlation", "cluster_shade", "cluster_prominence")
        mean = np.mean(rows, axis=0) if rows else [None] * len(names)
        return {f"glcm_{k}": None if v is None else float(v) for k, v in zip(names, mean)}

    def _glrlm(self, voxels):
        n = self.runs.sum(axis=1)
        out = {"short_run_emphasis": self.run_sums[:, 0] / n, "long_run_emphasis": self.run_sums[:, 1] / n,
               "gray_nonuniformity": (self.runs.astype(float) ** 2).sum(axis=1) / n ** 2.0, "run_percentage": n / voxels}
        return {f"glrlm_{k}": float(v.mean()) for k, v in out.items()}

    def _glszm(self, voxels):
        n = float(self.zones.sum())
        size, count = (np.array(list(v), dtype=np.float64) for v in (self.zone_sizes.keys(), self.zone_sizes.values()))
        level = np.arange(1, LEVELS + 1, dtype=np.float64)
        return {"glszm_small_zone_emphasis": float((count / size ** 2).sum() / n), "glszm_large_zone_emphasis": float((count * size ** 2).sum() / n),
                "glszm_gray_nonuniformity": float((self.zones.astype(float) ** 2).sum() / n ** 2), "glszm_size_nonuniformity": float((count ** 2).sum() / n ** 2),
                "glszm_zone_percentage": n / voxels, "glszm_low_gray_emphasis": float((self.zones[1:] / level ** 2).sum() / n)}

    def _gldm(self, voxels):
        near = self.dependence[1:].sum(axis=0).astype(np.float64)
        size = np.arange(1, 28, dtype=np.float64)               # (the voxel itself counts)
        return {"gldm_small_dependence": float((near / size ** 2).sum() / voxels), "gldm_large_dependence": float((near * size ** 2).sum() / voxels),
                "gldm_dependence_nonuniformity": float((near ** 2).sum() / voxels ** 2)}

    def _ngtdm(self):
        n, s = self.tone[1:].T
        names = ("coarseness", "contrast", "busyness", "complexity", "strength")
        total = n.sum()
        there = n > 0
        if not total:
            return {f"ngtdm_{k}": None for k in names}
        p, s, i = n[there] / total, s[there], np.flatnonzero(there) + 1.0
        far = i[:, None] - i[None, :]
        pi, pj = p[:, None], p[None, :]
        weight = float((p * s).sum())
        levels = len(i)
        swing = float(np.abs(i[:, None] * pi - i[None, :] * pj).sum())
        out = (1 / weight if weight else None,
               float((pi * pj * far ** 2).sum() / (levels * (levels - 1)) * s.sum() / total) if levels > 1 else 0.0,
               weight / swing if swing else 0.0,
               float((np.abs(far) * ((p * s)[:, None] + (p * s)[None, :]) / (pi + pj)).sum() / total),
               float(((pi + pj) * far ** 2).sum() / s.sum()) if s.sum() else 0.0)
        return {f"ngtdm_{k}": v for k, v in zip(names, out)}


class Shape:
    """Adds up what the geometry needs: coordinates (physical, from the volume's corner), and the same weighted by the value."""

    def __init__(self, spacing: Sequence[float], box: Tuple[int, ...], low: float, surface: bool):
        self.sp, self.low = [float(v) for v in spacing], low
        self.n = 0
        self.first, self.second = np.zeros(3), np.zeros((3, 3))
        self.mass, self.weighted = 0.0, np.zeros(3)
        self.lo, self.hi = np.full(3, np.inf), np.full(3, -np.inf)
        self.surface, self.area = surface, 0.0
        if surface:
            from .pore_blocks import _directions               # (Cauchy-Crofton, as the surface of a pore)
            self.crossing = [area for _, area in _directions(tuple(self.sp))[::2]]
        self.box = box
        self.origin = np.array([(box[2 * a] + box[2 * a + 1]) / 2 * self.sp[a] for a in range(3)])   # (sums about the box's middle)
        self.hull = np.zeros((0, 3))
        self.cells = 0                                         # vertices - edges + faces - cubes
        self.last: Optional[np.ndarray] = None

    def add(self, s: Slab) -> None:
        m = s.mask
        if self.surface:
            self._layers(m)
        if not m.any():
            return
        axes = [((np.arange(lo, lo + size) + 0.5) * sp - o) for lo, size, sp, o in zip(
            (self.box[0], self.box[2], s.z0), m.shape[::-1], self.sp, self.origin)]
        v = np.where(m, s.values[s.core].astype(np.float64) - self.low, 0)
        for a, weight in ((m, None), (v, True)):               # sums over the slabs' projections: no list of voxels
            zy, zx, yx = (a.sum(axis=k, dtype=np.float64) for k in (2, 1, 0))
            line = (yx.sum(axis=0), yx.sum(axis=1), zy.sum(axis=1))
            first = np.array([np.dot(line[k], axes[k]) for k in range(3)])
            if weight:
                self.mass += float(line[0].sum())
                self.weighted += first
                continue
            self.n += int(line[0].sum())
            self.first += first
            for k in range(3):
                self.second[k, k] += np.dot(line[k], axes[k] ** 2)
            for (i, j), flat in (((0, 1), yx), ((0, 2), zx), ((1, 2), zy)):
                got = float(axes[j] @ flat @ axes[i])
                self.second[i, j] += got
                self.second[j, i] += got
            for k in range(3):
                hit = np.flatnonzero(line[k])
                half = self.sp[k] / 2
                self.lo[k] = min(self.lo[k], axes[k][hit[0]] - half)
                self.hi[k] = max(self.hi[k], axes[k][hit[-1]] + half)
        if self.surface:
            self._widest(m, axes)

    def _widest(self, m: np.ndarray, axes) -> None:
        # the corners of the first and last voxel of each row, reduced to their convex hull
        from scipy.spatial import ConvexHull
        z, y = np.nonzero(m.any(axis=2))
        first, last = m[z, y].argmax(axis=1), m.shape[2] - 1 - m[z, y, ::-1].argmax(axis=1)
        hx, hy, hz = (v / 2 for v in self.sp)
        points = [self.hull]
        for x, dx in ((axes[0][first], -hx), (axes[0][last], hx)):
            for dy in (-hy, hy):
                for dz in (-hz, hz):
                    points.append(np.stack([x + dx, axes[1][y] + dy, axes[2][z] + dz], axis=1))
        points = np.concatenate(points)
        self.hull = points[ConvexHull(points).vertices]

    def _layers(self, m: np.ndarray) -> None:
        # the slab with the slice before it: the ways out of the region in 13 directions (surface), and the voxels as closed
        # cubes: how many corners, edges and sides there are (voxels that touch by a corner are joined)
        prev = self.last if self.last is not None else np.zeros((1,) + m.shape[1:], bool)
        a = np.pad(np.concatenate([prev, m]), ((0, 0), (1, 1), (1, 1)))
        self.last = m[-1:].copy()
        for (dz, dy, dx), area in zip(DIRECTIONS, self.crossing):
            here = a[1 - dz:len(a) - dz, max(0, -dy):a.shape[1] - max(0, dy), max(0, -dx):a.shape[2] - max(0, dx)]
            there = a[1:, max(0, dy):a.shape[1] - max(0, -dy), max(0, dx):a.shape[2] - max(0, -dx)]
            self.area += area * np.count_nonzero(here != there)

        def pair(v, axis):
            lo, hi = [slice(None)] * 3, [slice(None)] * 3
            lo[axis], hi[axis] = slice(None, -1), slice(1, None)
            return v[tuple(lo)] | v[tuple(hi)]

        x, y, z = pair(a, 2), pair(a, 1), pair(a, 0)
        xy, xz, yz = pair(x, 1), pair(x, 0), pair(y, 0)
        n = np.count_nonzero                                   # (the slice before was counted with its own slab)
        self.cells += n(pair(xy, 0)) - n(xy[1:]) - n(xz) - n(yz) + n(x[1:]) + n(y[1:]) + n(z) - n(m)

    @property
    def covariance(self) -> np.ndarray:
        c = self.first / self.n
        return self.second / self.n - np.outer(c, c) + np.diag([s * s / 12 for s in self.sp])   # (each voxel a small box)

    def values(self) -> Dict[str, Optional[float]]:
        self._layers(np.zeros((1,) + self.last.shape[1:], bool))
        volume = self.n * self.sp[0] * self.sp[1] * self.sp[2]
        area = float(self.area)
        a, b, c = (float(v) for v in self.hi - self.lo)
        if math.isclose(volume, a * b * c, rel_tol=1e-9):       # (an upright box: exact, where the crossings give 8 % too little)
            area = 2 * (a * b + a * c + b * c)
        spread = np.sort(np.linalg.eigvalsh(self.covariance))[::-1]
        axis = 2 * np.sqrt(5 * np.maximum(spread, 0))           # (of the ellipsoid with the same second moments)
        far = 0.0
        for k in range(0, len(self.hull), 1000):
            d = self.hull[k:k + 1000, None] - self.hull[None]
            far = max(far, float((d ** 2).sum(axis=2).max()))
        inertia = [spread[1] + spread[2], spread[0] + spread[2], spread[0] + spread[1]]
        return {"surface_area": area, "surface_to_volume": _ratio(area, volume), "sphericity": _ratio((36 * math.pi * volume ** 2) ** (1 / 3), area),
                "sphere_diameter": (6 * volume / math.pi) ** (1 / 3), "feret_max": math.sqrt(far),
                **{f"extent_{a}": float(self.hi[k] - self.lo[k]) for k, a in enumerate("xyz")},
                **{f"axis_{k + 1}": float(axis[k]) for k in range(3)}, "elongation": _ratio(axis[1], axis[0]), "flatness": _ratio(axis[2], axis[0]),
                **{f"inertia_{k + 1}": float(inertia[k]) for k in range(3)}, "euler": int(self.cells)}

    def centres(self) -> Dict[str, Optional[float]]:
        c = self.origin + self.first / self.n
        w = self.origin + self.weighted / self.mass if self.mass else c
        return {**{f"centroid_{a}": float(c[k]) for k, a in enumerate("xyz")}, **{f"mass_center_{a}": float(w[k]) for k, a in enumerate("xyz")},
                "mass_offset": float(np.linalg.norm(w - c))}


class Spatial:
    """Second pass: neighbours' products about the mean, and the values by distance from the centre, measured in the ellipsoid of
    the region's own proportions."""

    def __init__(self, mean: float, shape: Shape, box):
        self.mean, self.sp, self.box = mean, shape.sp, box
        self.centre = shape.origin + shape.first / shape.n
        values, vectors = np.linalg.eigh(shape.covariance)
        self.turn = vectors / np.sqrt(5 * np.maximum(values, 1e-12))      # (1 on the surface of an ellipsoid)
        corners = np.array([[box[2 * a + (k >> a & 1)] * self.sp[a] for a in range(3)] for k in range(8)]) - self.centre
        self.reach = float(np.linalg.norm(corners @ self.turn, axis=1).max())
        self.shell_n, self.shell_sum = np.zeros(SHELLS), np.zeros(SHELLS)
        self.pairs, self.products, self.squares, self.total = 0, 0.0, 0.0, 0.0

    def add(self, s: Slab) -> None:
        m = s.mask
        w = s.whole
        d = np.where(w["inside"], w["values"].astype(np.float64) - self.mean, 0)
        for axis in range(3):
            a, b = [slice(1, -1)] * 3, [slice(1, -1)] * 3
            b[axis] = slice(2, None)
            both = w["inside"][tuple(a)] & w["inside"][tuple(b)]
            p, q = d[tuple(a)][both], d[tuple(b)][both]
            self.pairs += len(p)
            self.products += float(np.dot(p, q))
            self.squares += float(((p - q) ** 2).sum())
        z, y, x = np.nonzero(m)
        v = d[1:-1, 1:-1, 1:-1][m]
        self.total += float(np.dot(v, v))
        at = [(i + lo + 0.5) * sp - c for i, lo, sp, c in zip((x, y, z), (self.box[0], self.box[2], s.z0), self.sp, self.centre)]
        r = np.sqrt(sum((at[0] * t[0] + at[1] * t[1] + at[2] * t[2]) ** 2 for t in self.turn.T))
        k = np.minimum((r / self.reach * SHELLS).astype(np.int64), SHELLS - 1)
        self.shell_n += np.bincount(k, minlength=SHELLS)
        self.shell_sum += np.bincount(k, v, minlength=SHELLS)

    def values(self, n: int) -> Tuple[Dict[str, Optional[float]], dict]:
        cum = np.cumsum(self.shell_n)

        def share(lo, hi):   # the mean of the voxels between two shares of the volume, from the centre outwards
            kept = np.clip(cum, lo * n, hi * n) - np.clip(cum - self.shell_n, lo * n, hi * n)
            mean = np.divide(self.shell_sum, self.shell_n, out=np.zeros(SHELLS), where=self.shell_n > 0)
            return self.mean + float(np.dot(kept, mean) / kept.sum())

        core, rim = share(0, 0.25), share(0.75, 1)
        last = int(np.flatnonzero(self.shell_n)[-1]) + 1
        edges = np.unique(np.linspace(0, last, min(last, PROFILE) + 1).round().astype(int))
        x, y = [], []
        for a, b in zip(edges[:-1], edges[1:]):
            if self.shell_n[a:b].sum():
                x.append(float((a + b) / 2 / last))
                y.append(self.mean + float(self.shell_sum[a:b].sum() / self.shell_n[a:b].sum()))
        spread = self.total / n
        return ({"core_mean": core, "rim_mean": rim, "core_rim_ratio": _ratio(core, rim),
                 "morans_i": _ratio(self.products, self.pairs * spread), "gearys_c": _ratio(self.squares * (n - 1), 2 * self.pairs * self.total)},
                {"x": x, "y": y})


# ------------------------------------------------------------------------------------------------ frequencies

def _tiles(box: Tuple[int, ...]) -> Tuple[List[Tuple[int, ...]], bool]:
    """Boxes of at most TILE voxels a side spread over a box, at most TILES of them; whether that is all of it."""
    starts = []
    for a in range(3):
        lo, hi = box[2 * a], box[2 * a + 1]
        starts.append([lo] if hi - lo <= TILE else [lo + (hi - lo) // 4 - TILE // 2, lo + 3 * (hi - lo) // 4 - TILE // 2] if hi - lo >= 2 * TILE else [(lo + hi - TILE) // 2])
    out = []
    for z in starts[2]:
        for y in starts[1]:
            for x in starts[0]:
                out.append(tuple(v for lo, k in ((x, 0), (y, 1), (z, 2)) for v in (lo, min(box[2 * k + 1], lo + TILE))))
    return out, all(box[2 * a + 1] - box[2 * a] <= TILE for a in range(3))


class Frequency:
    def __init__(self, mean: float, spacing: Sequence[float], threads: int):
        self.mean, self.sp, self.threads = mean, [float(v) for v in spacing], threads
        self.limit = 0.5 / max(self.sp)                        # the highest frequency every axis has
        self.bins = 64
        self.power, self.modes = np.zeros(self.bins), np.zeros(self.bins)
        self.lag = min(self.sp)
        self.lags = TILE // 2
        self.acf, self.weight = np.zeros(self.lags), np.zeros(self.lags)
        self.wave: List[Dict[str, float]] = []

    def add(self, v: np.ndarray, m: np.ndarray) -> None:
        """A tile: its values and which of them are in the region (z, y, x)."""
        from scipy import fft
        d = np.where(m, v - self.mean, 0).astype(np.float32)
        sp = self.sp[::-1]
        window = np.ones((1, 1, 1), np.float32)
        for a, n in enumerate(d.shape):                        # (Hann: the tile's border makes no frequencies of its own)
            if n > 2:
                window = window * np.sin(np.pi * (np.arange(n) + 0.5) / n).reshape([-1 if k == a else 1 for k in range(3)]).astype(np.float32) ** 2
        p = np.abs(fft.rfftn(d * window, workers=self.threads)) ** 2
        p *= 2 if d.shape[2] > 1 else 1                        # (half of the spectrum is left out: x is real)
        p[..., 0] /= 2 if d.shape[2] > 1 else 1
        if d.shape[2] % 2 == 0:
            p[..., -1] /= 2
        f = np.sqrt(sum(g ** 2 for g in np.meshgrid(fft.fftfreq(d.shape[0], sp[0]), fft.fftfreq(d.shape[1], sp[1]), fft.rfftfreq(d.shape[2], sp[2]), indexing="ij", sparse=True)))
        used = (f > 0) & (f <= self.limit * (1 + 1e-9))
        k = np.minimum((f[used] / self.limit * self.bins).astype(int), self.bins - 1)
        scale = float((window ** 2 * m).sum()) or 1.0
        both = np.full(p.shape, 2.0 if d.shape[2] > 1 else 1.0)
        both[..., 0] = 1
        if d.shape[2] % 2 == 0:
            both[..., -1] = 1
        self.power += np.bincount(k, p[used], minlength=self.bins) / scale
        self.modes += np.bincount(k, both[used], minlength=self.bins)

        # the autocorrelation at every shift, over the pairs that are both inside
        size = [fft.next_fast_len(n + min(n, self.lags), real=True) if n > 1 else 1 for n in d.shape]
        near = tuple(np.r_[0:min(n, self.lags), -min(n, self.lags) + 1:0] if n > 1 else np.array([0]) for n in d.shape)

        def auto(a):
            t = fft.rfftn(a, size, workers=self.threads)
            return fft.irfftn(np.abs(t) ** 2, size, workers=self.threads)[np.ix_(*near)]

        pairs, products = auto(m.astype(np.float32)), auto(d)
        far = np.sqrt(sum(g ** 2 for g in np.meshgrid(*(i * s for i, s in zip(near, sp)), indexing="ij", sparse=True)))
        k = np.rint(far / self.lag).astype(int)
        use = (k < self.lags) & (pairs > 0.5)
        self.acf += np.bincount(k[use], products[use], minlength=self.lags)
        self.weight += np.bincount(k[use], pairs[use], minlength=self.lags)
        self._wavelet(d)

    def _wavelet(self, d: np.ndarray) -> None:
        import pywt
        axes = [a for a in range(3) if d.shape[a] >= 8]
        if not axes:
            return
        depth = min(WAVELET_LEVELS, *(pywt.dwt_max_level(d.shape[a], WAVELET) for a in axes))
        if depth < 1:
            return
        parts = pywt.wavedecn(d, WAVELET, mode="periodization", level=depth, axes=axes)
        out = {"approx": float((parts[0].astype(np.float64) ** 2).sum())}
        for k, bands in enumerate(reversed(parts[1:]), 1):     # (1: the finest)
            out.update({f"{k}{name}": float((b.astype(np.float64) ** 2).sum()) for name, b in bands.items()})
        self.wave.append(out)

    def values(self) -> Tuple[Dict[str, Optional[float]], dict]:
        there = self.modes > 0
        f = (np.arange(self.bins) + 0.5) / self.bins * self.limit
        low = self.power[: self.bins // 2].sum()
        out: Dict[str, Optional[float]] = {"high_low_ratio": _ratio(self.power[self.bins // 2:].sum(), low)}
        have = self.weight > 0
        acf = np.divide(self.acf, self.weight, out=np.zeros(self.lags), where=have)
        r, c = np.flatnonzero(have) * self.lag, acf[have]
        c = c / c[0] if c.size and c[0] > 0 else np.zeros(0)
        decay = None
        under = np.flatnonzero(c < math.exp(-1))
        if len(under):
            k = int(under[0])
            decay = float(r[k - 1] + (c[k - 1] - math.exp(-1)) / (c[k - 1] - c[k]) * (r[k] - r[k - 1]))
        out["autocorrelation_length"] = decay
        bands: Dict[str, float] = {}
        for w in self.wave:
            for k, e in w.items():
                bands[k] = bands.get(k, 0.0) + e
        total = sum(bands.values())
        for k in range(1, WAVELET_LEVELS + 1):
            mine = [e for name, e in bands.items() if name[0] == str(k)]
            out[f"wavelet_energy_{k}"] = _ratio(sum(mine), total) if mine else None
        out["wavelet_entropy"] = entropy(np.array(list(bands.values())) / total) if total else None
        density = np.divide(self.power, self.modes, out=np.zeros(self.bins), where=there)
        return out, {"power_spectrum": {"x": f[there].tolist(), "y": density[there].tolist()}, "autocorrelation": {"x": r.tolist()[: len(c)], "y": c.tolist()}}


# ------------------------------------------------------------------------------------------------ all of it

class Slabs:
    """A region's box, slab by slab with a border (Slab)."""

    def __init__(self, vol_dir: Path, rv, level: int, dims, threads: int):
        from .region_voxels import slabs
        self.rv, self.level, self.dims, self.box = rv, level, dims, rv.box(level)
        x0, x1, y0, y1, z0, z1 = self.box
        self.wide = (max(0, x0 - HALO), min(dims[0], x1 + HALO), max(0, y0 - HALO), min(dims[1], y1 + HALO))
        self.reader = _Reader(VolumeSlicesKiln(Path(vol_dir), level), *self.wide, threads=threads)
        self.dtype = self.reader.dtype
        # (a quarter of the voxels at a time that the basic statistics read: some ten arrays of them are made)
        self.parts = slabs(z0, z1, 4 * (self.wide[1] - self.wide[0]) * (self.wide[3] - self.wide[2]))

    def close(self) -> None:
        self.reader.close()

    def __iter__(self) -> Iterable[Slab]:
        x0, x1, y0, y1, _, _ = self.box
        wx0, wx1, wy0, wy1 = self.wide
        for a, b in self.parts:
            z0, z1 = max(0, a - HALO), min(self.dims[2], b + HALO)
            inside = self.rv.layers(self.level, z0, z1, self.wide)
            if inside.shape != (z1 - z0, wy1 - wy0, wx1 - wx0):
                inside = np.broadcast_to(inside, (z1 - z0, wy1 - wy0, wx1 - wx0))
            # (what lies outside the box is not the region's, whatever the rule at its edge)
            keep = np.zeros(inside.shape, bool)
            bz0, bz1 = self.box[4], self.box[5]
            part = (slice(max(0, bz0 - z0), min(z1, bz1) - z0), slice(y0 - wy0, y1 - wy0), slice(x0 - wx0, x1 - wx0))
            keep[part] = inside[part]
            values = self.reader.read(z0, z1)
            core = (slice(a - z0, b - z0), slice(y0 - wy0, y1 - wy0), slice(x0 - wx0, x1 - wx0))
            pad, cut = [], []
            for c, n in zip(core, keep.shape):
                pad.append((max(0, 1 - c.start), max(0, c.stop + 1 - n)))
                cut.append(slice(max(0, c.start - 1), min(n, c.stop + 1)))
            whole = {"values": np.pad(values[tuple(cut)], pad), "inside": np.pad(keep[tuple(cut)], pad)}
            yield Slab(values, keep, core, a, b, whole)


def analyse(vol_dir: Path, rv, level: int, dims, groups: Sequence[str], acc, *, threads: int = 4,
            progress: Optional[Callable[[int, int], None]] = None) -> dict:
    """The statistics of `groups` for the voxels of a region, with `acc` (stats.Accumulator) fed on the way. Empty when the region
    has no voxel."""
    groups = [g for g in GROUPS if g in groups]
    spacing = level_spacing(rv.meta, level)
    out = {"values": {}, "exact": {}, "curves": {}, "settings": {}}
    box = rv.box(level)
    if any(box[2 * a + 1] <= box[2 * a] for a in range(3)):
        return out
    slabs = Slabs(vol_dir, rv, level, dims, threads)
    second = [g for g in groups if g in ("texture", "spatial")]
    pool = ThreadPoolExecutor(max_workers=max(1, threads))
    try:
        tiles, all_of_it = _tiles(box) if "frequency" in groups else ([], True)
        # (one step a slab and pass, and one a tile)
        steps, done = len(slabs.parts) * (2 if second else 1) + len(tiles), 0

        def step():
            nonlocal done
            done += 1
            if progress:
                progress(done, steps)

        dist = Distribution(slabs.dtype)
        sharp = Sharpness(spacing, pool) if "sharpness" in groups else None
        low = float("nan")
        shape = None
        if "shape" in groups or "spatial" in groups:
            shape = Shape(spacing, box, 0.0, "shape" in groups)
        for s in slabs:
            if s.mask.any():
                v = s.values[s.core][s.mask]
                acc.add(v)
                if "intensity" in groups:
                    dist.add(v)
                if sharp:
                    sharp.add(s)
            if shape:
                shape.add(s)
            step()
        if not acc.count:
            return out
        mean, low, high = acc.ref + acc.s1 / acc.count, acc.min, acc.max
        if "intensity" in groups:
            dist.close(np.concatenate(acc._sample) if acc._sample else None, acc.stride)
            got = intensity(dist, acc)
            out["values"].update(got)
            if not dist.exact:
                by_sum = ("variance", "cv", "range", "energy", "rms")
                out["exact"].update({k: False for k in got if k not in by_sum})
        if sharp:
            out["values"].update(sharp.values())
        texture = Texture(low, high, pool) if "texture" in groups else None
        spatial = Spatial(mean, shape, box) if "spatial" in groups else None
        if spatial:
            shape.weighted -= low * shape.first                # (weighted by the value above the region's lowest)
            shape.mass -= low * shape.n
        if second:
            for s in slabs:
                if texture:
                    texture.add(s)
                if spatial and s.mask.any():
                    spatial.add(s)
                step()
        if texture:
            out["values"].update(texture.values())
            out["settings"]["gray_levels"] = LEVELS
        if tiles:
            freq = Frequency(mean, spacing, threads)
            for t in tiles:
                inside = np.array(rv.layers(level, t[4], t[5], t[:4]))
                if inside.any():
                    reader = _Reader(slabs.reader.vs, *t[:4], threads=threads)
                    try:
                        freq.add(reader.read(t[4], t[5]), inside)
                    finally:
                        reader.close()
                step()
            got, curves = freq.values()
            out["values"].update(got)
            out["curves"].update(curves)
            if not all_of_it:
                out["exact"].update({k: False for k in got})
        if "shape" in groups:
            out["values"].update(shape.values())
        if spatial:
            got, curve = spatial.values(acc.count)
            out["values"].update({**shape.centres(), **got})
            out["curves"]["radial_profile"] = curve
    finally:
        slabs.close()
        pool.shutdown()
    return out
