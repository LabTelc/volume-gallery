// Distance measuring in the slice panes and in the 3D view: pure geometry, no DOM and no WebGPU (unit-tested).
//
// A measurement joins two points. Points are in continuous voxel coordinates of the volume the slice views
// serve: voxel i covers [i, i + 1) along an axis, exactly the "plane coordinates" of geometry.js, with the third
// coordinate that of the plane's centre (slice index + 0.5). The distance is taken in physical units from the
// voxel spacing (the unit of volume.json, micrometres when it does not say).
//
// 3D points come from a ray through a pixel: it is cast against the three slice planes (exact), or through a
// coarse copy of the volume held in memory (CoarseVolume) to find where the ray first meets the rendered
// structure (approximate: the accuracy is that of the coarse level; refine the point in a slice pane).

import { tr } from "../i18n.js";
import { clamp, dot3, nearestInPolygon, planeToPixel } from "./geometry.js";
import { decodeOne, encodeOne, liveText, measureValue, pointsOf } from "./measure-kinds.js";

export const MAX_MEASURES = 50;
const CSV_KINDS = { line: "distance", angle: "angle", path: "path" }; // (a CSV is the same in every language)
const UNIT_METRES = {
  nanometer: 1e-9, micrometer: 1e-6, millimeter: 1e-3, centimeter: 1e-2, meter: 1,
  nm: 1e-9, um: 1e-6, "\u00b5m": 1e-6, "\u03bcm": 1e-6, mm: 1e-3, cm: 1e-2, m: 1,   // (the short spellings some files carry)
};
const UNIT_SHORT = { nm: 1e-9, "\u00b5m": 1e-6, mm: 1e-3, m: 1 };

// ------------------------------------------------------------------------------------- distances

/** Distance in physical units (that of `spacing`) between two points in voxel coordinates. */
export function distance(a, b, spacing) {
  return Math.hypot((a.x - b.x) * spacing.x, (a.y - b.y) * spacing.y, (a.z - b.z) * spacing.z);
}

/** Distance in voxels (isotropic, spacing ignored). */
export const voxelDistance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

/** Length of `value` (in `unit`) with a fitting unit: 0.5 mm shows as 500 \u00b5m, 12000 \u00b5m as 12 mm. */
export function formatLength(value, unit = "micrometer") {
  const per = UNIT_METRES[unit];
  if (!Number.isFinite(value)) return "\u2014";
  if (!per) return `${+value.toPrecision(4)}${unit ? ` ${unit}` : ""}`;
  const metres = Math.abs(value) * per;
  const [label, size] = metres >= 1 ? ["m", 1] : metres >= 1e-3 ? ["mm", 1e-3] : metres >= 1e-6 ? ["\u00b5m", 1e-6] : ["nm", 1e-9];
  const v = (value * per) / size;
  return `${+v.toPrecision(Math.abs(v) >= 100 ? 4 : 3)} ${label}`;
}

/** "1.23 mm" for a distance, "37.5\u00b0" for an angle, the length along it for a path: what a measurement shows. */
export const measureLabel = (m, spacing, unit) => measureValue(m, spacing, unit, formatLength).text;

/** The three components of the vector a -> b in physical units. */
export const deltas = (a, b, spacing) => ({ x: (b.x - a.x) * spacing.x, y: (b.y - a.y) * spacing.y, z: (b.z - a.z) * spacing.z });

export { UNIT_SHORT };

// ------------------------------------------------------------------------------- planes and points

/** Half the thickness of the slice a pane shows, in physical units (half a voxel along its normal). */
const halfThickness = (geom) => 0.5 * (Math.abs(geom.n[0]) * geom.spacing.x + Math.abs(geom.n[1]) * geom.spacing.y + Math.abs(geom.n[2]) * geom.spacing.z);

/** Whether a point lies on the slice a pane shows (within half a voxel of its plane). */
export const onSlice = (geom, p) => Math.abs(geom.project(p).h) <= halfThickness(geom) + 1e-9;

/** The 3D point (voxel coordinates) under plane coordinates (a, b) of a pane: on its plane, inside the volume (null when the plane misses it). */
export function pointFromPane(geom, a, b) {
  const q = nearestInPolygon(geom.polygon(), a, b);
  return q ? geom.unproject(q[0], q[1]) : null;
}

/** Rounds a point to 1/100 voxel (keeps links and saved views short). */
export const roundPoint = (p) => ({ x: Math.round(p.x * 100) / 100, y: Math.round(p.y * 100) / 100, z: Math.round(p.z * 100) / 100 });

// ------------------------------------------------------------------------------------ URL form

/** "x,y,z,x,y,z;a:x,y,z,...": measurements as text (labels are not kept). A line is just its two points, as before. */
export function encodeMeasures(list) {
  return list.slice(0, MAX_MEASURES).map(encodeOne).join(";");
}

/** The measurements in a text made by encodeMeasures, as { kind, pts, a, b }; anything malformed or out of the volume is dropped. */
export function decodeMeasures(text, dims) {
  const out = [];
  if (typeof text !== "string" || text.length > 20000) return out;
  for (const part of text.split(";").slice(0, MAX_MEASURES)) {
    const m = decodeOne(part, dims);
    if (m) out.push({ ...m, a: m.pts[0], b: m.pts[m.pts.length - 1] });
  }
  return out;
}

/**
 * The measurements as CSV text (header included): the kind, the value (a length in the volume's unit, or an angle in
 * degrees), the length in voxels (lines and paths), and the points in voxel coordinates ("x y z" separated by ";").
 */
export function measuresCsv(list, spacing, unit) {
  const rows = [["id", "name", "kind", "value", "unit", "length (voxels)", "points"]];
  for (const m of list) {
    const pts = pointsOf(m);
    const v = measureValue(m, spacing, unit, formatLength);
    const kind = v.kind;
    let voxels = "";
    if (kind !== "angle") voxels = +pts.slice(1).reduce((sum, p, i) => sum + voxelDistance(pts[i], p), 0).toPrecision(6);
    rows.push([m.id, `"${String(m.name ?? "").replace(/"/g, '""')}"`, CSV_KINDS[kind], v.value === null ? "" : +v.value.toPrecision(6), kind === "angle" ? "degrees" : unit ?? "micrometer", voxels, `"${pts.map((p) => `${p.x} ${p.y} ${p.z}`).join("; ")}"`]);
  }
  return rows.map((r) => r.join(",")).join("\n");
}

// --------------------------------------------------------------------------------- slice pane drawing

const MONO = "ui-monospace, SFMono-Regular, Menlo, monospace";
const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function labelSvg(x, y, text, color, anchor = "middle") {
  return `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" font-family="${MONO}" font-size="12" fill="${color}" stroke="#000" stroke-opacity="0.8" stroke-width="3.5" paint-order="stroke" text-anchor="${anchor}">${esc(text)}</text>`;
}

/**
 * SVG of the measurements in a slice pane (`geom`: its PaneGeometry; `view`: the absolute view, see absView). `measures` is the state's list.
 * The points of the measurement being made (`pending`: an array of points, `pendingKind`: its kind) and the live line to the
 * pointer (`rubber`, a point) are drawn too. A point on this slice is solid; a segment with an end on another slice is
 * dashed. An angle has an arc at its vertex. Returns { svg, handles } where handles are the draggable points on this slice:
 * [{ id, end, x, y }] in pane pixels (`end` is the index of the point; id null for the points being placed).
 */
export function paneMeasureSvg({ geom, measures, pending = [], pendingKind = "line", rubber = null, selected = null, spacing, unit, width, height, view, ppv, flip }) {
  const parts = [];
  const handles = [];
  const px = (p) => {
    const { a, b } = geom.project(p);
    return planeToPixel(a, b, width, height, view, ppv, flip);
  };
  const handle = (pt, color, id, end, sel) => {
    handles.push({ id, end, x: pt.x, y: pt.y });
    parts.push(`<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="${sel ? 6 : 5}" fill="${color}" fill-opacity="0.35" stroke="#000" stroke-opacity="0.7" stroke-width="3"/>`,
      `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="${sel ? 6 : 5}" fill="none" stroke="${color}" stroke-width="${sel ? 2.4 : 1.8}"/>`);
  };
  const line = (p, q, color, dashed, sel) => {
    const common = `x1="${p.x.toFixed(1)}" y1="${p.y.toFixed(1)}" x2="${q.x.toFixed(1)}" y2="${q.y.toFixed(1)}"`;
    const dash = dashed ? ` stroke-dasharray="6 5"` : "";
    parts.push(`<line ${common} stroke="#000" stroke-opacity="0.7" stroke-width="${sel ? 4.5 : 3.5}"${dash}/>`, `<line ${common} stroke="${color}" stroke-width="${sel ? 2.2 : 1.5}"${dash}/>`);
  };
  // The arc that marks an angle: a short arc about the vertex v, from the direction of a to that of b (the smaller way round)
  const arc = (a, v, b, color) => {
    const la = Math.hypot(a.x - v.x, a.y - v.y), lb = Math.hypot(b.x - v.x, b.y - v.y);
    if (la < 12 || lb < 12) return;
    const r = Math.min(26, 0.45 * Math.min(la, lb));
    const ta = Math.atan2(a.y - v.y, a.x - v.x), tb = Math.atan2(b.y - v.y, b.x - v.x);
    let d = tb - ta;
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d <= -Math.PI) d += 2 * Math.PI;
    const p = (t) => `${(v.x + r * Math.cos(t)).toFixed(1)},${(v.y + r * Math.sin(t)).toFixed(1)}`;
    const path = `M${p(ta)}A${r.toFixed(1)},${r.toFixed(1)} 0 0 ${d > 0 ? 1 : 0} ${p(tb)}`;
    parts.push(`<path d="${path}" fill="none" stroke="#000" stroke-opacity="0.7" stroke-width="3.5"/>`, `<path d="${path}" fill="none" stroke="${color}" stroke-width="1.5"/>`);
  };
  for (const m of measures) {
    const pts = pointsOf(m);
    const on = pts.map((p) => onSlice(geom, p));
    if (!on.some(Boolean)) continue;
    const sel = m.id === selected;
    const color = sel ? "#ffd84a" : "#47e0c6";
    const pp = pts.map(px);
    for (let i = 1; i < pp.length; i++) line(pp[i - 1], pp[i], color, !(on[i - 1] && on[i]), sel);
    if (m.kind === "angle" && pp.length === 3 && on.every(Boolean)) arc(pp[0], pp[1], pp[2], color);
    pp.forEach((pt, i) => { if (on[i]) handle(pt, color, m.id, i, sel); });
    const out = on.every(Boolean) ? "" : " ↗"; // a point is on another slice
    const text = `${measureLabel(m, spacing, unit)}${out}`;
    if (m.kind === "angle" && pp.length === 3) parts.push(labelSvg(pp[1].x, pp[1].y - 14, text, color));
    else { // the middle segment
      const k = Math.floor((pp.length - 1) / 2);
      parts.push(labelSvg((pp[k].x + pp[k + 1].x) / 2, (pp[k].y + pp[k + 1].y) / 2 - 8, text, color));
    }
  }
  const pend = Array.isArray(pending) ? pending : pending ? [pending] : [];
  if (pend.length) {
    const yellow = "#ffd84a";
    const chain = rubber ? [...pend, rubber] : pend;
    const pc = chain.map(px);
    for (let i = 1; i < pc.length; i++) line(pc[i - 1], pc[i], yellow, true, false);
    pend.forEach((p, i) => { if (onSlice(geom, p)) handle(pc[i], yellow, null, i, true); });
    if (pendingKind === "angle" && pc.length === 3) arc(pc[0], pc[1], pc[2], yellow);
    const text = liveText(pendingKind, chain, spacing, unit, formatLength);
    if (rubber && text) {
      const k = pendingKind === "angle" && pc.length === 3 ? null : pc.length - 2;
      if (k === null) parts.push(labelSvg(pc[1].x, pc[1].y - 14, text, yellow));
      else parts.push(labelSvg((pc[k].x + pc[k + 1].x) / 2, (pc[k].y + pc[k + 1].y) / 2 - 8, text, yellow));
    }
  }
  return { svg: parts.join(""), handles };
}

/** The endpoint (of `handles`) within `tolerance` pixels of (x, y), nearest first, or null. */
export function hitHandle(handles, x, y, tolerance = 10) {
  let best = null, bestD = tolerance;
  for (const h of handles) {
    const d = Math.hypot(h.x - x, h.y - y);
    if (d <= bestD) { best = h; bestD = d; }
  }
  return best;
}

// ------------------------------------------------------------------------------------- 3D: rays

/** Inverse of a column-major 4x4 matrix (doubles), or null when singular. */
export function invert4(m) {
  const a = Array.from(m, Number);
  const inv = new Array(16);
  inv[0] = a[5] * a[10] * a[15] - a[5] * a[11] * a[14] - a[9] * a[6] * a[15] + a[9] * a[7] * a[14] + a[13] * a[6] * a[11] - a[13] * a[7] * a[10];
  inv[4] = -a[4] * a[10] * a[15] + a[4] * a[11] * a[14] + a[8] * a[6] * a[15] - a[8] * a[7] * a[14] - a[12] * a[6] * a[11] + a[12] * a[7] * a[10];
  inv[8] = a[4] * a[9] * a[15] - a[4] * a[11] * a[13] - a[8] * a[5] * a[15] + a[8] * a[7] * a[13] + a[12] * a[5] * a[11] - a[12] * a[7] * a[9];
  inv[12] = -a[4] * a[9] * a[14] + a[4] * a[10] * a[13] + a[8] * a[5] * a[14] - a[8] * a[6] * a[13] - a[12] * a[5] * a[10] + a[12] * a[6] * a[9];
  inv[1] = -a[1] * a[10] * a[15] + a[1] * a[11] * a[14] + a[9] * a[2] * a[15] - a[9] * a[3] * a[14] - a[13] * a[2] * a[11] + a[13] * a[3] * a[10];
  inv[5] = a[0] * a[10] * a[15] - a[0] * a[11] * a[14] - a[8] * a[2] * a[15] + a[8] * a[3] * a[14] + a[12] * a[2] * a[11] - a[12] * a[3] * a[10];
  inv[9] = -a[0] * a[9] * a[15] + a[0] * a[11] * a[13] + a[8] * a[1] * a[15] - a[8] * a[3] * a[13] - a[12] * a[1] * a[11] + a[12] * a[3] * a[9];
  inv[13] = a[0] * a[9] * a[14] - a[0] * a[10] * a[13] - a[8] * a[1] * a[14] + a[8] * a[2] * a[13] + a[12] * a[1] * a[10] - a[12] * a[2] * a[9];
  inv[2] = a[1] * a[6] * a[15] - a[1] * a[7] * a[14] - a[5] * a[2] * a[15] + a[5] * a[3] * a[14] + a[13] * a[2] * a[7] - a[13] * a[3] * a[6];
  inv[6] = -a[0] * a[6] * a[15] + a[0] * a[7] * a[14] + a[4] * a[2] * a[15] - a[4] * a[3] * a[14] - a[12] * a[2] * a[7] + a[12] * a[3] * a[6];
  inv[10] = a[0] * a[5] * a[15] - a[0] * a[7] * a[13] - a[4] * a[1] * a[15] + a[4] * a[3] * a[13] + a[12] * a[1] * a[7] - a[12] * a[3] * a[5];
  inv[14] = -a[0] * a[5] * a[14] + a[0] * a[6] * a[13] + a[4] * a[1] * a[14] - a[4] * a[2] * a[13] - a[12] * a[1] * a[6] + a[12] * a[2] * a[5];
  inv[3] = -a[1] * a[6] * a[11] + a[1] * a[7] * a[10] + a[5] * a[2] * a[11] - a[5] * a[3] * a[10] - a[9] * a[2] * a[7] + a[9] * a[3] * a[6];
  inv[7] = a[0] * a[6] * a[11] - a[0] * a[7] * a[10] - a[4] * a[2] * a[11] + a[4] * a[3] * a[10] + a[8] * a[2] * a[7] - a[8] * a[3] * a[6];
  inv[11] = -a[0] * a[5] * a[11] + a[0] * a[7] * a[9] + a[4] * a[1] * a[11] - a[4] * a[3] * a[9] - a[8] * a[1] * a[7] + a[8] * a[3] * a[5];
  inv[15] = a[0] * a[5] * a[10] - a[0] * a[6] * a[9] - a[4] * a[1] * a[10] + a[4] * a[2] * a[9] + a[8] * a[1] * a[6] - a[8] * a[2] * a[5];
  const det = a[0] * inv[0] + a[1] * inv[4] + a[2] * inv[8] + a[3] * inv[12];
  if (!det) return null;
  return inv.map((v) => v / det);
}

const mulVec = (m, v) => [
  m[0] * v[0] + m[4] * v[1] + m[8] * v[2] + m[12] * v[3], m[1] * v[0] + m[5] * v[1] + m[9] * v[2] + m[13] * v[3],
  m[2] * v[0] + m[6] * v[1] + m[10] * v[2] + m[14] * v[3], m[3] * v[0] + m[7] * v[1] + m[11] * v[2] + m[15] * v[3],
];
const norm3 = (v) => { const l = Math.hypot(...v); return l > 0 ? v.map((x) => x / l) : v; };

/**
 * The ray through pixel (px, py) of a width x height viewport (origin top-left), from the camera's view and
 * projection matrices (column-major, as kiln's camera gives them). `origin` is the camera position when known.
 * As the ray march does (shaders/index.ts): a perspective ray starts at the camera, an orthographic one (`orthographic`
 * true) on its own pixel's unprojection of NDC z = -1, since all its rays are parallel and the camera position would
 * put every pixel's ray through the middle of the view.
 * Returns { origin, dir } in world space, dir a unit vector, or null.
 */
export function pixelRay(view, proj, width, height, px, py, origin = null, orthographic = false) {
  const vp = multiply(proj, view);
  const inv = invert4(vp);
  if (!inv) return null;
  const ndc = [(px / width) * 2 - 1, 1 - (py / height) * 2];
  const at = (z) => { const w = mulVec(inv, [ndc[0], ndc[1], z, 1]); return [w[0] / w[3], w[1] / w[3], w[2] / w[3]]; };
  const near = at(0.2), far = at(0.8);
  const o = orthographic ? at(-1) : origin ?? near;
  return { origin: o, dir: norm3([far[0] - near[0], far[1] - near[1], far[2] - near[2]]) };
}

/** Column-major 4x4 product a * b (doubles). */
export function multiply(a, b) {
  const out = new Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) out[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
  return out;
}

/** World point -> voxel coordinates (the volume is a box centred on the origin with extents `size`). */
export const worldToVoxel = (w, dims, size) => ({ x: (w[0] / size[0] + 0.5) * dims.x, y: (w[1] / size[1] + 0.5) * dims.y, z: (w[2] / size[2] + 0.5) * dims.z });

/** Voxel coordinates -> world point. */
export const voxelToWorld = (p, dims, size) => [(p.x / dims.x - 0.5) * size[0], (p.y / dims.y - 0.5) * size[1], (p.z / dims.z - 0.5) * size[2]];

/** [t0, t1] where a ray is inside the axis-aligned box [min, max], or null. */
export function rayBox(o, d, min, max) {
  let t0 = -Infinity, t1 = Infinity;
  for (let i = 0; i < 3; i++) {
    if (Math.abs(d[i]) < 1e-12) { if (o[i] < min[i] || o[i] > max[i]) return null; continue; }
    let a = (min[i] - o[i]) / d[i], b = (max[i] - o[i]) / d[i];
    if (a > b) [a, b] = [b, a];
    t0 = Math.max(t0, a);
    t1 = Math.min(t1, b);
    if (t0 > t1) return null;
  }
  return t1 < 0 ? null : [Math.max(t0, 0), t1];
}

/**
 * Where the ray first meets one of the three slice planes (`geoms`: their PaneGeometry, through the cursor)
 * inside the volume: the exact way to place a 3D point. Returns { point (voxel coordinates), axis (the pane
 * name), t } or null.
 */
export function pickPlanes(ray, geoms, dims, size) {
  const h = size.map((x) => x / 2);
  const dm = [dims.x, dims.y, dims.z];
  let best = null;
  for (const g of geoms) {
    // the plane in voxel coordinates: sum(nv_k * x_k) = offset, with nv_k = spacing_k * n_k
    const nv = [g.n[0] * g.spacing.x, g.n[1] * g.spacing.y, g.n[2] * g.spacing.z];
    const x0 = ray.origin.map((o, k) => (o / size[k] + 0.5) * dm[k]);
    const dx = ray.dir.map((d, k) => (d / size[k]) * dm[k]);
    const denom = dot3(nv, dx);
    if (Math.abs(denom) < 1e-12) continue;
    const t = (g.offset - dot3(nv, x0)) / denom;
    if (!(t > 0) || (best && t >= best.t)) continue;
    const w = ray.origin.map((o, k) => o + ray.dir[k] * t);
    if ([0, 1, 2].some((k) => Math.abs(w[k]) > h[k])) continue;
    best = { t, w, axis: g.axis };
  }
  if (!best) return null;
  return { point: roundPoint(worldToVoxel(best.w, dims, size)), axis: best.axis, t: best.t };
}

// ------------------------------------------------------------------------- 3D: the coarse volume

const halfCache = new Float32Array(65536);
let halfReady = false;
/** float16 bits -> number (a table: bricks hold millions of them). */
export function halfToFloat(bits) {
  if (!halfReady) {
    for (let i = 0; i < 65536; i++) {
      const s = i & 0x8000 ? -1 : 1, e = (i >> 10) & 0x1f, f = i & 0x3ff;
      halfCache[i] = e === 0 ? s * 2 ** -14 * (f / 1024) : e === 31 ? (f ? NaN : s * Infinity) : s * 2 ** (e - 15) * (1 + f / 1024);
    }
    halfReady = true;
  }
  return halfCache[bits];
}

/** kiln's UINT16_FLOAT16_OFFSET (utils/float16.ts): uint16 data on an r16float atlas is stored as float16(value - this). */
export const UINT16_FLOAT16_OFFSET = 2048;

/**
 * How a stored voxel becomes the density 0..1 the renderer works with, by the kind of brick it comes in:
 *  - Uint8Array (r8unorm): /255;
 *  - Uint16Array of 16-bit integer data on r16unorm: a fraction of 65535;
 *  - Uint16Array of 16-bit integer data on r16float (`f16`: the GPU has no texture-formats-tier1, kiln's
 *    renderer.texelScale is then 65535): float16 bits of value - UINT16_FLOAT16_OFFSET, so (half + offset) / 65535.
 *    Read as a fraction of 65535 instead, 0 (the air) comes out as 0.9 and every face of the box looks solid;
 *  - Uint16Array of float data (r16float: float16 bits) and Float32Array: the value, which the renderer scales to 0..1 over
 *    the data range ((v - floatMin) / (floatMax - floatMin)), so this does too: `dataRange` is the renderer's floatMin/floatMax.
 * @param {ArrayBufferView} src  a brick's data
 * @param {{dtype?: string, dataRange?: number[], f16?: boolean}} [o]  the volume's data type (as in volume.json), range, and
 *   whether 16-bit integer data is stored as float16
 */
export function brickDecoder(src, { dtype, dataRange, f16 = false } = {}) {
  if (src instanceof Uint8Array) return (v) => v / 255;
  if (src instanceof Uint16Array && dtype === "uint16") {
    return f16 ? (v) => clamp((halfToFloat(v) + UINT16_FLOAT16_OFFSET) / 65535, 0, 1) : (v) => v / 65535;
  }
  const lo = Number(dataRange?.[0]), hi = Number(dataRange?.[1]);
  const scale = hi > lo ? (v) => clamp((v - lo) / (hi - lo), 0, 1) : (v) => v;
  return src instanceof Uint16Array ? (v) => scale(halfToFloat(v)) : scale;
}

/** A coarse level of the volume in memory (values 0..1 as the renderer sees them), for placing 3D points. */
export class CoarseVolume {
  /** @param {{dims: {x,y,z}, data: Float32Array, lod: number, factor: {x,y,z}}} o  factor: voxels of the finest level per voxel here */
  constructor({ dims, data, lod = 0, factor = { x: 1, y: 1, z: 1 } }) {
    this.dims = dims;
    this.data = data;
    this.lod = lod;
    this.factor = factor;
  }

  /** Trilinear sample at normalised coordinates (0..1 across the volume); values outside are 0. */
  sample(nx, ny, nz) {
    const { x: X, y: Y, z: Z } = this.dims;
    const fx = nx * X - 0.5, fy = ny * Y - 0.5, fz = nz * Z - 0.5;
    const x0 = Math.floor(fx), y0 = Math.floor(fy), z0 = Math.floor(fz);
    const tx = fx - x0, ty = fy - y0, tz = fz - z0;
    const at = (x, y, z) => (x < 0 || y < 0 || z < 0 || x >= X || y >= Y || z >= Z ? 0 : this.data[(z * Y + y) * X + x]);
    const c00 = at(x0, y0, z0) * (1 - tx) + at(x0 + 1, y0, z0) * tx;
    const c10 = at(x0, y0 + 1, z0) * (1 - tx) + at(x0 + 1, y0 + 1, z0) * tx;
    const c01 = at(x0, y0, z0 + 1) * (1 - tx) + at(x0 + 1, y0, z0 + 1) * tx;
    const c11 = at(x0, y0 + 1, z0 + 1) * (1 - tx) + at(x0 + 1, y0 + 1, z0 + 1) * tx;
    return (c00 * (1 - ty) + c10 * ty) * (1 - tz) + (c01 * (1 - ty) + c11 * ty) * tz;
  }

  /** The accuracy of a point picked here, in voxels of the finest level (half a coarse voxel). */
  get accuracy() { return Math.max(this.factor.x, this.factor.y, this.factor.z) / 2; }
}

/** The coarsest-first choice of a level: the finest whose voxel count fits `maxVoxels` (else the coarsest). */
export function chooseLevel(levels, maxVoxels) {
  let pick = levels[levels.length - 1];
  for (const l of [...levels].sort((a, b) => a.lod - b.lod)) {
    if (l.dimensions[0] * l.dimensions[1] * l.dimensions[2] <= maxVoxels) { pick = l; break; }
  }
  return pick;
}

/**
 * Builds a CoarseVolume from a kiln DataProvider: loads every brick of one coarse level (a few dozen bricks, about
 * as much data as a small image) and copies their cores into one array.
 * @param {object} provider  kiln's DataProvider (getMetadata, loadBrick)
 * @param {{maxVoxels?: number, signal?: AbortSignal, onProgress?: (done: number, total: number) => void, concurrency?: number, dtype?: string, dataRange?: number[], f16?: boolean}} [o]
 *   dtype / dataRange / f16: the volume's data type, for float data the range the renderer uses, and whether 16-bit
 *   integer data is stored as float16 (see brickDecoder)
 */
export async function loadCoarseVolume(provider, { maxVoxels = 8_000_000, signal, onProgress, concurrency = 4, dtype, dataRange, f16 = false } = {}) {
  const meta = provider.getMetadata();
  const level = chooseLevel(meta.levels, maxVoxels);
  const [X, Y, Z] = level.dimensions;
  const grid = level.brickGrid ?? provider.getBrickGrid(level.lod);
  const B = meta.brickSize, P = meta.physicalBrickSize, ghost = Math.floor((P - B) / 2);
  const data = new Float32Array(X * Y * Z);
  const jobs = [];
  for (let bz = 0; bz < grid[2]; bz++) for (let by = 0; by < grid[1]; by++) for (let bx = 0; bx < grid[0]; bx++) jobs.push([bx, by, bz]);
  let done = 0, next = 0;
  const seen = { bricks: jobs.length, empty: 0, types: new Set(), lengths: new Set(), rawMin: Infinity, rawMax: -Infinity }; // (for the console)
  const worker = async () => {
    while (next < jobs.length) {
      if (signal?.aborted) throw Object.assign(new Error(tr("Cancelled")), { cancelled: true });
      const [bx, by, bz] = jobs[next++];
      const res = await provider.loadBrick(level.lod, bx, by, bz, 0, signal);
      if (res?.data) {
        const src = res.data;
        const toFloat = brickDecoder(src, { dtype, dataRange, f16 });
        seen.types.add(src.constructor.name);
        seen.lengths.add(src.length);
        const x0 = bx * B, y0 = by * B, z0 = bz * B;
        const nx = Math.min(B, X - x0), ny = Math.min(B, Y - y0), nz = Math.min(B, Z - z0);
        for (let z = 0; z < nz; z++) for (let y = 0; y < ny; y++) {
          let s = ((z + ghost) * P + (y + ghost)) * P + ghost;
          let d = ((z0 + z) * Y + (y0 + y)) * X + x0;
          for (let x = 0; x < nx; x++, s++, d++) { const q = src[s]; data[d] = toFloat(q); if (q < seen.rawMin) seen.rawMin = q; if (q > seen.rawMax) seen.rawMax = q; }
        }
      } else seen.empty++;
      onProgress?.(++done, jobs.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
  const full = meta.dimensions;
  const vol = new CoarseVolume({ dims: { x: X, y: Y, z: Z }, data, lod: level.lod, factor: { x: full[0] / X, y: full[1] / Y, z: full[2] / Z } });
  return Object.assign(vol, { source: "bricks", dataRange: dataRange ? [Number(dataRange[0]), Number(dataRange[1])] : null, f16 });
}

const PLANE_KINDS = { uint8: [Uint8Array, 255], uint16: [Uint16Array, 65535] }; // dtype -> [array type, the value that is 1]

/**
 * The same coarse volume, but from the server: one z plane per request of the chosen level (/slices/<token>/xy/<z>?level=),
 * as raw samples in the volume's own data type. These are the numbers the histogram and the slice views are made of, so
 * the values are on the scale of the transfer function axis (8-bit: /255, 16-bit: /65535) whatever the 3D viewer's
 * bricks hold. Throws when the server's planes are not what was expected (the caller can fall back to kiln's bricks).
 * @param {{baseUrl: string, levels: object[], maxVoxels?: number, signal?: AbortSignal, onProgress?: Function, concurrency?: number, fetchFn?: Function, fullDims: number[]}} o
 *   baseUrl: ".../slices/<token>/"; levels: the volume's levels ({lod, dimensions}); fullDims: the finest level's dimensions
 */
export async function loadCoarseVolumeFromPlanes({ baseUrl, levels, fullDims, maxVoxels = 8_000_000, signal, onProgress, concurrency = 6, fetchFn = (...a) => fetch(...a) }) {
  const level = chooseLevel(levels, maxVoxels);
  const [X, Y, Z] = level.dimensions;
  const data = new Float32Array(X * Y * Z);
  let next = 0, done = 0, rawMin = Infinity, rawMax = -Infinity, dtype = null;
  const worker = async () => {
    while (next < Z) {
      if (signal?.aborted) throw Object.assign(new Error(tr("Cancelled")), { cancelled: true });
      const z = next++;
      const res = await fetchFn(`${baseUrl}xy/${z}?level=${level.lod}`, { signal });
      if (!res.ok) throw new Error(`plane ${z} of level ${level.lod}: HTTP ${res.status}`);
      dtype = res.headers.get("X-Plane-Dtype");
      const kind = PLANE_KINDS[dtype];
      if (!kind) throw new Error(tr("planes of {dtype} data are not supported here", { dtype }));
      const w = Number(res.headers.get("X-Plane-Width")), h = Number(res.headers.get("X-Plane-Height"));
      if (w !== X || h !== Y) throw new Error(`plane ${z} is ${w}x${h}, expected ${X}x${Y}`);
      const src = new kind[0](await res.arrayBuffer());
      if (src.length !== X * Y) throw new Error(`plane ${z} has ${src.length} samples, expected ${X * Y}`);
      const base = z * X * Y;
      for (let i = 0; i < src.length; i++) {
        const q = src[i];
        data[base + i] = q / kind[1];
        if (q < rawMin) rawMin = q;
        if (q > rawMax) rawMax = q;
      }
      onProgress?.(++done, Z);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, Z) }, worker));
  return Object.assign(new CoarseVolume({ dims: { x: X, y: Y, z: Z }, data, lod: level.lod, factor: { x: fullDims[0] / X, y: fullDims[1] / Y, z: fullDims[2] / Z } }), { source: "planes" });
}

const interp = (points, x) => {
  if (x <= points[0].x) return points[0].y;
  const last = points[points.length - 1];
  if (x >= last.x) return last.y;
  let i = 0;
  while (points[i + 1].x < x) i++;
  const span = points[i + 1].x - points[i].x;
  return span > 0 ? points[i].y + ((points[i + 1].y - points[i].y) * (x - points[i].x)) / span : points[i + 1].y;
};

/** The opacity curve alone (window, then the ramp), 0..1, before the density scale. */
export function opacityCurve(value, { windowCenter = 0.5, windowWidth = 1, points }) {
  const x = clamp((value - (windowCenter - windowWidth / 2)) / Math.max(windowWidth, 1e-6), 0, 1);
  return points?.length ? interp([...points].sort((a, b) => a.x - b.x), x) : x;
}

const TF_SIZE = 256; // kiln's TransferFunction texture: 256 texels of rgba8unorm

/**
 * The opacity the renderer reads at a windowed value: kiln writes floor(curve(i / 255) * 255) / 255 into texel i of a
 * 256-texel texture (TransferFunction.updateTexture) and the shader samples it with linear filtering. Opacities under
 * 1/255 are 0 there: a faint ramp that the curve itself would count can be invisible on screen.
 * Returns a function windowed (0..1) -> opacity.
 */
export function tfOpacitySampler(points) {
  const pts = points?.length ? [...points].sort((a, b) => a.x - b.x) : null;
  const table = new Float32Array(TF_SIZE);
  for (let i = 0; i < TF_SIZE; i++) {
    const t = i / (TF_SIZE - 1);
    table[i] = Math.floor(clamp(pts ? interp(pts, t) : t, 0, 1) * 255) / 255;
  }
  return (w) => {
    const u = clamp(w * TF_SIZE - 0.5, 0, TF_SIZE - 1); // texel centres at (i + 0.5) / 256, clamped at the ends
    const i = Math.floor(u), f = u - i;
    return i >= TF_SIZE - 1 ? table[TF_SIZE - 1] : table[i] * (1 - f) + table[i + 1] * f;
  };
}

// Volume rendering as kiln-render does it (src/shaders/dvr.wgsl, rayMarchDVR): front to back, every sample adds
//   alpha = 1 - exp(-opacity * densityScale * maxDim / 2 * step)      (step in world units, maxDim = the longest side of the
// finest level in voxels) to what the ray has so far, where opacity is the transfer function's at the windowed value (0 at
// or below 0.01), lowered by the boundary emphasis when that is on: opacity *= mix(1, edge, gradientOpacity),
// edge = 1 - 2^(-|slope| * 6 / windowWidth), the slope in density per finest voxel. A ray is taken to have reached what the
// view shows where the accumulated alpha gets to DVR_ACCUMULATED: half of the pixel's colour is made of what lies in front.
// (Looking at single samples instead always found the face of the box when every voxel is above the opacity ramp.)
export const DVR_ACCUMULATED = 0.5;
export const EDGE_GAIN = 6; // as in dvr.wgsl

/**
 * Where a ray first meets what the 3D view shows, using the coarse volume. `mode` is the render mode:
 *  - "iso": the first crossing of `isoValue` (a surface),
 *  - "mip": the brightest point along the ray,
 *  - anything else (volume rendering): where the alpha composited along the ray reaches DVR_ACCUMULATED (see above).
 * The ray is in world space; `size` are the box extents, `clip` the clipping box ({min, max}, fractions 0..1)
 * outside which nothing is shown; `removed(worldPoint)` tells whether a crop shape removes a position (it counts as
 * empty). Returns { point (voxel coordinates in `dims`), value, accuracy (voxels) } or null.
 */
export function pickVolume(vol, ray, size, dims, { mode = "dvr", isoValue = 0.5, tf = {}, clip = null, removed = null, trace = null } = {}) {
  const half = size.map((s) => s / 2);
  const span = rayBox(ray.origin, ray.dir, half.map((h) => -h), half);
  if (!span) return null;
  let [t0, t1] = span;
  const lo = clip?.min ?? [0, 0, 0], hi = clip?.max ?? [1, 1, 1];
  const cb = rayBox(ray.origin, ray.dir, [0, 1, 2].map((i) => (lo[i] - 0.5) * size[i]), [0, 1, 2].map((i) => (hi[i] - 0.5) * size[i]));
  if (!cb) return null;
  t0 = Math.max(t0, cb[0]);
  t1 = Math.min(t1, cb[1]);
  if (t0 >= t1) return null;
  // steps of at most half a coarse voxel along the dominant axis
  const dn = [ray.dir[0] / size[0], ray.dir[1] / size[1], ray.dir[2] / size[2]];
  const dt = 0.5 / Math.max(Math.abs(dn[0]) * vol.dims.x, Math.abs(dn[1]) * vol.dims.y, Math.abs(dn[2]) * vol.dims.z, 1e-9);
  const at = (t) => [0, 1, 2].map((i) => (ray.origin[i] + ray.dir[i] * t) / size[i] + 0.5);
  const world = (t) => [0, 1, 2].map((i) => ray.origin[i] + ray.dir[i] * t);
  const isRemoved = (t) => !!removed && removed(world(t));
  // (a texture holds its edge value out to the border of the box; the zero beyond the data must not halve it there)
  const edge = [0, 1, 2].map((i) => 0.5 / [vol.dims.x, vol.dims.y, vol.dims.z][i]);
  const clampN = (n) => n.map((c, i) => clamp(c, edge[i], 1 - edge[i]));
  const val = (t) => {
    if (isRemoved(t)) return 0;
    const n = clampN(at(t));
    return vol.sample(n[0], n[1], n[2]);
  };
  // The window, as the shaders apply it (applyWindow): the value of the data as shown, 0..1
  const win = (v) => clamp((v - ((tf.windowCenter ?? 0.5) - (tf.windowWidth ?? 1) / 2)) / Math.max(tf.windowWidth ?? 1, 0.001), 0, 1); // (as applyWindow)
  const result = (t, value) => {
    const n = at(t);
    return { point: roundPoint({ x: n[0] * dims.x, y: n[1] * dims.y, z: n[2] * dims.z }), value, accuracy: vol.accuracy, t };
  };
  let prevT = t0, prevV = val(t0);
  if (trace) Object.assign(trace, { t0, t1, dt, startValue: prevV, startPoint: at(t0), endValue: val(t1) }); // (for the console: where the ray enters and what is there)
  if (mode === "mip") {
    let bestT = t0, bestV = prevV;
    for (let t = t0 + dt; t <= t1; t += dt) { const v = val(t); if (v > bestV) { bestV = v; bestT = t; } }
    // (mip.wgsl: the brightest sample of the ray, shown in the colour of its windowed value; below the window there is nothing to show)
    return win(bestV) > 0.01 ? result(bestT, bestV) : null;
  }
  if (mode !== "iso") {
    const perLength = Math.max(tf.densityScale ?? 1, 0) * Math.max(dims.x, dims.y, dims.z) / 2; // 1 / (world length that lets 1/e through)
    const gradOpacity = tf.gradientOpacity ?? 0;
    const edgeGain = EDGE_GAIN / Math.max(tf.windowWidth ?? 1, 0.001);
    const tfOpacity = tfOpacitySampler(tf.points);
    const opacityAt = (t, v) => {
      const w = win(v);
      if (w <= 0.01) return 0; // dvr.wgsl: windowed > 0.01
      let o = tfOpacity(w);
      if (gradOpacity > 0 && o > 0) {
        // (central differences, the edge voxels held at the border: the box face is not an edge of the data)
        const n = at(t), e = [1 / vol.dims.x, 1 / vol.dims.y, 1 / vol.dims.z], f = vol.factor;
        const c = (k, d) => clamp(n[k] + d * e[k], 0.5 * e[k], 1 - 0.5 * e[k]);
        const g = Math.hypot(
          (vol.sample(c(0, 1), n[1], n[2]) - vol.sample(c(0, -1), n[1], n[2])) / 2 / f.x,
          (vol.sample(n[0], c(1, 1), n[2]) - vol.sample(n[0], c(1, -1), n[2])) / 2 / f.y,
          (vol.sample(n[0], n[1], c(2, 1)) - vol.sample(n[0], n[1], c(2, -1))) / 2 / f.z);
        o *= 1 - gradOpacity + gradOpacity * (1 - Math.pow(2, -g * edgeGain));
      }
      return o;
    };
    let acc = 0, lastT = t0;
    for (let t = t0; t <= t1 + dt; t += dt) {
      const tt = Math.min(t, t1);
      const v = tt === t0 ? prevV : val(tt);
      acc += (1 - acc) * (1 - Math.exp(-opacityAt(tt, v) * perLength * (tt - lastT)));
      lastT = tt;
      if (acc >= DVR_ACCUMULATED) {
        // the camera inside the volume: the "hit" would be right at the camera, a point on the viewport plane
        if (t0 === 0 && tt - t0 < 2 * dt + 1e-12) { if (trace) trace.insideAtCamera = true; return null; }
        return result(tt, v);
      }
      if (tt >= t1) break;
    }
    return null;
  }
  // iso.wgsl: the renderer compares the iso value with the windowed density; a crossing (from below the level to above it)
  // is a surface only where the gradient is not flat (|gradient| >= 0.001 of the range per voxel: a volume of one value has
  // no surface), except where a crop shape cuts the material, which shows its cut face as the surface.
  const f = (v) => win(v) - isoValue; // crosses zero at the surface
  const strongGradient = (t) => {
    const n = clampN(at(t)), e = [1 / vol.dims.x, 1 / vol.dims.y, 1 / vol.dims.z];
    const c = (k, d) => clamp(n[k] + d * e[k], edge[k], 1 - edge[k]);
    return Math.hypot(
      (vol.sample(c(0, 1), n[1], n[2]) - vol.sample(c(0, -1), n[1], n[2])) / 2,
      (vol.sample(n[0], c(1, 1), n[2]) - vol.sample(n[0], c(1, -1), n[2])) / 2,
      (vol.sample(n[0], n[1], c(2, 1)) - vol.sample(n[0], n[1], c(2, -1))) / 2) >= 0.001;
  };
  if (f(prevV) >= 0) {
    // Already above the surface level at the start. Entering through a face of the box, that face is what the view shows:
    // a hit. With the camera inside the volume (t0 = 0) the "hit" would be the camera itself, a point on the viewport plane.
    if (t0 > 0 && (isRemoved(t0) || strongGradient(t0))) return result(t0, prevV);
    if (t0 === 0) {
      if (trace) trace.insideAtCamera = true;
      return null;
    }
  }
  for (let t = t0 + dt; t <= t1 + dt; t += dt) {
    const tt = Math.min(t, t1);
    const v = val(tt);
    if (f(prevV) < 0 && f(v) >= 0) {
      const f0 = f(prevV), f1 = f(v);
      const s = f1 === f0 ? 1 : clamp(-f0 / (f1 - f0), 0, 1);
      const th = prevT + (tt - prevT) * s;
      if (isRemoved(prevT) || strongGradient(th)) return result(th, val(th));
    }
    prevT = tt;
    prevV = v;
    if (tt >= t1) break;
  }
  return null;
}

/** Moves a point so that it stays at the same depth along a new ray (dragging a 3D endpoint): the plane through it facing the camera. */
export function repositionAtDepth(point, ray, cameraDir, dims, size) {
  const w = voxelToWorld(point, dims, size);
  const denom = ray.dir[0] * cameraDir[0] + ray.dir[1] * cameraDir[1] + ray.dir[2] * cameraDir[2];
  if (Math.abs(denom) < 1e-9) return null;
  const t = ((w[0] - ray.origin[0]) * cameraDir[0] + (w[1] - ray.origin[1]) * cameraDir[1] + (w[2] - ray.origin[2]) * cameraDir[2]) / denom;
  if (!(t > 0)) return null;
  const nw = ray.origin.map((o, k) => o + ray.dir[k] * t);
  const p = worldToVoxel(nw, dims, size);
  const c = (v, n) => clamp(v, 0, n);
  return roundPoint({ x: c(p.x, dims.x), y: c(p.y, dims.y), z: c(p.z, dims.z) });
}
