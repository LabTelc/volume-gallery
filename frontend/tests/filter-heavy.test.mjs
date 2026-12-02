// Patch 3: the heavy (Apply) filters' shared helpers and CPU references (filter-heavy-kernels.js).
import test from "node:test";
import assert from "node:assert/strict";
import {
  BATCH_BUDGET_MS, MAX_HALO, cannyRef, diffusionRef, fitEdgeSigma, frangiRef, heavyRegion, heavyStatus, nextBatchSize,
  nlmRef, noiseSigma, orientationRef, ridgeConstant, ridgeScales, riseDistance, rlRef, sampleLine, totalVariation, tvRef,
  vanCittertRef, viewRect, erf, hsvToRgb, gradientP99, planeExtent,
} from "../js/slice/filter-heavy-kernels.js";
import { gaussianRef } from "../js/slice/filter-kernels.js";

/** Deterministic Gaussian noise (Box-Muller over an LCG). */
function gauss(n, sigma, seed = 7) {
  let s = seed >>> 0;
  const u = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return (s + 1) / 2 ** 32; };
  return Float64Array.from({ length: n }, () => sigma * Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u()));
}
const std = (a) => { const m = a.reduce((x, y) => x + y, 0) / a.length; return Math.sqrt(a.reduce((x, y) => x + (y - m) ** 2, 0) / a.length); };
const region = (img, w, x0, x1, y0, y1) => { const o = []; for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) o.push(img[y * w + x]); return o; };
const row = (img, w, y) => Array.from(img.slice(y * w, (y + 1) * w));
/** A step from 1000 to 3000 between columns w/2 - 1 and w/2, plus noise. */
const noisyStep = (w, h, sigma, seed) => { const n = gauss(w * h, sigma, seed); return Float64Array.from({ length: w * h }, (_, i) => (i % w < w / 2 ? 1000 : 3000) + n[i]); };

// ------------------------------------------------------------------------------------------- noise estimate

test("Immerkaer noise estimate: within 10 % on Gaussian noise of known sigma, ~0 on a noise-free ramp", () => {
  const w = 256, h = 256;
  for (const sigma of [20, 312]) {
    const n = gauss(w * h, sigma, 3);
    const img = Float64Array.from(n, (v, i) => 5000 + 3 * (i % w) + 2 * Math.floor(i / w) + v);
    const est = noiseSigma(img, w, h);
    assert.ok(Math.abs(est - sigma) / sigma < 0.1, `sigma ${sigma}: estimated ${est}`);
  }
  const ramp = Float64Array.from({ length: w * h }, (_, i) => 100 + 7 * (i % w) + 5 * Math.floor(i / w));
  assert.ok(noiseSigma(ramp, w, h) < 1e-9);
  assert.equal(noiseSigma(new Float64Array(9), 3, 3), 0); // (too small to tell)
});

test("noise estimate ignores what is outside a tilted cut", () => {
  const w = 64, h = 64, n = gauss(w * h, 50, 5);
  const img = Float64Array.from(n, (v, i) => (i % w < 32 ? 2000 + v : 0)); // right half: outside, zero
  const ranges = new Int32Array(2 * h);
  for (let r = 0; r < h; r++) { ranges[2 * r] = 0; ranges[2 * r + 1] = 31; }
  const est = noiseSigma(img, w, h, { ranges });
  assert.ok(Math.abs(est - 50) / 50 < 0.2, `${est}`); // (a small sample: looser)
  assert.deepEqual(planeExtent(Float64Array.of(3, -2, 9), 3), { min: -2, max: 9 });
});

// ------------------------------------------------------------------------------------------ region and halo

test("region: the whole plane when it is small", () => {
  const r = heavyRegion({ view: { u0: 10, v0: 10, width: 20, height: 20 }, width: 800, height: 600, reach: 10 });
  assert.equal(r.ok, true);
  assert.equal(r.whole, true);
  assert.deepEqual(r.core, { x0: 0, y0: 0, x1: 800, y1: 600 });
});

test("region: the visible area clipped to the plane, the halo clamped to the plane and to MAX_HALO", () => {
  const r = heavyRegion({ view: { u0: -100, v0: 500, width: 800, height: 700 }, width: 4096, height: 4096, reach: 500 });
  assert.equal(r.ok, true);
  assert.deepEqual(r.core, { x0: 0, y0: 500, x1: 700, y1: 1200 });
  assert.deepEqual(r.region, { x0: 0, y0: 500 - MAX_HALO, x1: 700 + MAX_HALO, y1: 1200 + MAX_HALO });
  const small = heavyRegion({ view: { u0: 1000, v0: 1000, width: 100, height: 100 }, width: 4096, height: 4096, reach: 7 });
  assert.deepEqual(small.region, { x0: 993, y0: 993, x1: 1107, y1: 1107 });
  const edge = heavyRegion({ view: { u0: 4000, v0: 0, width: 200, height: 50 }, width: 4096, height: 4096, reach: 30 });
  assert.deepEqual(edge.region, { x0: 3970, y0: 0, x1: 4096, y1: 80 });
});

test("region: more than 4 Mpx asks to zoom in; nothing in view is refused", () => {
  const r = heavyRegion({ view: { u0: 0, v0: 0, width: 4096, height: 4096 }, width: 4096, height: 4096, reach: 10 });
  assert.equal(r.ok, false);
  assert.match(r.message, /Zoom in/);
  assert.equal(heavyRegion({ view: { u0: 5000, v0: 0, width: 10, height: 10 }, width: 4096, height: 4096, reach: 1 }).ok, false);
  assert.equal(heavyRegion({ view: { u0: 0, v0: 0, width: 1990, height: 1990 }, width: 4096, height: 4096, reach: 0 }).ok, true);
});

// ------------------------------------------------------------------------------------------------ staleness

test("staleness: plane, own and earlier parameters, region; later filters do not count", () => {
  const entry = { planeKey: "p1", prefixKey: "k1", core: { x0: 0, y0: 0, x1: 100, y1: 100 } };
  const view = viewRect({ u0: 10, v0: 10, width: 50, height: 50 }, 1000, 1000);
  const now = { planeKey: "p1", prefixKey: "k1", view };
  assert.equal(heavyStatus(null, now).state, "none");
  assert.equal(heavyStatus(entry, now).state, "valid");
  assert.equal(heavyStatus(entry, { ...now, planeKey: "p2" }).state, "stale");          // another slice
  assert.equal(heavyStatus(entry, { ...now, prefixKey: "k2" }).state, "stale");         // its own or an earlier filter's settings
  assert.equal(heavyStatus(entry, { ...now, view: viewRect({ u0: 80, v0: 10, width: 50, height: 50 }, 1000, 1000) }).state, "stale"); // panned out
  assert.equal(heavyStatus(entry, { ...now, view: viewRect({ u0: 50, v0: 50, width: 50, height: 50 }, 1000, 1000) }).state, "valid"); // panned inside
});

// ------------------------------------------------------------------------------------------------- batches

test("batch size: adapts to stay inside the budget, never below one unit", () => {
  const costPerUnit = 7; // ms
  let size = 1;
  for (let i = 0; i < 20; i++) size = nextBatchSize(size, size * costPerUnit);
  assert.ok(size * costPerUnit <= BATCH_BUDGET_MS, `settles at ${size} units = ${size * costPerUnit} ms`);
  assert.ok(size >= Math.floor((0.8 * BATCH_BUDGET_MS) / costPerUnit / 2));
  assert.equal(nextBatchSize(1, 500), 1); // one unit always goes
  assert.equal(nextBatchSize(10, 0), 20); // (nothing measured: grow, at most twice)
  assert.equal(nextBatchSize(10, 1), 20);
  assert.equal(nextBatchSize(10, 1, { max: 12 }), 12);
});

// ------------------------------------------------------------------------------------------- heavy filters

test("non-local means reduces noise in a flat region and keeps a step", () => {
  const w = 24, h = 16, img = noisyStep(w, h, 60, 1);
  const out = nlmRef(img, w, h, { patch: 5, search: 11, strength: 1, sigma: 60 });
  assert.ok(std(region(out, w, 2, 9, 3, 13)) < 0.6 * std(region(img, w, 2, 9, 3, 13)));
  assert.ok(out[8 * w + 14] - out[8 * w + 9] > 1700);
});

test("anisotropic diffusion reduces noise and keeps a step", () => {
  const w = 32, h = 20, img = noisyStep(w, h, 60, 2);
  const out = diffusionRef(img, w, h, { iterations: 15, kappa: 3 * 60 });
  assert.ok(std(region(out, w, 2, 12, 2, 18)) < 0.6 * std(region(img, w, 2, 12, 2, 18)));
  assert.ok(out[10 * w + 18] - out[10 * w + 13] > 1700);
});

test("TV denoise lowers the total variation and stays close to the input", () => {
  const w = 32, h = 20, img = noisyStep(w, h, 60, 4);
  const out = tvRef(img, w, h, { lambda: 60, iterations: 80 });
  assert.ok(totalVariation(out, w, h) < 0.6 * totalVariation(img, w, h));
  let d = 0;
  for (let i = 0; i < img.length; i++) d += (out[i] - img[i]) ** 2;
  assert.ok(Math.sqrt(d / img.length) < 1.5 * 60, `rms change ${Math.sqrt(d / img.length)}`);
});

/** A step blurred by a Gaussian of `sigma` (rows identical). */
function blurredStep(w, h, sigma) {
  const s = Float64Array.from({ length: w * h }, (_, i) => (i % w < w / 2 ? 100 : 1100));
  return gaussianRef(s, w, h, sigma);
}

test("Van Cittert makes a blurred step steeper", () => {
  const w = 40, h = 6, b = blurredStep(w, h, 1.5);
  const out = vanCittertRef(b, w, h, { sigma: 1.5, iterations: 3, lo: 0, hi: 65535 });
  assert.ok(riseDistance(row(out, w, 3)) < 0.8 * riseDistance(row(b, w, 3)));
  assert.ok(out.every((v) => v >= 0 && v <= 65535));
});

test("Richardson-Lucy sharpens a step blurred by a known Gaussian, stays non-negative, is the identity at 0 iterations", () => {
  const w = 48, h = 6, sigma = 1.5, b = blurredStep(w, h, sigma);
  const before = riseDistance(row(b, w, 3));
  const out = rlRef(b, w, h, { sigma, iterations: 30, eps: 1e-6 * 1000 });
  const after = riseDistance(row(out, w, 3));
  // stated tolerance: after 30 iterations the 10 - 90 % rise is at most 70 % of the blurred one (~2.56 sigma =
  // 3.8 samples; RL converges slowly, which is also why its iterations are kept low)
  assert.ok(after < 0.7 * before, `rise ${before} -> ${after}`);
  assert.ok(out.every((v) => v >= -1e-9));
  assert.deepEqual([...rlRef(b, w, h, { sigma, iterations: 0, eps: 1e-3 })], [...b]);
  // signed data: shifted to non-negative and back
  const neg = Float64Array.from(b, (v) => v - 600);
  const s = rlRef(neg, w, h, { sigma, iterations: 5, eps: 1e-3, shift: 600 });
  assert.ok(Math.abs(s[3 * w + 2] - (100 - 600)) < 5);
});

test("regularised Richardson-Lucy amplifies noise less than plain RL", () => {
  const w = 40, h = 30, sigma = 1.5;
  const n = gauss(w * h, 15, 11);
  const b = Float64Array.from(blurredStep(w, h, sigma), (v, i) => v + n[i]);
  const plain = rlRef(b, w, h, { sigma, iterations: 20, eps: 1e-3 });
  const reg = rlRef(b, w, h, { sigma, iterations: 20, eps: 1e-3, lambda: 0.02 });
  const flat = (img) => std(region(img, w, 3, 14, 3, 27));
  assert.ok(flat(reg) < flat(plain), `noise ${flat(plain)} (plain) vs ${flat(reg)} (regularised)`);
});

test("fitEdgeSigma recovers the sigma of a noisy erf edge and rejects pure noise", () => {
  for (const sigma of [1, 2.5]) {
    const step = 0.25, n = 64, noise = gauss(n, 8, 21);
    const prof = Float64Array.from({ length: n }, (_, i) => 200 + 800 * 0.5 * (1 + erf((i * step - 8) / (Math.SQRT2 * sigma))) + noise[i]);
    const f = fitEdgeSigma(prof, step);
    assert.equal(f.ok, true, f.message);
    assert.ok(Math.abs(f.sigma - sigma) / sigma < 0.1, `sigma ${sigma}: ${f.sigma}`);
    assert.ok(f.quality > 0.95);
  }
  const junk = fitEdgeSigma(gauss(64, 50, 9).map((v) => v + 1000), 0.5);
  assert.equal(junk.ok, false);
  assert.ok(junk.message);
  // a profile sampled from an image with bilinear interpolation
  const w = 40, h = 4, img = blurredStep(w, h, 2);
  const prof = sampleLine(img, w, h, { x: 8, y: 2 }, { x: 32, y: 2 }, 49);
  const f = fitEdgeSigma(prof, 24 / 48);
  assert.ok(f.ok && Math.abs(f.sigma - 2) < 0.25, `${f.sigma}`);
});

// --------------------------------------------------------------------------------------------- analysis views

test("Canny returns a one-pixel-wide line on a step", () => {
  const w = 30, h = 16;
  const img = Float64Array.from({ length: w * h }, (_, i) => (i % w < 15 ? 0 : 1000));
  const e = cannyRef(img, w, h, { sigma: 1.2, low: 50, high: 150 });
  for (let y = 2; y < h - 2; y++) {
    const r = Array.from(e.slice(y * w, (y + 1) * w));
    assert.equal(r.reduce((s, v) => s + v, 0), 1, `row ${y}: ${r.join("")}`);
    assert.ok(r.indexOf(1) === 14 || r.indexOf(1) === 15);
  }
  assert.ok(gradientP99(img, w, h) > 0);
});

test("ridge (Frangi): a bright line answers; a flat step and a round blob hardly do", () => {
  const w = 48, h = 48, sigma = 2;
  const line = Float64Array.from({ length: w * h }, (_, i) => 100 + 1000 * Math.exp(-(((i % w) + 0.5 - 24) ** 2) / (2 * sigma * sigma)));
  const step = Float64Array.from({ length: w * h }, (_, i) => ((i % w) < 24 ? 100 : 1100));
  const blob = Float64Array.from({ length: w * h }, (_, i) => 100 + 1000 * Math.exp(-(((i % w) + 0.5 - 24) ** 2 + (Math.floor(i / w) + 0.5 - 24) ** 2) / (2 * 3 * 3)));
  const scales = ridgeScales(1, 4);
  const c = ridgeConstant(line, w, h, scales);
  const max = (img) => Math.max(...frangiRef(img, w, h, { scales, bright: true, c }));
  const vl = max(line), vs = max(step), vb = max(blob);
  assert.ok(vl > 0.5, `line ${vl}`);
  assert.ok(vs < 0.2 * vl, `step ${vs} vs line ${vl}`);
  assert.ok(vb < 0.2 * vl, `blob ${vb} vs line ${vl}`);
  // (a bright line is no dark one: only its slightly concave-up flanks answer, weakly)
  assert.ok(Math.max(...frangiRef(line, w, h, { scales, bright: false, c })) < 0.1 * vl);
});

test("structure tensor: hue for stripes at 0, 45 and 90 degrees, coherence near 1", () => {
  const w = 64, h = 64;
  for (const deg of [0, 45, 90]) {
    const a = (deg * Math.PI) / 180, nx = -Math.sin(a), ny = Math.cos(a); // the normal to stripes running along `deg`
    const img = Float64Array.from({ length: w * h }, (_, i) => 1000 + 500 * Math.sin((2 * Math.PI * ((i % w) * nx + Math.floor(i / w) * ny)) / 9));
    const { hue, coherence } = orientationRef(img, w, h, { sigma: 4 });
    const i = 32 * w + 32;
    const got = hue[i] * 180;
    const diff = Math.min(Math.abs(got - deg), 180 - Math.abs(got - deg));
    assert.ok(diff < 3, `${deg} deg: hue says ${got}`);
    assert.ok(coherence[i] > 0.9, `${deg} deg: coherence ${coherence[i]}`);
  }
  assert.deepEqual(hsvToRgb(0, 1, 1).map((x) => Math.round(x * 1000) / 1000), [1, 0, 0]);
  assert.deepEqual(hsvToRgb(0.5, 0, 0.4), [0.4, 0.4, 0.4]);
});
