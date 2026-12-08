import test from "node:test";
import assert from "node:assert/strict";
import { SliceState } from "../js/slice/cursor.js";
import { presetStops } from "../js/slice/transfer-function.js";

const make = () => new SliceState({ dims: { x: 64, y: 48, z: 32 }, spacing: { x: 1, y: 1, z: 1 }, dtype: "uint8", channels: 2 });
const custom = [{ pos: 0, color: "#000080" }, { pos: 0.4, color: "#ff8000" }, { pos: 1, color: "#ffff00" }];

test("the slice colours are part of the view's parameters: preset and custom colour points", () => {
  const a = make();
  assert.equal(a.toParams().stf, undefined); // the default grey ramp is not written
  a.setTfStops(custom);
  const p = a.toParams();
  assert.equal(p.stf, "0:000080,0.4:ff8000,1:ffff00");
  const b = make();
  b.applyParams(p);
  assert.deepEqual(b.tf.stops, a.tf.stops);
  assert.equal(b.tf.preset, "custom");
  a.setTfPreset("viridis");
  assert.equal(a.toParams().stf, "viridis");
  const c = make();
  c.applyParams(a.toParams());
  assert.equal(c.tf.preset, "viridis");
  assert.deepEqual(c.tf.stops, presetStops("viridis"));
});

test("invert is part of the view's parameters", () => {
  const a = make();
  a.setInvert(true);
  assert.equal(a.toParams().inv, "1");
  const b = make();
  b.applyParams(a.toParams());
  assert.equal(b.invert, true);
});

test("a complete set of parameters (a bookmark) resets what it leaves out", () => {
  const saved = make().toParams(); // a bookmark of the default view
  const s = make();
  s.setTfStops(custom);
  s.setTfAlpha([{ x: 0, y: 0 }, { x: 1, y: 1 }]);
  s.setGamma(2);
  s.setChannel(1);
  s.setInvert(true);
  s.setOrientation({ rx: 10, ry: 0, rz: 5 });
  s.applyParams(saved, { complete: true });
  assert.equal(s.tf.preset, "gray");
  assert.deepEqual(s.tf.stops, presetStops("gray"));
  assert.equal(s.toParams().sal, undefined);
  assert.equal(s.gamma, 1);
  assert.equal(s.channel, 0);
  assert.equal(s.invert, false);
  assert.deepEqual(s.euler(), make().euler());
  // without `complete` (a link opened on a fresh view) what is left out stays as it is
  const t = make();
  t.setTfStops(custom);
  t.applyParams(saved);
  assert.equal(t.tf.preset, "custom");
});

test("the Filter layout and its plane are part of the view's parameters", () => {
  const a = make();
  assert.equal(a.filterAxis, "xy");
  a.setLayout("filter");
  assert.deepEqual([a.toParams().layout, a.toParams().fax], ["filter", "xy"]);
  let seen = null;
  a.on("filteraxis", ({ axis }) => { seen = axis; });
  a.setFilterAxis("yz");
  assert.equal(seen, "yz");
  a.setFilterAxis("nonsense");
  assert.equal(a.filterAxis, "yz");
  const b = make();
  b.applyParams(new URLSearchParams("layout=filter&fax=xz"));
  assert.equal(b.layout, "filter");
  assert.equal(b.filterAxis, "xz");
  b.setLayout("quad");
  assert.equal(b.toParams().fax, undefined); // only written for the Filter layout
});

test("showing one pane alone makes it the plane the Filter layout opens on", () => {
  const a = make();
  a.setLayout("yz");
  assert.equal(a.filterAxis, "yz");
  a.setLayout("quad");
  assert.equal(a.filterAxis, "yz");
  a.applyParams({ layout: "filter", fax: "bogus" });
  assert.equal(a.filterAxis, "yz");
});
