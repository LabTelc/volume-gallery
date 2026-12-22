import test from "node:test";
import assert from "node:assert/strict";
import { curveSvg, groupCharts } from "../js/slice/stats-charts.js";
import {
  CATALOGUE, GROUPS, csvCells, csvHeader, formatStat, keysIn, regionCsvKeys, setCatalogue, sliceCsvKeys, sliceRegionStats, statsRows, statsSummary,
} from "../js/slice/stats-catalogue.js";

test("the built-in catalogue has the server's keys in its order (helpers/stats.py)", () => {
  assert.deepEqual(CATALOGUE.map((s) => s.key), ["count", "area", "volume", "mean", "sd", "min", "max", "median", "perimeter", "equivalent_diameter"]);
  assert.deepEqual(regionCsvKeys(), ["count", "volume", "mean", "sd", "min", "max", "median"]);
  assert.equal(sliceCsvKeys().length, CATALOGUE.length);
});

test("values are formatted by kind, and a table pairs mean with SD and min with max", () => {
  assert.equal(formatStat("count", 1234567), "1,234,567");
  assert.equal(formatStat("volume", 2e9, "micrometer"), "2 mm\u00b3");
  assert.equal(formatStat("mean", 5305.25), "5305.3");
  assert.equal(formatStat("median", null), "\u2014");
  const stats = { values: { median: 7, mean: 5.5, sd: 1, min: 1, max: 9, count: 10, volume: 80 }, exact: { median: false } };
  assert.deepEqual(keysIn(stats.values), ["count", "volume", "mean", "sd", "min", "max", "median"]);
  assert.deepEqual(statsRows(stats, { unit: "micrometer" }).map(([k, v]) => `${k}: ${v}`),
    ["Voxels: 10", "Volume: 80 \u00b5m\u00b3", "Mean \u00b1 SD: 5.5 \u00b1 1", "Min \u2013 Max: 1 \u2013 9", "Median: 7 (approx.)"]);
  assert.deepEqual(statsRows({ values: { count: 3, mean: 2 } }).map(([k]) => k), ["Voxels", "Mean"]);   // (alone: no pairs)
  assert.equal(statsSummary(stats, "micrometer"), "mean 5.5 \u00b7 80 \u00b5m\u00b3");
  assert.equal(statsSummary({ values: { mean: 2, area: 1e6, volume: 9 } }, "micrometer"), "mean 2 \u00b7 1 mm\u00b2");   // (a slice region: its area)
  assert.equal(statsSummary({ values: { count: 0 } }), "");
});

test("CSV columns of the catalogue: counts whole, sizes with their unit, empty where there is none", () => {
  assert.deepEqual(csvHeader(["count", "area", "volume", "mean", "perimeter"], "micrometer"),
    ["voxels", "area (micrometer^2)", "volume (micrometer^3)", "mean", "perimeter (micrometer)"]);
  assert.deepEqual(csvCells({ count: 12.0, mean: 1 / 3, volume: null }, ["count", "mean", "volume", "sd"]), [12, 0.3333333, "", ""]);
  assert.deepEqual(csvCells(undefined, ["count"]), [""]);
});

test("a slice region's statistics measured in the browser take the catalogue's keys", () => {
  const d = { count: 30, area: 15, volume: 45, mean: 4, sd: 2, min: 1, max: 8, median: 4, medianExact: true, perimeter: 16, equivalentDiameter: 4.37, slices: 3, thickness: 1 };
  const s = sliceRegionStats(d, "micrometer");
  assert.deepEqual(Object.keys(s.values), ["count", "area", "volume", "mean", "sd", "min", "max", "median", "perimeter", "equivalent_diameter"]);
  assert.deepEqual(s.notes, { area: " (one slice)", volume: " (3 slices)" });
  assert.match(sliceRegionStats({ ...d, slices: 1, thickness: 3 }, "micrometer").notes.volume, /\u00d7 3 \u00b5m thick/);
  assert.equal(sliceRegionStats(null), null);
});

test("the server's catalogue replaces the built-in one; a malformed one does not", () => {
  const before = CATALOGUE;
  setCatalogue([{ nope: 1 }]);
  assert.equal(CATALOGUE, before);
  setCatalogue([...before, { key: "p90", label: "P90", title: "", kind: "value", scope: "all", default: false }]);
  try {
    assert.ok(!regionCsvKeys().includes("p90") && !sliceCsvKeys().includes("p90"));      // (only where it was computed)
    assert.ok(regionCsvKeys([undefined, { p90: 4 }]).includes("p90"));
  } finally {
    setCatalogue(before);
  }
});

test("statistics beyond the basic ones are shown by group, with units of their own", () => {
  const before = CATALOGUE;
  setCatalogue([...before, { key: "surface_to_volume", label: "S/V", title: "", kind: "per_length", scope: "all", default: false, group: "shape" },
    { key: "euler", label: "Euler number", title: "", kind: "count", scope: "all", default: false, group: "shape" }]);
  try {
    const stats = { values: { count: 5, mean: 2, surface_to_volume: 0.25, euler: -3 } };
    assert.deepEqual(statsRows(stats, { unit: "micrometer", group: "shape" }).map(([k, v]) => [k, v]), [["S/V", "0.25 / \u00b5m"], ["Euler number", "-3"]]);
    assert.deepEqual(statsRows(stats, { group: "basic" }).map(([k]) => k), ["Voxels", "Mean"]);
    assert.deepEqual(csvHeader(["surface_to_volume"], "millimeter"), ["surface_to_volume (1/millimeter)"]);
  } finally {
    setCatalogue(before);
  }
  assert.deepEqual(GROUPS.map((g) => g.key), ["intensity", "reference", "sharpness", "texture", "frequency", "shape", "spatial"]);   // (as helpers/stats.py)
});

test("the curves of the statistics", () => {
  const stats = { curves: { power_spectrum: { x: [0.01, 0.02, 0.05], y: [1000, 0, 10] }, autocorrelation: { x: [0, 5, 10], y: [1, 0.2, -0.1] }, radial_profile: { x: [0.1, 0.5, 0.9], y: [7, 7, 7] } } };
  const [power, acf] = groupCharts("frequency", stats);
  assert.equal(power[2].match(/class="pores-hit"/g).length, 2);      // (no logarithm of 0)
  assert.match(power[2], /<title>100 \u00b5m: 1000<\/title>/);
  assert.match(acf[2], /1\/e/);
  assert.equal(groupCharts("spatial", stats).length, 1);
  assert.deepEqual([groupCharts("shape", stats), groupCharts("frequency", {})], [[], []]);
  for (const [, , svg] of [power, acf, ...groupCharts("spatial", stats)]) assert.ok(!/NaN|undefined|Infinity/.test(svg));
  assert.equal(curveSvg({ x: [1], y: [1], xText: String, label: "" }), "");
});
