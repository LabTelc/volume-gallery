import test from "node:test";
import assert from "node:assert/strict";
import { MEASURE_TOOLS, SliceState } from "../js/slice/cursor.js";
import { measureLabel, measuresCsv, paneMeasureSvg } from "../js/slice/measure.js";
import { MAX_PATH_POINTS } from "../js/slice/measure-kinds.js";

const make = () => new SliceState({ dims: { x: 64, y: 48, z: 32 }, spacing: { x: 1, y: 1, z: 1 }, dtype: "uint8", unit: "micrometer" });
const P = (x, y, z) => ({ x, y, z });

test("a distance takes two clicks, an angle three, each completing by itself", () => {
  const s = make();
  assert.equal(s.measureKind, "line");
  assert.deepEqual(s.placePoint(P(1, 1, 1)), { done: false });
  assert.ok(s.pending);
  const r = s.placePoint(P(4, 5, 1));
  assert.equal(r.done, true);
  assert.equal(s.pending, null);
  assert.equal(s.measures[0].kind, "line");
  assert.equal(measureLabel(s.measures[0], s.spacing, s.unit), "5 µm");

  s.setMeasureKind("angle");
  s.placePoint(P(10, 0, 0));
  assert.equal(s.placePoint(P(0, 0, 0)).done, false);
  const a = s.placePoint(P(0, 10, 0));
  assert.equal(a.done, true);
  assert.equal(s.measures[1].kind, "angle");
  assert.equal(measureLabel(s.measures[1], s.spacing, s.unit), "90°");
});

test("a path grows by clicks and is finished by hand; it needs two points", () => {
  const s = make();
  s.setMeasureKind("path");
  assert.equal(s.finishPath(), null);
  s.placePoint(P(0, 0, 0));
  assert.equal(s.finishPath(), null);
  s.placePoint(P(3, 0, 0));
  s.placePoint(P(3, 4, 0));
  assert.equal(s.measures.length, 0);
  const id = s.finishPath();
  assert.equal(s.measures[0].id, id);
  assert.equal(measureLabel(s.measures[0], s.spacing, s.unit), "7 µm");
  assert.equal(s.pending, null);
  for (let i = 0; i < MAX_PATH_POINTS + 3; i++) s.placePoint(P(i, 0, 0));
  assert.equal(s.pendingPts.length, MAX_PATH_POINTS);
  assert.equal(s.placePoint(P(1, 1, 1)).full, true);
});

test("changing the tool drops what was half made; Escape-style cancel and undo of the last point work", () => {
  const s = make();
  s.setMeasureKind("path");
  s.placePoint(P(0, 0, 0));
  s.placePoint(P(1, 1, 1));
  s.undoPending();
  assert.equal(s.pendingPts.length, 1);
  s.setMeasureKind("angle");
  assert.equal(s.pendingPts.length, 0);
  s.setMeasureKind("nonsense");
  assert.equal(s.measureKind, "angle");
  assert.ok(MEASURE_TOOLS.includes("note") && MEASURE_TOOLS.includes("polygon"));
  s.setPending(P(2, 2, 2), 1);
  assert.equal(s.pendingAcc[0], 1);
  s.setPending(null);
  assert.equal(s.pending, null);
});

test("movePoint takes 'a', 'b' or an index, and keeps a, b and the accuracy in step", () => {
  const s = make();
  s.setMeasureKind("angle");
  s.placePoint(P(10, 0, 0), 2);
  s.placePoint(P(0, 0, 0), 0);
  s.placePoint(P(0, 10, 0), 3);
  const m = s.measures[0];
  assert.equal(m.acc, 3);
  s.movePoint(m.id, 1, P(5, 5, 5));
  assert.deepEqual(m.pts[1], P(5, 5, 5));
  s.movePoint(m.id, "b", P(1, 1, 1), 0);
  assert.deepEqual(m.b, P(1, 1, 1));
  assert.equal(m.pts[2], m.b);
  assert.equal(m.acc, 2);
  s.movePoint(m.id, 7, P(9, 9, 9)); // no such point
  assert.deepEqual(m.pts.map((p) => p.x), [10, 5, 1]);
});

test("measurements of every kind travel in the parameters and come back; old plain links still load", () => {
  const a = make();
  a.addMeasure(P(1, 2, 3), P(4, 5, 6));
  a.setMeasureKind("angle");
  a.placePoint(P(10, 0, 0)); a.placePoint(P(0, 0, 0)); a.placePoint(P(0, 10, 0));
  a.setMeasureKind("path");
  a.placePoint(P(0, 0, 0)); a.placePoint(P(3, 0, 0)); a.placePoint(P(3, 4, 0));
  a.finishPath();
  const p = a.toParams();
  assert.equal(p.meas.split(";").length, 3);
  const b = make();
  b.applyParams(p);
  assert.deepEqual(b.measures.map((m) => m.kind), ["line", "angle", "path"]);
  assert.deepEqual(b.measures.map((m) => measureLabel(m, b.spacing, b.unit)), ["5.2 µm", "90°", "7 µm"]);
  const old = make();
  old.applyParams({ meas: "1,2,3,4,5,6" }); // as a link made before kinds existed
  assert.equal(old.measures[0].kind, "line");
  assert.deepEqual(old.measures[0].b, P(4, 5, 6));
  const none = make();
  none.addMeasure(P(0, 0, 0), P(1, 0, 0));
  none.applyParams({ cursor: "1,1,1" }, { complete: true }); // a link without measurements leaves them
  assert.equal(none.measures.length, 1);
});

test("regions and notes travel in the parameters; what was measured in a region does not", () => {
  const a = make();
  const id = a.addRoi("rect", "xy", [P(2, 3, 5), P(9, 8, 5)]);
  a.addRoi("polygon", "xz", [P(1, 4, 1), P(6, 4, 1), P(6, 4, 9)]);
  a.setRoiThickness(id, 5);
  a.setRoiStats(id, { stats: { count: 1 } });
  a.addNote(P(10, 20, 30), "crack, near the \"edge\"; 100%");
  a.setNoteText(a.notes[0].id, "  crack, near the \"edge\"; 100% ");
  const p = a.toParams();
  assert.ok(p.roi && p.notes);
  const b = make();
  b.applyParams(p);
  assert.equal(b.rois.length, 2);
  assert.deepEqual(b.rois.map((r) => [r.kind, r.plane, r.thickness]), [["rect", "xy", 5], ["polygon", "xz", 1]]);
  assert.equal(b.roiStats.size, 0);
  assert.equal(b.notes.length, 1);
  assert.equal(b.notes[0].text, "crack, near the \"edge\"; 100%");
  assert.deepEqual(b.notes[0].p, P(10, 20, 30));
  assert.equal(make().toParams().roi, undefined);
  assert.equal(make().toParams().notes, undefined);
});

test("regions: limits, moving a corner discards its statistics, the depth is kept in range", () => {
  const s = make();
  assert.equal(s.addRoi("polygon", "xy", [P(0, 0, 0), P(1, 1, 0)]), null);
  const id = s.addRoi("ellipse", "yz", [P(4, 1, 1), P(4, 9, 7)]);
  s.setRoiStats(id, { stats: { count: 3 } });
  s.moveRoiPoint(id, 1, P(99, 12, 8));
  assert.equal(s.roiStats.has(id), false);
  assert.equal(s.rois[0].pts[1].x, 4.5); // stays on its slice
  s.setRoiThickness(id, 100000);
  assert.equal(s.rois[0].thickness, 100000);
  s.setRoiThickness(id, "abc");
  assert.equal(s.rois[0].thickness, 1);
  for (let i = 0; i < 20; i++) s.addRoi("rect", "xy", [P(0, 0, 0), P(1, 1, 0)]);
  assert.equal(s.rois.length, 12);
  s.removeRoi(id);
  assert.equal(s.rois.length, 11);
});

test("notes: added with a selection and an open editor, edited, moved, removed; the limit holds", () => {
  const s = make();
  const events = [];
  s.on("notes", (e) => events.push(e.kind));
  const id = s.addNote(P(1, 2, 3));
  assert.equal(s.noteSel, id);
  assert.equal(s.noteEdit, id);
  s.setNoteText(id, "  hello\n world ");
  assert.equal(s.notes[0].text, "hello world");
  s.moveNote(id, P(5.555, 6, 7));
  assert.deepEqual(s.notes[0].p, P(5.56, 6, 7));
  s.removeNote(id);
  assert.deepEqual([s.notes.length, s.noteSel, s.noteEdit], [0, null, null]);
  assert.deepEqual(events, ["added", "text", "moved", "removed"]);
  for (let i = 0; i < 25; i++) s.addNote(P(i, 0, 0));
  assert.equal(s.notes.length, 20);
  assert.equal(s.addNote(P(1, 1, 1)), null);
});

test("clear removes measurements and notes; the slice regions have their own", () => {
  const s = make();
  s.addMeasure(P(0, 0, 0), P(1, 1, 1));
  s.addRoi("rect", "xy", [P(0, 0, 0), P(2, 2, 0)]);
  s.addNote(P(1, 1, 1));
  const seen = [];
  for (const e of ["measure", "roi", "notes"]) s.on(e, (d) => seen.push(`${e}:${d.kind}`));
  s.clearMeasures();
  assert.deepEqual([s.measures.length, s.rois.length, s.notes.length], [0, 1, 0]);
  assert.deepEqual(seen, ["measure:cleared", "notes:cleared"]);
  s.clearRois();
  assert.equal(s.rois.length, 0);
  assert.deepEqual(seen.slice(2), ["roi:cleared"]);
});

test("CSV of measurements: the kind, the value and the points", () => {
  const s = make();
  s.addMeasure(P(0, 0, 0), P(3, 4, 0));
  s.setMeasureKind("angle");
  s.placePoint(P(1, 0, 0)); s.placePoint(P(0, 0, 0)); s.placePoint(P(0, 1, 0));
  const rows = measuresCsv(s.measures, s.spacing, "micrometer").split("\n");
  assert.equal(rows[0], "id,name,kind,value,unit,length (voxels),points");
  assert.equal(rows[1], '1,"Distance 1",distance,5,micrometer,5,"0 0 0; 3 4 0"');
  assert.equal(rows[2], '2,"Angle 2",angle,90,degrees,,"1 0 0; 0 0 0; 0 1 0"');
});

test("the pane drawing: angles get an arc and a label at the vertex, paths a label, and every point on the slice is a handle", () => {
  const s = make();
  s.setMeasureKind("angle");
  s.placePoint(P(30, 20, 10.5)); s.placePoint(P(10, 20, 10.5)); s.placePoint(P(10, 40, 10.5));
  s.setMeasureKind("path");
  s.placePoint(P(1, 1, 10.5)); s.placePoint(P(5, 2, 10.5)); s.placePoint(P(9, 9, 20.5));
  s.finishPath();
  const geom = s.paneGeom("xy");
  const args = { geom, measures: s.measures, spacing: s.spacing, unit: "micrometer", width: 640, height: 480, view: { centerU: 32, centerV: 24, zoom: 1 }, ppv: { u: 7, v: 7 }, flip: { u: 1, v: 1 } };
  const geomAt = s.paneGeomAt("xy", { x: 10, y: 10, z: 10.5 });
  const out = paneMeasureSvg({ ...args, geom: geomAt });
  assert.match(out.svg, /90°/);
  assert.match(out.svg, /<path d="M[^"]*A/); // the arc
  assert.deepEqual(out.handles.filter((h) => h.id === 1).map((h) => h.end), [0, 1, 2]);
  // the path has one point on another slice: its handles on this slice are 0 and 1, the arrow marks it, the segment is dashed
  assert.deepEqual(out.handles.filter((h) => h.id === 2).map((h) => h.end), [0, 1]);
  assert.match(out.svg, /↗/);
  assert.match(out.svg, /stroke-dasharray/);
  // a measurement being made is drawn yellow with its live value
  const live = paneMeasureSvg({ ...args, geom: geomAt, measures: [], pending: [P(10, 10, 10.5), P(20, 10, 10.5)], pendingKind: "path", rubber: P(20, 20, 10.5) });
  assert.match(live.svg, /#ffd84a/);
  assert.match(live.svg, /20 µm/);
  assert.deepEqual(live.handles.map((h) => [h.id, h.end]), [[null, 0], [null, 1]]);
});
