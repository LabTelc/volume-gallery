import test from "node:test";
import assert from "node:assert/strict";
import * as measure from "../js/slice/measure-panel.js";
import * as regions from "../js/slice/regions-panel.js";

test("the Measure panel has the measuring tools and the note", () => {
  assert.deepEqual(measure.TOOLS.map(([k]) => k), ["line", "angle", "path", "note"]);
});

test("the Regions panel has the rest: on a slice and in 3D", () => {
  const keys = (g) => g.map(([label, list]) => `${label}: ${list.map(([k]) => k).join(" ")}`);
  assert.deepEqual(keys(regions.toolGroups(true)), ["On a slice: r:rectangle r:ellipse r:polygon r:grow", "In 3D: r:box r:sphere r:cylinder"]);
  // where regions cannot be saved: the ruler's slice regions, kept in the viewer; no 3D shapes, no Grow
  assert.deepEqual(keys(regions.toolGroups(false)), ["On a slice: m:rect m:ellipse m:polygon"]);
});

test("a tool is on in one panel only", () => {
  const on = (o) => [measure.activeTool(o), regions.activeTool(o)];
  assert.deepEqual(on({ regionTool: null, measuring: true, measureKind: "angle" }), ["angle", null]);
  assert.deepEqual(on({ regionTool: null, measuring: true, measureKind: "note" }), ["note", null]);
  assert.deepEqual(on({ regionTool: null, measuring: true, measureKind: "rect" }), [null, "m:rect"]);
  assert.deepEqual(on({ regionTool: "polygon", measuring: false, measureKind: "line" }), [null, "r:polygon"]);
  assert.deepEqual(on({ regionTool: null, measuring: false, measureKind: "line" }), [null, null]);
});

test("the hints say what the clicks do", () => {
  assert.match(measure.toolHint("line"), /^Click two points/);
  assert.match(measure.toolHint(null), /Choose a tool/);
  assert.match(regions.toolHint("r:polygon"), /corners.*\(Esc: stop\.\)$/);
  assert.match(regions.toolHint("m:rect"), /^Drag out a rectangle/);
  assert.match(regions.toolHint(null), /Choose a tool/);
});
