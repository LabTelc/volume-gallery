import test from "node:test";
import assert from "node:assert/strict";
import { around, autoRange, extent, floodFill, lineRuns, maskPixels, otsu, runsToBits } from "../js/slice/region-grow.js";

// a 12 x 8 slice: background 100 (+- noise), a bright blob of 1000 at x 2..5, y 2..4 and a second one at x 9..10, y 5..6
function slice() {
  const W = 12, H = 8, data = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) data[y * W + x] = 100 + ((x * 7 + y * 3) % 5);
  for (let y = 2; y <= 4; y++) for (let x = 2; x <= 5; x++) data[y * W + x] = 1000 + x;
  for (let y = 5; y <= 6; y++) for (let x = 9; x <= 10; x++) data[y * W + x] = 990;
  return { data, width: W, height: H };
}

test("Otsu splits two populations between them", () => {
  const s = otsu([10, 11, 12, 10, 11, 90, 91, 92, NaN]);
  assert.ok(s.t > 12 && s.t <= 90, `t = ${s.t}`);
  assert.equal(s.mu0, 10.8);
  assert.equal(s.mu1, 91);
  assert.deepEqual(otsu([5, 5]), { t: 5, mu0: 5, mu1: 5, min: 5, max: 5 });
  assert.equal(otsu([NaN]), null);
});

test("the range is the clicked value's side of the threshold, open towards the slice's extreme; tolerance takes in more", () => {
  const split = { t: 50, mu0: 10, mu1: 90, min: 0, max: 100 };
  assert.deepEqual(autoRange(split, 80, -5, 120), { lo: 50, hi: 120, side: "high" });
  assert.deepEqual(autoRange(split, 20, -5, 120), { lo: -5, hi: 50, side: "low" });
  assert.deepEqual(autoRange(split, 80, -5, 120, 0.25), { lo: 30, hi: 120, side: "high" });
  assert.deepEqual(autoRange(split, 20, -5, 120, -0.25), { lo: -5, hi: 30, side: "low" });
  assert.deepEqual(autoRange(split, 52, -5, 120, -0.5), { lo: 52, hi: 120, side: "high" });   // (the click stays in)
});

test("the fill takes the connected pixels in range, cropped to them", () => {
  const p = slice();
  const r = floodFill(p, 3, 3, 500, Infinity);
  assert.deepEqual([r.u0, r.v0, r.w, r.h, r.count], [2, 2, 4, 3, 12]);
  assert.equal(r.mean, 1003.5);
  assert.ok(r.bits.every((b) => b === 1));
  assert.equal(floodFill(p, 0, 0, 500, Infinity), null);         // (the click is out of the range)
  const bg = floodFill(p, 0, 0, 0, 200);
  assert.equal(bg.count, 12 * 8 - 12 - 4);
  assert.equal(bg.bits[3 * 12 + 3], 0);                           // the hole of the blob
  const { lo, hi } = extent(p.data);
  assert.deepEqual([lo, hi], [100, 1005]);
  assert.equal(around(p, 0, 0, 1).length, 4);
});

test("corners connect only with 8-connectivity", () => {
  const data = new Float32Array([1, 0, 0, 1]);    // 2 x 2: a diagonal
  const p = { data, width: 2, height: 2 };
  assert.equal(floodFill(p, 0, 0, 1, 1, 4).count, 1);
  assert.equal(floodFill(p, 0, 0, 1, 1, 8).count, 2);
});

test("runs, pixels and line runs", () => {
  const bits = runsToBits([1, 3, 4, 1], 3, 3);
  assert.deepEqual([...bits], [0, 1, 1, 1, 0, 0, 0, 0, 1]);
  const px = maskPixels(new Uint8Array([1, 1, 1, 1, 1, 1, 1, 1, 1]), 3, 3, "#ff8000");
  assert.deepEqual([...px.slice(0, 4)], [255, 128, 0, 242]);                 // an edge pixel
  assert.equal(px[(4) * 4 + 3], Math.round(255 * 0.32));                    // the middle one
  assert.equal(px[1 * 4 + 3] > 0, true);
  assert.deepEqual(lineRuns(bits, 3, 3, "v", 0), [[1, 3]]);
  assert.deepEqual(lineRuns(bits, 3, 3, "u", 2), [[0, 1], [2, 3]]);
  assert.deepEqual(lineRuns(bits, 3, 3, "u", 5), []);
});
