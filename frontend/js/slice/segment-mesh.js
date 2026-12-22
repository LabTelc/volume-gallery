// "Mesh from volume": what is decided without a DOM. The person chooses a range of intensities; the slice views tint the
// voxels in it (the preview: slice-renderer.js, `segment`), and the server finds the surface of that range by marching
// cubes and makes it a mesh dataset (backend/app/helpers/volume_mesh.py). Unit-tested in tests/segment-mesh.test.mjs.

/**
 * Otsu's threshold of a histogram as the server stores it ({counts, min, max}: equal bins over [min, max]): the value that
 * best splits the voxels into two classes (it maximises the variance between them). A first bin that holds more than half
 * of all voxels (the empty space around a CT scan, stored as zeros) is left out, or it would decide alone. Returns a value
 * in data units (the upper edge of the last bin of the lower class), or null when the histogram cannot be split.
 */
import { tr } from "../i18n.js";

export function otsuThreshold(h) {
  const counts = h?.counts;
  if (!Array.isArray(counts) || counts.length < 2 || !(h.max > h.min)) return null;
  const total = counts.reduce((a, b) => a + b, 0);
  const first = counts[0] > total / 2 ? 1 : 0;
  let n = 0, sum = 0;
  for (let i = first; i < counts.length; i++) { n += counts[i]; sum += i * counts[i]; }
  if (!(n > 0)) return null;
  let wB = 0, sumB = 0, best = -1, bestK = -1;
  for (let k = first; k < counts.length - 1; k++) {
    wB += counts[k];
    sumB += k * counts[k];
    const wF = n - wB;
    if (wB === 0) continue;
    if (wF === 0) break;
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) ** 2;
    if (between > best) { best = between; bestK = k; }
  }
  if (bestK < 0) return null;
  return h.min + ((bestK + 1) * (h.max - h.min)) / counts.length;
}

/** The share of the voxels (of the histogram) in [lo, hi] (hi null: above lo), counting partial bins in proportion. */
export function fractionInRange(h, lo, hi) {
  const counts = h?.counts;
  if (!Array.isArray(counts) || !counts.length || !(h.max > h.min)) return null;
  const w = (h.max - h.min) / counts.length;
  const top = hi ?? Infinity;
  let inside = 0, total = 0;
  for (let i = 0; i < counts.length; i++) {
    const a = h.min + i * w, b = a + w;
    total += counts[i];
    const overlap = Math.max(0, Math.min(b, top) - Math.max(a, lo));
    inside += counts[i] * Math.min(1, overlap / w);
  }
  return total > 0 ? inside / total : null;
}

/** A number for the eye: integers for integer data, else four significant digits. */
export function niceValue(v, integer) {
  if (!Number.isFinite(v)) return "";
  return integer ? String(Math.round(v)) : String(+v.toPrecision(4));
}

/** The upper threshold the server is sent: null when it is at (or above) the top of the range, i.e. no upper bound. */
export function upperOrNull(hi, rangeMax) {
  return hi == null || !Number.isFinite(hi) || hi >= rangeMax ? null : hi;
}

/** "≥ 1200" or "1200–3400": a threshold as the server writes it in the mesh's default name. */
export function thresholdText(lo, hi) {
  const g = (v) => String(+(+v).toPrecision(6));
  return hi == null ? `\u2265 ${g(lo)}` : `${g(lo)}\u2013${g(hi)}`;
}

/** The name the server gives the mesh unless the person chooses one. */
export function defaultMeshName(title, lo, hi) {
  return tr("{title} mesh {thresholdText}", { title, thresholdText: thresholdText(lo, hi) }).slice(0, 120);
}

/** "12 k", "3.4 M": a count of triangles, short. */
export function shortCount(n) {
  if (!(n >= 0)) return "";
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)} M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)} k`;
  return String(Math.round(n));
}

/**
 * The body of POST /api/processing/volume-mesh/{id} (and of .../estimate, which reads only the first six). `o`: {level, lo,
 * hi, rangeMax, sigma, region, close, title, minFaces, keep, smooth, targetFaces}.
 */
export function meshRequestBody(o) {
  const body = { level: o.level, lo: o.lo, hi: upperOrNull(o.hi, o.rangeMax ?? Infinity), sigma: Math.max(0, +o.sigma || 0), close: o.close !== false };
  if (o.region) body.region = o.region;
  if (o.regionId != null && o.regionId !== "") body.region_id = Number(o.regionId);
  const name = (o.title || "").trim();
  if (name) body.title = name;
  for (const [key, from] of [["min_faces", "minFaces"], ["keep", "keep"], ["smooth", "smooth"], ["target_faces", "targetFaces"]]) {
    const v = Math.max(0, Math.floor(+o[from] || 0));
    if (v) body[key] = v;
  }
  return body;
}

/** The level offered first: the server's default, unless the person's choice is still one of the levels. */
export function pickMeshLevel(options, wanted) {
  if (wanted != null && options.levels.some((l) => l.level === wanted)) return wanted;
  return options.default_level;
}

/** "Level 1 — 512 × 512 × 400 (voxel 20 µm)" for the level list. */
export function meshLevelText(l, unit) {
  const size = Math.min(...l.voxel_size);
  return tr("Level {level} — {join} (voxel {x}{x2})", { level: l.level, join: l.dimensions.join(" \u00d7 "), x: +size.toPrecision(3), x2: unit ? ` ${unit}` : "" });
}

/** The estimate in a sentence (the server's VolumeMeshEstimate). */
export function estimateSentence(est, unit, formatDuration) {
  const pct = est.fraction * 100;
  const share = pct >= 10 ? pct.toFixed(0) : pct >= 0.1 ? pct.toFixed(1) : pct.toPrecision(1);
  const pieces = est.pieces > 1 ? tr(", in about {toLocaleString2} pieces", { toLocaleString2: est.pieces.toLocaleString("en") }) : "";
  const vol = est.inside_volume > 0 && unit ? ` (${(+est.inside_volume.toPrecision(3)).toLocaleString("en")} ${unit}\u00b3)` : "";
  return tr("{share} % of the voxels are inside{vol}. The surface would have about {shortCount} triangles{pieces}, and take about {formatDuration} on the server.", { share, vol, shortCount: shortCount(est.faces), pieces, formatDuration: formatDuration(est.seconds) });
}
