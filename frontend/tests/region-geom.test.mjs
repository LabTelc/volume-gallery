import test from "node:test";
import assert from "node:assert/strict";
import {
  boxVoxels, clampCentre, cleanRotation, cleanShape, crossSection, eulerFromQuat, footprint, insideShape, moved, quatAxis, quatFromEuler,
  regionsCsv, ringPoints, shapeFromDrag, sizeText, statsLine, turned, wireframe, withFace, withKind, worldHalf,
} from "../js/slice/region-geom.js";

const SP = { x: 1, y: 1, z: 1 };

test("a box is cut by the slices between its faces, the lower face included and the upper not", () => {
  const spec = { center: [10, 20, 30], half: [4, 5, 6] };
  assert.deepEqual(crossSection("box", spec, "xy", 24.5), { type: "rect", cu: 10, cv: 20, hu: 4, hv: 5 });
  assert.ok(crossSection("box", spec, "xy", 24));          // the lower face (z = 24) counts
  assert.equal(crossSection("box", spec, "xy", 36), null);
  assert.ok(crossSection("box", spec, "xy", 35.5));
  assert.deepEqual(crossSection("box", spec, "yz", 7), { type: "rect", cu: 20, cv: 30, hu: 5, hv: 6 });   // (u = y, v = z)
  assert.deepEqual(crossSection("box", spec, "xz", 15), { type: "rect", cu: 10, cv: 30, hu: 4, hv: 6 });
});

test("an ellipsoid's cut shrinks away from its centre", () => {
  const spec = { center: [0, 0, 0], half: [10, 10, 10] };
  const mid = crossSection("ellipsoid", spec, "xy", 0);
  assert.equal(mid.type, "ellipse");
  assert.equal(mid.hu, 10);
  const off = crossSection("ellipsoid", spec, "xy", 6);
  assert.ok(Math.abs(off.hu - 8) < 1e-9 && Math.abs(off.hv - 8) < 1e-9);
  assert.equal(crossSection("ellipsoid", spec, "xy", 10.5), null);
});

test("a cylinder is a disc across its axis and a band along it", () => {
  const spec = { center: [50, 50, 50], half: [10, 10, 30], axis: "z" };
  assert.deepEqual(crossSection("cylinder", spec, "xy", 70.5), { type: "ellipse", cu: 50, cv: 50, hu: 10, hv: 10 });
  assert.equal(crossSection("cylinder", spec, "xy", 80.5), null);
  const side = crossSection("cylinder", spec, "xz", 56);   // 6 voxels from the axis: half-width 8, full length
  assert.equal(side.type, "rect");
  assert.ok(Math.abs(side.hu - 8) < 1e-9 && side.hv === 30);
  assert.equal(crossSection("cylinder", spec, "xz", 61), null);
});

test("the footprint is the bounding rectangle in the pane's plane", () => {
  assert.deepEqual(footprint({ center: [1, 2, 3], half: [4, 5, 6] }, "xz"), { cu: 1, cv: 3, hu: 4, hv: 6 });
});

test("a ring of a rectangle has its four corners on the slice", () => {
  const pts = ringPoints({ type: "rect", cu: 10, cv: 20, hu: 2, hv: 3 }, "xz", 7.5);
  assert.deepEqual(pts[0], { x: 8, y: 7.5, z: 17 });
  assert.equal(pts.length, 4);
  assert.equal(ringPoints({ type: "ellipse", cu: 0, cv: 0, hu: 1, hv: 1 }, "xy", 0, 16).length, 16);
});

test("a dragged box takes the rectangle and a depth of the mean of its sides, centred on the slice", () => {
  const r = shapeFromDrag("box", "xy", { x: 10, y: 10, z: 20.3 }, { x: 30, y: 50, z: 20.3 }, SP);
  assert.equal(r.kind, "box");
  assert.deepEqual(r.spec, { center: [20, 30, 20.5], half: [10, 20, 15] });
  // anisotropic voxels: the depth is physical
  const a = shapeFromDrag("box", "xy", { x: 0, y: 0, z: 5 }, { x: 20, y: 20, z: 5 }, { x: 1, y: 1, z: 2 });
  assert.equal(a.spec.half[2], 5);
  assert.equal(shapeFromDrag("box", "xy", { x: 0, y: 0, z: 0 }, { x: 0.4, y: 10, z: 0 }, SP), null);
});

test("a dragged sphere is round in physical space, a cylinder lies along the pane's normal", () => {
  const s = shapeFromDrag("sphere", "xz", { x: 10, y: 4.2, z: 10 }, { x: 13, y: 4.2, z: 14 }, { x: 1, y: 2, z: 1 });
  assert.equal(s.kind, "ellipsoid");
  assert.deepEqual(s.spec, { center: [10, 4.5, 10], half: [5, 2.5, 5] });
  const c = shapeFromDrag("cylinder", "yz", { x: 3, y: 10, z: 10 }, { x: 3, y: 16, z: 18 }, SP);
  assert.deepEqual(c, { kind: "cylinder", spec: { center: [3.5, 10, 10], half: [10, 10, 10], axis: "x" } });
});

test("moving a face keeps the other one, and never passes it", () => {
  const spec = { center: [10, 10, 10], half: [5, 5, 5] };
  assert.deepEqual(withFace(spec, "x", 1, 25, "box"), { center: [15, 10, 10], half: [10, 5, 5] });
  assert.deepEqual(withFace(spec, "y", -1, 0, "box"), { center: [10, 7.5, 10], half: [5, 7.5, 5] });
  assert.deepEqual(withFace(spec, "z", 1, -100, "box"), { center: [10, 10, 5.5], half: [5, 5, 0.5] });
  assert.deepEqual(moved(spec, { y: 2.5 }, "box"), { center: [10, 12.5, 10], half: [5, 5, 5] });
});

test("changing the kind gives a cylinder an axis along the longest side", () => {
  assert.equal(withKind({ center: [0, 0, 0], half: [9, 2, 3] }, "cylinder").axis, "x");
  assert.equal(withKind({ center: [0, 0, 0], half: [2, 2, 2] }, "cylinder").axis, "z");
  assert.equal(withKind({ center: [0, 0, 0], half: [2, 2, 2], axis: "y" }, "box").axis, undefined);
  assert.equal(cleanShape({ center: [1.23456, 0, 0], half: [0.1, 1, 1] }, "box").half[0], 0.5);
  assert.deepEqual(clampCentre({ center: [-5, 50, 200], half: [1, 1, 1] }, { x: 10, y: 10, z: 10 }, "box").center, [0, 10, 10]);
  assert.equal(boxVoxels({ center: [0, 0, 0], half: [5, 5, 0.25] }), 100);
});

test("the wireframe of each kind", () => {
  assert.equal(wireframe("box", { center: [0, 0, 0], half: [1, 2, 3] }).length, 12);
  const e = wireframe("ellipsoid", { center: [0, 0, 0], half: [1, 2, 3] }, 8);
  assert.equal(e.length, 3);
  assert.ok(e.every((l) => l.closed && l.pts.length === 8));
  const c = wireframe("cylinder", { center: [0, 0, 0], half: [1, 2, 3], axis: "y" }, 8);
  assert.equal(c.length, 6);
  assert.ok(c[0].pts.every((p) => p.y === -2) && c[1].pts.every((p) => p.y === 2));
});

test("sizes and statistics read naturally", () => {
  assert.equal(sizeText("ellipsoid", { center: [0, 0, 0], half: [5, 5, 5] }, { x: 2, y: 2, z: 2 }, "micrometer"), "sphere \u2300 20 \u00b5m");
  assert.equal(sizeText("box", { center: [0, 0, 0], half: [5, 10, 1] }, SP, "millimeter"), "box 10 mm \u00d7 20 mm \u00d7 2 mm");
  assert.match(sizeText("cylinder", { center: [0, 0, 0], half: [5, 5, 50], axis: "z" }, SP, "micrometer"), /^cylinder \u2300 10 \u00b5m, 100 \u00b5m along Z$/);
  assert.equal(statsLine(null), "");
  assert.equal(statsLine({ values: { mean: 5305.25, volume: 2e9 }, unit: "micrometer" }), "mean 5305.3 \u00b7 2 mm\u00b3");
});

test("the CSV has a row per region, the statistics left empty when there are none", () => {
  const csv = regionsCsv([
    { id: 1, name: 'Pore "A"', kind: "box", spec: { center: [1, 2, 3], half: [1, 1, 2] }, description: "", stats: { level: 0, values: { count: 16, volume: 192, mean: 12.5, sd: 1.25 }, unit: "micrometer" } },
    { id: 2, name: "B", kind: "cylinder", spec: { center: [1, 2, 3], half: [1, 1, 2], axis: "x" }, description: "x, y", stats: null },
    { id: 3, name: "G", kind: "grown", spec: { seed: [4, 5, 6], plane: "xy", lo: 10, hi: 20, connectivity: 4, bbox: [[2, 8], [3, 5], [6, 7]] }, description: "", stats: null },
  ]).split("\n");
  assert.equal(csv.length, 4);
  // (the columns the slice regions' CSV has too, in its order: id, name, kind, plane, ... voxels, volume, mean)
  // (the statistics columns are the catalogue's, as the slice regions' CSV: voxels, volume, mean, sd, min, max, median)
  assert.match(csv[0], /^id,name,kind,plane,axis,.*,level,voxels,volume \(micrometer\^3\),mean,sd,min,max,median,seed,range,turn_x,turn_y,turn_z,description$/);
  assert.equal(csv[1], '1,"Pore ""A""",box,,,1,2,3,2,2,4,0,16,192,12.5,1.25,,,,,,,,,""');
  assert.equal(csv[2], '2,"B",cylinder,,x,1,2,3,2,2,4,,,,,,,,,,,,,,"x, y"');
  assert.equal(csv[3], '3,"G",grown,xy,,5,4,6.5,6,2,1,,,,,,,,,"4 5 6","10 to 20",,,,""');
  assert.equal(sizeText("grown", { seed: [4, 5, 6], plane: "xy", bbox: [[2, 8], [3, 5], [6, 7]] }, SP, "micrometer"), "on XY slice 7, 6 \u00b5m \u00d7 2 \u00b5m across");
  assert.equal(wireframe("grown", { seed: [4, 5, 6], plane: "xy", bbox: [[2, 8], [3, 5], [6, 7]] }).length, 12);
  assert.equal(crossSection("grown", { seed: [4, 5, 6], plane: "xy" }, "xy", 6.5), null);
});

test("short unit spellings read as lengths", () => {
  assert.equal(statsLine({ values: { mean: 1, volume: 2e9 }, unit: "um" }), "mean 1 \u00b7 2 mm\u00b3");
});

test("a pane draws the cut of each region through its slice, and handles for the selected one while editing", async () => {
  const { PaneGeometry } = await import("../js/slice/geometry.js");
  const { paneRegionSvg, sliceCoord } = await import("../js/slice/region-svg.js");
  const dims = { x: 100, y: 100, z: 50 }, spacing = { x: 1, y: 1, z: 2 };
  const geom = new PaneGeometry({ axis: "xy", pos: { x: 50, y: 50, z: 20.3 }, dims, spacing });
  assert.equal(sliceCoord(geom), 20.5);
  const view = { centerU: geom.width / 2, centerV: geom.height / 2 };
  const draw = (o) => paneRegionSvg({ geom, width: 200, height: 200, view, ppv: { u: 2, v: 2 }, flip: { u: 1, v: 1 }, ...o });
  const regions = [
    { id: 1, kind: "box", spec: { center: [50, 50, 20], half: [10, 10, 5] }, color: "#ff0000", name: "On", editable: true, stats: null },
    { id: 2, kind: "ellipsoid", spec: { center: [20, 20, 40], half: [5, 5, 5] }, color: "#00ff00", name: "Off", editable: false, stats: null },
  ];
  const plain = draw({ regions });
  assert.match(plain.svg, />On</);
  assert.doesNotMatch(plain.svg, />Off/);                 // (another slice, and not selected)
  assert.equal(plain.handles.length, 0);                  // (the panel is closed)
  const editing = draw({ regions, selected: 2, editing: true });
  assert.match(editing.svg, /Off \(not on this slice\)/);
  assert.deepEqual(editing.handles.map((h) => `${h.id}:${h.what}`), ["1:center", "2:center"]);   // (region 2 is not editable: no faces)
  const mine = draw({ regions, selected: 1, editing: true });
  assert.deepEqual(mine.handles.filter((h) => h.id === 1).map((h) => `${h.what}${h.a ?? ""}${h.side ?? ""}`), ["center", "turn", "facex-1", "facex1", "facey-1", "facey1"]);
  const [l, r] = mine.handles.filter((h) => h.what === "face" && h.a === "x");
  assert.equal(r.x - l.x, 40);                            // 20 voxels across at 2 px per voxel
});

// ------------------------------------------------------------------------------------------------ turned shapes

const close = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

test("angles and quaternions go back and forth, stored as the server stores them", () => {
  for (const a of [[10, 20, 30], [-45, 0, 90], [0, 80, 0], [170, -30, 5]]) {
    const back = eulerFromQuat(quatFromEuler(a));
    a.forEach((v, i) => close(back[i], v, 0.01));
  }
  assert.equal(cleanRotation([1, 0, 0, 0]), null);
  assert.equal(cleanRotation(quatAxis(2, 0.0001 * Math.PI / 180)), null);
  assert.deepEqual(cleanRotation([0, 0, 0, -1]), [0, 0, 0, 1]);
  const q = cleanRotation([-0.5, 0.5, 0.5, 0.5]);
  assert.ok(q[0] > 0 && Math.abs(Math.hypot(...q) - 1) < 1e-6);
  assert.deepEqual(cleanShape({ center: [1, 2, 3], half: [1, 1, 1], rotation: [1, 0, 0, 0] }, "box"), { center: [1, 2, 3], half: [1, 1, 1] });
});

test("a turned shape turns in physical space: a quarter turn about X swaps y and z in units of length", () => {
  const sp = { x: 2, y: 2, z: 3 };
  const spec = { center: [45, 35, 70], half: [5, 6, 9], rotation: quatFromEuler([90, 0, 0]) };
  const h = worldHalf(spec, sp);
  close(h[0], 5); close(h[1], 9 * 3 / 2); close(h[2], 6 * 2 / 3);
  // the server's rule: the same voxels as the box of those halves
  assert.ok(insideShape("box", spec, { x: 45.5, y: 35 + 13.4, z: 70.5 }, sp));
  assert.ok(!insideShape("box", spec, { x: 45.5, y: 35 + 13.6, z: 70.5 }, sp));
  assert.ok(insideShape("box", spec, { x: 45.5, y: 35.5, z: 70 + 3.9 }, sp));
  assert.ok(!insideShape("box", spec, { x: 45.5, y: 35.5, z: 70 + 4.1 }, sp));
});

test("the cut of a turned box is a polygon, its corners on the slice", () => {
  const spec = { center: [50, 50, 50], half: [20, 10, 10], rotation: quatFromEuler([0, 0, 45]) };
  const sec = crossSection("box", spec, "xy", 50.5, SP);
  assert.equal(sec.type, "poly");
  close(sec.cu, 50, 0.5); close(sec.cv, 50, 0.5);
  close(sec.hu, 30 / Math.SQRT2, 0.3); close(sec.hv, 30 / Math.SQRT2, 0.3);
  assert.equal(crossSection("box", spec, "xy", 61, SP), null);
  const ring = ringPoints(sec, "xy", 50.5);
  assert.ok(ring.length > 50 && ring.every((p) => p.z === 50.5));
  // its footprint: the bounding box of the turned shape
  const fp = footprint(spec, "xy", SP);
  close(fp.hu, 30 / Math.SQRT2); close(fp.hv, 30 / Math.SQRT2);
});

test("turning by a drag adds to the turn already there; the wireframe turns with it", () => {
  const spec = { center: [0, 0, 0], half: [4, 1, 1] };
  const a = turned(spec, "z", Math.PI / 4, "box");
  const b = turned(a, "z", Math.PI / 4, "box");
  const e = eulerFromQuat(b.rotation);
  close(e[2], 90, 0.01);
  const w = wireframe("box", b, 8, SP);
  const xs = w.flatMap((l) => l.pts.map((p) => p.x)), ys = w.flatMap((l) => l.pts.map((p) => p.y));
  close(Math.max(...xs), 1, 1e-6); close(Math.max(...ys), 4, 1e-6);
});

test("an imported region reads as such", () => {
  const spec = { level: 0, bbox: [[2, 10], [0, 4], [1, 3]], label: 3, source: "seg.nrrd" };
  assert.match(sizeText("mask", spec, SP, "mm"), /seg\.nrrd \(value 3\), within 8 mm \u00d7 4 mm \u00d7 2 mm/);
  assert.equal(crossSection("mask", spec, "xy", 2), null);
  assert.equal(wireframe("mask", spec).length, 12);
  assert.match(sizeText("box", { center: [0, 0, 0], half: [1, 1, 1], rotation: quatFromEuler([0, 0, 30]) }, SP, "mm"), /turned 0\u00b0, 0\u00b0, 30\u00b0/);
});
