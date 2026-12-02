// Patch 2 CPU references and pure helpers of the Filter layout (filter-kernels.js).
import test from "node:test";
import assert from "node:assert/strict";
import {
  analysisImageRef, analysisRef, applyCurve, bandSplit, bilateralRef, claheRef, destripeRef, equaliseCurve, guidedRef,
  multiscaleRef, octagonSegments, offsetAlongNormal, ringRef, rollingBallRef, slabCombineRef, slabIndices,
  slabMemoryClamp, toneCurve, robustMean, profileResidual, claheCurve,
} from "../js/slice/filter-kernels.js";
import { addFilter, createChain, resolveChain, setParam } from "../js/slice/filter-chain.js";

const maxAbs = (a, b) => { let m = 0; for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i])); return m; };
const std = (a) => { const m = a.reduce((s, v) => s + v, 0) / a.length; return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / a.length); };
function noise(n, seed = 1, scale = 100) {
  let s = seed >>> 0;
  return Float64Array.from({ length: n }, () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return (s / 2 ** 32 - 0.5) * scale; });
}
const region = (img, w, x0, x1, y0, y1) => { const out = []; for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) out.push(img[y * w + x]); return out; };

/** A step (left 1000, right 3000) with noise of amplitude 100. */
function noisyStep(w = 32, h = 24) {
  const n = noise(w * h, 3, 100);
  return Float64Array.from({ length: w * h }, (_, i) => (i % w < w / 2 ? 1000 : 3000) + n[i]);
}

// ------------------------------------------------------------------------------------------- image filters

test("bilateral keeps a step edge and smooths the noise; strength 0 is the identity", () => {
  const w = 32, h = 24, img = noisyStep(w, h);
  const out = bilateralRef(img, w, h, { radius: 3, sigmaSpace: 1.5, sigmaRange: 300 });
  assert.ok(std(region(out, w, 2, 13, 2, 22)) < 0.5 * std(region(img, w, 2, 13, 2, 22)), "noise halved at least");
  const edge = out[12 * w + 17] - out[12 * w + 14];
  assert.ok(edge > 1800, `the step survives: ${edge}`);
  assert.deepEqual(resolveChain(setParam(addFilter(createChain(), "bilateral"), 1, "strength", 0)), []);
});

test("guided filter flattens noise and keeps a strong edge", () => {
  const w = 32, h = 24, img = noisyStep(w, h);
  const out = guidedRef(img, w, h, { radius: 3, eps: 200 ** 2 });
  assert.ok(std(region(out, w, 2, 12, 2, 22)) < 0.6 * std(region(img, w, 2, 12, 2, 22)));
  assert.ok(out[12 * w + 18] - out[12 * w + 13] > 1800);
  // shifting the data does not change the result
  const shifted = guidedRef(img, w, h, { radius: 3, eps: 200 ** 2, shift: 2000 });
  assert.ok(maxAbs(out, shifted) < 1e-6);
});

test("multi-scale: all gains 1 is the identity; fine gain 0 removes a one-pixel line", () => {
  const w = 40, h = 30;
  const img = noise(w * h, 9, 500).map((v, i) => v + 2000);
  const id = multiscaleRef(img, w, h, { fine: 1, medium: 1, coarse: 1, s1: 1, s2: 3, s3: 8 });
  assert.ok(maxAbs(id, img) < 1e-9);
  const line = Float64Array.from({ length: w * h }, (_, i) => 1000 + (i % w === 20 ? 400 : 0));
  const out = multiscaleRef(line, w, h, { fine: 0, medium: 1, coarse: 1, s1: 1, s2: 3, s3: 8 });
  const before = line[15 * w + 20] - line[15 * w + 10], after = out[15 * w + 20] - out[15 * w + 10];
  assert.ok(after < 0.5 * before, `line contrast ${before} -> ${after}`);
});

test("CLAHE stretches a low-contrast gradient, stays inside the range and passes values outside it", () => {
  const w = 64, h = 64, lo = 1000, hi = 2000;
  const img = Float64Array.from({ length: w * h }, (_, i) => 1450 + ((i % w) / w) * 100); // only 10 % of the range used
  img[0] = 500; img[1] = 2500; // outside
  const out = claheRef(img, w, h, { clip: 2, tiles: 4, lo, hi });
  const inside = Array.from(out).slice(2);
  assert.ok(Math.max(...inside) - Math.min(...inside) > 120, `range grows: ${Math.max(...inside) - Math.min(...inside)}`);
  assert.ok(inside.every((v) => v >= lo && v <= hi), "inside the range");
  assert.equal(out[0], 500);
  assert.equal(out[1], 2500);
});

test("CLAHE tile curve: monotonic from 0 to 1, clipping flattens it", () => {
  const counts = new Float64Array(256);
  counts[100] = 1000;
  const sharp = claheCurve(counts, 100), clipped = claheCurve(counts, 2);
  for (const E of [sharp, clipped]) {
    assert.equal(E[0], 0);
    assert.ok(Math.abs(E[256] - 1) < 1e-12);
    for (let i = 1; i <= 256; i++) assert.ok(E[i] >= E[i - 1]);
  }
  assert.ok(clipped[101] - clipped[100] < sharp[101] - sharp[100]);
  assert.deepEqual([...claheCurve(new Float64Array(256), 2)].slice(0, 3), [0, 1 / 256, 2 / 256]);
});

test("ring suppression removes concentric rings from a smooth image and keeps a centred disc mostly intact", () => {
  const w = 96, h = 96, c = 48;
  const base = Float64Array.from({ length: w * h }, (_, i) => 2000 + 3 * (i % w) + 2 * Math.floor(i / w));
  const rings = Float64Array.from(base);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const r = Math.hypot(x + 0.5 - c, y + 0.5 - c);
      // rings ~2 px wide, sparse compared with the smoothing (rings closer than the smoothing width share its
      // average, which is then removed everywhere: the method's own limit)
      for (const R of [8, 40]) rings[y * w + x] += 60 * Math.max(0, 1 - Math.abs(r - R) / 2);
    }
  }
  const out = ringRef(rings, w, h, { strength: 1, smooth: 31, cx: 0.5, cy: 0.5 });
  const inner = [], before = [];
  for (let y = 8; y < 88; y++) for (let x = 8; x < 88; x++) {
    if (Math.hypot(x + 0.5 - c, y + 0.5 - c) > 44) continue;
    inner.push(Math.abs(out[y * w + x] - base[y * w + x]));
    before.push(Math.abs(rings[y * w + x] - base[y * w + x]));
  }
  assert.ok(Math.max(...before) > 50);
  // stated tolerance: the peak drops below 35 % of the ring height and the mean below 25 % (the profile is sampled
  // bilinearly on circles, which blurs a 2-px ring radially, and the Gaussian-smoothed profile keeps part of the
  // ring's own mass: both are limits of the method, not of the data)
  assert.ok(Math.max(...inner) < 0.35 * 60, `residual ${Math.max(...inner)} (rings of 60)`);
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const onRing = inner.filter((_, i) => before[i] > 30), onBefore = before.filter((v) => v > 30);
  const offRing = inner.filter((_, i) => before[i] === 0);
  assert.ok(mean(onRing) < 0.3 * mean(onBefore), `on the rings: ${mean(onRing)} left of ${mean(onBefore)}`);
  assert.ok(mean(offRing) < 0.05 * 60, `elsewhere: ${mean(offRing)} added`);

  const disc = Float64Array.from({ length: w * h }, (_, i) => (Math.hypot((i % w) + 0.5 - c, Math.floor(i / w) + 0.5 - c) < 30 ? 1000 : 0));
  const d = ringRef(disc, w, h, { strength: 1, smooth: 31, cx: 0.5, cy: 0.5 });
  // far from the edge (beyond 3 smoothing sigmas) the disc and the background are untouched
  assert.ok(Math.abs(d[c * w + c] - 1000) < 20);
  assert.ok(Math.abs(d[c * w + 2] - 0) < 20);
  assert.ok(d[c * w + c + 25] > 700, "inside, near the edge: still bright");
});

test("destripe removes added column offsets", () => {
  const w = 80, h = 40;
  const base = Float64Array.from({ length: w * h }, (_, i) => 1500 + 4 * Math.floor(i / w) + 2 * (i % w));
  const striped = Float64Array.from(base, (v, i) => v + ([10, 31, 32, 55].includes(i % w) ? 80 : 0));
  const out = destripeRef(striped, w, h, { rows: false, width: 51, strength: 1 });
  assert.ok(maxAbs(out, base) < 8, `residual ${maxAbs(out, base)} (stripes of 80)`);
  const rows = destripeRef(striped, w, h, { rows: true, width: 51, strength: 0 });
  assert.deepEqual([...rows], [...striped]);
});

test("rolling ball removes a smooth background under small bright dots", () => {
  const w = 80, h = 60;
  const bg = (x, y) => 1000 + 8 * x + 0.05 * (y - 30) ** 2;
  const img = new Float64Array(w * h);
  const dots = [[20, 20], [50, 30], [65, 45]];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    img[y * w + x] = bg(x, y) + (dots.some(([a, b]) => Math.hypot(x - a, y - b) <= 1.5) ? 500 : 0);
  }
  const out = rollingBallRef(img, w, h, { radius: 8, mode: "subtract" });
  const flat = [];
  for (let y = 10; y < 50; y++) for (let x = 10; x < 70; x++) if (!dots.some(([a, b]) => Math.hypot(x - a, y - b) < 5)) flat.push(out[y * w + x]);
  assert.ok(Math.max(...flat) - Math.min(...flat) < 60, `background spread ${Math.max(...flat) - Math.min(...flat)} (input ramp ${8 * 60})`);
  assert.ok(out[30 * w + 50] - out[30 * w + 58] > 400, "the dot stays");
  assert.deepEqual(octagonSegments(10), { a: 4, b: 3 });
});

// ------------------------------------------------------------------------------------------------- slab

test("slab: average of identical planes is the plane, maximum the brightest, median ignores one outlier", () => {
  const p = Float64Array.of(1, 5, 9, 2);
  assert.deepEqual([...slabCombineRef([p, p, p], "average")], [...p]);
  assert.deepEqual([...slabCombineRef([p, Float64Array.of(3, 3, 3, 3)], "max")], [3, 5, 9, 3]);
  assert.deepEqual([...slabCombineRef([p, Float64Array.of(3, 3, 3, 3)], "min")], [1, 3, 3, 2]);
  const outlier = Float64Array.of(1000, 1000, 1000, 1000);
  assert.deepEqual([...slabCombineRef([p, p, outlier, p, p], "median")], [...p]);
  assert.deepEqual([...slabCombineRef([Float64Array.of(1), Float64Array.of(4)], "median")], [2.5]);
});

test("slab slices: centred, and only those that exist at the ends of the volume", () => {
  assert.deepEqual(slabIndices(10, 100, 5), [8, 9, 10, 11, 12]);
  assert.deepEqual(slabIndices(0, 100, 5), [0, 1, 2]);
  assert.deepEqual(slabIndices(99, 100, 3), [98, 99]);
  assert.deepEqual(slabIndices(3, 4, 1), [3]);
});

test("slab planes along the normal: aligned and tilted", () => {
  const sp = { x: 1, y: 1, z: 2 };
  assert.deepEqual(offsetAlongNormal({ x: 5, y: 5, z: 5 }, [0, 0, 1], sp, 4), { x: 5, y: 5, z: 7 }); // 4 units = 2 voxels of z
  const n = [Math.SQRT1_2, 0, Math.SQRT1_2];
  const q = offsetAlongNormal({ x: 5, y: 5, z: 5 }, n, sp, 2);
  assert.ok(Math.abs(q.x - (5 + Math.SQRT2)) < 1e-12 && Math.abs(q.z - (5 + Math.SQRT1_2)) < 1e-12 && q.y === 5);
});

test("slab memory cap clamps the thickness (median keeps every plane)", () => {
  assert.deepEqual(slabMemoryClamp({ width: 1000, height: 1000, mode: "average", thickness: 31 }).thickness, 31);
  const m = slabMemoryClamp({ width: 4096, height: 4096, mode: "median", thickness: 9 });
  assert.ok(m.clamped && m.thickness < 9 && m.thickness % 2 === 1, JSON.stringify(m));
  assert.ok(m.bytes <= 512e6);
  assert.equal(slabMemoryClamp({ width: 20000, height: 20000, mode: "max", thickness: 5 }).thickness, 1);
});

// --------------------------------------------------------------------------------------------- analysis

test("edge map of a step peaks at the step; local variance of a constant is 0; DoG of a constant is 0", () => {
  const w = 30, h = 10;
  const step = Float64Array.from({ length: w * h }, (_, i) => (i % w < 15 ? 0 : 1000));
  const win = { center: 500, width: 1000, gain: 1, blend: 1 };
  const e = analysisImageRef(step, w, h, { ...win, id: "edges", sigma: 1 });
  const row = Array.from(e.slice(5 * w, 6 * w));
  const peak = row.indexOf(Math.max(...row));
  assert.ok(peak === 14 || peak === 15, `peak at ${peak}`);
  assert.equal(row[2], 0); // lo of the window: no edge
  const flat = new Float64Array(w * h).fill(321);
  const v = analysisImageRef(flat, w, h, { ...win, id: "variance", radius: 3 });
  assert.ok(v.every((x) => Math.abs(x - 0) < 1e-6)); // s = 0 -> lo = 0
  const d = analysisImageRef(flat, w, h, { ...win, id: "dog", small: 1, large: 4 });
  assert.ok(d.every((x) => Math.abs(x - 500) < 1e-6)); // zero response -> the window centre
  const l = analysisImageRef(flat, w, h, { ...win, id: "log", sigma: 1.5 });
  assert.ok(l.every((x) => Math.abs(x - 500) < 1e-6));
});

test("the analysis blend: 0 is the chain output, 1 the analysis image", () => {
  const w = 12, h = 6, img = noise(w * h, 4, 300).map((x) => x + 500);
  const a = { id: "edges", sigma: 1, gain: 1, center: 500, width: 1000 };
  assert.deepEqual([...analysisRef(img, w, h, { ...a, blend: 0 })], [...img]);
  assert.ok(maxAbs(analysisRef(img, w, h, { ...a, blend: 1 }), analysisImageRef(img, w, h, a)) < 1e-9);
});

// ---------------------------------------------------------------------------------------- display curves

test("equalise curve: monotonic, 0 and 1 at the ends, identity at strength 0", () => {
  const data = Uint16Array.from({ length: 5000 }, (_, i) => 1000 + (i % 50) ** 2);
  const c = equaliseCurve(data, 1000, 3500);
  assert.equal(c[0], 0);
  assert.equal(c[c.length - 1], 1);
  for (let i = 1; i < c.length; i++) assert.ok(c[i] >= c[i - 1]);
  for (const x of [0, 0.2, 0.5, 0.93, 1]) assert.ok(Math.abs(applyCurve(c, x, 0) - x) < 1e-12);
  const flat = equaliseCurve(new Uint16Array(10), 100, 200); // nothing inside: the identity
  for (let i = 0; i < flat.length; i++) assert.ok(Math.abs(flat[i] - i / (flat.length - 1)) < 1e-6);
});

test("tone curve: sigmoid of contrast 0 is the identity; all curves keep 0 and 1 and rise", () => {
  for (const x of [0, 0.1, 0.5, 0.77, 1]) assert.equal(toneCurve(x, "sigmoid", 0, 0.3), x);
  for (const [mode, c] of [["sigmoid", 0.8], ["sigmoid", -0.6], ["log", 0], ["sqrt", 0]]) {
    assert.ok(Math.abs(toneCurve(0, mode, c, 0.4)) < 1e-9, `${mode} ${c} at 0`);
    assert.ok(Math.abs(toneCurve(1, mode, c, 0.4) - 1) < 1e-9, `${mode} ${c} at 1`);
    let prev = -1;
    for (let i = 0; i <= 20; i++) { const y = toneCurve(i / 20, mode, c, 0.4); assert.ok(y >= prev - 1e-12); prev = y; }
  }
  assert.ok(toneCurve(0.6, "sigmoid", 1, 0.5) > 0.6 && toneCurve(0.6, "sigmoid", -1, 0.5) < 0.6);
});

// ---------------------------------------------------------------------------------------------- helpers

test("export bands cover the image once, each with its halo", () => {
  const b = bandSplit(100, 30, 5);
  assert.deepEqual(b.map((x) => [x.r0, x.r1]), [[0, 30], [30, 60], [60, 90], [90, 100]]);
  assert.deepEqual(b.map((x) => [x.y0, x.y1]), [[0, 35], [25, 65], [55, 95], [85, 100]]);
  assert.deepEqual(bandSplit(10, 100, 3), [{ r0: 0, r1: 10, y0: 0, y1: 10 }]);
});

test("robust mean ignores outliers; the profile residual of a smooth profile is ~0", () => {
  const vals = Array.from({ length: 50 }, (_, i) => 100 + (i % 3));
  vals.push(10000);
  assert.ok(Math.abs(robustMean(vals) - 101) < 0.1);
  assert.equal(robustMean([1, 2]), null);
  const lin = Array.from({ length: 60 }, (_, i) => 3 * i);
  const r = profileResidual(lin, 21);
  for (let i = 12; i < 48; i++) assert.ok(Math.abs(r[i]) < 1e-9);
  assert.equal(profileResidual([null, 5, null], 5)[0], 0);
});
