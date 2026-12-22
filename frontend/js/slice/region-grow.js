// Growing a region from a clicked voxel on one slice (Tools > Measure & regions > Grow): the range of values taken in, found by Otsu's
// method around the click, and the flood fill of the slice from the click over the values in that range. No DOM: unit-tested.
// The browser's fill is the preview; the server grows the saved region again from the same recipe (seed, range, connectivity:
// backend/app/helpers/region_stats.py grow_plane), on the voxels of the slice.

/** Half the side of the square around the click whose values Otsu's method splits (in pixels of the slice image). */
export const OTSU_HALF = 96;
const BINS = 256;

/**
 * Otsu's threshold of some values: the split of their histogram (256 bins over their range) that keeps the two classes
 * farthest apart. {t, mu0, mu1, min, max}: values below t are the low class (mean mu0), the others the high one (mu1).
 * Values that are not finite are skipped; null when no finite value is given.
 */
export function otsu(values) {
  let min = Infinity, max = -Infinity;
  for (const v of values) if (Number.isFinite(v)) { if (v < min) min = v; if (v > max) max = v; }
  if (min === Infinity) return null;
  if (max === min) return { t: min, mu0: min, mu1: min, min, max };
  const hist = new Float64Array(BINS);
  const w = (max - min) / BINS;
  for (const v of values) if (Number.isFinite(v)) hist[Math.min(BINS - 1, Math.floor((v - min) / w))]++;
  let total = 0, sumAll = 0;
  for (let i = 0; i < BINS; i++) { total += hist[i]; sumAll += hist[i] * (min + (i + 0.5) * w); }
  let n0 = 0, s0 = 0, best = -1, bestK = 1;
  for (let k = 1; k < BINS; k++) {          // the split before bin k
    n0 += hist[k - 1];
    s0 += hist[k - 1] * (min + (k - 0.5) * w);
    const n1 = total - n0;
    if (!n0 || !n1) continue;
    const between = n0 * n1 * (s0 / n0 - (sumAll - s0) / n1) ** 2;
    if (between > best) { best = between; bestK = k; }
  }
  const t = min + bestK * w;
  let c0 = 0, m0 = 0, c1 = 0, m1 = 0;
  for (const v of values) {
    if (!Number.isFinite(v)) continue;
    if (v < t) { c0++; m0 += v; } else { c1++; m1 += v; }
  }
  return { t, mu0: c0 ? m0 / c0 : min, mu1: c1 ? m1 / c1 : max, min, max };
}

/** The values of the square of half-side `half` around pixel (u, v) of a plane image ({data, width, height}). */
export function around(plane, u, v, half = OTSU_HALF) {
  const u0 = Math.max(0, u - half), u1 = Math.min(plane.width, u + half + 1);
  const v0 = Math.max(0, v - half), v1 = Math.min(plane.height, v + half + 1);
  const out = new Float64Array(Math.max(0, (u1 - u0) * (v1 - v0)));
  let k = 0;
  for (let y = v0; y < v1; y++) for (let x = u0; x < u1; x++) out[k++] = plane.data[y * plane.width + x];
  return out;
}

/**
 * The automatic range for a click whose value is `s`: the side of Otsu's threshold `s` is on, open towards the slice's
 * lowest or highest value (`lowest`, `highest`). `tolerance` (-0.5 .. 0.5) moves the threshold by that share of the gap
 * between the two classes' means: more than 0 takes in more, less than 0 less.
 * @returns {{lo: number, hi: number, side: "low" | "high"}}
 */
export function autoRange(split, s, lowest, highest, tolerance = 0) {
  const gap = Math.abs(split.mu1 - split.mu0);
  if (s < split.t) return { lo: Math.min(lowest, s), hi: Math.max(s, split.t + tolerance * gap), side: "low" };
  return { lo: Math.min(s, split.t - tolerance * gap), hi: Math.max(highest, s), side: "high" };
}

/** The lowest and highest finite values of a plane image. */
export function extent(data) {
  let lo = Infinity, hi = -Infinity;
  for (let i = 0; i < data.length; i++) { const v = data[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
  return { lo, hi };
}

/**
 * The flood fill of a plane image from pixel (u, v) over the pixels whose values are in [lo, hi] (4: through their sides;
 * 8: their corners too). null when the clicked pixel itself is out of the range. Otherwise the region cropped to its
 * bounding box: {bits (Uint8Array, 1 inside, rows of `w`), u0, v0, w, h, count, mean}.
 */
export function floodFill(plane, u, v, lo, hi, connectivity = 4) {
  const { data, width: W, height: H } = plane;
  const ok = (i) => { const x = data[i]; return x >= lo && x <= hi; };
  const start = v * W + u;
  if (u < 0 || v < 0 || u >= W || v >= H || !ok(start)) return null;
  const seen = new Uint8Array(W * H);
  const stack = new Int32Array(W * H);    // (each pixel is pushed at most once)
  let top = 0;
  stack[top++] = start;
  seen[start] = 1;
  let count = 0, ref = data[start], sum = 0;
  let minU = u, maxU = u, minV = v, maxV = v;
  const diag = connectivity === 8;
  while (top) {
    const i = stack[--top];
    const y = (i / W) | 0, x = i - y * W;
    count++;
    sum += data[i] - ref;
    if (x < minU) minU = x; if (x > maxU) maxU = x;
    if (y < minV) minV = y; if (y > maxV) maxV = y;
    for (let dy = -1; dy <= 1; dy++) {
      const yy = y + dy;
      if (yy < 0 || yy >= H) continue;
      for (let dx = -1; dx <= 1; dx++) {
        if ((!dx && !dy) || (!diag && dx && dy)) continue;
        const xx = x + dx;
        if (xx < 0 || xx >= W) continue;
        const j = yy * W + xx;
        if (!seen[j] && ok(j)) { seen[j] = 1; stack[top++] = j; }
      }
    }
  }
  const w = maxU - minU + 1, h = maxV - minV + 1;
  const bits = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const row = (minV + y) * W + minU;
    for (let x = 0; x < w; x++) if (seen[row + x] && ok(row + x)) bits[y * w + x] = 1;
  }
  return { bits, u0: minU, v0: minV, w, h, count, mean: ref + sum / count };
}

/** The server's run lengths (rows of `width`, starting with a run outside) as bits. */
export function runsToBits(runs, width, height) {
  const bits = new Uint8Array(width * height);
  let pos = 0;
  for (let k = 0; k < runs.length; k++) {
    if (k % 2) bits.fill(1, pos, pos + runs[k]);
    pos += runs[k];
  }
  return bits;
}

/**
 * RGBA pixels drawing a region's bits: its colour, lightly inside and fully on its edge (a pixel inside with a side
 * neighbour outside). For an ImageData of w x h.
 */
export function maskPixels(bits, w, h, color, fill = 0.32) {
  const n = parseInt(color.slice(1), 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  const out = new Uint8ClampedArray(w * h * 4);
  const at = (x, y) => (x >= 0 && y >= 0 && x < w && y < h ? bits[y * w + x] : 0);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!bits[y * w + x]) continue;
      const edge = !at(x - 1, y) || !at(x + 1, y) || !at(x, y - 1) || !at(x, y + 1);
      const k = (y * w + x) * 4;
      out[k] = r; out[k + 1] = g; out[k + 2] = b; out[k + 3] = Math.round(255 * (edge ? 0.95 : fill));
    }
  }
  return out;
}

/**
 * Where a region's bits cross a pane whose normal lies in the region's plane: the runs of bits along the line the pane's
 * slice cuts through the bits. `fixedAxis` is "u" (the pane's slice fixes a column, index `k`) or "v" (a row).
 * @returns {Array<[number, number]>} [first, last + 1) along the other axis, in pixels of the bits
 */
export function lineRuns(bits, w, h, fixedAxis, k) {
  const out = [];
  const n = fixedAxis === "u" ? h : w;
  if (k < 0 || k >= (fixedAxis === "u" ? w : h)) return out;
  let start = -1;
  for (let i = 0; i <= n; i++) {
    const on = i < n && (fixedAxis === "u" ? bits[i * w + k] : bits[k * w + i]);
    if (on && start < 0) start = i;
    else if (!on && start >= 0) { out.push([start, i]); start = -1; }
  }
  return out;
}
