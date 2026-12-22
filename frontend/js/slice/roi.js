// Regions of interest (ROIs): a rectangle, an ellipse or a polygon drawn on one axis-aligned slice, and the statistics of the
// voxel values inside it (count, area, volume, mean, standard deviation, minimum, maximum, median). Pure code, no DOM and no
// WebGPU: unit-tested. The slice images come from the caller (roi-compute.js loads them), here they are plain arrays.
//
// A slice region is { id, kind: "rect" | "ellipse" | "polygon", plane: "xy" | "xz" | "yz", pts, thickness, name } (the field
// names of the server's regions: name, kind, plane). `pts` are points in
// continuous voxel coordinates, all on the slice (the same coordinate along the pane's normal, the centre of the voxel
// layer): two opposite corners for a rectangle and an ellipse (the ellipse is the one inscribed in that rectangle), the
// vertices for a polygon. `thickness` is how many slices the region reaches through, centred on the drawn one (1 = this slice only).
// A region lives on a slice that is one of the volume's own layers: it is not drawn on tilted planes.

import { tr } from "../i18n.js";
import { csvCells, csvHeader, formatValue, sliceCsvKeys, sliceRegionStats } from "./stats-catalogue.js";

export const ROI_SHAPES = ["rect", "ellipse", "polygon"];
/** What the kinds are called (in the panel, in names and in the CSV). */
const CSV_KINDS = { rect: "rectangle", ellipse: "ellipse", polygon: "polygon" }; // (a CSV is the same in every language)
export const SLICE_KIND_LABELS = { rect: tr("Rectangle"), ellipse: tr("Ellipse"), polygon: tr("Polygon") };
export const MAX_ROIS = 12;
export const MAX_ROI_POINTS = 32;
export const MAX_ROI_DEPTH = 201;
/** For each pane: the volume axes of its image columns (u), its rows (v) and its normal (n). */
export const PLANE_KEYS = { xy: { u: "x", v: "y", n: "z" }, xz: { u: "x", v: "z", n: "y" }, yz: { u: "y", v: "z", n: "x" } };

const round2 = (v) => Math.round(v * 100) / 100;

/** The slice (voxel layer along the pane's normal) a region is on. */
export const roiIndex = (roi) => Math.floor(roi.pts[0][PLANE_KEYS[roi.plane].n]);

/**
 * A new region. The points are put on the centre of one voxel layer (the one of the first point), and a rectangle or ellipse
 * keeps just the two corners.
 */
export function makeRoi(id, kind, plane, pts, thickness = 1) {
  const keys = PLANE_KEYS[plane];
  const layer = Math.floor(pts[0][keys.n]) + 0.5;
  const keep = kind === "polygon" ? pts.slice(0, MAX_ROI_POINTS) : [pts[0], pts[pts.length - 1]];
  const out = keep.map((p) => ({ x: round2(p.x), y: round2(p.y), z: round2(p.z), [keys.n]: layer }));
  return { id, kind, plane, pts: out, thickness: Math.min(MAX_ROI_DEPTH, Math.max(1, Math.round(thickness))), name: `${SLICE_KIND_LABELS[kind]} ${id}` };
}

/** The region's outline in 3D (voxel coordinates), closed implicitly (the last point joins the first). */
export function roiOutline(roi, segments = 48) {
  const keys = PLANE_KEYS[roi.plane];
  if (roi.kind === "polygon") return roi.pts.map((p) => ({ ...p }));
  const [p, q] = roi.pts;
  const at = (u, v) => ({ x: 0, y: 0, z: 0, [keys.u]: u, [keys.v]: v, [keys.n]: p[keys.n] });
  if (roi.kind === "rect") return [at(p[keys.u], p[keys.v]), at(q[keys.u], p[keys.v]), at(q[keys.u], q[keys.v]), at(p[keys.u], q[keys.v])];
  const cu = (p[keys.u] + q[keys.u]) / 2, cv = (p[keys.v] + q[keys.v]) / 2;
  const ru = Math.abs(q[keys.u] - p[keys.u]) / 2, rv = Math.abs(q[keys.v] - p[keys.v]) / 2;
  const out = [];
  for (let i = 0; i < segments; i++) {
    const t = (2 * Math.PI * i) / segments;
    out.push(at(cu + ru * Math.cos(t), cv + rv * Math.sin(t)));
  }
  return out;
}

/** Moves one point of a region (rectangle / ellipse: a corner; polygon: a vertex), keeping it on the slice. Returns the new points. */
export function movedPoints(roi, index, p) {
  const keys = PLANE_KEYS[roi.plane];
  const layer = roi.pts[0][keys.n];
  return roi.pts.map((q, i) => (i === index ? { x: round2(p.x), y: round2(p.y), z: round2(p.z), [keys.n]: layer } : q));
}

// ------------------------------------------------------------------------------------------ in the slice image

/**
 * The region as a shape in the plane coordinates of a pane's image (pixels: pixel i covers [i, i + 1)), through the
 * pane's geometry: `geom.project(point)` gives { a, b }.
 * @returns {{type: "rect", a0, b0, a1, b1} | {type: "ellipse", cx, cy, rx, ry} | {type: "polygon", pts: number[][]}}
 */
export function shapeInPlane(roi, geom) {
  const pr = roi.pts.map((p) => geom.project(p));
  if (roi.kind === "polygon") return { type: "polygon", pts: pr.map((q) => [q.a, q.b]) };
  const [p, q] = pr;
  const a0 = Math.min(p.a, q.a), a1 = Math.max(p.a, q.a), b0 = Math.min(p.b, q.b), b1 = Math.max(p.b, q.b);
  if (roi.kind === "rect") return { type: "rect", a0, b0, a1, b1 };
  return { type: "ellipse", cx: (a0 + a1) / 2, cy: (b0 + b1) / 2, rx: (a1 - a0) / 2, ry: (b1 - b0) / 2 };
}

/**
 * Calls fn(row, x0, x1) for every row of a width x height image that the shape covers: the pixels x0 <= i < x1 of that
 * row are inside (a pixel is inside when its centre is; the left / top edge counts, the right / bottom edge does not, so
 * two regions that share an edge share no pixel).
 */
export function forEachSpan(shape, width, height, fn) {
  const clipRow = (j, x0, x1) => {
    const a = Math.max(0, x0), b = Math.min(width, x1);
    if (b > a) fn(j, a, b);
  };
  if (shape.type === "rect") {
    const j0 = Math.max(0, Math.ceil(shape.b0 - 0.5)), j1 = Math.min(height, Math.ceil(shape.b1 - 0.5));
    for (let j = j0; j < j1; j++) clipRow(j, Math.ceil(shape.a0 - 0.5), Math.ceil(shape.a1 - 0.5));
  } else if (shape.type === "ellipse") {
    if (!(shape.rx > 0) || !(shape.ry > 0)) return;
    const j0 = Math.max(0, Math.floor(shape.cy - shape.ry - 0.5)), j1 = Math.min(height - 1, Math.ceil(shape.cy + shape.ry - 0.5));
    for (let j = j0; j <= j1; j++) {
      const dy = (j + 0.5 - shape.cy) / shape.ry;
      if (Math.abs(dy) > 1) continue;
      const half = shape.rx * Math.sqrt(1 - dy * dy);
      clipRow(j, Math.ceil(shape.cx - half - 0.5), Math.floor(shape.cx + half - 0.5) + 1);
    }
  } else if (shape.type === "polygon") {
    const pts = shape.pts;
    if (pts.length < 3) return;
    let lo = Infinity, hi = -Infinity;
    for (const [, b] of pts) { if (b < lo) lo = b; if (b > hi) hi = b; }
    const j0 = Math.max(0, Math.ceil(lo - 0.5)), j1 = Math.min(height - 1, Math.ceil(hi - 0.5) - 1);
    const xs = [];
    for (let j = j0; j <= j1; j++) {
      const y = j + 0.5;
      xs.length = 0;
      for (let i = 0; i < pts.length; i++) {
        const [xa, ya] = pts[i], [xb, yb] = pts[(i + 1) % pts.length];
        if ((ya <= y && y < yb) || (yb <= y && y < ya)) xs.push(xa + ((y - ya) / (yb - ya)) * (xb - xa));
      }
      xs.sort((p, q) => p - q);
      for (let k = 0; k + 1 < xs.length; k += 2) clipRow(j, Math.ceil(xs[k] - 0.5), Math.ceil(xs[k + 1] - 0.5));
    }
  }
}

/** The area of the shape in pixels (the geometric one, not the count of pixels), and its perimeter in pixels. */
export function shapeMetrics(shape) {
  if (shape.type === "rect") {
    const w = shape.a1 - shape.a0, h = shape.b1 - shape.b0;
    return { area: w * h, perimeter: 2 * (w + h) };
  }
  if (shape.type === "ellipse") {
    const { rx, ry } = shape;
    const h = ((rx - ry) / (rx + ry)) ** 2; // Ramanujan
    return { area: Math.PI * rx * ry, perimeter: Math.PI * (rx + ry) * (1 + (3 * h) / (10 + Math.sqrt(4 - 3 * h))) };
  }
  let s = 0, per = 0;
  const p = shape.pts;
  for (let i = 0; i < p.length; i++) {
    const [x0, y0] = p[i], [x1, y1] = p[(i + 1) % p.length];
    s += x0 * y1 - x1 * y0;
    per += Math.hypot(x1 - x0, y1 - y0);
  }
  return { area: Math.abs(s) / 2, perimeter: per };
}

// ------------------------------------------------------------------------------------------------ statistics

const SAMPLE_CAP = 1 << 21; // values kept for the median (2 million: beyond that, every second, fourth ... value)

/**
 * Collects the values of the voxels of a region, slice after slice, and reports count, sum, mean, standard deviation
 * (sample, n - 1), minimum, maximum and median. Sums are taken about the first value (stable for 16-bit data whose mean is
 * far above its spread). The median is exact up to 2 million voxels and from a regular subsample of the values above that
 * (`medianExact` says which).
 */
export class StatsAccumulator {
  constructor() {
    this.n = 0;
    this.sum = 0; // of (value - shift)
    this.sumSq = 0;
    this.shift = 0;
    this.min = Infinity;
    this.max = -Infinity;
    this._sample = new Float64Array(1024);
    this._kept = 0;
    this._stride = 1;
  }

  /** Adds data[from .. to) (a typed array or array; NaN values are skipped). */
  addRange(data, from, to) {
    let { n, sum, sumSq, min, max } = this;
    for (let i = from; i < to; i++) {
      const v = data[i];
      if (v !== v) continue; // NaN
      if (n === 0) this.shift = v;
      const d = v - this.shift;
      sum += d;
      sumSq += d * d;
      if (v < min) min = v;
      if (v > max) max = v;
      if (n % this._stride === 0) this._keep(v, n);
      n++;
    }
    Object.assign(this, { n, sum, sumSq, min, max });
  }

  _keep(v, n) {
    if (this._kept === this._sample.length) {
      if (this._sample.length < SAMPLE_CAP) {
        const bigger = new Float64Array(this._sample.length * 2);
        bigger.set(this._sample);
        this._sample = bigger;
      } else { // full: keep every second value, and take values twice as far apart from now on
        let w = 0;
        for (let r = 0; r < this._kept; r += 2) this._sample[w++] = this._sample[r];
        this._kept = w;
        this._stride *= 2;
        if (n % this._stride !== 0) return; // (this value is not on the new, wider grid)
      }
    }
    this._sample[this._kept++] = v;
  }

  /** Adds the pixels a shape covers in a plane image { data, width, height }. Returns how many pixels that was. */
  addShape(plane, shape) {
    const before = this.n;
    forEachSpan(shape, plane.width, plane.height, (row, x0, x1) => this.addRange(plane.data, row * plane.width + x0, row * plane.width + x1));
    return this.n - before;
  }

  get medianExact() { return this._stride === 1; }

  result() {
    const n = this.n;
    if (!n) return { count: 0, sum: 0, mean: NaN, sd: NaN, min: NaN, max: NaN, median: NaN, medianExact: true };
    const mean = this.shift + this.sum / n;
    const variance = n > 1 ? Math.max(0, (this.sumSq - (this.sum * this.sum) / n) / (n - 1)) : 0;
    const s = this._sample.slice(0, this._kept).sort();
    const m = s.length;
    const median = m % 2 ? s[(m - 1) / 2] : (s[m / 2 - 1] + s[m / 2]) / 2;
    return { count: n, sum: this.shift * n + this.sum, mean, sd: Math.sqrt(variance), min: this.min, max: this.max, median, medianExact: this.medianExact };
  }
}

/**
 * Everything a region reports: the voxel statistics plus its size in physical units.
 * @param {object} o
 * @param {ReturnType<StatsAccumulator["result"]>} o.stats
 * @param {number} o.pixel    physical size of one pixel of the slice images (they are square)
 * @param {number} o.thickness physical thickness of one slice (along the pane's normal; a thick slice counts as its whole thickness)
 * @param {number} o.slices   how many slices were read
 * @param {{area: number, perimeter: number}} o.metrics  the shape's geometric area and perimeter in pixels
 */
export function describeRoi({ stats, pixel, thickness, slices, metrics }) {
  const voxelArea = pixel * pixel;
  return {
    ...stats,
    slices,
    area: stats.count / Math.max(1, slices) * voxelArea,     // of one slice: the pixels counted, in physical units
    volume: stats.count * voxelArea * thickness,           // what the counted voxels fill
    perimeter: metrics.perimeter * pixel,
    geometricArea: metrics.area * voxelArea,
    equivalentDiameter: 2 * Math.sqrt((stats.count / Math.max(1, slices) * voxelArea) / Math.PI),
    pixel, thickness,
  };
}

/** A voxel value or statistic for display: whole numbers as they are, others to 5 significant digits. */
export { formatValue };   // (defined with the statistics catalogue, where every statistic is formatted)

// ----------------------------------------------------------------------------------------------- URL form

const LETTER = { rect: "r", ellipse: "e", polygon: "g" };
const SHAPE_OF = Object.fromEntries(Object.entries(LETTER).map(([k, v]) => [v, k]));

/** "r:xy,1,x,y,z,x,y,z;g:xz,5,..." : shape letter, pane, depth, then the points. */
export function encodeRois(list) {
  return list.slice(0, MAX_ROIS).map((r) => `${r.hidden ? "~" : ""}${LETTER[r.kind]}:${r.plane},${r.thickness},${r.pts.flatMap((p) => [p.x, p.y, p.z].map((v) => +v.toFixed(2))).join(",")}`).join(";");
}

/** The regions in a text made by encodeRois (no ids); malformed ones and ones with a point outside `dims` are dropped. */
export function decodeRois(text, dims) {
  const out = [];
  if (typeof text !== "string" || text.length > 20000) return out;
  for (const part of text.split(";").slice(0, MAX_ROIS)) {
    const m = /^(~?)([reg]):(xy|xz|yz),(\d{1,3}),(.+)$/.exec(part); // ("~": hidden)
    if (!m) continue;
    const hidden = m[1] === "~", shape = SHAPE_OF[m[2]], axis = m[3], depth = Number(m[4]);
    const n = m[5].split(",").map(Number);
    if (!n.length || n.length % 3 || !n.every(Number.isFinite)) continue;
    const count = n.length / 3;
    if (shape !== "polygon" ? count !== 2 : count < 3 || count > MAX_ROI_POINTS) continue;
    const pts = [];
    for (let i = 0; i < count; i++) pts.push({ x: n[3 * i], y: n[3 * i + 1], z: n[3 * i + 2] });
    if (pts.some((p) => p.x < 0 || p.x > dims.x || p.y < 0 || p.y > dims.y || p.z < 0 || p.z > dims.z)) continue;
    out.push({ kind: shape, plane: axis, thickness: Math.min(MAX_ROI_DEPTH, Math.max(1, depth)), pts, ...(hidden ? { hidden } : {}) });
  }
  return out;
}

const q = (t) => `"${String(t ?? "").replace(/"/g, '""')}"`;

/** The regions and their statistics as CSV text (header included). `statsOf(id)` gives describeRoi's result or undefined. */
export function roiCsv(list, statsOf, unit = "micrometer") {
  // (the statistics columns of the catalogue, as the Regions panel's CSV: id, name, kind, plane, ..., voxels, ... volume, mean ...)
  const keys = sliceCsvKeys();
  const rows = [["id", "name", "kind", "plane", "slice", "thickness (slices)", ...csvHeader(keys, unit)]];
  for (const r of list) {
    const s = sliceRegionStats(statsOf(r.id), unit);
    rows.push([r.id, q(r.name), CSV_KINDS[r.kind], r.plane, roiIndex(r), r.thickness, ...csvCells(s?.values, keys)]);
  }
  return rows.map((r) => r.join(",")).join("\n");
}
