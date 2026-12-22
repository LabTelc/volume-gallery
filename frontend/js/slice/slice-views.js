// Slice views: three 2D panes (xy / xz / yz) next to the kiln 3D view.
//
//   server (plan + blocks) -> PlaneClient -> PlaneAssembler -> SliceRenderer (WebGPU, one texture per pane)
//                                ^                                   ^
//                                |                                   +-- drawn on demand, never in a free-running loop
//   SliceState (cursor, orientation, views, window, layout) <-- pointer / wheel / keyboard input
//
// Every pane reads the same SliceState. The three panes show three perpendicular planes through the cursor;
// clicking in a pane moves the cursor, and dragging one of its crosshair lines turns the three planes together
// about the cursor, so any pane can show a plane at any angle. A pane asks the server for the plan of its plane
// (a PaneGeometry), fetches the blocks that plan reads from (the ones most pixels need first) and shows the image
// as it fills in.

import { lowerLabel, tm, tn, tr } from "../i18n.js";
import { createPlaneClient } from "./worker-plane-client.js";
import { SliceRenderer, requestSliceDevice } from "./slice-renderer.js";
import { SliceState } from "./cursor.js";
import { bindTouchGestures } from "./touch-gestures.js";
import { lutFor, needsLut } from "./transfer-function.js";
import { SLAB_LABELS, slabOn } from "./slab.js";
import { wheelSteps } from "./wheel.js";
import { LOCK_MESSAGE, LOCK_MESSAGE_MS } from "./filter-lock.js";
import { Overlay3D } from "./overlay-3d.js";
import { hitHandle, paneMeasureSvg, pointFromPane, roundPoint } from "./measure.js";
import { paneNotesSvg, paneRoiSvg } from "./annotation-svg.js";
import { paneRegionSvg } from "./region-svg.js";
import { MAX_POLYGON_POINTS, moved, polygonFrom, shapeFromDrag, turned, withFace, withPoint } from "./region-geom.js";
import { KINDS, shown } from "./measure-kinds.js";
import { PLANE_KEYS } from "./roi.js";
import { computeRoiStats } from "./roi-compute.js";
import { Measure3D } from "./measure-3d.js";
import { ensureMeasureStyles } from "./measure-ui.js";
import { FilterView } from "./filter-view.js";
import { niceScaleLength } from "../scalebar.js";
import {
  lineInBox, AXES, AXIS_INFO, AXIS_COLORS, absView, clamp, clipLineToPolygon, isAligned,
  paneScale, pixelToPlane, planeToPixel, textureFormatFor, zoomAt,
} from "./geometry.js";

const NS = "http://www.w3.org/2000/svg";
const UNIT_LABEL = { micrometer: "\u00b5m", millimeter: "mm", nanometer: "nm", centimeter: "cm", meter: "m" };
const HOLD_MS = 120;      // a new image replaces the one on screen when it is complete, or after this long (then it fills in)
const GAP_PX = 12;        // the crosshair lines leave this much room around the cursor (a press there moves the cursor)
const LINE_HIT_PX = 7;    // how close a press must be to a crosshair line to take it
const CURSOR_HIT_PX = 14; // a press this close to the cursor takes it
const ROT_SNAP = Math.PI / 12; // Shift while turning the lines: steps of 15 degrees
const wrapPi = (a) => Math.atan2(Math.sin(a), Math.cos(a));
const sameFrame = (a, b) => a.width === b.width && a.height === b.height && a.pixel === b.pixel
  && a.u.every((c, i) => Math.abs(c - b.u[i]) < 1e-9) && a.v.every((c, i) => Math.abs(c - b.v[i]) < 1e-9);

function fmtPos(mm, unit) {
  const label = UNIT_LABEL[unit] ?? unit ?? "";
  return `${+mm.toPrecision(4)}${label ? ` ${label}` : ""}`;
}

/**
 * SVG for a scale bar at the bottom-left of a pane (above the read-out line). `umPerPx` is the
 * physical length of one screen pixel along the pane's horizontal axis; the voxel spacing is
 * taken to be micrometres. Returns "" when the pane is too small or the scale is unusable.
 */
export function scaleBarSvg(umPerPx, width, height) {
  if (!(umPerPx > 0) || height < 90 || width < 120) return "";
  const nice = niceScaleLength(umPerPx * clamp(width * 0.25, 60, 150));
  if (!nice) return "";
  const x0 = 14, y = height - 32;
  const len = Math.max(2, Math.round(nice.um / umPerPx));
  const d = `M${x0},${y - 6}V${y}H${x0 + len}V${y - 6}`;
  return `<path d="${d}" fill="none" stroke="#000" stroke-opacity="0.75" stroke-width="4.5" stroke-linejoin="round"/>` +
    `<path d="${d}" fill="none" stroke="#f2f4f8" stroke-width="2"/>` +
    `<text x="${x0}" y="${y - 11}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11" ` +
    `fill="#f2f4f8" stroke="#000" stroke-opacity="0.75" stroke-width="3" paint-order="stroke">${nice.text}</text>`;
}

// ------------------------------------------------------------------------- pane

/**
 * Calls `handler(button)` for a click on a button inside `container`. For touch it does not wait for the
 * click: it acts on pointerup when the finger lifts on the button it touched, and ignores the click that
 * follows.
 */
function onButtonTap(container, handler) {
  let downOn = null;
  let handledAt = -Infinity;
  container.addEventListener("pointerdown", (e) => { downOn = e.pointerType === "touch" ? e.target.closest("button") : null; });
  container.addEventListener("pointerup", (e) => {
    if (e.pointerType !== "touch") return;
    const btn = e.target.closest("button");
    if (!btn || btn !== downOn) return;
    handledAt = performance.now();
    handler(btn);
  });
  container.addEventListener("click", (e) => {
    if (performance.now() - handledAt < 700) return; // the touch tap was dealt with above
    const btn = e.target.closest("button");
    if (btn) handler(btn);
  });
}

export class Pane {
  constructor(views, axis, el) {
    this.views = views;
    this.axis = axis;
    this.el = el;
    this.visible = false;
    this.shown = null;       // what the texture holds: { geom, key, plane, complete }
    this.load = null;        // the image being loaded: { key, geom, ac, t0, asm, swapped, timer }
    this.lines = [];         // the crosshair lines as drawn, in pane pixels (hit testing)
    this.size = { width: 1, height: 1, dpr: 1 };
    this.drag = null;
    this.mdrag = null;       // a mouse press that is measuring: placing a point or dragging one
    this.tmd = null;         // the same for one finger
    this.rubber = null;      // the live end of the measurement being made (a point)
    this.draft = null;       // a rectangle or ellipse being dragged out: { shape, axis, pts }
    this.handles = [];       // the measurement points on this slice, in pane pixels (hit testing)
    this.wheelAcc = 0;
    this.lastDir = 1;
    this.error = null;
    this.busyTimer = null;
    this.flash = null;       // a short message over the HUD: { text, timer } (the Filter layout's lock)
    this.planeListeners = new Set(); // onPlane(): told whenever the image on the texture changes

    const info = AXIS_INFO[axis];
    el.classList.add("slice-pane", "slice-pane-2d");
    el.dataset.visible = "0";
    el.tabIndex = 0;
    el.innerHTML = `
      <canvas class="slice-canvas"></canvas>
      <svg class="slice-svg" xmlns="${NS}"></svg>
      <div class="slice-head">
        <span class="slice-title" style="color:${AXIS_COLORS[info.normal]}" title="${tr("{label} plane (scroll to move it along {toUpperCase}; drag a crosshair line to turn the planes)", { label: info.label, toUpperCase: info.normal.toUpperCase() })}">${info.label}</span>
        <span class="slice-sub"></span>
        <span class="slice-btns">
          <button type="button" data-act="measure" title="${tr("Measure (M): the ruler, and the Measure &amp; regions panel (distances, angles, paths, regions and notes)")}" aria-pressed="false">📏</button>
          <button type="button" data-act="reset" title="${tr("Reset zoom and pan (R)")}">↺</button>
          <button type="button" data-act="max" title="${tr("Maximize / restore (double-click)")}">⤢</button>
        </span>
      </div>
      <div class="slice-tools" role="group" aria-label="${tr("What one finger does")}">
        <button type="button" data-tool="cursor" title="${tr("One finger: drag the crosshair (start on it)")}">⌖</button>
        <button type="button" data-tool="pan" title="${tr("One finger: pan")}">✥</button>
        <button type="button" data-tool="scroll" title="${tr("One finger: scroll through the slices")}">↕</button>
        <button type="button" data-tool="measure" title="${tr("One finger: measure (tap two points, drag a point to move it)")}">📏</button>
      </div>
      <div class="slice-hud"></div>
      <div class="slice-busy" hidden></div>`;
    this.canvas = el.querySelector("canvas");
    this.svg = el.querySelector("svg");
    this.subEl = el.querySelector(".slice-sub");
    this.hudEl = el.querySelector(".slice-hud");
    this.busyEl = el.querySelector(".slice-busy");

    this.ctx = this.canvas.getContext("webgpu");
    this.format = navigator.gpu.getPreferredCanvasFormat();
    this.ctx.configure({ device: views.device, format: this.format, alphaMode: "opaque" });
    this.gpu = views.renderer.createPane();

    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(el);
    ensureMeasureStyles();
    this.bindEdgeHelper(); // (first, and in the capture phase: while it waits it takes the pointer from everything else)
    this.bindRegionInput(); // (also in the capture phase: a region's handle, or drawing a new region, comes before the cursor)
    this.bindInput();
    this.bindTouch();
    this.showTouchTool();
    this.syncMeasuring();
    this.resize();
  }

  get state() {
    return this.views.state;
  }

  /**
   * fn(shown, rows) whenever the image on the texture changes: a new image went on it (rows null), rows
   * {r0, r1} of it were filled in, it is complete, or it was dropped (shown null). The Filter layout's filtered
   * pane uses this to work from the image this pane already holds instead of loading it a second time.
   * @returns {() => void} unsubscribe
   */
  onPlane(fn) {
    this.planeListeners.add(fn);
    return () => this.planeListeners.delete(fn);
  }

  _emitPlane(rows = null) {
    for (const fn of this.planeListeners) fn(this.shown, rows);
  }

  /** Whether the ruler acts in this pane (the Filter layout has no ruler: its clicks are for comparing). */
  get measuringHere() {
    return this.state.measuring && this.state.layout !== "filter";
  }

  /** Whether pane input of kind `action` may run now (see filter-lock.js); says why not in the HUD when not. */
  allow(action) {
    if (this.views.allowInput(action)) return true;
    this.flashHud(LOCK_MESSAGE);
    return false;
  }

  /** Shows `text` in the HUD for a moment (over the value read-out). */
  flashHud(text, ms = LOCK_MESSAGE_MS) {
    clearTimeout(this.flash?.timer);
    this.flash = { text, timer: setTimeout(() => { this.flash = null; this.updateHud(); }, ms) };
    this.updateHud();
  }

  setVisible(v) {
    if (v === this.visible) return;
    this.visible = v;
    this.el.dataset.visible = v ? "1" : "0";
    if (!v) this.cancelPending();
    else {
      this.resize();
      this.sync();
    }
  }

  resize() {
    const dpr = window.devicePixelRatio || 1;
    const max = this.views.device.limits.maxTextureDimension2D;
    const width = Math.max(1, this.el.clientWidth);
    const height = Math.max(1, this.el.clientHeight);
    this.size = { width, height, dpr };
    const cw = clamp(Math.round(width * dpr), 1, max);
    const ch = clamp(Math.round(height * dpr), 1, max);
    if (this.canvas.width !== cw || this.canvas.height !== ch) {
      this.canvas.width = cw;
      this.canvas.height = ch;
    }
    this.views.requestRender();
  }

  // ------------------------------------------------------------ data

  /** Key of the complete image on the texture (null while it is being replaced by one that is not complete yet). */
  get shownKey() {
    return this.shown?.complete ? this.shown.key : null;
  }

  get pendingKey() {
    return this.load?.key ?? null;
  }

  cancelPending() {
    const l = this.load;
    if (l) { l.ac.abort(); clearTimeout(l.timer); }
    this.load = null;
    this.setBusy(false);
  }

  keyFor(geom) {
    const st = this.state;
    return `${this.views.sliceInfo(this.axis).index}/${st.channel}/${geom.key}/${st.slabKey}`;
  }

  /** Whether the pane's plane is the slice stack of its own axis (so scrolling, playing and saving by slice index make sense). */
  get alongOwnAxis() {
    const g = this.state.paneGeom(this.axis);
    const k = ["x", "y", "z"].indexOf(AXIS_INFO[this.axis].normal);
    return Math.abs(g.n[k]) > 1 - 1e-9;
  }

  /** Makes sure the image of the pane's plane (for the cursor and orientation now) is (being) loaded. */
  sync() {
    if (!this.visible) return;
    const st = this.state;
    const geom = st.paneGeom(this.axis);
    const key = this.keyFor(geom);
    if (this.shown?.complete && this.shown.key === key) { this.cancelPending(); return; }
    if (key === this.pendingKey) return;
    this.cancelPending(); // latest wins
    const ac = new AbortController();
    const load = { key, geom, ac, t0: performance.now(), asm: null, swapped: false, timer: 0 };
    this.load = load;
    this.busyTimer = setTimeout(() => { if (this.load === load) this.setBusy(true); }, 120);
    // while scrolling, the slice that was shown fills the picture until the blocks of the new one arrive
    const underlay = this.shown && sameFrame(this.shown.geom, geom) ? this.shown.plane : null;
    this.views.client
      .loadPlane(geom.spec(), { axis: this.axis, channel: st.channel, priority: 2, signal: ac.signal, underlay, slab: st.slabFor(geom), onUpdate: (asm) => this.onLoadUpdate(load, asm) })
      .then(({ assembler }) => this.onLoadDone(load, assembler))
      .catch((err) => {
        if (err?.name === "AbortError" || this.load !== load) return;
        this.load = null;
        clearTimeout(load.timer);
        this.setBusy(false);
        this.error = tm(err.message || String(err));
        this.updateHud();
        this.views.requestRender();
      });
  }

  /** The loading image has changed (cached blocks applied, or a chunk of the stream arrived). */
  onLoadUpdate(load, asm) {
    if (load !== this.load || !asm) return;
    load.asm = asm;
    if (!load.swapped) {
      const wait = HOLD_MS - (performance.now() - load.t0);
      if (this.shown && !asm.complete && wait > 0) { // keep the old image a moment: most loads are done by then
        load.timer ||= setTimeout(() => { load.timer = 0; this.onLoadUpdate(load, load.asm); }, wait + 2);
        return;
      }
      this.swap(load, asm);
      return;
    }
    const rows = asm.takeDirty();
    if (!rows) return;
    this.views.renderer.uploadRows(this.gpu, asm.plane, rows.r0, rows.r1);
    this.shown.complete = asm.complete;
    this._emitPlane(rows);
    this.views.requestRender();
  }

  /** The loading image goes on the texture (in full; the rows that change after this are uploaded as they do). */
  swap(load, asm) {
    try {
      this.views.renderer.upload(this.gpu, asm.plane);
    } catch (err) {
      this.load = null;
      this.cancelPending();
      this.error = tm(err.message);
      this.updateHud();
      return;
    }
    asm.takeDirty();
    load.swapped = true;
    this.error = null;
    this.shown = { geom: load.geom, key: load.key, plane: asm.plane, complete: asm.complete };
    this.views.client.setShown?.(this.axis, asm.plane); // (a worker starts the next image from this one)
    this._emitPlane(null);
    this.views.requestRender();
  }

  onLoadDone(load, asm) {
    if (load !== this.load) return;
    clearTimeout(load.timer);
    this.load = null;
    this.setBusy(false);
    if (!load.swapped) this.swap(load, asm);
    else {
      const rows = asm.takeDirty();
      if (rows) this.views.renderer.uploadRows(this.gpu, asm.plane, rows.r0, rows.r1);
      this.shown.complete = true;
      this._emitPlane(rows);
    }
    this.error = null;
    this.views.requestRender();
    this.prefetch();
  }

  /** While scrolling through slices, warms the cache with the blocks the next slices will need (only at block boundaries: the rest is cached). */
  prefetch() {
    if (!this.views.prefetchEnabled || !this.alongOwnAxis) return; // switched off while a slice sweep plays: only the image on screen is fetched
    const st = this.state;
    const normal = AXIS_INFO[this.axis].normal;
    const bs = this.views.info.blockSize || 64;
    const idx = st.cursor[normal];
    const dir = this.lastDir;
    const r = ((idx % bs) + bs) % bs;
    const near = dir > 0 ? bs - 1 - r : r; // slices to the next block
    if (near > 6) return;
    const target = dir > 0 ? idx + near + 1 : idx - near - 1;
    if (target < 0 || target >= st.dims[normal]) return;
    this.views.client.prefetchPlane(st.paneGeomAt(this.axis, { ...st.pos, [normal]: target + 0.5 }).spec(), { axis: this.axis, channel: st.channel });
  }

  setBusy(on) {
    clearTimeout(this.busyTimer);
    this.busyEl.hidden = !on;
  }

  // ------------------------------------------------------------ drawing

  ppv() {
    const st = this.state;
    return paneScale(st.paneGeom(this.axis), st.views[this.axis], this.size.width, this.size.height);
  }

  /** The view as absolute plane coordinates of the current geometry. */
  absView() {
    const st = this.state;
    return absView(st.views[this.axis], st.paneGeom(this.axis));
  }

  draw() {
    if (!this.visible) return;
    const st = this.state;
    const { dpr } = this.size;
    const ppv = this.ppv();
    // the texture is drawn in the frame of the image it holds (the same as the current one unless the orientation just changed)
    const tg = this.shown?.geom ?? st.paneGeom(this.axis);
    this.views.renderer.draw(this.gpu, this.ctx.getCurrentTexture().createView(), this.format, {
      width: this.canvas.width,
      height: this.canvas.height,
      extent: { u: tg.width, v: tg.height },
      view: absView(st.views[this.axis], tg),
      ppv: { u: ppv.u * dpr, v: ppv.v * dpr },
      flip: st.flips[this.axis],
      window: st.window,
      invert: st.invert,
      gamma: st.gamma,
      lut: needsLut(st.tf), // the plain opaque grey ramp skips the colour table
      ...this.views.filterDisplayOptions(), // (the Filter layout's interpolation and clipping tint; nothing elsewhere)
      segment: st.segment, // ("Mesh from volume": the voxels in the threshold range are tinted)
    });
    this.drawOverlay(ppv);
    this.updateHeader();
  }

  drawOverlay(ppv) {
    const st = this.state;
    const { width, height } = this.size;
    const geom = st.paneGeom(this.axis);
    const view = absView(st.views[this.axis], geom);
    const flip = st.flips[this.axis];
    const toPx = (a, b) => planeToPixel(a, b, width, height, view, ppv, flip);
    const poly = geom.polygon().map(([a, b]) => toPx(a, b));
    const ptsAttr = poly.map((q) => `${q.x.toFixed(1)},${q.y.toFixed(1)}`).join(" ");
    const parts = [];
    if (poly.length >= 3) {
      if (!isAligned(geom.n)) { // a tilted plane: what is outside the volume is background
        parts.push(`<path d="M0,0H${width}V${height}H0Z M${poly.map((q) => `${q.x.toFixed(1)},${q.y.toFixed(1)}`).join("L")}Z" fill="rgb(15,15,15)" fill-rule="evenodd"/>`);
      }
      parts.push(`<polygon points="${ptsAttr}" fill="none" stroke="#ffffff" stroke-opacity="0.18"/>`);
    }
    this.lines = [];
    const cp = geom.project(st.pos);
    const c = toPx(cp.a, cp.b);
    const filterLayout = st.layout === "filter"; // (no crosshairs and no ruler there: the panes are for comparing)
    if (st.showCrosshair && !filterLayout && poly.length >= 3) {
      const gap = GAP_PX / ppv.u; // in plane units
      for (const other of AXES) {
        if (other === this.axis) continue;
        const d = geom.lineDirection(other);
        const span = clipLineToPolygon([cp.a, cp.b], d, geom.polygon());
        if (!span) continue;
        const col = AXIS_COLORS[AXIS_INFO[other].normal]; // the plane `other` is the plane of constant <its normal axis>
        const at = (t) => toPx(cp.a + d[0] * t, cp.b + d[1] * t);
        const seg = (t0, t1) => {
          if (t1 - t0 < 1e-6) return "";
          const p = at(t0), q = at(t1);
          return `<line x1="${p.x.toFixed(1)}" y1="${p.y.toFixed(1)}" x2="${q.x.toFixed(1)}" y2="${q.y.toFixed(1)}" stroke="${col}" stroke-opacity="0.85"/>`;
        };
        const hot = this.hotLine === other || this.drag?.mode === "rotate";
        if (hot) parts.push(`<g stroke-width="2.6" stroke-linecap="round">${seg(span[0], Math.min(span[1], -gap))}${seg(Math.max(span[0], gap), span[1])}</g>`);
        else parts.push(seg(span[0], Math.min(span[1], -gap)), seg(Math.max(span[0], gap), span[1]));
        const e = at(1), f = at(0);
        const sd = { x: e.x - f.x, y: e.y - f.y }; // screen direction of the line (unit: ppv.u is the same along both axes)
        const sl = Math.hypot(sd.x, sd.y) || 1;
        this.lines.push({ other, x: c.x, y: c.y, dx: sd.x / sl, dy: sd.y / sl, t0: span[0] * ppv.u, t1: span[1] * ppv.u });
        for (const t of [span[1] - 14 / ppv.u, span[0] + 14 / ppv.u]) { // grips near the ends
          if (Math.abs(t) < gap + 20 / ppv.u) continue;
          const g = at(t);
          parts.push(`<circle cx="${g.x.toFixed(1)}" cy="${g.y.toFixed(1)}" r="${hot ? 4.5 : 3}" fill="${col}" fill-opacity="${hot ? 0.9 : 0.55}" stroke="#000" stroke-opacity="0.5"/>`);
        }
      }
      parts.push(`<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="3" fill="none" stroke="#fff" stroke-opacity="0.9"/>`);
    }
    if (st.showScaleBar !== false) parts.push(scaleBarSvg(geom.pixel / ppv.u, width, height));
    if (filterLayout) {
      this.handles = [];
      // where the pointer is in either pane, marked in both, so the same detail can be found in the other one
      const hp = this.views.filterHover;
      if (hp) {
        const m = toPx(hp.u, hp.v);
        parts.push(`<g fill="none" stroke-width="1.5"><circle cx="${m.x.toFixed(1)}" cy="${m.y.toFixed(1)}" r="7" stroke="#000" stroke-opacity="0.7" stroke-width="3"/>` +
          `<circle cx="${m.x.toFixed(1)}" cy="${m.y.toFixed(1)}" r="7" stroke="#ffd34d"/></g>`);
      }
      // the centre of ring suppression (and, while it is being picked, a hint at it)
      for (const mk of this.views.filter?.overlayMarks() ?? []) {
        if (mk.line) { // the line of "Measure blur from an edge", while it is drawn (original pane only)
          if (this !== this.views.filter.source) continue;
          const a = toPx(mk.line.u0, mk.line.v0), b = toPx(mk.line.u1, mk.line.v1);
          const d = `M${a.x.toFixed(1)},${a.y.toFixed(1)}L${b.x.toFixed(1)},${b.y.toFixed(1)}`;
          parts.push(`<g fill="none"><path d="${d}" stroke="#000" stroke-opacity="0.7" stroke-width="4"/><path d="${d}" stroke="#7aff9e" stroke-width="1.5"/></g>`);
          continue;
        }
        const m = toPx(mk.u, mk.v), x = m.x.toFixed(1), y = m.y.toFixed(1), col = mk.picking ? "#ff7ad9" : "#7ae3ff";
        parts.push(`<g stroke-width="1.5"><path d="M${x - 9},${y}h18M${x},${y - 9}v18" stroke="#000" stroke-opacity="0.7" stroke-width="3.5"/>` +
          `<path d="M${x - 9},${y}h18M${x},${y - 9}v18" stroke="${col}"/><circle cx="${x}" cy="${y}" r="4" fill="none" stroke="${col}"/></g>`);
      }
    } else {
      const kind = st.measureKind;
      const meas = paneMeasureSvg({
        geom, measures: st.measures.filter(shown), pending: KINDS.includes(kind) ? st.pendingPts : [], pendingKind: KINDS.includes(kind) ? kind : "line", rubber: this.rubber,
        selected: st.measureSel, spacing: st.spacing, unit: st.unit ?? "micrometer", width, height, view, ppv, flip,
      });
      const common = { geom, unit: st.unit ?? "micrometer", width, height, view, ppv, flip };
      const roi = this.alongOwnAxis ? paneRoiSvg({
        ...common, rois: st.rois.filter(shown), selected: st.roiSel, draft: this.draft,
        pendingPoly: kind === "polygon" && st.pendingAxis ? { pts: st.pendingPts, axis: st.pendingAxis } : null, rubber: kind === "polygon" ? this.rubber : null,
        statsOf: (id) => st.roiStats.get(id)?.stats,
      }) : { svg: "", handles: [] };
      const notes = st.showNotes ? paneNotesSvg({ ...common, notes: st.notes.filter(shown), selected: st.noteSel }) : { svg: "", handles: [] };
      const polyDraft = this.polyDraft && st.regionEdit?.tool === "polygon" ? { open: true, pts: this.polyDraft.pts.map((q) => [q[PLANE_KEYS[this.axis].u], q[PLANE_KEYS[this.axis].v]]) } : null;
      const regions = this.alongOwnAxis && (st.regions.length || this.regionDraft || polyDraft || st.regionGrow) ? paneRegionSvg({
        ...common, regions: st.regions, selected: st.regionSel, editing: !!st.regionEdit, draft: this.regionDraft ?? polyDraft, grow: st.regionGrow, sliceMask: st.regionSliceMask,
      }) : { svg: "", handles: [] };
      this.regionHandles = regions.handles;
      this.handles = [...meas.handles, ...roi.handles, ...notes.handles];
      parts.push(regions.svg, roi.svg, meas.svg, notes.svg);
    }
    this.svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    this.svg.innerHTML = parts.join("");
  }

  updateHeader() {
    const st = this.state;
    const n = AXIS_INFO[this.axis].normal;
    const idx = st.cursor[n];
    const zoom = st.views[this.axis].zoom;
    let where;
    if (this.alongOwnAxis) {
      const pos = (idx + 0.5) * st.spacing[n];
      const phys = this.views.info.unit ? ` \u00b7 ${fmtPos(pos, this.views.info.unit)}` : "";
      where = `${n} ${idx + 1} / ${st.dims[n]}${phys}`;
    } else {
      const e = st.euler();
      where = tr("tilted {rx}° {ry}° {rz}°", { rx: e.rx, ry: e.ry, rz: e.rz });
    }
    const stale = this.load ? " \u00b7 \u2026" : "";
    const text = `${where}${zoom !== 1 ? ` \u00b7 ${Math.round(zoom * 100)}%` : ""}${stale}`;
    if (this.subEl.textContent !== text) this.subEl.textContent = text;
  }

  updateHud(text = "") {
    const slab = this.state.slab;
    const thick = slabOn(slab) ? `${tm(SLAB_LABELS[slab.mode])} \u00b7 ${tn(slab.count, "{n} slice", "{n} slices")}` : ""; // (the picture is not one plane)
    this.hudEl.textContent = this.error ?? this.flash?.text ?? [text, thick].filter(Boolean).join("  \u00b7  ");
    this.hudEl.classList.toggle("error", !!this.error);
    this.hudEl.classList.toggle("flash", !this.error && !!this.flash);
  }

  // ------------------------------------------------------------ input

  local(e) {
    const r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  planePoint(x, y) {
    return pixelToPlane(x, y, this.size.width, this.size.height, this.absView(), this.ppv(), this.state.flips[this.axis]);
  }

  moveCursorTo(x, y) {
    const pt = this.planePoint(x, y);
    this.state.setFromPane(this.axis, pt.u, pt.v, this.axis);
  }

  /** Zooms by `factor` about the pointer; views are offsets from the image centre. */
  zoomBy(factor, x, y) {
    const s = this.state, g = s.paneGeom(this.axis);
    const r = zoomAt(this.absView(), factor, x, y, this.size.width, this.size.height, this.ppv(), s.flips[this.axis]);
    s.setView(this.axis, { zoom: r.zoom, centerU: r.centerU - g.width / 2, centerV: r.centerV - g.height / 2 });
  }

  panBy(dx, dy) {
    const s = this.state, ppv = this.ppv(), flip = s.flips[this.axis], v = s.views[this.axis];
    s.setView(this.axis, { centerU: v.centerU - (flip.u * dx) / ppv.u, centerV: v.centerV - (flip.v * dy) / ppv.v });
  }

  // ------------------------------------------------------------ turning the planes

  /** The crosshair line near a pixel, if a press there would take it (not the middle, which moves the cursor). */
  lineAt(x, y, tolerance = LINE_HIT_PX) {
    let best = null, bd = tolerance;
    for (const l of this.lines) {
      const rx = x - l.x, ry = y - l.y;
      const along = rx * l.dx + ry * l.dy;
      const across = Math.abs(-rx * l.dy + ry * l.dx);
      if (Math.abs(along) < GAP_PX || along < l.t0 - 4 || along > l.t1 + 4 || across > bd) continue;
      best = l;
      bd = across;
    }
    return best;
  }

  /** A point (voxel coordinates) in pane pixels. */
  toScreen(p) {
    const st = this.state, cp = st.paneGeom(this.axis).project(p);
    return planeToPixel(cp.a, cp.b, this.size.width, this.size.height, this.absView(), this.ppv(), st.flips[this.axis]);
  }

  /** The cursor in pane pixels. */
  cursorPx() {
    const st = this.state, cp = st.paneGeom(this.axis).project(st.pos);
    return planeToPixel(cp.a, cp.b, this.size.width, this.size.height, this.absView(), this.ppv(), st.flips[this.axis]);
  }

  /** Where the pointer is relative to the cursor, if it is on it (within `radius` px): the cursor is only taken by
   *  pressing on it, a press anywhere else does not move it. */
  grabCursor(x, y, radius = CURSOR_HIT_PX) {
    const c = this.cursorPx();
    return Math.hypot(x - c.x, y - c.y) <= radius ? { x: c.x - x, y: c.y - y } : null;
  }

  /** Angle of a pixel around the cursor in plane coordinates (from u towards v). */
  angleAt(x, y) {
    const g = this.state.paneGeom(this.axis), c = g.project(this.state.pos), q = this.planePoint(x, y);
    return Math.atan2(q.v - c.b, q.u - c.a);
  }

  startRotate(x, y) {
    const st = this.state;
    return { snap: st.orientationSnapshot(), last: this.angleAt(x, y), total: 0 };
  }

  /** Turns the planes so the lines follow the pointer at (x, y); `rot` is what startRotate returned. */
  rotateTo(rot, x, y, snapSteps) {
    const a = this.angleAt(x, y);
    rot.total += wrapPi(a - rot.last);
    rot.last = a;
    const angle = snapSteps ? Math.round(rot.total / ROT_SNAP) * ROT_SNAP : rot.total;
    this.state.rotateAboutPane(this.axis, angle, rot.snap, this.axis);
  }

  setHotLine(l) {
    const other = l?.other ?? null;
    if (other === this.hotLine) return;
    this.hotLine = other;
    this.el.style.cursor = other ? "grab" : "";
    this.views.requestRender();
  }

  /**
   * "Measure blur from an edge" (Filter layout): while it waits, a drag of any pointer (mouse, pen or one finger)
   * in the original pane draws the line across the edge. It moves neither the slice nor the cursor, so it works
   * while the original pane is locked; the other pane's presses are swallowed so a stray click does nothing.
   */
  bindEdgeHelper() {
    const el = this.el;
    let id = null;
    const take = (e, phase) => {
      const f = this.views.filter;
      if (!f?.edge && id === null) return;
      if (phase === "down" && (e.button !== 0 || e.target.closest(".slice-head, .slice-tools"))) return;
      if (phase !== "down" && e.pointerId !== id) return;
      const { x, y } = this.local(e);
      if (!f?.edgePointer(this, phase, x, y)) { if (phase !== "down") id = null; return; }
      e.preventDefault();
      e.stopImmediatePropagation();
      if (phase === "down") { id = e.pointerId; el.setPointerCapture(e.pointerId); }
      if (phase === "up") id = null;
    };
    el.addEventListener("pointerdown", (e) => take(e, "down"), { capture: true });
    el.addEventListener("pointermove", (e) => take(e, "move"), { capture: true });
    el.addEventListener("pointerup", (e) => take(e, "up"), { capture: true });
    el.addEventListener("pointercancel", (e) => { if (e.pointerId === id) { id = null; this.views.filter?.cancelEdgeDrag?.(); } }, { capture: true });
  }

  /**
   * Presses for the named regions (Tools > Measure & regions, while its panel is open): on a handle of a region (select it; move it or
   * one of its faces), or anywhere while a drawing tool is chosen (drag out a new region). Everything else goes on to the
   * other handlers. Mouse, pen and touch alike.
   */
  bindRegionInput() {
    const el = this.el;
    let id = null;
    const take = (e, phase) => {
      if (phase === "down") {
        if (id !== null || e.button !== 0 || e.shiftKey || e.target.closest(".slice-head, .slice-tools")) return;
        const { x, y } = this.local(e);
        if (!this.regionDown(x, y, e.pointerType === "touch" ? 18 : 9)) return;
        id = e.pointerId;
        el.setPointerCapture(id);
        el.focus({ preventScroll: true });
      } else {
        if (e.pointerId !== id) return;
        const { x, y } = this.local(e);
        if (phase === "move") this.regionMove(x, y, e.shiftKey);
        else { id = null; this.regionUp(phase === "cancel"); }
      }
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    el.addEventListener("pointerdown", (e) => take(e, "down"), { capture: true });
    el.addEventListener("pointermove", (e) => take(e, "move"), { capture: true });
    el.addEventListener("pointerup", (e) => take(e, "up"), { capture: true });
    el.addEventListener("pointercancel", (e) => take(e, "cancel"), { capture: true });
  }

  /** A press for the regions: true when it is theirs (see bindRegionInput). */
  regionDown(x, y, tolerance) {
    const st = this.state, edit = st.regionEdit;
    if (!edit || st.layout === "filter") return false;
    const hit = this.alongOwnAxis ? hitHandle(this.regionHandles ?? [], x, y, tolerance) : null;
    if (hit) {
      const r = st.regions.find((q) => q.id === hit.id);
      edit.onSelect(hit.id);
      this.rdrag = r?.editable && r.kind !== "grown" && r.kind !== "mask" && r.kind !== "pores" ? { ...hit, kind: r.kind, spec0: r.spec, start: this.measurePoint(x, y), sx: x, sy: y, moved: false, spec: null } : { what: "none" };
      return true;
    }
    if (!edit.tool) return false;
    if (!this.alongOwnAxis) {
      this.flashHud(tr("Regions are drawn on the slices of the stack: reset the orientation first"), 3000);
      return true;
    }
    if (edit.tool === "polygon") { this.polygonClick(x, y, tolerance); this.rdrag = { what: "none" }; return true; }
    this.rdrag = { what: edit.tool === "grow" ? "seed" : "draw", start: this.measurePoint(x, y), sx: x, sy: y, moved: false };
    return true;
  }

  /**
   * A click with the Polygon tool: a corner (on the slice of the first one; Shift is not needed), or, on the first corner once
   * there are three, the polygon closed and made. Enter makes it too, Backspace takes the last corner back, Esc drops it.
   */
  polygonClick(x, y, tolerance) {
    const p = this.measurePoint(x, y), n = PLANE_KEYS[this.axis].n;
    const d = this.polyDraft;
    if (d && (d.axis !== this.axis || Math.floor(p[n]) !== Math.floor(d.pts[0][n]))) {
      this.flashHud(tr("A polygon lies on one slice: finish it there (Enter) or press Esc"), 3000);
      return;
    }
    if (d && d.pts.length >= 3) {
      const first = this.toScreen(d.pts[0]);
      if (first && Math.hypot(first.x - x, first.y - y) <= tolerance) { this.finishPolygonRegion(); return; }
    }
    if (!d) this.polyDraft = { axis: this.axis, pts: [p] };
    else if (d.pts.length < MAX_POLYGON_POINTS) d.pts.push(p);
    else this.flashHud(tr("At most {MAX_POLYGON_POINTS} corners: click the first one or press Enter", { MAX_POLYGON_POINTS }), 2500);
    if (this.polyDraft.pts.length === 1) this.flashHud(tr("Click the corners; click the first one again (or Enter) to close the polygon"), 3500);
    this.views.requestRender();
  }

  finishPolygonRegion() {
    const d = this.polyDraft, edit = this.state.regionEdit;
    this.polyDraft = null;
    if (d && d.pts.length >= 3 && edit) edit.onCreate(...Object.values(polygonFrom(d.axis, d.pts)));
    else if (d) this.flashHud(tr("A polygon needs three corners at least"), 2500);
    this.views.requestRender();
  }

  regionMove(x, y, shift = false) {
    const d = this.rdrag, st = this.state, edit = st.regionEdit;
    if (!d || d.what === "none" || d.what === "seed" || !edit) return;
    if (!d.moved && Math.hypot(x - d.sx, y - d.sy) <= 3) return;   // (a click is not a drag)
    d.moved = true;
    const p = this.measurePoint(x, y);
    const keys = PLANE_KEYS[this.axis];
    if (d.what === "draw") {
      const snap = (q) => (edit.tool === "box" ? { x: Math.round(q.x), y: Math.round(q.y), z: q.z, [keys.n]: q[keys.n] } : q);
      this.regionDraft = shapeFromDrag(edit.tool, this.axis, snap(d.start), snap(p), st.spacing);
      this.views.requestRender();
      return;
    }
    if (d.what === "center") {
      d.spec = moved(d.spec0, { [keys.u]: Math.round(p[keys.u] - d.start[keys.u]), [keys.v]: Math.round(p[keys.v] - d.start[keys.v]) }, d.kind);
    } else if (d.what === "turn") {
      // the angle the pointer went round the centre, physically, in whole degrees (Shift: steps of 15)
      const c = d.spec0.center, sp = st.spacing, iu = { x: 0, y: 1, z: 2 }[keys.u], iv = { x: 0, y: 1, z: 2 }[keys.v];
      const ang = (q) => Math.atan2((q[keys.v] - c[iv]) * sp[keys.v], (q[keys.u] - c[iu]) * sp[keys.u]);
      let deg = ((ang(p) - ang(d.start)) * 180) / Math.PI;
      const step = shift ? 15 : 1;
      deg = Math.round(deg / step) * step;
      // from u towards v is a turn about +n when (u, v, n) is right-handed (XY, YZ), about -n otherwise (XZ)
      const hand = this.axis === "xz" ? -1 : 1;
      d.spec = turned(d.spec0, keys.n, (hand * deg * Math.PI) / 180, d.kind);
    } else if (d.what === "point") {
      d.spec = withPoint(d.spec0, d.i, p[keys.u], p[keys.v]);
    } else {
      d.spec = withFace(d.spec0, d.a, d.side, Math.round(p[d.a]), d.kind);
    }
    edit.onChange(d.id, d.spec, false);
  }

  regionUp(cancelled) {
    const d = this.rdrag, st = this.state, edit = st.regionEdit;
    this.rdrag = null;
    const draft = this.regionDraft;
    this.regionDraft = null;
    if (!d || !edit) { this.views.requestRender(); return; }
    if (d.what === "seed") {
      if (!cancelled) edit.onSeed?.(this.axis, d.start);
    } else if (d.what === "draw") {
      if (!cancelled && draft) edit.onCreate(draft.kind, draft.spec);
      else if (!cancelled && !d.moved) this.flashHud(tr("Drag to draw the region (Esc: stop drawing)"), 2500);
    } else if (d.what !== "none" && d.moved && d.spec) {
      edit.onChange(d.id, cancelled ? d.spec0 : d.spec, true);
    }
    this.views.requestRender();
  }

  bindInput() {
    const el = this.el;
    const st = () => this.state;
    let spaceDown = false;

    const noMenu = (e) => e.preventDefault();
    el.addEventListener("contextmenu", noMenu);

    el.addEventListener("pointerdown", (e) => {
      if (e.pointerType === "touch" || e.target.closest(".slice-head, .slice-tools")) return; // touch: see bindTouch()
      el.focus({ preventScroll: true });
      if (e.button === 0 && this.views.filter?.picking) { // "Pick centre" of the Filter layout: this click is only that
        const { x, y } = this.local(e);
        if (this.views.filter.pick(this, x, y)) { e.preventDefault(); return; }
      }
      if (this.measuringHere && e.button === 0 && !e.shiftKey && !spaceDown) { // the ruler: this press places or moves a point
        e.preventDefault();
        el.setPointerCapture(e.pointerId);
        const { x, y } = this.local(e);
        this.measureDown(x, y, e.pointerId);
        return;
      }
      const { x, y } = this.local(e);
      const line = e.button === 0 && !e.shiftKey && !spaceDown ? this.lineAt(x, y) : null;
      const mode = line ? "rotate" : e.button === 1 || e.button === 2 || (e.button === 0 && (e.shiftKey || spaceDown)) ? "pan" : e.button === 0 ? "cursor" : null;
      const off = mode === "cursor" ? this.grabCursor(x, y) : null; // (the cursor follows the pointer from where it was grabbed)
      if (!mode || (mode === "cursor" && !off)) return;
      if (!this.allow(mode === "rotate" ? "rotate-drag" : mode === "cursor" ? "cursor-drag" : "pan")) { e.preventDefault(); return; }
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      this.drag = { mode, id: e.pointerId, x, y, off, rot: mode === "rotate" ? this.startRotate(x, y) : null };
      if (mode === "rotate") this.el.style.cursor = "grabbing";
      if (e.button === 2) window.addEventListener("contextmenu", noMenu, true); // (Windows opens it on release: maybe outside the pane)
      st().beginInteraction();
    });

    el.addEventListener("pointermove", (e) => {
      if (e.pointerType === "touch") return;
      const { x, y } = this.local(e);
      if (this.mdrag && this.mdrag.id === e.pointerId) {
        this.measureMove(x, y);
        return;
      }
      if (!this.drag) {
        this.setHotLine(st().showCrosshair && !st().measuring ? this.lineAt(x, y) : null);
        this.hover(x, y);
        if (this.measuringHere && st().pending) this.setRubber(this.measurePoint(x, y)); // live line to the pointer
        return;
      }
      const dx = x - this.drag.x, dy = y - this.drag.y;
      this.drag.x = x;
      this.drag.y = y;
      if (this.drag.mode === "cursor") {
        this.moveCursorTo(x + this.drag.off.x, y + this.drag.off.y);
      } else if (this.drag.mode === "rotate") {
        this.rotateTo(this.drag.rot, x, y, e.shiftKey);
      } else if (this.drag.mode === "pan") {
        this.panBy(dx, dy);
      }
    });

    const end = (e) => {
      if (this.mdrag && this.mdrag.id === e.pointerId) { this.measureEnd(); return; }
      if (!this.drag || this.drag.id !== e.pointerId) return;
      const was = this.drag.mode;
      this.drag = null;
      setTimeout(() => window.removeEventListener("contextmenu", noMenu, true)); // (the menu's event comes right after this one)
      if (was === "rotate") { const p = this.local(e); this.el.style.cursor = ""; this.setHotLine(this.lineAt(p.x, p.y)); }
      st().endInteraction();
    };
    el.addEventListener("pointerup", end);
    el.addEventListener("pointercancel", end);
    el.addEventListener("pointerleave", () => { if (!this.drag) { this.updateHud(); this.setHotLine(null); this.views.setFilterHover(null); } });

    el.addEventListener("wheel", (e) => {
      e.preventDefault();
      const s = st();
      if (e.ctrlKey || e.metaKey) {
        const { x, y } = this.local(e);
        const factor = Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0025));
        this.zoomBy(factor, x, y);
        return;
      }
      // one slice per mouse-wheel notch, one per ~40 px of trackpad scroll (see wheel.js)
      const { steps, acc } = wheelSteps(this.wheelAcc, e);
      this.wheelAcc = acc;
      if (!steps) return;
      if (!this.allow("wheel-step")) { this.wheelAcc = 0; return; }
      const dir = steps > 0 ? 1 : -1;
      this.lastDir = dir;
      s.beginInteraction(180);
      s.moveAlong(this.axis, dir * Math.abs(steps) * (e.shiftKey ? 10 : 1), this.axis);
    }, { passive: false });

    // a double-click maximizes this pane, or puts the quad layout back (the ruler needs its quick clicks)
    el.addEventListener("dblclick", (e) => {
      if (e.target.closest(".slice-head, .slice-tools") || this.measuringHere) return;
      if (!this.allow("maximize")) return;
      this.toggleMaximize();
    });

    el.addEventListener("keydown", (e) => {
      const s = st();
      const k = e.key;
      const step = e.shiftKey ? 10 : 1;
      let handled = true;
      const filterLayout = s.layout === "filter";
      if (k === " ") spaceDown = true;
      else if (k === "ArrowUp" || k === "PageUp") { if (this.allow("key-step")) { this.lastDir = 1; s.moveAlong(this.axis, k === "PageUp" ? 10 : step, this.axis); } }
      else if (k === "ArrowDown" || k === "PageDown") { if (this.allow("key-step")) { this.lastDir = -1; s.moveAlong(this.axis, -(k === "PageDown" ? 10 : step), this.axis); } }
      else if (k === "ArrowLeft") { if (this.allow("key-move")) s.moveInPlane(this.axis, -step, this.axis); }
      else if (k === "ArrowRight") { if (this.allow("key-move")) s.moveInPlane(this.axis, step, this.axis); }
      else if (k === "Home" || k === "r") s.resetView(this.axis);
      else if (k === "i") s.setInvert(!s.invert);
      else if ((k === "l" || k === "L") && filterLayout) this.views.toggleFilterLock();
      else if (k === "m" && !filterLayout) s.setMeasuring(!s.measuring);
      else if (this.polyDraft && s.regionEdit?.tool === "polygon" && (k === "Enter" || k === "Escape" || k === "Backspace")) {
        if (k === "Enter") this.finishPolygonRegion();
        else if (k === "Escape" || this.polyDraft.pts.length <= 1) this.polyDraft = null;
        else this.polyDraft.pts.pop();
        this.views.requestRender();
      }
      else if (k === "Escape" && s.regionEdit?.tool) s.regionEdit.onCancel();
      else if ((k === "Delete" || k === "Backspace") && s.regionEdit && s.regionSel !== null && s.regions.find((r) => r.id === s.regionSel)?.editable) s.regionEdit.onDelete(s.regionSel);
      else if (k === "Escape" && (s.pending || s.measuring)) { if (s.pending) s.setPending(null); else s.setMeasuring(false); this.rubber = null; }
      else if (k === "Enter" && this.measuringHere && (s.measureKind === "path" || s.measureKind === "polygon")) { if (s.measureKind === "path") s.finishPath(); else s.finishPolygon(); this.rubber = null; }
      else if (k === "Backspace" && s.pendingPts.length) s.undoPending();
      else if ((k === "Delete" || k === "Backspace") && s.measureSel !== null) s.removeMeasure(s.measureSel);
      else if ((k === "Delete" || k === "Backspace") && s.roiSel !== null) s.removeRoi(s.roiSel);
      else if ((k === "Delete" || k === "Backspace") && s.noteSel !== null) s.removeNote(s.noteSel);
      else handled = false;
      if (handled) e.preventDefault();
    });
    el.addEventListener("keyup", (e) => { if (e.key === " ") spaceDown = false; });

    // A tap on a button acts when the finger lifts: after a quick drag or pinch some touch screens do not
    // send the click of the next tap, and a button that sometimes ignores a tap is worse than none.
    onButtonTap(el.querySelector(".slice-tools"), (btn) => {
      if (btn.dataset.tool) this.views.setTouchTool(btn.dataset.tool);
    });
    onButtonTap(el.querySelector(".slice-btns"), (btn) => {
      const act = btn.dataset.act;
      if (act === "reset") st().resetView(this.axis);
      else if (act === "max") { if (this.allow("maximize")) this.toggleMaximize(); }
      else if (act === "measure") st().setMeasuring(!st().measuring);
    });
  }

  /** This pane fills the view, or (when it already does) the quad layout comes back. */
  toggleMaximize() {
    const st = this.state;
    st.setLayout(st.layout === this.axis ? "quad" : this.axis);
  }

  // ------------------------------------------------------------ measuring

  /** Shows whether the ruler is on (cursor shape, the button). */
  syncMeasuring() {
    const on = this.state.measuring;
    this.el.dataset.measuring = on ? "1" : "0";
    this.el.querySelector('[data-act="measure"]')?.setAttribute("aria-pressed", String(on));
    if (!on) this.rubber = null;
  }

  setRubber(p) {
    this.rubber = p;
    this.views.requestRender();
  }

  /** The 3D point under a pixel of this pane: on the plane shown, inside the volume. */
  measurePoint(x, y) {
    const pt = this.planePoint(x, y);
    return roundPoint(pointFromPane(this.state.paneGeom(this.axis), pt.u, pt.v) ?? this.state.pos);
  }

  /** The end of a measurement (or the pending point) near a pixel, if any. */
  measureHandleAt(x, y, tolerance) {
    return hitHandle(this.handles, x, y, tolerance);
  }

  /** Adds `pt` to the measurement (or polygon) being made, and says why not when a limit is reached. */
  placeAt(pt) {
    const st = this.state;
    const r = st.placePoint(pt, 0, this.axis);
    if (r.full) this.flashHud(tr("Limit reached: delete or finish something first"), 2500);
    if (r.done) this.rubber = null;
    return r;
  }

  /** The point of the ruler (or region, or note) under a press: takes it up as a drag descriptor, or null when there is none. */
  grabHandle(x, y, tolerance) {
    const hit = this.measureHandleAt(x, y, tolerance), st = this.state;
    if (!hit) return null;
    const base = { sx: x, sy: y, moved: false };
    const kind = hit.kind ?? "measure";
    if (kind === "roi") { st.selectRoi(hit.id); return { ...base, kind: "roi-handle", mid: hit.id, end: hit.end }; }
    if (kind === "roi-pending") return { ...base, kind: "poly-pending", end: hit.end };
    if (kind === "note") { st.selectNote(hit.id); return { ...base, kind: "note", mid: hit.id }; }
    if (hit.id !== null) { st.selectMeasure(hit.id); return { ...base, kind: "handle", mid: hit.id, end: hit.end }; }
    return { ...base, kind: "pending", end: hit.end };
  }

  /**
   * A press (or tap) on empty ground with the ruler: places a point, pins a note or starts a region, by the chosen tool.
   * Returns the drag it may turn into (a line follows the pointer from its first point, a rectangle or ellipse is dragged
   * out), or null.
   */
  startAt(x, y) {
    const st = this.state, kind = st.measureKind;
    const pt = this.measurePoint(x, y);
    if (kind === "note") {
      if (st.addNote(pt) === null) this.flashHud(tr("At most 20 notes: delete one first"), 2500);
      return null;
    }
    if (kind === "rect" || kind === "ellipse" || kind === "polygon") {
      if (!this.alongOwnAxis) { this.flashHud(tr("Regions are drawn on the slices of the stack: reset the orientation first"), 3000); return null; }
      if (kind === "polygon") {
        const n = PLANE_KEYS[this.axis].n;
        if (st.pendingPts.length && (st.pendingAxis !== this.axis || Math.floor(pt[n]) !== Math.floor(st.pendingPts[0][n]))) {
          this.flashHud(tr("A polygon lies on one slice: finish it there (Enter) or press Esc"), 3000);
          return null;
        }
        this.placeAt(pt);
        return null;
      }
      return { kind: "roi-draw", start: pt, sx: x, sy: y, moved: false };
    }
    const r = this.placeAt(pt);
    return kind === "line" && !r.done && !r.full ? { kind: "rubber", sx: x, sy: y, moved: false } : null;
  }

  /** Follows the pointer with a drag descriptor of grabHandle() / startAt(). */
  dragTo(d, x, y) {
    const st = this.state;
    if (!d.moved && Math.hypot(x - d.sx, y - d.sy) <= 3) return; // (a click is not a drag)
    d.moved = true;
    const pt = this.measurePoint(x, y);
    if (d.kind === "handle") st.movePoint(d.mid, d.end, pt, 0);
    else if (d.kind === "pending" || d.kind === "poly-pending") st.movePending(d.end, pt, 0);
    else if (d.kind === "roi-handle") st.moveRoiPoint(d.mid, d.end, pt);
    else if (d.kind === "note") st.moveNote(d.mid, pt);
    else if (d.kind === "rubber") this.setRubber(pt);
    else if (d.kind === "roi-draw") {
      this.draft = { shape: st.measureKind, axis: this.axis, pts: [d.start, pt] };
      this.views.requestRender();
    }
  }

  /** The end of a drag (or a tap that was no drag). */
  dropDrag(d) {
    const st = this.state;
    if (!d) return;
    if (d.kind === "rubber" && d.moved && st.pending && this.rubber) this.placeAt(this.rubber); // press, drag, release
    else if (d.kind === "roi-draw") {
      const draft = this.draft;
      this.draft = null;
      if (d.moved && draft && st.addRoi(draft.shape, draft.axis, draft.pts) === null) this.flashHud(tr("At most 12 slice regions: delete one first"), 2500);
    } else if (!d.moved && d.kind === "pending" && st.measureKind === "path" && d.end === st.pendingPts.length - 1 && st.pendingPts.length >= 2) st.finishPath(); // a click on the last point ends the path
    else if (!d.moved && d.kind === "poly-pending" && d.end === 0 && st.pendingPts.length >= 3) st.finishPolygon(); // a click on the first point closes the polygon
    if (!st.pending) this.rubber = null;
  }

  measureDown(x, y, id) {
    const st = this.state;
    let d = this.grabHandle(x, y, 10);
    if (!d) {
      st.selectMeasure(null);
      st.selectRoi(null);
      st.selectNote(null);
      d = this.startAt(x, y);
    }
    this.mdrag = { id, ...(d ?? { kind: "none" }) };
    st.beginInteraction();
  }

  measureMove(x, y) {
    this.dragTo(this.mdrag, x, y);
  }

  measureEnd() {
    const d = this.mdrag, st = this.state;
    this.mdrag = null;
    st.endInteraction();
    this.dropDrag(d);
    this.views.requestRender();
  }

  /** A tap with the ruler tool on a touch screen: select or take up a point, or place the next one. */
  measureTap(x, y) {
    const st = this.state;
    const grab = this.grabHandle(x, y, 20);
    if (grab) { this.dropDrag(grab); return; }
    st.selectMeasure(null);
    st.selectRoi(null);
    st.selectNote(null);
    this.startAt(x, y);
    this.draft = null;
    if (!st.pending) this.rubber = null;
  }

  /** One finger dragging with the ruler tool: moves the point it started on, or draws (a line, a rectangle, an ellipse) from where it started. */
  touchMeasureDrag(x, y, dx, dy) {
    const st = this.state;
    if (!this.tmd) {
      const sx = x - dx, sy = y - dy;
      let d = this.grabHandle(sx, sy, 24);
      if (!d) {
        const kind = st.measureKind;
        if (kind === "line") {
          if (!st.pending) this.placeAt(this.measurePoint(sx, sy));
          d = { kind: "rubber", sx, sy, moved: true };
        } else if (kind === "rect" || kind === "ellipse") d = this.startAt(sx, sy);
      }
      this.tmd = d ?? { kind: "none", sx, sy, moved: false };
    }
    this.dragTo(this.tmd, x, y);
  }

  touchMeasureEnd() {
    const d = this.tmd;
    this.tmd = null;
    this.dropDrag(d);
  }

  // Touch: one finger taps and drags (what a drag does is the chosen tool), two fingers pinch and pan.
  bindTouch() {
    this.scrollAcc = 0;
    bindTouchGestures(this.el, {
      local: (e) => this.local(e),
      tool: () => this.views.touchTool,
      focus: () => this.el.focus({ preventScroll: true }),
      begin: () => { this.scrollAcc = 0; this.state.beginInteraction(); },
      end: () => { this.touchMeasureEnd(); this.trot = null; this.state.endInteraction(); },
      tap: (x, y) => {
        if (this.views.filter?.pick(this, x, y)) return; // ("Pick centre" of the Filter layout)
        if (this.touchTool === "measure") this.measureTap(x, y); else this.hover(x, y); // (a tap does not move the cursor)
      },
      // two quick taps place two points with the ruler: they are not a double tap there
      doubleTap: (x, y) => { if (this.touchTool === "measure") this.measureTap(x, y); else if (this.allow("maximize")) this.toggleMaximize(); },
      drag: (tool, x, y, dx, dy) => this.touchDrag(tool, x, y, dx, dy),
      pinch: (g) => this.touchPinch(g),
    });
  }

  /** The one-finger tool in this pane: the chosen one, except that the Filter layout has no ruler (it pans there). */
  get touchTool() {
    const t = this.views.touchTool;
    return t === "measure" && this.state.layout === "filter" ? "pan" : t;
  }

  touchDrag(tool, x, y, dx, dy) {
    const s = this.state;
    if (tool === "measure" && s.layout === "filter") tool = "pan";
    if (tool === "pan") {
      this.panBy(dx, dy);
    } else if (tool === "measure") {
      this.touchMeasureDrag(x, y, dx, dy);
    } else if (tool === "scroll") {
      // dragging up goes to the next slice, like scrolling a page; about one slice per 10 px
      this.scrollAcc -= dy;
      const steps = Math.trunc(this.scrollAcc / 10);
      if (!steps) return;
      this.scrollAcc -= steps * 10;
      if (!this.allow("touch-scroll")) { this.scrollAcc = 0; return; }
      this.lastDir = steps > 0 ? 1 : -1;
      s.moveAlong(this.axis, steps, this.axis);
    } else {
      // a finger that starts on a crosshair line turns the planes; anywhere else it moves the cursor
      if (!this.trot) {
        if (!this.allow("touch-cursor")) { this.trot = { none: true }; return; } // (one message per drag)
        const line = s.showCrosshair ? this.lineAt(x - dx, y - dy, 16) : null;
        const off = line ? null : this.grabCursor(x - dx, y - dy, 28); // (bigger than for a mouse: a finger)
        this.trot = line ? this.startRotate(x - dx, y - dy) : off ? { cursor: true, off } : { none: true };
      }
      if (this.trot.cursor) this.moveCursorTo(x + this.trot.off.x, y + this.trot.off.y);
      else if (!this.trot.none) this.rotateTo(this.trot, x, y, false);
    }
  }

  touchPinch({ factor, cx, cy, dx, dy }) {
    this.zoomBy(factor, cx, cy);
    this.panBy(dx, dy);
  }

  showTouchTool() {
    for (const b of this.el.querySelectorAll(".slice-tools button")) b.setAttribute("aria-pressed", String(b.dataset.tool === this.views.touchTool));
  }

  hover(x, y) {
    const st = this.state;
    const geom = st.paneGeom(this.axis);
    const pt = this.planePoint(x, y);
    const q = pointFromPane(geom, pt.u, pt.v);
    const filterLayout = st.layout === "filter";
    if (filterLayout) this.views.setFilterHover(pt);
    if (!q || Math.hypot(geom.project(q).a - pt.u, geom.project(q).b - pt.v) > 1e-6) { // outside the cut of the volume
      this.updateHud();
      return;
    }
    let value = "";
    const sh = this.shown;
    if (sh) { // the value where the pointer is, from the image on the texture (in its own frame)
      const s = sh.geom.project(q);
      const col = Math.floor(s.a), row = Math.floor(s.b);
      if (col >= 0 && row >= 0 && col < sh.plane.width && row < sh.plane.height) {
        const val = sh.plane.data[row * sh.plane.width + col];
        // (in the Filter layout both panes read the original image: the value is the stored one, not the filtered one)
        value = `${filterLayout ? "  raw" : ""} = ${Number.isInteger(val) ? val : val.toPrecision(5)}`;
      }
    }
    this.updateHud(`x ${Math.floor(q.x)}  y ${Math.floor(q.y)}  z ${Math.floor(q.z)}${value}`);
  }

  dispose() {
    this.cancelPending();
    clearTimeout(this.flash?.timer);
    this.planeListeners.clear();
    this.ro.disconnect();
    this.views.renderer.destroyPane(this.gpu);
    try { this.ctx.unconfigure(); } catch { /* already gone */ }
    this.el.replaceChildren();
    this.el.classList.remove("slice-pane", "slice-pane-2d");
  }
}

// ------------------------------------------------------------------ controller

export class SliceViews {
  /**
   * @param {object} o
   * @param {HTMLElement} o.grid       the `.slice-grid` element (holds #pane-3d and the three slice panes)
   * @param {() => Promise<string>} o.getAccessUrl   returns the signed slice base URL
   * @param {URLSearchParams|object} [o.params]      initial state (cursor / layout / win / ch)
   */
  static async create({ grid, getAccessUrl, params = {}, fetchFn, blockedLayouts = [], dataset = null }) {
    const baseUrl = await getAccessUrl();
    // ?link=slow|fast forces the mode of the block transfer (a slow link gets only the voxels a plane reads); default: judged
    let link = "auto";
    try {
      const q = (params.get ? params.get("link") : params.link) ?? localStorage.getItem("vg_slice_link");
      if (q === "slow" || q === "fast") link = q;
    } catch (_) { /* storage unavailable */ }
    const client = await createPlaneClient({ baseUrl, refreshUrl: getAccessUrl, fetchFn, link }); // (workers sharing one cache where the page can have them)
    try {
      const info = await client.info();
      if (!textureFormatFor(info.dtype)) throw new Error(tr("Slice views do not support {dtype} data", { dtype: info.dtype }));
      const device = await requestSliceDevice();
      if (!device) throw new Error(tr("WebGPU is not available for the slice views"));
      const state = new SliceState({ dims: info.dims, spacing: info.spacing, dtype: info.dtype, channels: info.channels, unit: info.unit ?? null, blockedLayouts });
      state.applyParams(params);
      const views = new SliceViews({ grid, client, info, device, state });
      views.dataset = dataset; // { volumeId, title, role }: what the Filter layout's "Create dataset" needs to know (null: none)
      return views;
    } catch (err) {
      client.dispose();
      throw err;
    }
  }

  constructor({ grid, client, info, device, state }) {
    this.grid = grid;
    this.client = client;
    this.info = info;
    this.device = device;
    this.state = state;
    state.maxSide = Math.min(device.limits.maxTextureDimension2D, 4096); // (before any geometry is made)
    // What one finger drags do on a touch screen (see Pane.bindTouch); remembered in this browser
    this.touchTool = "cursor";
    try {
      const saved = localStorage.getItem("vg_slice_touch_tool");
      if (["cursor", "pan", "scroll", "measure"].includes(saved)) this.touchTool = saved;
    } catch (_) { /* storage unavailable */ }
    this.renderer = new SliceRenderer(device);
    this.renderer.setLut(lutFor(state.tf));
    this._raf = 0;
    this._disposed = false;
    this.pane3d = grid.querySelector(".slice-pane-3d"); // (by class: the compare view has two grids, each with its own)
    this.viewer = null;
    this.overlay3d = this.pane3d ? new Overlay3D(this.pane3d, state) : null;
    this.measure3d = this.pane3d ? new Measure3D({ views: this, host: this.pane3d }) : null;

    this.panes = {};
    for (const axis of AXES) this.panes[axis] = new Pane(this, axis, grid.querySelector(`[data-axis="${axis}"]`));
    this.filter = null;      // the Filter layout's controller (filter-view.js), while that layout is on
    this.filterHover = null; // the pointer in plane coordinates, marked in both panes of the Filter layout

    this._needSync = false;
    this._roiTimers = new Map(); // region id -> the timer that will measure it (after the last edit)
    this._roiJobs = new Map();   // region id -> the AbortController of the measurement running
    this._offs = [
      state.on("cursor", ({ changed }) => {
        for (const axis of AXES) {
          const pane = this.panes[axis];
          const idx = state.cursor[AXIS_INFO[axis].normal];
          if (idx !== pane.prevIdx) pane.lastDir = Math.sign(idx - pane.prevIdx) || pane.lastDir; // scroll direction, for prefetching
          pane.prevIdx = idx;
        }
        this.requestSync();
      }),
      state.on("orientation", () => this.requestSync()),
      state.on("slab", () => { for (const p of Object.values(this.panes)) p.updateHud(); this.requestSync(); }), // a thick slice (or back to the plane): new images
      state.on("channel", () => { for (const p of Object.values(this.panes)) { p.shown = null; p._emitPlane(null); } this.requestSync(); }),
      state.on("layout", () => this.applyLayout()),
      state.on("filteraxis", () => { if (state.layout === "filter") this.applyLayout(); }),
      state.on("view", () => this.requestRender()),
      state.on("window", () => this.requestRender()),
      state.on("tf", () => { this.renderer.setLut(lutFor(state.tf)); this.requestRender(); }),
      state.on("option", () => this.requestRender()),
      state.on("measuring", () => { for (const p of Object.values(this.panes)) p.syncMeasuring(); this.requestRender(); }),
      state.on("measure", () => { if (!state.pending) for (const p of Object.values(this.panes)) p.rubber = null; this.requestRender(); }),
      state.on("measurekind", () => { for (const p of Object.values(this.panes)) { p.rubber = null; p.draft = null; } this.requestRender(); }),
      state.on("notes", () => this.requestRender()),
      state.on("regions", () => {
        for (const p of Object.values(this.panes)) {
          p.el.dataset.drawing = state.regionEdit?.tool ? "1" : "0";
          if (state.regionEdit?.tool !== "polygon") p.polyDraft = null;   // (another tool, or none: the corners clicked so far go)
        }
        this.requestRender();
      }),
      state.on("roi", (e) => { this.requestRender(); this.onRoiEvent(e); }),
      state.on("slab", () => this.recomputeRois()),
      state.on("channel", () => this.recomputeRois()),
    ];
    for (const axis of AXES) this.panes[axis].prevIdx = state.cursor[AXIS_INFO[axis].normal];
    device.lost.then((l) => {
      if (this._disposed) return;
      this.filter?.dispose(); // (its textures went with the device)
      this.filter = null;
      this.fail(tr("GPU device lost: {message}", { message: l.message }));
    });
    for (const r of state.rois) this.scheduleRoi(r.id, 0); // regions that came with the link
    this.applyLayout();
    this._viewerLoop = this._viewerLoop.bind(this);
  }

  /** Connects the kiln viewer so the 3D plane overlay can follow its camera. */
  attachViewer(viewer) {
    this.viewer = viewer;
    this.measure3d?.attachViewer(viewer);
    for (const hook of this._viewerHooks ?? []) hook(viewer);   // (e.g. the regions' label layers, region-labels-3d.js)
    if (!this._loop && !this._disposed) this._loop = requestAnimationFrame(this._viewerLoop);
  }
  detachViewer() {
    this.viewer = null;
    this.measure3d?.detachViewer();
    cancelAnimationFrame(this._loop);
    this._loop = 0;
  }
  _viewerLoop() {
    if (this._disposed || !this.viewer) { this._loop = 0; return; }
    this.overlay3d?.update(this.viewer);
    this._loop = requestAnimationFrame(this._viewerLoop);
  }

  fail(message) {
    for (const p of Object.values(this.panes)) { p.error = message; p.updateHud(); }
  }

  // ------------------------------------------------------------------ layout

  /** 3D visible in these layouts */
  static show3d(layout) { return layout === "3d" || layout === "quad"; }

  applyLayout() {
    const st = this.state;
    const layout = st.layout;
    this.grid.dataset.layout = layout;
    if (this.pane3d) this.pane3d.dataset.visible = SliceViews.show3d(layout) ? "1" : "0";
    const filterOn = layout === "filter";
    // the Filter layout shows one pane (its plane) as the original, next to the filtered copy
    for (const axis of AXES) this.panes[axis].setVisible(layout === "quad" || layout === axis || (filterOn && axis === st.filterAxis));
    if (filterOn) {
      if (st.measuring) st.setMeasuring(false); // (no ruler there)
      if (!this.filter) this.filter = new FilterView(this, Pane); // (Pane passed in: filter-pane.js extends it without an import cycle)
      this.filter.attach(this.panes[st.filterAxis]); // (a new plane, or the first: locked)
    } else if (this.filter) {
      this.filter.dispose(); // its textures and its DOM go: nothing of it stays allocated in another layout
      this.filter = null;
      this.filterHover = null;
    }
    this.requestRender();
    for (const p of Object.values(this.panes)) if (p.visible) p.resize();
    this.onLayout?.(layout);
  }

  // ---------------------------------------------------------------- rendering

  /** The panes bring their images up to date before the next frame (a drag makes many changes per frame: one load each at most). */
  requestSync() {
    this._needSync = true;
    this.requestRender();
  }

  requestRender() {
    if (this._raf || this._disposed) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = 0;
      if (this._disposed) return;
      if (this._needSync) {
        this._needSync = false;
        for (const p of Object.values(this.panes)) p.sync();
      }
      for (const p of Object.values(this.panes)) p.draw();
      this.filter?.draw();
      this.onRender?.();
    });
  }

  // ------------------------------------------------------------ the Filter layout

  /** Whether pane input of kind `action` may run (only the Filter layout's lock refuses any; see filter-lock.js). */
  allowInput(action) {
    return this.state.layout !== "filter" || !this.filter || this.filter.allows(action);
  }

  toggleFilterLock() {
    this.filter?.setLocked(!this.filter.locked);
  }

  /** The pointer over a pane of the Filter layout (plane coordinates; null when it left), marked in both. */
  setFilterHover(pt) {
    if (this.state.layout !== "filter") return;
    if (!pt && !this.filterHover) return;
    this.filterHover = pt ? { u: pt.u, v: pt.v } : null;
    this.requestRender();
  }

  /** What the panes of the Filter layout draw differently (interpolation, clipping tint); nothing elsewhere. */
  filterDisplayOptions() {
    const st = this.state;
    if (st.layout !== "filter") return {};
    return { interpolation: { pixel: 0, smooth: 1, sharp: 2 }[st.interpolation] ?? 1, clipping: !!st.clipIndicator };
  }

  // ------------------------------------------------------------ saving a slice as an image

  /** Whether planes next to the one shown are fetched ahead (on by default; a playing sweep turns it off). */
  prefetchEnabled = true;
  setPrefetch(on) {
    this.prefetchEnabled = !!on;
  }

  /**
   * Where a pane is in its stack of slices: { index, count, own, t0, step }. For a pane along its own axis the
   * slices are the voxel layers; for a tilted plane they are steps of the finest voxel size along its normal,
   * through the cursor, from one side of the volume to the other (t0: where the first is, relative to the cursor).
   */
  sliceInfo(axis) {
    const st = this.state;
    const g = st.paneGeom(axis);
    const n = AXIS_INFO[axis].normal;
    if (this.panes[axis].alongOwnAxis) return { index: st.cursor[n], count: st.dims[n], own: true, t0: 0, step: 1 };
    const P = [st.pos.x * st.spacing.x, st.pos.y * st.spacing.y, st.pos.z * st.spacing.z];
    const seg = lineInBox(P, g.n, g.S);
    const d = (p) => (p[0] - P[0]) * g.n[0] + (p[1] - P[1]) * g.n[1] + (p[2] - P[2]) * g.n[2];
    const [ta, tb] = seg ? [d(seg[0]), d(seg[1])].sort((x, y) => x - y) : [0, 0];
    const step = g.pixel;
    return { index: Math.round(-ta / step) + 0, count: Math.max(1, Math.floor((tb - ta) / step + 1e-9) + 1), own: false, t0: ta, step };
  }

  /** The cursor position (voxel coordinates) of slice `index` of a pane's stack: the cursor moved along the pane's normal. */
  slicePos(axis, index) {
    const st = this.state;
    const info = this.sliceInfo(axis);
    if (info.own) return { ...st.pos, [AXIS_INFO[axis].normal]: clamp(Math.round(index), 0, info.count - 1) + 0.5 };
    const g = st.paneGeom(axis);
    const t = info.t0 + clamp(Math.round(index), 0, info.count - 1) * info.step;
    return { x: st.pos.x + (g.n[0] * t) / st.spacing.x, y: st.pos.y + (g.n[1] * t) / st.spacing.y, z: st.pos.z + (g.n[2] * t) / st.spacing.z };
  }

  /** Moves the cursor to slice `index` of a pane's stack (see sliceInfo). */
  setSlice(axis, index, source = null) {
    return this.state.setPos(this.slicePos(axis, index), source);
  }

  /** The slice panes on screen now: [{ axis, label, name, index, count, normal }] (a tilted pane has its stack of slices along its normal). */
  visibleSlices() {
    const slab = this.state.slab;
    const thick = slabOn(slab);
    return AXES.filter((a) => this.panes[a].visible).map((axis) => {
      const info = AXIS_INFO[axis];
      const { index, count, own } = this.sliceInfo(axis);
      return {
        axis, index, count, normal: info.normal,
        label: (own ? tr("{label} slice ({axis} = {index})", { label: info.label, axis: info.normal.toUpperCase(), index }) : tr("{label} slice (tilted, {x} of {count})", { label: info.label, x: index + 1, count }))
          + (thick ? `, ${lowerLabel(tm(SLAB_LABELS[slab.mode]))} \u00b7 ${slab.count}` : ""),
        name: `${info.label}-${own ? info.normal : "tilted"}${index}${thick ? `-${slab.mode}${slab.count}` : ""}`,
      };
    });
  }

  /**
   * The part of a pane's image that is saved: [u0, u0 + width) x [v0, v0 + height) in image pixels (physical
   * pixels of the finest voxel size, see PaneGeometry). "whole" = the full image, "visible" = what the pane shows
   * at its current zoom and pan (clipped to the image).
   */
  exportRegion(axis, area) {
    const g = this.state.paneGeom(axis);
    if (area !== "visible") return { u0: 0, v0: 0, width: g.width, height: g.height };
    const pane = this.panes[axis];
    const ppv = pane.ppv();
    const view = absView(this.state.views[axis], g);
    const halfU = pane.size.width / ppv.u / 2;
    const halfV = pane.size.height / ppv.v / 2;
    const u0 = Math.max(0, Math.floor(view.centerU - halfU));
    const u1 = Math.min(g.width, Math.ceil(view.centerU + halfU));
    const v0 = Math.max(0, Math.floor(view.centerV - halfV));
    const v1 = Math.min(g.height, Math.ceil(view.centerV + halfV));
    return { u0, v0, width: Math.max(0, u1 - u0), height: Math.max(0, v1 - v0) };
  }

  /**
   * Saves a slice at the full resolution of the data: one image pixel per (finest) voxel, whatever the zoom.
   * Orientation (flips), window / level, invert and the colour table are those of the pane. A tilted plane is
   * saved as it is cut: what is outside the volume is zero.
   * @param {"xy"|"xz"|"yz"} axis
   * @param {{area?: "whole"|"visible", raw?: boolean, index?: number, filtered?: boolean, onProgress?: Function}} [o]
   *   raw: the voxel values themselves, not the picture; index: a slice other than the cursor's (the cursor is not
   *   moved; for a pane that shows the slices of its own axis); filtered: in the Filter layout, the picture of the
   *   right pane (the filter chain and display effects at full resolution; never with raw)
   * @returns {Promise<{width, height, rgba, gray} | {width, height, raw}>}
   */
  async exportSlice(axis, { area = "whole", raw = false, index, filtered = false, onProgress } = {}) {
    const st = this.state;
    const shownGeom = st.paneGeom(axis);
    const region = this.exportRegion(axis, area);
    if (region.width < 1 || region.height < 1) throw new Error(tr("The slice is not in view"));
    // the full-resolution image (the pane may be showing a coarser one: the largest the GPU takes, at most what the server makes)
    const pos = index === undefined ? st.pos : this.slicePos(axis, index);
    const maxSide = Math.min(this.device.limits.maxTextureDimension2D, 16384);
    const geom = st.paneGeomAt(axis, pos, maxSide);
    const k = shownGeom.pixel / geom.pixel; // (the pane's image can be coarser than the full-resolution one)
    const full = { u0: Math.round(region.u0 * k), v0: Math.round(region.v0 * k), width: Math.min(geom.width, Math.round(region.width * k)), height: Math.min(geom.height, Math.round(region.height * k)) };
    const { assembler } = await this.client.loadPlane(geom.spec(), { axis, channel: st.channel, priority: 2, slab: st.slabFor(geom) }); // (a thick slice is saved as shown)
    const plane = assembler.plane;
    const { width, height } = full;
    const flip = st.flips[axis];
    const cu = full.u0 + width / 2;
    const cv = full.v0 + height / 2;

    if (filtered && !raw && this.filter && st.layout === "filter") {
      return this.filter.exportImage({ axis, plane, geom, full, flip, index, maxSide, onProgress });
    }

    if (raw) {
      // the same orientation as the picture; value (i, j) of the output is read straight from the image
      const data = new plane.data.constructor(width * height);
      for (let j = 0; j < height; j++) {
        const pv = Math.min(plane.height - 1, Math.max(0, Math.floor(cv + (flip.v * (j + 0.5 - height / 2)))));
        for (let i = 0; i < width; i++) {
          const pu = Math.min(plane.width - 1, Math.max(0, Math.floor(cu + (flip.u * (i + 0.5 - width / 2)))));
          data[j * width + i] = plane.data[pv * plane.width + pu];
        }
      }
      return { width, height, raw: data };
    }

    const gpu = this.renderer.createPane();
    try {
      this.renderer.upload(gpu, plane);
      const gray = !needsLut(st.tf);
      const rgba = await this.renderer.renderToPixels(gpu, {
        width,
        height,
        extent: { u: plane.width, v: plane.height },
        view: { centerU: cu, centerV: cv },
        ppv: { u: 1, v: 1 },
        flip,
        window: st.window,
        invert: st.invert,
        gamma: st.gamma,
        lut: !gray,
      });
      return { width, height, rgba, gray };
    } finally {
      this.renderer.destroyPane(gpu);
    }
  }

  // ----------------------------------------------------------------- the rest

  toParams() {
    return this.state.toParams();
  }

  debugInfo() {
    const c = this.client.stats();
    return {
      link: c.slow ? "slow (cropped blocks)" : "fast", linkMbps: c.mbps, croppedLoads: c.cropped,
      blocks: c.blocks, cacheMB: c.cacheMB, inflight: c.inflight, queued: c.queued,
      loads: c.loads, cachedBlocks: c.cached, fetchedBlocks: c.fetched, aborted: c.aborted, streamedMB: +(c.bytes / 1e6).toFixed(1),
      lastMs: +c.lastMs.toFixed(1), lastPlanMs: +c.lastPlanMs.toFixed(1), lastServerPlanMs: +c.lastServerPlanMs.toFixed(1),
      lastFirstMs: +c.lastFirstMs.toFixed(1), lastBlocks: c.lastBlocks,
      uploadMB: +(this.renderer.uploadBytes / 1e6).toFixed(1),
      filter: this.filter?.stats() ?? null,
      panes: Object.fromEntries(AXES.map((a) => [a, { shown: this.panes[a].shownKey, pending: this.panes[a].pendingKey }])),
    };
  }

  setTouchTool(tool) {
    this.touchTool = tool;
    try { localStorage.setItem("vg_slice_touch_tool", tool); } catch (_) { /* storage unavailable */ }
    for (const axis of AXES) this.panes[axis].showTouchTool();
  }

  // ---------------------------------------------------------- regions of interest

  onRoiEvent(e) {
    if (e.kind === "added" || e.kind === "moved" || e.kind === "thickness") this.scheduleRoi(e.id);
    else if (e.kind === "loaded") for (const r of this.state.rois) this.scheduleRoi(r.id, 0);
    else if (e.kind === "removed" || e.kind === "cleared") {
      const live = new Set(this.state.rois.map((r) => r.id));
      for (const id of [...this._roiTimers.keys(), ...this._roiJobs.keys()]) if (!live.has(id)) this.cancelRoi(id);
    }
  }

  /** Measures a region soon (after `delay` ms with no further edit: a corner being dragged is measured when it stops). */
  scheduleRoi(id, delay = 300) {
    clearTimeout(this._roiTimers.get(id));
    this._roiTimers.set(id, setTimeout(() => { this._roiTimers.delete(id); this.computeRoi(id); }, delay));
  }

  cancelRoi(id) {
    clearTimeout(this._roiTimers.get(id));
    this._roiTimers.delete(id);
    this._roiJobs.get(id)?.abort();
    this._roiJobs.delete(id);
  }

  /** Measures all regions again (the slab or the channel changed, or the person asked). */
  recomputeRois() {
    for (const r of this.state.rois) { this.state.roiStats.delete(r.id); this.scheduleRoi(r.id, 100); }
    this.requestRender();
  }

  async computeRoi(id) {
    const st = this.state;
    const roi = st.rois.find((r) => r.id === id);
    if (!roi || this._disposed) return;
    this._roiJobs.get(id)?.abort();
    const ac = new AbortController();
    this._roiJobs.set(id, ac);
    st.setRoiStats(id, { busy: true, done: 0, total: roi.thickness });
    try {
      const stats = await computeRoiStats({
        roi, state: st, client: this.client, channel: st.channel, signal: ac.signal,
        maxSide: Math.min(this.device.limits.maxTextureDimension2D, 16384),
        onProgress: (done, total) => { if (!ac.signal.aborted) st.setRoiStats(id, { busy: true, done, total }); },
      });
      if (!ac.signal.aborted) st.setRoiStats(id, { stats });
    } catch (err) {
      if (ac.signal.aborted || err?.cancelled || err?.name === "AbortError") return; // replaced by a newer measurement
      st.setRoiStats(id, { error: tm(String(err?.message ?? err)) });
    } finally {
      if (this._roiJobs.get(id) === ac) this._roiJobs.delete(id);
    }
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    for (const id of [...this._roiTimers.keys(), ...this._roiJobs.keys()]) this.cancelRoi(id);
    cancelAnimationFrame(this._raf);
    cancelAnimationFrame(this._loop);
    this._offs.forEach((off) => off());
    this.filter?.dispose();
    this.filter = null;
    this.measure3d?.dispose();
    this.overlay3d?.dispose();
    for (const p of Object.values(this.panes)) p.dispose();
    this.client.dispose();
    this.renderer.dispose();
    try { this.device.destroy(); } catch { /* already lost */ }
    this.grid.dataset.layout = "3d";
    if (this.pane3d) this.pane3d.dataset.visible = "1";
  }
}
