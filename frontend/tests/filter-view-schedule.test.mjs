// When stage 1 of the Filter layout runs (FilterView.update / picture), with the GPU pipeline, the panes and the
// panel replaced by stand-ins: the instance is made without its constructor, which builds DOM and GPU objects.
import test from "node:test";
import assert from "node:assert/strict";
import { FilterView } from "../js/slice/filter-view.js";
import { SliceState } from "../js/slice/cursor.js";
import { addFilter, createChain, createEffects, heavyPrefixKey, setAnalysis, setParam, setSourceParam } from "../js/slice/filter-chain.js";

function make() {
  const state = new SliceState({ dims: { x: 64, y: 64, z: 32 }, spacing: { x: 1, y: 1, z: 1 }, dtype: "uint16" });
  state.setLayout("filter");
  const geom = state.paneGeom("xy");
  const runs = [];
  const analysisRuns = [];
  const slabStarts = [];
  const fv = Object.create(FilterView.prototype);
  Object.assign(fv, {
    views: {
      requestRender() {},
      renderer: { setCurve() {}, setOrientation() {} },
      exportRegion: () => ({ x0: 0, y0: 0, x1: geom.width, y1: geom.height }),
    },
    heavy: new Map(),
    heavyStates: new Map(),
    _heavySig: "",
    job: null,
    edge: null,
    state,
    chain: createChain(),
    effects: createEffects(),
    bypass: false,
    locked: true,
    status: "",
    error: null,
    picking: null,
    _result: null,
    _windowAt: -Infinity, // (no pause: the window has not just changed)
    slab: {
      job: null,
      start(key) { slabStarts.push(key); this.job = { key }; },
      cancel() { this.job = null; },
    },
    panel: { refresh() {}, render() {}, renderEffects() {} },
    pipeline: {
      result: null,
      chainOut: null,
      slabTex: null,
      runChain(src, steps) { runs.push({ steps, src }); this.chainOut = { id: runs.length }; this.result = this.chainOut; return this.chainOut; },
      runAnalysis(a) { if (a) { analysisRuns.push(a); this.result = { id: `a${analysisRuns.length}` }; } else this.result = this.chainOut; return this.result; },
      freeTextures() { this.result = null; this.chainOut = null; },
      freeSlab() { this.slabTex = null; },
    },
    source: {
      gpu: { texture: { id: "source" } },
      shown: { key: "k1", geom, complete: true, plane: { width: geom.width, height: geom.height, dtype: "uint16", stride: 1, data: new Uint16Array(geom.width * geom.height) } },
    },
  });
  return { fv, runs, analysisRuns, slabStarts, state, geom };
}

test("an empty chain runs nothing and shows the original", () => {
  const { fv, runs } = make();
  fv.update();
  assert.equal(runs.length, 0);
  assert.equal(fv.picture().filtered, false);
});

test("the chain runs once per slice and chain; window, gamma, colours and views do not run it again", () => {
  const { fv, runs, state } = make();
  fv.add("gaussian");
  fv.update();
  assert.equal(runs.length, 1);
  assert.equal(fv.picture().filtered, true);
  for (let i = 0; i < 5; i++) fv.update(); // frames
  state.setWindow({ center: 100, width: 50 });
  state.setGamma(2);
  state.setInvert(true);
  state.setTfPreset("viridis");
  state.setView("xy", { zoom: 3, centerU: 5, centerV: 2 });
  fv.update();
  assert.equal(runs.length, 1, "nothing but drawing changed");
  fv.chain = setParam(fv.chain, 1, "sigma", 2);
  fv.update();
  assert.equal(runs.length, 2, "a parameter changed");
  fv.update();
  assert.equal(runs.length, 2);
});

test("a window change re-runs only a chain that depends on the window width", () => {
  const { fv, runs, state } = make();
  fv.chain = addFilter(createChain(), "unsharp");
  fv.update();
  state.setWindow({ center: 100, width: 50 });
  fv.update();
  assert.equal(runs.length, 1);
  fv.chain = setParam(fv.chain, 1, "threshold", 5);
  fv.update();
  state.setWindow({ center: 100, width: 500 });
  fv.update();
  assert.equal(runs.length, 3);
  assert.equal(runs[2].steps[0].threshold, 25); // 5 % of 500
});

test("a slice that is still loading is not filtered; the last result of the same frame stays on screen", () => {
  const { fv, runs } = make();
  fv.chain = addFilter(createChain(), "median");
  fv.update();
  assert.equal(runs.length, 1);
  const shown = fv.source.shown;
  fv.source.shown = { ...shown, key: "k2", complete: false }; // scrolled: the next slice is arriving
  fv.update();
  assert.equal(runs.length, 1);
  assert.equal(fv.picture().filtered, true, "the last filtered picture stays");
  fv.source.shown.complete = true;
  fv.update();
  assert.equal(runs.length, 2);
  // another frame (a turned plane): the old result must not be drawn in it
  fv.source.shown = { ...shown, key: "k3", complete: false, geom: { ...shown.geom, width: shown.geom.width + 10 } };
  fv.update();
  assert.equal(fv.picture().filtered, false);
});

test("bypass and clearing the chain free the textures; the lock follows filter-lock.js", () => {
  const { fv, runs } = make();
  fv.chain = addFilter(createChain(), "sharpen");
  fv.update();
  assert.ok(fv.pipeline.result);
  fv.bypass = true;
  fv.update();
  assert.equal(fv.pipeline.result, null);
  assert.equal(fv.picture().filtered, false);
  fv.bypass = false;
  fv.update();
  assert.equal(runs.length, 2);
  assert.equal(fv.allows("wheel-step"), false);
  assert.equal(fv.allows("zoom"), true);
  fv.locked = false;
  assert.equal(fv.allows("wheel-step"), true);
});

test("an analysis view re-runs alone when the window changes, after the window rests", () => {
  const { fv, runs, analysisRuns, state } = make();
  fv.chain = setAnalysis(addFilter(createChain(), "median"), "edges");
  fv.update();
  assert.deepEqual([runs.length, analysisRuns.length], [1, 1]);
  state.setWindow({ center: 100, width: 50 });
  fv._windowAt = performance.now(); // (the window was just dragged: it waits)
  fv._later = () => {};
  fv.update();
  assert.deepEqual([runs.length, analysisRuns.length], [1, 1]);
  fv._windowAt = -Infinity; // (it rested)
  fv.update();
  assert.deepEqual([runs.length, analysisRuns.length], [1, 2], "only the analysis ran again");
  assert.equal(analysisRuns[1].width, 50);
  assert.equal(fv.picture().filtered, true);
});

test("a slab starts loading once the slice is complete and the chain runs from it when it is there", () => {
  const { fv, runs, slabStarts } = make();
  fv.chain = setSourceParam(addFilter(createChain(), "median"), "thickness", 5);
  fv.source.shown.complete = false;
  fv.update();
  assert.deepEqual([slabStarts.length, runs.length], [0, 0]);
  fv.source.shown.complete = true;
  fv.update();
  fv.update(); // (one start per slab)
  assert.deepEqual([slabStarts.length, runs.length], [1, 0]);
  fv.pipeline.slabTex = { id: "slab" }; // the loader finished
  fv._slabKey = slabStarts[0];
  fv.slab.job = null;
  fv.update();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].src.texture.id, "slab");
  assert.equal(runs[0].src.sample, "float");
  fv.chain = setSourceParam(fv.chain, "thickness", 1); // back to the slice: the slab goes
  fv.update();
  assert.equal(fv.pipeline.slabTex, null);
  assert.equal(runs[1].src.texture.id, "source");
});

test("a heavy filter is bypassed until applied, then runs as a cached step; panning away or a new setting makes it stale", () => {
  const { fv, runs, geom } = make();
  fv.chain = addFilter(addFilter(createChain(), "tv"), "gaussian");
  const [tv, gauss] = fv.chain.items.map((it) => it.uid);
  const half = { u0: 0, v0: 0, width: geom.width / 2, height: geom.height / 2 };
  fv.views.exportRegion = () => half;
  fv.update();
  assert.equal(fv.heavyInfo(tv).state, "none");
  assert.deepEqual(runs.at(-1).steps.map((s) => s.id), ["gaussian"], "not applied: bypassed, the rest runs live");

  const destroyed = [];
  const core = { x0: 0, y0: 0, x1: geom.width / 2, y1: geom.height / 2 };
  const prefixKey = heavyPrefixKey(fv.chain, tv, fv._ctx(fv.source.shown));
  fv._store(tv, { planeKey: "k1", prefixKey, core, region: core, texture: { destroy() { destroyed.push("tv"); } } });
  fv.update();
  assert.equal(fv.heavyInfo(tv).state, "valid");
  assert.deepEqual(runs.at(-1).steps.map((s) => s.id), ["cached", "gaussian"], "the result, then the later filters live on top");
  const n = runs.length;
  fv.update();
  assert.equal(runs.length, n, "a cached step does not run the chain again by itself");

  fv.chain = setParam(fv.chain, gauss, "sigma", 3); // a later filter: the result stays valid
  fv.update();
  assert.equal(fv.heavyInfo(tv).state, "valid");

  fv.views.exportRegion = () => ({ u0: 0, v0: 0, width: geom.width, height: geom.height }); // zoomed out past the core
  fv.update();
  assert.equal(fv.heavyInfo(tv).state, "stale");
  assert.deepEqual(runs.at(-1).steps.map((s) => s.id), ["gaussian"]);

  fv.views.exportRegion = () => half;
  fv.chain = setParam(fv.chain, tv, "iterations", 7); // its own setting
  fv.update();
  assert.equal(fv.heavyInfo(tv).state, "stale");
  assert.match(fv.heavyInfo(tv).reason, /settings/);

  fv.remove(tv);
  assert.deepEqual(destroyed, ["tv"], "removing the card frees its result");
});

test("at most two heavy results are kept (the least recently used goes)", () => {
  const { fv } = make();
  const gone = [];
  const entry = (k) => ({ planeKey: "k1", prefixKey: "p", core: { x0: 0, y0: 0, x1: 1, y1: 1 }, region: { x0: 0, y0: 0, x1: 1, y1: 1 }, texture: { destroy() { gone.push(k); } } });
  fv._store(1, entry(1));
  fv._store(2, entry(2));
  fv.heavy.get(1).used += 1e9; // (1 was used after 2)
  fv._store(3, entry(3));
  assert.deepEqual([...fv.heavy.keys()].sort(), [1, 3]);
  assert.deepEqual(gone, [2]);
});
