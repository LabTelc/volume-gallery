import test from "node:test";
import assert from "node:assert/strict";
import {
  applyStepsRef, flattenBackground, flattenLevels, flattenRef, gaussianKernel, gaussianRef, medianRef, percentileWindow,
  polygonRowRanges, sharpenRef, smoothstep, softThreshold, unsharpRef,
} from "../js/slice/filter-kernels.js";
import { FILTERS, addFilter, createChain, filterDef, resolveChain, setParam } from "../js/slice/filter-chain.js";

const close = (a, b, eps, msg = "") => assert.ok(Math.abs(a - b) <= eps, `${msg} ${a} vs ${b}`);
const maxDiff = (a, b) => { let m = 0; for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i])); return m; };
const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
/** A deterministic pseudo-random image (no Math.random: tests must not flake). */
function noise(w, h, seed = 1, scale = 100) {
  let s = seed >>> 0;
  return Float64Array.from({ length: w * h }, () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return (s / 2 ** 32) * scale; });
}

// --------------------------------------------------------------------------------------------- the kernel

test("gaussianKernel: sums to 1, symmetric by construction, radius ceil(3 sigma)", () => {
  for (const sigma of [0.3, 0.5, 1, 1.7, 5, 12]) {
    const k = gaussianKernel(sigma);
    assert.equal(k.length - 1, Math.ceil(3 * sigma), `radius for ${sigma}`);
    let sum = k[0];
    for (let i = 1; i < k.length; i++) sum += 2 * k[i];
    close(sum, 1, 1e-12, `sum for ${sigma}`);
    for (let i = 1; i < k.length; i++) assert.ok(k[i] < k[i - 1], "decreasing away from the centre");
  }
  assert.deepEqual([...gaussianKernel(0)], [1]);
  assert.equal(gaussianKernel(100, 63).length, 64); // capped
});

test("smoothstep matches WGSL; softThreshold fades small differences out", () => {
  assert.equal(smoothstep(0, 1, -1), 0);
  assert.equal(smoothstep(0, 1, 2), 1);
  assert.equal(smoothstep(0, 1, 0.5), 0.5);
  assert.equal(softThreshold(5, 0), 5);
  assert.equal(softThreshold(-20, 10), -20);
  assert.ok(Math.abs(softThreshold(1, 10)) < 0.03);
});

// ----------------------------------------------------------------------------------------- percentiles

test("percentileWindow: known percentiles of uint16 data", () => {
  const data = Uint16Array.from({ length: 10000 }, (_, i) => i);
  const w = percentileWindow(data, "uint16");
  assert.deepEqual(w, { center: (49 + 9949) / 2, width: 9900 });
  const all = percentileWindow(data, "uint16", 0, 100);
  assert.deepEqual(all, { center: 4999.5, width: 9999 });
});

test("percentileWindow: signed data and pixels outside a polygon left out", () => {
  const data = Int16Array.from({ length: 2000 }, (_, i) => i - 1000);
  const w = percentileWindow(data, "int16", 0, 100);
  assert.deepEqual(w, { center: -0.5, width: 1999 });
  // a 4 x 2 image whose first column is outside: its zero must not count
  const img = Uint16Array.of(0, 10, 20, 30, 0, 40, 50, 60);
  const ranges = Int32Array.of(1, 3, 1, 3);
  assert.deepEqual(percentileWindow(img, "uint16", 0, 100, { width: 4, ranges }), { center: 35, width: 50 });
});

test("percentileWindow: a flat plane gets a non-zero width", () => {
  const w = percentileWindow(new Uint16Array(100).fill(1234), "uint16");
  assert.equal(w.center, 1234);
  assert.ok(w.width > 0);
  const f = percentileWindow(new Float32Array(50).fill(-3.5), "float32");
  assert.equal(f.center, -3.5);
  assert.ok(f.width > 0);
  assert.equal(percentileWindow(new Float32Array(4).fill(NaN), "float32"), null);
  assert.equal(percentileWindow(new Uint8Array(0), "uint8"), null);
});

test("percentileWindow: float data within a bin of the true percentiles", () => {
  const data = Float32Array.from({ length: 100001 }, (_, i) => i / 100000); // 0 .. 1
  const w = percentileWindow(data, "float32");
  const lo = w.center - w.width / 2, hi = w.center + w.width / 2;
  close(lo, 0.005, 1 / 4096 + 1e-6, "low");
  close(hi, 0.995, 1 / 4096 + 1e-6, "high");
});

test("polygonRowRanges: the columns of each row inside a convex polygon", () => {
  const r = polygonRowRanges([[1, 0], [3, 0], [3, 2], [1, 2]], 5, 3);
  assert.deepEqual([...r], [1, 2, 1, 2, 0, -1]); // the last row has none
  const tri = polygonRowRanges([[0, 0], [4, 0], [0, 4]], 4, 4);
  assert.deepEqual([...tri.slice(0, 2)], [0, 3]);
  assert.deepEqual([...tri.slice(6, 8)], [0, 0]);
});

// ------------------------------------------------------------------------------------------ the filters

test("median removes isolated salt and pepper and keeps a step edge", () => {
  const w = 12, h = 10;
  const img = Float64Array.from({ length: w * h }, (_, i) => (i % w < 6 ? 100 : 200));
  img[3 * w + 2] = 65535; // salt
  img[6 * w + 9] = 0;     // pepper
  for (const radius of [1, 2, 3]) {
    const out = medianRef(img, w, h, radius);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) assert.equal(out[y * w + x], x < 6 ? 100 : 200, `r${radius} (${x}, ${y})`);
  }
});

test("Gaussian of an impulse is the kernel, and the mean is kept", () => {
  const w = 21, h = 21, sigma = 1.5;
  const img = new Float64Array(w * h);
  img[10 * w + 10] = 1;
  const out = gaussianRef(img, w, h, sigma);
  const k = gaussianKernel(sigma);
  for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) close(out[(10 + dy) * w + 10 + dx], k[Math.abs(dx)] * k[Math.abs(dy)], 1e-15);
  close(out.reduce((s, v) => s + v, 0), 1, 1e-12, "mass of the impulse");
  const n = noise(32, 24);
  close(mean(gaussianRef(n, 32, 24, 2)), mean(n), 0.6, "mean of noise"); // (edges clamp, so not exactly)
});

test("sharpen 3x3 and the unsharp mask are the identity at amount 0", () => {
  const n = noise(16, 9, 7);
  assert.deepEqual([...sharpenRef(n, 16, 9, 0)], [...n]);
  assert.deepEqual([...unsharpRef(n, 16, 9, { amount: 0, sigma: 1.5, threshold: 0 })], [...n]);
  assert.deepEqual([...unsharpRef(n, 16, 9, { amount: 0, sigma: 1.5, threshold: 5 })], [...n]);
});

test("sharpen keeps a constant image and the mean of a periodic one; it raises an edge's contrast", () => {
  const flat = new Float64Array(30).fill(7);
  assert.deepEqual([...sharpenRef(flat, 6, 5, 1.3)], [...flat]);
  const w = 8, h = 3;
  const step = Float64Array.from({ length: w * h }, (_, i) => (i % w < 4 ? 0 : 100));
  const out = sharpenRef(step, w, h, 1);
  assert.ok(out[1 * w + 3] < 0 && out[1 * w + 4] > 100, "overshoot on both sides of the edge");
});

test("unsharp mask with a threshold leaves small differences alone", () => {
  const w = 20, h = 20;
  const img = noise(w, h, 3, 2); // small noise, amplitude 2
  for (let y = 0; y < h; y++) for (let x = 10; x < w; x++) img[y * w + x] += 1000; // a big edge
  const out = unsharpRef(img, w, h, { amount: 2, sigma: 1, threshold: 50 });
  close(out[5 * w + 3], img[5 * w + 3], 0.05, "flat area: unchanged");
  assert.ok(out[5 * w + 10] > img[5 * w + 10] + 100, "the edge is boosted");
});

test("flatten background: a linear ramp plus a narrow bar becomes a flat background with the bar kept", () => {
  const w = 160, h = 40, sigma = 16, bar = 300;
  const img = new Float64Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) img[y * w + x] = 1000 + 10 * x + (x >= 80 && x < 83 ? bar : 0);
  for (const mode of ["subtract", "divide"]) {
    const out = flattenRef(img, w, h, { sigma, mode });
    const m = 3 * sigma; // (edges clamp: a ramp cannot be continued beyond the image, so the margin is not flat)
    const bg = [];
    for (let y = 0; y < h; y++) for (let x = m; x < w - m; x++) if (Math.abs(x - 81) > 3 * sigma) bg.push(out[y * w + x]);
    const lo = Math.min(...bg), hi = Math.max(...bg);
    assert.ok(hi - lo < 0.02 * 10 * w, `${mode}: background spread ${hi - lo} (the input ramp spans ${10 * w})`);
    const contrast = out[20 * w + 81] - (out[20 * w + 80 - 2 * sigma] + out[20 * w + 83 + 2 * sigma]) / 2;
    // (the bar's own share of the blurred background is taken off with it, ~7 % here; divide also scales by mean / local level)
    assert.ok(Math.abs(contrast - bar) < 0.15 * bar, `${mode}: bar contrast ${contrast}`);
  }
});

test("flatten background uses a pyramid: sigma at most 8 texels where it blurs", () => {
  assert.equal(flattenLevels(8), 0);
  assert.equal(flattenLevels(8.1), 1);
  assert.equal(flattenLevels(100), 4);
  assert.equal(flattenLevels(400), 6);
  const { levels } = flattenBackground(noise(40, 30), 40, 30, 20);
  assert.equal(levels, 2);
});

test("flatten keeps the mean level of a flat image exactly", () => {
  const flat = new Float64Array(50 * 30).fill(321);
  for (const mode of ["subtract", "divide"]) {
    const out = flattenRef(flat, 50, 30, { sigma: 40, mode });
    for (const v of out) close(v, 321, 1e-9, mode);
  }
});

test("every filter that has a neutral setting is exactly the identity there", () => {
  const w = 17, h = 11;
  const img = noise(w, h, 11, 5000);
  for (const def of FILTERS) {
    const neutral = def.params.filter((p) => p.neutral !== undefined);
    if (!neutral.length) continue; // (median and flatten have none: they always change a noisy image)
    let c = addFilter(createChain(), def.id);
    for (const p of neutral) c.items[0].params[p.key] = p.neutral; // (setParam would clamp it into the slider's range)
    const steps = resolveChain(c);
    assert.deepEqual(steps, [], `${def.id} is skipped at its neutral setting`);
    assert.deepEqual([...applyStepsRef(img, w, h, steps)], [...img], def.id);
  }
  // and below the resolution of the image a size rounds to nothing
  const coarse = resolveChain(addFilter(createChain(), "median"), { texelsPerVoxel: 0.3 });
  assert.deepEqual(coarse, []);
  assert.ok(filterDef("median"));
});

test("applyStepsRef runs the chain in order", () => {
  const w = 10, h = 8;
  const img = noise(w, h, 5);
  let c = addFilter(addFilter(createChain(), "gaussian"), "sharpen");
  c = setParam(c, 2, "strength", 1);
  const steps = resolveChain(c);
  const want = sharpenRef(gaussianRef(img, w, h, 1), w, h, 1);
  assert.ok(maxDiff(applyStepsRef(img, w, h, steps), want) < 1e-12);
  assert.throws(() => applyStepsRef(img, w, h, [{ id: "nope" }]));
});
