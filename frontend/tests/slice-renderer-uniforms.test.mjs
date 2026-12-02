import test from "node:test";
import assert from "node:assert/strict";
import { UNIFORM_BYTES, buildUniforms, shaderSource } from "../js/slice/slice-renderer.js";

const view = {
  width: 800, height: 600, view: { centerU: 10, centerV: 20 }, ppv: { u: 2, v: 2 }, flip: { u: 1, v: -1 },
  extent: { u: 512, v: 256 }, window: { center: 1000, width: 2000 }, invert: false, gamma: 1, lut: false,
};

test("the uniform block is a whole number of vec4s and matches the buffer size", () => {
  const u = buildUniforms(view);
  assert.equal(u.length * 4, UNIFORM_BYTES);
  assert.equal(UNIFORM_BYTES % 16, 0);
  // the shader's struct has as many vec4f members
  assert.equal((shaderSource("uint").match(/^\s+[a-h]: vec4f,/gm) ?? []).length, UNIFORM_BYTES / 16);
});

test("without display effects a pane draws as before: bilinear, no tint, no contours, no relief", () => {
  const u = buildUniforms(view);
  assert.deepEqual([...u.slice(0, 20)], [800, 600, 10, 20, 2, 2, 1, -1, 512, 256, 1000, 2000, 1, 1, 0, Math.fround(0.06), 0, 256, 1, 0]);
  assert.deepEqual([...u.slice(20, 24)], [1, 0, 0, 0]);
  assert.deepEqual([...u.slice(28, 32)], [0, 0, 0.5, 0]); // no tone curve, no equalisation
});

test("display effects are packed; the light from the top left travels down and to the right", () => {
  const u = buildUniforms({ ...view, interpolation: 2, clipping: true, contours: 8, relief: 1.5, reliefAngle: 315, voxelsPerTexel: 2 });
  assert.deepEqual([...u.slice(20, 24)], [2, 1, 8, 1.5]);
  assert.ok(u[24] > 0.7 && u[25] > 0.7, `${u[24]}, ${u[25]}`);
  assert.equal(u[26], 2);
  const fromRight = buildUniforms({ ...view, reliefAngle: 90 });
  assert.ok(Math.abs(fromRight[24] + 1) < 1e-6 && Math.abs(fromRight[25]) < 1e-6); // travels to the left
});
