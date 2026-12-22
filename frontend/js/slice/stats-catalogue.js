// The statistics of regions, shown one way everywhere: the catalogue (the server's helpers/stats.py, served at
// GET /api/stats/catalogue; this copy is used until it has loaded, and offline), formatting by kind, the statistics table,
// the one-line summary and the CSV columns. Used by the Regions panel (regions in 3D, statistics from the server) and the
// Measure panel (slice regions, measured in the browser with the same keys). Pure code, no DOM: unit-tested.
//
// A statistics object is { values: { key: number }, exact: { key: bool } }, the server's `stats` of a region (plus level,
// voxel_size, unit, computed_at); slice regions' are made by sliceRegionStats.

import { tm, tn, tr } from "../i18n.js";
import { formatPower } from "./measure-kinds.js";

/** A data value: whole numbers as they are, others with 5 significant digits; a dash when there is none. */
export function formatValue(v) {
  if (!Number.isFinite(v)) return "\u2014";
  return Number.isInteger(v) ? String(v) : String(+v.toPrecision(5));
}

/**
 * key, label, title, kind (count | value | length | area | volume | per_length), scope (all | slice), default, group (none:
 * "basic"): as helpers/stats.py. Here only the basic ones; the server's catalogue brings the rest.
 */
export let CATALOGUE = [
  { key: "count", label: tr("Voxels"), title: tr("The number of voxels inside (a voxel is inside when its centre is)"), kind: "count", scope: "all", default: true },
  { key: "area", label: tr("Area"), title: tr("The area on the region's slice"), kind: "area", scope: "slice", default: true },
  { key: "volume", label: tr("Volume"), title: tr("The voxels inside times the volume of one voxel at the level"), kind: "volume", scope: "all", default: true },
  { key: "mean", label: tr("Mean"), title: tr("The mean of the stored values inside"), kind: "value", scope: "all", default: true },
  { key: "sd", label: "SD", title: tr("The standard deviation of the values inside (sample, n − 1)"), kind: "value", scope: "all", default: true },
  { key: "min", label: tr("Min"), title: tr("The smallest value inside"), kind: "value", scope: "all", default: true },
  { key: "max", label: tr("Max"), title: tr("The largest value inside"), kind: "value", scope: "all", default: true },
  { key: "median", label: tr("Median"), title: tr("The median of the values inside (from a regular subsample above 2 million voxels)"), kind: "value", scope: "all", default: true },
  { key: "perimeter", label: tr("Perimeter"), title: tr("The length of the region's outline on its slice"), kind: "length", scope: "slice", default: true },
  { key: "equivalent_diameter", label: tr("Equiv. ⌀"), title: tr("The diameter of the circle of the same area"), kind: "length", scope: "slice", default: true },
];
/** What can be computed besides the basic statistics: the server's groups, their names, what is in them, and what to mind. */
export const GROUPS = [
  { key: "intensity", label: tr("Distribution"), title: tr("Robust means, spreads, skewness, kurtosis, entropy, percentiles, energy"),
    note: tr("Means, spreads and percentiles depend on the scanner's offset and gain: compare them only between scans calibrated alike. Skewness, kurtosis, entropy and the tail ratio do not depend on them.") },
  { key: "reference", label: tr("SNR and CNR"), title: tr("Signal and contrast to noise, against another region, such as the air or an even material"),
    note: tr("SNR depends on the scanner's offset; CNR does not.") },
  { key: "sharpness", label: tr("Sharpness and gradients"), title: tr("Gradients, Laplacian variance, local spreads"),
    note: tr("In the values' own units, so they grow with the scanner's gain; noise raises all of them.") },
  { key: "texture", label: tr("Texture"), title: tr("GLCM, run lengths, zones, dependence and tone differences (as pyradiomics)"),
    note: tr("In 32 grey levels from the region's smallest to its largest value, so a few extreme voxels change them. Compare only at the same voxel size.") },
  { key: "frequency", label: tr("Frequencies"), title: tr("Power spectrum, autocorrelation, wavelets"),
    note: tr("The sizes of the structures; noise adds to the finest.") },
  { key: "shape", label: tr("Shape"), title: tr("Surface, sphericity, extents, axes, inertia, Euler number"), note: "" },
  { key: "spatial", label: tr("Spatial pattern"), title: tr("Centre of mass, core and rim, likeness of neighbours (Moran's I, Geary's C)"),
    note: tr("Core and rim: by distance from the centre, in the region's own proportions.") },
];
const byKey = () => Object.fromEntries(CATALOGUE.map((s) => [s.key, s]));

/** Takes the server's catalogue (GET /api/stats/catalogue) in place of the built-in copy; a malformed one is ignored. */
export function setCatalogue(list) {
  if (Array.isArray(list) && list.length && list.every((s) => s && typeof s.key === "string" && typeof s.label === "string" && s.kind)) CATALOGUE = list.map((s) => ({ ...s, label: tm(s.label), title: tm(s.title) }));
}

let loading = null;
/** Loads the server's catalogue once (later calls share it); keeps the built-in copy when that fails. */
export function loadCatalogue(api) {
  loading ??= api.statsCatalogue().then((r) => setCatalogue(r?.stats)).catch(() => {});
  return loading;
}

const UNIT_SIGNS = { nanometer: "nm", micrometer: "\u00b5m", millimeter: "mm", centimeter: "cm", meter: "m" };
const POWER = { length: 1, area: 2, volume: 3 };

/** One value as shown: a count with thousands separators, a data value with 5 significant digits, sizes with a fitting unit. */
export function formatStat(key, value, unit = "micrometer") {
  if (value === null || value === undefined || !Number.isFinite(value)) return "\u2014";
  const kind = byKey()[key]?.kind ?? "value";
  if (kind === "count") return Math.round(value).toLocaleString("en");
  if (kind === "per_length") return `${formatValue(value)} / ${UNIT_SIGNS[unit || "micrometer"] ?? unit}`;
  if (POWER[kind]) return formatPower(value, unit || "micrometer", POWER[kind]);
  return formatValue(value);
}

/** The keys of `values` there are statistics for, in catalogue order (what a table or a CSV shows). */
export function keysIn(values) {
  return CATALOGUE.map((s) => s.key).filter((k) => values && values[k] !== undefined);
}

/**
 * The statistics as [label, text, title] rows, in catalogue order: mean and SD as one row ("Mean ± SD") and min and max as
 * one ("Min – Max") when both are there. `notes` adds text after a value ({ area: " (one slice)" }); a value from a
 * subsample (exact[key] false) is marked "(approx.)". `group`: only that group's.
 */
export function statsRows({ values, exact = {} }, { unit, notes = {}, group = null } = {}) {
  const cat = byKey();
  const keys = keysIn(values).filter((k) => !group || (cat[k].group ?? "basic") === group);
  const has = (k) => keys.includes(k);
  const text = (k) => `${formatStat(k, values[k], unit)}${exact[k] === false ? ` (${tr("approx.")})` : ""}${notes[k] ?? ""}`;
  const rows = [];
  for (const k of keys) {
    if (k === "sd" && has("mean")) continue;
    if (k === "max" && has("min")) continue;
    if (k === "mean" && has("sd")) rows.push([tr("Mean ± SD"), `${text("mean")} \u00b1 ${text("sd")}`, `${cat.mean.title}; ${cat.sd.title}`]);
    else if (k === "min" && has("max")) rows.push([tr("Min – Max"), `${text("min")} \u2013 ${text("max")}`, `${cat.min.title}; ${cat.max.title}`]);
    else rows.push([cat[k]?.label ?? k, text(k), cat[k]?.title ?? ""]);
  }
  return rows;
}

const esc = (t) => String(t ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** The statistics table (a <dl class="roi-stats">); `extra` rows ([label, text]) go after them (level, when computed). */
export function statsTable(stats, { unit, notes, group, extra = [], className = "" } = {}) {
  const rows = [...statsRows(stats, { unit, notes, group }), ...extra];
  return `<dl class="roi-stats${className ? ` ${className}` : ""}">${rows.map(([k, v, t]) => `<dt${t ? ` title="${esc(t)}"` : ""}>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>`;
}

/** The one-line summary: "mean … · size" (a slice region's area, a 3D region's volume); "" before there is a mean. */
export function statsSummary({ values } = {}, unit) {
  if (!values || values.mean === null || values.mean === undefined) return "";
  const size = values.area !== undefined ? formatStat("area", values.area, unit) : formatStat("volume", values.volume, unit);
  return tr("mean {formatStat} · {size}", { formatStat: formatStat("mean", values.mean, unit), size });
}

/** CSV header cells of the statistics `keys` (count is "voxels"; sizes say their unit: "volume (micrometer^3)"). */
export function csvHeader(keys, unit = "micrometer") {
  const cat = byKey();
  return keys.map((k) => (k === "count" ? tr("voxels") : POWER[cat[k]?.kind] > 1 ? `${k} (${unit}^${POWER[cat[k].kind]})` : cat[k]?.kind === "per_length" ? `${k} (1/${unit})` : POWER[cat[k]?.kind] ? `${k} (${unit})` : k));
}

/** CSV cells of `values` for `keys` (empty where there is none; at most 7 significant digits, counts whole). */
export function csvCells(values, keys) {
  return keys.map((k) => {
    const v = values?.[k];
    if (v === null || v === undefined || !Number.isFinite(v)) return "";
    return k === "count" ? Math.round(v) : +v.toPrecision(7);
  });
}

/**
 * The statistics keys a CSV of slice regions has, and one of saved regions: every basic one, in catalogue order, and for saved
 * regions the others that were computed for one of them (`all`: their `values`).
 */
export const sliceCsvKeys = () => CATALOGUE.filter((s) => s.default !== false).map((s) => s.key);
export const regionCsvKeys = (all = []) => CATALOGUE.filter((s) => s.scope === "all" && (s.default !== false || all.some((v) => v?.[s.key] !== undefined))).map((s) => s.key);

/**
 * A slice region's statistics (describeRoi's result, measured in the browser) as a statistics object with the
 * catalogue's keys, and the notes its table shows (the area is of one slice; how many slices the volume is of).
 */
export function sliceRegionStats(d, unit = "micrometer") {
  if (!d) return null;
  return {
    values: {
      count: d.count, area: d.area, volume: d.volume, mean: d.mean, sd: d.sd, min: d.min, max: d.max, median: d.median,
      perimeter: d.perimeter, equivalent_diameter: d.equivalentDiameter,
    },
    exact: { median: d.medianExact !== false },
    notes: d.slices > 1 ? { area: tr(" (one slice)"), volume: ` (${tn(d.slices, "{n} slice", "{n} slices")})` } : { volume: tr(" (× {formatPower} thick)", { formatPower: formatPower(d.thickness, unit, 1) }) },
  };
}
