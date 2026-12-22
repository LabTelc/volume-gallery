import test from "node:test";
import assert from "node:assert/strict";
import { PaneGeometry } from "../js/slice/geometry.js";
import { StatsAccumulator, decodeRois, describeRoi, encodeRois, forEachSpan, makeRoi, movedPoints, roiCsv, roiIndex, roiOutline, shapeInPlane, shapeMetrics } from "../js/slice/roi.js";

const P = (x, y, z) => ({ x, y, z });
const covered = (shape, w, h) => { const s = new Set(); forEachSpan(shape, w, h, (j, x0, x1) => { for (let i = x0; i < x1; i++) s.add(`${i},${j}`); }); return s; };

test("rect: the pixels whose centres are inside; the left / top edge counts, the right / bottom edge does not", () => {
  const s = covered({ type: "rect", a0: 1, b0: 2, a1: 4, b1: 4 }, 10, 10);
  assert.equal(s.size, 6); // 3 columns x 2 rows
  assert.ok(s.has("1,2") && s.has("3,3") && !s.has("4,2") && !s.has("1,4"));
  assert.equal(covered({ type: "rect", a0: 0.5, b0: 0.5, a1: 1.5, b1: 1.5 }, 4, 4).size, 1); // one centre, (0.5, 0.5)
  // two rectangles that share an edge share no pixel
  const l = covered({ type: "rect", a0: 0, b0: 0, a1: 2.3, b1: 3 }, 8, 8), r = covered({ type: "rect", a0: 2.3, b0: 0, a1: 5, b1: 3 }, 8, 8);
  assert.equal([...l].filter((k) => r.has(k)).length, 0);
  assert.equal(l.size + r.size, 15);
});

test("shapes are clipped to the image", () => {
  assert.equal(covered({ type: "rect", a0: -5, b0: -5, a1: 100, b1: 100 }, 4, 3).size, 12);
  assert.equal(covered({ type: "rect", a0: 20, b0: 20, a1: 30, b1: 30 }, 4, 3).size, 0);
  assert.equal(covered({ type: "ellipse", cx: 2, cy: 2, rx: 100, ry: 100 }, 4, 4).size, 16);
});

test("ellipse: close to pi r^2 pixels, symmetric, and a circle's pixels are inside it", () => {
  const n = covered({ type: "ellipse", cx: 50, cy: 50, rx: 20, ry: 20 }, 100, 100).size;
  assert.ok(Math.abs(n - Math.PI * 400) < 40, String(n));
  for (const k of covered({ type: "ellipse", cx: 10, cy: 10, rx: 5, ry: 3 }, 30, 30)) {
    const [i, j] = k.split(",").map(Number);
    assert.ok(((i + 0.5 - 10) / 5) ** 2 + ((j + 0.5 - 10) / 3) ** 2 <= 1 + 1e-9);
  }
  assert.equal(covered({ type: "ellipse", cx: 5, cy: 5, rx: 0, ry: 3 }, 10, 10).size, 0);
});

test("polygon: a triangle, a concave shape, and a polygon equal to a rectangle agree with the rectangle", () => {
  const tri = covered({ type: "polygon", pts: [[0, 0], [10, 0], [0, 10]] }, 12, 12).size;
  assert.ok(Math.abs(tri - 50) <= 6, String(tri));
  const sq = covered({ type: "polygon", pts: [[1, 2], [4, 2], [4, 4], [1, 4]] }, 10, 10);
  const rc = covered({ type: "rect", a0: 1, b0: 2, a1: 4, b1: 4 }, 10, 10);
  assert.deepEqual([...sq].sort(), [...rc].sort());
  // an L shape: 4x4 minus a 2x2 notch
  const L = covered({ type: "polygon", pts: [[0, 0], [4, 0], [4, 2], [2, 2], [2, 4], [0, 4]] }, 8, 8);
  assert.equal(L.size, 12);
  assert.ok(!L.has("3,3") && L.has("1,3") && L.has("3,1"));
  assert.equal(covered({ type: "polygon", pts: [[0, 0], [5, 5]] }, 8, 8).size, 0); // not a polygon
});

test("shapeMetrics: rectangle, ellipse and polygon area and perimeter", () => {
  assert.deepEqual(shapeMetrics({ type: "rect", a0: 0, b0: 0, a1: 3, b1: 2 }), { area: 6, perimeter: 10 });
  const c = shapeMetrics({ type: "ellipse", cx: 0, cy: 0, rx: 2, ry: 2 });
  assert.ok(Math.abs(c.area - 4 * Math.PI) < 1e-9 && Math.abs(c.perimeter - 4 * Math.PI) < 1e-9);
  const p = shapeMetrics({ type: "polygon", pts: [[0, 0], [4, 0], [4, 3]] });
  assert.equal(p.area, 6);
  assert.equal(p.perimeter, 12);
});

test("statistics: mean, sample SD, min, max, median of a known set", () => {
  const acc = new StatsAccumulator();
  acc.addRange([2, 4, 4, 4, 5, 5, 7, 9], 0, 8);
  const r = acc.result();
  assert.equal(r.count, 8);
  assert.equal(r.mean, 5);
  assert.ok(Math.abs(r.sd - Math.sqrt(32 / 7)) < 1e-12);
  assert.equal(r.min, 2);
  assert.equal(r.max, 9);
  assert.equal(r.median, 4.5);
  assert.equal(r.sum, 40);
  assert.ok(r.medianExact);
});

test("statistics: stable for 16-bit data with a high mean, and across several additions", () => {
  const acc = new StatsAccumulator();
  const a = new Uint16Array([60000, 60001, 60002]), b = new Uint16Array([60003, 60004]);
  acc.addRange(a, 0, 3);
  acc.addRange(b, 0, 2);
  const r = acc.result();
  assert.equal(r.mean, 60002);
  assert.ok(Math.abs(r.sd - Math.sqrt(2.5)) < 1e-9);
  assert.equal(r.median, 60002);
  const one = new StatsAccumulator();
  one.addRange([5], 0, 1);
  assert.equal(one.result().sd, 0);
  assert.equal(new StatsAccumulator().result().count, 0);
  assert.ok(Number.isNaN(new StatsAccumulator().result().mean));
});

test("statistics: NaN values (float data) are skipped, and a large set keeps an almost exact median", () => {
  const acc = new StatsAccumulator();
  acc.addRange([1, NaN, 3], 0, 3);
  assert.equal(acc.result().count, 2);
  const big = new StatsAccumulator();
  const n = 3_000_000;
  const data = new Float32Array(n);
  for (let i = 0; i < n; i++) data[i] = i % 1000;
  big.addRange(data, 0, n);
  const r = big.result();
  assert.equal(r.count, n);
  assert.ok(!r.medianExact);
  assert.ok(Math.abs(r.median - 499.5) < 5, String(r.median));
  assert.ok(Math.abs(r.mean - 499.5) < 1e-6);
});

test("addShape reads the rows of a plane image", () => {
  const plane = { width: 4, height: 3, data: new Uint8Array([0, 1, 2, 3, 10, 11, 12, 13, 20, 21, 22, 23]) };
  const acc = new StatsAccumulator();
  const n = acc.addShape(plane, { type: "rect", a0: 1, b0: 1, a1: 3, b1: 3 }); // columns 1-2, rows 1-2
  assert.equal(n, 4);
  assert.equal(acc.result().sum, 11 + 12 + 21 + 22);
});

test("describeRoi: area, volume and equivalent diameter in physical units", () => {
  const stats = { count: 400, mean: 1, sd: 0, min: 1, max: 1, median: 1, sum: 400, medianExact: true };
  const d = describeRoi({ stats, pixel: 0.5, thickness: 2, slices: 1, metrics: { area: 400, perimeter: 80 } });
  assert.equal(d.area, 100);       // 400 pixels of 0.25
  assert.equal(d.volume, 200);     // x thickness 2
  assert.equal(d.perimeter, 40);
  assert.ok(Math.abs(d.equivalentDiameter - 2 * Math.sqrt(100 / Math.PI)) < 1e-9);
  const stack = describeRoi({ stats: { ...stats, count: 1200 }, pixel: 0.5, thickness: 2, slices: 3, metrics: { area: 400, perimeter: 80 } });
  assert.equal(stack.area, 100);   // the area of one slice
  assert.equal(stack.volume, 600);
});

test("a ROI on an axis-aligned slice maps to the pane's image and back", () => {
  const dims = { x: 40, y: 30, z: 20 }, spacing = { x: 1, y: 1, z: 1 };
  const roi = makeRoi(1, "rect", "xy", [P(5.3, 6.1, 4.2), P(15.8, 12.4, 4.9)]);
  assert.equal(roiIndex(roi), 4);
  assert.deepEqual(roi.pts.map((p) => p.z), [4.5, 4.5]); // on the centre of the layer
  const geom = new PaneGeometry({ axis: "xy", pos: { x: 10, y: 10, z: 4.5 }, dims, spacing });
  const shape = shapeInPlane(roi, geom);
  assert.equal(shape.type, "rect");
  assert.ok(Math.abs(shape.a0 - 5.3) < 1e-9 && Math.abs(shape.b1 - 12.4) < 1e-9);
  const ell = shapeInPlane(makeRoi(2, "ellipse", "xy", [P(0, 0, 4), P(10, 20, 4)]), geom);
  assert.deepEqual([ell.cx, ell.cy, ell.rx, ell.ry], [5, 10, 5, 10]);
  // the XZ pane: columns are x, rows are z, the layer is y
  const xz = makeRoi(3, "rect", "xz", [P(2, 7.9, 3), P(6, 7.1, 8)]);
  assert.equal(roiIndex(xz), 7);
  assert.equal(xz.pts[0].y, 7.5);
  const g2 = new PaneGeometry({ axis: "xz", pos: { x: 10, y: 7.5, z: 10 }, dims, spacing });
  const s2 = shapeInPlane(xz, g2);
  assert.ok(Math.abs(s2.a0 - 2) < 1e-9 && Math.abs(s2.a1 - 6) < 1e-9 && Math.abs(s2.b1 - s2.b0 - 5) < 1e-9);
});

test("a polygon keeps at most 32 vertices; a rectangle only its two corners", () => {
  const many = Array.from({ length: 40 }, (_, i) => P(i, i % 5, 1));
  assert.equal(makeRoi(1, "polygon", "xy", many).pts.length, 32);
  assert.equal(makeRoi(2, "rect", "xy", [P(1, 1, 1), P(2, 2, 1), P(3, 3, 1)]).pts.length, 2);
});

test("roiOutline: 3D points of the rectangle, ellipse and polygon, all on the slice", () => {
  const rect = roiOutline(makeRoi(1, "rect", "yz", [P(7, 1, 2), P(7, 5, 6)]));
  assert.equal(rect.length, 4);
  assert.ok(rect.every((p) => p.x === 7.5));
  assert.deepEqual(rect.map((p) => [p.y, p.z]), [[1, 2], [5, 2], [5, 6], [1, 6]]);
  const e = roiOutline(makeRoi(2, "ellipse", "xy", [P(0, 0, 3), P(10, 4, 3)]), 8);
  assert.equal(e.length, 8);
  assert.ok(e.every((p) => p.z === 3.5));
  assert.ok(e.some((p) => Math.abs(p.x - 10) < 1e-9 && Math.abs(p.y - 2) < 1e-9));
  assert.equal(roiOutline(makeRoi(3, "polygon", "xy", [P(0, 0, 0), P(1, 0, 0), P(1, 1, 0)])).length, 3);
});

test("movedPoints moves one corner, on the same slice", () => {
  const roi = makeRoi(1, "rect", "xy", [P(1, 1, 2), P(4, 4, 2)]);
  const pts = movedPoints(roi, 1, P(9, 8, 77));
  assert.deepEqual(pts[1], P(9, 8, 2.5));
  assert.deepEqual(pts[0], roi.pts[0]);
});

test("URL form: round trip, and bad entries are dropped", () => {
  const dims = { x: 50, y: 50, z: 50 };
  const list = [makeRoi(1, "rect", "xy", [P(1, 2, 3), P(4, 5, 3)], 5), makeRoi(2, "polygon", "xz", [P(1, 2, 3), P(4, 2, 5), P(4, 2, 9)]), makeRoi(3, "ellipse", "yz", [P(1, 2, 3), P(1, 6, 9)])];
  const text = encodeRois(list);
  const back = decodeRois(text, dims);
  assert.equal(back.length, 3);
  assert.deepEqual(back.map((r) => [r.kind, r.plane, r.thickness]), [["rect", "xy", 5], ["polygon", "xz", 1], ["ellipse", "yz", 1]]);
  assert.deepEqual(back[0].pts, list[0].pts);
  for (const bad of ["", "r:xy,1,1,2,3", "r:ab,1,1,2,3,4,5,6", "g:xy,1,1,2,3,4,5,6", "r:xy,1,1,2,3,4,5,99", "z:xy,1,1,2,3,4,5,6", "r:xy,1,1,2,3,4,5,x"]) assert.deepEqual(decodeRois(bad, dims), [], bad);
  assert.equal(decodeRois("r:xy,999,1,2,3,4,5,3", dims)[0].thickness, 201);
});

test("CSV of regions: statistics where they are known", () => {
  const roi = makeRoi(1, "rect", "xy", [P(0, 0, 2), P(2, 2, 2)]);
  const csv = roiCsv([roi, makeRoi(2, "ellipse", "xy", [P(0, 0, 2), P(2, 2, 2)])], (id) => (id === 1 ? { count: 4, area: 4, volume: 4, mean: 2.5, sd: 1, min: 1, max: 4, median: 2.5 } : undefined), "micrometer");
  const rows = csv.split("\n");
  assert.equal(rows.length, 3);
  assert.match(rows[0], /^id,name,kind,plane,slice,thickness \(slices\),voxels,area \(micrometer\^2\),volume \(micrometer\^3\),mean/);
  assert.match(rows[1], /^1,"Rectangle 1",rectangle,xy,2,1,4,4,4,2\.5,1,1,4,2\.5,,$/);   // (perimeter, equivalent diameter: not in these stats)
  assert.match(rows[2], /,,,,,,,,$/);
});
