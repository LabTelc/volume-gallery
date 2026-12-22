import test from "node:test";
import assert from "node:assert/strict";
import { angleDegrees, decodeOne, encodeOne, endIndex, formatAngle, formatPower, liveText, makeMeasure, measureValue, pathLength, pointsOf } from "../js/slice/measure-kinds.js";

const iso = { x: 1, y: 1, z: 1 };
const fmt = (v, unit) => `${+v.toPrecision(4)} ${unit}`;
const P = (x, y, z) => ({ x, y, z });

test("angle: right angle, straight line, and the vertex is the middle point", () => {
  assert.ok(Math.abs(angleDegrees(P(1, 0, 0), P(0, 0, 0), P(0, 1, 0), iso) - 90) < 1e-9);
  assert.ok(Math.abs(angleDegrees(P(-1, 0, 0), P(0, 0, 0), P(1, 0, 0), iso) - 180) < 1e-9);
  assert.ok(Math.abs(angleDegrees(P(1, 0, 0), P(0, 0, 0), P(1, 1, 0), iso) - 45) < 1e-9);
  assert.equal(angleDegrees(P(0, 0, 0), P(0, 0, 0), P(1, 0, 0), iso), null); // a ray with no length
});

test("angle: taken in physical units, so anisotropic voxels do not distort it", () => {
  // the points are one voxel from the vertex along x and along z; z voxels are twice as tall: still 90 degrees, and the
  // angle between (1, 0, 1) and (1, 0, -1) voxel steps is 90 only when the spacing is isotropic
  const sp = { x: 1, y: 1, z: 2 };
  const a = angleDegrees(P(1, 0, 1), P(0, 0, 0), P(1, 0, -1), sp);
  const expected = (2 * Math.atan2(2, 1) * 180) / Math.PI; // each ray is 63.4 degrees from the x axis in physical units
  assert.ok(Math.abs(a - expected) < 1e-9, String(a));
  assert.ok(Math.abs(angleDegrees(P(1, 0, 1), P(0, 0, 0), P(1, 0, -1), iso) - 90) < 1e-9);
});

test("path length is the sum of the segments, with the voxel spacing", () => {
  const pts = [P(0, 0, 0), P(3, 0, 0), P(3, 4, 0)];
  assert.equal(pathLength(pts, iso), 7);
  assert.equal(pathLength(pts, { x: 2, y: 0.5, z: 1 }), 6 + 2);
  assert.equal(pathLength([P(1, 1, 1)], iso), 0);
});

test("a measurement made before kinds existed (a and b only) is a line", () => {
  const old = { id: 1, a: P(0, 0, 0), b: P(3, 4, 0) };
  assert.equal(pointsOf(old).length, 2);
  const v = measureValue(old, iso, "micrometer", fmt);
  assert.equal(v.kind, "line");
  assert.equal(v.value, 5);
  assert.equal(endIndex(old, "a"), 0);
  assert.equal(endIndex(old, "b"), 1);
});

test("measureValue: angle in degrees, path as a length; liveText follows what has been placed", () => {
  const ang = makeMeasure(2, "angle", [P(1, 0, 0), P(0, 0, 0), P(0, 1, 0)]);
  assert.equal(measureValue(ang, iso, "micrometer", fmt).text, "90°");
  assert.equal(ang.name, "Angle 2");
  assert.deepEqual([ang.a, ang.b], [ang.pts[0], ang.pts[2]]);
  assert.equal(endIndex(ang, "b"), 2);
  assert.equal(endIndex(ang, 1), 1);
  assert.equal(endIndex(ang, 3), -1);
  const path = makeMeasure(3, "path", [P(0, 0, 0), P(3, 0, 0), P(3, 4, 0)]);
  assert.equal(measureValue(path, iso, "micrometer", fmt).value, 7);
  assert.equal(path.name, "Path 3");
  assert.equal(liveText("angle", [P(0, 0, 0)], iso, "micrometer", fmt), null);
  assert.equal(liveText("angle", [P(0, 0, 0), P(3, 4, 0)], iso, "micrometer", fmt), "5 micrometer"); // the first arm, until the third point
  assert.equal(liveText("angle", [P(1, 0, 0), P(0, 0, 0), P(0, 1, 0)], iso, "micrometer", fmt), "90°");
  assert.equal(liveText("path", [P(0, 0, 0), P(3, 0, 0), P(3, 4, 0)], iso, "micrometer", fmt), "7 micrometer");
});

test("makeMeasure keeps the accuracy of each point", () => {
  const m = makeMeasure(1, "path", [P(0, 0, 0), P(1, 0, 0), P(2, 0, 0)], [0, 3, 1]);
  assert.equal(m.acc, 3);
  assert.deepEqual(m.accs, [0, 3, 1]);
  assert.equal(m.accB, 1);
});

test("URL form: a line keeps its old format, angles and paths have a prefix, and it round-trips", () => {
  const dims = { x: 100, y: 100, z: 100 };
  const line = makeMeasure(1, "line", [P(1, 2, 3), P(4, 5, 6)]);
  assert.equal(encodeOne(line), "1,2,3,4,5,6");
  assert.deepEqual(decodeOne("1,2,3,4,5,6", dims), { kind: "line", pts: [P(1, 2, 3), P(4, 5, 6)] });
  const ang = makeMeasure(2, "angle", [P(1, 0, 0), P(0, 0, 0), P(0, 1, 0)]);
  assert.equal(encodeOne(ang), "a:1,0,0,0,0,0,0,1,0");
  assert.deepEqual(decodeOne(encodeOne(ang), dims).pts, ang.pts);
  const path = makeMeasure(3, "path", [P(0, 0, 0), P(1.25, 2, 3), P(4, 5, 6), P(7, 8, 9)]);
  assert.deepEqual(decodeOne(encodeOne(path), dims), { kind: "path", pts: path.pts });
});

test("URL form: malformed, wrong point counts and points outside the volume are refused", () => {
  const dims = { x: 10, y: 10, z: 10 };
  for (const bad of ["", "1,2,3", "1,2,3,4,5", "a:1,2,3,4,5,6", "p:1,2,3", "x:1,2,3,4,5,6", "1,2,3,4,5,x", "1,2,3,4,5,11", "a:0,0,0,1,1,1,-1,0,0", "p:" + Array(25).fill("1,1,1").join(",")]) {
    assert.equal(decodeOne(bad, dims), null, bad);
  }
});

test("formatPower: lengths, areas and volumes get a fitting unit", () => {
  assert.equal(formatPower(12000, "micrometer", 1), "12 mm");
  assert.equal(formatPower(500, "micrometer", 1), "500 µm");
  assert.equal(formatPower(2e6, "micrometer", 2), "2 mm²");
  assert.equal(formatPower(12000, "micrometer", 2), "12000 µm²");
  assert.equal(formatPower(2e9, "micrometer", 3), "2 mm³");
  assert.equal(formatPower(3, "voxel", 2), "3 voxel²");
  assert.equal(formatPower(NaN), "—");
  assert.equal(formatAngle(37.456), "37.5°");
  assert.equal(formatAngle(null), "—");
});
