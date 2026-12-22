// Placing and moving measurement points in the 3D view. While the ruler is on, a click (a press and release without
// moving) in the 3D view places a point; dragging still rotates the view, because the click is only noticed, not
// taken. The points of a measurement can be dragged: a press on one takes over from the camera controls, and the
// point follows the pointer at its depth.
//
// Where a click lands (SliceState.measure3dMode):
//  - "surface": where the ray first meets what the view shows, found in a coarse copy of the volume that is loaded
//    when the ruler is turned on (see CoarseVolume in measure.js). It follows the render mode, the transfer function,
//    the window and the clipping, and is accurate to about half a coarse voxel (shown with the measurement); fine-tune
//    the end in a slice pane.
//  - "planes": on the three slice planes shown in the 3D view (exact; move them with the cursor).

import { tr } from "../i18n.js";
import { AXES } from "./geometry.js";
import { hitHandle, loadCoarseVolume, loadCoarseVolumeFromPlanes, pickPlanes, pickVolume, pixelRay, repositionAtDepth } from "./measure.js";

const show3d = (layout) => layout === "3d" || layout === "quad"; // as SliceViews.show3d (not imported: it imports this)
const CLICK_PX = 5;      // a press that moves further is a drag (the camera's)
const CLICK_MS = 700;    // a press that lasts longer is not a click
const HANDLE_PX = 12;    // how close a press must be to a point to take it
const HOVER_MS = 60;     // live preview of the second point: at most this often

export class Measure3D {
  /**
   * @param {{views: import("./slice-views.js").SliceViews, host: HTMLElement}} o  host: the element that holds the kiln canvas and the 3D overlay
   */
  constructor({ views, host }) {
    this.views = views;
    this.host = host;
    this.viewer = null;
    this.coarse = null;
    this.status = "";                 // shown in the controls
    this.readyText = "";
    this._loading = null;
    this._abort = null;
    this._down = null;                // a press that may become a click
    this._drag = null;                // a point being dragged
    this._pointers = new Set();
    this._hoverAt = 0;
    const st = views.state;
    this._offs = [
      st.on("measuring", () => { if (st.measuring) this.ensureCoarse(); else this._clearHover(); }),
      st.on("measure3d", () => { if (st.measuring) this.ensureCoarse(); }),
    ];
    this._onDown = (e) => this._down_(e);
    this._onMove = (e) => this._move(e);
    this._onUp = (e) => this._up(e);
    this._onCancel = (e) => { this._pointers.delete(e.pointerId); this._down = null; this._endDrag(e); };
    host.addEventListener("pointerdown", this._onDown, true);
    host.addEventListener("pointermove", this._onMove, true);
    host.addEventListener("pointerup", this._onUp, true);
    host.addEventListener("pointercancel", this._onCancel, true);
  }

  attachViewer(viewer) {
    this.viewer = viewer;
    if (this.views.state.measuring) this.ensureCoarse();
  }
  detachViewer() { this.viewer = null; }

  get active() {
    const st = this.views.state;
    return st.measuring && show3d(st.layout) && !!this.viewer?.camera;
  }

  _setStatus(text) {
    this.status = text;
    this.views.state._emit("measure3d-status", { status: text }); // (not "measure3d": that one starts the loading)
  }

  /** Starts loading the coarse volume if the ruler is on in surface mode and it has not been loaded. */
  ensureCoarse() {
    const st = this.views.state;
    if (this.coarse || this._loading || st.measure3dMode !== "surface") return this._loading;
    const provider = this.viewer?.engine?.dataProvider;
    if (!provider?.getMetadata) { this._setStatus(tr("3D picking needs the 3D view")); return null; }
    this._abort = new AbortController();
    this._setStatus(tr("Preparing 3D picking…"));
    const signal = this._abort.signal;
    const onProgress = (d, t) => this._setStatus(tr("Preparing 3D picking… {d} of {t}", { d, t }));
    // (kiln's bricks hold what its atlas holds: 16-bit integers as float16 on GPUs without r16unorm, floats normalised by
    // the renderer's floatMin/floatMax, which kiln can still refine after the volume opens; see brickDecoder)
    const meta = provider.getMetadata();
    const fromBricks = () => loadCoarseVolume(provider, { dtype: st.dtype ?? (meta.isFloat ? "float32" : meta.bitDepth === 16 ? "uint16" : undefined), ...this._brickFormat(), signal, onProgress });
    // The server's own samples first (the scale of the histogram and the slice views); kiln's bricks if that does not work
    const baseUrl = this.views.client?.baseUrl;
    const build = baseUrl
      ? loadCoarseVolumeFromPlanes({ baseUrl, levels: meta.levels, fullDims: meta.dimensions, signal, onProgress })
        .catch((err) => { if (err.cancelled) throw err; console.warn("[measure] the server's planes are not usable, using the 3D view's bricks:", err.message); return fromBricks(); })
      : fromBricks();
    this._loading = build.then((vol) => {
      this.coarse = vol;
      this.readyText = tr("3D picking ready (about ±{x} voxels)", { x: +vol.accuracy.toPrecision(2) });
      this._setStatus(this.readyText);
    }).catch((err) => {
      if (!err.cancelled) { console.error("[measure] coarse volume:", err); this._setStatus(tr("3D picking is not available: {message}", { message: err.message })); }
    }).finally(() => { this._loading = null; });
    return this._loading;
  }

  /** How kiln stores the volume in its bricks right now: { f16, dataRange } (see brickDecoder). */
  _brickFormat() {
    const r = this.viewer?.renderer;
    const range = r && Number.isFinite(r.floatMin) && Number.isFinite(r.floatMax) ? [r.floatMin, r.floatMax] : this.viewer?.metadata?.dataRange;
    return { f16: (r?.texelScale ?? 1) !== 1, dataRange: range ? [Number(range[0]), Number(range[1])] : undefined };
  }

  /** A copy made of float bricks is stale once the renderer's data range moved: load it again. */
  _coarseStale() {
    const c = this.coarse;
    if (c?.source !== "bricks" || !c.dataRange || !this.viewer?.metadata?.isFloat) return false;
    const now = this._brickFormat().dataRange;
    return !!now && (now[0] !== c.dataRange[0] || now[1] !== c.dataRange[1]);
  }

  _local(e) {
    const r = this.host.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  _ray(x, y) {
    const cam = this.viewer.camera;
    const w = this.host.clientWidth, h = this.host.clientHeight;
    if (!w || !h) return null;
    return pixelRay(cam.getViewMatrix(), cam.getProjectionMatrix(w / h), w, h, x, y, cam.position ? Array.from(cam.position) : null, cam.projection === "orthographic");
  }

  /** The 3D point under pixel (x, y): { point, acc } (acc: accuracy in voxels, 0 = exact), or null. */
  pick(x, y, trace = null) {
    const st = this.views.state;
    const v = this.viewer;
    const ray = v && this._ray(x, y);
    if (!ray) return null;
    const size = v.engine.config.normalizedSize;
    if (st.measure3dMode === "planes") {
      const hit = pickPlanes(ray, AXES.map((a) => st.paneGeom(a)), st.dims, size);
      return hit ? { point: hit.point, acc: 0 } : null;
    }
    if (this._coarseStale()) { this.coarse = null; this._setStatus(tr("The data range changed: preparing 3D picking again…")); }
    if (!this.coarse) { this.ensureCoarse(); return null; }
    const r = v.renderer;
    const hit = pickVolume(this.coarse, ray, size, st.dims, {
      mode: v.mode === "mip" || v.mode === "iso" ? v.mode : "dvr",
      isoValue: v.isoValue,
      tf: { windowCenter: v.windowCenter, windowWidth: v.windowWidth, points: v.transferFunction?.getOpacityPoints?.(), densityScale: r?.densityScale ?? 1, gradientOpacity: r?.gradientOpacity ?? 0 },
      clip: r?.clipMin ? { min: Array.from(r.clipMin), max: Array.from(r.clipMax) } : null,
      removed: typeof r?.isCropRemoved === "function" ? (p) => r.isCropRemoved(p) : null, // crop shapes (kiln-render patch 0007)
      trace,
    });
    if (trace) {
      const d = this.coarse.data;
      let min = Infinity, max = -Infinity, sum = 0, nonzero = 0;
      for (let i = 0; i < d.length; i += 7) { const q = d[i]; if (q < min) min = q; if (q > max) max = q; sum += q; if (q > 0) nonzero++; }
      Object.assign(trace, {
        dtype: st.dtype, dataRange: v.metadata?.dataRange, coarseSource: this.coarse.source, brickFormat: this._brickFormat(), orthographic: v.camera?.projection === "orthographic", mode: v.mode, isoValue: v.isoValue, window: [v.windowCenter, v.windowWidth], densityScale: r?.densityScale,
        tfPoints: v.transferFunction?.getOpacityPoints?.(), clip: r?.clipMin ? [Array.from(r.clipMin), Array.from(r.clipMax)] : null,
        size: Array.from(size), ray, coarse: { dims: this.coarse.dims, lod: this.coarse.lod, min, max, mean: sum / Math.ceil(d.length / 7), nonzeroFraction: nonzero / Math.ceil(d.length / 7) },
        hit: hit && { point: hit.point, value: hit.value, t: hit.t },
        onBoxFace: !!hit && Math.abs(hit.t - trace.t0) < 1e-9, // the ray's first sample already counted as "the surface": the face of the box
      });
    }
    return hit ? { point: hit.point, acc: hit.accuracy } : null;
  }

  // ------------------------------------------------------------------------------ input
  _handles() { return this.views.overlay3d?.handles ?? []; }

  _down_(e) {
    this._pointers.add(e.pointerId);
    if (!this.active || e.button !== 0 || this._pointers.size > 1 || e.target?.tagName !== "CANVAS") { this._down = null; return; }
    const { x, y } = this._local(e);
    const st = this.views.state;
    // (the overlay redraws on the next frame: a ring of a measurement that was just deleted must not catch the press)
    const live = this._handles().filter((h) => (h.kind === "note" ? st.notes.some((n) => n.id === h.id) : h.id === null ? h.end < st.pendingPts.length : st.measures.some((m) => m.id === h.id)));
    const hit = hitHandle(live, x, y, HANDLE_PX);
    if (hit) { // take the point: the camera controls must not see this press
      e.stopImmediatePropagation();
      e.preventDefault();
      try { this.host.setPointerCapture(e.pointerId); } catch (_) { /* synthetic pointer */ }
      if (hit.kind === "note") st.selectNote(hit.id);
      else if (hit.id !== null) st.selectMeasure(hit.id);
      this._drag = { id: e.pointerId, kind: hit.kind ?? "measure", mid: hit.id, end: hit.end, moved: false, x, y };
      this.views.state.beginInteraction();
      return;
    }
    this._down = { id: e.pointerId, x, y, t: performance.now(), moved: false };
  }

  _move(e) {
    if (e.pointerId === this._drag?.id) {
      e.stopImmediatePropagation();
      const { x, y } = this._local(e);
      if (!this._drag.moved && Math.hypot(x - this._drag.x, y - this._drag.y) <= CLICK_PX) return; // (a click on a point is not a drag)
      this._drag.moved = true;
      this._dragTo(e);
      return;
    }
    if (this._down && e.pointerId === this._down.id) {
      const { x, y } = this._local(e);
      if (Math.hypot(x - this._down.x, y - this._down.y) > CLICK_PX) this._down.moved = true;
      return;
    }
    // hovering with a first point set: preview the line to what is under the pointer
    const st = this.views.state;
    if (!this.active || !st.pending || e.pointerType === "touch" || e.buttons || !(st.measureKind === "line" || st.measureKind === "angle" || st.measureKind === "path")) return;
    const now = performance.now();
    if (now - this._hoverAt < HOVER_MS) return;
    this._hoverAt = now;
    const { x, y } = this._local(e);
    const hit = e.target?.tagName === "CANVAS" ? this.pick(x, y) : null;
    this.views.overlay3d?.setRubber(hit?.point ?? null);
  }

  _dragTo(e) {
    const st = this.views.state, v = this.viewer, d = this._drag;
    let point;
    if (d.kind === "note") point = st.notes.find((n) => n.id === d.mid)?.p;
    else if (d.mid === null) point = st.pendingPts[d.end];
    else { const m = st.measures.find((q) => q.id === d.mid); point = m && (m.pts ?? [m.a, m.b])[d.end]; }
    if (!point || !v) return;
    const { x, y } = this._local(e);
    const ray = this._ray(x, y);
    const cam = v.camera;
    const fwd = Array.from(cam.target ?? [0, 0, 0], (t, i) => t - cam.position[i]);
    const len = Math.hypot(...fwd) || 1;
    const next = ray && repositionAtDepth(point, ray, fwd.map((c) => c / len), st.dims, v.engine.config.normalizedSize);
    if (!next) return;
    if (d.kind === "note") st.moveNote(d.mid, next);
    else if (d.mid === null) st.movePending(d.end, next, st.pendingAcc[d.end] ?? 0);
    else st.movePoint(d.mid, d.end, next, 0);
  }

  _endDrag(e) {
    if (this._drag && e.pointerId === this._drag.id) {
      this._drag = null;
      this.views.state.endInteraction();
    }
  }

  _up(e) {
    this._pointers.delete(e.pointerId);
    if (this._drag && e.pointerId === this._drag.id) {
      e.stopImmediatePropagation();
      const d = this._drag, st = this.views.state;
      this._endDrag(e);
      if (!d.moved && d.mid === null && st.measureKind === "path" && d.end === st.pendingPts.length - 1 && st.pendingPts.length >= 2) { // a click on the last point ends the path
        st.finishPath();
        this.views.overlay3d?.setRubber(null);
      }
      return;
    }
    const d = this._down;
    this._down = null;
    if (!d || d.id !== e.pointerId || d.moved || performance.now() - d.t > CLICK_MS || !this.active) return;
    this._place(d.x, d.y);
  }

  /** A click at (x, y): the next point of the measurement, or a note. */
  _place(x, y) {
    const st = this.views.state;
    if (st.measureKind === "rect" || st.measureKind === "ellipse" || st.measureKind === "polygon") {
      this._setStatus(tr("Slice regions are drawn in a slice pane (their outline then shows here)"));
      return;
    }
    const trace = {};
    const hit = this.pick(x, y, trace);
    if (!hit && trace.insideAtCamera) {
      this._setStatus(tr("The view starts inside material (the iso value or opacity is below the data at the camera): raise the iso value / opacity ramp, or move the camera out of the volume"));
      return;
    }
    if (!hit) {
      this._setStatus(this.coarse || st.measure3dMode === "planes" ? tr("Nothing there: click on the volume (or on a slice plane in Slice planes mode)") : this.status);
      return;
    }
    if (trace.onBoxFace) {
      // For diagnosis: what the coarse volume holds where the ray enters, and the settings that decide what counts as visible
      console.warn("[measure] the pick landed on the face of the volume's box, not on a structure:", JSON.parse(JSON.stringify(trace)));
      this._setStatus(tr("The point is on the box face: the data there ({x}) already counts as visible with the current settings. Details are in the browser console ([measure])", { x: +trace.startValue.toPrecision(3) }));
    } else if (this.status === tr("Nothing there: click on the volume (or on a slice plane in Slice planes mode)")) this._setStatus(this.readyText ?? ""); // the hint has done its job
    if (st.measureKind === "note") {
      if (st.addNote(hit.point) === null) this._setStatus(tr("At most 20 notes: delete one first"));
      return;
    }
    const r = st.placePoint(hit.point, hit.acc);
    if (r.full) this._setStatus(tr("Limit reached: delete or finish something first"));
    if (r.done) this.views.overlay3d?.setRubber(null);
  }

  _clearHover() { this.views.overlay3d?.setRubber(null); }

  dispose() {
    this._abort?.abort();
    this._offs.forEach((off) => off());
    const h = this.host;
    h.removeEventListener("pointerdown", this._onDown, true);
    h.removeEventListener("pointermove", this._onMove, true);
    h.removeEventListener("pointerup", this._onUp, true);
    h.removeEventListener("pointercancel", this._onCancel, true);
    this.coarse = null;
  }
}
