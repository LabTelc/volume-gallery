import test from "node:test";
import assert from "node:assert/strict";
import {
  ANALYSES, SOURCE, CATEGORIES, DISPLAY_EFFECTS, FILTERS, TIERS, addFilter, chainHash, clearChain, coerceParam, createChain, createEffects,
  defaultParams, deserializeChain, effectUniforms, filterDef, moveFilter, removeFilter, resetFilter, resolveChain,
  serializeChain, setCollapsed, setEffectEnabled, setEffectParam, setEnabled, setParam, texelsPerVoxel, usesWindow,
  voxelsToTexels,
} from "../js/slice/filter-chain.js";

const ids = (chain) => chain.items.map((it) => it.id);

// ------------------------------------------------------------------------------------------- registry

test("registry: unique ids, a category and a tier for every filter, defaults inside their ranges", () => {
  const all = [...FILTERS, SOURCE, ...ANALYSES, ...DISPLAY_EFFECTS];
  assert.equal(new Set(all.map((f) => f.id)).size, all.length);
  for (const f of all) {
    assert.ok(f.label, f.id);
    assert.ok(Object.hasOwn(TIERS, f.tier), `${f.id} tier`);
    assert.ok(["image", "display", "analysis", "source"].includes(f.kind), `${f.id} kind`);
    if (f.kind !== "display") assert.ok(CATEGORIES.includes(f.category), `${f.id} category`);
    assert.equal(new Set(f.params.map((p) => p.key)).size, f.params.length, `${f.id} param keys`);
    for (const p of f.params) {
      assert.ok(["voxels", "window", "none"].includes(p.scale), `${f.id}.${p.key} scale`);
      if (p.type === "bool") {
        assert.equal(typeof p.default, "boolean", `${f.id}.${p.key} switch`);
      } else if (typeof p.default === "string") {
        assert.ok(p.options.some((o) => o.value === p.default), `${f.id}.${p.key} default is an option`);
      } else {
        assert.ok(p.min <= p.default && p.default <= p.max, `${f.id}.${p.key}: ${p.min} <= ${p.default} <= ${p.max}`);
        assert.ok(p.step > 0, `${f.id}.${p.key} step`);
        if (p.options) for (const o of p.options) assert.ok(o.value >= p.min && o.value <= p.max);
      }
    }
  }
});

test("patch 1 filters are there and are image filters", () => {
  assert.deepEqual(FILTERS.map((f) => f.id).slice(0, 5), ["median", "gaussian", "sharpen", "unsharp", "flatten"]);
  assert.ok(FILTERS.every((f) => f.kind === "image"));
  for (const id of ["interpolation", "clipping", "contours", "relief"]) assert.ok(DISPLAY_EFFECTS.some((f) => f.id === id), id);
});

test("coerceParam clamps numbers, snaps choices and refuses junk", () => {
  const sigma = filterDef("gaussian").params[0];
  assert.equal(coerceParam(sigma, 99), 5);
  assert.equal(coerceParam(sigma, -1), 0.5);
  assert.equal(coerceParam(sigma, "2.5"), 2.5);
  assert.equal(coerceParam(sigma, "abc"), undefined);
  const size = filterDef("median").params[0];
  assert.equal(coerceParam(size, 4.9), 5);
  assert.equal(coerceParam(size, 100), 7);
  const width = filterDef("destripe").params.find((p) => p.key === "width");
  assert.equal(coerceParam(width, 52), 53); // (odd sizes only: a window has a centre)
  assert.equal(coerceParam(width, 4), 5);
  const mode = filterDef("flatten").params.find((p) => p.key === "mode");
  assert.equal(coerceParam(mode, "divide"), "divide");
  assert.equal(coerceParam(mode, "multiply"), undefined);
});

// ------------------------------------------------------------------------------------------- chain operations

test("add appends with default parameters and fresh uids; unknown ids and display effects are ignored", () => {
  let c = createChain();
  c = addFilter(c, "median");
  c = addFilter(c, "gaussian");
  c = addFilter(c, "sharpen", 0);
  assert.deepEqual(ids(c), ["sharpen", "median", "gaussian"]);
  assert.deepEqual(c.items.map((it) => it.uid), [3, 1, 2]);
  assert.deepEqual(c.items[1].params, defaultParams("median"));
  assert.ok(c.items.every((it) => it.enabled && !it.collapsed));
  assert.equal(addFilter(c, "nope"), c);
  assert.equal(addFilter(c, "contours"), c);
});

test("remove drops one item; a missing uid changes nothing", () => {
  let c = createChain();
  for (const id of ["median", "gaussian", "sharpen"]) c = addFilter(c, id);
  const r = removeFilter(c, 2);
  assert.deepEqual(ids(r), ["median", "sharpen"]);
  assert.equal(removeFilter(r, 2), r);
  assert.deepEqual(ids(c), ["median", "gaussian", "sharpen"]); // (the original is not mutated)
});

test("move to both ends, into the middle, onto itself and beyond the ends", () => {
  let c = createChain();
  for (const id of ["median", "gaussian", "sharpen", "unsharp"]) c = addFilter(c, id);
  assert.deepEqual(ids(moveFilter(c, 4, 0)), ["unsharp", "median", "gaussian", "sharpen"]);
  assert.deepEqual(ids(moveFilter(c, 1, 3)), ["gaussian", "sharpen", "unsharp", "median"]);
  assert.deepEqual(ids(moveFilter(c, 1, 1)), ["gaussian", "median", "sharpen", "unsharp"]);
  assert.equal(moveFilter(c, 2, 1), c); // onto itself
  assert.deepEqual(ids(moveFilter(c, 1, 99)), ["gaussian", "sharpen", "unsharp", "median"]);
  assert.deepEqual(ids(moveFilter(c, 4, -5)), ["unsharp", "median", "gaussian", "sharpen"]);
  assert.equal(moveFilter(c, 42, 0), c);
});

test("enable, collapse, setParam (clamped) and reset", () => {
  let c = addFilter(addFilter(createChain(), "gaussian"), "unsharp");
  c = setEnabled(c, 1, false);
  assert.equal(c.items[0].enabled, false);
  c = setCollapsed(c, 2, true);
  assert.equal(c.items[1].collapsed, true);
  c = setParam(c, 1, "sigma", 42);
  assert.equal(c.items[0].params.sigma, 5);
  c = setParam(c, 2, "threshold", -3);
  assert.equal(c.items[1].params.threshold, 0);
  const same = setParam(c, 2, "nonsense", 1);
  assert.equal(same, c);
  assert.equal(setParam(c, 1, "sigma", "x"), c);
  c = resetFilter(c, 1);
  assert.deepEqual(c.items[0].params, defaultParams("gaussian"));
  assert.equal(c.items[0].enabled, false); // reset is about the parameters only
  const cleared = clearChain(c);
  assert.equal(cleared.items.length, 0);
  assert.equal(addFilter(cleared, "median").items[0].uid, c.nextUid); // uids are never reused
});

test("the hash changes only when the effective chain does", () => {
  let c = addFilter(addFilter(createChain(), "gaussian"), "median");
  const h0 = chainHash(c);
  assert.equal(chainHash(setCollapsed(c, 1, true)), h0);
  const off = setEnabled(c, 2, false);
  assert.notEqual(chainHash(off), h0);
  assert.equal(chainHash(setParam(off, 2, "size", 7)), chainHash(off)); // a disabled filter's parameter
  assert.notEqual(chainHash(setParam(c, 1, "sigma", 2)), h0);
  assert.notEqual(chainHash(moveFilter(c, 2, 0)), h0);
  // a filter that does nothing at its setting does not count
  const sh = addFilter(c, "sharpen");
  assert.equal(chainHash(setParam(sh, 3, "strength", 0)), h0);
  assert.notEqual(chainHash(sh), h0);
  // the resolution counts (a coarse image has fewer texels per voxel)
  assert.notEqual(chainHash(c, { texelsPerVoxel: 0.5 }), h0);
});

test("only a filter with a threshold depends on the window width", () => {
  let c = addFilter(createChain(), "unsharp");
  assert.equal(usesWindow(c), false);
  assert.equal(chainHash(c, { windowWidth: 100 }), chainHash(c, { windowWidth: 5000 }));
  c = setParam(c, 1, "threshold", 2);
  assert.equal(usesWindow(c), true);
  assert.notEqual(chainHash(c, { windowWidth: 100 }), chainHash(c, { windowWidth: 5000 }));
  const [s] = resolveChain(c, { windowWidth: 5000 });
  assert.equal(s.threshold, 100); // 2 % of 5000 data units
});

test("serialise and back", () => {
  let c = addFilter(addFilter(createChain(), "flatten"), "median");
  c = setParam(c, 1, "mode", "divide");
  c = setEnabled(c, 2, false);
  const back = deserializeChain(JSON.parse(JSON.stringify(serializeChain(c))));
  assert.deepEqual(serializeChain(back), serializeChain(c));
  assert.equal(deserializeChain({ v: 2 }).items.length, 0);
  assert.deepEqual(ids(deserializeChain({ v: 1, items: [{ id: "bogus" }, { id: "gaussian", params: { sigma: 99 } }] })), ["gaussian"]);
  assert.equal(deserializeChain({ v: 1, items: [{ id: "gaussian", params: { sigma: 99 } }] }).items[0].params.sigma, 5);
});

// ------------------------------------------------------------------------------------------------- units

test("voxels to texels from the pixel size and the stride", () => {
  assert.equal(texelsPerVoxel({ pixel: 1, finest: 1 }), 1);
  assert.equal(texelsPerVoxel({ pixel: 2, finest: 1 }), 0.5); // a coarse image: a texel is two voxels
  assert.equal(texelsPerVoxel({ pixel: 1, finest: 1, stride: 4 }), 0.25);
  assert.equal(texelsPerVoxel({ pixel: 0.012, finest: 0.006 }), 0.5); // physical units
  assert.equal(voxelsToTexels(10, { pixel: 3, finest: 1.5, stride: 2 }), 2.5);
  assert.equal(texelsPerVoxel({ pixel: 0, finest: 1 }), 1); // (nonsense in, the identity out)
});

test("resolveChain converts sizes and drops what does nothing at this resolution", () => {
  let c = createChain();
  for (const id of ["median", "gaussian", "unsharp", "flatten"]) c = addFilter(c, id);
  const full = resolveChain(c, { texelsPerVoxel: 1, windowWidth: 1000 });
  assert.deepEqual(full.map((s) => s.id), ["median", "gaussian", "unsharp", "flatten"]);
  assert.equal(full[0].radius, 1);
  assert.equal(full[1].sigma, 1);
  assert.equal(full[3].sigma, 100);
  const coarse = resolveChain(c, { texelsPerVoxel: 0.25 });
  assert.deepEqual(coarse.map((s) => s.id), ["gaussian", "unsharp", "flatten"]); // a 3-voxel median is less than a texel
  assert.equal(coarse[0].sigma, 0.25);
  const tiny = resolveChain(setParam(c, 2, "sigma", 0.5), { texelsPerVoxel: 0.25 });
  assert.equal(tiny.some((s) => s.id === "gaussian"), false);
  assert.equal(resolveChain(setEnabled(c, 4, false)).some((s) => s.id === "flatten"), false);
});

// -------------------------------------------------------------------------------------------- display effects

test("display effects: off by default, switches and parameters, uniforms", () => {
  let e = createEffects();
  const off = { interpolation: 1, clipping: 0, contours: 0, relief: 0, reliefAngle: 315 };
  const pick = (u) => Object.fromEntries(Object.keys(off).map((k) => [k, u[k]]));
  assert.deepEqual(pick(effectUniforms(e)), off);
  e = setEffectEnabled(e, "interpolation", true);
  e = setEffectParam(e, "interpolation", "mode", "sharp");
  e = setEffectEnabled(e, "contours", true);
  e = setEffectParam(e, "contours", "levels", 99);
  e = setEffectEnabled(e, "relief", true);
  e = setEffectEnabled(e, "clipping", true);
  assert.deepEqual(pick(effectUniforms(e)), { interpolation: 2, clipping: 1, contours: 32, relief: 1, reliefAngle: 315 });
  assert.equal(effectUniforms(setEffectParam(e, "interpolation", "mode", "pixel")).interpolation, 0);
  assert.equal(effectUniforms(setEffectEnabled(e, "interpolation", false)).interpolation, 1); // off = smooth, as before
  assert.equal(setEffectParam(e, "interpolation", "mode", "blurry"), e);
});

// ------------------------------------------------------------------------------------------- patch 2: kinds

import {
  ANALYSIS_BLEND, CLAHE_TILES, SLAB_MEDIAN_MAX, radiusOfInfluence, resetAnalysis, resetSource, resolveAnalysis,
  resolveSource, setAnalysis, setAnalysisParam, setSourceParam, stageKeys,
} from "../js/slice/filter-chain.js";

test("new filters are in the Add menu's categories; source and analysis kinds are not image filters", () => {
  for (const id of ["bilateral", "guided", "clahe", "multiscale", "ring", "destripe"]) {
    const f = filterDef(id);
    assert.equal(f.kind, "image", id);
    assert.ok(CATEGORIES.includes(f.category), id);
  }
  assert.equal(filterDef("guided").noIdentity, true); // documented: no setting is the identity
  assert.equal(SOURCE.kind, "source");
  assert.ok(ANALYSES.every((a) => a.kind === "analysis"));
  assert.ok(["T2"].includes(filterDef("bilateral").tier) && ["T2"].includes(filterDef("clahe").tier));
});

test("the slab source is always first: it cannot be added, moved or removed as an item", () => {
  let c = addFilter(createChain(), "median");
  assert.equal(addFilter(c, "slab"), c);
  assert.equal(addFilter(c, "edges"), c);
  c = setSourceParam(c, "thickness", 5);
  assert.deepEqual(resolveSource(c), { thickness: 5, mode: "average" });
  assert.deepEqual(ids(moveFilter(c, 1, -10)), ["median"]); // (only items move; the source is not one)
  assert.equal(c.items.some((it) => it.id === "slab"), false);
  assert.equal(removeFilter(c, 0), c);
  assert.equal(resolveSource(createChain()), null); // thickness 1 = the slice itself
  assert.equal(setSourceParam(c, "thickness", 4).source.params.thickness, 5); // (odd only: the nearest step from 1 is 3 or 5)
  assert.equal(resolveSource(resetSource(c)), null);
});

test("slab median is limited to 9 slices; switching back keeps the clamped thickness", () => {
  let c = setSourceParam(createChain(), "thickness", 21);
  c = setSourceParam(c, "mode", "median");
  assert.equal(c.source.params.thickness, SLAB_MEDIAN_MAX);
  assert.equal(setSourceParam(c, "thickness", 15).source.params.thickness, SLAB_MEDIAN_MAX);
  c = setSourceParam(c, "mode", "max");
  assert.equal(setSourceParam(c, "thickness", 15).source.params.thickness, 15);
});

test("one analysis view at a time, last, with its own remembered parameters", () => {
  let c = addFilter(createChain(), "gaussian");
  assert.equal(resolveAnalysis(c), null);
  c = setAnalysis(c, "edges");
  c = setAnalysisParam(c, "gain", 3);
  c = setAnalysis(c, "log");
  assert.equal(c.analysis.kind, "log");
  assert.equal(c.analysis.params.edges.gain, 3); // remembered
  assert.equal(setAnalysis(c, "bogus"), c);
  const a = resolveAnalysis(c, { windowCenter: 500, windowWidth: 1000 });
  assert.equal(a.id, "log");
  assert.equal(a.center, 500);
  assert.equal(a.width, 1000);
  assert.equal(resolveAnalysis(setAnalysisParam(c, "blend", 0)), null); // blend 0: the chain's output itself
  assert.equal(setAnalysisParam(c, "blend", 150).analysis.blend, ANALYSIS_BLEND.max);
  assert.equal(resetAnalysis(setAnalysisParam(c, "gain", 7)).analysis.params.log.gain, 1);
  const none = setAnalysis(c, "none");
  assert.equal(setAnalysisParam(none, "gain", 2), none);
});

test("band-pass: the largest size stays larger than the smallest", () => {
  let c = setAnalysis(createChain(), "dog");
  c = setAnalysisParam(c, "small", 8);
  assert.ok(c.analysis.params.dog.large > 8);
  c = setAnalysisParam(c, "large", 2);
  assert.ok(c.analysis.params.dog.large > c.analysis.params.dog.small);
  assert.equal(c.analysis.params.dog.large, 2);
});

test("bilateral: strength sets both sizes, Advanced overrides them, strength 0 is skipped", () => {
  let c = addFilter(createChain(), "bilateral");
  const [s] = resolveChain(c, { windowWidth: 1000 });
  assert.equal(s.radius, Math.round(1 + 5 * 0.3));
  assert.equal(s.sigmaRange, (2 + 28 * 0.3) * 10);
  assert.deepEqual(resolveChain(setParam(c, 1, "strength", 0)), []);
  c = setParam(setParam(c, 1, "advanced", true), 1, "radius", 6);
  c = setParam(c, 1, "range", 5);
  const [t] = resolveChain(setParam(c, 1, "strength", 0), { windowWidth: 1000 });
  assert.deepEqual([t.radius, t.sigmaRange], [6, 50]);
  assert.equal(usesWindow(c), true);
});

test("ring suppression only where it is available; CLAHE only with the slice's range", () => {
  let c = addFilter(addFilter(createChain(), "ring"), "clahe");
  assert.deepEqual(resolveChain(c, { ringAvailable: false }).map((s) => s.id), []);
  const steps = resolveChain(c, { ringAvailable: true, planeRange: { lo: 100, hi: 900 } });
  assert.deepEqual(steps.map((s) => s.id), ["ring", "clahe"]);
  assert.equal(steps[1].tiles, CLAHE_TILES.medium);
  assert.deepEqual(resolveChain(setParam(c, 1, "strength", 0), { planeRange: { lo: 0, hi: 1 } }).map((s) => s.id), ["clahe"]);
});

test("multi-scale with all gains 1 and flatten's two methods", () => {
  let c = addFilter(createChain(), "multiscale");
  assert.deepEqual(resolveChain(c), []);
  c = setParam(c, 1, "fine", 0);
  assert.equal(resolveChain(c, { texelsPerVoxel: 0.5 })[0].s3, 4);
  let f = addFilter(createChain(), "flatten");
  f = setParam(f, 1, "method", "ball");
  assert.deepEqual(resolveChain(f), [{ id: "rollingball", radius: 30, mode: "subtract" }]);
});

test("stage keys: a window change leaves the chain key alone unless a filter uses the window", () => {
  let c = setAnalysis(addFilter(createChain(), "median"), "edges");
  const k1 = stageKeys(c, { windowCenter: 100, windowWidth: 200 });
  const k2 = stageKeys(c, { windowCenter: 300, windowWidth: 900 });
  assert.equal(k1.chain, k2.chain);
  assert.notEqual(k1.analysis, k2.analysis);
  c = addFilter(c, "guided");
  assert.notEqual(stageKeys(c, { windowWidth: 200 }).chain, stageKeys(c, { windowWidth: 900 }).chain);
  assert.notEqual(stageKeys(setSourceParam(c, "thickness", 3)).chain, stageKeys(c).chain);
});

test("radius of influence: finite for local filters, infinite for whole-image ones", () => {
  assert.equal(radiusOfInfluence([{ id: "median", radius: 2 }, { id: "gaussian", sigma: 1 }]), 5);
  assert.equal(radiusOfInfluence([{ id: "guided", radius: 4 }], { id: "variance", radius: 3 }), 11);
  assert.equal(radiusOfInfluence([{ id: "flatten", sigma: 100 }]), Infinity);
  assert.equal(radiusOfInfluence([], { id: "dog", large: 4, small: 1 }), 14);
  assert.equal(radiusOfInfluence([]), 0);
});

test("serialise keeps the slab and the analysis view", () => {
  let c = setSourceParam(addFilter(createChain(), "clahe"), "thickness", 7);
  c = setAnalysisParam(setAnalysis(c, "variance"), "size", 11);
  const back = deserializeChain(JSON.parse(JSON.stringify(serializeChain(c))));
  assert.deepEqual(serializeChain(back), serializeChain(c));
  assert.equal(clearChain(c).source.params.thickness, 1);
  assert.equal(clearChain(c).analysis.kind, "none");
});

// ------------------------------------------------------------------------------------------- patch 3: heavy

import { heavyPrefixKey } from "../js/slice/filter-chain.js";

test("heavy filters: marked, with a warning, and resolved in noise units", () => {
  for (const id of ["nlm", "diffusion", "tv", "rl", "rltv"]) {
    const f = filterDef(id);
    assert.equal(f.heavy, true, id);
    assert.equal(f.tier, "T3", id);
    assert.ok(f.warning, id);
  }
  assert.equal(filterDef("vancittert").tier, "T2");
  assert.ok(!filterDef("vancittert").heavy);
  assert.match(filterDef("rl").warning, /ringing/);
  let c = addFilter(addFilter(createChain(), "nlm"), "diffusion");
  c = setParam(c, 2, "threshold", 4);
  const [n, d] = resolveChain(c, { sigmaNoise: 300 });
  assert.deepEqual([n.heavy, n.uid, n.sigma, d.kappa], [true, 1, 300, 1200]);
  const [r] = resolveChain(addFilter(createChain(), "rltv"), { extent: { min: -1000, max: 3000 }, texelsPerVoxel: 0.5 });
  assert.deepEqual([r.id, r.shift, r.sigma, r.lambda], ["rl", 1000, 0.5, 0.002]);
  assert.equal(resolveChain(addFilter(createChain(), "rl"), { extent: { min: 5, max: 10 } })[0].shift, 0);
});

test("the prefix key: own and earlier settings count, later filters do not", () => {
  let c = addFilter(addFilter(addFilter(createChain(), "gaussian"), "nlm"), "sharpen"); // uids 1, 2, 3
  const k = heavyPrefixKey(c, 2);
  assert.notEqual(heavyPrefixKey(setParam(c, 2, "strength", 2), 2), k);  // its own
  assert.notEqual(heavyPrefixKey(setParam(c, 1, "sigma", 3), 2), k);     // an earlier filter
  assert.equal(heavyPrefixKey(setParam(c, 3, "strength", 1.5), 2), k);   // a later filter
  assert.notEqual(heavyPrefixKey(moveFilter(c, 3, 0), 2), k);            // a filter moved in front of it
  assert.notEqual(heavyPrefixKey(setSourceParam(c, "thickness", 3), 2), k); // the slab
  assert.notEqual(heavyPrefixKey(c, 2, { sigmaNoise: 50 }), heavyPrefixKey(c, 2, { sigmaNoise: 60 })); // (another slice's noise)
  // the ridge view: the whole chain and its own parameters, not the window mapping or the blend
  let a = setAnalysis(c, "ridge");
  const ka = heavyPrefixKey(a, "analysis", { windowCenter: 100, windowWidth: 50 });
  assert.equal(heavyPrefixKey(setAnalysisParam(a, "blend", 40), "analysis", { windowCenter: 900, windowWidth: 500 }), ka);
  assert.notEqual(heavyPrefixKey(setAnalysisParam(a, "largest", 8), "analysis"), ka);
  assert.notEqual(heavyPrefixKey(setParam(a, 3, "strength", 1.5), "analysis"), ka);
});

test("Canny's thresholds stay ordered and scale with the slice's p99 gradient", () => {
  let c = setAnalysis(createChain(), "canny");
  c = setAnalysisParam(c, "low", 60);
  assert.equal(c.analysis.params.canny.high, 60);
  c = setAnalysisParam(c, "high", 20);
  assert.deepEqual([c.analysis.params.canny.low, c.analysis.params.canny.high], [20, 20]);
  const a = resolveAnalysis(setAnalysis(createChain(), "canny"), { gradientP99: 500 });
  assert.deepEqual([a.low, a.high], [50, 150]);
  const r = resolveAnalysis(setAnalysis(createChain(), "ridge"), { texelsPerVoxel: 1 });
  assert.deepEqual([r.heavy, r.bright, r.scales.length], [true, true, 3]);
});
