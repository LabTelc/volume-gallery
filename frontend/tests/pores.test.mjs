// Pore analyses: the request, the texts and the charts (js/slice/pores.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { analysisRequest, defaultEdge, histogramSvg, lengthSvg, niceTop, percent, poreColumns, poresLine, profileSvg, settingsLine, thicknessBins } from "../js/slice/pores.js";
import { boxSpec, kindLabel, sizeText } from "../js/slice/region-geom.js";
import { paneRegionSvg } from "../js/slice/region-svg.js";
import { PaneGeometry } from "../js/slice/geometry.js";

const form = { name: "", color: "#4cc9f0", level: 1, lo: 100, hi: 900, sigma: 1, minVoxels: 27, corners: true, edge: null, regionId: null };

test("the request: no lower limit at the bottom of the range, the edge by what is analysed", () => {
  const whole = analysisRequest(form, 100, "Pores 1");
  assert.deepEqual([whole.lo, whole.hi, whole.edge, whole.name, whole.connectivity, whole.region_id], [null, 900, "drop", "Pores 1", 26, null]);
  const part = analysisRequest({ ...form, lo: 200, regionId: 4, corners: false, name: " Mine " }, 100, "Pores 1");
  assert.deepEqual([part.lo, part.edge, part.name, part.connectivity, part.region_id], [200, "keep", "Mine", 6, 4]);
  assert.equal(analysisRequest({ ...form, edge: "keep" }, 100, "x").edge, "keep");
  assert.equal(defaultEdge(null), "drop");
});

test("a porosity keeps the digits that say something", () => {
  assert.equal(percent(0.12345), "12.3 %");
  assert.equal(percent(0.0321), "3.21 %");
  assert.equal(percent(0.000123), "0.0123 %");
  assert.equal(percent(0), "0 %");
  assert.equal(percent(null), "\u2013");
});

test("the lines of an analysis", () => {
  assert.equal(poresLine({ pores: 1234, porosity: 0.0321 }), "1,234 pores \u00b7 porosity 3.21 %");
  assert.equal(poresLine({ pores: 1, porosity: 0.5 }), "1 pore \u00b7 porosity 50 %");
  assert.equal(poresLine({ hi: 3 }), "");
  const line = settingsLine({ hi: 900, sigma: 0, min_voxels: 1, connectivity: 6, edge: "keep", region_name: "Core" }, "Full resolution");
  assert.equal(line, "values up to 900 \u00b7 Full resolution \u00b7 no smoothing \u00b7 at least 1 voxel \u00b7 joined by faces \u00b7 voids at the edge kept \u00b7 inside Core");
});

test("the top of an axis is a round number at or above the largest value", () => {
  assert.deepEqual([0.7, 1, 13, 20, 21, 501, 0].map(niceTop), [1, 1, 20, 20, 50, 1000, 1]);
});

test("the bars: one for each bin with pores, all inside the drawing", () => {
  const h = { edges: [1, 2, 4, 8], counts: [5, 0, 1], volumes: [1, 0, 3] };
  const svg = histogramSvg(h, "counts", String);
  assert.equal(svg.match(/class="pores-bar"/g).length, 2);
  assert.match(svg, /<title>1 \u2013 2: 5<\/title>/);
  assert.match(histogramSvg(h, "volumes", String), /<title>4 \u2013 8: 75 %<\/title>/);
  assert.ok(!/NaN|undefined|Infinity/.test(svg));
  assert.equal(histogramSvg({ edges: [], counts: [], volumes: [] }, "counts", String), "");
});

test("the profile breaks where nothing was analysed, and names the slice to go to", () => {
  const svg = profileSvg({ z: [0.5, 1.5, 2.5, 3.5], porosity: [0.1, null, 0.2, 0] });
  assert.equal(svg.match(/d="([^"]*)"/)[1].match(/M/g).length, 2);
  assert.deepEqual([...svg.matchAll(/data-z="(\d+)"/g)].map((m) => m[1]), ["0", "2", "3"]);
  assert.equal(profileSvg({ z: [0.5], porosity: [0.1] }), "");
});

test("a pores region is drawn from its slices, with what was found as its label", () => {
  const spec = { hi: 900, bbox: [[2, 12], [3, 13], [4, 8]], pores: 7, porosity: 0.1 };
  assert.deepEqual(boxSpec("pores", spec), { center: [7, 8, 6], half: [5, 5, 2] });
  assert.deepEqual(boxSpec("pores", { hi: 900 }).half, [0, 0, 0]);
  assert.equal(kindLabel({ kind: "pores", spec }), "Pores");
  assert.match(sizeText("pores", spec, { x: 1, y: 1, z: 1 }, "micrometer"), /within 10/);
  const geom = new PaneGeometry({ axis: "xy", R: [1, 0, 0, 0, 1, 0, 0, 0, 1], psi: 0, pos: { x: 10, y: 10, z: 5.5 }, dims: { x: 20, y: 20, z: 20 }, spacing: { x: 1, y: 1, z: 1 }, pixel: 1 });
  const mask = { plane: "xy", bits: new Uint8Array([1]), w: 1, h: 1, url: "data:x", a0: 2, a1: 3, b0: 3, b1: 4, n0: 5, n1: 6 };
  const { svg } = paneRegionSvg({ geom, regions: [{ id: 1, kind: "pores", spec, color: "#4cc9f0", name: "P" }], sliceMask: () => mask, width: 200, height: 200, view: { cx: 0, cy: 0, zoom: 1 }, ppv: 5, flip: false });
  assert.match(svg, /<image/);
  assert.match(svg, /P: 7 pores/);
});

test("the request: a network is one of split pores, and nothing more is asked for unless it is chosen", () => {
  const plain = analysisRequest(form, 0, "x");
  assert.deepEqual([plain.split, plain.shape, plain.network, plain.thickness_map, plain.spatial], [false, false, false, false, false]);
  const all = analysisRequest({ ...form, network: true, thickness: true, splitRadius: 6 }, 0, "x");
  assert.deepEqual([all.split, all.split_radius, all.network, all.thickness_map], [true, 6, true, true]);
});

test("the table has the columns that were measured", () => {
  const keys = (s) => poreColumns(s).map((c) => c[0]);
  assert.deepEqual(keys({}), ["id", "voxels", "voxels", "a", "z"]);
  assert.deepEqual(keys({ voids: 3, throats: 0, sphericity_median: 0.9 }), ["id", "voxels", "voxels", "a", "sphericity", "inscribed", "throats", "z"]);
  assert.deepEqual(keys({ thickness_mean: 4 }), ["id", "voxels", "voxels", "a", "inscribed", "thickness", "z"]);
});

test("the local thickness as bars: every volume is in one, in at most 30", () => {
  const few = thicknessBins({ diameter: [4, 8], volume: [1, 3] }, 4);
  assert.deepEqual([few.edges, few.volumes], [[2, 6, 10], [1, 3]]);
  const t = { diameter: Array.from({ length: 64 }, (_, i) => (i + 1) * 0.3), volume: new Array(64).fill(1) };
  const many = thicknessBins(t, 0.3);
  assert.ok(many.volumes.length <= 30 && many.edges.length === many.volumes.length + 1);
  assert.equal(many.volumes.reduce((a, b) => a + b), 64);
});

test("a line over a length, with its band and the level to compare it with", () => {
  const svg = lengthSvg({ x: [1, 2, 4], y: [0.1, 0.2, 0.15], low: [0, 0.1, 0.1], high: [0.4, 0.3, 0.2], levels: [[0.1, "level"]], length: String, label: "L" });
  assert.match(svg, /class="pores-band"/);
  assert.match(svg, /<title>2: 20 % \(10 % \u2013 30 %\)<\/title>/);
  assert.ok(!/NaN|undefined|Infinity/.test(svg));
  assert.equal(lengthSvg({ x: [1], y: [1], length: String, label: "L" }), "");
});
