// The Filter layout: the original slice (left), the filter panel (middle) and the filtered slice (right).
//
//   original Pane (one of the three; it loads the plane as always)
//     | onPlane: the image on its texture changed / is complete
//     v
//   FilterView.update() (once per frame, from SliceViews.requestRender), three cached stages:
//     source:   the slab (SlabLoader: the planes around the slice, combined on the GPU), or the slice itself
//     chain:    FilterPipeline.runChain(): the filters at texel resolution, into an r32float texture
//     analysis: FilterPipeline.runAnalysis(): the analysis view blended with the chain's output
//     Each stage runs again only when its key changes (filter-chain.js stageKeys): a window change re-runs the
//     analysis alone (after a short pause: dragging the window is many changes), unless a filter of the chain
//     itself depends on the window.
//     v
//   FilteredPane.draw() (stage 2: the display shader with the window, colours and the display effects)
//
// Nothing here writes the volume, the plane's data or the original's texture. While a new image (or slab) is
// still arriving the last filtered picture stays (if it has the same frame; else the original is shown), so a
// half-filtered or half-loaded slice is never filtered.
//
// The lock is on every time the layout opens or its plane changes; while on, pane input may not move the slice
// (filter-lock.js). The chain, the display effects and the lock live for the page session only (see the TODO in
// filter-chain.js).

import { tr } from "../i18n.js";
import { defineFilteredPane } from "./filter-pane.js";
import { mountFilterPanel } from "./filter-panel.js";
import { FilterPipeline } from "./filter-pipeline.js";
import { SlabLoader } from "./filter-slab.js";
import { HeavyJob, JOB_TEXTURES } from "./filter-heavy.js";
import {
  fitEdgeSigma, gradientP99, heavyReach, heavyRegion, heavyStatus, noiseSigma, planeExtent, ridgeConstant, sampleLine, viewRect,
} from "./filter-heavy-kernels.js";
import { isInputAllowed } from "./filter-lock.js";
import { bandSplit, equaliseCurve, percentileWindow, polygonRowRanges, slabCombineRef, slabIndices } from "./filter-kernels.js";
import { textureFormatFor, isAligned } from "./geometry.js";
import { needsLut } from "./transfer-function.js";
import {
  addFilter, clearChain, createChain, createEffects, effectUniforms, filterDef, heavyPrefixKey, moveFilter, radiusOfInfluence, removeFilter,
  resetAnalysis, resetEffect, resetFilter, resetSource, resolveAnalysis, resolveChain, resolveSource, setAnalysis,
  setAnalysisCollapsed, setAnalysisParam, setCollapsed, setEffectEnabled, setEffectParam, setEnabled, setParam,
  setSourceCollapsed, setSourceParam, texelsPerVoxel,
} from "./filter-chain.js";

const LOCK_ICON = { on: "🔒", off: "🔓" };
const ANALYSIS_PAUSE_MS = 120;  // a window change waits this long before the analysis pass runs again
const EQUALISE_PAUSE_MS = 150;  // ... and before the equalise curve is rebuilt
const EXPORT_BUDGET = 512e6;    // GPU memory an export band may take (bands are split to stay below it)
const EXPORT_TEXTURES = 10;     // full-size float textures a band may need at once (the worst chain), for the budget
const sameFrame = (a, b) => !!a && !!b && a.width === b.width && a.height === b.height && a.pixel === b.pixel
  && a.u.every((c, i) => Math.abs(c - b.u[i]) < 1e-9) && a.v.every((c, i) => Math.abs(c - b.v[i]) < 1e-9);
const clamp01 = (v) => Math.min(1, Math.max(0, v));
const HEAVY_CACHE = 2;          // heavy results kept at once (the least recently used goes)
const HEAVY_MEMORY = 512e6;     // the working memory a heavy job may take
/** A JSON key of steps without their GPU textures (a cached step is known by its entry id). */
const keyOf = (x) => JSON.stringify(x, (k, v) => (k === "texture" ? undefined : v));

export class FilterView {
  /**
   * @param {import("./slice-views.js").SliceViews} views
   * @param {Function} Pane  the slice Pane class (see filter-pane.js)
   */
  constructor(views, Pane) {
    this.views = views;
    this.state = views.state;
    this.chain = createChain();
    this.effects = createEffects();
    this.bypass = false;
    this.locked = true;
    this.source = null;       // the original pane
    this.status = "";         // a line for the panel: what the right pane shows
    this.error = null;
    this.picking = null;      // uid of the ring card whose centre the next click in a pane sets
    this.slabStatus = null;   // { done, total, thickness, wanted, clamped, slow, error } of the slab being / last loaded
    this._unsubPlane = null;
    this._result = null;      // { chainKey, analysisKey, texture, geom, stride } of the last run
    this._slabKey = null;     // key of the finished slab (pipeline.slabTex)
    this._range = null;       // { key, range } the slice's 0.5 / 99.5 percentiles (CLAHE)
    this._eqKey = null;       // key of the equalise curve on the renderer
    this._windowAt = 0;       // when the window last changed (the analysis and the equalise curve wait a moment)
    this._timer = 0;
    this._decor = null;       // what was added to the original pane's header (removed again on leaving)
    this._plane = null;       // { key, sigmaNoise, extent, p99, ridgeC } of the slice on screen (CPU, once per slice)
    this.heavy = new Map();   // key (a card's uid, or "analysis") -> { id, planeKey, prefixKey, core, region, texture, used }
    this._heavyId = 0;
    this.job = null;          // the heavy job running: { key, ac, progress, planeKey }
    this.heavyNote = null;    // { key, text }: why Apply did not start, or how the edge fit went
    this.heavyStates = new Map(); // key -> heavyStatus(), as last planned (the panel shows it)
    this._heavySig = "";
    this.edge = null;         // "Measure blur from an edge": { uid, p0, p1 } (plane coordinates of the original pane)
    this.edgeFits = new Map(); // uid -> { profile, fit, step } of the last measurement (the card plots it)
    this.pipeline = new FilterPipeline(views.device, {
      onError: (message) => { this.error = tr("The GPU could not filter this slice: {message}", { message }); this.panel?.refresh(); },
    });
    this.slab = new SlabLoader(views, this.pipeline, {
      onProgress: (job) => { this.slabStatus = { ...job }; this.panel?.refreshSource(); },
      onDone: (job) => { this._slabKey = job.key; this.slabStatus = { ...job }; this.panel?.refreshSource(); this.views.requestRender(); },
      onError: (job) => { this.slabStatus = { ...job }; this.error = tr("The slab could not be loaded: {error}", { error: job.error }); this.panel?.refresh(); },
    });

    const grid = views.grid;
    this.panelEl = document.createElement("div");
    this.filteredEl = document.createElement("div");
    this.filteredEl.dataset.filterRole = "filtered";
    grid.append(this.panelEl, this.filteredEl);
    const FilteredPane = defineFilteredPane(Pane);
    this.filtered = new FilteredPane(views, this.state.filterAxis, this.filteredEl, this);
    this.panel = mountFilterPanel(this.panelEl, this);
    const refresh = () => this.panel.refresh();
    this._offs = [
      this.state.on("cursor", refresh),
      this.state.on("orientation", () => { refresh(); this.panel.render(); }), // (ring suppression may become (un)available)
      this.state.on("window", () => { this._windowAt = performance.now(); refresh(); }),
    ];
  }

  // ------------------------------------------------------------------------------------------ the original pane

  /** Shows `pane` (the plane of state.filterAxis) as the original; a new plane starts locked. */
  attach(pane) {
    if (pane === this.source) return;
    this._detachSource();
    this.source = pane;
    this.locked = true;
    this.picking = null;
    this.edge = null;
    this._result = null; // (another plane: the last filtered picture does not belong to it)
    this.slab.cancel();
    this.cancelJob();
    pane.el.dataset.filterRole = "original";
    const head = pane.el.querySelector(".slice-head");
    const role = document.createElement("span");
    role.className = "filter-role";
    role.textContent = tr("Original");
    const lock = document.createElement("button");
    lock.type = "button";
    lock.className = "filter-lock";
    lock.addEventListener("click", () => this.setLocked(!this.locked));
    head.prepend(role);
    pane.el.querySelector(".slice-title").after(lock);
    this._decor = { role, lock };
    this._unsubPlane = pane.onPlane(() => this.views.requestRender());
    this.filtered.setAxis(pane.axis);
    this.syncLock();
    this.panel.render();
    this.views.requestRender();
  }

  _detachSource() {
    this._unsubPlane?.();
    this._unsubPlane = null;
    if (this.source) delete this.source.el.dataset.filterRole;
    this._decor?.role.remove();
    this._decor?.lock.remove();
    this._decor = null;
    this.source = null;
  }

  // -------------------------------------------------------------------------------------------------- the lock

  allows(action) {
    return isInputAllowed(this.locked, action);
  }

  setLocked(on) {
    this.locked = !!on;
    this.syncLock();
    this.panel.refresh();
  }

  syncLock() {
    const b = this._decor?.lock;
    if (!b) return;
    b.textContent = this.locked ? LOCK_ICON.on : LOCK_ICON.off;
    b.setAttribute("aria-pressed", String(this.locked));
    b.setAttribute("aria-label", this.locked ? tr("Slice locked; unlock") : tr("Slice unlocked; lock"));
    b.title = this.locked
      ? tr("Locked: scrolling, the arrow keys and dragging cannot change the slice (zoom and pan still work). Click or press L to unlock.")
      : tr("Unlocked: the slice can be changed in both panes. Click or press L to lock it.");
    b.classList.toggle("on", this.locked);
  }

  // ------------------------------------------------------------------------------------------- what is shown

  /** Ring suppression needs circles: the axial (XY) plane, axis-aligned. */
  get ringAvailable() {
    const sh = this.source?.shown;
    return this.state.filterAxis === "xy" && !!sh && isAligned(sh.geom.n);
  }

  /** The slice's 0.5 / 99.5 percentiles (outside a tilted cut left out), once per image; only when CLAHE needs it. */
  _planeRange(sh) {
    if (!this.chain.items.some((it) => it.enabled && it.id === "clahe")) return null;
    if (this._range?.key === sh.key) return this._range.range;
    if (!sh.complete) return this._range?.range ?? null; // (a slice still arriving: the chain waits for it anyway)
    const { width, height, data, dtype } = sh.plane;
    const ranges = isAligned(sh.geom.n) ? null : polygonRowRanges(sh.geom.polygon(), width, height);
    const w = percentileWindow(data, dtype, 0.5, 99.5, { width, ranges });
    const range = w ? { lo: w.center - w.width / 2, hi: w.center + w.width / 2 } : null;
    this._range = { key: sh.key, range };
    return range;
  }

  /**
   * What the heavy filters and the patch 3 views need to know about the slice (CPU, once per complete slice):
   * its noise (Immerkaer, on every second pixel of the original), its value extent and, when asked for, the 99th
   * percentile gradient (Canny) and the ridge filter's constant. Outside a tilted cut is left out.
   */
  _planeInfo(sh) {
    const P = this._plane;
    if (P?.key === sh.key) return P;
    if (!sh.complete) return P ?? { key: null, sigmaNoise: 0, extent: { min: 0, max: 1 }, p99: null, ridgeC: new Map() };
    const { width, height, data } = sh.plane;
    const ranges = isAligned(sh.geom.n) ? null : polygonRowRanges(sh.geom.polygon(), width, height);
    this._plane = { key: sh.key, sigmaNoise: noiseSigma(data, width, height, { ranges }), extent: planeExtent(data, width, { ranges }), p99: null, ridgeC: new Map() };
    return this._plane;
  }

  /** The context the chain's parameters are resolved in: the shown image's resolution, the window, the plane. */
  _ctx(sh) {
    const st = this.state;
    const finest = Math.min(st.spacing.x, st.spacing.y, st.spacing.z) || 1;
    const info = this._planeInfo(sh);
    const fmt = textureFormatFor(sh.plane.dtype);
    if (this.chain.analysis.kind === "canny" && info.p99 === null && info.key === sh.key) info.p99 = gradientP99(sh.plane.data, sh.plane.width, sh.plane.height) || 1;
    return {
      texelsPerVoxel: texelsPerVoxel({ pixel: sh.geom.pixel, finest, stride: sh.plane.stride ?? 1 }),
      windowWidth: st.window.width, windowCenter: st.window.center,
      planeRange: this._planeRange(sh), ringAvailable: this.ringAvailable,
      sigmaNoise: info.sigmaNoise, extent: info.extent, gradientP99: info.p99 ?? 1,
      dataRange: fmt && fmt.sample !== "float" ? fmt.range : null,
    };
  }

  /**
   * The visible area of the Filter layout's plane in the texels of the shown plane (exportRegion gives image
   * pixels; texel i holds image pixel i * stride while the slice streams in coarse).
   */
  _visible(sh) {
    const r = this.views.exportRegion(this.source.axis, "visible");
    const k = sh.plane.stride ?? 1;
    return { u0: r.u0 / k, v0: r.v0 / k, width: r.width / k, height: r.height / k };
  }

  _view(sh) {
    return viewRect(this._visible(sh), sh.plane.width, sh.plane.height);
  }

  /** Whether heavy result `key` (a uid, or "analysis") can be used now; remembered for the panel. */
  _heavyState(key, sh, ctx, view) {
    const entry = this.heavy.get(key) ?? null;
    const st = heavyStatus(entry, { planeKey: sh.key, prefixKey: heavyPrefixKey(this.chain, key, ctx), view });
    this.heavyStates.set(key, st);
    if (st.state === "valid") entry.used = performance.now();
    return st.state === "valid" ? entry : null;
  }

  /** Heavy steps replaced by their valid cached result, or dropped (bypassed) when they have none. */
  _substitute(steps, sh, ctx, view) {
    const out = [];
    for (const s of steps) {
      if (!s.heavy) { out.push(s); continue; }
      const e = this._heavyState(s.uid, sh, ctx, view);
      if (e) out.push({ id: "cached", entry: e.id, texture: e.texture, ox: e.region.x0, oy: e.region.y0, core: e.core });
    }
    return out;
  }

  /**
   * What runs for the slice on screen: { source, steps, analysis } (all empty while bypassed). A heavy filter is a
   * cheap "cached" step while its result is valid (the filters after it run live on top of it) and is left out
   * (bypassed) while it is not; so is the ridge view.
   */
  plan(sh = this.source?.shown) {
    if (!sh || this.bypass) return { source: null, steps: [], analysis: null };
    const ctx = this._ctx(sh);
    const view = this._view(sh);
    this.heavyStates = new Map();
    const steps = this._substitute(resolveChain(this.chain, ctx), sh, ctx, view);
    let analysis = resolveAnalysis(this.chain, ctx);
    if (analysis?.heavy) {
      const e = this._heavyState("analysis", sh, ctx, view);
      analysis = e ? { id: "ridge-cached", entry: e.id, texture: e.texture, ox: e.region.x0, oy: e.region.y0, core: e.core, blend: analysis.blend, gain: 1, center: analysis.center, width: analysis.width } : null;
    }
    return { source: resolveSource(this.chain), steps, analysis };
  }

  activeCount() {
    if (this.bypass) return 0;
    const c = this.chain;
    return c.items.filter((it) => it.enabled).length + (resolveSource(c) ? 1 : 0) + (c.analysis.kind !== "none" ? 1 : 0);
  }

  /** Whether the right pane differs from the left one (for the export dialog's default). */
  isActive() {
    const p = this.plan();
    const fx = effectUniforms(this.effects);
    return !!(p.source || p.steps.length || p.analysis || fx.contours || fx.relief || fx.tone || fx.equalise || fx.clipping || fx.interpolation !== 1);
  }

  /** Runs what changed (called before every frame of the filtered pane). */
  update() {
    const sh = this.source?.shown;
    if (!sh) { this._setStatus(tr("Waiting for the slice…")); return; }
    if (this.job && this.job.planeKey !== sh.key) this.cancelJob(); // (another slice: its result would be stale anyway)
    this._updateCurve(sh);
    const { source, steps, analysis } = this.plan(sh);
    this._syncHeavyPanel();
    this._syncOrientation(analysis);
    if (!source && !steps.length && !analysis) {
      this.slab.cancel();
      if (this._result || this.pipeline.result || this.pipeline.slabTex) { this.pipeline.freeTextures(); this.pipeline.freeSlab(); this._result = null; this._slabKey = null; }
      this.slabStatus = null;
      this._setStatus(this.bypass ? tr("Bypassed: the right pane shows the original") : this.chain.items.length ? tr("No active filter: the right pane shows the original") : "");
      return;
    }
    const fmt = textureFormatFor(sh.plane.dtype);
    if (!fmt || !this.source.gpu.texture) return;
    // the source
    let input;
    let sourceKey = sh.key;
    if (source) {
      sourceKey = `${sh.key}|${JSON.stringify(source)}`;
      if (this._slabKey !== sourceKey || !this.pipeline.slabTex) {
        if (!sh.complete) { this._setStatus(tr("Filtering when the slice has loaded…")); return; }
        if (this.slab.job?.key !== sourceKey) this.slab.start(sourceKey, source, this.source);
        this._setStatus(tr("Loading the slab… (the right pane keeps the last result)"));
        return;
      }
      input = { texture: this.pipeline.slabTex, sample: "float", width: sh.plane.width, height: sh.plane.height };
    } else {
      if (this.pipeline.slabTex || this.slab.job) { this.slab.cancel(); this.pipeline.freeSlab(); this._slabKey = null; this.slabStatus = null; }
      input = { texture: this.source.gpu.texture, sample: fmt.sample, width: sh.plane.width, height: sh.plane.height };
    }
    const chainKey = `${sourceKey}|${sh.plane.dtype}|${keyOf(steps)}`;
    const analysisKey = `${chainKey}|${keyOf(analysis)}`;
    if (this._result?.analysisKey === analysisKey && this.pipeline.result) { this._setStatus(""); return; }
    if (!sh.complete) { this._setStatus(tr("Filtering when the slice has loaded…")); return; }
    this.error = null;
    try {
      if (this._result?.chainKey === chainKey && this.pipeline.chainOut) {
        // only the analysis changed: with the window, wait until it rests
        const wait = ANALYSIS_PAUSE_MS - (performance.now() - this._windowAt);
        if (wait > 0) { this._later(wait); return; }
        this.pipeline.runAnalysis(analysis);
      } else {
        this.pipeline.runChain(input, steps);
        this.pipeline.runAnalysis(analysis);
      }
      this._result = { chainKey, analysisKey, texture: this.pipeline.result, geom: sh.geom, stride: sh.plane.stride ?? 1 };
    } catch (err) {
      console.error("[filter] cannot run the filter chain:", err);
      this.error = tr("Cannot filter: {message}", { message: err.message });
      this._result = null;
    }
    this._setStatus("", true);
  }

  /** The panel follows the heavy cards' states (valid / stale), which panning can change. */
  _syncHeavyPanel() {
    const sig = [...this.heavyStates].map(([k, v]) => `${k}:${v.state}:${v.reason ?? ""}`).join("|") + (this.job ? `|job:${this.job.key}` : "");
    if (sig === this._heavySig) return;
    this._heavySig = sig;
    this.panel.refreshHeavy?.();
  }

  /** Orientation colouring: the display reads its texture, and the colour map editor says it is not used. */
  _syncOrientation(analysis) {
    const on = analysis?.id === "orientation";
    this.views.renderer.setOrientation(on ? this.pipeline.orientTex : null);
    if (!!this.state.colourTableBypassed !== on) this.state.setOption("colourTableBypassed", on);
  }

  /** The labels of the switched-on Apply filters (and the Ridge view), which an export with filters leaves out. */
  exportSkipped() {
    if (this.bypass) return [];
    const out = this.chain.items.filter((it) => it.enabled && filterDef(it.id)?.heavy).map((it) => filterDef(it.id).label);
    if (this.chain.analysis.kind !== "none" && filterDef(this.chain.analysis.kind)?.heavy && this.chain.analysis.blend > 0) out.push(filterDef(this.chain.analysis.kind).label);
    return out;
  }

  /** The noise of the slice on screen (Immerkaer, in data units), null before it is known. */
  get noise() {
    return this._plane && this._plane.key === this.source?.shown?.key ? this._plane.sigmaNoise : null;
  }

  /** The saturation orientation colouring is drawn with (its blend), 0 when it is off. */
  get orientation() {
    const a = this.chain.analysis;
    return !this.bypass && a.kind === "orientation" && this.pipeline.orientTex ? a.blend / 100 : 0;
  }

  // ------------------------------------------------------------------------------------------ heavy filters

  /** What a heavy card shows: { state, reason } plus the job when it runs and the last note. */
  heavyInfo(key) {
    const st = this.heavyStates.get(key) ?? { state: this.heavy.has(key) ? "stale" : "none", reason: this.heavy.has(key) ? "" : tr("Not applied") };
    return { ...st, job: this.job?.key === key ? this.job : null, note: this.heavyNote?.key === key ? this.heavyNote.text : null };
  }

  _note(key, text) {
    this.heavyNote = text ? { key, text } : null;
    this.panel.refreshHeavy?.();
  }

  /**
   * Apply: runs heavy filter `key` (a card's uid, or "analysis" for the ridge view) on the visible area plus a
   * halo, from the output of the live chain before it, in a HeavyJob; its result goes to the cache.
   */
  apply(key) {
    if (this.job) return;
    const sh = this.source?.shown;
    if (!sh?.complete || !this.source.gpu.texture) { this._note(key, tr("Wait until the slice has loaded")); return; }
    const ctx = this._ctx(sh);
    const view = this._view(sh);
    const raw = resolveChain(this.chain, ctx);
    let step, prefix;
    if (key === "analysis") {
      const a = resolveAnalysis(this.chain, ctx);
      if (!a?.heavy) return;
      const info = this._planeInfo(sh);
      const ck = JSON.stringify(a.scales);
      if (!info.ridgeC.has(ck)) info.ridgeC.set(ck, ridgeConstant(sh.plane.data, sh.plane.width, sh.plane.height, a.scales) || 1);
      step = { id: "ridge", scales: a.scales, bright: a.bright, c: info.ridgeC.get(ck) };
      prefix = this._substitute(raw, sh, ctx, view);
    } else {
      const i = raw.findIndex((s) => s.uid === key);
      if (i < 0) { this._note(key, tr("Switch the filter on first")); return; }
      step = raw[i];
      prefix = this._substitute(raw.slice(0, i), sh, ctx, view);
    }
    const { width, height } = sh.plane;
    const reg = heavyRegion({ view: this._visible(sh), width, height, reach: heavyReach(step) });
    if (!reg.ok) { this._note(key, reg.message); return; }
    const bytes = (JOB_TEXTURES[step.id] ?? 8) * reg.pixels * 8;
    if (bytes > HEAVY_MEMORY) { this._note(key, tr("Zoom in: this needs about {x} MB of graphics memory (at most {x2} MB)", { x: Math.round(bytes / 1e6), x2: HEAVY_MEMORY / 1e6 })); return; }
    // the input: the live chain before the filter (on the whole slice, as on screen), cut to the region
    const source = resolveSource(this.chain);
    const fmt = textureFormatFor(sh.plane.dtype);
    let input;
    if (source) {
      if (!this.pipeline.slabTex || this._slabKey !== `${sh.key}|${JSON.stringify(source)}`) { this._note(key, tr("Wait until the slab has loaded")); return; }
      input = { texture: this.pipeline.slabTex, sample: "float", width, height };
    } else {
      input = { texture: this.source.gpu.texture, sample: fmt.sample, width, height };
    }
    const r = reg.region, rw = r.x1 - r.x0, rh = r.y1 - r.y0;
    const device = this.views.device;
    const regionTex = device.createTexture({ size: [rw, rh], format: "r32float", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC });
    try {
      const out = this.pipeline.runChain(input, prefix);
      const enc = device.createCommandEncoder();
      enc.copyTextureToTexture({ texture: out, origin: [r.x0, r.y0] }, { texture: regionTex }, [rw, rh]);
      device.queue.submit([enc.finish()]);
    } catch (err) {
      regionTex.destroy();
      this._note(key, tr("Cannot start: {message}", { message: err.message }));
      return;
    }
    this._result = null; // (the pipeline now holds the prefix: the next frame runs the chain again)
    const job = { key, ac: new AbortController(), progress: 0, planeKey: sh.key, started: performance.now() };
    const prefixKey = heavyPrefixKey(this.chain, key, ctx);
    this.job = job;
    this.heavyNote = null;
    const heavyJob = new HeavyJob(device, {
      step, input: regionTex, width: rw, height: rh, signal: job.ac.signal,
      onProgress: (f) => { job.progress = f; this.panel.refreshHeavy?.(); },
    });
    heavyJob.run()
      .then((texture) => {
        if (this.job !== job) { texture.destroy(); return; }
        this._store(key, { planeKey: sh.key, prefixKey, core: reg.core, region: reg.region, texture });
        const secs = ((performance.now() - job.started) / 1000).toFixed(1);
        this.heavyNote = { key, text: (reg.whole ? tr("Applied to the whole slice ({size} Mpx) in {secs} s, GPU batches: {batches}", { size: (reg.pixels / 1e6).toFixed(2), secs, batches: heavyJob.batches })
          : tr("Applied to the visible area ({size} Mpx) in {secs} s, GPU batches: {batches}", { size: (reg.pixels / 1e6).toFixed(2), secs, batches: heavyJob.batches })) };
      })
      .catch((err) => {
        if (err?.name === "AbortError") return;
        console.error("[filter] the heavy filter failed:", err);
        this.heavyNote = { key, text: tr("Failed: {message}", { message: err.message }) };
      })
      .finally(() => {
        regionTex.destroy();
        if (this.job === job) this.job = null;
        this.panel.refreshHeavy?.();
        this.views.requestRender();
      });
    this.panel.refreshHeavy?.();
    this.views.requestRender();
  }

  /** Stops the heavy job (its textures are freed between batches); the cached results stay. */
  cancelJob() {
    const job = this.job;
    if (!job) return;
    this.job = null;
    job.ac.abort();
    this.panel?.refreshHeavy?.();
  }

  /** Keeps a heavy result; at most HEAVY_CACHE (the least recently used goes). */
  _store(key, entry) {
    this.heavy.get(key)?.texture.destroy();
    this.heavy.set(key, { ...entry, id: ++this._heavyId, used: performance.now() });
    while (this.heavy.size > HEAVY_CACHE) {
      let oldest = null;
      for (const [k, e] of this.heavy) if (k !== key && (!oldest || e.used < this.heavy.get(oldest).used)) oldest = k;
      if (!oldest) break;
      this._drop(oldest);
    }
  }

  _drop(key) {
    this.heavy.get(key)?.texture.destroy();
    this.heavy.delete(key);
  }

  _dropAll() {
    for (const e of this.heavy.values()) e.texture.destroy();
    this.heavy.clear();
  }

  // ------------------------------------------------------------------------------------------ the edge helper

  /** "Measure blur from an edge" for card `uid`: the next drag across an edge in the original pane measures it. */
  startEdge(uid) {
    this.edge = this.edge?.uid === uid ? null : { uid, p0: null, p1: null };
    this.panel.render();
    this.views.requestRender();
  }

  /**
   * Pointer input of a pane while the edge helper waits: it takes the drag (in the original pane only; it moves
   * neither the slice nor the cursor, locked or not). Returns true when it took the event.
   */
  edgePointer(pane, phase, x, y) {
    if (!this.edge) return false;
    if (pane !== this.source) return phase === "down"; // (the other pane: ignored, but it does nothing else either)
    const pt = pane.planePoint(x, y);
    if (phase === "down") { this.edge.p0 = pt; this.edge.p1 = pt; }
    else if (!this.edge.p0) return false;
    else this.edge.p1 = pt;
    if (phase === "up") this._finishEdge();
    this.views.requestRender();
    return true;
  }

  /** The drag was cancelled (the pointer was lost): the helper waits for the next one. */
  cancelEdgeDrag() {
    if (this.edge) { this.edge.p0 = null; this.edge.p1 = null; this.views.requestRender(); }
  }

  _finishEdge() {
    const { uid, p0, p1 } = this.edge;
    this.edge = null;
    const sh = this.source?.shown;
    if (!sh) return;
    const st = this.state;
    const len = Math.hypot(p1.u - p0.u, p1.v - p0.v);
    if (len < 4) { this._note(uid, tr("Drag a short line across a sharp edge (at least a few pixels long)")); this.panel.render(); return; }
    const n = Math.max(32, Math.ceil(len * 4));
    const k = sh.plane.stride ?? 1; // (the points are image pixels; the plane's texels are every stride-th of them)
    const profile = sampleLine(sh.plane.data, sh.plane.width, sh.plane.height, { x: p0.u / k, y: p0.v / k }, { x: p1.u / k, y: p1.v / k }, n);
    const finest = Math.min(st.spacing.x, st.spacing.y, st.spacing.z) || 1;
    const step = (len / (n - 1)) * (sh.geom.pixel / finest); // (in voxels of the finest spacing: the sigma field's unit)
    const fit = fitEdgeSigma(profile, step);
    this.edgeFits.set(uid, { profile, fit, step });
    if (fit.ok) {
      this._chainChanged(setParam(this.chain, uid, "sigma", fit.sigma));
      const it = this.chain.items.find((x) => x.uid === uid);
      const clamped = it && Math.abs(it.params.sigma - fit.sigma) > 1e-6 ? tr(" (outside the field's range: set to {sigma})", { sigma: it.params.sigma }) : "";
      this.heavyNote = { key: uid, text: `${tr("Measured blur σ = {sigma} voxels, fit quality R² = {quality}", { sigma: fit.sigma.toFixed(2), quality: fit.quality.toFixed(3) })}${clamped}` };
    } else {
      this.heavyNote = { key: uid, text: fit.message };
    }
    this.panel.render();
    this.views.requestRender();
  }

  /** A frame again in `ms` (a stage waits for the window to rest). */
  _later(ms) {
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.views.requestRender(), ms + 5);
  }

  /** The equalise curve for the slice on screen and the window (CPU; rebuilt once the window rests). */
  _updateCurve(sh) {
    const fx = this.effects.equalise;
    if (!fx.enabled || !(fx.params.strength > 0)) return;
    const w = this.state.window;
    const key = `${sh.key}|${sh.complete}|${w.center}|${w.width}`;
    if (key === this._eqKey) return;
    const wait = EQUALISE_PAUSE_MS - (performance.now() - this._windowAt);
    if (wait > 0 && this._eqKey) { this._later(wait); return; }
    const { width, height, data } = sh.plane;
    const ranges = isAligned(sh.geom.n) ? null : polygonRowRanges(sh.geom.polygon(), width, height);
    this.views.renderer.setCurve(equaliseCurve(data, w.center - w.width / 2, w.center + w.width / 2, { width, ranges }));
    this._eqKey = key;
  }

  _setStatus(text, force = false) {
    if (text === this.status && !force) return;
    this.status = text;
    this.panel.refresh();
  }

  /** What the filtered pane draws: the filtered texture, or the original's (see the file's comment). */
  picture() {
    const src = this.source;
    const sh = src?.shown;
    if (!sh) return null;
    const original = src.gpu.texture ? { texture: src.gpu.texture, dtype: sh.plane.dtype, stride: sh.plane.stride ?? 1, geom: sh.geom, filtered: false } : null;
    const r = this._result;
    const p = this.plan(sh);
    if (!r || (!p.source && !p.steps.length && !p.analysis)) return original;
    // the last result, also while the next image or slab is arriving (scrolling: the same frame); never one of another frame
    if (r.texture && r.texture === this.pipeline.result && sameFrame(r.geom, sh.geom)) return { texture: r.texture, dtype: "float32", stride: r.stride, geom: r.geom, filtered: true };
    return original;
  }

  draw() {
    this.update();
    this.filtered.draw();
  }

  /** Points to mark in both panes (plane coordinates): the centre of an active ring suppression. */
  overlayMarks() {
    const sh = this.source?.shown;
    if (!sh) return [];
    const marks = !this.ringAvailable ? [] : this.chain.items.filter((it) => it.id === "ring" && it.enabled)
      .map((it) => ({ u: it.params.cx * sh.geom.width, v: it.params.cy * sh.geom.height, picking: this.picking === it.uid }));
    if (this.edge?.p0) marks.push({ line: { u0: this.edge.p0.u, v0: this.edge.p0.v, u1: this.edge.p1.u, v1: this.edge.p1.v } });
    return marks;
  }

  // ---------------------------------------------------------------------------------------------- the panel's actions

  setAxis(axis) {
    this.state.setFilterAxis(axis); // ("filteraxis": the views show that pane and attach() it, locked)
  }

  /** The window of every pane from the 0.5 / 99.5 percentiles of the original slice (outside a tilted cut left out). */
  autoWindow() {
    const sh = this.source?.shown;
    if (!sh) { this._setStatus(tr("No slice yet")); return; }
    const { width, height, data, dtype } = sh.plane;
    const ranges = isAligned(sh.geom.n) ? null : polygonRowRanges(sh.geom.polygon(), width, height);
    const win = percentileWindow(data, dtype, 0.5, 99.5, { width, ranges });
    if (!win) { this._setStatus(tr("The slice has no values to set a window from")); return; }
    this.state.setWindow(win);
    this._setStatus(sh.complete ? "" : tr("Window set from the part of the slice that has loaded"));
  }

  resetWindow() {
    this.state.resetWindow();
  }

  /** The chain changed: `structural` = the cards must be rebuilt (else only a value moved). */
  _chainChanged(next, structural = true) {
    if (next === this.chain) return;
    this.chain = next;
    if (structural) this.panel.render();
    else this.panel.refresh();
    this.views.requestRender();
  }

  add(id) { this._chainChanged(addFilter(this.chain, id)); }
  remove(uid) {
    if (this.picking === uid) this.picking = null;
    if (this.edge?.uid === uid) this.edge = null;
    if (this.job?.key === uid) this.cancelJob();
    this._drop(uid);
    this._chainChanged(removeFilter(this.chain, uid));
  }
  move(uid, index) { this._chainChanged(moveFilter(this.chain, uid, index)); }
  enable(uid, on) { this._chainChanged(setEnabled(this.chain, uid, on)); }
  collapse(uid, on) { this._chainChanged(setCollapsed(this.chain, uid, on)); }
  resetParams(uid) { this._chainChanged(resetFilter(this.chain, uid)); }

  /** A parameter of a card; the cards are rebuilt when other parameters are shown or hidden by it ("when"). */
  setParam(uid, key, value) {
    const it = this.chain.items.find((x) => x.uid === uid);
    const def = it && filterDef(it.id);
    const shapes = def?.params.some((p) => p.when && Object.hasOwn(p.when, key));
    this._chainChanged(setParam(this.chain, uid, key, value), !!shapes);
  }

  setSourceParam(key, value) { this._chainChanged(setSourceParam(this.chain, key, value), false); }
  resetSource() { this._chainChanged(resetSource(this.chain)); }
  collapseSource(on) { this._chainChanged(setSourceCollapsed(this.chain, on)); }
  /** Stops the slab download; the slab is switched off (thickness 1), so it does not start again by itself. */
  cancelSlab() {
    this.slab.cancel();
    this.slabStatus = null;
    this._chainChanged(setSourceParam(this.chain, "thickness", 1));
  }

  setAnalysis(kind) { this._chainChanged(setAnalysis(this.chain, kind)); }
  setAnalysisParam(key, value) {
    const shapes = key !== "blend" && this.chain.analysis.kind === "dog"; // (its two sizes push each other)
    this._chainChanged(setAnalysisParam(this.chain, key, value), shapes);
  }
  resetAnalysis() { this._chainChanged(resetAnalysis(this.chain)); }
  collapseAnalysis(on) { this._chainChanged(setAnalysisCollapsed(this.chain, on)); }

  /** The next click in a pane sets the centre of ring card `uid` (or stops picking). */
  startPick(uid) {
    this.picking = this.picking === uid ? null : uid;
    this.panel.render();
    this.views.requestRender();
  }

  /** A click (x, y) in `pane` while picking: sets the centre; true when it was taken (it then does nothing else). */
  pick(pane, x, y) {
    if (!this.picking) return false;
    const sh = this.source?.shown;
    if (sh) {
      const pt = pane.planePoint(x, y);
      const uid = this.picking;
      let c = setParam(this.chain, uid, "cx", clamp01(pt.u / sh.geom.width));
      c = setParam(c, uid, "cy", clamp01(pt.v / sh.geom.height));
      this.chain = c;
    }
    this.picking = null;
    this.panel.render();
    this.views.requestRender();
    return true;
  }

  /** Everything back to the start: no filters, no slab, no analysis, no display effects, not bypassed. */
  resetAll() {
    this.chain = clearChain(this.chain);
    this.bypass = false;
    this.picking = null;
    this.edge = null;
    this.cancelJob();
    this._dropAll();
    this._setEffects(createEffects());
    this.panel.render();
    this.views.requestRender();
  }

  setBypass(on) {
    this.bypass = !!on;
    this.panel.refresh();
    this.views.requestRender();
  }

  _setEffects(next, structural = true) {
    if (next === this.effects) return;
    const before = this.effects;
    this.effects = next;
    // interpolation and the clipping tint apply to both panes: they live in the state the original pane reads
    const st = this.state;
    const mode = next.interpolation.enabled ? next.interpolation.params.mode : "smooth";
    if (st.interpolation !== mode) st.setOption("interpolation", mode);
    if (st.clipIndicator !== next.clipping.enabled) st.setOption("clipIndicator", next.clipping.enabled);
    if (!next.equalise.enabled && before.equalise.enabled) { this.views.renderer.setCurve(null); this._eqKey = null; }
    if (structural) this.panel.renderEffects();
    this.views.requestRender();
  }

  enableEffect(id, on) { this._setEffects(setEffectEnabled(this.effects, id, on)); }
  setEffectParam(id, key, value) {
    const shapes = filterDef(id)?.params.some((p) => p.when && Object.hasOwn(p.when, key));
    this._setEffects(setEffectParam(this.effects, id, key, value), !!shapes);
  }
  resetEffect(id) { this._setEffects(resetEffect(this.effects, id)); }

  // --------------------------------------------------------------------------------------------------- export

  /**
   * The filtered picture of a slice at the export's full resolution (SliceViews.exportSlice with `filtered`):
   * stage 1 on the plane exportSlice loaded (and its slab), in horizontal bands with a halo of the chain's radius
   * of influence when it is too large for one piece, then drawn by the display shader with the window, colours
   * and display effects of the right pane.
   * @param {object} o
   * @param {"xy"|"xz"|"yz"} o.axis
   * @param {{width, height, dtype, data}} o.plane  the full-resolution plane
   * @param {import("./geometry.js").PaneGeometry} o.geom  its geometry
   * @param {{u0, v0, width, height}} o.full  the part to save (plane pixels)
   * @param {{u: number, v: number}} o.flip
   * @param {number} [o.index]  the slice of the stack (exportSlice's index), for the slab
   * @param {number} o.maxSide  the largest side exportSlice made the plane with (the slab's planes use it too)
   * @param {(text: string) => void} [o.onProgress]
   * @returns {Promise<{width, height, rgba, gray}>}
   */
  async exportImage({ axis, plane, geom, full, flip, index, maxSide, onProgress }) {
    const views = this.views, st = this.state, device = views.device;
    const finest = Math.min(st.spacing.x, st.spacing.y, st.spacing.z) || 1;
    const { width: PW, height: PH } = plane;
    const ranges = isAligned(geom.n) ? null : polygonRowRanges(geom.polygon(), PW, PH);
    const pw = percentileWindow(plane.data, plane.dtype, 0.5, 99.5, { width: PW, ranges });
    const ctx = {
      texelsPerVoxel: texelsPerVoxel({ pixel: geom.pixel, finest }), windowWidth: st.window.width, windowCenter: st.window.center,
      planeRange: pw ? { lo: pw.center - pw.width / 2, hi: pw.center + pw.width / 2 } : null,
      ringAvailable: st.filterAxis === "xy" && isAligned(geom.n),
      dataRange: textureFormatFor(plane.dtype)?.sample !== "float" ? textureFormatFor(plane.dtype)?.range : null,
      gradientP99: this._plane?.p99 ?? 1, sigmaNoise: this._plane?.sigmaNoise ?? 1, extent: this._plane?.extent ?? { min: 0, max: 1 },
    };
    const source = this.bypass ? null : resolveSource(this.chain);
    // heavy (Apply) filters and the ridge view are left out: their results are cached for the screen's region and
    // resolution only (the dialog says so)
    const steps = this.bypass ? [] : resolveChain(this.chain, ctx).filter((s) => !s.heavy);
    let analysis = this.bypass ? null : resolveAnalysis(this.chain, ctx);
    if (analysis?.heavy) analysis = null;

    // the source: the plane, or its slab (loaded at this resolution and combined here, on the CPU)
    let data = plane.data, dtype = plane.dtype;
    if (source) {
      const info = views.sliceInfo(axis);
      const idx = index ?? info.index;
      const ks = slabIndices(idx, info.count, source.thickness);
      const planes = [];
      for (const k of ks) {
        onProgress?.(tr("Loading slab plane {x} of {length}…", { x: planes.length + 1, length: ks.length }));
        if (k === idx) { planes.push(plane.data); continue; }
        const g = st.paneGeomAt(axis, views.slicePos(axis, k), maxSide); // (the export's frame: the same size as the plane)
        const { assembler } = await views.client.loadPlane(g.spec(), { axis, channel: st.channel, priority: 2 });
        if (assembler.plane.width !== PW || assembler.plane.height !== PH) throw new Error(tr("A plane of the slab has a different size"));
        planes.push(assembler.plane.data);
      }
      onProgress?.(tr("Combining the slab…"));
      data = Float32Array.from(slabCombineRef(planes, source.mode));
      dtype = "float32";
    }
    const fmt = textureFormatFor(dtype);

    // bands: as many rows as the memory budget takes, each reading a halo of the chain's reach above and below
    const halo = radiusOfInfluence(steps, analysis);
    const maxRows = Math.max(1, Math.floor(EXPORT_BUDGET / (PW * 4 * EXPORT_TEXTURES)));
    let bands;
    if (!Number.isFinite(halo)) { // (a filter that uses the whole slice: one piece, or not at all)
      if (PH > maxRows) {
        const global = this.chain.items.filter((it) => it.enabled && ["flatten", "clahe", "ring", "destripe"].includes(it.id)).map((it) => filterDef(it.id).label);
        throw new Error(tr("{join} uses the whole slice, which is too large to filter in one piece: export the visible area, or switch it off for the export", { join: global.join(", ") || tr("A filter") }));
      }
      bands = [{ r0: 0, r1: full.height, y0: 0, y1: PH }];
    } else {
      const bandRows = Math.max(16, maxRows - 2 * halo);
      bands = bandSplit(full.height, bandRows, 0).map((b) => ({ r0: b.r0, r1: b.r1, y0: Math.max(0, full.v0 + b.r0 - halo), y1: Math.min(PH, full.v0 + b.r1 + halo) }));
    }

    const fx = effectUniforms(this.effects);
    const lut = needsLut(st.tf);
    const pipe = new FilterPipeline(device);
    const pane = views.renderer.createPane();
    const out = new Uint8ClampedArray(full.width * full.height * 4);
    try {
      for (const [i, b] of bands.entries()) {
        onProgress?.(bands.length > 1 ? tr("Filtering band {x} of {length}…", { x: i + 1, length: bands.length }) : tr("Filtering…"));
        const { y0, y1 } = b, rows = y1 - y0;
        const tex = device.createTexture({ size: [PW, rows], format: fmt.format, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
        device.queue.writeTexture({ texture: tex }, data, { offset: y0 * PW * fmt.bytes, bytesPerRow: PW * fmt.bytes, rowsPerImage: rows }, [PW, rows]);
        const result = pipe.run({ texture: tex, sample: fmt.sample, width: PW, height: rows }, steps, analysis);
        if (analysis?.id === "orientation") views.renderer.setOrientation(pipe.orientTex); // (this band's colours)
        // the rows of the saved image this band delivers (plane rows a .. e), drawn like the right pane
        const a = full.v0 + b.r0, e = full.v0 + b.r1;
        pane.texture = result;
        pane.plane = { dtype: "float32", stride: 1 };
        pane.bindGroups.clear();
        const rgba = await views.renderer.renderToPixels(pane, {
          width: full.width, height: e - a, extent: { u: PW, v: rows },
          view: { centerU: full.u0 + full.width / 2, centerV: (a + e) / 2 - y0 }, ppv: { u: 1, v: 1 }, flip,
          window: st.window, invert: st.invert, gamma: st.gamma, lut,
          interpolation: { pixel: 0, smooth: 1, sharp: 2 }[st.interpolation] ?? 1, clipping: !!st.clipIndicator,
          contours: fx.contours, relief: fx.relief, reliefAngle: fx.reliefAngle, voxelsPerTexel: geom.pixel / finest,
          tone: fx.tone, toneContrast: fx.toneContrast, toneMidpoint: fx.toneMidpoint, equalise: fx.equalise,
          orientation: analysis?.id === "orientation" ? analysis.blend : 0,
        });
        tex.destroy();
        const j0 = flip.v > 0 ? a - full.v0 : full.v0 + full.height - e; // (a flipped image puts the band's rows the other way)
        out.set(rgba, j0 * full.width * 4);
      }
    } finally {
      pane.texture = null;
      views.renderer.destroyPane(pane);
      pipe.dispose();
      views.renderer.setOrientation(this.orientation ? this.pipeline.orientTex : null); // (the screen's again)
    }
    const gray = !lut && !st.clipIndicator && !fx.contours && analysis?.id !== "orientation";
    return { width: full.width, height: full.height, rgba: out, gray, filtered: true };
  }

  // ------------------------------------------------------------------------------------------------- the rest

  stats() {
    return {
      ...this.pipeline.stats(), locked: this.locked, filters: this.activeCount(), bypass: this.bypass,
      slab: this.slab.job ? `${this.slab.job.done}/${this.slab.job.total}` : null,
      heavy: `${this.heavy.size} cached${this.job ? `, ${this.job.key} at ${Math.round(this.job.progress * 100)} %` : ""}`,
      noise: this._plane?.sigmaNoise ?? null,
    };
  }

  dispose() {
    clearTimeout(this._timer);
    this._offs.forEach((off) => off());
    this.slab.cancel();
    this.cancelJob();
    this._dropAll();
    this.views.renderer.setOrientation(null);
    if (this.state.colourTableBypassed) this.state.setOption("colourTableBypassed", false);
    this._detachSource();
    // the display options it set go back to the defaults (other layouts do not show them anyway)
    if (this.state.interpolation !== "smooth") this.state.interpolation = "smooth";
    this.state.clipIndicator = false;
    this.views.renderer.setCurve(null);
    this.panel.destroy();
    this.filtered.dispose();
    this.pipeline.dispose();
    this.panelEl.remove();
    this.filteredEl.remove();
    this._result = null;
  }
}
