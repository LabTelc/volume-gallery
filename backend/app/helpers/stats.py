"""The statistics of a set of voxels: one catalogue, one accumulator, one result object for every kind of region.

    CATALOGUE                       what there is: [Stat(key, label, title, kind, scope, default)]
    keys_of(asked)                  the keys to compute (count and volume always; unknown keys: ValueError)
    Accumulator(keys)               fed voxel values chunk by chunk (add), merged across chunks or workers (merge)
    result(acc, meta, level, ...)   {values, exact, keys, level, voxel_size, unit, seconds}: what is stored and served
    normalize(stored)               a stored result of any age in that form (rows written before the catalogue had
                                    {count, mean, volume, ...} at the top)

`kind` says how a value is shown: count (an integer), value (in the data's units), length / area / volume (in the volume's
unit, to the power 1 / 2 / 3). `scope` "all" is computed here for every region; "slice" only for a region drawn on one
slice (its area and outline, worked out from its shape: frontend/js/slice/roi.js). The browser has the same catalogue
(frontend/js/stats/catalogue.js) and asks GET /api/stats/catalogue for this one.

New statistics: add a Stat, compute it in Accumulator (it must merge: a large region is fed slab by slab), give it a
place in Accumulator.values. The median is exact up to SAMPLE_CAP values and taken from a regular subsample above that
(exact["median"] says which).
"""
from dataclasses import asdict, dataclass
from typing import Dict, Iterable, List, Optional, Sequence

import numpy as np


@dataclass(frozen=True)
class Stat:
    key: str
    label: str
    title: str
    kind: str                 # count | value | length | area | volume
    scope: str = "all"        # all | slice
    default: bool = True      # shown unless the viewer chooses otherwise


CATALOGUE: List[Stat] = [
    Stat("count", "Voxels", "The number of voxels inside (a voxel is inside when its centre is)", "count"),
    Stat("area", "Area", "The area on the region's slice", "area", scope="slice"),
    Stat("volume", "Volume", "The voxels inside times the volume of one voxel at the level", "volume"),
    Stat("mean", "Mean", "The mean of the stored values inside", "value"),
    Stat("sd", "SD", "The standard deviation of the values inside (sample, n \u2212 1)", "value"),
    Stat("min", "Min", "The smallest value inside", "value"),
    Stat("max", "Max", "The largest value inside", "value"),
    Stat("median", "Median", "The median of the values inside (from a regular subsample above 2 million voxels)", "value"),
    Stat("perimeter", "Perimeter", "The length of the region's outline on its slice", "length", scope="slice"),
    Stat("equivalent_diameter", "Equiv. \u2300", "The diameter of the circle of the same area", "length", scope="slice"),
]
BY_KEY = {s.key: s for s in CATALOGUE}
ALWAYS = ("count", "volume")
SAMPLE_CAP = 1 << 21      # values kept for the median (as the browser's preview)


def catalogue() -> List[dict]:
    return [asdict(s) for s in CATALOGUE]


def keys_of(asked: Optional[Iterable[str]] = None, slice_region: bool = False) -> List[str]:
    """The keys to compute, in catalogue order: those asked for (None: every default one) plus count and volume.
    ValueError for a key that is not in the catalogue. Keys of scope "slice" (from a slice region's shape) are kept for a
    slice region only (region_voxels.SliceVoxels.geometry makes them)."""
    if asked is None:
        wanted = {s.key for s in CATALOGUE if s.default}
    else:
        wanted = set(asked)
        unknown = sorted(wanted - BY_KEY.keys())
        if unknown:
            raise ValueError(f"Unknown statistics: {', '.join(unknown)} (GET /api/stats/catalogue lists them)")
    wanted |= set(ALWAYS)
    return [s.key for s in CATALOGUE if s.key in wanted and (s.scope == "all" or slice_region)]


class Accumulator:
    """Count, sum and sum of squares (taken about the first value: stable for 16-bit data whose mean is far above its
    spread), minimum, maximum and, when the median is wanted, every `stride`-th value (stride doubles whenever the sample
    passes SAMPLE_CAP, so it stays a regular subsample)."""

    def __init__(self, keys: Optional[Sequence[str]] = None) -> None:
        self.keys = keys_of(keys, slice_region=True)   # (the slice-only ones are not made here; they are kept for stats_of)
        self.count = 0
        self.ref: Optional[float] = None
        self.s1 = 0.0
        self.s2 = 0.0
        self.min = np.inf
        self.max = -np.inf
        self._want_sample = "median" in self.keys
        self._sample: List[np.ndarray] = []
        self._sample_n = 0
        self.stride = 1

    def add(self, values: np.ndarray) -> None:
        v = np.asarray(values).ravel()
        if v.size == 0:
            return
        if self.ref is None:
            self.ref = float(v[0])
        d = v.astype(np.float64) - self.ref
        before = self.count
        self.count += int(v.size)
        self.s1 += float(d.sum())
        self.s2 += float(np.dot(d, d))
        self.min = min(self.min, float(v.min()))
        self.max = max(self.max, float(v.max()))
        if self._want_sample:
            start = (-before) % self.stride        # (the values whose index over everything fed is a multiple of stride)
            part = v[start::self.stride]
            if part.size:
                self._sample.append(part.copy())
                self._sample_n += int(part.size)
            while self._sample_n > SAMPLE_CAP:
                kept = np.concatenate(self._sample)[::2]
                self._sample, self._sample_n, self.stride = [kept], int(kept.size), self.stride * 2

    def merge(self, other: "Accumulator") -> None:
        """Adds what another accumulator was fed (another part of the same region)."""
        if not other.count:
            return
        if self.ref is None:
            self.ref = other.ref
        shift = other.ref - self.ref               # (other's sums are about other.ref)
        self.s2 += other.s2 + 2 * shift * other.s1 + other.count * shift * shift
        self.s1 += other.s1 + other.count * shift
        self.count += other.count
        self.min, self.max = min(self.min, other.min), max(self.max, other.max)
        if self._want_sample and other._want_sample:
            a, b = (np.concatenate(x._sample) if x._sample else np.empty(0) for x in (self, other))
            stride = max(self.stride, other.stride)
            a, b = a[:: stride // self.stride], b[:: stride // other.stride]
            kept = np.concatenate([a, b])
            while kept.size > SAMPLE_CAP:
                kept, stride = kept[::2], stride * 2
            self._sample, self._sample_n, self.stride = [kept], int(kept.size), stride

    def values(self, voxel_volume: float) -> Dict[str, Optional[float]]:
        n = self.count
        mean = self.ref + self.s1 / n if n else None
        out = {"count": n, "volume": n * voxel_volume}
        if "mean" in self.keys:
            out["mean"] = mean
        if "sd" in self.keys:
            out["sd"] = float(np.sqrt(max(0.0, (self.s2 - self.s1 * self.s1 / n) / (n - 1)))) if n > 1 else (0.0 if n else None)
        if "min" in self.keys:
            out["min"] = self.min if n else None
        if "max" in self.keys:
            out["max"] = self.max if n else None
        if "median" in self.keys:
            out["median"] = float(np.median(np.concatenate(self._sample))) if self._sample_n else None
        return out

    def exact(self) -> Dict[str, bool]:
        return {"median": self.stride == 1} if "median" in self.keys else {}


def result(acc: Accumulator, voxel_size: Sequence[float], level: int, unit: Optional[str], seconds: float) -> dict:
    """What is stored in a region's row and served: values by key, which of them are exact, and how they were taken."""
    vs = [float(v) for v in voxel_size]
    return {
        "values": acc.values(vs[0] * vs[1] * vs[2]),
        "exact": acc.exact(),
        "keys": keys_of(acc.keys),
        "level": level, "voxel_size": vs, "unit": unit,
        "seconds": round(seconds, 3),
    }


def normalize(stored: Optional[dict]) -> Optional[dict]:
    """A stored result in the current form: rows from before the catalogue had {count, mean, volume, level, ...}."""
    if not stored:
        return None
    if "values" in stored:
        return stored
    out = {k: v for k, v in stored.items() if k not in ("count", "mean", "volume")}
    out["values"] = {k: stored.get(k) for k in ("count", "volume", "mean") if k in stored}
    out.setdefault("exact", {})
    out.setdefault("keys", [k for k in ("count", "volume", "mean") if k in stored])
    return out
