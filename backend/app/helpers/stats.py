"""The statistics of a set of voxels: one catalogue, one accumulator, one result object for every kind of region.

    CATALOGUE                       what there is: [Stat(key, label, title, kind, scope, default)]
    keys_of(asked)                  the keys to compute (count and volume always; unknown keys: ValueError)
    Accumulator(keys)               fed voxel values chunk by chunk (add), merged across chunks or workers (merge)
    compute(vol_dir, rv, ...)       more than the basic statistics (helpers/stats_more.py), for any region's voxels
    result(acc, meta, level, ...)   {values, exact, keys, level, voxel_size, unit, seconds}: what is stored and served
    normalize(stored)               a stored result of any age in that form (rows written before the catalogue had
                                    {count, mean, volume, ...} at the top)

`kind` says how a value is shown: count (an integer), value (in the data's units), length / area / volume (in the volume's
unit, to the power 1 / 2 / 3), per_length (its inverse). `group` "basic" is what every region gets; the others
(GROUPS) are computed when asked for, each as a whole. `scope` "all" is computed here for every region; "slice" only for a region drawn on one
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
    kind: str                 # count | value | length | area | volume | per_length
    scope: str = "all"        # all | slice
    default: bool = True      # shown unless the viewer chooses otherwise
    group: str = "basic"      # basic | one of GROUPS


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


def _more(group: str, kind: str, *stats) -> None:
    CATALOGUE.extend(Stat(key, label, title, kind, "all", False, group) for key, label, title in stats)


_more("intensity", "value",
      ("trimmed_mean", "Trimmed mean", "The mean without the lowest and the highest 10 % of the values"),
      ("huber_mean", "Huber mean", "A mean in which far-off values count less (Huber's M-estimator, k = 1.345)"),
      ("mode", "Mode", "The most frequent value"),
      ("variance", "Variance", "The square of the standard deviation"),
      ("mad", "MAD", "The median distance of the values from their median"),
      ("mean_abs_deviation", "Mean abs. deviation", "The mean distance of the values from their mean"),
      ("iqr", "IQR", "From the 25th to the 75th percentile: the width of the middle half of the values"),
      ("cv", "Coeff. of variation", "SD over mean. Depends on the scanner's offset"),
      ("range", "Range", "The largest value less the smallest"),
      ("skewness", "Skewness", "0: symmetric; above 0: a longer tail of high values"),
      ("kurtosis", "Excess kurtosis", "0: tails as a normal distribution's; above 0: heavier ones"),
      ("entropy", "Entropy", "In bits, of the histogram in 32 equal steps from the smallest to the largest value (at most 5)"),
      ("differential_entropy", "Differential entropy", "In bits, of the density of the values; depends on the scanner's gain"),
      ("uniformity", "Uniformity", "The sum of the squared shares of the 32 histogram steps: 1 when all values are in one"),
      *((f"p{p}", f"P{p}", f"{p} % of the values are below") for p in (1, 5, 10, 25, 75, 90, 95, 99)),
      ("tail_ratio", "Tail ratio", "(P99 \u2212 median) over (median \u2212 P1): above 1, the high tail is the longer one"),
      ("energy", "Energy", "The sum of the squared values; grows with the region and with the gain squared"),
      ("rms", "RMS", "The root of the mean squared value"))
_more("reference", "value",
      ("snr", "SNR", "The region's mean over the SD of the reference region"),
      ("cnr", "CNR", "The distance of the two regions' means over the SD of the reference region"),
      ("reference_mean", "Reference mean", "The mean of the reference region"),
      ("reference_sd", "Reference SD", "The standard deviation of the reference region"))
_more("sharpness", "value",
      ("gradient_mean", "Mean gradient", "The mean steepness, in values per voxel (central differences)"),
      ("gradient_sd", "Gradient SD", "The standard deviation of the steepness"),
      ("sobel_mean", "Mean Sobel gradient", "The mean steepness by the Sobel filter, in values per voxel: less sensitive to noise"),
      ("laplacian_variance", "Laplacian variance", "A measure of sharpness; noise raises it too"),
      ("local_sd", "Local SD", "The mean standard deviation in windows of 5 \u00d7 5 \u00d7 5 voxels: mostly noise and fine texture"),
      ("local_mean_sd", "SD of local means", "How much the means of windows of 5 \u00d7 5 \u00d7 5 voxels differ: coarse structure"),
      ("local_range", "Local range", "The mean of the largest less the smallest value in windows of 3 \u00d7 3 \u00d7 3 voxels"))
_more("texture", "value",
      ("glcm_contrast", "GLCM contrast", "Squared difference of neighbours, in grey levels"),
      ("glcm_dissimilarity", "GLCM dissimilarity", "Difference of neighbours, in grey levels"),
      ("glcm_homogeneity", "GLCM homogeneity", "Inverse difference moment: 1 when all neighbours are equal"),
      ("glcm_asm", "GLCM ASM", "Angular second moment: high when few pairs of grey levels occur"),
      ("glcm_energy", "GLCM energy", "The root of the angular second moment"),
      ("glcm_correlation", "GLCM correlation", "How far a voxel's grey level tells its neighbour's: 0 to 1"),
      ("glcm_cluster_shade", "GLCM cluster shade", "The skewness of the pairs of neighbours"),
      ("glcm_cluster_prominence", "GLCM cluster prominence", "How heavy the tails of the pairs of neighbours are"),
      ("glrlm_short_run_emphasis", "Short runs", "GLRLM: near 1 for fine texture (runs of equal grey level along a line)"),
      ("glrlm_long_run_emphasis", "Long runs", "GLRLM: high for coarse texture"),
      ("glrlm_gray_nonuniformity", "Run grey non-uniformity", "GLRLM, normalised: low when the runs are spread over the grey levels"),
      ("glrlm_run_percentage", "Run percentage", "GLRLM: runs per voxel"),
      ("glszm_small_zone_emphasis", "Small zones", "GLSZM: near 1 when the connected zones of equal grey level are small"),
      ("glszm_large_zone_emphasis", "Large zones", "GLSZM: high when there are large zones of equal grey level"),
      ("glszm_gray_nonuniformity", "Zone grey non-uniformity", "GLSZM, normalised: low when the zones are spread over the grey levels"),
      ("glszm_size_nonuniformity", "Zone size non-uniformity", "GLSZM, normalised: low when the zones have many sizes"),
      ("glszm_zone_percentage", "Zone percentage", "GLSZM: zones per voxel"),
      ("glszm_low_gray_emphasis", "Dark zones", "GLSZM low grey level emphasis: high when many zones are dark (voids)"),
      ("gldm_small_dependence", "Small dependence", "GLDM: high when voxels have few neighbours of their own grey level"),
      ("gldm_large_dependence", "Large dependence", "GLDM: high when voxels have many neighbours of their own grey level"),
      ("gldm_dependence_nonuniformity", "Dependence non-uniformity", "GLDM, normalised: low when the number of equal neighbours varies"),
      ("ngtdm_coarseness", "Coarseness", "NGTDM: high when grey levels change slowly"),
      ("ngtdm_contrast", "NGTDM contrast", "High when the range of grey levels is wide and neighbours differ"),
      ("ngtdm_busyness", "Busyness", "NGTDM: high when grey levels change fast from voxel to voxel"),
      ("ngtdm_complexity", "Complexity", "NGTDM: high when there are many different and sudden changes"),
      ("ngtdm_strength", "Strength", "NGTDM: high when the structures are easy to tell apart"))
_more("frequency", "value",
      ("high_low_ratio", "High / low frequencies", "The energy of structures below 4 voxels over that of larger ones"))
_more("frequency", "length",
      ("autocorrelation_length", "Correlation length", "The distance at which the autocorrelation falls to 1/e; noise shortens it"))
_more("frequency", "value",
      *((f"wavelet_energy_{k}", f"Wavelet energy {k}", f"The share of the energy in wavelet details of about {2 ** k} voxels") for k in (1, 2, 3)),
      ("wavelet_entropy", "Wavelet entropy", "In bits: how evenly the energy is spread over the wavelet bands"))
_more("shape", "area", ("surface_area", "Surface", "The area of the region's surface: exact for an upright box, otherwise estimated from crossings in 26 directions (large flat sides: up to 10 % too little)"))
_more("shape", "per_length", ("surface_to_volume", "Surface / volume", "The surface over the volume"))
_more("shape", "value", ("sphericity", "Sphericity", "The surface of the sphere of the same volume over the region's own: 1 is a sphere"))
_more("shape", "length",
      ("sphere_diameter", "Sphere \u2300", "The diameter of the sphere of the same volume"),
      ("feret_max", "Max. Feret", "The largest distance between two points of the region"),
      *((f"extent_{a}", f"Extent {a.upper()}", f"The size of the bounding box along {a.upper()}") for a in "xyz"),
      ("axis_1", "Longest axis", "The longest axis of the ellipsoid with the same second moments"),
      ("axis_2", "Middle axis", "The middle axis of that ellipsoid"),
      ("axis_3", "Shortest axis", "The shortest axis of that ellipsoid"))
_more("shape", "value",
      ("elongation", "Elongation", "The middle axis over the longest: 1 is not elongated"),
      ("flatness", "Flatness", "The shortest axis over the longest: 0 is flat"))
_more("shape", "area", *((f"inertia_{k}", f"Inertia {k}", "A principal moment of inertia over the mass, at even density") for k in (1, 2, 3)))
_more("shape", "count", ("euler", "Euler number", "Pieces less tunnels plus closed cavities"))
_more("spatial", "length",
      *((f"centroid_{a}", f"Centroid {a.upper()}", "The centre of the region's voxels, from the volume's corner") for a in "xyz"),
      *((f"mass_center_{a}", f"Centre of mass {a.upper()}", "The centre weighted by the value above the region's smallest") for a in "xyz"),
      ("mass_offset", "Mass offset", "The distance between the two centres"))
_more("spatial", "value",
      ("core_mean", "Core mean", "The mean of the innermost quarter of the voxels"),
      ("rim_mean", "Rim mean", "The mean of the outermost quarter of the voxels"),
      ("core_rim_ratio", "Core / rim", "The core's mean over the rim's; depends on the scanner's offset"),
      ("morans_i", "Moran's I", "Likeness of voxels that share a side: 1 alike, 0 unrelated, below 0 opposite"),
      ("gearys_c", "Geary's C", "Difference of voxels that share a side: 0 alike, 1 unrelated"))

BY_KEY = {s.key: s for s in CATALOGUE}
GROUPS = ("intensity", "reference", "sharpness", "texture", "frequency", "shape", "spatial")
ALWAYS = ("count", "volume")
SAMPLE_CAP = 1 << 21      # values kept for the median (as the browser's preview)


def catalogue() -> List[dict]:
    return [asdict(s) for s in CATALOGUE]


def keys_of(asked: Optional[Iterable[str]] = None, slice_region: bool = False, groups: Iterable[str] = ()) -> List[str]:
    """The keys to compute, in catalogue order: those asked for (None: every default one), those of `groups`, count and volume.
    ValueError for a key that is not in the catalogue. Keys of scope "slice" (from a slice region's shape) are kept for a
    slice region only (region_voxels.SliceVoxels.geometry makes them)."""
    if asked is None:
        wanted = {s.key for s in CATALOGUE if s.default}
    else:
        wanted = set(asked)
        unknown = sorted(wanted - BY_KEY.keys())
        if unknown:
            raise ValueError(f"Unknown statistics: {', '.join(unknown)} (GET /api/stats/catalogue lists them)")
    unknown = sorted(set(groups) - set(GROUPS))
    if unknown:
        raise ValueError(f"Unknown groups of statistics: {', '.join(unknown)} (GET /api/stats/catalogue lists them)")
    wanted |= set(ALWAYS) | {s.key for s in CATALOGUE if s.group in groups}
    return [s.key for s in CATALOGUE if s.key in wanted and (s.scope == "all" or slice_region)]


def groups_of(keys: Iterable[str]) -> List[str]:
    """The groups beyond the basic one that keys belong to."""
    there = {BY_KEY[k].group for k in keys}
    return [g for g in GROUPS if g in there]


def cost(keys: Iterable[str]) -> int:
    """How much longer than the basic statistics these take, roughly: what may be computed during a request is so much smaller."""
    return 10 if set(groups_of(keys)) - {"reference"} else 1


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
        self._want_sample = "median" in self.keys or "intensity" in groups_of(self.keys)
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


def compute(vol_dir, rv, level: int, dims, acc: Accumulator, *, threads: int = 4, progress=None) -> dict:
    """Feeds `acc` with the voxels of a region (region_voxels.RegionVoxels) and computes the groups its keys belong to:
    {values, exact, curves, settings}, cut to its keys."""
    from .stats_more import analyse
    groups = groups_of(acc.keys)
    more = analyse(vol_dir, rv, level, dims, groups, acc, threads=threads, progress=progress)
    more["values"] = {k: v if v is not None and np.isfinite(v) else None for k, v in more["values"].items() if k in acc.keys}
    more["exact"] = {k: v for k, v in more["exact"].items() if k in acc.keys}
    more["settings"]["groups"] = groups
    return more


def against(result: dict, reference: dict, name: str, region_id: Optional[int]) -> None:
    """Adds what compares a region with a reference region (its result, with mean and SD)."""
    mean, sd = reference["values"]["mean"], reference["values"]["sd"]
    got = {"snr": result["values"].get("mean"), "cnr": None, "reference_mean": mean, "reference_sd": sd}
    here = got["snr"]
    got["snr"] = here / sd if sd and here is not None else None
    got["cnr"] = abs(here - mean) / sd if sd and here is not None else None
    result["values"].update({k: v for k, v in got.items() if k in result["keys"]})
    result.setdefault("settings", {})["reference"] = {"id": region_id, "name": name}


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
