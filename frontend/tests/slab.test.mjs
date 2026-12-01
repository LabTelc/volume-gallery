import test from "node:test";
import assert from "node:assert/strict";
import { SlabAssembler, insideRanges, slabOffsets, slabOn, slabStep } from "../js/slice/slab.js";
import { PlaneClient } from "../js/slice/plane-client.js";
import { PrivateBlockCache } from "../js/slice/block-cache.js";
import { SliceState } from "../js/slice/cursor.js";

test("slab planes: centred offsets, one voxel apart along the normal", () => {
  assert.deepEqual(slabOffsets(3), [-1, 0, 1]);
  assert.deepEqual(slabOffsets(4), [-1.5, -0.5, 0.5, 1.5]);
  assert.deepEqual(slabStep([0, 0, 1], { x: 1, y: 1, z: 2.5 }), [0, 0, 2.5]); // the next slice of a z stack
  const d = slabStep([Math.SQRT1_2, 0, Math.SQRT1_2], { x: 1, y: 1, z: 1 });
  assert.ok(Math.abs(Math.hypot(...d) - 1) < 1e-12); // one voxel in index space, whatever the direction
  const e = slabStep([Math.SQRT1_2, 0, Math.SQRT1_2], { x: 1, y: 1, z: 3 }); // anisotropic: |step / spacing| = 1
  assert.ok(Math.abs(Math.hypot(e[0] / 1, e[1] / 1, e[2] / 3) - 1) < 1e-12);
  assert.equal(slabOn({ mode: "max", count: 1 }), false);
  assert.equal(slabOn({ mode: "off", count: 9 }), false);
  assert.equal(slabOn({ mode: "median", count: 2 }), true);
});

test("insideRanges agrees with testing every pixel", () => {
  const plan = { p0: [-3.3, 1.25, 2], du: [0.7, 0.2, -0.45], dv: [0.1, -0.6, 0.3], dims: [10, 7, 5], width: 23, height: 17 };
  const rg = insideRanges(plan);
  for (let r = 0; r < plan.height; r++) {
    for (let c = 0; c < plan.width; c++) {
      const inside = [0, 1, 2].every((k) => { const p = plan.p0[k] + r * plan.dv[k] + c * plan.du[k]; return p >= -0.5 && p < plan.dims[k] - 0.5; });
      assert.equal(c >= rg[2 * r] && c <= rg[2 * r + 1], inside, `r ${r} c ${c}`);
    }
  }
});

// a fake part: a whole-volume plane of fixed values (every sample inside)
const part = (values, dtype = "uint16") => {
  const data = dtype === "float32" ? Float32Array.from(values) : Uint16Array.from(values);
  return { width: values.length, height: 1, data, plane: { dtype, data }, pending: 0, complete: true, p0: [0, 0, 0], du: [1, 0, 0], dv: [0, 1, 0], dims: [values.length, 1, 1], takeDirty: () => null };
};

test("mean, median and maximum of the planes, in the data's type", () => {
  const planes = [[1, 10, 7], [2, 30, 7], [6, 20, 8], [9, 0, 8]];
  const combine = (mode, dtype = "uint16") => {
    const s = new SlabAssembler({ mode, count: planes.length, width: 3, height: 1 });
    planes.forEach((p, i) => s.attach(i, part(p, dtype)));
    return [...s.data];
  };
  assert.deepEqual(combine("max"), [9, 30, 8]);
  assert.deepEqual(combine("mean"), [5, 15, 8]);          // 4.5 -> 5 (rounded), 15, 7.5 -> 8
  assert.deepEqual(combine("median"), [4, 15, 8]);        // (2+6)/2, (10+20)/2, (7+8)/2 rounded
  assert.deepEqual(combine("mean", "float32"), [4.5, 15, 7.5]);
});

test("a pixel combines only the planes whose sample is inside the volume", () => {
  const s = new SlabAssembler({ mode: "mean", count: 2, width: 2, height: 1 });
  s.attach(0, part([10, 10]));
  const out = part([0, 30]);
  out.p0 = [-1, 0, 0]; // its first pixel is outside the volume (left of it)
  out.dims = [2, 1, 1];
  s.attach(1, out);
  assert.deepEqual([...s.data], [10, 20]); // not (10 + 0) / 2
  assert.equal(s.complete, true);
});

// --------------------------------------------------------------------- a whole load against a fake server

// An 8^3 volume of one block, voxel (x, y, z) = 100 * z + x (so a z slab of an xy plane is easy to check), spacing 1.
const N = 8;
const voxel = (x, y, z) => 100 * z + x + (z === 5 ? 1000 : 0); // z = 5 stands out: the maximum sees it, the median does not
function fakeFetch() {
  const block = new Uint16Array(N ** 3);
  for (let z = 0; z < N; z++) for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) block[(z * N + y) * N + x] = voxel(x, y, z);
  const plans = [];
  return {
    plans,
    fetchFn: async (url, init) => {
      const body = JSON.parse(init.body);
      if (url.endsWith("plan")) {
        // pixel (c, r) centre: origin + (c + .5) * pixel * u + (r + .5) * pixel * v; voxel i has its centre at (i + .5)
        const { origin, u, v, pixel, width, height } = body;
        const p0 = [0, 1, 2].map((k) => origin[k] + 0.5 * pixel * (u[k] + v[k]) - 0.5);
        plans.push(p0[2]);
        return new Response(JSON.stringify({ width, height, dtype: "uint16", blockSize: N, dims: { x: N, y: N, z: N }, p0, du: u.map((c) => c * pixel), dv: v.map((c) => c * pixel), blocks: [0, 0, 0, width * height] }));
      }
      const head = new DataView(new ArrayBuffer(16));
      head.setUint32(12, block.byteLength, true);
      const end = new DataView(new ArrayBuffer(16));
      for (const o of [0, 4, 8]) end.setUint32(o, 0xffffffff, true);
      end.setUint32(12, 1, true);
      const bytes = new Uint8Array(32 + block.byteLength);
      bytes.set(new Uint8Array(head.buffer), 0);
      bytes.set(new Uint8Array(block.buffer), 16);
      bytes.set(new Uint8Array(end.buffer), 16 + block.byteLength);
      return new Response(bytes);
    },
  };
}

test("a thick slice loads its planes and combines them", async () => {
  const server = fakeFetch();
  const client = new PlaneClient({ baseUrl: "/s/", fetchFn: server.fetchFn, compress: false, link: "fast", cache: new PrivateBlockCache({ maxBytes: 1e7 }) });
  const st = new SliceState({ dims: { x: N, y: N, z: N }, spacing: { x: 1, y: 1, z: 1 }, dtype: "uint16" });
  st.setPos({ x: 4.5, y: 4.5, z: 4.5 }); // the xy plane through z = 4
  const geom = st.paneGeom("xy");
  const load = async (mode, count) => {
    st.setSlab({ mode, count });
    const { assembler } = await client.loadPlane(geom.spec(), { slab: st.slabFor(geom) });
    return assembler;
  };
  const plane = (await client.loadPlane(geom.spec())).assembler;
  const max = await load("max", 3);
  const median = await load("median", 3);
  const mean = await load("mean", 5);
  assert.ok(max.complete && median.complete && mean.complete);
  assert.deepEqual(server.plans.slice(1, 4).sort(), [3, 4, 5]); // the planes z = 3, 4, 5 (voxel index space)
  // compare pixel by pixel with the plane itself: value = 100 * z + x (+ 1000 at z = 5)
  for (let i = 0; i < plane.data.length; i++) {
    const v4 = plane.data[i]; // z = 4
    if (!v4) continue; // (outside the volume)
    const x = v4 - 400;
    assert.equal(max.data[i], voxel(x, 0, 5));                       // 1500 + x: z = 5 wins
    assert.equal(median.data[i], voxel(x, 0, 4));                    // the middle of 300 + x, 400 + x, 1500 + x
    assert.equal(mean.data[i], Math.round((voxel(x, 0, 2) + voxel(x, 0, 3) + voxel(x, 0, 4) + voxel(x, 0, 5) + voxel(x, 0, 6)) / 5));
  }
});

test("thick slices are part of the view's parameters and of the pane's image key", () => {
  const st = new SliceState({ dims: { x: 8, y: 8, z: 8 }, spacing: { x: 1, y: 1, z: 1 }, dtype: "uint8" });
  assert.equal(st.slabFor(st.paneGeom("xy")), null);
  assert.equal(st.slabKey, "");
  st.setSlab({ mode: "max", count: 99 });
  assert.deepEqual(st.slab, { mode: "max", count: 64 }); // at most SLAB_MAX
  st.setSlab({ count: 7 });
  assert.equal(st.toParams().slab, "max:7");
  assert.equal(st.slabKey, "max:7");
  assert.deepEqual(st.slabFor(st.paneGeom("xz")).step.map(Math.abs), [0, 1, 0]);
  const b = new SliceState({ dims: { x: 8, y: 8, z: 8 }, spacing: { x: 1, y: 1, z: 1 }, dtype: "uint8" });
  b.applyParams(st.toParams());
  assert.deepEqual(b.slab, { mode: "max", count: 7 });
  b.applyParams({ cursor: "4,4,4" }, { complete: true }); // a bookmark without one: back to the single plane
  assert.equal(b.slab.mode, "off");
  b.applyParams({ slab: "bogus:3" });
  assert.equal(b.slab.mode, "off");
});

test("blocks are asked for deflated only while the link is slow", async () => {
  const server = fakeFetch();
  const encs = [];
  const fetchFn = (url, init) => {
    if (url.endsWith("blocks")) {
      const enc = JSON.parse(init.body).enc;
      encs.push(enc);
      if (enc === "deflate") return Promise.reject(new Error("stop here")); // (the fake server sends plain blocks)
    }
    return server.fetchFn(url, init);
  };
  const st = new SliceState({ dims: { x: N, y: N, z: N }, spacing: { x: 1, y: 1, z: 1 }, dtype: "uint16" });
  const spec = st.paneGeom("xy").spec();
  const fast = new PlaneClient({ baseUrl: "/s/", fetchFn, compress: true, link: "fast", cache: new PrivateBlockCache({ maxBytes: 1e7 }) });
  assert.ok((await fast.loadPlane(spec)).assembler.complete);
  const slow = new PlaneClient({ baseUrl: "/s/", fetchFn, compress: true, link: "slow", cache: new PrivateBlockCache({ maxBytes: 1e7 }) });
  await assert.rejects(slow.loadPlane(spec), /stop here/);
  assert.deepEqual(encs, ["identity", "deflate"]);
});
