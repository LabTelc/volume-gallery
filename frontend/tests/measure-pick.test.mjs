import test from "node:test";
import assert from "node:assert/strict";

import { brickDecoder, loadCoarseVolume, loadCoarseVolumeFromPlanes, pickVolume, pixelRay, tfOpacitySampler, CoarseVolume, UINT16_FLOAT16_OFFSET } from "../js/slice/measure.js";

const brickMeta = { levels: [{ lod: 0, dimensions: [2, 2, 2], brickGrid: [1, 1, 1] }], brickSize: 2, physicalBrickSize: 2, dimensions: [2, 2, 2] };
const load = (data, o) => loadCoarseVolume({ getMetadata: () => brickMeta, loadBrick: async () => ({ data }) }, o);
const half = (x) => { // float16 bits of a few exactly representable numbers
  const t = { 0.25: 0x3400, 0.5: 0x3800, 0.75: 0x3a00, 1: 0x3c00 }; return t[x];
};

test("coarse volume: 16-bit integer data is a fraction of 65535, not float16 bits", async () => {
  const vol = await load(new Uint16Array([0, 65535, 32768, 20000, 0, 0, 0, 0]), { dtype: "uint16" });
  assert.ok(Math.abs(vol.data[1] - 1) < 1e-6);
  assert.ok(Math.abs(vol.data[2] - 32768 / 65535) < 1e-6);
  assert.ok(Math.abs(vol.data[3] - 20000 / 65535) < 1e-6);
  assert.equal(brickDecoder(new Uint8Array(1))(255), 1);
});

test("coarse volume: float data is scaled to 0..1 over the data range, as the renderer does", async () => {
  // float16 data between 0.25 and 1: the renderer shows 0.25 as 0 and 1 as 1
  const bits = new Uint16Array([half(0.25), half(1), half(0.5), half(0.75), 0, 0, 0, 0].map((v) => v ?? 0));
  const vol = await load(bits, { dtype: "float32", dataRange: [0.25, 1] });
  assert.ok(Math.abs(vol.data[0] - 0) < 1e-6);
  assert.ok(Math.abs(vol.data[1] - 1) < 1e-6);
  assert.ok(Math.abs(vol.data[2] - 1 / 3) < 1e-6);
  assert.ok(Math.abs(vol.data[3] - 2 / 3) < 1e-6);
  const f32 = await load(new Float32Array([0.25, 1, 0.5, 0.75, 0, 0, 0, 0]), { dtype: "float32", dataRange: [0.25, 1] });
  assert.ok(Math.abs(f32.data[2] - 1 / 3) < 1e-6);
});

test("pick: a ray through empty space stops at the object, not at the box", () => {
  // 8^3 volume, zero except a solid block in the middle (values 0.8)
  const n = 8, data = new Float32Array(n * n * n);
  for (let z = 3; z < 5; z++) for (let y = 3; y < 5; y++) for (let x = 3; x < 5; x++) data[(z * n + y) * n + x] = 0.8;
  const vol = new CoarseVolume({ dims: { x: n, y: n, z: n }, data });
  const ray = { origin: [-5, 0.01, 0.01], dir: [1, 0, 0] };
  const size = [1, 1, 1], dims = { x: n, y: n, z: n };
  const tf = { points: [{ x: 0, y: 0 }, { x: 0.2, y: 0 }, { x: 0.4, y: 1 }, { x: 1, y: 1 }], densityScale: 50 };
  for (const opts of [{ mode: "dvr", tf }, { mode: "iso", isoValue: 0.5 }, { mode: "mip" }]) {
    const hit = pickVolume(vol, ray, size, dims, opts);
    assert.ok(hit, opts.mode);
    assert.ok(hit.point.x >= 2.5 && hit.point.x <= 3.6, `${opts.mode}: x ${hit.point.x}`);
  }
});

test("pick: the iso value is in windowed space", () => {
  const n = 8, data = new Float32Array(n * n * n);
  for (let z = 3; z < 5; z++) for (let y = 3; y < 5; y++) for (let x = 3; x < 5; x++) data[(z * n + y) * n + x] = 0.3;
  const vol = new CoarseVolume({ dims: { x: n, y: n, z: n }, data });
  const ray = { origin: [-5, 0.01, 0.01], dir: [1, 0, 0] };
  const dims = { x: n, y: n, z: n };
  const win = { windowCenter: 0.5, windowWidth: 0.5 }; // shows 0.25..0.75: a voxel of 0.3 is 0.1 in the window
  assert.equal(pickVolume(vol, ray, [1, 1, 1], dims, { mode: "iso", isoValue: 0.2, tf: win }), null);
  assert.ok(pickVolume(vol, ray, [1, 1, 1], dims, { mode: "iso", isoValue: 0.05, tf: win }));
});

test("pick: with the camera inside material there is no hit on the camera itself", () => {
  const n = 8, data = new Float32Array(n * n * n);
  for (let i = 0; i < data.length; i++) data[i] = 0.6 + 0.01 * (i % n); // solid everywhere (with a slope: a flat volume has no iso surface)
  const vol = new CoarseVolume({ dims: { x: n, y: n, z: n }, data });
  const dims = { x: n, y: n, z: n };
  const inside = { origin: [0, 0, 0], dir: [1, 0, 0] };
  for (const mode of ["iso", "dvr"]) {
    const trace = {};
    assert.equal(pickVolume(vol, inside, [1, 1, 1], dims, { mode, isoValue: 0.1, tf: { densityScale: 100 }, trace }), null, mode);
    assert.equal(trace.insideAtCamera, true);
  }
  // from outside, the face of a solid volume is the visible surface
  const hit = pickVolume(vol, { origin: [-3, 0, 0], dir: [1, 0, 0] }, [1, 1, 1], dims, { mode: "iso", isoValue: 0.1 });
  assert.ok(hit && hit.point.x < 1);
});

test("coarse volume from the server's planes: raw samples on the scale of the axis", async () => {
  const levels = [{ lod: 0, dimensions: [8, 8, 8] }, { lod: 1, dimensions: [2, 2, 3] }];
  const urls = [];
  const fetchFn = async (url) => {
    urls.push(url);
    const z = Number(/xy\/(\d+)/.exec(url)[1]);
    const plane = new Uint16Array(4).fill(1000 * (z + 1));
    return { ok: true, headers: new Map([["X-Plane-Dtype", "uint16"], ["X-Plane-Width", "2"], ["X-Plane-Height", "2"]]), arrayBuffer: async () => plane.buffer };
  };
  const vol = await loadCoarseVolumeFromPlanes({ baseUrl: "/s/tok/", levels, fullDims: [8, 8, 8], maxVoxels: 20, fetchFn });
  assert.deepEqual(urls.sort(), ["/s/tok/xy/0?level=1", "/s/tok/xy/1?level=1", "/s/tok/xy/2?level=1"]);
  assert.deepEqual(vol.dims, { x: 2, y: 2, z: 3 });
  assert.ok(Math.abs(vol.data[0] - 1000 / 65535) < 1e-6);
  assert.ok(Math.abs(vol.data[11] - 3000 / 65535) < 1e-6);
  assert.equal(vol.factor.x, 4);
  const bad = async () => ({ ok: true, headers: new Map([["X-Plane-Dtype", "uint16"], ["X-Plane-Width", "5"], ["X-Plane-Height", "2"]]), arrayBuffer: async () => new ArrayBuffer(20) });
  await assert.rejects(loadCoarseVolumeFromPlanes({ baseUrl: "/s/", levels, fullDims: [8, 8, 8], maxVoxels: 20, fetchFn: bad }), /expected 2x2/);
});

test("pick: a volume that is opaque everywhere (no empty background) does not put the point on the box face", () => {
  // like a sample in a medium: every voxel is above the end of the opacity ramp, a brighter block inside
  const n = 32, data = new Float32Array(n * n * n).fill(0.3);
  for (let z = 12; z < 20; z++) for (let y = 12; y < 20; y++) for (let x = 12; x < 20; x++) data[(z * n + y) * n + x] = 0.8;
  const vol = new CoarseVolume({ dims: { x: n, y: n, z: n }, data });
  const dims = { x: n, y: n, z: n };
  const tf = { points: [{ x: 0, y: 0 }, { x: 0.08, y: 0 }, { x: 0.14, y: 1 }, { x: 1, y: 1 }], densityScale: 1 };
  const hit = pickVolume(vol, { origin: [-5, 0.01, 0.01], dir: [1, 0, 0] }, [1, 1, 1], dims, { mode: "dvr", tf });
  assert.ok(hit, "a hit");
  assert.ok(hit.t > 4.5 + 0.01, `behind the face, not on it (t ${hit.t})`);   // the box face is at t = 4.5
  assert.ok(hit.point.x > 0.5 && hit.point.x < 4, `x ${hit.point.x}`);          // ... and not far inside
  // a lower density scale lets the ray go deeper
  const thin = pickVolume(vol, { origin: [-5, 0.01, 0.01], dir: [1, 0, 0] }, [1, 1, 1], dims, { mode: "dvr", tf: { ...tf, densityScale: 0.2 } });
  assert.ok(thin.t > hit.t);
});

test("pick: with boundary emphasis a uniform medium is transparent and the point is on the structure inside", () => {
  const n = 32, data = new Float32Array(n * n * n).fill(0.3);
  for (let z = 12; z < 20; z++) for (let y = 12; y < 20; y++) for (let x = 12; x < 20; x++) data[(z * n + y) * n + x] = 0.8;
  const vol = new CoarseVolume({ dims: { x: n, y: n, z: n }, data });
  const dims = { x: n, y: n, z: n };
  const tf = { points: [{ x: 0, y: 0 }, { x: 0.08, y: 0 }, { x: 0.14, y: 1 }, { x: 1, y: 1 }], densityScale: 50, gradientOpacity: 1 };
  const hit = pickVolume(vol, { origin: [-5, 0.01, 0.01], dir: [1, 0, 0] }, [1, 1, 1], dims, { mode: "dvr", tf });
  assert.ok(hit, "a hit");
  assert.ok(hit.point.x > 10 && hit.point.x < 14, `x ${hit.point.x}`); // the block starts at x = 12
});

test("pick: iso mode needs a gradient (a volume of one value has no surface); mip takes the brightest sample", () => {
  const n = 8, flat = new CoarseVolume({ dims: { x: n, y: n, z: n }, data: new Float32Array(n * n * n).fill(0.6) });
  const dims = { x: n, y: n, z: n }, ray = { origin: [-3, 0, 0], dir: [1, 0, 0] };
  assert.equal(pickVolume(flat, ray, [1, 1, 1], dims, { mode: "iso", isoValue: 0.1 }), null);
  // a bright spot at x = 5.5 in a dim volume: the MIP point is the spot, wherever the ray enters
  const data = new Float32Array(n * n * n).fill(0.2);
  data[(4 * n + 4) * n + 5] = 0.9;
  const spot = new CoarseVolume({ dims: { x: n, y: n, z: n }, data });
  const hit = pickVolume(spot, { origin: [-3, 0.01, 0.01], dir: [1, 0, 0] }, [1, 1, 1], dims, { mode: "mip" });
  assert.ok(hit && hit.point.x > 4.5 && hit.point.x < 6.5, `x ${hit && hit.point.x}`);
  // below the window there is nothing to show
  assert.equal(pickVolume(spot, { origin: [-3, 0.01, 0.01], dir: [1, 0, 0] }, [1, 1, 1], dims, { mode: "mip", tf: { windowCenter: 0.95, windowWidth: 0.1 } }), null);
});

// float16 bits of an integer -2048..63488 (exact for the values used here: multiples of a power of two that fit 11 bits)
const f16bits = (v) => {
  if (v === 0) return 0;
  const s = v < 0 ? 0x8000 : 0, a = Math.abs(v), e = Math.floor(Math.log2(a));
  return s | ((e + 15) << 10) | Math.round((a / 2 ** e - 1) * 1024);
};

test("coarse volume: 16-bit integers stored as float16 (r16float atlas) are value - 2048, not a fraction of 65535", async () => {
  // what kiln's sharded provider hands out without texture-formats-tier1: air (0) is float16(-2048) = 0xE800
  assert.equal(f16bits(-UINT16_FLOAT16_OFFSET), 0xe800);
  const raw = [0, 2048, 4096, 34816, 0, 0, 0, 0];
  const vol = await load(new Uint16Array(raw.map((v) => f16bits(v - UINT16_FLOAT16_OFFSET))), { dtype: "uint16", f16: true });
  raw.slice(0, 4).forEach((v, i) => assert.ok(Math.abs(vol.data[i] - v / 65535) < 1e-6, `voxel ${i}: ${vol.data[i]}`));
  // read as r16unorm instead, the air would be 0.9 of the range: every face of the box solid
  assert.ok(brickDecoder(new Uint16Array(1), { dtype: "uint16" })(0xe800) > 0.9);
  assert.equal(vol.source, "bricks");
});

test("pick: float16-stored 16-bit bricks pick the object, not the face of the box", async () => {
  const n = 16, raw = new Uint16Array(n * n * n).fill(f16bits(-UINT16_FLOAT16_OFFSET)); // air = 0
  for (let z = 6; z < 10; z++) for (let y = 6; y < 10; y++) for (let x = 8; x < 12; x++) raw[(z * n + y) * n + x] = f16bits(30720 - UINT16_FLOAT16_OFFSET);
  const meta = { levels: [{ lod: 0, dimensions: [n, n, n], brickGrid: [1, 1, 1] }], brickSize: n, physicalBrickSize: n, dimensions: [n, n, n] };
  const vol = await loadCoarseVolume({ getMetadata: () => meta, loadBrick: async () => ({ data: raw }) }, { dtype: "uint16", f16: true });
  const dims = { x: n, y: n, z: n }, tf = { points: [{ x: 0, y: 0 }, { x: 0.2, y: 0 }, { x: 1, y: 1 }], densityScale: 20 };
  const hit = pickVolume(vol, { origin: [-3, 0.01, 0.01], dir: [1, 0, 0] }, [1, 1, 1], dims, { mode: "dvr", tf });
  assert.ok(hit && hit.point.x > 7 && hit.point.x < 10, `x ${hit && hit.point.x}`); // the block starts at x = 8
});

test("pick: opacity is read as the renderer's 8-bit transfer function texture", () => {
  const o = tfOpacitySampler([{ x: 0, y: 0 }, { x: 1, y: 1 / 512 }]); // under 1/255 everywhere: 0 in the texture
  assert.equal(o(0.5), 0);
  assert.equal(o(1), 0);
  const ramp = tfOpacitySampler([{ x: 0, y: 0 }, { x: 1, y: 1 }]);
  assert.ok(Math.abs(ramp(1) - 1) < 1e-9);
  assert.ok(Math.abs(ramp(0.5) - 0.5) < 0.01);
  // a faint haze the curve would accumulate over a long ray is invisible on screen, so it is not a hit either
  const n = 16, vol = new CoarseVolume({ dims: { x: n, y: n, z: n }, data: new Float32Array(n * n * n).fill(0.5) });
  const hit = pickVolume(vol, { origin: [-3, 0.01, 0.01], dir: [1, 0, 0] }, [1, 1, 1], { x: 4000, y: 4000, z: 4000 },
    { mode: "dvr", tf: { points: [{ x: 0, y: 0 }, { x: 1, y: 1 / 512 }], densityScale: 1 } });
  assert.equal(hit, null);
});

test("pixel ray: an orthographic ray starts on its own pixel, not at the camera", () => {
  // camera at z = 2 looking down -z, orthographic half height 1 (column-major matrices)
  const view = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, -2, 1];
  const near = 0.01, far = 100;
  const proj = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1 / (far - near), 0, 0, 0, -near / (far - near), 1]; // wgpu-matrix ortho, depth 0..1
  const r = pixelRay(view, proj, 100, 100, 75, 25, [0, 0, 2], true); // a pixel up and to the right of the centre
  assert.ok(Math.abs(r.origin[0] - 0.5) < 1e-9 && Math.abs(r.origin[1] - 0.5) < 1e-9, `origin ${r.origin}`);
  assert.ok(Math.abs(r.dir[2] + 1) < 1e-9);
  const p = pixelRay(view, proj, 100, 100, 75, 25, [0, 0, 2]); // (as before: the camera position)
  assert.deepEqual(p.origin, [0, 0, 2]);
});
