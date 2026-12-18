import test from "node:test";
import assert from "node:assert/strict";
import {
  defaultMeshName, estimateSentence, fractionInRange, meshRequestBody, otsuThreshold, pickMeshLevel, shortCount, upperOrNull,
} from "../js/slice/segment-mesh.js";

const bimodal = () => {
  // two bumps over [0, 1000]: around 200 and around 700, 100 bins of 10
  const counts = Array.from({ length: 100 }, (_, i) => Math.round(1000 * Math.exp(-((i - 20) ** 2) / 20) + 600 * Math.exp(-((i - 70) ** 2) / 30)));
  return { counts, min: 0, max: 1000 };
};

test("Otsu splits two bumps between them", () => {
  const t = otsuThreshold(bimodal());
  assert.ok(t > 300 && t < 600, `${t}`);
});

test("Otsu leaves out a first bin with most of the voxels (the empty space of a scan)", () => {
  const h = bimodal();
  h.counts[0] = 1e7;
  const t = otsuThreshold(h);
  assert.ok(t > 300 && t < 600, `${t}`);
});

test("Otsu gives null when there is nothing to split", () => {
  assert.equal(otsuThreshold(null), null);
  assert.equal(otsuThreshold({ counts: [5], min: 0, max: 1 }), null);
  assert.equal(otsuThreshold({ counts: [0, 0, 0], min: 0, max: 3 }), null);
  assert.equal(otsuThreshold({ counts: [1, 2], min: 4, max: 4 }), null);
});

test("the share of voxels in a range counts partial bins in proportion", () => {
  const h = { counts: [10, 10, 10, 10], min: 0, max: 40 };
  assert.equal(fractionInRange(h, 0, null), 1);
  assert.equal(fractionInRange(h, 20, null), 0.5);
  assert.equal(fractionInRange(h, 5, 15), 0.25);
  assert.equal(fractionInRange(h, 50, null), 0);
});

test("the request: no upper bound at the top of the range, only what was set", () => {
  assert.equal(upperOrNull(65535, 65535), null);
  assert.equal(upperOrNull(30000, 65535), 30000);
  const body = meshRequestBody({ level: 1, lo: 1000, hi: 65535, rangeMax: 65535, sigma: "1.5", title: "  ", minFaces: 100, keep: 0, smooth: 5, targetFaces: 1e6 });
  assert.deepEqual(body, { level: 1, lo: 1000, hi: null, sigma: 1.5, close: true, min_faces: 100, smooth: 5, target_faces: 1000000 });
  const named = meshRequestBody({ level: 0, lo: 1, hi: 2, rangeMax: 255, close: false, region: { z0: 3 }, title: " Bone ", keep: 1 });
  assert.deepEqual(named, { level: 0, lo: 1, hi: 2, sigma: 0, close: false, region: { z0: 3 }, title: "Bone", keep: 1 });
});

test("names, counts, levels and the estimate sentence", () => {
  assert.equal(defaultMeshName("Ball", 20000, null), "Ball mesh \u2265 20000");   // as the server names it
  assert.equal(defaultMeshName("Ball", 1.5, 3), "Ball mesh 1.5\u20133");
  assert.equal(shortCount(950), "950");
  assert.equal(shortCount(12_400), "12 k");
  assert.equal(shortCount(3_400_000), "3.4 M");
  const options = { default_level: 1, levels: [{ level: 0 }, { level: 1 }] };
  assert.equal(pickMeshLevel(options, 0), 0);
  assert.equal(pickMeshLevel(options, 4), 1);
  const s = estimateSentence({ fraction: 0.125, faces: 60000, pieces: 3, seconds: 12, inside_volume: 2.5e5 }, "um", (x) => `${x} s`);
  assert.match(s, /13 % of the voxels/);
  assert.match(s, /60 k triangles, in about 3 pieces/);
  assert.match(s, /250,000 um³/);
});
