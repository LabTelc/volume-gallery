// Kernels, statistics and CPU reference implementations of the Filter layout's filters. No DOM, no WebGPU:
// unit-tested in frontend/tests/filter-kernels.test.mjs.
//
// The filters themselves run on the GPU (filter-pipeline.js). The functions here are the CPU mirror of those
// shaders, the way applyWindow() in geometry.js mirrors the display shader: they follow the same algorithm step
// by step (edge handling, the order of the passes, the pyramid of the background filter), so the debug
// self-test can compare the GPU's output with them and the tests can pin the behaviour down on small arrays.
// They are written for clarity, not speed, and work in float64 (the GPU in float32).
//
// Images are row-major arrays of width * height values. Edges: a coordinate outside the image is clamped to the
// nearest edge texel, as the display shader's texel() does.

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * The half of a normalised Gaussian kernel: weights w[0..r] for offsets 0..r (the kernel is w[|k|] for
 * k = -r..r), truncated at r = ceil(3 sigma) and scaled so that the whole kernel sums to 1.
 * sigma <= 0 is the identity ([1]).
 * @param {number} sigma  in texels
 * @param {number} [maxRadius]
 * @returns {Float64Array}
 */
export function gaussianKernel(sigma, maxRadius = 63) {
  if (!(sigma > 0)) return Float64Array.of(1);
  const r = Math.max(1, Math.min(maxRadius, Math.ceil(3 * sigma)));
  const w = new Float64Array(r + 1);
  let sum = 0;
  for (let k = 0; k <= r; k++) {
    w[k] = Math.exp(-(k * k) / (2 * sigma * sigma));
    sum += k ? 2 * w[k] : w[k];
  }
  for (let k = 0; k <= r; k++) w[k] /= sum;
  return w;
}

/** WGSL's smoothstep. */
export function smoothstep(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

// ------------------------------------------------------------------------------------------ statistics

const INT_BINS = {
  uint8: { bins: 256, offset: 0 },
  int8: { bins: 256, offset: 128 },
  uint16: { bins: 65536, offset: 0 },
  int16: { bins: 65536, offset: 32768 },
};
const FLOAT_BINS = 4096;

/**
 * For each row of a width x height image, the columns whose pixel centre lies inside a convex polygon of plane
 * coordinates (PaneGeometry.polygon(): pixel i covers [i, i + 1)). Used to leave out what is outside the volume
 * on a tilted plane (it is zero there, which would pull the low percentile down).
 * @returns {Int32Array} 2 * height: [c0, c1] per row, inclusive; c1 < c0 for a row with none
 */
export function polygonRowRanges(poly, width, height) {
  const out = new Int32Array(2 * height);
  for (let r = 0; r < height; r++) {
    const y = r + 0.5;
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < poly.length; i++) {
      const p = poly[i], q = poly[(i + 1) % poly.length];
      if ((p[1] - y) * (q[1] - y) > 0) continue; // the edge does not reach this row
      if (p[1] === q[1]) { lo = Math.min(lo, p[0], q[0]); hi = Math.max(hi, p[0], q[0]); continue; }
      const x = p[0] + ((y - p[1]) / (q[1] - p[1])) * (q[0] - p[0]);
      lo = Math.min(lo, x);
      hi = Math.max(hi, x);
    }
    if (!(lo <= hi)) { out[2 * r] = 0; out[2 * r + 1] = -1; continue; }
    out[2 * r] = Math.max(0, Math.ceil(lo - 0.5));
    out[2 * r + 1] = Math.min(width - 1, Math.floor(hi - 0.5));
  }
  return out;
}

/**
 * A window {center, width} from the lo-th and hi-th percentile of an image's values (histogram based: exact
 * for 8 / 16-bit data with one bin per value; 4096 bins between the minimum and the maximum for float data, so
 * the bounds are within 1/4096 of the range). A flat image gets a small non-zero width around its value.
 * @param {ArrayLike<number>} data
 * @param {string} dtype  "uint8" | "int8" | "uint16" | "int16" | "float32"
 * @param {number} [lo]  percent
 * @param {number} [hi]  percent
 * @param {{width?: number, ranges?: Int32Array}} [o]  ranges (see polygonRowRanges, with `width`): only those pixels count
 * @returns {{center: number, width: number} | null}  null when no pixel counts
 */
export function percentileWindow(data, dtype, lo = 0.5, hi = 99.5, { width = 0, ranges = null } = {}) {
  const each = (fn) => {
    if (!ranges || !width) { for (let i = 0; i < data.length; i++) fn(data[i]); return; }
    for (let r = 0; 2 * r < ranges.length; r++) {
      const base = r * width;
      for (let c = ranges[2 * r]; c <= ranges[2 * r + 1]; c++) fn(data[base + c]);
    }
  };
  const int = INT_BINS[dtype];
  let bins, offset = 0, vmin = 0, step = 1;
  if (int) {
    bins = int.bins;
    offset = int.offset;
  } else {
    vmin = Infinity;
    let vmax = -Infinity;
    each((v) => { if (Number.isFinite(v)) { if (v < vmin) vmin = v; if (v > vmax) vmax = v; } });
    if (vmin > vmax) return null;
    if (vmax === vmin) return { center: vmin, width: Math.max(Math.abs(vmin) * 1e-6, 1e-6) };
    bins = FLOAT_BINS;
    step = (vmax - vmin) / bins;
  }
  const hist = new Float64Array(bins);
  let n = 0;
  if (int) each((v) => { hist[v + offset]++; n++; });
  else each((v) => { if (Number.isFinite(v)) { hist[Math.min(bins - 1, Math.floor((v - vmin) / step))]++; n++; } });
  if (!n) return null;
  // the smallest bin by which at least p percent of the values have been counted
  const find = (p) => {
    const want = (clamp(p, 0, 100) / 100) * n;
    let acc = 0;
    for (let b = 0; b < bins; b++) { acc += hist[b]; if (acc >= want && acc > 0) return b; }
    return bins - 1;
  };
  const b0 = find(lo), b1 = find(hi);
  let a, z;
  if (int) { a = b0 - offset; z = b1 - offset; } // a value per bin
  else { a = vmin + b0 * step; z = vmin + (b1 + 1) * step; } // the lower edge of the low bin, the upper edge of the high one
  if (z - a <= 0) { // (nearly) every value is the same: a width of one step of the data around it
    return int ? { center: a, width: 1 } : { center: (a + z) / 2, width: Math.max(step, Math.abs(a) * 1e-6, 1e-6) };
  }
  return { center: (a + z) / 2, width: z - a };
}

// ------------------------------------------------------------------------------------- CPU reference filters

const at = (src, w, h, x, y) => src[clamp(y, 0, h - 1) * w + clamp(x, 0, w - 1)];

/** Median of the (2 radius + 1)^2 window around each pixel. */
export function medianRef(src, w, h, radius) {
  const out = new Float64Array(w * h);
  const win = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      win.length = 0;
      for (let dy = -radius; dy <= radius; dy++) for (let dx = -radius; dx <= radius; dx++) win.push(at(src, w, h, x + dx, y + dy));
      win.sort((a, b) => a - b);
      out[y * w + x] = win[(win.length - 1) / 2];
    }
  }
  return out;
}

/** One pass of a separable symmetric kernel (half weights `k`) along x (dir 0) or y (dir 1). */
export function convolve1d(src, w, h, k, dir) {
  const out = new Float64Array(w * h);
  const r = k.length - 1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = k[0] * at(src, w, h, x, y);
      for (let i = 1; i <= r; i++) {
        s += dir === 0
          ? k[i] * (at(src, w, h, x - i, y) + at(src, w, h, x + i, y))
          : k[i] * (at(src, w, h, x, y - i) + at(src, w, h, x, y + i));
      }
      out[y * w + x] = s;
    }
  }
  return out;
}

/** Gaussian blur: a horizontal then a vertical pass of gaussianKernel(sigma). */
export function gaussianRef(src, w, h, sigma) {
  const k = gaussianKernel(sigma);
  return convolve1d(convolve1d(src, w, h, k, 0), w, h, k, 1);
}

/** Sharpen 3 x 3: v + strength * (4v - up - down - left - right) / 4 (the kernel sums to 1: the mean is kept). */
export function sharpenRef(src, w, h, strength) {
  const out = new Float64Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = src[y * w + x];
      const lap = 4 * v - at(src, w, h, x, y - 1) - at(src, w, h, x, y + 1) - at(src, w, h, x - 1, y) - at(src, w, h, x + 1, y);
      out[y * w + x] = v + (strength * lap) / 4;
    }
  }
  return out;
}

/** The unsharp mask's response to a difference d: d itself, faded in over [0, threshold] when threshold > 0. */
export function softThreshold(d, threshold) {
  return threshold > 0 ? d * smoothstep(0, threshold, Math.abs(d)) : d;
}

/** Unsharp mask: v + amount * soft(v - gaussian(v, sigma)). threshold in data units. */
export function unsharpRef(src, w, h, { amount, sigma, threshold = 0 }) {
  const b = gaussianRef(src, w, h, sigma);
  const out = new Float64Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = src[i] + amount * softThreshold(src[i] - b[i], threshold);
  return out;
}

/** Largest sigma (texels) the background filter blurs with: the image is halved until sigma is at most this. */
export const FLATTEN_SIGMA_MAX = 8;

/** How many times an image is halved before a blur of `sigma` texels so that sigma / 2^k <= maxSigma. */
export function pyramidLevels(sigma, maxSigma) {
  let k = 0;
  while (sigma / 2 ** k > maxSigma && k < 16) k++;
  return k;
}

/** How many times the image is halved before the background blur of `sigma` texels (sigma / 2^k <= FLATTEN_SIGMA_MAX). */
export function flattenLevels(sigma) {
  return pyramidLevels(sigma, FLATTEN_SIGMA_MAX);
}

/** Halves an image: each texel the mean of a 2 x 2 block (clamped at the far edges of an odd size). */
export function downsample2(src, w, h) {
  const W = Math.ceil(w / 2), H = Math.ceil(h / 2);
  const out = new Float64Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      out[y * W + x] = (at(src, w, h, 2 * x, 2 * y) + at(src, w, h, 2 * x + 1, 2 * y) + at(src, w, h, 2 * x, 2 * y + 1) + at(src, w, h, 2 * x + 1, 2 * y + 1)) / 4;
    }
  }
  return { data: out, width: W, height: H };
}

/** Bilinear sample of an image at continuous texel coordinate (x, y) (texel i covers [i, i + 1)), edges clamped. */
export function bilinearAt(src, w, h, x, y) {
  const fx = x - 0.5, fy = y - 0.5;
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const tx = fx - x0, ty = fy - y0;
  const a = at(src, w, h, x0, y0), b = at(src, w, h, x0 + 1, y0), c = at(src, w, h, x0, y0 + 1), d = at(src, w, h, x0 + 1, y0 + 1);
  return (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty;
}

/**
 * The background of the flatten filter, as the GPU makes it: the image halved k = flattenLevels(sigma) times,
 * blurred there with sigma / 2^k, and read back at full size bilinearly. mean: the mean of the blurred coarse image.
 * @returns {{background: Float64Array, mean: number, levels: number}}
 */
export function flattenBackground(src, w, h, sigma) {
  const { full, coarse, levels } = pyramidBlur(src, w, h, sigma, FLATTEN_SIGMA_MAX);
  return { background: full, mean: meanOf(coarse.data), levels };
}

const meanOf = (a) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i]; return s / a.length; };

/** An image halved k times (k = 0: itself). */
export function pyramidDown(src, w, h, k) {
  let lvl = { data: src, width: w, height: h };
  for (let i = 0; i < k; i++) lvl = downsample2(lvl.data, lvl.width, lvl.height);
  return lvl;
}

/** Bilinear read of a level (halved k times) back at full size w x h. */
export function upsampleTo(level, w, h, k) {
  const f = 2 ** k;
  const out = new Float64Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out[y * w + x] = bilinearAt(level.data, level.width, level.height, (x + 0.5) / f, (y + 0.5) / f);
  return out;
}

/**
 * A large Gaussian blur as the GPU makes it: halved k = pyramidLevels(sigma, maxSigma) times, blurred there by
 * sigma / 2^k, read back bilinearly. coarse: the blurred level (its mean is the background's mean level).
 */
export function pyramidBlur(src, w, h, sigma, maxSigma) {
  const k = pyramidLevels(sigma, maxSigma);
  const lvl = pyramidDown(src, w, h, k);
  const coarse = { data: gaussianRef(lvl.data, lvl.width, lvl.height, sigma / 2 ** k), width: lvl.width, height: lvl.height };
  return { full: upsampleTo(coarse, w, h, k), coarse, levels: k };
}

/** The guard of the divide mode against a background of (nearly) zero, relative to the mean level. */
export const flattenEpsilon = (mean) => 1e-6 * Math.max(Math.abs(mean), 1);

/** Flatten background: subtract (v - B + mean(B)) or divide (v * mean(B) / max(B, eps)). */
export function flattenRef(src, w, h, { sigma, mode = "subtract" }) {
  const { background: B, mean } = flattenBackground(src, w, h, sigma);
  const out = new Float64Array(w * h);
  const eps = flattenEpsilon(mean);
  for (let i = 0; i < out.length; i++) out[i] = mode === "divide" ? (src[i] * mean) / Math.max(B[i], eps) : src[i] - B[i] + mean;
  return out;
}

// ----------------------------------------------------------------------------------- patch 2: image filters

/**
 * Edge-preserving smooth (bilateral): each pixel the weighted mean of its (2 radius + 1)^2 window, weight
 * exp(-d^2 / (2 sigmaSpace^2)) * exp(-delta^2 / (2 sigmaRange^2)) (d: distance in texels, delta: value difference).
 */
export function bilateralRef(src, w, h, { radius, sigmaSpace, sigmaRange }) {
  const out = new Float64Array(w * h);
  const ks = 1 / (2 * sigmaSpace * sigmaSpace), kr = 1 / (2 * sigmaRange * sigmaRange);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = src[y * w + x];
      let sw = 0, sv = 0;
      for (let dy = -radius; dy <= radius; dy++) {
        for (let dx = -radius; dx <= radius; dx++) {
          const q = at(src, w, h, x + dx, y + dy);
          const wt = Math.exp(-(dx * dx + dy * dy) * ks - (q - v) * (q - v) * kr);
          sw += wt;
          sv += wt * q;
        }
      }
      out[y * w + x] = sv / sw;
    }
  }
  return out;
}

/** Mean of the (2 r + 1)^2 window around each pixel (edges clamped), as two separable running sums. */
export function boxMeanRef(src, w, h, r) {
  const n = 2 * r + 1;
  const tmp = new Float64Array(w * h), out = new Float64Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let s = 0; for (let k = -r; k <= r; k++) s += at(src, w, h, x + k, y); tmp[y * w + x] = s / n; }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let s = 0; for (let k = -r; k <= r; k++) s += at(tmp, w, h, x, y + k); out[y * w + x] = s / n; }
  return out;
}

/**
 * Self-guided filter (He et al.): a = var / (var + eps), b = mean (1 - a) in each window, q = box(a) v + box(b).
 * `shift` (any constant; the GPU uses the window centre) is subtracted first and added back: the result is the
 * same, but the squares stay small in float32.
 */
export function guidedRef(src, w, h, { radius, eps, shift = 0 }) {
  const n = w * h;
  const I = new Float64Array(n), I2 = new Float64Array(n);
  for (let i = 0; i < n; i++) { I[i] = src[i] - shift; I2[i] = I[i] * I[i]; }
  const mean = boxMeanRef(I, w, h, radius), corr = boxMeanRef(I2, w, h, radius);
  const a = new Float64Array(n), b = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const v = Math.max(corr[i] - mean[i] * mean[i], 0);
    a[i] = v / (v + eps);
    b[i] = mean[i] - a[i] * mean[i];
  }
  const ma = boxMeanRef(a, w, h, radius), mb = boxMeanRef(b, w, h, radius);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = ma[i] * I[i] + mb[i] + shift;
  return out;
}

export const CLAHE_BINS = 256;

/** The tile grid of CLAHE: square tiles, `tiles` across the longer side. */
export function claheGrid(w, h, tiles) {
  const size = Math.ceil(Math.max(w, h) / tiles);
  return { size, nx: Math.ceil(w / size), ny: Math.ceil(h / size) };
}

/**
 * The mapping of one tile: the clip-limited cumulative histogram at the 257 bin edges, E[0] = 0 .. E[256] = 1.
 * counts: CLAHE_BINS counts of the tile's values inside the range; clip: the clip limit in multiples of the mean
 * bin count; what the clip removes is spread evenly over all bins.
 */
export function claheCurve(counts, clip) {
  const B = CLAHE_BINS;
  let n = 0;
  for (let b = 0; b < B; b++) n += counts[b];
  const E = new Float64Array(B + 1);
  if (!n) { for (let b = 0; b <= B; b++) E[b] = b / B; return E; }
  const limit = (clip * n) / B;
  let excess = 0;
  for (let b = 0; b < B; b++) excess += Math.max(0, counts[b] - limit);
  const add = excess / B;
  for (let b = 0; b < B; b++) E[b + 1] = E[b] + (Math.min(counts[b], limit) + add) / n;
  return E;
}

/** Evaluates a tile curve E at t (0..1): linear inside the bin. */
export function claheEval(E, t) {
  const fb = t * CLAHE_BINS;
  const b = Math.min(CLAHE_BINS - 1, Math.floor(fb));
  return E[b] + (fb - b) * (E[b + 1] - E[b]);
}

/**
 * Local contrast (CLAHE) in the fixed range [lo, hi] (the slice's 0.5 / 99.5 percentiles): per tile a
 * clip-limited equalisation curve, each pixel the bilinear mix of the curves of the four tiles whose centres
 * surround it; values outside the range pass unchanged, values inside stay inside.
 */
export function claheRef(src, w, h, { clip, tiles, lo, hi }) {
  const { size, nx, ny } = claheGrid(w, h, tiles);
  const span = hi - lo;
  const curves = [];
  for (let ty = 0; ty < ny; ty++) {
    for (let tx = 0; tx < nx; tx++) {
      const counts = new Float64Array(CLAHE_BINS);
      for (let y = ty * size; y < Math.min(h, (ty + 1) * size); y++) {
        for (let x = tx * size; x < Math.min(w, (tx + 1) * size); x++) {
          const v = src[y * w + x];
          if (v < lo || v > hi) continue;
          counts[Math.min(CLAHE_BINS - 1, Math.floor(((v - lo) / span) * CLAHE_BINS))]++;
        }
      }
      curves.push(claheCurve(counts, clip));
    }
  }
  const out = new Float64Array(w * h);
  for (let y = 0; y < h; y++) {
    const gy = (y + 0.5) / size - 0.5, y0 = Math.floor(gy), fy = gy - y0;
    const ya = clamp(y0, 0, ny - 1), yb = clamp(y0 + 1, 0, ny - 1);
    for (let x = 0; x < w; x++) {
      const v = src[y * w + x];
      if (v < lo || v > hi) { out[y * w + x] = v; continue; }
      const t = (v - lo) / span;
      const gx = (x + 0.5) / size - 0.5, x0 = Math.floor(gx), fx = gx - x0;
      const xa = clamp(x0, 0, nx - 1), xb = clamp(x0 + 1, 0, nx - 1);
      const c = (i, j) => claheEval(curves[j * nx + i], t);
      const f = (c(xa, ya) * (1 - fx) + c(xb, ya) * fx) * (1 - fy) + (c(xa, yb) * (1 - fx) + c(xb, yb) * fx) * fy;
      out[y * w + x] = lo + f * span;
    }
  }
  return out;
}

/** Largest sigma (texels) the multi-scale filter blurs with directly; larger blurs work on halved copies. */
export const MULTISCALE_SIGMA_MAX = 4;

/**
 * Multi-scale detail: L0 = v, L1..L3 Gaussians of sigma s1 < s2 < s3; out = L3 + gc (L2 - L3) + gm (L1 - L2) +
 * gf (L0 - L1). All gains 1 telescope to L0 exactly, whatever the blurs.
 */
export function multiscaleRef(src, w, h, { fine, medium, coarse, s1, s2, s3 }) {
  const L1 = pyramidBlur(src, w, h, s1, MULTISCALE_SIGMA_MAX).full;
  const L2 = pyramidBlur(src, w, h, s2, MULTISCALE_SIGMA_MAX).full;
  const L3 = pyramidBlur(src, w, h, s3, MULTISCALE_SIGMA_MAX).full;
  const out = new Float64Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = L3[i] + coarse * (L2[i] - L3[i]) + medium * (L1[i] - L2[i]) + fine * (src[i] - L1[i]);
  return out;
}

/** Fewest samples whose mean and spread count as a profile value (fewer: no correction there). */
export const PROFILE_MIN_SAMPLES = 8;

/** Mean of the samples within 2.5 standard deviations of the plain mean (all of them for a spread of 0). */
export function robustMean(values) {
  const n = values.length;
  if (n < PROFILE_MIN_SAMPLES) return null;
  let s = 0, s2 = 0;
  for (const v of values) { s += v; s2 += v * v; }
  const m = s / n;
  const sd = Math.sqrt(Math.max(0, s2 / n - m * m));
  let rs = 0, rn = 0;
  for (const v of values) if (Math.abs(v - m) <= 2.5 * sd) { rs += v; rn++; }
  return rn ? rs / rn : m;
}

/**
 * The smooth version of a profile at each entry: a weighted local linear fit (Gaussian weights, sigma = width / 6,
 * over `width` samples) of the valid neighbours, read at the entry itself. In the middle of a profile it is the
 * weighted mean; at the ends (or next to gaps) it follows a slope instead of being pulled towards one side.
 */
export function profileFit(profile, width) {
  const n = profile.length;
  const r = Math.max(1, (width - 1) / 2), sigma = Math.max(width / 6, 0.5);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let S = 0, Sk = 0, Skk = 0, Sm = 0, Skm = 0;
    for (let k = -r; k <= r; k++) {
      const j = i + k;
      if (j < 0 || j >= n || profile[j] === null) continue;
      const wt = Math.exp(-(k * k) / (2 * sigma * sigma));
      S += wt; Sk += wt * k; Skk += wt * k * k; Sm += wt * profile[j]; Skm += wt * k * profile[j];
    }
    const det = S * Skk - Sk * Sk;
    out[i] = !S ? 0 : det > 1e-9 * S * S ? (Sm * Skk - Sk * Skm) / det : Sm / S;
  }
  return out;
}

/** Robust clipping of the smoothing's input: residuals beyond this many mean absolute deviations are cut. */
export const PROFILE_CLIP = 2.5;
/** How many times the smooth version is fitted (each pass cuts around the previous one). */
export const PROFILE_PASSES = 3;

/**
 * profile - its robust smooth version. The smooth version is fitted PROFILE_PASSES times (profileFit): each time
 * after the first on the profile with its residuals from the previous fit cut at PROFILE_CLIP mean absolute deviations, so the rings or
 * stripes themselves (narrow peaks) do not leak into the smooth version and leave no halo around them; a smooth
 * profile is not changed by the cut. Invalid entries (null) give 0: nothing is corrected there.
 */
export function profileResidual(profile, width, passes = PROFILE_PASSES) {
  const n = profile.length;
  let smooth = profileFit(profile, width);
  for (let p = 1; p < passes; p++) {
    let mad = 0, cnt = 0;
    for (let i = 0; i < n; i++) if (profile[i] !== null) { mad += Math.abs(profile[i] - smooth[i]); cnt++; }
    const lim = PROFILE_CLIP * (cnt ? mad / cnt : 0);
    const s = smooth;
    smooth = profileFit(profile.map((m, i) => (m === null ? null : s[i] + clamp(m - s[i], -lim, lim))), width);
  }
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) if (profile[i] !== null) out[i] = profile[i] - smooth[i];
  return out;
}

/** Samples on the circle of radius r around (cx, cy) (texel coordinates): max(64, round(2 pi r)). */
export const ringSamples = (r) => Math.max(64, Math.round(2 * Math.PI * r));

/** The radii ring suppression works on: 0 .. the distance from the centre to the farthest corner. */
export function ringMaxRadius(w, h, cx, cy) {
  return Math.ceil(Math.max(Math.hypot(cx, cy), Math.hypot(w - cx, cy), Math.hypot(cx, h - cy), Math.hypot(w - cx, h - cy)));
}

/**
 * Ring suppression: for each radius (1-texel steps) the robust mean of the circle's samples (bilinear, inside
 * the image only); ring = that profile minus its smooth version; out = v - strength * ring(r), r of the pixel
 * centre, linear between radii. cx, cy: the centre as fractions of the image's width and height.
 */
export function ringRef(src, w, h, { strength, smooth, cx, cy }) {
  const Cx = cx * w, Cy = cy * h;
  const R = ringMaxRadius(w, h, Cx, Cy);
  const prof = [];
  for (let r = 0; r <= R; r++) {
    const N = ringSamples(r), vals = [];
    for (let j = 0; j < N; j++) {
      const th = (2 * Math.PI * j) / N;
      const px = Cx + r * Math.cos(th), py = Cy + r * Math.sin(th);
      if (px < 0 || py < 0 || px > w || py > h) continue;
      vals.push(bilinearAt(src, w, h, px, py));
    }
    prof.push(robustMean(vals));
  }
  const ring = profileResidual(prof, smooth);
  const out = new Float64Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const d = Math.hypot(x + 0.5 - Cx, y + 0.5 - Cy);
      const i0 = Math.min(R, Math.floor(d)), i1 = Math.min(R, i0 + 1), t = d - Math.floor(d);
      out[y * w + x] = src[y * w + x] - strength * (ring[i0] * (1 - t) + ring[i1] * t);
    }
  }
  return out;
}

/**
 * Destripe: the robust mean of every column (rows: every row) is the profile; stripe = profile minus its smooth
 * version over `width` columns; out = v - strength * stripe.
 */
export function destripeRef(src, w, h, { rows, width, strength }) {
  const n = rows ? h : w, len = rows ? w : h;
  const prof = [];
  for (let i = 0; i < n; i++) {
    const vals = new Array(len);
    for (let k = 0; k < len; k++) vals[k] = rows ? src[i * w + k] : src[k * w + i];
    prof.push(robustMean(vals));
  }
  const stripe = profileResidual(prof, width);
  const out = new Float64Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out[y * w + x] = src[y * w + x] - strength * stripe[rows ? y : x];
  return out;
}

/** Largest ball radius (texels) the rolling ball works with directly; larger ones on halved copies. */
export const BALL_RADIUS_MAX = 16;

/** The half-lengths of the octagon's segments for a ball of radius R: axis lines a, diagonal lines b (steps). */
export function octagonSegments(R) {
  return { a: Math.max(0, Math.round((Math.SQRT2 - 1) * R)), b: Math.max(0, Math.round((1 - Math.SQRT1_2) * R)) };
}

/** Min (max) over the segment of half-length `half` along direction (dx, dy) through each pixel, clipped to the image. */
export function lineExtremum(src, w, h, dx, dy, half, max) {
  const out = new Float64Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let m = src[y * w + x];
      for (let t = -half; t <= half; t++) {
        const px = x + t * dx, py = y + t * dy;
        if (px < 0 || py < 0 || px >= w || py >= h) continue;
        const v = src[py * w + px];
        m = max ? Math.max(m, v) : Math.min(m, v);
      }
      out[y * w + x] = m;
    }
  }
  return out;
}

const LINES = [[1, 0], [0, 1], [1, 1], [1, -1]];

/** Erosion (max = false) or dilation with the octagon of radius R: four line passes. */
export function octagonMorph(src, w, h, R, max) {
  const { a, b } = octagonSegments(R);
  let cur = src;
  LINES.forEach(([dx, dy], i) => { cur = lineExtremum(cur, w, h, dx, dy, i < 2 ? a : b, max); });
  return cur;
}

/**
 * Rolling-ball background: the opening (erosion, then dilation) with an octagon of `radius` texels, on a
 * halved copy while the radius exceeds BALL_RADIUS_MAX, read back bilinearly; then the flatten rule.
 * @returns {{background: Float64Array, mean: number, levels: number}}
 */
export function rollingBallBackground(src, w, h, radius) {
  const k = pyramidLevels(radius, BALL_RADIUS_MAX);
  const lvl = pyramidDown(src, w, h, k);
  const R = radius / 2 ** k;
  const opened = octagonMorph(octagonMorph(lvl.data, lvl.width, lvl.height, R, false), lvl.width, lvl.height, R, true);
  const coarse = { data: opened, width: lvl.width, height: lvl.height };
  return { background: upsampleTo(coarse, w, h, k), mean: meanOf(opened), levels: k };
}

export function rollingBallRef(src, w, h, { radius, mode = "subtract" }) {
  const { background: B, mean } = rollingBallBackground(src, w, h, radius);
  const eps = flattenEpsilon(mean);
  const out = new Float64Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = mode === "divide" ? (src[i] * mean) / Math.max(B[i], eps) : src[i] - B[i] + mean;
  return out;
}

// ------------------------------------------------------------------------------------------------- the slab

/** Combines planes (equal-length arrays) pixel by pixel: "average" | "max" | "min" | "median" (an even count: the mean of the middle two). */
export function slabCombineRef(planes, mode) {
  const n = planes.length, len = planes[0].length;
  const out = new Float64Array(len);
  const tmp = new Float64Array(n);
  for (let i = 0; i < len; i++) {
    if (mode === "median") {
      for (let k = 0; k < n; k++) tmp[k] = planes[k][i];
      tmp.sort();
      out[i] = n % 2 ? tmp[(n - 1) / 2] : (tmp[n / 2 - 1] + tmp[n / 2]) / 2;
      continue;
    }
    let v = planes[0][i];
    for (let k = 1; k < n; k++) {
      const q = planes[k][i];
      if (mode === "max") v = Math.max(v, q);
      else if (mode === "min") v = Math.min(v, q);
      else v += q;
    }
    out[i] = mode === "average" ? v / n : v;
  }
  return out;
}

/**
 * The slices of a slab: `thickness` (odd) slices centred on slice `index` of a stack of `count`; at the ends of
 * the volume only the ones that exist (so the slab is thinner there, not padded).
 * @returns {number[]} slice indices, ascending
 */
export function slabIndices(index, count, thickness) {
  const half = Math.floor(Math.max(1, thickness) / 2);
  const out = [];
  for (let k = index - half; k <= index + half; k++) if (k >= 0 && k < count) out.push(k);
  return out;
}

/** A point moved by t (physical) along the unit normal n: voxel coordinates in, voxel coordinates out. */
export function offsetAlongNormal(pos, n, spacing, t) {
  return { x: pos.x + (n[0] * t) / spacing.x, y: pos.y + (n[1] * t) / spacing.y, z: pos.z + (n[2] * t) / spacing.z };
}

/** The working memory a slab may take on the GPU. */
export const SLAB_MEMORY_CAP = 512e6;

/**
 * The largest thickness (odd, at most `thickness`) whose working memory fits `cap`: average / max / min keep two
 * float accumulators, one plane texture and two planes in flight on the CPU, whatever the thickness; median keeps
 * every plane as a float layer.
 * @returns {{thickness: number, clamped: boolean, bytes: number}}
 */
export function slabMemoryClamp({ width, height, mode, thickness, bytesPerVoxel = 2, cap = SLAB_MEMORY_CAP }) {
  const px = width * height;
  const bytes = (t) => (mode === "median" ? px * (4 * t + 4 + 3 * bytesPerVoxel) : px * (8 + 3 * bytesPerVoxel));
  let t = thickness;
  while (t > 1 && bytes(t) > cap) t -= 2;
  if (t > 1 && bytes(t) > cap) t = 1;
  return { thickness: t, clamped: t !== thickness, bytes: t > 1 ? bytes(t) : 0 };
}

// --------------------------------------------------------------------------------------------- analysis

/** Scharr gradient magnitude per texel (the 3-10-3 kernel over a central difference, divided by 32). */
export function scharrMagnitude(S, w, h) {
  const out = new Float64Array(w * h);
  const g = (x, y) => at(S, w, h, x, y);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const gx = (3 * (g(x + 1, y - 1) - g(x - 1, y - 1)) + 10 * (g(x + 1, y) - g(x - 1, y)) + 3 * (g(x + 1, y + 1) - g(x - 1, y + 1))) / 32;
      const gy = (3 * (g(x - 1, y + 1) - g(x - 1, y - 1)) + 10 * (g(x, y + 1) - g(x, y - 1)) + 3 * (g(x + 1, y + 1) - g(x + 1, y - 1))) / 32;
      out[y * w + x] = Math.hypot(gx, gy);
    }
  }
  return out;
}

/** Below this smoothing sigma (texels) the edge map uses the image as it is. */
export const EDGE_MIN_SIGMA = 0.2;
/** Largest sigma the band-pass blurs with directly (as the background filter). */
export const DOG_SIGMA_MAX = 8;

/**
 * The analysis image (before the blend), in data units placed inside the window so it is visible whatever the
 * data type. lo = centre - width / 2.
 *   edges:    lo + clamp(gain * m / (0.25 W), 0, 1) W              m: Scharr magnitude of gaussian(v, sigma)
 *   log:      centre + clamp(gain * L / (0.1 W), -1, 1) W / 2      L = sigma^2 * laplacian(gaussian(v, sigma))
 *   variance: lo + clamp(gain * s / (0.25 W), 0, 1) W              s: standard deviation in the box
 *   dog:      centre + clamp(gain * (G_small - G_large) / (0.25 W), -1, 1) W / 2
 */
export function analysisImageRef(src, w, h, a) {
  const W = a.width, lo = a.center - W / 2;
  const out = new Float64Array(w * h);
  if (a.id === "edges") {
    const S = a.sigma >= EDGE_MIN_SIGMA ? gaussianRef(src, w, h, a.sigma) : src;
    const m = scharrMagnitude(S, w, h);
    for (let i = 0; i < out.length; i++) out[i] = lo + clamp((a.gain * m[i]) / (0.25 * W), 0, 1) * W;
  } else if (a.id === "log") {
    const G = gaussianRef(src, w, h, a.sigma);
    const s2 = a.sigma * a.sigma;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const L = s2 * (at(G, w, h, x + 1, y) + at(G, w, h, x - 1, y) + at(G, w, h, x, y + 1) + at(G, w, h, x, y - 1) - 4 * G[y * w + x]);
        out[y * w + x] = a.center + clamp((a.gain * L) / (0.1 * W), -1, 1) * (W / 2);
      }
    }
  } else if (a.id === "variance") {
    // around the window centre: the squares stay small (float32 on the GPU)
    const d = Float64Array.from(src, (v) => v - a.center);
    const m1 = boxMeanRef(d, w, h, a.radius), m2 = boxMeanRef(Float64Array.from(d, (v) => v * v), w, h, a.radius);
    for (let i = 0; i < out.length; i++) {
      const s = Math.sqrt(Math.max(0, m2[i] - m1[i] * m1[i]));
      out[i] = lo + clamp((a.gain * s) / (0.25 * W), 0, 1) * W;
    }
  } else {
    const A = pyramidBlur(src, w, h, a.small, DOG_SIGMA_MAX).full, B = pyramidBlur(src, w, h, a.large, DOG_SIGMA_MAX).full;
    for (let i = 0; i < out.length; i++) out[i] = a.center + clamp((a.gain * (A[i] - B[i])) / (0.25 * W), -1, 1) * (W / 2);
  }
  return out;
}

/** The chain's output blended with its analysis image: src + blend (analysis - src). */
export function analysisRef(src, w, h, a) {
  const A = analysisImageRef(src, w, h, a);
  const out = new Float64Array(w * h);
  for (let i = 0; i < out.length; i++) out[i] = src[i] + a.blend * (A[i] - src[i]);
  return out;
}

// --------------------------------------------------------------------------------------- display curves

/**
 * The tone curve on a windowed value x (0..1), as the display shader applies it before gamma.
 * sigmoid: a logistic of slope a = 12 |contrast| around `midpoint`, rescaled so 0 -> 0 and 1 -> 1; a negative
 * contrast is its inverse (flattens the mid-tones); contrast 0 is the identity. log: ln(1 + 99 x) / ln(100).
 * sqrt: the square root.
 */
export function toneCurve(x, mode, contrast = 0, midpoint = 0.5) {
  if (mode === "log") return Math.log1p(99 * x) / Math.log(100);
  if (mode === "sqrt") return Math.sqrt(Math.max(0, x));
  if (contrast === 0) return x;
  const a = 12 * Math.abs(contrast);
  const s = (t) => 1 / (1 + Math.exp(-a * (t - midpoint)));
  const s0 = s(0), s1 = s(1);
  if (contrast > 0) return (s(x) - s0) / (s1 - s0);
  const y = s0 + x * (s1 - s0);
  return clamp(midpoint - Math.log(1 / y - 1) / a, 0, 1);
}

export const EQUALISE_SIZE = 256;

/**
 * The equalisation curve of values inside [lo, hi]: EQUALISE_SIZE samples of the cumulative histogram (256 bins)
 * at t = i / (EQUALISE_SIZE - 1): monotonic, curve[0] = 0, curve[last] = 1; the identity when no value counts.
 * @param {{width?: number, ranges?: Int32Array}} [o]  only those pixels count (see polygonRowRanges)
 * @returns {Float32Array}
 */
export function equaliseCurve(data, lo, hi, { width = 0, ranges = null } = {}) {
  const B = 256, S = EQUALISE_SIZE;
  const hist = new Float64Array(B);
  let n = 0;
  const span = hi - lo;
  const add = (v) => {
    if (!(v >= lo && v <= hi) || !(span > 0)) return;
    hist[Math.min(B - 1, Math.floor(((v - lo) / span) * B))]++;
    n++;
  };
  if (ranges && width) {
    for (let r = 0; 2 * r < ranges.length; r++) for (let c = ranges[2 * r]; c <= ranges[2 * r + 1]; c++) add(data[r * width + c]);
  } else {
    for (let i = 0; i < data.length; i++) add(data[i]);
  }
  const curve = new Float32Array(S);
  if (!n) { for (let i = 0; i < S; i++) curve[i] = i / (S - 1); return curve; }
  const E = new Float64Array(B + 1);
  for (let b = 0; b < B; b++) E[b + 1] = E[b] + hist[b];
  for (let i = 0; i < S; i++) {
    const fb = (i / (S - 1)) * B;
    const b = Math.min(B - 1, Math.floor(fb));
    curve[i] = (E[b] + (fb - b) * hist[b]) / n;
  }
  curve[0] = 0;
  curve[S - 1] = 1;
  return curve;
}

/** A curve (equaliseCurve) applied to x (0..1) like the shader: linear between samples, blended by strength. */
export function applyCurve(curve, x, strength = 1) {
  const f = clamp(x, 0, 1) * (curve.length - 1);
  const i = Math.min(curve.length - 2, Math.floor(f));
  const y = curve[i] + (f - i) * (curve[i + 1] - curve[i]);
  return x + strength * (y - x);
}

// --------------------------------------------------------------------------------------------- export bands

/**
 * Horizontal bands of an image of `height` rows: each { r0, r1 } (the rows it delivers, r1 exclusive) and
 * { y0, y1 } (the rows it reads: r0 - halo .. r1 + halo, clamped). One band when it all fits.
 */
export function bandSplit(height, bandRows, halo) {
  const rows = Math.max(1, Math.floor(bandRows));
  const out = [];
  for (let r0 = 0; r0 < height; r0 += rows) {
    const r1 = Math.min(height, r0 + rows);
    out.push({ r0, r1, y0: Math.max(0, r0 - halo), y1: Math.min(height, r1 + halo) });
  }
  return out;
}

/**
 * Runs resolved steps (filter-chain.js resolveChain) in order, like the GPU's stage 1.
 * @returns {Float64Array}
 */
export function applyStepsRef(src, w, h, steps) {
  let cur = Float64Array.from(src);
  for (const s of steps) {
    if (s.id === "median") cur = medianRef(cur, w, h, s.radius);
    else if (s.id === "gaussian") cur = gaussianRef(cur, w, h, s.sigma);
    else if (s.id === "sharpen") cur = sharpenRef(cur, w, h, s.strength);
    else if (s.id === "unsharp") cur = unsharpRef(cur, w, h, s);
    else if (s.id === "flatten") cur = flattenRef(cur, w, h, s);
    else if (s.id === "rollingball") cur = rollingBallRef(cur, w, h, s);
    else if (s.id === "bilateral") cur = bilateralRef(cur, w, h, s);
    else if (s.id === "guided") cur = guidedRef(cur, w, h, s);
    else if (s.id === "clahe") cur = claheRef(cur, w, h, s);
    else if (s.id === "multiscale") cur = multiscaleRef(cur, w, h, s);
    else if (s.id === "ring") cur = ringRef(cur, w, h, s);
    else if (s.id === "destripe") cur = destripeRef(cur, w, h, s);
    else throw new Error(`No CPU reference for filter ${s.id}`);
  }
  return cur;
}
