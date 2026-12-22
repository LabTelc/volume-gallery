import test from "node:test";
import assert from "node:assert/strict";
import { activeTool, toolGroups, toolHint } from "../js/slice/measure-panel.js";

test("one tool bar: measuring, slice, 3D and note tools, grouped", () => {
  const keys = (g) => g.map(([, label, list]) => `${label}: ${list.map(([k]) => k).join(" ")}`);
  assert.deepEqual(keys(toolGroups(true)), [
    "Measure: m:line m:angle m:path",
    "On a slice: r:rectangle r:ellipse r:polygon r:grow",
    "In 3D: r:box r:sphere r:cylinder",
    "Note: m:note",
  ]);
  // where regions cannot be saved: the ruler's slice regions, kept in the viewer; no 3D shapes, no Grow
  assert.deepEqual(keys(toolGroups(false)), ["Measure: m:line m:angle m:path", "On a slice: m:rect m:ellipse m:polygon", "Note: m:note"]);
});

test("the button on is the region tool, else the ruler's kind while it is on; the hint says what clicks do", () => {
  assert.equal(activeTool({ regionTool: "polygon", measuring: true, measureKind: "line" }), "r:polygon");
  assert.equal(activeTool({ regionTool: null, measuring: true, measureKind: "angle" }), "m:angle");
  assert.equal(activeTool({ regionTool: null, measuring: false, measureKind: "angle" }), null);
  assert.match(toolHint("r:polygon"), /corners.*\(Esc: stop\.\)$/);
  assert.match(toolHint("m:line"), /^Click two points/);
  assert.match(toolHint(null), /Choose a tool/);
});
