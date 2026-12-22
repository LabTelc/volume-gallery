// The maths of the dual dataset comparison (viewers/compare.html): how volume B lies relative to volume A, fitted from
// landmark pairs or set by hand, and how a cursor, a plane orientation and a pane's zoom / pan in one volume map to the
// other. Pure functions: no DOM, no WebGPU (unit-tested in frontend/tests/compare-transform.test.mjs).
//
// Frames: each volume has its own physical frame in micrometres. Its origin is the corner of its first voxel, and a
// point at continuous voxel coordinates v (voxel i covers [i, i + 1)) is at v * spacing * unit, where spacing is the
// voxel size of the level being shown (in the volume's own unit) and unit converts that unit to micrometres. So a frame
// does not depend on the level, and two volumes with different voxel sizes or units compare in the same units.
//
// The transform T maps a point of A to the same point of B: p_B = M p_A + t, with M = s Q (Q a rotation, s a uniform
// scale; s = 1 for a rigid transform). The backend stores {matrix: M, translation: t, mode, landmarks} as it is
// (backend/app/comparisons.py checks it). The sliders show the same transform as angles, a scale and a shift about the
// two volumes' centres: p_B = s Q (p_A - c_A) + c_B + d, so that "all zero" puts B's centre on A's.

import { tr } from "../i18n.js";
import { IDENTITY, eulerToMatrix, matMul, matVec, matrixToEuler, orthonormalize, pixelToPlane, planeToPixel } from "../slice/geometry.js";

export const MIN_FIT_PAIRS = 3;
export const MAX_LANDMARKS = 64;

// What volume.json's "unit" may say, in micrometres (unknown or missing: micrometres, as the scale bars assume)
const UNIT_UM = {
  nm: 1e-3, nanometer: 1e-3, nanometre: 1e-3,
  um: 1, "µm": 1, "μm": 1, micrometer: 1, micrometre: 1, micron: 1,
  mm: 1e3, millimeter: 1e3, millimetre: 1e3,
  cm: 1e4, centimeter: 1e4, centimetre: 1e4,
  m: 1e6, meter: 1e6, metre: 1e6,
};
export const unitFactor = (unit) => UNIT_UM[String(unit ?? "").trim().toLowerCase()] ?? 1;

const KEYS = ["x", "y", "z"];

/** A volume's physical frame from what its slice server says about it ({dims, spacing, unit}: one level). */
export function frameOf(info) {
  const k = unitFactor(info.unit);
  const sp = KEYS.map((a) => (info.spacing?.[a] || 1) * k);
  const extent = KEYS.map((a, i) => info.dims[a] * sp[i]);
  return { sp, extent, centre: extent.map((e) => e / 2), dims: { ...info.dims }, k };
}

/** Continuous voxel coordinates {x, y, z} -> micrometres [x, y, z]. */
export const voxelToPhys = (frame, pos) => KEYS.map((a, i) => pos[a] * frame.sp[i]);
/** Micrometres [x, y, z] -> continuous voxel coordinates {x, y, z}. */
export const physToVoxel = (frame, p) => Object.fromEntries(KEYS.map((a, i) => [a, p[i] / frame.sp[i]]));
/** Whether continuous voxel coordinates lie inside the volume. */
export const insideVolume = (frame, pos) => KEYS.every((a) => pos[a] >= 0 && pos[a] <= frame.dims[a]);

// ------------------------------------------------------------------------------------------ transforms

export const identity = () => ({ matrix: [...IDENTITY], translation: [0, 0, 0] });

export function apply(T, p) {
  const q = matVec(T.matrix, p);
  return [q[0] + T.translation[0], q[1] + T.translation[1], q[2] + T.translation[2]];
}

const det3 = (m) => m[0] * (m[4] * m[8] - m[5] * m[7]) - m[1] * (m[3] * m[8] - m[5] * m[6]) + m[2] * (m[3] * m[7] - m[4] * m[6]);
/** s of M = s Q (the cube root of its determinant). */
export const scaleOf = (M) => Math.cbrt(det3(M));
/** Q of M = s Q. */
export const rotationOf = (M) => { const s = scaleOf(M); return orthonormalize(M.map((c) => c / s)); };
const transpose = (m) => [m[0], m[3], m[6], m[1], m[4], m[7], m[2], m[5], m[8]];

/** The transform from B back to A. */
export function invert(T) {
  const s = scaleOf(T.matrix);
  const Qt = transpose(rotationOf(T.matrix));
  const matrix = Qt.map((c) => c / s);
  const t = matVec(matrix, T.translation);
  return { matrix, translation: [-t[0], -t[1], -t[2]] };
}

// ------------------------------------------------------------------------------- sliders <-> transform

/**
 * The transform of slider values {rx, ry, rz (degrees, about B's x, y, z), s, tx, ty, tz (micrometres)} for two
 * frames: B's centre goes onto A's, turned and scaled about it, then shifted by (tx, ty, tz).
 */
export function fromParams(p, frameA, frameB) {
  const Q = eulerToMatrix(p.rx || 0, p.ry || 0, p.rz || 0);
  const s = p.s > 0 ? p.s : 1;
  const matrix = Q.map((c) => c * s);
  const qc = matVec(matrix, frameA.centre);
  const translation = [0, 1, 2].map((i) => frameB.centre[i] + [p.tx || 0, p.ty || 0, p.tz || 0][i] - qc[i]);
  return { matrix, translation };
}

/** The slider values of a transform (the inverse of fromParams). */
export function toParams(T, frameA, frameB) {
  const s = scaleOf(T.matrix);
  const e = matrixToEuler(rotationOf(T.matrix));
  const qc = matVec(T.matrix, frameA.centre);
  const d = [0, 1, 2].map((i) => T.translation[i] + qc[i] - frameB.centre[i]);
  const r = (v, k = 1e6) => Math.round(v * k) / k + 0;
  return { rx: r(e.rx), ry: r(e.ry), rz: r(e.rz), s: r(s, 1e9), tx: r(d[0]), ty: r(d[1]), tz: r(d[2]) };
}

// ------------------------------------------------------------------------------------- landmark fitting

/** Eigen-decomposition of a symmetric 4x4 matrix (cyclic Jacobi): {values, vectors (columns)}. */
function jacobi4(A) {
  const a = A.map((row) => [...row]);
  const v = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];
  for (let sweep = 0; sweep < 64; sweep++) {
    let off = 0;
    for (let p = 0; p < 4; p++) for (let q = p + 1; q < 4; q++) off += a[p][q] * a[p][q];
    if (off < 1e-30) break;
    for (let p = 0; p < 4; p++) {
      for (let q = p + 1; q < 4; q++) {
        if (Math.abs(a[p][q]) < 1e-300) continue;
        const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
        const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1), s = t * c;
        for (let k = 0; k < 4; k++) { // rows / columns p and q
          const akp = a[k][p], akq = a[k][q];
          a[k][p] = c * akp - s * akq;
          a[k][q] = s * akp + c * akq;
        }
        for (let k = 0; k < 4; k++) {
          const apk = a[p][k], aqk = a[q][k];
          a[p][k] = c * apk - s * aqk;
          a[q][k] = s * apk + c * aqk;
        }
        for (let k = 0; k < 4; k++) {
          const vkp = v[k][p], vkq = v[k][q];
          v[k][p] = c * vkp - s * vkq;
          v[k][q] = s * vkp + c * vkq;
        }
      }
    }
  }
  return { values: [0, 1, 2, 3].map((i) => a[i][i]), vectors: v };
}

const mean = (pts) => [0, 1, 2].map((i) => pts.reduce((sum, p) => sum + p[i], 0) / pts.length);
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => Math.hypot(a[0], a[1], a[2]);

/** Whether points span a plane at least (three or more that are not all on one line), relative to their spread. */
export function spansPlane(pts) {
  if (pts.length < 3) return false;
  const c = mean(pts);
  const spread = Math.max(...pts.map((p) => norm(sub(p, c))));
  if (!(spread > 0)) return false;
  let best = 0;
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 1; j < pts.length; j++) best = Math.max(best, norm(cross(sub(pts[i], c), sub(pts[j], c))));
  }
  return best > 1e-3 * spread * spread;
}

/**
 * The least-squares similarity (or rigid, `scale: false`) transform that takes the points `a` of each pair onto `b`
 * (Horn's quaternion method; the scale as in Umeyama). Needs at least MIN_FIT_PAIRS pairs whose points are not all on
 * one line. Returns the transform, or throws with a sentence for the person.
 */
export function fitLandmarks(pairs, { scale = true } = {}) {
  if (pairs.length < MIN_FIT_PAIRS) throw new Error(tr("Pick at least {n} pairs of matching points", { n: MIN_FIT_PAIRS }));
  const A = pairs.map((p) => p.a), B = pairs.map((p) => p.b);
  if (!spansPlane(A) || !spansPlane(B)) throw new Error(tr("The points lie on one line: pick at least one point away from it"));
  const ma = mean(A), mb = mean(B);
  const S = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  let saa = 0;
  for (let i = 0; i < A.length; i++) {
    const a = sub(A[i], ma), b = sub(B[i], mb);
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) S[r][c] += a[r] * b[c];
    saa += a[0] * a[0] + a[1] * a[1] + a[2] * a[2];
  }
  const [[xx, xy, xz], [yx, yy, yz], [zx, zy, zz]] = S;
  const N = [
    [xx + yy + zz, yz - zy, zx - xz, xy - yx],
    [yz - zy, xx - yy - zz, xy + yx, zx + xz],
    [zx - xz, xy + yx, -xx + yy - zz, yz + zy],
    [xy - yx, zx + xz, yz + zy, -xx - yy + zz],
  ];
  const { values, vectors } = jacobi4(N);
  const k = values.indexOf(Math.max(...values));
  let [w, x, y, z] = [0, 1, 2, 3].map((i) => vectors[i][k]);
  const qn = Math.hypot(w, x, y, z);
  [w, x, y, z] = [w / qn, x / qn, y / qn, z / qn];
  const Q = [
    1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y),
    2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x),
    2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y),
  ];
  let s = 1;
  if (scale) {
    let sbqa = 0;
    for (let i = 0; i < A.length; i++) {
      const qa = matVec(Q, sub(A[i], ma)), b = sub(B[i], mb);
      sbqa += qa[0] * b[0] + qa[1] * b[1] + qa[2] * b[2];
    }
    s = saa > 0 ? sbqa / saa : 1;
    if (!(s > 0)) throw new Error(tr("These pairs would turn B into its mirror image: check that the points match"));
  }
  const matrix = Q.map((c) => c * s);
  const qm = matVec(matrix, ma);
  return { matrix, translation: [mb[0] - qm[0], mb[1] - qm[1], mb[2] - qm[2]] };
}

/** Keeps the turn and scale of T and moves it so the pairs match on average (for one or two pairs). */
export function fitTranslation(T, pairs) {
  if (!pairs.length) return T;
  const d = mean(pairs.map((p) => sub(p.b, apply(T, p.a))));
  return { matrix: [...T.matrix], translation: [0, 1, 2].map((i) => T.translation[i] + d[i]) };
}

/** How far each B point is from where T puts its A partner (micrometres), and the RMS (null without pairs). */
export function residuals(T, pairs) {
  const res = pairs.map((p) => norm(sub(apply(T, p.a), p.b)));
  const rms = res.length ? Math.sqrt(res.reduce((s, r) => s + r * r, 0) / res.length) : null;
  return { res, rms };
}

// ----------------------------------------------------------------------- linking the two sets of views

/** A's cursor (continuous voxel coordinates) -> B's, through T. */
export function mapCursor(T, frameA, frameB, posA) {
  return physToVoxel(frameB, apply(T, voxelToPhys(frameA, posA)));
}

/** A's plane orientation (a rotation in A's physical frame) -> B's: the same anatomical planes. */
export const mapOrientation = (T, R) => orthonormalize(matMul(rotationOf(T.matrix), R));

/**
 * The view (zoom and pan) of a pane of B that shows what the same pane of A shows, at the same place on the screen and
 * the same size: B's pane centre is where T puts A's pane centre, and one screen pixel of B covers s times the length
 * one of A covers. `src` / `dst`: {geom (a PaneGeometry), frame, view ({zoom, centerU, centerV}), fit (screen pixels per
 * image pixel at zoom 1, geometry.js fitScale)}; `T` maps src to dst. The views of the two panes keep their flips.
 */
export function mapView(T, src, dst) {
  const s = scaleOf(T.matrix);
  const ppvSrc = src.fit * src.view.zoom;
  // micrometres per screen pixel; the pixel of a PaneGeometry is in the volume's own unit
  const umPerPx = (src.geom.pixel * src.frame.k) / ppvSrc;
  const ppvDst = (dst.geom.pixel * dst.frame.k) / (s * umPerPx);
  const zoom = ppvDst / dst.fit;
  const centre = src.geom.unproject(src.geom.width / 2 + src.view.centerU, src.geom.height / 2 + src.view.centerV);
  const there = dst.geom.project(mapCursor(T, src.frame, dst.frame, centre));
  return { zoom, centerU: there.a - dst.geom.width / 2, centerV: there.b - dst.geom.height / 2 };
}

/**
 * Where B's held image goes on screen while B is locked (js/compare: the "Lock B" button). B keeps the slice it has
 * loaded and does not follow A; instead its pane is drawn moved, turned and scaled to where the alignment T puts that
 * slice in A's pane. A point of B's pane (pixel y) is a point of B; T^-1 takes it to A, and A's pane shows it at pixel x.
 * Only what lies in the plane is exact: a turn out of the plane foreshortens the image, and a shift along the normal is
 * not shown at all (Load fetches the slice B really has there).
 * @param {object} T  A -> B
 * @param {{geom, view, ppv, flip, width, height, frame}} paneA  A's pane: its PaneGeometry, absolute view, pixels per
 *   plane unit, flip, size in CSS pixels and A's frame; paneB the same for B's pane
 * @returns {{a:number,b:number,c:number,d:number,e:number,f:number}}  x = (a y_x + c y_y + e, b y_x + d y_y + f): CSS
 *   matrix(a, b, c, d, e, f) with transform-origin 0 0
 */
export function heldImageWarp(T, paneA, paneB) {
  const Ti = invert(T);
  const { width: W, height: H } = paneB;
  const toA = ([px, py]) => {
    const pl = pixelToPlane(px, py, W, H, paneB.view, paneB.ppv, paneB.flip);
    const pr = paneA.geom.project(mapCursor(Ti, paneB.frame, paneA.frame, paneB.geom.unproject(pl.u, pl.v)));
    return planeToPixel(pr.a, pr.b, paneA.width, paneA.height, paneA.view, paneA.ppv, paneA.flip);
  };
  const [p0, p1, p2] = [[0, 0], [W, 0], [0, H]].map(toA);
  return { a: (p1.x - p0.x) / W, b: (p1.y - p0.y) / W, c: (p2.x - p0.x) / H, d: (p2.y - p0.y) / H, e: p0.x, f: p0.y };
}

/** Whether a warp leaves the image where it is (to within `px` pixels over a pane of the given size). */
export function isIdentityWarp(w, width, height, px = 0.5) {
  return Math.abs(w.e) <= px && Math.abs(w.f) <= px &&
    Math.abs(w.a - 1) * width <= px && Math.abs(w.b) * width <= px && Math.abs(w.c) * height <= px && Math.abs(w.d - 1) * height <= px;
}

// ------------------------------------------------------------------------------------- the 3D views

/**
 * kiln-render draws a volume as a box centred at the origin with the extents `normalizedSize` (proportional to its
 * physical size; see js/slice/overlay-3d.js). `world` is {extent (micrometres), size (normalizedSize)}: the length one
 * world unit stands for, and the conversions.
 */
export function worldOf(frame, normalizedSize) {
  const i = frame.extent.indexOf(Math.max(...frame.extent));
  const L = frame.extent[i] / (normalizedSize[i] || 1); // micrometres per world unit
  return { L, centre: frame.centre };
}
const toWorld = (w, p) => [0, 1, 2].map((i) => (p[i] - w.centre[i]) / w.L);
const fromWorld = (w, q) => [0, 1, 2].map((i) => w.centre[i] + q[i] * w.L);

/**
 * A camera pose of A's 3D view ({back, up, distance, target}: kiln's free-rotation camera, js/animate.js readPose) ->
 * the pose of B's that looks at the same point from the same direction, the volume appearing the same size.
 */
export function mapCamera(T, worldA, worldB, pose) {
  const Q = rotationOf(T.matrix), s = scaleOf(T.matrix);
  return {
    back: matVec(Q, pose.back),
    up: matVec(Q, pose.up),
    distance: (pose.distance * s * worldA.L) / worldB.L,
    target: toWorld(worldB, apply(T, fromWorld(worldA, pose.target))),
  };
}
