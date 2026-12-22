// The heavy (Apply) filters of the Filter layout and what they share: the noise estimate, the region and halo of a
// job, when a cached result is still valid, how big the next GPU batch may be, the edge-width fit, and the CPU
// references of every filter of patch 3. No DOM, no WebGPU: unit-tested in frontend/tests/filter-heavy.test.mjs.
//
// As in filter-kernels.js, the CPU references mirror the GPU passes step by step (edges clamped, the same order of
// operations), so the debug self-test can compare them; they work in float64 and are written for clarity.

import { tr } from "../i18n.js";
import { gaussianRef, polygonRowRanges } from "./filter-kernels.js";

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const at = (src, w, h, x, y) => src[clamp(y, 0, h - 1) * w + clamp(x, 0, w - 1)];

// ------------------------------------------------------------------------------------------- noise estimate

/**
 * The noise of a slice (standard deviation, data units) by Immerkaer's estimator, on every second pixel of each
 * row and column (independent noise stays independent; a quarter of the work):
 *   sigma = sqrt(pi / 2) / (6 n) * sum |I * N|,  N = [[1, -2, 1], [-2, 4, -2], [1, -2, 1]]
 * over the n interior points of the subsampled grid. The kernel cancels any plane (and most smooth structure),
 * so what is left is noise. `ranges` (polygonRowRanges): only points whose 3 x 3 neighbourhood is inside count
 * (the zeros outside a tilted cut are not noise).
 * @returns {number} 0 for an image too small to tell
 */
export function noiseSigma(data, w, h, { ranges = null } = {}) {
  const W = Math.ceil(w / 2), H = Math.ceil(h / 2);
  if (W < 3 || H < 3) return 0;
  const inside = (x, y) => !ranges || (x >= ranges[2 * y] && x <= ranges[2 * y + 1]);
  let sum = 0, n = 0;
  for (let j = 1; j < H - 1; j++) {
    for (let i = 1; i < W - 1; i++) {
      const x = 2 * i, y = 2 * j;
      if (x + 2 >= w || y + 2 >= h) continue;
      if (ranges && !(inside(x - 2, y - 2) && inside(x + 2, y - 2) && inside(x - 2, y + 2) && inside(x + 2, y + 2) && inside(x, y))) continue;
      const g = (dx, dy) => data[(y + 2 * dy) * w + x + 2 * dx];
      const v = g(-1, -1) - 2 * g(0, -1) + g(1, -1) - 2 * g(-1, 0) + 4 * g(0, 0) - 2 * g(1, 0) + g(-1, 1) - 2 * g(0, 1) + g(1, 1);
      sum += Math.abs(v);
      n++;
    }
  }
  return n ? (Math.sqrt(Math.PI / 2) / (6 * n)) * sum : 0;
}

/** The smallest and largest value of a slice (pixels in `ranges` only, when given). */
export function planeExtent(data, w, { ranges = null } = {}) {
  let lo = Infinity, hi = -Infinity;
  const take = (v) => { if (Number.isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; } };
  if (ranges) for (let r = 0; 2 * r < ranges.length; r++) for (let c = ranges[2 * r]; c <= ranges[2 * r + 1]; c++) take(data[r * w + c]);
  else for (let i = 0; i < data.length; i++) take(data[i]);
  return lo <= hi ? { min: lo, max: hi } : { min: 0, max: 0 };
}

export { polygonRowRanges };

// ---------------------------------------------------------------------------------------- region and halo

/** A heavy job covers the whole slice when it is this small (panning then never makes it stale). */
export const WHOLE_PLANE_PIXELS = 1e6;
/** ... and never more than this many pixels at once (the interface asks to zoom in). */
export const MAX_JOB_PIXELS = 4e6;
/** The halo around the visible area, at most (texels). */
export const MAX_HALO = 64;

/**
 * The region a heavy job computes: the visible area (clipped to the slice) as the core, plus a halo of
 * min(MAX_HALO, the filter's reach) on each side, clamped to the slice; the whole slice when it is small.
 * @param {{view: {u0, v0, width, height}, width: number, height: number, reach: number}} o  view: the visible
 *   area in texels (SliceViews.exportRegion("visible")); reach: the filter's radius of influence (texels)
 * @returns {{ok: boolean, whole?: boolean, core?: object, region?: object, pixels?: number, message?: string}}
 *   core / region: { x0, y0, x1, y1 } (x1, y1 exclusive)
 */
export function heavyRegion({ view, width, height, reach, wholeBelow = WHOLE_PLANE_PIXELS, maxPixels = MAX_JOB_PIXELS }) {
  const full = { x0: 0, y0: 0, x1: width, y1: height };
  if (width * height <= wholeBelow) return { ok: true, whole: true, core: full, region: full, pixels: width * height };
  const core = {
    x0: clamp(Math.floor(view.u0), 0, width), y0: clamp(Math.floor(view.v0), 0, height),
    x1: clamp(Math.ceil(view.u0 + view.width), 0, width), y1: clamp(Math.ceil(view.v0 + view.height), 0, height),
  };
  if (core.x1 <= core.x0 || core.y1 <= core.y0) return { ok: false, message: tr("The slice is not in view") };
  const halo = Math.max(0, Math.min(MAX_HALO, Math.ceil(reach)));
  const region = { x0: Math.max(0, core.x0 - halo), y0: Math.max(0, core.y0 - halo), x1: Math.min(width, core.x1 + halo), y1: Math.min(height, core.y1 + halo) };
  const pixels = (region.x1 - region.x0) * (region.y1 - region.y0);
  if (pixels > maxPixels) {
    return { ok: false, pixels, message: tr("Zoom in: the visible area needs {size} Mpx, and heavy filters work on at most {max} Mpx at once", { size: (pixels / 1e6).toFixed(1), max: maxPixels / 1e6 }) };
  }
  return { ok: true, whole: false, core, region, pixels };
}

/** Whether rectangle `inner` lies inside `outer` (both { x0, y0, x1, y1 }). */
export const rectInside = (inner, outer) => inner.x0 >= outer.x0 && inner.y0 >= outer.y0 && inner.x1 <= outer.x1 && inner.y1 <= outer.y1;

/** The visible area (exportRegion's { u0, v0, width, height }) as a rectangle clipped to the slice. */
export function viewRect(view, width, height) {
  return {
    x0: clamp(Math.floor(view.u0), 0, width), y0: clamp(Math.floor(view.v0), 0, height),
    x1: clamp(Math.ceil(view.u0 + view.width), 0, width), y1: clamp(Math.ceil(view.v0 + view.height), 0, height),
  };
}

// ---------------------------------------------------------------------------------------- cache validity

/**
 * Whether a heavy filter's cached result can be used now.
 * @param {{planeKey: string, prefixKey: string, core: object} | null} entry  the cached result: the slice it was made
 *   for, the parameters of that filter and of everything before it (filter-chain.js heavyPrefixKey), the rectangle it is exact in
 * @param {{planeKey: string, prefixKey: string, view: object}} now  view: the visible rectangle now (viewRect)
 * @returns {{state: "none"|"valid"|"stale", reason?: string}}
 */
export function heavyStatus(entry, now) {
  if (!entry) return { state: "none", reason: tr("Not applied") };
  if (entry.planeKey !== now.planeKey) return { state: "stale", reason: tr("another slice") };
  if (entry.prefixKey !== now.prefixKey) return { state: "stale", reason: tr("the settings changed") };
  if (!rectInside(now.view, entry.core)) return { state: "stale", reason: tr("the view left the applied area") };
  return { state: "valid" };
}

// ---------------------------------------------------------------------------------------------- batches

/** The time one GPU submission of a heavy job may take (ms): the interface stays responsive. */
export const BATCH_BUDGET_MS = 50;

/**
 * The next batch size of a heavy job (iterations, or rows), from the last one and how long it took: aimed at 80 %
 * of the budget, growing at most twice per step, never below `min` (one unit of work always goes).
 */
export function nextBatchSize(current, measuredMs, { budgetMs = BATCH_BUDGET_MS, min = 1, max = Infinity } = {}) {
  const cur = Math.max(min, current);
  if (!(measuredMs > 0)) return Math.min(max, Math.max(min, cur * 2));
  const factor = Math.min(2, (0.8 * budgetMs) / measuredMs);
  return Math.min(max, Math.max(min, Math.floor(cur * factor)));
}

// ------------------------------------------------------------------------------------------- edge width

/** erf (Abramowitz & Stegun 7.1.26, error below 1.5e-7). */
export function erf(x) {
  const s = Math.sign(x), a = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * a);
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-a * a);
  return s * y;
}
const Phi = (z) => 0.5 * (1 + erf(z / Math.SQRT2));
const phi = (z) => Math.exp(-0.5 * z * z) / Math.sqrt(2 * Math.PI);

/** Samples (bilinear; texel i covers [i, i + 1)) at n evenly spaced points from p0 to p1 ({x, y}, texels). */
export function sampleLine(data, w, h, p0, p1, n) {
  const out = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const t = n > 1 ? k / (n - 1) : 0;
    const fx = p0.x + t * (p1.x - p0.x) - 0.5, fy = p0.y + t * (p1.y - p0.y) - 0.5;
    const x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
    const a = at(data, w, h, x0, y0), b = at(data, w, h, x0 + 1, y0), c = at(data, w, h, x0, y0 + 1), d = at(data, w, h, x0 + 1, y0 + 1);
    out[k] = (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty;
  }
  return out;
}

/** The edge model: a + b * Phi((x - x0) / sigma). */
export const edgeModel = (x, { a, b, x0, sigma }) => a + b * Phi((x - x0) / sigma);

/**
 * Fits a blurred step (an error function) to a profile across an edge, sampled every `step` (in the unit the
 * sigma is wanted in, e.g. voxels): Levenberg-Marquardt on a, b (the two levels), x0 (the edge) and sigma.
 * quality: R^2 of the fit. A profile that is not an edge (a poor fit, a step lost in the noise, an edge at the
 * ends or wider than a third of the line) is rejected with a message.
 * @returns {{ok: boolean, sigma?: number, quality: number, a?, b?, x0?, message?: string}}
 */
export function fitEdgeSigma(profile, step) {
  const n = profile.length;
  if (n < 8) return { ok: false, quality: 0, message: tr("The line is too short") };
  const xs = Array.from({ length: n }, (_, i) => i * step);
  const L = xs[n - 1];
  const m = Math.max(2, Math.round(n * 0.15));
  const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
  const a0 = mean(Array.from(profile.slice(0, m))), a1 = mean(Array.from(profile.slice(n - m)));
  let p = { a: a0, b: a1 - a0, x0: L / 2, sigma: L / 10 };
  if (p.b === 0) return { ok: false, quality: 0, message: tr("No edge along the line") };
  // start: where the profile crosses the middle, and the 10 - 90 % rise distance
  const frac = (v) => (v - p.a) / p.b;
  const cross = (f) => { for (let i = 1; i < n; i++) { const u = frac(profile[i - 1]), v = frac(profile[i]); if ((u - f) * (v - f) <= 0 && u !== v) return xs[i - 1] + ((f - u) / (v - u)) * step; } return null; };
  const c50 = cross(0.5), c10 = cross(0.1), c90 = cross(0.9);
  if (c50 !== null) p.x0 = c50;
  if (c10 !== null && c90 !== null) p.sigma = Math.max(Math.abs(c90 - c10) / 2.5631, step * 0.3);
  // Levenberg-Marquardt
  const resid = (q) => { let s = 0; for (let i = 0; i < n; i++) { const r = profile[i] - edgeModel(xs[i], q); s += r * r; } return s; };
  let lambda = 1e-3, err = resid(p);
  for (let it = 0; it < 100; it++) {
    const JTJ = Array.from({ length: 4 }, () => [0, 0, 0, 0]), JTr = [0, 0, 0, 0];
    for (let i = 0; i < n; i++) {
      const z = (xs[i] - p.x0) / p.sigma;
      const J = [1, Phi(z), (-p.b * phi(z)) / p.sigma, (-p.b * phi(z) * z) / p.sigma];
      const r = profile[i] - edgeModel(xs[i], p);
      for (let a = 0; a < 4; a++) { JTr[a] += J[a] * r; for (let b = 0; b < 4; b++) JTJ[a][b] += J[a] * J[b]; }
    }
    const A = JTJ.map((row, i) => row.map((v, j) => (i === j ? v * (1 + lambda) + 1e-12 : v)));
    const d = solve4(A, JTr);
    if (!d) break;
    const q = { a: p.a + d[0], b: p.b + d[1], x0: p.x0 + d[2], sigma: Math.abs(p.sigma + d[3]) || p.sigma };
    const e = resid(q);
    if (e < err) {
      const done = (err - e) < 1e-12 * (err + 1e-30);
      p = q; err = e; lambda = Math.max(1e-9, lambda / 3);
      if (done) break;
    } else {
      lambda *= 4;
      if (lambda > 1e9) break;
    }
  }
  let tot = 0;
  const mu = mean(Array.from(profile));
  for (const v of profile) tot += (v - mu) * (v - mu);
  const quality = tot > 0 ? 1 - err / tot : 0;
  const rmse = Math.sqrt(err / n);
  const fail = (message) => ({ ok: false, quality, sigma: p.sigma, ...p, message });
  if (quality < 0.9) return fail(tr("This does not look like an edge (poor fit): draw across one sharp edge"));
  if (Math.abs(p.b) < 4 * rmse) return fail(tr("The edge is lost in the noise: choose a stronger edge"));
  if (p.x0 < 0.1 * L || p.x0 > 0.9 * L) return fail(tr("The edge is at an end of the line: draw across its middle"));
  if (p.sigma > L / 3) return fail(tr("The edge is too wide for this line: draw a longer line"));
  return { ok: true, quality, ...p };
}

/** Solves the 4 x 4 system A x = b (Gaussian elimination with partial pivoting); null when singular. */
function solve4(A, b) {
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < 4; c++) {
    let piv = c;
    for (let r = c + 1; r < 4; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
    if (Math.abs(M[piv][c]) < 1e-300) return null;
    [M[c], M[piv]] = [M[piv], M[c]];
    for (let r = c + 1; r < 4; r++) {
      const f = M[r][c] / M[c][c];
      for (let k = c; k < 5; k++) M[r][k] -= f * M[c][k];
    }
  }
  const x = [0, 0, 0, 0];
  for (let r = 3; r >= 0; r--) {
    let s = M[r][4];
    for (let k = r + 1; k < 4; k++) s -= M[r][k] * x[k];
    x[r] = s / M[r][r];
  }
  return x;
}

// ------------------------------------------------------------------------------------------ heavy filters

/**
 * Non-local means: each pixel the mean of the pixels of its search window, weighted by how alike their patches
 * are: w = exp(-max(D - 2 sigma^2, 0) / (h^2 sigma^2)), D the mean squared difference of the two patches.
 */
export function nlmRef(src, w, h, { patch, search, strength, sigma }) {
  const pr = (patch - 1) / 2, sr = (search - 1) / 2;
  const s2 = Math.max(sigma, 1e-12) ** 2;
  const k = 1 / (strength * strength * s2), np = patch * patch;
  const out = new Float64Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sw = 0, sv = 0;
      for (let qy = -sr; qy <= sr; qy++) {
        for (let qx = -sr; qx <= sr; qx++) {
          let D = 0;
          for (let py = -pr; py <= pr; py++) {
            for (let px = -pr; px <= pr; px++) {
              const d = at(src, w, h, x + px, y + py) - at(src, w, h, x + qx + px, y + qy + py);
              D += d * d;
            }
          }
          const wt = Math.exp(-Math.max(D / np - 2 * s2, 0) * k);
          sw += wt;
          sv += wt * at(src, w, h, x + qx, y + qy);
        }
      }
      out[y * w + x] = sv / sw;
    }
  }
  return out;
}

/** The time step of anisotropic diffusion (the four-neighbour scheme is stable below 0.25). */
export const DIFFUSION_DT = 0.15;

/** One step of Perona-Malik diffusion: v + dt * sum over the 4 neighbours of c(|d|) d, c = 1 / (1 + (|d| / kappa)^2). */
export function diffusionStep(src, w, h, kappa, dt = DIFFUSION_DT) {
  const out = new Float64Array(w * h);
  const k2 = 1 / (kappa * kappa);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const v = src[y * w + x];
      let s = 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const d = at(src, w, h, x + dx, y + dy) - v;
        s += d / (1 + d * d * k2);
      }
      out[y * w + x] = v + dt * s;
    }
  }
  return out;
}

export function diffusionRef(src, w, h, { iterations, kappa, dt = DIFFUSION_DT }) {
  let cur = Float64Array.from(src);
  for (let i = 0; i < iterations; i++) cur = diffusionStep(cur, w, h, kappa, dt);
  return cur;
}

/** The dual step of Chambolle's projection (stable up to 1 / 8). */
export const TV_TAU = 0.125;

// forward differences (0 at the last column / row) and their adjoint, the backward divergence
const gradX = (u, w, x, y) => (x < w - 1 ? u[y * w + x + 1] - u[y * w + x] : 0);
const gradY = (u, w, h, x, y) => (y < h - 1 ? u[(y + 1) * w + x] - u[y * w + x] : 0);
function divAt(px, py, w, h, x, y) {
  const i = y * w + x;
  const ax = x === 0 ? px[i] : x === w - 1 ? -px[i - 1] : px[i] - px[i - 1];
  const ay = y === 0 ? py[i] : y === h - 1 ? -py[i - w] : py[i] - py[i - w];
  return ax + ay;
}

/**
 * Total-variation denoising by Chambolle's dual projection: minimises TV(u) + |u - f|^2 / (2 lambda); dual p
 * updated by p <- (p + tau grad(div p - f / lambda)) / (1 + tau |grad(...)|); u = f - lambda div p.
 */
export function tvRef(f, w, h, { lambda, iterations, tau = TV_TAU }) {
  const n = w * h;
  const px = new Float64Array(n), py = new Float64Array(n), q = new Float64Array(n);
  const lam = Math.max(lambda, 1e-12);
  for (let it = 0; it < iterations; it++) {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) q[y * w + x] = divAt(px, py, w, h, x, y) - f[y * w + x] / lam;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const gx = gradX(q, w, x, y), gy = gradY(q, w, h, x, y);
        const d = 1 + tau * Math.hypot(gx, gy);
        const i = y * w + x;
        px[i] = (px[i] + tau * gx) / d;
        py[i] = (py[i] + tau * gy) / d;
      }
    }
  }
  const out = new Float64Array(n);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out[y * w + x] = f[y * w + x] - lam * divAt(px, py, w, h, x, y);
  return out;
}

/** Total variation of an image (sum of the forward-difference gradient magnitudes). */
export function totalVariation(u, w, h) {
  let s = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) s += Math.hypot(gradX(u, w, x, y), gradY(u, w, h, x, y));
  return s;
}

/** Iterative sharpening (Van Cittert): x0 = v; x <- clamp(x + (v - gaussian(x, sigma)), lo, hi). */
export function vanCittertRef(src, w, h, { sigma, iterations, lo = -Infinity, hi = Infinity }) {
  let x = Float64Array.from(src);
  for (let i = 0; i < iterations; i++) {
    const b = gaussianRef(x, w, h, sigma);
    const nx = new Float64Array(w * h);
    for (let k = 0; k < nx.length; k++) nx[k] = clamp(x[k] + (src[k] - b[k]), lo, hi);
    x = nx;
  }
  return x;
}

/** The curvature term of regularised Richardson-Lucy: div(grad x / |grad x|) (forward gradient, backward divergence). */
export function curvature(x, w, h) {
  const n = w * h, nx = new Float64Array(n), ny = new Float64Array(n), out = new Float64Array(n);
  for (let y = 0; y < h; y++) {
    for (let xx = 0; xx < w; xx++) {
      const gx = gradX(x, w, xx, y), gy = gradY(x, w, h, xx, y), m = Math.hypot(gx, gy);
      nx[y * w + xx] = m > 0 ? gx / m : 0;
      ny[y * w + xx] = m > 0 ? gy / m : 0;
    }
  }
  for (let y = 0; y < h; y++) for (let xx = 0; xx < w; xx++) out[y * w + xx] = divAt(nx, ny, w, h, xx, y);
  return out;
}

/**
 * Richardson-Lucy deconvolution with a Gaussian PSF (symmetric: the flipped PSF is the same):
 * x0 = v; x <- x * G(v / max(G(x), eps)), divided by max(1 - lambda div(grad x / |grad x|), 0.1) for the
 * total-variation regularised form (lambda > 0); kept non-negative. `shift` is added first and taken off at the end
 * (signed data: minus the slice's minimum, so all values are >= 0).
 */
export function rlRef(src, w, h, { sigma, iterations, eps, shift = 0, lambda = 0 }) {
  const n = w * h;
  const v = Float64Array.from(src, (a) => a + shift);
  let x = Float64Array.from(v);
  for (let it = 0; it < iterations; it++) {
    const b = gaussianRef(x, w, h, sigma);
    const r = new Float64Array(n);
    for (let i = 0; i < n; i++) r[i] = v[i] / Math.max(b[i], eps);
    const c = gaussianRef(r, w, h, sigma);
    const k = lambda > 0 ? curvature(x, w, h) : null;
    const nx = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const reg = k ? Math.max(1 - lambda * k[i], 0.1) : 1;
      nx[i] = Math.max(0, (x[i] * c[i]) / reg);
    }
    x = nx;
  }
  return Float64Array.from(x, (a) => a - shift);
}

/** The 10 - 90 % rise distance of a rising 1-D profile (linear between samples, in samples); null if it does not rise. */
export function riseDistance(profile) {
  const lo = Math.min(...profile), hi = Math.max(...profile);
  if (!(hi > lo)) return null;
  const at = (f) => {
    const t = lo + f * (hi - lo);
    for (let i = 1; i < profile.length; i++) if (profile[i - 1] < t && profile[i] >= t) return i - 1 + (t - profile[i - 1]) / (profile[i] - profile[i - 1]);
    return null;
  };
  const a = at(0.1), b = at(0.9);
  return a === null || b === null ? null : b - a;
}

// -------------------------------------------------------------------------------------- analysis views

/** Scharr gradient (gx, gy) per texel, as in the edge map. */
function scharr(S, w, h, x, y) {
  const g = (dx, dy) => at(S, w, h, x + dx, y + dy);
  return [
    (3 * (g(1, -1) - g(-1, -1)) + 10 * (g(1, 0) - g(-1, 0)) + 3 * (g(1, 1) - g(-1, 1))) / 32,
    (3 * (g(-1, 1) - g(-1, -1)) + 10 * (g(0, 1) - g(0, -1)) + 3 * (g(1, 1) - g(1, -1))) / 32,
  ];
}

/** Below this smoothing sigma (texels) Canny uses the image as it is. */
export const CANNY_MIN_SIGMA = 0.2;
/** Hysteresis propagation passes, at most. */
export const CANNY_PASSES = 8;

/** The neighbour step along the gradient for non-maximum suppression: one of 4 directions, signed like the gradient. */
export function cannyDirection(gx, gy) {
  let a = (Math.atan2(gy, gx) * 180) / Math.PI;
  if (a < 0) a += 180; // (0 .. 180: the sign comes back below)
  let d;
  if (a < 22.5 || a >= 157.5) d = [1, 0];
  else if (a < 67.5) d = [1, 1];
  else if (a < 112.5) d = [0, 1];
  else d = [-1, 1];
  return gx * d[0] + gy * d[1] >= 0 ? d : [-d[0], -d[1]];
}

/**
 * Canny edges: Gaussian smoothing, Scharr gradient, non-maximum suppression (a pixel stays if it is stronger than
 * the neighbour behind it along the gradient and at least as strong as the one ahead: a ridge of two equal pixels
 * keeps one), thresholds (strong >= high, weak >= low), hysteresis by CANNY_PASSES passes of "a weak pixel next to
 * a strong one becomes strong".
 * @returns {Uint8Array} 1 for an edge pixel
 */
export function cannyRef(src, w, h, { sigma, low, high }) {
  const S = sigma >= CANNY_MIN_SIGMA ? gaussianRef(src, w, h, sigma) : src;
  const n = w * h, mag = new Float64Array(n), dir = new Array(n);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const [gx, gy] = scharr(S, w, h, x, y);
    mag[y * w + x] = Math.hypot(gx, gy);
    dir[y * w + x] = cannyDirection(gx, gy);
  }
  let state = new Uint8Array(n);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x, m = mag[i], [dx, dy] = dir[i];
    const ahead = at(mag, w, h, x + dx, y + dy), behind = at(mag, w, h, x - dx, y - dy);
    const keep = m > behind && m >= ahead;
    state[i] = !keep ? 0 : m >= high ? 2 : m >= low ? 1 : 0;
  }
  for (let p = 0; p < CANNY_PASSES; p++) {
    const next = Uint8Array.from(state);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (state[i] !== 1) continue;
      let strong = false;
      for (let dy = -1; dy <= 1 && !strong; dy++) for (let dx = -1; dx <= 1; dx++) if ((dx || dy) && at(state, w, h, x + dx, y + dy) === 2) { strong = true; break; }
      if (strong) next[i] = 2;
    }
    state = next;
  }
  return Uint8Array.from(state, (s) => (s === 2 ? 1 : 0));
}

/**
 * The 99th percentile of the gradient magnitude of a slice, from a cheap CPU subsample: the slice halved (2 x 2
 * means), Scharr there, divided by 2 (per texel of the slice). Canny's thresholds are fractions of it.
 */
export function gradientP99(data, w, h) {
  const W = Math.max(1, Math.floor(w / 2)), H = Math.max(1, Math.floor(h / 2));
  const s = new Float64Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) s[y * W + x] = (data[2 * y * w + 2 * x] + data[2 * y * w + 2 * x + 1] + data[(2 * y + 1) * w + 2 * x] + data[(2 * y + 1) * w + 2 * x + 1]) / 4;
  const mags = new Float64Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const [gx, gy] = scharr(s, W, H, x, y); mags[y * W + x] = Math.hypot(gx, gy) / 2; }
  mags.sort();
  return mags[Math.min(mags.length - 1, Math.floor(0.99 * mags.length))] || 0;
}

/** The three scales of the ridge filter: geometric steps from the smallest to the largest sigma. */
export function ridgeScales(smallest, largest) {
  const a = Math.min(smallest, largest), b = Math.max(smallest, largest);
  return [a, Math.sqrt(a * b), b];
}

/** How strongly the ridge filter suppresses the bright lobe of a step (gradient against curvature; see frangiRef). */
export const RIDGE_EDGE_K = 0.35;

/**
 * The Frangi vesselness of one point from its scale-normalised Hessian (hxx, hxy, hyy, already times sigma^2) and
 * scale-normalised gradient length g (sigma |grad|): the eigenvalues |l1| <= |l2|; bright ridges need l2 < 0, dark
 * ones l2 > 0; V = exp(-Rb^2 / (2 beta^2)) (1 - exp(-S^2 / (2 c^2))), Rb = l1 / l2, S^2 = l1^2 + l2^2.
 * Added (not in Frangi's paper): exp(-(g / (k |l2|))^2 / 2), which keeps ridges (no gradient at their centre) and
 * drops the bright side of a plain step, to which the Hessian alone answers almost as strongly as to a line.
 */
export function vesselness(hxx, hxy, hyy, g, { bright = true, beta = 0.5, c }) {
  const m = (hxx + hyy) / 2, d = Math.sqrt(((hxx - hyy) / 2) ** 2 + hxy * hxy);
  let l1 = m - d, l2 = m + d;
  if (Math.abs(l1) > Math.abs(l2)) [l1, l2] = [l2, l1];
  if (l2 === 0 || (bright ? l2 > 0 : l2 < 0)) return 0;
  const rb = l1 / l2, s2 = l1 * l1 + l2 * l2;
  const edge = Math.exp(-0.5 * (g / (RIDGE_EDGE_K * Math.abs(l2))) ** 2);
  return Math.exp(-(rb * rb) / (2 * beta * beta)) * (1 - Math.exp(-s2 / (2 * c * c))) * edge;
}

/** The scale-normalised Hessian and gradient of a blurred image G at (x, y) (finite differences, edges clamped). */
function hessianAt(G, w, h, x, y, s2, sigma) {
  const g = (dx, dy) => at(G, w, h, x + dx, y + dy);
  const hxx = (g(1, 0) - 2 * g(0, 0) + g(-1, 0)) * s2;
  const hyy = (g(0, 1) - 2 * g(0, 0) + g(0, -1)) * s2;
  const hxy = ((g(1, 1) - g(1, -1) - g(-1, 1) + g(-1, -1)) / 4) * s2;
  const gr = Math.hypot((g(1, 0) - g(-1, 0)) / 2, (g(0, 1) - g(0, -1)) / 2) * sigma;
  return [hxx, hxy, hyy, gr];
}

/** Ridge enhancement (Frangi): the maximum over the scales (texels) of the vesselness. */
export function frangiRef(src, w, h, { scales, bright = true, beta = 0.5, c }) {
  const out = new Float64Array(w * h);
  for (const sigma of scales) {
    const G = gaussianRef(src, w, h, sigma), s2 = sigma * sigma;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const [hxx, hxy, hyy, g] = hessianAt(G, w, h, x, y, s2, sigma);
      out[y * w + x] = Math.max(out[y * w + x], vesselness(hxx, hxy, hyy, g, { bright, beta, c }));
    }
  }
  return out;
}

/**
 * The Frangi constant c: half the largest scale-normalised Hessian Frobenius norm over the scales, from a CPU
 * subsample of the slice (shrunk by 2 x 2 means to at most `maxPixels`; the normalised Hessian does not depend on
 * the scale of the grid, so the sigma shrinks with it). 0 for a flat slice.
 */
export function ridgeConstant(data, w, h, scales, maxPixels = 262144) {
  let f = 1, W = w, H = h, img = Float64Array.from(data);
  while (W * H > maxPixels && W > 4 && H > 4) {
    const nW = Math.floor(W / 2), nH = Math.floor(H / 2), n = new Float64Array(nW * nH);
    for (let y = 0; y < nH; y++) for (let x = 0; x < nW; x++) n[y * nW + x] = (img[2 * y * W + 2 * x] + img[2 * y * W + 2 * x + 1] + img[(2 * y + 1) * W + 2 * x] + img[(2 * y + 1) * W + 2 * x + 1]) / 4;
    img = n; W = nW; H = nH; f *= 2;
  }
  let best = 0;
  for (const sigma of scales) {
    const s = Math.max(0.5, sigma / f), G = gaussianRef(img, W, H, s), s2 = s * s;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const [hxx, hxy, hyy] = hessianAt(G, W, H, x, y, s2, s);
      best = Math.max(best, Math.sqrt(hxx * hxx + 2 * hxy * hxy + hyy * hyy));
    }
  }
  return best / 2;
}

/**
 * Orientation from the structure tensor: central-difference gradients, J = (gx^2, gx gy, gy^2) smoothed by a
 * Gaussian of `sigma`; the orientation of the structures (along them, across the gradient) is
 * 0.5 atan2(2 Jxy, Jxx - Jyy) + 90 degrees, in texel coordinates (x right, y down), 0 .. 180 -> hue 0 .. 1;
 * coherence (l1 - l2) / (l1 + l2) = sqrt((Jxx - Jyy)^2 + 4 Jxy^2) / (Jxx + Jyy), 0 where there is no gradient.
 * @returns {{hue: Float64Array, coherence: Float64Array}}
 */
export function orientationRef(src, w, h, { sigma }) {
  const n = w * h, jxx = new Float64Array(n), jxy = new Float64Array(n), jyy = new Float64Array(n);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const gx = (at(src, w, h, x + 1, y) - at(src, w, h, x - 1, y)) / 2, gy = (at(src, w, h, x, y + 1) - at(src, w, h, x, y - 1)) / 2;
    jxx[y * w + x] = gx * gx; jxy[y * w + x] = gx * gy; jyy[y * w + x] = gy * gy;
  }
  const a = gaussianRef(jxx, w, h, sigma), b = gaussianRef(jxy, w, h, sigma), c = gaussianRef(jyy, w, h, sigma);
  const hue = new Float64Array(n), coherence = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const tr = a[i] + c[i];
    let deg = (0.5 * Math.atan2(2 * b[i], a[i] - c[i]) * 180) / Math.PI + 90;
    deg = ((deg % 180) + 180) % 180;
    hue[i] = deg / 180;
    coherence[i] = tr > 0 ? Math.min(1, Math.sqrt((a[i] - c[i]) ** 2 + 4 * b[i] * b[i]) / tr) : 0;
  }
  return { hue, coherence };
}

/** HSV (all 0..1) to RGB, as the display shader does for orientation colouring. */
export function hsvToRgb(hh, s, v) {
  const f = (k) => { const t = (k + hh * 6) % 6; return v - v * s * Math.max(0, Math.min(t, 4 - t, 1)); };
  return [f(5), f(3), f(1)];
}

/** The heavy filters' reach (texels) for the halo: how far a change can travel in their output. */
export function heavyReach(step) {
  switch (step.id) {
    case "nlm": return (step.patch - 1) / 2 + (step.search - 1) / 2;
    case "diffusion": return step.iterations;
    case "tv": return step.iterations;
    case "rl": case "rltv": return Math.ceil(3 * step.sigma) * 2 * step.iterations;
    case "ridge": return Math.ceil(3 * Math.max(...step.scales)) + 2;
    default: return MAX_HALO;
  }
}

/** Runs a heavy step's CPU reference (the self-test). */
export function heavyRef(src, w, h, s) {
  if (s.id === "nlm") return nlmRef(src, w, h, s);
  if (s.id === "diffusion") return diffusionRef(src, w, h, s);
  if (s.id === "tv") return tvRef(src, w, h, s);
  if (s.id === "rl" || s.id === "rltv") return rlRef(src, w, h, s);
  if (s.id === "ridge") return frangiRef(src, w, h, s);
  throw new Error(`No CPU reference for ${s.id}`);
}
