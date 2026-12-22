// The single source of truth for the slice views: cursor, per-pane views, window,
// layout. Panes, the 3D overlay and the URL sync all subscribe here.

import {
  AXES, AXIS_INFO, FRAME_HANDEDNESS, IDENTITY, PaneGeometry, clamp, defaultView, eulerToMatrix, fullRangeWindow,
  isAligned, matMul, matrixToEuler, nearestInPolygon, orthonormalize, rotAxis,
} from "./geometry.js";
import { MAX_MEASURES, decodeMeasures, encodeMeasures, roundPoint } from "./measure.js";
import { KINDS, MAX_PATH_POINTS, POINTS_NEEDED, endIndex, makeMeasure } from "./measure-kinds.js";
import { MAX_ROIS, MAX_ROI_DEPTH, MAX_ROI_POINTS, decodeRois, encodeRois, makeRoi, movedPoints } from "./roi.js";
import { MAX_NOTES, cleanNoteText, decodeNotes, encodeNotes } from "./notes.js";

/** What the ruler tool can do: measure a distance, an angle or a path; draw a slice region (on one slice); pin a note. */
export const MEASURE_TOOLS = [...KINDS, "rect", "ellipse", "polygon", "note"];
/** Those of them that draw a slice region: the Regions panel's, the others are the Measure panel's. */
export const ROI_TOOLS = ["rect", "ellipse", "polygon"];
import { SLAB_DEFAULT_COUNT, SLAB_MAX, SLAB_MODES, slabOn, slabStep } from "./slab.js";
import { decodeAlpha, decodeTf, defaultAlpha, encodeAlpha, encodeTf, isGrayRamp, isOpaque, normalizeAlpha, normalizeStops, presetStops } from "./transfer-function.js";


// "filter": one slice pane next to a filtered copy of it and the filter panel (filter-view.js)
export const LAYOUTS = ["3d", "quad", "xy", "xz", "yz", "filter"];

// The orientation of the three slice planes as rotations about the volume's x, y, z axes (degrees; see geometry.js)
export const GAMMA_MIN = 0.1;
export const GAMMA_MAX = 5;
export const ANGLE_LIMITS = { rx: 180, ry: 90, rz: 180 };
const ZERO_PSI = () => ({ xy: 0, xz: 0, yz: 0 });

/** Sets `item.hidden` (kept only while true, so a shown item looks as it always did); true when it changed. */
function setHidden(item, hidden) {
  if (!item || !!item.hidden === !!hidden) return false;
  if (hidden) item.hidden = true;
  else delete item.hidden;
  return true;
}

export class SliceState {
  /**
   * @param {{dims:{x:number,y:number,z:number}, spacing:{x:number,y:number,z:number}, dtype:string,
   *          window?:{center:number,width:number}, channels?:number, layout?:string, unit?:string|null}} o
   *   unit: what `spacing` is in (volume.json's unit); distances are measured in it
   */
  constructor({ dims, spacing, dtype, window: win, channels = 1, layout = "3d", unit = null, blockedLayouts = [] }) {
    this.dims = dims;
    this.blockedLayouts = new Set(blockedLayouts); // layouts this person may not enter (the Filter layout, for a guest); setLayout ignores them
    this.spacing = spacing;
    this.unit = unit;
    this.dtype = dtype;
    this.channels = channels;
    // The cursor in continuous voxel coordinates (voxel i covers [i, i + 1)); `cursor` is the voxel it is in.
    this.pos = { x: Math.floor(dims.x / 2) + 0.5, y: Math.floor(dims.y / 2) + 0.5, z: Math.floor(dims.z / 2) + 0.5 };
    this.cursor = { x: Math.floor(dims.x / 2), y: Math.floor(dims.y / 2), z: Math.floor(dims.z / 2) };
    // The three slice planes are perpendicular and turn together about the cursor: R is their orientation, psi
    // the roll of each pane's picture (see paneFrame / rotateAboutPane).
    this.R = [...IDENTITY];
    this.psi = ZERO_PSI();
    this.maxSide = 4096; // the largest image a pane makes (the slice views set it from the GPU's limits)
    this._ver = 0;
    this._geom = {};
    this.views = Object.fromEntries(AXES.map((a) => [a, defaultView()]));
    this.flips = Object.fromEntries(AXES.map((a) => [a, { ...AXIS_INFO[a].flip }]));
    this.defaultWindow = win ?? fullRangeWindow(dtype);
    this.window = { ...this.defaultWindow };
    this.invert = false;
    this.gamma = 1; // display gamma of the slice views (1 = linear; > 1 brightens the mid-tones)
    this.channel = 0;
    this.layout = LAYOUTS.includes(layout) && !this.blockedLayouts.has(layout) ? layout : "3d";
    // The plane the Filter layout shows: "xy" | "xz" | "yz" (the last single pane shown, or set in its panel)
    this.filterAxis = "xy";
    // Display options of the Filter layout's two panes (set by its display effects; other layouts ignore them):
    // how a magnified slice is drawn ("pixel" | "smooth" | "sharp") and the tint of values outside the window
    this.interpolation = "smooth";
    this.clipIndicator = false;
    // The preview of "Mesh from volume" (segment-mesh-ui.js): {lo, hi, color, opacity, outline} tints the voxels in the
    // threshold range in every pane except the filtered one; null: off
    this.segment = null;
    // Named 3D regions (Tools > Regions, regions-ui.js): the visible ones [{id, kind, spec, color, name, editable, stats}],
    // drawn in the panes and over the 3D view, and the selected one. `regionEdit` is set while the Regions panel is open:
    // {tool: null | "box" | "sphere" | "cylinder", onCreate(kind, spec), onChange(id, spec, final), onSelect(id),
    // onCancel(), onDelete(id)}; the panes then offer handles, and draw a new region while a tool is chosen.
    this.regions = [];
    this.regionSel = null;
    this.regionEdit = null;
    this.regionGrow = null;   // the grow preview (a mask, region-svg.js), while the Regions panel shows one
    this.regionSliceMask = null;   // (r, axis, t) => the slice of a region grown through the volume (region-masks.js)
    this.linkZoom = false;
    this.showCrosshair = true;
    this.showScaleBar = true; // length reference in each slice pane
    this.show3dPlanes = true; // outlines of the three planes over the 3D view
    this.show3dCursor = true; // the cursor (three crossing lines + dot) over the 3D view
    this.tf = { preset: "gray", stops: presetStops("gray"), alpha: defaultAlpha() }; // colours and opacity over the windowed range
    // thick slices: each pane shows the mean / median / maximum of `count` parallel planes around the cursor's
    // (mode "off": the one plane), one voxel apart along the pane's normal (see slab.js)
    this.slab = { mode: "off", count: SLAB_DEFAULT_COUNT };
    this.interacting = false;
    // Distance measuring. Points are in continuous voxel coordinates (see measure.js); a measurement is
    // { id, a, b, name, accA, accB, acc }: how far off each end can be (a point picked in the 3D view is only
    // as exact as the coarse volume it was found in, in voxels; 0 = exact) and the larger of the two.
    this.measures = [];
    this.pendingPts = [];         // the points of the measurement (or the polygon) that is being made
    this.pendingAcc = [];         // how far off each of them can be, in voxels
    this.pendingAxis = null;      // the pane a polygon being made is drawn in (its points all lie on one slice)
    this.measureKind = "line";    // what the next clicks make: one of MEASURE_TOOLS
    this.measureSel = null;       // id of the selected measurement
    this.measure3dMode = "surface"; // where a click in the 3D view lands: "surface" (approximate) | "planes" (exact)
    this._measureId = 1;
    // Regions of interest (see roi.js): drawn on one axis-aligned slice with the ruler tool; `roiStats` holds what was
    // measured in them (filled in by the slice views, not kept in links)
    this.rois = [];
    this.roiSel = null;
    this.roiStats = new Map();    // region id -> { stats } | { error } | { busy: true }
    this._roiId = 1;
    // Pinned notes (see notes.js)
    this.notes = [];
    this.noteSel = null;
    this.noteEdit = null;         // id of a note whose text is being typed
    this.showNotes = true;
    this._noteId = 1;
    this._listeners = new Map();
    this._interactTimer = null;
  }

  on(event, fn) {
    if (!this._listeners.has(event)) this._listeners.set(event, new Set());
    this._listeners.get(event).add(fn);
    return () => this._listeners.get(event)?.delete(fn);
  }

  _emit(event, detail = {}) {
    for (const fn of this._listeners.get(event) ?? []) fn(detail);
    if (event !== "change") for (const fn of this._listeners.get("change") ?? []) fn({ event, ...detail });
  }

  // ------------------------------------------------------------------- cursor

  /** Geometry of a pane's plane (cached until the cursor or the orientation changes). */
  paneGeom(axis) {
    const c = this._geom[axis];
    if (c?.ver === this._ver) return c.g;
    const g = new PaneGeometry({ axis, R: this.R, psi: this.psi, pos: this.pos, dims: this.dims, spacing: this.spacing, maxSide: this.maxSide });
    this._geom[axis] = { ver: this._ver, g };
    return g;
  }

  _clampPos(p) {
    const d = this.dims;
    return { x: clamp(p.x, 0, d.x - 1e-6), y: clamp(p.y, 0, d.y - 1e-6), z: clamp(p.z, 0, d.z - 1e-6) };
  }

  /** Sets the cursor from continuous voxel coordinates (any of x / y / z; clamped to the volume); emits "cursor". */
  setPos(partial, source = null) {
    const next = this._clampPos({ ...this.pos, ...Object.fromEntries(["x", "y", "z"].filter((a) => Number.isFinite(partial[a])).map((a) => [a, partial[a]])) });
    const changed = ["x", "y", "z"].filter((a) => Math.abs(next[a] - this.pos[a]) > 1e-9);
    if (!changed.length) return changed;
    this.pos = next;
    this._ver++;
    for (const a of ["x", "y", "z"]) this.cursor[a] = Math.floor(next[a]);
    this._emit("cursor", { changed, cursor: { ...this.cursor }, pos: { ...next }, source });
    return changed;
  }

  /** Sets any of x / y / z as voxel indices (the cursor goes to the centre of that voxel); emits "cursor" with the axes that moved. */
  setCursor(partial, source = null) {
    const p = {};
    for (const a of ["x", "y", "z"]) if (partial[a] !== undefined) p[a] = clamp(Math.round(partial[a]), 0, this.dims[a] - 1) + 0.5;
    return this.setPos(p, source);
  }

  /** Scrolls a pane: `delta` slices along its normal (a voxel for an axis-aligned plane, else the finest voxel size). */
  moveAlong(axis, delta, source = null) {
    const g = this.paneGeom(axis);
    const p = { ...this.pos };
    const keys = ["x", "y", "z"];
    const k = g.n.findIndex((c) => Math.abs(c) > 1 - 1e-9);
    if (k >= 0) {
      const a = keys[k];
      p[a] = clamp(Math.floor(this.pos[a]) + Math.round(delta) * Math.sign(g.n[k]), 0, this.dims[a] - 1) + 0.5;
    } else {
      keys.forEach((a, i) => { p[a] = this.pos[a] + (delta * g.pixel * g.n[i]) / this.spacing[a]; });
    }
    return this.setPos(p, source);
  }

  /** Moves the cursor `delta` pixels along a pane's image columns (a voxel for an axis-aligned plane). */
  moveInPlane(axis, delta, source = null) {
    const g = this.paneGeom(axis);
    const p = { ...this.pos };
    const keys = ["x", "y", "z"];
    const k = g.u.findIndex((c) => Math.abs(c) > 1 - 1e-9);
    if (k >= 0) {
      const a = keys[k];
      p[a] = clamp(Math.floor(this.pos[a]) + Math.round(delta) * Math.sign(g.u[k]), 0, this.dims[a] - 1) + 0.5;
    } else {
      keys.forEach((a, i) => { p[a] = this.pos[a] + (delta * g.pixel * g.u[i]) / this.spacing[a]; });
    }
    return this.setPos(p, source);
  }

  /** A pane's geometry for another cursor position (not cached), e.g. for slices that are saved without moving the cursor. */
  paneGeomAt(axis, pos, maxSide = this.maxSide) {
    return new PaneGeometry({ axis, R: this.R, psi: this.psi, pos, dims: this.dims, spacing: this.spacing, maxSide });
  }

  /** Click / drag in a pane: moves the cursor to plane coordinates (a, b) (the nearest point of the slice when outside). */
  setFromPane(axis, a, b, source = null) {
    const g = this.paneGeom(axis);
    const q = nearestInPolygon(g.polygon(), a, b);
    if (!q) return [];
    return this.setPos(g.unproject(q[0], q[1]), source);
  }

  // ------------------------------------------------------------- orientation

  get aligned() {
    return AXES.every((a) => isAligned(this.paneGeom(a).n));
  }

  /** The orientation as angles about the volume's x, y, z axes (degrees). */
  euler() {
    const e = matrixToEuler(this.R);
    const r = (v) => Math.round(v * 10) / 10 + 0; // + 0: no -0
    return { rx: r(e.rx), ry: r(e.ry), rz: r(e.rz) };
  }

  /** Runs `change`, then moves every pane's view so the cursor stays where it was on screen. */
  _keepCursorStill(change) {
    const off = {};
    for (const a of AXES) {
      const g = this.paneGeom(a), p = g.project(this.pos);
      off[a] = { u: p.a - g.width / 2, v: p.b - g.height / 2 };
    }
    change();
    this._ver++;
    for (const a of AXES) {
      const g = this.paneGeom(a), p = g.project(this.pos);
      const v = this.views[a];
      this.views[a] = { ...v, centerU: v.centerU + (p.a - g.width / 2 - off[a].u), centerV: v.centerV + (p.b - g.height / 2 - off[a].v) };
    }
  }

  /** Sets the orientation from angles about x, y, z (degrees); the pictures are not rolled. */
  setOrientation({ rx, ry, rz }, source = null) {
    const e = this.euler();
    const n = {
      rx: clamp(Number.isFinite(rx) ? rx : e.rx, -ANGLE_LIMITS.rx, ANGLE_LIMITS.rx),
      ry: clamp(Number.isFinite(ry) ? ry : e.ry, -ANGLE_LIMITS.ry, ANGLE_LIMITS.ry),
      rz: clamp(Number.isFinite(rz) ? rz : e.rz, -ANGLE_LIMITS.rz, ANGLE_LIMITS.rz),
    };
    const same = n.rx === e.rx && n.ry === e.ry && n.rz === e.rz && AXES.every((a) => this.psi[a] === 0);
    if (same) return false;
    this._keepCursorStill(() => {
      this.R = eulerToMatrix(n.rx, n.ry, n.rz);
      this.psi = ZERO_PSI();
    });
    this._emit("orientation", { source });
    return true;
  }

  /**
   * Sets the orientation (a rotation matrix, physical frame), the panes' roll and the cursor at once, as another set of
   * views linked to this one dictates (the compare view: js/compare/). The views' zoom and pan are left alone: the
   * caller sets them. Emits "orientation" when the planes turned and "cursor" when the cursor moved.
   */
  setFrame({ R, psi, pos }, source = null) {
    if (R && R.length === 9 && R.every(Number.isFinite)) {
      const next = orthonormalize(R);
      const nextPsi = psi ? Object.fromEntries(AXES.map((a) => [a, Number.isFinite(psi[a]) ? psi[a] : 0])) : this.psi;
      const turned = next.some((c, i) => Math.abs(c - this.R[i]) > 1e-12) || AXES.some((a) => nextPsi[a] !== this.psi[a]);
      if (turned) {
        this.R = next;
        this.psi = nextPsi;
        this._ver++;
        this._emit("orientation", { source });
      }
    }
    if (pos) this.setPos(pos, source);
  }

  /** Back to the axis-aligned planes. */
  resetOrientation(source = null) {
    if (this.R.every((c, i) => c === IDENTITY[i]) && AXES.every((a) => this.psi[a] === 0)) return false;
    this._keepCursorStill(() => { this.R = [...IDENTITY]; this.psi = ZERO_PSI(); });
    this._emit("orientation", { source });
    return true;
  }

  /** What rotateAboutPane starts from: take it when a drag starts. */
  orientationSnapshot() {
    return { R: [...this.R], psi: { ...this.psi } };
  }

  /**
   * Turns the three planes about the cursor around the normal of pane `axis`, by `angle` radians seen in that
   * pane's picture (from u towards v) from the orientation `snap` (a drag's start). The picture of that pane
   * stays as it is (its roll compensates), so the crosshair lines turn against a still image.
   */
  rotateAboutPane(axis, angle, snap = this.orientationSnapshot(), source = null) {
    const theta = FRAME_HANDEDNESS[axis] * angle; // a turn about the normal, in the sense the normal is right-handed
    const nb = { xy: [0, 0, 1], xz: [0, 1, 0], yz: [1, 0, 0] }[axis];
    this._keepCursorStill(() => {
      this.R = orthonormalize(matMul(snap.R, rotAxis(nb, theta)));
      this.psi = { ...snap.psi, [axis]: snap.psi[axis] - theta };
    });
    this._emit("orientation", { source });
  }

  // ------------------------------------------------------ zoom, pan, flips of a pane

  /** Changes the zoom / pan of a pane ({zoom, centerU, centerV}: offsets from the image centre). With `linkZoom` the other panes zoom to match. */
  setView(axis, view, source = null) {
    const prev = this.views[axis];
    this.views[axis] = { ...prev, ...view };
    this._emit("view", { axis, source });
    if (this.linkZoom && view.zoom !== undefined && view.zoom !== prev.zoom) {
      for (const other of AXES) {
        if (other === axis || this.views[other].zoom === view.zoom) continue;
        this.views[other] = { ...this.views[other], zoom: view.zoom };
        this._emit("view", { axis: other, source });
      }
    }
  }

  resetView(axis) {
    this.views[axis] = defaultView();
    this._emit("view", { axis });
  }

  // ------------------------------------------------------ window and the rest

  setWindow(win) {
    this.window = { center: win.center, width: Math.max(win.width, 1e-6) };
    this._emit("window");
  }
  resetWindow() {
    this.setWindow(this.defaultWindow);
  }
  /**
   * The slice views no longer have a window to edit: the colour scale (and the transfer function editor) spans
   * the data's whole range, so the whole histogram is visible there. Called with the histogram's [min, max].
   */
  setDataRange(min, max) {
    if (!Number.isFinite(min) || !Number.isFinite(max) || !(max > min)) return;
    this.defaultWindow = { center: (min + max) / 2, width: max - min };
    this.setWindow(this.defaultWindow);
  }
  setInvert(v) {
    this.invert = !!v;
    this._emit("window");
  }
  setGamma(g) {
    if (!Number.isFinite(g)) return;
    this.gamma = clamp(g, GAMMA_MIN, GAMMA_MAX);
    this._emit("window");
  }
  setChannel(c) {
    const ch = clamp(Math.round(c), 0, this.channels - 1);
    if (ch !== this.channel) {
      this.channel = ch;
      this._emit("channel");
    }
  }
  // ----------------------------------------------------------------- transfer function

  /** Selects a preset colour map; unknown names are ignored. */
  setTfPreset(name) {
    const stops = presetStops(name);
    if (!stops) return;
    this.tf = { ...this.tf, preset: name, stops };
    this._emit("tf");
  }

  /** Replaces the colour stops (the transfer function becomes "custom"). */
  setTfStops(stops) {
    const norm = normalizeStops(stops);
    if (!norm || norm.length < 2) return;
    this.tf = { ...this.tf, preset: "custom", stops: norm };
    this._emit("tf");
  }

  /** A copy of the transfer function (colours and opacity), for the editor's undo history. */
  tfSnapshot() {
    return { preset: this.tf.preset, stops: this.tf.stops.map((s) => ({ ...s })), alpha: this.tf.alpha.map((p) => ({ ...p })) };
  }

  /** Puts back a tfSnapshot() (the preset name is kept, so a built-in preset shows as one again). */
  restoreTf(snap) {
    const stops = normalizeStops(snap?.stops);
    const alpha = normalizeAlpha(snap?.alpha);
    if (!stops || stops.length < 2 || !alpha || alpha.length < 2) return false;
    this.tf = { preset: typeof snap.preset === "string" ? snap.preset : "custom", stops, alpha };
    this._emit("tf");
    return true;
  }

  /** Replaces the opacity curve: points {x, y} over the windowed value, both 0..1 (see transfer-function.js). */
  setTfAlpha(points) {
    const norm = normalizeAlpha(points);
    if (!norm || norm.length < 2) return;
    this.tf = { ...this.tf, alpha: norm };
    this._emit("tf");
  }

  /** Thick slices: `mode` "off" | "mean" | "median" | "max", `count` planes (2..SLAB_MAX); what is left out stays. */
  setSlab({ mode = this.slab.mode, count = this.slab.count } = {}) {
    const m = mode === "off" || SLAB_MODES.includes(mode) ? mode : this.slab.mode;
    const n = Number.isFinite(Number(count)) ? clamp(Math.round(Number(count)), 2, SLAB_MAX) : this.slab.count;
    if (m === this.slab.mode && n === this.slab.count) return;
    this.slab = { mode: m, count: n };
    this._emit("slab");
  }

  /** What a pane's load needs for a thick slice of the plane `geom` (a PaneGeometry), or null when slabs are off. */
  slabFor(geom) {
    if (!slabOn(this.slab)) return null;
    return { mode: this.slab.mode, count: this.slab.count, step: slabStep(geom.n, this.spacing) };
  }

  /** Part of a pane's image key: "" for the plane itself. */
  get slabKey() {
    return slabOn(this.slab) ? `${this.slab.mode}:${this.slab.count}` : "";
  }

  setLayout(layout) {
    if (!LAYOUTS.includes(layout) || layout === this.layout || this.blockedLayouts.has(layout)) return;
    this.layout = layout;
    if (AXES.includes(layout)) this.setFilterAxis(layout); // (the Filter layout opens on the last pane shown alone)
    this._emit("layout", { layout });
  }

  /** The plane of the Filter layout ("xy" | "xz" | "yz"); emits "filteraxis". */
  setFilterAxis(axis) {
    if (!AXES.includes(axis) || axis === this.filterAxis) return;
    this.filterAxis = axis;
    this._emit("filteraxis", { axis });
  }
  /** The segmentation preview ({lo, hi, color, opacity, outline} or null); emits "option" like the other display options. */
  setSegment(seg) {
    this.segment = seg && Number.isFinite(seg.lo) ? { ...seg } : null;
    this._emit("option", { name: "segment" });
  }
  /** The regions shown and the selected one (see the constructor); emits "regions". */
  setRegions(list, selected = this.regionSel) {
    this.regions = list;
    this.regionSel = selected;
    this._emit("regions");
  }
  /** The grow preview (null: none); emits "regions". */
  setRegionGrow(mask) {
    this.regionGrow = mask;
    this._emit("regions");
  }
  /** The Regions panel's hooks (null: closed); emits "regions". */
  setRegionEdit(edit) {
    this.regionEdit = edit;
    this._emit("regions");
  }
  setOption(name, value) {
    this[name] = value;
    this._emit("option", { name });
  }

  /** Marks active manipulation (drag / wheel burst); previews are used until it ends. */
  beginInteraction(holdMs = 0) {
    clearTimeout(this._interactTimer);
    if (!this.interacting) {
      this.interacting = true;
      this._emit("interaction", { active: true });
    }
    if (holdMs) this._interactTimer = setTimeout(() => this.endInteraction(), holdMs);
  }
  endInteraction() {
    clearTimeout(this._interactTimer);
    if (this.interacting) {
      this.interacting = false;
      this._emit("interaction", { active: false });
    }
  }

  // ------------------------------------------------------------------------- measuring

  /** The last point placed of the measurement being made (null when none): where its live line starts. */
  get pending() { return this.pendingPts.length ? this.pendingPts[this.pendingPts.length - 1] : null; }

  setMeasuring(on) {
    on = !!on;
    if (on === this.measuring) return;
    this.measuring = on;
    if (!on) this._dropPending();
    this._emit("measuring", { on });
  }

  _dropPending() {
    if (!this.pendingPts.length) return;
    this.pendingPts = [];
    this.pendingAcc = [];
    this.pendingAxis = null;
    this._emit("measure", { kind: "pending" });
  }

  /** What the next clicks make (one of MEASURE_TOOLS); what was half made is dropped. */
  setMeasureKind(kind) {
    if (!MEASURE_TOOLS.includes(kind) || kind === this.measureKind) return;
    this.measureKind = kind;
    this._dropPending();
    this._emit("measurekind", { kind });
  }

  /** The first point of a measurement (null cancels what is being made). */
  setPending(p, acc = 0) {
    this.pendingPts = p ? [roundPoint(p)] : [];
    this.pendingAcc = p ? [acc] : [];
    if (!p) this.pendingAxis = null;
    this._emit("measure", { kind: "pending" });
  }

  /** Moves a point that is already placed in the measurement (or polygon) being made. */
  movePending(index, p, acc = 0) {
    if (!(index >= 0 && index < this.pendingPts.length)) return;
    this.pendingPts[index] = roundPoint(p);
    this.pendingAcc[index] = acc;
    this._emit("measure", { kind: "pending" });
  }

  /** Takes back the last point placed. */
  undoPending() {
    if (!this.pendingPts.length) return;
    this.pendingPts.pop();
    this.pendingAcc.pop();
    this._emit("measure", { kind: "pending" });
  }

  /**
   * One click of the ruler: adds `p` to what is being made, and completes it when it has the points it needs (two for a
   * distance, three for an angle). A path is finished with finishPath(), a polygon with finishPolygon(). Returns
   * { done: true, id } when something was made, { done: false } when it only took the point, or { full: true } when a limit is reached.
   */
  placePoint(p, acc = 0, axis = null) {
    const kind = this.measureKind;
    if (kind === "polygon" && !this.pendingPts.length) this.pendingAxis = axis;
    if (kind === "path" && this.pendingPts.length >= MAX_PATH_POINTS) return { done: false, full: true };
    if (kind === "polygon" && this.pendingPts.length >= MAX_ROI_POINTS) return { done: false, full: true };
    this.pendingPts.push(roundPoint(p));
    this.pendingAcc.push(acc);
    const need = POINTS_NEEDED[kind];
    if (need && this.pendingPts.length >= need) {
      const id = this._addMeasure(kind, this.pendingPts, this.pendingAcc);
      return id === null ? { done: false, full: true } : { done: true, id };
    }
    this._emit("measure", { kind: "pending" });
    return { done: false };
  }

  /** Completes the polygon being made as a slice region (it needs three points). Returns its id, or null. */
  finishPolygon() {
    if (this.measureKind !== "polygon" || this.pendingPts.length < 3 || !this.pendingAxis) return null;
    const id = this.addRoi("polygon", this.pendingAxis, this.pendingPts);
    this.pendingPts = [];
    this.pendingAcc = [];
    this.pendingAxis = null;
    this._emit("measure", { kind: "pending" });
    return id;
  }

  /** Completes the path being made (it needs at least two points). Returns its id, or null. */
  finishPath() {
    if (this.measureKind !== "path" || this.pendingPts.length < 2) return null;
    return this._addMeasure("path", this.pendingPts, this.pendingAcc);
  }

  _addMeasure(kind, pts, accs) {
    if (this.measures.length >= MAX_MEASURES) return null;
    const id = this._measureId++;
    this.measures.push(makeMeasure(id, kind, pts.map(roundPoint), accs));
    this.pendingPts = [];
    this.pendingAcc = [];
    this.measureSel = id;
    this._emit("measure", { kind: "added", id });
    return id;
  }

  /** Completes a distance; returns its id, or null when there are already MAX_MEASURES. accA / accB: see the constructor. */
  addMeasure(a, b, accA = 0, accB = 0) {
    return this._addMeasure("line", [a, b], [accA, accB]);
  }

  /** Moves one point of a measurement: "a" (the first), "b" (the last) or the index of the point. */
  movePoint(id, end, p, acc = 0) {
    const m = this.measures.find((q) => q.id === id);
    const i = m ? endIndex(m, end) : -1;
    if (i < 0) return;
    const pts = m.pts ?? (m.pts = [m.a, m.b]);
    pts[i] = roundPoint(p);
    m.accs = (m.accs ?? pts.map(() => 0)).slice();
    m.accs[i] = acc; // a point set by hand in a slice is exact
    m.a = pts[0];
    m.b = pts[pts.length - 1];
    m.accA = m.accs[0];
    m.accB = m.accs[m.accs.length - 1];
    m.acc = Math.max(0, ...m.accs);
    this._emit("measure", { kind: "moved", id });
  }

  removeMeasure(id) {
    const i = this.measures.findIndex((q) => q.id === id);
    if (i < 0) return;
    this.measures.splice(i, 1);
    if (this.measureSel === id) this.measureSel = null;
    this._emit("measure", { kind: "removed", id });
  }

  /** Removes every measurement and note, and whatever is being made (the slice regions stay: clearRois). */
  clearMeasures() {
    const any = this.measures.length || this.pendingPts.length || this.notes.length;
    if (!any) return;
    this.measures = [];
    this.pendingPts = [];
    this.pendingAcc = [];
    this.pendingAxis = null;
    this.measureSel = null;
    this.notes = [];
    this.noteSel = null;
    this.noteEdit = null;
    this._emit("measure", { kind: "cleared" });
    this._emit("notes", { kind: "cleared" });
  }

  /** Removes every slice region. */
  clearRois() {
    if (!this.rois.length) return;
    this.rois = [];
    this.roiSel = null;
    this.roiStats.clear();
    this._emit("roi", { kind: "cleared" });
  }

  selectMeasure(id) {
    if (id === this.measureSel) return;
    this.measureSel = id;
    this._emit("measure", { kind: "selected", id });
  }

  /** Shows or hides one measurement (it stays in the list, in links and in the CSV; a hidden one is not drawn nor dragged). */
  setMeasureHidden(id, hidden) {
    const m = this.measures.find((q) => q.id === id);
    if (!setHidden(m, hidden)) return;
    if (m.hidden && this.measureSel === id) this.measureSel = null; // (Delete must not remove what cannot be seen)
    this._emit("measure", { kind: "hidden", id });
  }

  setMeasure3dMode(mode) {
    if (mode !== "surface" && mode !== "planes") return;
    this.measure3dMode = mode;
    this._emit("measure3d", { mode });
  }

  // ----------------------------------------------------------- regions of interest

  /**
   * Adds a region (`shape`: "rect", "ellipse" or "polygon") on the slice of pane `axis` the points are on. Returns its id,
   * or null at the limit or when the points do not make a region.
   */
  addRoi(shape, axis, pts) {
    if (this.rois.length >= MAX_ROIS) return null;
    if (shape === "polygon" ? pts.length < 3 : pts.length < 2) return null;
    const id = this._roiId++;
    this.rois.push(makeRoi(id, shape, axis, pts));
    this.roiSel = id;
    this._emit("roi", { kind: "added", id });
    return id;
  }

  /** Moves one point of a region (a corner of a rectangle / ellipse, a vertex of a polygon). */
  moveRoiPoint(id, index, p) {
    const r = this.rois.find((q) => q.id === id);
    if (!r || !(index >= 0 && index < r.pts.length)) return;
    r.pts = movedPoints(r, index, p);
    this.roiStats.delete(id); // what was measured is of the old shape
    this._emit("roi", { kind: "moved", id });
  }

  /** How many slices a slice region reaches through (its thickness; 1 = its own slice), centred on it. */
  setRoiThickness(id, thickness) {
    const r = this.rois.find((q) => q.id === id);
    const d = Math.min(MAX_ROI_DEPTH, Math.max(1, Math.round(Number(thickness)) || 1));
    if (!r || d === r.thickness) return;
    r.thickness = d;
    this.roiStats.delete(id);
    this._emit("roi", { kind: "thickness", id });
  }

  setRoiStats(id, value) {
    if (!this.rois.some((q) => q.id === id)) return;
    this.roiStats.set(id, value);
    this._emit("roi", { kind: "stats", id });
  }

  removeRoi(id) {
    const i = this.rois.findIndex((q) => q.id === id);
    if (i < 0) return;
    this.rois.splice(i, 1);
    this.roiStats.delete(id);
    if (this.roiSel === id) this.roiSel = null;
    this._emit("roi", { kind: "removed", id });
  }

  /** Shows or hides one region (its statistics are still measured). */
  setRoiHidden(id, hidden) {
    const r = this.rois.find((q) => q.id === id);
    if (!setHidden(r, hidden)) return;
    if (r.hidden && this.roiSel === id) this.roiSel = null;
    this._emit("roi", { kind: "hidden", id });
  }

  selectRoi(id) {
    if (id === this.roiSel) return;
    this.roiSel = id;
    this._emit("roi", { kind: "selected", id });
  }

  // ------------------------------------------------------------------------ notes

  /** Pins a note (text may be empty: it is typed afterwards) at a point. Returns its id, or null at the limit. */
  addNote(p, text = "") {
    if (this.notes.length >= MAX_NOTES) return null;
    const id = this._noteId++;
    this.notes.push({ id, p: roundPoint(p), text: cleanNoteText(text) });
    this.noteSel = id;
    this.noteEdit = id;
    this._emit("notes", { kind: "added", id });
    return id;
  }

  setNoteText(id, text) {
    const n = this.notes.find((q) => q.id === id);
    if (!n) return;
    const t = cleanNoteText(text);
    if (t === n.text) return;
    n.text = t;
    this._emit("notes", { kind: "text", id });
  }

  moveNote(id, p) {
    const n = this.notes.find((q) => q.id === id);
    if (!n) return;
    n.p = roundPoint(p);
    this._emit("notes", { kind: "moved", id });
  }

  removeNote(id) {
    const i = this.notes.findIndex((q) => q.id === id);
    if (i < 0) return;
    this.notes.splice(i, 1);
    if (this.noteSel === id) this.noteSel = null;
    if (this.noteEdit === id) this.noteEdit = null;
    this._emit("notes", { kind: "removed", id });
  }

  selectNote(id) {
    if (id === this.noteSel) return;
    this.noteSel = id;
    this._emit("notes", { kind: "selected", id });
  }

  /** The note whose text is being typed (null: none). */
  setNoteEdit(id) {
    if (id === this.noteEdit) return;
    this.noteEdit = id;
    this._emit("notes", { kind: "edit", id });
  }

  /** Shows or hides one note (Show notes still hides them all). */
  setNoteHidden(id, hidden) {
    const n = this.notes.find((q) => q.id === id);
    if (!setHidden(n, hidden)) return;
    if (n.hidden && this.noteSel === id) this.noteSel = null;
    if (n.hidden && this.noteEdit === id) this.noteEdit = null;
    this._emit("notes", { kind: "hidden", id });
  }

  setShowNotes(on) {
    on = !!on;
    if (on === this.showNotes) return;
    this.showNotes = on;
    this._emit("notes", { kind: "visible" });
  }

  // ---------------------------------------------------------------------- URL

  /** Query parameters describing this state (only what differs from the defaults). */
  toParams() {
    const p = {};
    const centred = ["x", "y", "z"].every((a) => Math.abs(this.pos[a] - this.cursor[a] - 0.5) < 1e-6);
    p.cursor = centred ? `${this.cursor.x},${this.cursor.y},${this.cursor.z}` : ["x", "y", "z"].map((a) => (+this.pos[a].toFixed(3)).toString()).join(","); // whole numbers: voxel indices
    if (this.layout !== "3d") p.layout = this.layout;
    if (this.layout === "filter") p.fax = this.filterAxis; // (the filter chain and the lock are not part of a link: see filter-chain.js)
    if (Math.abs(this.gamma - 1) > 1e-6) p.gam = String(+this.gamma.toFixed(3));
    if (this.channel) p.ch = String(this.channel);
    const e = this.euler();
    if (e.rx || e.ry || e.rz) p.ang = `${e.rx},${e.ry},${e.rz}`;
    if (AXES.some((a) => Math.abs(this.psi[a]) > 1e-9)) p.roll = AXES.map((a) => +((this.psi[a] * 180) / Math.PI).toFixed(2)).join(",");
    if (this.invert) p.inv = "1";
    if (slabOn(this.slab)) p.slab = `${this.slab.mode}:${this.slab.count}`; // thick slices
    const grey = this.tf.preset === "gray" || (this.tf.preset === "custom" && isGrayRamp(this.tf.stops));
    if (!grey) p.stf = encodeTf(this.tf); // the colours (a preset, or the colour points of a custom map)
    if (!isOpaque(this.tf.alpha)) p.sal = encodeAlpha(this.tf.alpha);
    if (this.measures.length) p.meas = encodeMeasures(this.measures); // the measurements travel with the link
    if (this.rois.length) p.roi = encodeRois(this.rois); // so do the regions of interest (not what was measured in them: that is read again)
    if (this.notes.length) p.notes = encodeNotes(this.notes); // and the pinned notes
    return p;
  }

  /**
   * Applies parameters produced by toParams (unknown / malformed values are ignored).
   * `complete`: the parameters describe the whole view (a bookmark), so what they leave out is the default
   * (grey colours, opaque, gamma 1, first channel, axis-aligned planes, not inverted, one plane - no thick
   * slices) rather than what the views
   * show now. Measurements are only replaced when the parameters carry some.
   */
  applyParams(params, { complete = false } = {}) {
    const get = (k) => (params instanceof URLSearchParams ? params.get(k) : params[k]);
    const has = (k) => { const v = get(k); return v !== null && v !== undefined && v !== ""; };
    const cur = (get("cursor") ?? "").split(",").map(Number);
    if (cur.length === 3 && cur.every(Number.isFinite)) {
      const [x, y, z] = cur; // whole numbers are voxel indices, anything else continuous coordinates
      this.setPos({ x: Number.isInteger(x) ? x + 0.5 : x, y: Number.isInteger(y) ? y + 0.5 : y, z: Number.isInteger(z) ? z + 0.5 : z }, "url");
    }
    // (an old link's "win" is ignored: the slice views always span the data's whole range)
    const gam = get("gam");
    if (has("gam") && Number.isFinite(Number(gam))) this.setGamma(Number(gam));
    else if (complete && this.gamma !== 1) this.setGamma(1);
    const ch = Number(get("ch"));
    if (has("ch") && Number.isFinite(ch)) this.setChannel(ch);
    else if (complete) this.setChannel(0);
    if (has("inv")) this.setInvert(get("inv") === "1");
    else if (complete && this.invert) this.setInvert(false);
    const slab = /^(mean|median|max):(\d{1,3})$/.exec(get("slab") ?? "");
    if (slab) this.setSlab({ mode: slab[1], count: Number(slab[2]) });
    else if (complete) this.setSlab({ mode: "off" });
    const ang = (get("ang") ?? "").split(",").map(Number); // (links of the old angled view carry a fourth number: ignored)
    if (ang.length >= 3 && ang.length <= 4 && ang.slice(0, 3).every(Number.isFinite)) {
      this.setOrientation({ rx: ang[0], ry: ang[1], rz: ang[2] }, "url");
      const roll = (get("roll") ?? "").split(",").map(Number);
      if (roll.length === 3 && roll.every(Number.isFinite)) {
        const R = this.R;
        this._keepCursorStill(() => { this.R = R; this.psi = Object.fromEntries(AXES.map((a, i) => [a, (roll[i] * Math.PI) / 180])); });
        this._emit("orientation", { source: "url" });
      }
    } else if (complete) {
      this.resetOrientation("url");
    }
    let tf = decodeTf(get("stf") ?? "");
    let alpha = decodeAlpha(get("sal") ?? "");
    if (complete) {
      tf = tf ?? { preset: "gray", stops: presetStops("gray") };
      alpha = alpha ?? defaultAlpha();
    }
    if (tf || alpha) {
      this.tf = { ...(tf ?? this.tf), alpha: alpha ?? this.tf.alpha };
      this._emit("tf");
    }
    if (AXES.includes(get("fax"))) this.setFilterAxis(get("fax")); // (before the layout, so the Filter layout opens on it)
    const layout = get("layout");
    if (layout) this.setLayout(layout === "angled" ? "quad" : layout); // (the angled view is now any of the three panes)
    const meas = get("meas");
    if (meas) {
      this.measures = [];
      for (const m of decodeMeasures(meas, this.dims)) {
        const id = this._measureId++;
        const made = makeMeasure(id, m.kind, m.pts);
        if (m.hidden) made.hidden = true;
        this.measures.push(made);
      }
      this._emit("measure", { kind: "loaded" });
    }
    const roi = get("roi");
    if (roi) {
      this.rois = [];
      this.roiStats.clear();
      for (const r of decodeRois(roi, this.dims)) {
        const id = this._roiId++;
        const made = makeRoi(id, r.kind, r.plane, r.pts, r.thickness);
        if (r.hidden) made.hidden = true;
        this.rois.push(made);
      }
      this.roiSel = null;
      this._emit("roi", { kind: "loaded" });
    }
    const notes = get("notes");
    if (notes) {
      this.notes = [];
      for (const n of decodeNotes(notes, this.dims)) this.notes.push({ id: this._noteId++, p: n.p, text: n.text, ...(n.hidden ? { hidden: true } : {}) });
      this.noteSel = null;
      this.noteEdit = null;
      this._emit("notes", { kind: "loaded" });
    }
  }
}
