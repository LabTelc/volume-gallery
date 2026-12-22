import test from "node:test";
import assert from "node:assert/strict";
import { SliceState } from "../js/slice/cursor.js";
import { computeRoiStats, roiSlices } from "../js/slice/roi-compute.js";

const P = (x, y, z) => ({ x, y, z });
const dims = { x: 40, y: 30, z: 20 };
const make = (spacing = { x: 1, y: 1, z: 1 }) => new SliceState({ dims, spacing, dtype: "uint16" });

// A fake plane client for a synthetic volume value(x, y, z) = 100 * z + x (so a slice is a ramp along x, and every slice differs)
function fakeClient(state, value = (x, y, z) => 100 * z + x) {
  const calls = [];
  return {
    calls,
    async loadPlane(spec, opts) {
      calls.push({ spec, ...opts });
      const { origin, u, v, pixel, width, height } = spec;
      const data = new Uint16Array(width * height);
      const sp = state.spacing;
      for (let j = 0; j < height; j++) for (let i = 0; i < width; i++) {
        const w = [0, 1, 2].map((k) => origin[k] + (i + 0.5) * pixel * u[k] + (j + 0.5) * pixel * v[k]);
        data[j * width + i] = value(Math.floor(w[0] / sp.x), Math.floor(w[1] / sp.y), Math.floor(w[2] / sp.z));
      }
      return { assembler: { plane: { data, width, height } } };
    },
  };
}

test("a rectangle on a slice: count, area, volume, mean and range of a known ramp", async () => {
  const s = make({ x: 0.5, y: 0.5, z: 2 });
  const roi = s.rois[s.addRoi("rect", "xy", [P(10, 5, 7), P(14, 9, 7)]) - 1];
  const client = fakeClient(s);
  const r = await computeRoiStats({ roi, state: s, client });
  // columns x = 10..13, rows y = 5..8 -> 16 voxels in slice z = 7 (value 700 + x)
  assert.equal(r.count, 16);
  assert.equal(r.mean, 711.5);
  assert.equal(r.min, 710);
  assert.equal(r.max, 713);
  assert.equal(r.median, 711.5);
  assert.ok(Math.abs(r.area - 16 * 0.25) < 1e-9);       // 0.5 x 0.5 per voxel
  assert.ok(Math.abs(r.volume - 16 * 0.25 * 2) < 1e-9); // x the slice thickness 2
  assert.equal(r.slices, 1);
  assert.equal(client.calls.length, 1);
  assert.equal(client.calls[0].axis, "xy");
});

test("a region through several slices reads each of them, centred on its own", async () => {
  const s = make();
  const id = s.addRoi("rect", "xy", [P(0, 0, 10), P(2, 1, 10)]);
  s.setRoiThickness(id, 3);
  const roi = s.rois[0];
  assert.deepEqual(roiSlices(roi, dims), [9, 10, 11]);
  const client = fakeClient(s);
  const progress = [];
  const r = await computeRoiStats({ roi, state: s, client, onProgress: (d, t) => progress.push([d, t]) });
  assert.equal(r.count, 6);                        // 2 x 1 voxels in 3 slices
  assert.equal(r.slices, 3);
  assert.equal(r.mean, (900 + 1000 + 1100) / 3 + 0.5);
  assert.equal(r.volume, 6);
  assert.equal(r.area, 2);                         // of one slice
  assert.deepEqual(progress, [[1, 3], [2, 3], [3, 3]]);
  assert.deepEqual(client.calls.map((c) => c.slab), [null, null, null]);
});

test("a stack is cut at the faces of the volume", async () => {
  const s = make();
  const id = s.addRoi("rect", "xy", [P(0, 0, 0), P(2, 2, 0)]);
  s.setRoiThickness(id, 9);
  assert.deepEqual(roiSlices(s.rois[0], dims), [0, 1, 2, 3, 4]);
  const edge = s.addRoi("rect", "xy", [P(0, 0, 19), P(2, 2, 19)]);
  s.setRoiThickness(edge, 4);
  assert.deepEqual(roiSlices(s.rois[1], dims), [18, 19]);
});

test("an ellipse and a polygon give their own pixel counts; xz and yz panes read their own planes", async () => {
  const s = make();
  const client = fakeClient(s, () => 5);
  const e = s.rois[s.addRoi("ellipse", "xz", [P(5, 10, 2), P(25, 10, 12)]) - 1];
  const re = await computeRoiStats({ roi: e, state: s, client });
  assert.ok(Math.abs(re.count - Math.PI * 10 * 5) < 12, String(re.count));
  assert.equal(re.mean, 5);
  assert.equal(re.sd, 0);
  assert.equal(client.calls[0].axis, "xz");
  const g = s.rois[s.addRoi("polygon", "yz", [P(7, 1, 1), P(7, 11, 1), P(7, 1, 11)]) - 1];
  const rg = await computeRoiStats({ roi: g, state: s, client });
  assert.ok(Math.abs(rg.count - 50) <= 8, String(rg.count));
  assert.equal(client.calls[1].axis, "yz");
});

test("a thick slice (slab) is read as shown, and its thickness counts in the volume", async () => {
  const s = make({ x: 1, y: 1, z: 3 });
  s.setSlab({ mode: "mean", count: 5 });
  const roi = s.rois[s.addRoi("rect", "xy", [P(0, 0, 10), P(2, 2, 10)]) - 1];
  const client = fakeClient(s);
  const r = await computeRoiStats({ roi, state: s, client });
  assert.equal(client.calls[0].slab.mode, "mean");
  assert.equal(client.calls[0].slab.count, 5);
  assert.equal(r.thickness, 15);
  assert.equal(r.volume, 4 * 15);
});

test("errors: a region smaller than a pixel, a failed load, a cancelled run", async () => {
  const s = make();
  const tiny = s.rois[s.addRoi("rect", "xy", [P(5.1, 5.1, 3), P(5.3, 5.3, 3)]) - 1];
  await assert.rejects(computeRoiStats({ roi: tiny, state: s, client: fakeClient(s) }), /covers no voxel/);
  const roi = s.rois[s.addRoi("rect", "xy", [P(0, 0, 3), P(4, 4, 3)]) - 1];
  await assert.rejects(computeRoiStats({ roi, state: s, client: { loadPlane: async () => ({ assembler: null }) } }), /could not be read/);
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(computeRoiStats({ roi, state: s, client: fakeClient(s), signal: ac.signal }), (e) => e.cancelled === true);
});

test("a region thicker than the volume reads every slice once, however thick it says it is", () => {
  const roi = { plane: "xy", thickness: 1e9, pts: [{ x: 0, y: 0, z: 1 }, { x: 2, y: 2, z: 1 }] };
  assert.deepEqual(roiSlices(roi, { x: 4, y: 4, z: 3 }), [0, 1, 2]);
});
