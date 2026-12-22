import test from "node:test";
import assert from "node:assert/strict";
import { wantedLayers } from "../js/slice/region-labels-3d.js";

test("the shown regions become 3D layers, the selected one first, at most eight, none when off", () => {
  const regions = Array.from({ length: 10 }, (_, i) => ({ id: i + 1, color: "#ff0000", updated: `2026-12-21T07:3${i}:00|` }));
  const got = wantedLayers(regions, 9, "surface");
  assert.equal(got.length, 8);
  assert.equal(got[0].id, 9);
  assert.deepEqual(got.slice(1).map((w) => w.id), [1, 2, 3, 4, 5, 6, 7]);
  assert.match(got[0].version, /^[\w.-]+$/);   // (a URL path segment)
  assert.deepEqual(wantedLayers(regions, 9, "off"), []);
});
