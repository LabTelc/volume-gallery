// The kinds of measurement besides a plain distance: an angle (three points, the middle one is the vertex) and a
// path (a polyline of two or more points, measured along its length). Pure geometry, no DOM: unit-tested.
//
// A measurement is { id, kind, pts, a, b, name, accA, accB, acc } where `pts` are points in continuous voxel
// coordinates (see measure.js), `a` / `b` the first and last of them (what the code that only knows distances
// reads), and `kind` is "line" (two points; the default), "angle" (three) or "path" (2..MAX_PATH_POINTS).
// All distances and angles are taken in physical units, from the voxel spacing.

import { tr } from "../i18n.js";

export const KINDS = ["line", "angle", "path"];
/** What the kinds are called (in the panel, in names and in the CSV): a "line" is a distance. */
export const MEASURE_KIND_LABELS = { line: tr("Distance"), angle: tr("Angle"), path: tr("Path") };
export const MAX_PATH_POINTS = 24;
/** How many points complete a measurement of that kind (a path has no fixed number: it is finished by hand). */
export const POINTS_NEEDED = { line: 2, angle: 3 };

const d3 = (a, b, s) => Math.hypot((a.x - b.x) * s.x, (a.y - b.y) * s.y, (a.z - b.z) * s.z);

/** The points of a measurement: `pts`, or [a, b] for one made before kinds existed. */
export const pointsOf = (m) => (m.pts?.length ? m.pts : [m.a, m.b]);

/** Index of the end named by `end`: "a" is the first point, "b" the last, a number is itself; -1 when it is none of those. */
export function endIndex(m, end) {
  const n = pointsOf(m).length;
  if (end === "a") return 0;
  if (end === "b") return n - 1;
  return Number.isInteger(end) && end >= 0 && end < n ? end : -1;
}

/**
 * The angle in degrees at `v` between the rays to `a` and to `b`, 0..180, taken in physical units (so it is right for
 * anisotropic voxels). null when a ray has no length (two points coincide).
 */
export function angleDegrees(a, v, b, spacing) {
  const va = [(a.x - v.x) * spacing.x, (a.y - v.y) * spacing.y, (a.z - v.z) * spacing.z];
  const vb = [(b.x - v.x) * spacing.x, (b.y - v.y) * spacing.y, (b.z - v.z) * spacing.z];
  const la = Math.hypot(...va), lb = Math.hypot(...vb);
  if (!(la > 0) || !(lb > 0)) return null;
  const c = (va[0] * vb[0] + va[1] * vb[1] + va[2] * vb[2]) / (la * lb);
  return (Math.acos(Math.min(1, Math.max(-1, c))) * 180) / Math.PI;
}

/** Length of the polyline through `pts`, in the units of `spacing`. */
export function pathLength(pts, spacing) {
  let sum = 0;
  for (let i = 1; i < pts.length; i++) sum += d3(pts[i - 1], pts[i], spacing);
  return sum;
}

/** Straight distance between the first and last point (for a path: how far it got, against its length). */
export const endToEnd = (pts, spacing) => (pts.length > 1 ? d3(pts[0], pts[pts.length - 1], spacing) : 0);

/** The lengths of the segments of a polyline, in the units of `spacing`. */
export const segmentLengths = (pts, spacing) => pts.slice(1).map((p, i) => d3(pts[i], p, spacing));

const UNIT_METRES = {
  nanometer: 1e-9, micrometer: 1e-6, millimeter: 1e-3, centimeter: 1e-2, meter: 1,
  nm: 1e-9, um: 1e-6, "\u00b5m": 1e-6, "\u03bcm": 1e-6, mm: 1e-3, cm: 1e-2, m: 1,   // (the short spellings some files carry)
};

/**
 * A length (value in `unit`, raised to `power`: 1 length, 2 area, 3 volume) with a fitting unit: 12000 µm² is 0.012 mm²,
 * 2e9 µm³ is 2 mm³. Units that are not lengths are printed as they are.
 */
export function formatPower(value, unit = "micrometer", power = 1) {
  if (!Number.isFinite(value)) return "—";
  const per = UNIT_METRES[unit];
  const sup = power === 1 ? "" : power === 2 ? "²" : "³";
  if (!per) return `${+value.toPrecision(4)}${unit ? ` ${unit}${sup}` : ""}`;
  const metres = Math.abs(value) * per ** power;
  const steps = [["m", 1], ["mm", 1e-3], ["µm", 1e-6], ["nm", 1e-9]];
  let pick = steps[steps.length - 1];
  for (const s of steps) if (metres >= s[1] ** power) { pick = s; break; }
  const v = (value * per ** power) / pick[1] ** power;
  return `${+v.toPrecision(Math.abs(v) >= 100 ? 4 : 3)} ${pick[0]}${sup}`;
}

/** "37.5°" (one decimal), or an em dash for a missing angle. */
export const formatAngle = (deg) => (deg === null || !Number.isFinite(deg) ? "—" : `${+deg.toFixed(1)}°`);

/**
 * What a measurement shows: { kind, value, text } where `value` is the number (a length in the volume's unit, or an angle in
 * degrees) and `text` how it is written. `formatLength` is measure.js's (passed in: this module has no imports).
 */
export function measureValue(m, spacing, unit, formatLength) {
  const pts = pointsOf(m);
  const kind = m.kind ?? "line";
  if (kind === "angle") {
    const deg = pts.length >= 3 ? angleDegrees(pts[0], pts[1], pts[2], spacing) : null;
    return { kind, value: deg, text: formatAngle(deg) };
  }
  if (kind === "path") {
    const len = pathLength(pts, spacing);
    return { kind, value: len, text: formatLength(len, unit) };
  }
  const len = pts.length >= 2 ? d3(pts[0], pts[pts.length - 1], spacing) : 0;
  return { kind: "line", value: len, text: formatLength(len, unit) };
}

/** The value of a measurement still being made (`pts` placed so far plus the pointer): text, or null when it has no value yet. */
export function liveText(kind, pts, spacing, unit, formatLength) {
  if (kind === "angle") return pts.length >= 3 ? formatAngle(angleDegrees(pts[0], pts[1], pts[2], spacing)) : pts.length === 2 ? formatLength(d3(pts[0], pts[1], spacing), unit) : null;
  if (pts.length < 2) return null;
  return formatLength(kind === "path" ? pathLength(pts, spacing) : d3(pts[0], pts[pts.length - 1], spacing), unit);
}

/** A new measurement object (the id is the caller's; the name is made of the kind and the id). Points are copied; `accs` is the accuracy of each point. */
export function makeMeasure(id, kind, pts, accs = []) {
  const k = KINDS.includes(kind) ? kind : "line";
  const copy = pts.map((p) => ({ x: p.x, y: p.y, z: p.z }));
  const acc = copy.map((_, i) => accs[i] ?? 0);
  return {
    id, kind: k, pts: copy, a: copy[0], b: copy[copy.length - 1], name: `${MEASURE_KIND_LABELS[k]} ${id}`,
    accA: acc[0] ?? 0, accB: acc[acc.length - 1] ?? 0, accs: acc, acc: Math.max(0, ...acc),
  };
}

// ---------------------------------------------------------------------------------------------- the URL form

const r2 = (v) => +v.toFixed(2);

/**
 * One measurement as text: "x,y,z,x,y,z" for a line (as before kinds existed), "a:" + nine numbers, "p:" + three per point.
 * A hidden one starts with "~" (a viewer from before visibility drops it: it shows nothing that was hidden).
 */
export function encodeOne(m) {
  const pts = pointsOf(m);
  const nums = pts.flatMap((p) => [r2(p.x), r2(p.y), r2(p.z)]).join(",");
  const kind = m.kind ?? "line";
  const text = kind === "angle" ? `a:${nums}` : kind === "path" ? `p:${nums}` : nums;
  return m.hidden ? `~${text}` : text;
}

/** The measurement in a text made by encodeOne, as { kind, pts } (no ids; hidden: true when it is), or null when it is malformed or has a point outside `dims`. */
export function decodeOne(part, dims) {
  const hidden = part.startsWith("~");
  if (hidden) part = part.slice(1);
  let kind = "line", body = part;
  const prefix = /^([ap]):/.exec(part);
  if (prefix) { kind = prefix[1] === "a" ? "angle" : "path"; body = part.slice(2); }
  const n = body.split(",").map(Number);
  if (!n.length || n.length % 3 || !n.every(Number.isFinite)) return null;
  const count = n.length / 3;
  if (kind === "line" && count !== 2) return null;
  if (kind === "angle" && count !== 3) return null;
  if (kind === "path" && (count < 2 || count > MAX_PATH_POINTS)) return null;
  const pts = [];
  for (let i = 0; i < count; i++) {
    const p = { x: n[3 * i], y: n[3 * i + 1], z: n[3 * i + 2] };
    if (p.x < 0 || p.x > dims.x || p.y < 0 || p.y > dims.y || p.z < 0 || p.z > dims.z) return null;
    pts.push(p);
  }
  return hidden ? { kind, pts, hidden } : { kind, pts };
}

/** Whether a measurement, region or note is drawn (the eye in its row of the list: see SliceState.setMeasureHidden). */
export const shown = (item) => !item.hidden;
