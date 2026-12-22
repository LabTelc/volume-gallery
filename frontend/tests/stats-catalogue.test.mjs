import test from "node:test";
import assert from "node:assert/strict";
import {
  CATALOGUE, csvCells, csvHeader, formatStat, keysIn, regionCsvKeys, setCatalogue, sliceCsvKeys, sliceRegionStats, statsRows, statsSummary,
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
    assert.ok(regionCsvKeys().includes("p90"));
  } finally {
    setCatalogue(before);
  }
});
