import test from "node:test";
import assert from "node:assert/strict";
import { RegionSliceMasks, sliceMaskFrom } from "../js/slice/region-masks.js";
import { runsToBits } from "../js/slice/region-grow.js";

const tick = () => new Promise((r) => setTimeout(r, 0));

test("a server slice becomes a mask in level-0 voxel coordinates", () => {
  const m = sliceMaskFrom({ plane: "xz", index: 5, scale: [2, 2, 4], u0: 3, v0: 1, width: 2, height: 2, runs: [1, 3] }, runsToBits, () => "url");
  assert.deepEqual([m.a0, m.a1, m.b0, m.b1, m.n0, m.n1], [6, 10, 4, 12, 10, 12]);   // u = x (scale 2), v = z (4), n = y (2)
  assert.deepEqual([...m.bits], [0, 1, 1, 1]);
  assert.equal(sliceMaskFrom({ plane: "xy", index: 0, scale: [1, 1, 1], u0: 0, v0: 0, width: 0, height: 0, runs: [] }, runsToBits, () => ""), null);
});

test("slices are fetched once, the newest wanted next, one at a time per region and plane", async () => {
  const asked = [];
  let ready = 0;
  const pending = [];
  const masks = new RegionSliceMasks({
    fetch: (id, s) => { asked.push(`${id}:${s.plane}:${s.index}`); return new Promise((res) => pending.push(() => res({ plane: s.plane, index: s.index, scale: [1, 1, 1], u0: 0, v0: 0, width: 1, height: 1, runs: [0, 1] }))); },
    makeUrl: (bits, w, h, color) => `${color}:${w}x${h}`, toBits: runsToBits, onReady: () => ready++,
  });
  const r = { id: 1, updated: "a", color: "#ff0000" };
  assert.equal(masks.get(r, "xy", 3.5), null);
  assert.equal(masks.get(r, "xy", 4.5), null);    // (wanted while 3 is on its way)
  assert.equal(masks.get(r, "xy", 5.5), null);    // (replaces 4)
  assert.deepEqual(asked, ["1:xy:3"]);
  pending.shift()();
  await tick(); await tick();
  assert.deepEqual(asked, ["1:xy:3", "1:xy:5"]);
  assert.equal(masks.get(r, "xy", 3.2).url, "#ff0000:1x1");
  assert.equal(masks.get({ ...r, color: "#00ff00" }, "xy", 3.9).url, "#00ff00:1x1");   // (a new colour: a new image)
  pending.shift()();
  await tick(); await tick();
  assert.equal(ready, 2);
  assert.equal(masks.get({ ...r, updated: "b" }, "xy", 3), null);                     // (a new version: asked again)
  assert.equal(asked.at(-1), "1:xy:3");
});
