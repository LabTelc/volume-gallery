import test from "node:test";
import assert from "node:assert/strict";
import {
  boxSpec, boxVoxels, cleanShape, moved, polygonFrom, regionFromRoi, sameSlice, shapeFromDrag, sizeText, sliceLine, sliceRange,
  sliceSections, withFace, withKind, withPoint, wireframe,
} from "../js/slice/region-geom.js";
import { paneRegionSvg } from "../js/slice/region-svg.js";
import { makeRoi } from "../js/slice/roi.js";

// slice regions (rectangle, ellipse, polygon) as regions: helpers/region_voxels.SliceVoxels on the server
const RECT = { plane: "xz", index: 20, thickness: 4, points: [[10, 30], [50, 60]] };   // (u = x, v = z, normal y)
const SP = { x: 1, y: 1, z: 1 };

test("a slice region reaches through its thickness, centred on its slice, and has a box like the others", () => {
  assert.deepEqual(sliceRange(RECT), [19, 23]);                 // (4 slices: one below, two above)
  assert.deepEqual(sliceRange({ ...RECT, thickness: 1 }), [20, 21]);
  assert.deepEqual(boxSpec("rectangle", RECT), { center: [30, 21, 45], half: [20, 2, 15] });
  assert.equal(boxVoxels(RECT, "rectangle"), 40 * 4 * 30);
});

test("its own pane shows its outline within its thickness; the others the bands where their slice crosses it", () => {
  assert.equal(sliceSections("rectangle", RECT, "xz", 18.5).length, 0);
  assert.deepEqual(sliceSections("rectangle", RECT, "xz", 22.5), [{ type: "rect", cu: 30, cv: 45, hu: 20, hv: 15 }]);
  // the XY pane at z = 40.5: the rectangle's x extent, through y 19..23 (the XY pane's u = x, v = y)
  assert.deepEqual(sliceSections("rectangle", RECT, "xy", 40.5), [{ type: "rect", cu: 30, hu: 20, cv: 21, hv: 2 }]);
  assert.deepEqual(sliceSections("rectangle", RECT, "xy", 70.5), []);
  // the YZ pane at x = 30.5 (u = y, v = z): z 30..60
  assert.deepEqual(sliceSections("rectangle", RECT, "yz", 30.5), [{ type: "rect", cu: 21, hu: 2, cv: 45, hv: 15 }]);
  const ell = sliceSections("ellipse", RECT, "xy", 45);
  assert.equal(ell.length, 1);
  assert.ok(Math.abs(ell[0].hu - 20) < 1e-9);                // (through the middle: its full width)
  // a U-shaped polygon: two bands on a line through its arms
  const u = { points: [[0, 0], [30, 0], [30, 30], [20, 30], [20, 10], [10, 10], [10, 30], [0, 30]] };
  assert.deepEqual(sliceLine("polygon", u, 1, 20), [[0, 10], [20, 30]]);
  assert.deepEqual(sliceLine("polygon", u, 1, 5), [[0, 30]]);
});

test("drawn, moved, sized and turned into another slice kind as the server stores it", () => {
  const a = { x: 10.123, y: 20.7, z: 30 }, b = { x: 50, y: 20.2, z: 60.456 };
  assert.deepEqual(shapeFromDrag("rectangle", "xz", b, a, SP), { kind: "rectangle", spec: { plane: "xz", index: 20, thickness: 1, points: [[10.12, 30], [50, 60.46]] } });
  assert.equal(shapeFromDrag("ellipse", "xy", a, { ...a, x: 10.3 }, SP), null);
  assert.deepEqual(moved(RECT, { x: 1, y: -3, z: 2 }, "rectangle"), { ...RECT, index: 17, points: [[11, 32], [51, 62]] });
  assert.deepEqual(withFace(RECT, "y", 1, 30, "rectangle"), { ...RECT, index: 24, thickness: 11 });       // (19..30)
  assert.deepEqual(withFace(RECT, "y", -1, 22, "rectangle"), { ...RECT, index: 22, thickness: 1 });       // (at most up to the other end)
  assert.deepEqual(withFace(RECT, "x", 1, 90, "rectangle").points, [[10, 30], [90, 60]]);
  const tri = { plane: "xy", index: 3, thickness: 1, points: [[0, 0], [10, 0], [0, 10]] };
  assert.deepEqual(withFace(tri, "x", 1, 20, "polygon").points, [[0, 0], [20, 0], [0, 10]]);           // (stretched)
  assert.deepEqual(withPoint(tri, 2, 5.555, 12).points[2], [5.56, 12]);
  assert.equal(withKind(RECT, "polygon", "ellipse").points.length, 24);
  assert.equal(withKind(RECT, "polygon", "rectangle").points.length, 4);
  assert.deepEqual(withKind(withKind(RECT, "polygon", "rectangle"), "ellipse", "polygon").points, RECT.points);
  assert.deepEqual(cleanShape({ ...RECT, thickness: 900, points: [[50, 60], [10, 30]] }, "ellipse"), { ...RECT, thickness: 900 });
  const poly = polygonFrom("yz", [{ x: 4.7, y: 1, z: 2 }, { x: 4.2, y: 9, z: 2 }, { x: 4, y: 5, z: 8 }]);
  assert.deepEqual(poly, { kind: "polygon", spec: { plane: "yz", index: 4, thickness: 1, points: [[1, 2], [9, 2], [5, 8]] } });
});

test("a 3D wireframe of its prism, and its size in words", () => {
  const w = wireframe("rectangle", RECT);
  assert.equal(w.length, 2 + 4);
  assert.deepEqual(w[0].pts[0], { x: 10, y: 19, z: 30 });
  assert.deepEqual(w[1].pts[2], { x: 50, y: 23, z: 60 });
  assert.equal(sizeText("rectangle", RECT, { x: 2, y: 2, z: 2 }, "micrometer"), "rectangle 80 \u00b5m \u00d7 60 \u00b5m on XZ slice 21, 4 slices thick");
});

test("a link's slice region becomes the same region, and one saved before is recognised", () => {
  const roi = makeRoi(3, "rect", "xz", [{ x: 10, y: 20.9, z: 30 }, { x: 50, y: 20.9, z: 60 }], 4);
  const want = regionFromRoi(roi);
  assert.deepEqual(want, { name: "Rectangle 3", kind: "rectangle", spec: RECT });
  assert.ok(sameSlice({ kind: "rectangle", spec: { ...RECT } }, want));
  assert.ok(!sameSlice({ kind: "ellipse", spec: RECT }, want));
  assert.ok(!sameSlice({ kind: "rectangle", spec: { ...RECT, thickness: 3 } }, want));
});

test("the panes draw it, with handles to move and size it, and a polygon's corners", () => {
  const geom = { axis: "xz", point: [0, 20.5, 0], spacing: { x: 1, y: 1, z: 1 }, project: (p) => ({ a: p.x, b: p.z }) };
  const common = { geom, width: 200, height: 200, view: { cx: 0, cy: 0, zoom: 1 }, ppv: 1, flip: { h: false, v: false } };
  const poly = { id: 7, kind: "polygon", spec: { plane: "xz", index: 20, thickness: 1, points: [[0, 0], [10, 0], [0, 10]] }, color: "#ff0000", name: "P", editable: true, stats: null };
  const out = paneRegionSvg({ ...common, regions: [poly], selected: 7, editing: true });
  assert.match(out.svg, /<path/);
  const what = out.handles.map((h) => h.what);
  assert.equal(what.filter((w) => w === "point").length, 3);
  assert.equal(what.filter((w) => w === "face").length, 4);
  assert.ok(what.includes("center") && !what.includes("turn"));
  const off = paneRegionSvg({ ...common, geom: { ...geom, point: [0, 25.5, 0] }, regions: [poly], selected: null, editing: true });
  assert.equal(off.svg, "");                                   // (another slice, not selected: nothing)
  const draft = paneRegionSvg({ ...common, regions: [], draft: { open: true, pts: [[1, 1], [5, 1], [5, 5]] } });
  assert.equal((draft.svg.match(/<circle/g) || []).length, 3);
});
