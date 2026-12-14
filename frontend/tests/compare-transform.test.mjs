// The maths of the dual dataset comparison (js/compare/transform.js): landmark fitting, slider values, and how A's
// cursor, planes and pane views map to B's.
import test from "node:test";
import assert from "node:assert/strict";
import {
  apply, fitLandmarks, mapCamera, worldOf, fitTranslation, frameOf, fromParams, identity, insideVolume, invert, mapCursor, mapOrientation,
  heldImageWarp, isIdentityWarp, mapView, physToVoxel, residuals, rotationOf, scaleOf, spansPlane, toParams, unitFactor, voxelToPhys,
} from "../js/compare/transform.js";
import { PaneGeometry, eulerToMatrix, fitScale, paneFrame } from "../js/slice/geometry.js";

const close = (a, b, eps = 1e-6, msg = "") => assert.ok(Math.abs(a - b) <= eps, `${msg} ${a} != ${b}`);
const closeVec = (a, b, eps = 1e-6) => { assert.equal(a.length, b.length); a.forEach((v, i) => close(v, b[i], eps, `[${i}]`)); };

// A fixed pseudo-random sequence (the fits must not depend on the run)
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32; };
}

const known = () => {
  const Q = eulerToMatrix(12, -25, 40);
  return { matrix: Q.map((c) => c * 1.7), translation: [30, -12, 5] };
};

test("units: volume.json's unit in micrometres, unknown ones taken as micrometres", () => {
  assert.equal(unitFactor("mm"), 1000);
  assert.equal(unitFactor("Micrometer"), 1);
  assert.equal(unitFactor("nm"), 0.001);
  assert.equal(unitFactor(undefined), 1);
  assert.equal(unitFactor("furlong"), 1);
});

test("a frame is in micrometres and does not depend on the level", () => {
  const f0 = frameOf({ dims: { x: 100, y: 50, z: 20 }, spacing: { x: 0.01, y: 0.01, z: 0.02 }, unit: "mm" });
  const f1 = frameOf({ dims: { x: 50, y: 25, z: 10 }, spacing: { x: 0.02, y: 0.02, z: 0.04 }, unit: "mm" });
  closeVec(f0.extent, [1000, 500, 400]);
  closeVec(f0.extent, f1.extent);
  closeVec(f0.centre, [500, 250, 200]);
  closeVec(voxelToPhys(f0, { x: 10, y: 10, z: 10 }), voxelToPhys(f1, { x: 5, y: 5, z: 5 }));
  assert.deepEqual(physToVoxel(f0, [500, 250, 200]), { x: 50, y: 25, z: 10 });
  assert.ok(insideVolume(f0, { x: 1, y: 1, z: 20 }) && !insideVolume(f0, { x: -1, y: 1, z: 1 }));
});

test("the fit recovers a known similarity transform exactly from noiseless pairs", () => {
  const T = known();
  const r = rng(1);
  const pairs = Array.from({ length: 6 }, () => { const a = [r() * 500, r() * 400, r() * 300]; return { a, b: apply(T, a) }; });
  const fit = fitLandmarks(pairs);
  closeVec(fit.matrix, T.matrix, 1e-9);
  closeVec(fit.translation, T.translation, 1e-7);
  close(scaleOf(fit.matrix), 1.7, 1e-12);
  const { res, rms } = residuals(fit, pairs);
  assert.ok(res.every((x) => x < 1e-8) && rms < 1e-8);
});

test("three pairs are enough; with noise the residuals show which pair is off", () => {
  const T = known();
  const pts = [[0, 0, 0], [200, 0, 0], [0, 150, 0], [0, 0, 120], [80, 90, 60]];
  const pairs = pts.map((a) => ({ a, b: apply(T, a) }));
  closeVec(fitLandmarks(pairs.slice(0, 3)).matrix, T.matrix, 1e-9);
  pairs[4] = { ...pairs[4], b: pairs[4].b.map((v, i) => v + (i === 0 ? 40 : 0)) }; // one pair picked badly
  const { res, rms } = residuals(fitLandmarks(pairs), pairs);
  const worst = res.indexOf(Math.max(...res));
  assert.equal(worst, 4);
  assert.ok(rms > 1 && rms < 40);
});

test("a rigid fit keeps the scale at 1", () => {
  const Q = eulerToMatrix(0, 0, 30);
  const T = { matrix: Q, translation: [5, 6, 7] };
  const pairs = [[0, 0, 0], [100, 0, 0], [0, 100, 0], [0, 0, 100]].map((a) => ({ a, b: apply(T, a) }));
  const fit = fitLandmarks(pairs, { scale: false });
  close(scaleOf(fit.matrix), 1, 1e-12);
  closeVec(fit.matrix, Q, 1e-9);
  // the same pairs scaled: a rigid fit cannot follow, a similarity fit can
  const scaled = pairs.map((p) => ({ a: p.a, b: p.b.map((v) => v * 2) }));
  assert.ok(residuals(fitLandmarks(scaled, { scale: false }), scaled).rms > 10);
  assert.ok(residuals(fitLandmarks(scaled), scaled).rms < 1e-8);
});

test("too few or collinear pairs are refused with a sentence", () => {
  assert.throws(() => fitLandmarks([{ a: [0, 0, 0], b: [0, 0, 0] }]), /at least 3/);
  const line = [0, 1, 2, 3].map((i) => ({ a: [i * 10, i * 10, 0], b: [i * 10, i * 10, 5] }));
  assert.throws(() => fitLandmarks(line), /one line/);
  assert.equal(spansPlane([[0, 0, 0], [1, 0, 0], [0, 1, 0]]), true);
});

test("one or two pairs move B without turning it", () => {
  const T0 = { matrix: eulerToMatrix(0, 0, 10), translation: [0, 0, 0] };
  const pairs = [{ a: [10, 10, 10], b: [50, 60, 70] }];
  const T = fitTranslation(T0, pairs);
  assert.deepEqual(T.matrix, T0.matrix);
  closeVec(apply(T, [10, 10, 10]), [50, 60, 70]);
  assert.equal(fitTranslation(T0, []), T0);
});

test("slider values and the transform turn into each other, about the volumes' centres", () => {
  const fa = frameOf({ dims: { x: 200, y: 100, z: 50 }, spacing: { x: 2, y: 2, z: 4 }, unit: "um" });
  const fb = frameOf({ dims: { x: 64, y: 64, z: 64 }, spacing: { x: 0.005, y: 0.005, z: 0.005 }, unit: "mm" });
  // all zero: B's centre on A's
  closeVec(apply(fromParams({}, fa, fb), fa.centre), fb.centre);
  const p = { rx: 10, ry: -20, rz: 35, s: 1.25, tx: 12, ty: -3, tz: 7.5 };
  const T = fromParams(p, fa, fb);
  const back = toParams(T, fa, fb);
  for (const k of Object.keys(p)) close(back[k], p[k], 1e-6, k);
  closeVec(apply(T, fa.centre), [fb.centre[0] + 12, fb.centre[1] - 3, fb.centre[2] + 7.5]);
  assert.deepEqual(toParams(identity(), fa, fa), { rx: 0, ry: 0, rz: 0, s: 1, tx: 0, ty: 0, tz: 0 });
});

test("the inverse takes B back to A", () => {
  const T = known();
  const Ti = invert(T);
  closeVec(apply(Ti, apply(T, [1, 2, 3])), [1, 2, 3], 1e-9);
  close(scaleOf(Ti.matrix), 1 / 1.7, 1e-12);
  closeVec(rotationOf(Ti.matrix), [0, 3, 6, 1, 4, 7, 2, 5, 8].map((i) => rotationOf(T.matrix)[i]), 1e-12);
});

test("A's cursor and planes map to the same anatomy in B", () => {
  const fa = frameOf({ dims: { x: 100, y: 100, z: 100 }, spacing: { x: 1, y: 1, z: 1 } });
  const fb = frameOf({ dims: { x: 50, y: 50, z: 50 }, spacing: { x: 2, y: 2, z: 2 } });
  // B is A turned by 90 degrees about z (about the centres)
  const T = fromParams({ rz: 90 }, fa, fb);
  const posB = mapCursor(T, fa, fb, { x: 75, y: 50, z: 50 });
  close(posB.x, 25, 1e-9); close(posB.y, 37.5, 1e-9); close(posB.z, 25, 1e-9);
  const RB = mapOrientation(T, eulerToMatrix(0, 0, 0));
  // the XY pane of B now runs along A's turned axes: its u is B's y
  closeVec(paneFrame("xy", RB, 0).u, [0, 1, 0], 1e-12);
  closeVec(paneFrame("xy", RB, 0).n, [0, 0, 1], 1e-12);
});

test("a pane of B is zoomed and panned to show what A's shows, at the same size on screen", () => {
  const infoA = { dims: { x: 120, y: 80, z: 60 }, spacing: { x: 1, y: 1, z: 1 }, unit: "um" };
  const infoB = { dims: { x: 60, y: 60, z: 60 }, spacing: { x: 0.003, y: 0.003, z: 0.003 }, unit: "mm" }; // 3 um voxels
  const fa = frameOf(infoA), fb = frameOf(infoB);
  const T = fromParams({ rz: 30, s: 1.5, tx: 4, ty: -6 }, fa, fb);
  const posA = { x: 60.5, y: 40.5, z: 30.5 };
  const W = 640, H = 480;
  const geomA = new PaneGeometry({ axis: "xy", pos: posA, dims: infoA.dims, spacing: infoA.spacing });
  const RB = mapOrientation(T, eulerToMatrix(0, 0, 0));
  const posB = mapCursor(T, fa, fb, posA);
  const geomB = new PaneGeometry({ axis: "xy", R: RB, pos: posB, dims: infoB.dims, spacing: infoB.spacing });
  const viewA = { zoom: 2, centerU: 10, centerV: -5 };
  const fitA = fitScale(geomA.baseExt, W, H), fitB = fitScale(geomB.baseExt, W, H);
  const viewB = mapView(T, { geom: geomA, frame: fa, view: viewA, fit: fitA }, { geom: geomB, frame: fb, fit: fitB });
  // what sits at the centre of A's pane sits at the centre of B's
  const centreA = geomA.unproject(geomA.width / 2 + viewA.centerU, geomA.height / 2 + viewA.centerV);
  const centreB = geomB.unproject(geomB.width / 2 + viewB.centerU, geomB.height / 2 + viewB.centerV);
  // (in the plane exactly; along its normal within half a voxel of B: an axis-aligned plane shows a stored slice)
  const got = voxelToPhys(fb, centreB), want = apply(T, voxelToPhys(fa, centreA));
  closeVec(got.slice(0, 2), want.slice(0, 2), 1e-6);
  close(got[2], want[2], fb.sp[2] / 2 + 1e-9);
  // one screen pixel of B covers 1.5 times the micrometres one of A covers
  const umA = (geomA.pixel * fa.k) / (fitA * viewA.zoom), umB = (geomB.pixel * fb.k) / (fitB * viewB.zoom);
  close(umB / umA, 1.5, 1e-9);
  // and back again
  const viewA2 = mapView(invert(T), { geom: geomB, frame: fb, view: viewB, fit: fitB }, { geom: geomA, frame: fa, fit: fitA });
  close(viewA2.zoom, viewA.zoom, 1e-9); close(viewA2.centerU, viewA.centerU, 1e-6); close(viewA2.centerV, viewA.centerV, 1e-6);
});

test("SliceState.setFrame turns B's planes and moves its cursor as A's dictate", async () => {
  const { SliceState } = await import("../js/slice/cursor.js");
  const st = new SliceState({ dims: { x: 50, y: 50, z: 50 }, spacing: { x: 1, y: 1, z: 1 }, dtype: "uint8" });
  const seen = [];
  st.on("orientation", (e) => seen.push(["orientation", e.source]));
  st.on("cursor", (e) => seen.push(["cursor", e.source]));
  const R = eulerToMatrix(0, 0, 90);
  st.setFrame({ R, psi: { xy: 0.1 }, pos: { x: 10.25, y: 20, z: 30 } }, "link");
  closeVec(st.R, R, 1e-12);
  assert.equal(st.psi.xy, 0.1);
  assert.deepEqual(st.pos, { x: 10.25, y: 20, z: 30 });
  assert.deepEqual(seen, [["orientation", "link"], ["cursor", "link"]]);
  seen.length = 0;
  st.setFrame({ R, psi: { xy: 0.1 }, pos: { x: 10.25, y: 20, z: 30 } }, "link"); // nothing changed: no events
  assert.deepEqual(seen, []);
  st.setFrame({ pos: { x: 999, y: -5, z: 1 } }); // clamped to the volume like any cursor
  assert.ok(st.pos.x < 50 && st.pos.y === 0);
});

test("A's 3D camera maps to a camera of B that sees the same point from the same side, at the same size", () => {
  const fa = frameOf({ dims: { x: 200, y: 100, z: 100 }, spacing: { x: 1, y: 1, z: 1 } });
  const fb = frameOf({ dims: { x: 100, y: 100, z: 100 }, spacing: { x: 4, y: 4, z: 4 } });
  const wa = worldOf(fa, [1, 0.5, 0.5]), wb = worldOf(fb, [1, 1, 1]);
  assert.equal(wa.L, 200); assert.equal(wb.L, 400);
  const T = fromParams({ rz: 90, s: 2, tx: 10 }, fa, fb);
  const pose = { back: [0, 0, 1], up: [0, 1, 0], distance: 3, target: [0.1, 0, 0] };
  const out = mapCamera(T, wa, wb, pose);
  closeVec(out.back, [0, 0, 1], 1e-12);
  closeVec(out.up, [-1, 0, 0], 1e-12);
  close(out.distance, (3 * 2 * 200) / 400, 1e-12);
  // the target: 20 um right of A's centre -> turned to +y, doubled, shifted by 10 um in x, in B's world units
  closeVec(out.target, [10 / 400, 40 / 400, 0], 1e-12);
});

test("a held slice of B is moved on screen to where the alignment puts it", () => {
  const infoA = { dims: { x: 100, y: 100, z: 60 }, spacing: { x: 2, y: 2, z: 2 } };
  const infoB = { dims: { x: 80, y: 80, z: 50 }, spacing: { x: 3, y: 3, z: 3 } };
  const fa = frameOf(infoA), fb = frameOf(infoB);
  const W = 400, H = 300, flip = { u: 1, v: 1 };
  const pane = (info, frame, R, pos, view) => {
    const geom = new PaneGeometry({ axis: "xy", R, pos, dims: info.dims, spacing: info.spacing });
    const s = fitScale(geom.baseExt, W, H) * view.zoom;
    return { geom, frame, flip, width: W, height: H, ppv: { u: s, v: s },
      view: { ...view, centerU: geom.width / 2 + view.centerU, centerV: geom.height / 2 + view.centerV } };
  };
  const T0 = fromParams({ rz: 20, tx: 5 }, fa, fb);
  const posA = { x: 50, y: 50, z: 30 }, viewA = { zoom: 1.5, centerU: 4, centerV: -3 };
  const A = pane(infoA, fa, eulerToMatrix(0, 0, 0), posA, viewA);
  // B as linking leaves it for T0: the same plane, the same view
  const RB = mapOrientation(T0, eulerToMatrix(0, 0, 0));
  const g0 = new PaneGeometry({ axis: "xy", R: RB, pos: mapCursor(T0, fa, fb, posA), dims: infoB.dims, spacing: infoB.spacing });
  const vB = mapView(T0, { geom: A.geom, frame: fa, view: viewA, fit: fitScale(A.geom.baseExt, W, H) }, { geom: g0, frame: fb, fit: fitScale(g0.baseExt, W, H) });
  const B = pane(infoB, fb, RB, mapCursor(T0, fa, fb, posA), vB);
  // linked: nothing to move
  assert.ok(isIdentityWarp(heldImageWarp(T0, A, B), W, H, 1e-6));
  // B turned 10 degrees more about Z: the held image turns by 10 degrees on screen, at the same size
  const T1 = fromParams({ ...toParams(T0, fa, fb), rz: 30 }, fa, fb);
  const w = heldImageWarp(T1, A, B);
  close(Math.hypot(w.a, w.b), 1, 1e-9);
  close(Math.abs(Math.atan2(w.b, w.a) * 180 / Math.PI), 10, 1e-6);
  close(w.a * w.d - w.b * w.c, 1, 1e-9);
  // B scaled up 2x: the held image shrinks to half on screen (A's point lands at half the distance)
  const T2 = fromParams({ ...toParams(T0, fa, fb), s: 2 }, fa, fb);
  close(Math.sqrt(Math.abs(heldImageWarp(T2, A, B).a * heldImageWarp(T2, A, B).d - heldImageWarp(T2, A, B).b * heldImageWarp(T2, A, B).c)), 0.5, 1e-9);
});
