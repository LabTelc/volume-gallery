// Named 3D regions of a volume (Tools > Measure & regions; the server's side is backend/app/routers/regions.py): their shapes, how
// a slice cuts them, how a drag in a pane makes or changes one, their wireframe for the 3D view and their CSV. Pure code,
// no DOM: unit-tested.
//
// A region's shape is in voxel coordinates of level 0 (voxel i covers [i, i + 1), its centre is i + 0.5):
//   { center: [cx, cy, cz], half: [rx, ry, rz], axis?: "x" | "y" | "z", rotation?: [w, x, y, z] }
// kind "box", "ellipsoid" (a sphere: equal physical radii) or "cylinder" (along `axis`; `half` along it is half its length,
// the other two are the radii of its cross-section). A voxel is inside when its centre is; flat faces include their lower
// side only (helpers/region_stats.py), the same rule as here. A shape may be turned: `rotation` (a unit quaternion) takes its
// own axes (those of `half` and `axis`) to the volume's about its centre, in physical space (with the voxel size `sp`):
// its own axis j is half[j] voxels of the volume's axis j long. The cut of a turned shape is found by sampling (a polygon).
//
// An imported region (kind "mask") is a mask from a file: { level, bbox, label, source }, drawn from the server's slices.
//
// The pores of an analysis (kind "pores", pores.js) are one region, drawn as an imported one: { level, hi, ..., bbox }.
//
// A grown region (kind "grown", region-grow.js) is the voxels of one slice connected to a clicked voxel and in a range of
// values: { seed: [x, y, z], plane: "xy" | "xz" | "yz", lo, hi, connectivity: 4 | 8, bbox: [[x0, x1], [y0, y1], [z0, z1]] }
// (bbox from the server). Its voxels come from the server (a mask); here it is the box `boxSpec` makes of its bbox.
//
// A slice region (kind "rectangle", "ellipse" or "polygon") is drawn on one slice of a pane and reaches through `thickness`
// slices centred on it: { plane: "xy" | "xz" | "yz", index (the slice, along the plane's normal), thickness, points: [[u, v],
// ...] } in the plane's two axes (PLANE_KEYS): a rectangle's or an ellipse's two opposite corners (the ellipse is the one in
// that rectangle), a polygon's corners. Which voxels are inside: helpers/region_voxels.SliceVoxels (roi.js's rule).

import { tn, tr } from "../i18n.js";
import { formatLength } from "./measure.js";
import { PLANE_KEYS } from "./roi.js";
import { csvCells, csvHeader, regionCsvKeys, statsSummary } from "./stats-catalogue.js";

export const REGION_KINDS = ["box", "ellipsoid", "cylinder"];
export const SLICE_KINDS = ["rectangle", "ellipse", "polygon"];
export const isSlice = (kind) => SLICE_KINDS.includes(kind);
export const KIND_LABELS = { box: tr("Box"), ellipsoid: tr("Ellipsoid"), cylinder: tr("Cylinder"), grown: tr("Grown"), mask: tr("Imported"), pores: tr("Pores"), rectangle: tr("Rectangle"), ellipse: tr("Ellipse"), polygon: tr("Polygon") };
/** What a region is called in lists: its kind, a grown one as grown on its slice or in 3D. */
export const kindLabel = (r) => (r.kind === "grown" ? (r.spec?.mode === "3d" ? tr("Grown in 3D") : tr("Grown on slice")) : KIND_LABELS[r.kind] ?? r.kind);
/** The tools of the panel: what a drag in a pane makes. */
export const DRAW_TOOLS = { box: "box", sphere: "ellipsoid", cylinder: "cylinder", rectangle: "rectangle", ellipse: "ellipse" };   // (polygon: click by click)
export const MAX_THICKNESS = 201;
export const MAX_POLYGON_POINTS = 32;
export const AXES = ["x", "y", "z"];
export const MIN_HALF = 0.5;
export const COLORS = ["#ffb020", "#4cc9f0", "#f72585", "#7bd389", "#b388ff", "#ff6b6b", "#ffd166", "#06d6a0"];
/** Regions whose bounding box holds at most this many voxels get their statistics as soon as they are made or changed. */
export const AUTO_STATS_VOXELS = 8_000_000;

const ix = { x: 0, y: 1, z: 2 };
const r3 = (v) => Math.round(v * 1000) / 1000;
const r2 = (v) => Math.round(v * 100) / 100 + 0;

// ------------------------------------------------------------------------------------------------ slice regions

/** The slices [n0, n1) (level 0, along the plane's normal) a slice region reaches through (not cut to the volume). */
export function sliceRange(spec) {
  const n0 = spec.index - Math.floor((spec.thickness - 1) / 2);
  return [n0, n0 + spec.thickness];
}

/** A slice region's bounds in its plane: [u0, u1, v0, v1]. */
export function sliceBounds(spec) {
  const us = spec.points.map((p) => p[0]), vs = spec.points.map((p) => p[1]);
  return [Math.min(...us), Math.max(...us), Math.min(...vs), Math.max(...vs)];
}

/** As the server stores it: points to 1/100 of a voxel, a whole slice, 1..MAX_THICKNESS slices (a rectangle and an ellipse
 * keep their two corners as lowest and highest). */
export function cleanSlice(spec, kind) {
  let pts = spec.points.map(([u, v]) => [r2(u), r2(v)]);
  if (kind !== "polygon") {
    const [u0, u1, v0, v1] = sliceBounds({ points: pts });
    pts = [[u0, v0], [u1, v1]];
  }
  return { plane: spec.plane, index: Math.floor(spec.index), thickness: Math.min(MAX_THICKNESS, Math.max(1, Math.round(spec.thickness || 1))), points: pts };
}

/** The outline of a slice region in its plane: [[u, v], ...] (an ellipse as `segments` points). */
export function sliceOutline(kind, spec, segments = 72) {
  if (kind === "polygon") return spec.points.map((p) => [...p]);
  const [u0, u1, v0, v1] = sliceBounds(spec);
  if (kind === "rectangle") return [[u0, v0], [u1, v0], [u1, v1], [u0, v1]];
  const cu = (u0 + u1) / 2, cv = (v0 + v1) / 2, ru = (u1 - u0) / 2, rv = (v1 - v0) / 2;
  const out = [];
  for (let i = 0; i < segments; i++) { const w = (2 * Math.PI * i) / segments; out.push([cu + ru * Math.cos(w), cv + rv * Math.sin(w)]); }
  return out;
}

/** Where the line `a` = `t` (`a` 0: the plane's u, 1: its v) crosses the slice region: intervals [w0, w1] along the other axis. */
export function sliceLine(kind, spec, a, t) {
  const [u0, u1, v0, v1] = sliceBounds(spec);
  const [lo, hi] = a === 0 ? [u0, u1] : [v0, v1];
  const [wlo, whi] = a === 0 ? [v0, v1] : [u0, u1];
  if (kind === "rectangle") return t >= lo && t < hi ? [[wlo, whi]] : [];
  if (kind === "ellipse") {
    const c = (lo + hi) / 2, r = (hi - lo) / 2, cw = (wlo + whi) / 2, rw = (whi - wlo) / 2;
    const k = 1 - ((t - c) / r) ** 2;
    return k >= 0 ? [[cw - rw * Math.sqrt(k), cw + rw * Math.sqrt(k)]] : [];
  }
  const pts = spec.points, xs = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], q = pts[(i + 1) % pts.length];
    const pa = p[a], qa = q[a];
    if ((pa <= t && t < qa) || (qa <= t && t < pa)) xs.push(p[1 - a] + ((t - pa) / (qa - pa)) * (q[1 - a] - p[1 - a]));
  }
  xs.sort((m, n) => m - n);
  const out = [];
  for (let k = 0; k + 1 < xs.length; k += 2) out.push([xs[k], xs[k + 1]]);
  return out;
}

/**
 * The cut of a slice region through the slice `t` of pane `axis`: its outline on its own pane (when the slice is within its
 * thickness), bands across the others (where the pane's slice crosses it, through its thickness). [{type, cu, cv, hu, hv,
 * pts?}] in the pane's (u, v); empty when the slice misses it.
 */
export function sliceSections(kind, spec, axis, t) {
  const [n0, n1] = sliceRange(spec);
  const own = PLANE_KEYS[spec.plane], pane = PLANE_KEYS[axis];
  const [u0, u1, v0, v1] = sliceBounds(spec);
  const box = { cu: (u0 + u1) / 2, cv: (v0 + v1) / 2, hu: (u1 - u0) / 2, hv: (v1 - v0) / 2 };
  if (axis === spec.plane) {
    if (t < n0 || t >= n1) return [];
    if (kind === "rectangle") return [{ type: "rect", ...box }];
    if (kind === "ellipse") return [{ type: "ellipse", ...box }];
    return [{ type: "poly", pts: spec.points.map((p) => [...p]), ...box }];
  }
  // across: this pane's normal is one of the region's in-plane axes
  const a = pane.n === own.u ? 0 : 1;
  const along = a === 0 ? own.v : own.u;        // (the other in-plane axis: the band's length)
  return sliceLine(kind, spec, a, t).map(([w0, w1]) => {
    const c = { [along]: [(w0 + w1) / 2, (w1 - w0) / 2], [own.n]: [(n0 + n1) / 2, (n1 - n0) / 2] };
    return { type: "rect", cu: c[pane.u][0], hu: c[pane.u][1], cv: c[pane.v][0], hv: c[pane.v][1] };
  });
}

/** A new slice region from a drag on pane `axis` from `a` to `b` (voxel points), or null when it is too small. */
function sliceFromDrag(kind, axis, a, b) {
  const k = PLANE_KEYS[axis];
  if (Math.abs(b[k.u] - a[k.u]) < 2 * MIN_HALF || Math.abs(b[k.v] - a[k.v]) < 2 * MIN_HALF) return null;
  return { kind, spec: cleanSlice({ plane: axis, index: Math.floor(a[k.n]), thickness: 1, points: [[a[k.u], a[k.v]], [b[k.u], b[k.v]]] }, kind) };
}

/** A slice region of a link or saved view (roi.js: {kind: "rect" | "ellipse" | "polygon", plane, pts, thickness, name}) as a
 * region to save: {name, kind, spec}. */
export function regionFromRoi(roi) {
  const k = PLANE_KEYS[roi.plane];
  const kind = roi.kind === "rect" ? "rectangle" : roi.kind;
  const spec = cleanSlice({ plane: roi.plane, index: Math.floor(roi.pts[0][k.n]), thickness: roi.thickness ?? 1, points: roi.pts.map((p) => [p[k.u], p[k.v]]) }, kind);
  return { name: roi.name, kind, spec };
}

/** Whether two slice regions are the same shape (a link's region saved before is not saved again). */
export const sameSlice = (a, b) => a.kind === b.kind && isSlice(a.kind) && a.spec.plane === b.spec.plane && a.spec.index === b.spec.index &&
  a.spec.thickness === b.spec.thickness && JSON.stringify(a.spec.points) === JSON.stringify(b.spec.points);

/** A polygon from its corners clicked on pane `axis` (voxel points, on one slice). */
export function polygonFrom(axis, pts) {
  const k = PLANE_KEYS[axis];
  return { kind: "polygon", spec: cleanSlice({ plane: axis, index: Math.floor(pts[0][k.n]), thickness: 1, points: pts.slice(0, MAX_POLYGON_POINTS).map((p) => [p[k.u], p[k.v]]) }, "polygon") };
}

/** A polygon with corner `i` put at (u, v). */
export function withPoint(spec, i, u, v) {
  return cleanSlice({ ...spec, points: spec.points.map((p, j) => (j === i ? [u, v] : p)) }, "polygon");
}

function sliceWithFace(spec, kind, a, side, value) {
  const k = PLANE_KEYS[spec.plane];
  if (a === k.n) {   // the thickness: one end moves, the other stays
    let [n0, n1] = sliceRange(spec);
    if (side < 0) n0 = Math.min(Math.round(value), n1 - 1); else n1 = Math.max(Math.round(value), n0 + 1);
    const thickness = Math.min(MAX_THICKNESS, n1 - n0);
    if (side < 0) n0 = n1 - thickness;
    return cleanSlice({ ...spec, index: n0 + Math.floor((thickness - 1) / 2), thickness }, kind);
  }
  // in the plane: the region stretched between the other side and the new one (a polygon's corners with it)
  const j = a === k.u ? 0 : 1;
  const [u0, u1, v0, v1] = sliceBounds(spec);
  const [lo, hi] = j === 0 ? [u0, u1] : [v0, v1];
  const nlo = side < 0 ? Math.min(value, hi - 2 * MIN_HALF) : lo, nhi = side > 0 ? Math.max(value, lo + 2 * MIN_HALF) : hi;
  const f = (x) => nlo + ((x - lo) / (hi - lo || 1)) * (nhi - nlo);
  return cleanSlice({ ...spec, points: spec.points.map((p) => (j === 0 ? [f(p[0]), p[1]] : [p[0], f(p[1])])) }, kind);
}

/** The box a region fills: its own shape, or a grown region's bounding box (a layer one voxel thick, around the seed when the
 * server has not said yet). */
export function boxSpec(kind, spec) {
  if (kind === "mask" || kind === "pores") return bboxSpec(spec.bbox ?? [[0, 0], [0, 0], [0, 0]]);   // (pores not found yet: nothing)
  if (isSlice(kind)) {
    const k = PLANE_KEYS[spec.plane], [u0, u1, v0, v1] = sliceBounds(spec), [n0, n1] = sliceRange(spec);
    const b = { [k.u]: [u0, u1], [k.v]: [v0, v1], [k.n]: [n0, n1] };
    return bboxSpec(AXES.map((a) => b[a]));
  }
  if (kind !== "grown") return spec;
  const b = spec.bbox ?? spec.seed.map((s) => [Math.floor(s), Math.floor(s) + 1]);
  return { center: b.map(([a, c]) => (a + c) / 2), half: b.map(([a, c]) => (c - a) / 2) };
}

const bboxSpec = (b) => ({ center: b.map(([a, c]) => (a + c) / 2), half: b.map(([a, c]) => (c - a) / 2) });

/** A copy of the shape, numbers rounded as the server stores them. */
export function cleanShape(spec, kind) {
  if (isSlice(kind)) return cleanSlice(spec, kind);
  const out = { center: spec.center.map(r3), half: spec.half.map((h) => r3(Math.max(MIN_HALF, h))) };
  if (kind === "cylinder") out.axis = AXES.includes(spec.axis) ? spec.axis : "z";
  const q = cleanRotation(spec.rotation);
  if (q) out.rotation = q;
  return out;
}

// ------------------------------------------------------------------------------------------------ turning

/** R (rows) of a quaternion [w, x, y, z]: volume = R shape. Null for none. */
export function quatMatrix(q) {
  if (!q) return null;
  let [w, x, y, z] = q;
  const n = Math.hypot(w, x, y, z);
  if (!n) return null;
  w /= n; x /= n; y /= n; z /= n;
  return [
    [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
    [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
    [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)],
  ];
}

/** a then b... the product a b (b turns first). */
export function quatMul(a, b) {
  const [aw, ax, ay, az] = a, [bw, bx, by, bz] = b;
  return [aw * bw - ax * bx - ay * by - az * bz, aw * bx + ax * bw + ay * bz - az * by,
    aw * by - ax * bz + ay * bw + az * bx, aw * bz + ax * by - ay * bx + az * bw];
}

/** A turn by `rad` about the volume's axis `a` (0, 1, 2). */
export function quatAxis(a, rad) {
  const q = [Math.cos(rad / 2), 0, 0, 0];
  q[1 + a] = Math.sin(rad / 2);
  return q;
}

/** As the server stores it: unit length, its first component that is not 0 positive, rounded; null for (almost) no turn. */
export function cleanRotation(q) {
  if (!q || q.length !== 4 || !q.every(Number.isFinite)) return null;
  const n = Math.hypot(...q);
  if (n < 1e-9) return null;
  let v = q.map((a) => a / n);
  const lead = v.find((a) => Math.abs(a) > 1e-12);
  if (lead < 0) v = v.map((a) => -a);
  if (2 * (180 / Math.PI) * Math.acos(Math.min(1, v[0])) < 0.01) return null;
  return v.map((a) => Math.round(a * 1e7) / 1e7 + 0);
}

const DEG = Math.PI / 180;

/** The turn as angles in degrees about X, then Y, then Z (the volume's axes): [ax, ay, az]. */
export function eulerFromQuat(q) {
  const R = quatMatrix(q);
  if (!R) return [0, 0, 0];
  const s = Math.max(-1, Math.min(1, -R[2][0]));
  const ay = Math.asin(s);
  let ax, az;
  if (Math.abs(s) > 0.999999) { ax = 0; az = Math.atan2(-R[0][1], R[1][1]); }
  else { ax = Math.atan2(R[2][1], R[2][2]); az = Math.atan2(R[1][0], R[0][0]); }
  return [ax, ay, az].map((a) => Math.round((a / DEG) * 100) / 100 + 0);
}

/** The turn of angles in degrees about X, then Y, then Z. */
export function quatFromEuler([ax, ay, az]) {
  return quatMul(quatAxis(2, az * DEG), quatMul(quatAxis(1, ay * DEG), quatAxis(0, ax * DEG)));
}

const spv = (sp) => [sp?.x || 1, sp?.y || 1, sp?.z || 1];

/** Half the size of the shape's bounding box along x, y, z (voxels): its `half` when it is not turned. */
export function worldHalf(spec, sp) {
  const R = quatMatrix(spec.rotation);
  if (!R) return [...spec.half];
  const s = spv(sp);
  return [0, 1, 2].map((i) => [0, 1, 2].reduce((acc, j) => acc + Math.abs(R[i][j]) * s[j] * spec.half[j], 0) / s[i]);
}

/** The point (voxel coordinates {x, y, z}) in the shape's own frame, in units of its half-sizes: [u0, u1, u2]. */
function ownUnits(spec, p, sp) {
  const R = quatMatrix(spec.rotation) ?? [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  const s = spv(sp);
  const d = [(p.x - spec.center[0]) * s[0], (p.y - spec.center[1]) * s[1], (p.z - spec.center[2]) * s[2]];
  return [0, 1, 2].map((j) => (R[0][j] * d[0] + R[1][j] * d[1] + R[2][j] * d[2]) / (spec.half[j] * s[j]));
}

/** Whether a point (voxel coordinates) is inside the shape (the server's rule: flat faces include their lower side). */
export function insideShape(kind, spec, p, sp) {
  const [u, v, w] = ownUnits(spec, p, sp);
  const flat = (a) => a >= -1 && a < 1;
  if (kind === "box") return flat(u) && flat(v) && flat(w);
  if (kind === "ellipsoid") return u * u + v * v + w * w <= 1;
  const a = ix[spec.axis ?? "z"];
  const o = [u, v, w];
  const across = [0, 1, 2].filter((k) => k !== a);
  return flat(o[a]) && o[across[0]] ** 2 + o[across[1]] ** 2 <= 1;
}

/**
 * The cut of a turned shape through a slice: a convex polygon in the pane's (u, v), found from the centre of the cut
 * outwards (the shapes are convex): {type: "poly", pts: [[u, v], ...], cu, cv, hu, hv}, or null.
 */
function turnedSection(kind, spec, axis, t, sp, rays = 144) {
  const keys = PLANE_KEYS[axis];
  const u = ix[keys.u], v = ix[keys.v];
  const s = spv(sp);
  const wh = worldHalf(spec, sp);
  const u0 = spec.center[u] - wh[u], u1 = spec.center[u] + wh[u], v0 = spec.center[v] - wh[v], v1 = spec.center[v] + wh[v];
  const at = (a, b) => ({ x: 0, y: 0, z: 0, [keys.u]: a, [keys.v]: b, [keys.n]: t });
  const inside = (a, b) => insideShape(kind, spec, at(a, b), sp);
  // a point inside: the mean of the inside points of a grid (finer when the cut is thin)
  let su = 0, sv = 0, k = 0;
  for (const g of [24, 96]) {
    for (let i = 0; i < g; i++) for (let j = 0; j < g; j++) {
      const a = u0 + ((i + 0.5) / g) * (u1 - u0), b = v0 + ((j + 0.5) / g) * (v1 - v0);
      if (inside(a, b)) { su += a; sv += b; k++; }
    }
    if (k) break;
  }
  if (!k) return null;
  const cu = su / k, cv = sv / k;
  const reach = Math.hypot((u1 - u0) * s[u], (v1 - v0) * s[v]);   // (physical: farther than any edge)
  const pts = [];
  for (let i = 0; i < rays; i++) {
    const w = (2 * Math.PI * i) / rays;
    const du = Math.cos(w) / s[u], dv = Math.sin(w) / s[v];       // (a physical direction, in voxels)
    let lo = 0, hi = reach;
    for (let it = 0; it < 22; it++) {
      const m = (lo + hi) / 2;
      if (inside(cu + m * du, cv + m * dv)) lo = m; else hi = m;
    }
    pts.push([cu + lo * du, cv + lo * dv]);
  }
  const us = pts.map((q) => q[0]), vs = pts.map((q) => q[1]);
  const [a0, a1, b0, b1] = [Math.min(...us), Math.max(...us), Math.min(...vs), Math.max(...vs)];
  return { type: "poly", pts, cu: (a0 + a1) / 2, cv: (b0 + b1) / 2, hu: (a1 - a0) / 2, hv: (b1 - b0) / 2 };
}

/** How many voxels of level 0 the shape's bounding box spans (what computing its statistics costs). */
export const boxVoxels = (spec, kind) => boxSpec(kind, spec).half.reduce((p, h) => p * Math.max(1, 2 * h), 1);

/** The slice (layer index along `n`, an axis name) a point is on, and that layer's centre. */
export const layerCentre = (t) => Math.floor(t) + 0.5;

const flatIn = (t, c, r) => t >= c - r && t < c + r;

/**
 * The cut of a region through the slice of a pane: `axis` is the pane ("xy" | "xz" | "yz"), `t` the coordinate of the slice
 * along its normal (the centre of a voxel layer). Null when the slice misses the region, else the cut in the pane's two
 * in-plane axes (u, v: voxel coordinates): { type: "rect" | "ellipse", cu, cv, hu, hv }.
 */
export function crossSection(kind, spec, axis, t, sp) {
  if (kind === "grown" || kind === "mask" || kind === "pores") return null;   // (their voxels are drawn from their masks)
  if (isSlice(kind)) return sliceSections(kind, spec, axis, t)[0] ?? null;   // (across its plane: the first band; region-svg draws them all)
  if (spec.rotation) return turnedSection(kind, spec, axis, t, sp);
  const keys = PLANE_KEYS[axis];
  const u = ix[keys.u], v = ix[keys.v], n = ix[keys.n];
  const c = spec.center, h = spec.half;
  const sec = (type, hu, hv) => ({ type, cu: c[u], cv: c[v], hu, hv });
  if (kind === "box") return flatIn(t, c[n], h[n]) ? sec("rect", h[u], h[v]) : null;
  if (kind === "ellipsoid") {
    const k = 1 - ((t - c[n]) / h[n]) ** 2;
    return k >= 0 ? sec("ellipse", h[u] * Math.sqrt(k), h[v] * Math.sqrt(k)) : null;
  }
  const a = ix[spec.axis ?? "z"];
  if (a === n) return flatIn(t, c[n], h[n]) ? sec("ellipse", h[u], h[v]) : null;
  // the axis lies in the plane: the cut is a rectangle, full length along the axis, narrower the farther from the axis
  const k = 1 - ((t - c[n]) / h[n]) ** 2;
  if (k < 0) return null;
  return a === u ? sec("rect", h[u], h[v] * Math.sqrt(k)) : sec("rect", h[u] * Math.sqrt(k), h[v]);
}

/** The region's extent in a pane's plane (its bounding rectangle, whatever the slice): { cu, cv, hu, hv }. */
export function footprint(spec, axis, sp, kind) {
  if (isSlice(kind)) spec = boxSpec(kind, spec);
  const keys = PLANE_KEYS[axis];
  const u = ix[keys.u], v = ix[keys.v];
  const h = worldHalf(spec, sp);
  return { cu: spec.center[u], cv: spec.center[v], hu: h[u], hv: h[v] };
}

/** Points (voxel coordinates, on the slice at `t`) around a cut or a rectangle: a closed ring. */
export function ringPoints(sec, axis, t, segments = 64) {
  const keys = PLANE_KEYS[axis];
  const at = (a, b) => ({ x: 0, y: 0, z: 0, [keys.u]: a, [keys.v]: b, [keys.n]: t });
  if (sec.type === "poly") return sec.pts.map(([a, b]) => at(a, b));
  if (sec.type !== "ellipse") {
    return [at(sec.cu - sec.hu, sec.cv - sec.hv), at(sec.cu + sec.hu, sec.cv - sec.hv), at(sec.cu + sec.hu, sec.cv + sec.hv), at(sec.cu - sec.hu, sec.cv + sec.hv)];
  }
  const out = [];
  for (let i = 0; i < segments; i++) {
    const w = (2 * Math.PI * i) / segments;
    out.push(at(sec.cu + sec.hu * Math.cos(w), sec.cv + sec.hv * Math.sin(w)));
  }
  return out;
}

/**
 * A new region from a drag in a pane, from `a` to `b` (voxel coordinates, on the slice). `spacing` {x, y, z}: physical voxel
 * size, so that a sphere and a cylinder are round in physical space whatever the voxels.
 *  - box: the dragged rectangle; its depth along the pane's normal is the mean of its two sides (physically), centred on the slice
 *  - sphere: centre at `a`, radius |b - a|
 *  - cylinder: centre at `a`, radius |b - a| in the plane, along the pane's normal, as long as it is wide
 * Returns { kind, spec } or null when the drag is too small.
 */
export function shapeFromDrag(tool, axis, a, b, spacing) {
  const keys = PLANE_KEYS[axis];
  const kind = DRAW_TOOLS[tool] ?? tool;
  if (isSlice(kind)) return sliceFromDrag(kind, axis, a, b);
  const sp = { x: spacing.x || 1, y: spacing.y || 1, z: spacing.z || 1 };
  const t = layerCentre(a[keys.n]);
  const center = { x: a.x, y: a.y, z: a.z, [keys.n]: t };
  const half = {};
  if (kind === "box") {
    center[keys.u] = (a[keys.u] + b[keys.u]) / 2;
    center[keys.v] = (a[keys.v] + b[keys.v]) / 2;
    half[keys.u] = Math.abs(b[keys.u] - a[keys.u]) / 2;
    half[keys.v] = Math.abs(b[keys.v] - a[keys.v]) / 2;
    if (half[keys.u] < MIN_HALF || half[keys.v] < MIN_HALF) return null;
    const depth = (half[keys.u] * sp[keys.u] + half[keys.v] * sp[keys.v]) / 2;   // physical half-depth
    half[keys.n] = Math.max(MIN_HALF, depth / sp[keys.n]);
  } else {
    const du = (b[keys.u] - a[keys.u]) * sp[keys.u], dv = (b[keys.v] - a[keys.v]) * sp[keys.v];
    const R = Math.hypot(du, dv);   // physical radius
    for (const k of AXES) half[k] = R / sp[k];
    if (half[keys.u] < MIN_HALF || half[keys.v] < MIN_HALF) return null;
    half[keys.n] = Math.max(MIN_HALF, half[keys.n]);
  }
  const spec = { center: AXES.map((k) => center[k]), half: AXES.map((k) => half[k]) };
  if (kind === "cylinder") spec.axis = keys.n;
  return { kind, spec: cleanShape(spec, kind) };
}

/** The shape moved by `d` voxels ({x, y, z}, missing components 0). */
export function moved(spec, d, kind) {
  if (isSlice(kind)) {
    const k = PLANE_KEYS[spec.plane];
    return cleanSlice({ ...spec, index: spec.index + (d[k.n] ?? 0), points: spec.points.map(([u, v]) => [u + (d[k.u] ?? 0), v + (d[k.v] ?? 0)]) }, kind);
  }
  return cleanShape({ ...spec, center: spec.center.map((c, i) => c + (d[AXES[i]] ?? 0)) }, kind);
}

/**
 * The shape with one face moved: along axis `a` ("x" | "y" | "z"), the lower (side -1) or upper (+1) face put at `value`
 * (voxel coordinates); the other face stays. A face cannot pass the other one (the shape keeps at least one voxel).
 */
export function withFace(spec, a, side, value, kind) {
  if (isSlice(kind)) return sliceWithFace(spec, kind, a, side, value);
  const i = ix[a];
  let lo = spec.center[i] - spec.half[i], hi = spec.center[i] + spec.half[i];
  if (side < 0) lo = Math.min(value, hi - 2 * MIN_HALF);
  else hi = Math.max(value, lo + 2 * MIN_HALF);
  const center = [...spec.center], half = [...spec.half];
  center[i] = (lo + hi) / 2;
  half[i] = (hi - lo) / 2;
  return cleanShape({ ...spec, center, half }, kind);
}

/** The shape with another kind: a cylinder gets an axis (the longest side of the shape, "z" for a tie). */
export function withKind(spec, kind, from = kind) {
  if (isSlice(kind)) {   // (between slice kinds: a polygon from the other's outline, the others from its bounds)
    const pts = kind === "polygon" && from !== "polygon" ? sliceOutline(from, spec, 24) : spec.points;
    return cleanSlice({ ...spec, points: pts }, kind);
  }
  const out = { center: [...spec.center], half: [...spec.half], rotation: spec.rotation };
  if (kind === "cylinder") {
    out.axis = spec.axis ?? (spec.half[2] >= spec.half[0] && spec.half[2] >= spec.half[1] ? "z" : spec.half[0] >= spec.half[1] ? "x" : "y");
  }
  return cleanShape(out, kind);
}

/** The shape kept inside the volume enough for the server to take it: its centre inside `dims` ({x, y, z}). */
export function clampCentre(spec, dims, kind) {
  if (isSlice(kind)) return cleanSlice({ ...spec, index: Math.min(Math.max(spec.index, 0), dims[PLANE_KEYS[spec.plane].n] - 1) }, kind);
  const d = [dims.x, dims.y, dims.z];
  return cleanShape({ ...spec, center: spec.center.map((c, i) => Math.min(Math.max(c, 0), d[i])) }, kind);
}

/** The shape turned by `rad` more about the volume's axis `a` ("x" | "y" | "z"), in physical space. */
export function turned(spec, a, rad, kind) {
  const q = quatMul(quatAxis(ix[a], rad), spec.rotation ?? [1, 0, 0, 0]);
  return cleanShape({ ...spec, rotation: q }, kind);
}

/**
 * The region's wireframe for the 3D view: polylines of points in voxel coordinates ({x, y, z}); `closed` ones join their ends.
 * A box: its 12 edges; an ellipsoid: its three principal ellipses; a cylinder: its two end ellipses and four lines. A turned
 * shape's lines are turned with it (`sp`: the voxel size).
 */
export function wireframe(kind, spec, segments = 48, sp) {
  if (kind === "grown" || kind === "mask" || kind === "pores") return wireframe("box", boxSpec(kind, spec));
  if (isSlice(kind)) {   // (a prism: its outline at both ends of its thickness, and the edges between them)
    const k = PLANE_KEYS[spec.plane], [n0, n1] = sliceRange(spec);
    const ring = sliceOutline(kind, spec, segments);
    const P = (p, n) => ({ x: 0, y: 0, z: 0, [k.u]: p[0], [k.v]: p[1], [k.n]: n });
    const edges = kind === "ellipse" ? [0, 1, 2, 3].map((i) => ring[Math.round((i * ring.length) / 4)]) : ring;
    return [{ pts: ring.map((p) => P(p, n0)), closed: true }, { pts: ring.map((p) => P(p, n1)), closed: true },
      ...edges.map((p) => ({ pts: [P(p, n0), P(p, n1)], closed: false }))];
  }
  if (spec.rotation) {
    const R = quatMatrix(spec.rotation), s = spv(sp), c = spec.center;
    const flat = wireframe(kind, { ...spec, rotation: undefined, center: [0, 0, 0] }, segments);
    const turn = (p) => {
      const d = [p.x * s[0], p.y * s[1], p.z * s[2]];
      const w = [0, 1, 2].map((i) => (R[i][0] * d[0] + R[i][1] * d[1] + R[i][2] * d[2]) / s[i] + c[i]);
      return { x: w[0], y: w[1], z: w[2] };
    };
    return flat.map((l) => ({ ...l, pts: l.pts.map(turn) }));
  }
  const [cx, cy, cz] = spec.center, [rx, ry, rz] = spec.half;
  const P = (x, y, z) => ({ x, y, z });
  const lines = [];
  if (kind === "box") {
    const xs = [cx - rx, cx + rx], ys = [cy - ry, cy + ry], zs = [cz - rz, cz + rz];
    for (const y of ys) for (const z of zs) lines.push({ pts: [P(xs[0], y, z), P(xs[1], y, z)], closed: false });
    for (const x of xs) for (const z of zs) lines.push({ pts: [P(x, ys[0], z), P(x, ys[1], z)], closed: false });
    for (const x of xs) for (const y of ys) lines.push({ pts: [P(x, y, zs[0]), P(x, y, zs[1])], closed: false });
    return lines;
  }
  const ring = (f) => {
    const pts = [];
    for (let i = 0; i < segments; i++) { const w = (2 * Math.PI * i) / segments; pts.push(f(Math.cos(w), Math.sin(w))); }
    return { pts, closed: true };
  };
  if (kind === "ellipsoid") {
    lines.push(ring((c, s) => P(cx + rx * c, cy + ry * s, cz)));
    lines.push(ring((c, s) => P(cx + rx * c, cy, cz + rz * s)));
    lines.push(ring((c, s) => P(cx, cy + ry * c, cz + rz * s)));
    return lines;
  }
  const axis = spec.axis ?? "z";
  const at = (along, c, s) => (axis === "z" ? P(cx + rx * c, cy + ry * s, cz + along)
    : axis === "y" ? P(cx + rx * c, cy + along, cz + rz * s) : P(cx + along, cy + ry * c, cz + rz * s));
  const len = spec.half[ix[axis]];
  lines.push(ring((c, s) => at(-len, c, s)), ring((c, s) => at(len, c, s)));
  for (const [c, s] of [[1, 0], [0, 1], [-1, 0], [0, -1]]) lines.push({ pts: [at(-len, c, s), at(len, c, s)], closed: false });
  return lines;
}

/** "Box 120 × 80 × 64 µm" style size of a region, physically (`spacing` {x, y, z}, `unit` the volume's). */
export function sizeText(kind, spec, spacing, unit) {
  if (isSlice(kind)) {
    const k = PLANE_KEYS[spec.plane], [u0, u1, v0, v1] = sliceBounds(spec);
    const across = `${formatLength((u1 - u0) * spacing[k.u], unit)} \u00d7 ${formatLength((v1 - v0) * spacing[k.v], unit)}`;
    const thick = spec.thickness > 1 ? tn(spec.thickness, ", {n} slice thick", ", {n} slices thick") : "";
    return `${kind === "polygon" ? tn(spec.points.length, "polygon of {n} corner within", "polygon of {n} corners within") : kind === "ellipse" ? tr("ellipse") : tr("rectangle")} ${across} ${tr("on {plane} slice {index}", { plane: spec.plane.toUpperCase(), index: spec.index + 1 })}${thick}`;
  }
  if (kind === "mask") {
    const b = boxSpec(kind, spec), sp = [spacing.x, spacing.y, spacing.z];
    return tr("from {source} (value {label}), within {join}", { source: spec.source ?? tr("a file"), label: spec.label, join: b.half.map((h, a) => formatLength(2 * h * sp[a], unit)).join(" \u00d7 ") });
  }
  if (spec.rotation) {
    const [ax, ay, az] = eulerFromQuat(spec.rotation);
    return tr("{sizeText}, turned {ax}°, {ay}°, {az}° about X, Y, Z", { sizeText: sizeText(kind, { ...spec, rotation: undefined }, spacing, unit), ax, ay, az });
  }
  if (kind === "pores" || (kind === "grown" && spec.mode === "3d")) {
    if (!spec.bbox) return tr("not grown yet");
    const b = boxSpec(kind, spec), sp = [spacing.x, spacing.y, spacing.z];
    return tr("within {join}", { join: b.half.map((h, a) => formatLength(2 * h * sp[a], unit)).join(" \u00d7 ") });
  }
  if (kind === "grown") {
    const b = boxSpec(kind, spec), sp = [spacing.x, spacing.y, spacing.z];
    const n = { xy: 2, xz: 1, yz: 0 }[spec.plane];
    const across = [0, 1, 2].filter((a) => a !== n).map((a) => formatLength(2 * b.half[a] * sp[a], unit));
    return tr("on {toUpperCase} slice {x}, {join} across", { toUpperCase: spec.plane.toUpperCase(), x: spec.seed[n] + 1, join: across.join(" \u00d7 ") });
  }
  const sp = [spacing.x, spacing.y, spacing.z];
  const full = spec.half.map((h, i) => 2 * h * sp[i]);
  if (kind === "ellipsoid" && Math.abs(full[0] - full[1]) < 1e-6 * full[0] && Math.abs(full[1] - full[2]) < 1e-6 * full[1]) {
    return tr("sphere \u2300 {diameter}", { diameter: formatLength(full[0], unit) });
  }
  if (kind === "cylinder") {
    const a = ix[spec.axis ?? "z"];
    const d = full.filter((_, i) => i !== a);
    const dia = Math.abs(d[0] - d[1]) < 1e-6 * d[0] ? `\u2300 ${formatLength(d[0], unit)}` : `${formatLength(d[0], unit)} \u00d7 ${formatLength(d[1], unit)}`;
    return tr("cylinder {dia}, {formatLength} along {toUpperCase}", { dia, formatLength: formatLength(full[a], unit), toUpperCase: (spec.axis ?? "z").toUpperCase() });
  }
  return `${kind === "box" ? tr("box") : tr("ellipsoid")} ${full.map((f) => formatLength(f, unit)).join(" \u00d7 ")}`;
}

/** The short line of statistics under a region's name ("" before they are known). */
/** The one-line summary of a region's statistics, as a slice region's: "mean … · size" (stats-catalogue.js). */
export function statsLine(stats) {
  return stats ? statsSummary(stats, stats.unit || "micrometer") : "";
}

const q = (s) => `"${String(s ?? "").replace(/"/g, '""')}"`;

/** The regions and their statistics as CSV text (header included). */
export function regionsCsv(list) {
  const unit = list.find((r) => r.stats?.unit)?.stats.unit ?? "unit";
  // (the columns of the slice regions' CSV where they mean the same: id, name, kind, plane, voxels, volume, mean)
  const keys = regionCsvKeys();      // (the catalogue's: voxels, volume, mean, sd, min, max, median)
  const rows = [["id", "name", "kind", "plane", "axis", "center_x", "center_y", "center_z", "size_x", "size_y", "size_z", "level", ...csvHeader(keys, unit),
    "seed", "range", "turn_x", "turn_y", "turn_z", "description"]];
  for (const r of list) {
    const s = r.stats, b = boxSpec(r.kind, r.spec), grown = r.kind === "grown";
    rows.push([r.id, q(r.name), r.kind, (grown && r.spec.mode !== "3d") || isSlice(r.kind) ? r.spec.plane : "", r.kind === "cylinder" ? r.spec.axis ?? "z" : "", ...b.center, ...b.half.map((h) => r3(2 * h)),
      s ? s.level : "", ...csvCells(s?.values, keys),
      grown ? q(r.spec.seed.join(" ")) : "", grown ? q(`${r.spec.lo} to ${r.spec.hi}`) : "",
      ...(r.spec.rotation ? eulerFromQuat(r.spec.rotation) : ["", "", ""]), q(r.description)]);
  }
  return rows.map((r) => r.join(",")).join("\n");
}
