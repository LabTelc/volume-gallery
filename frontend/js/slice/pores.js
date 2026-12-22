// Pore analyses (Tools > Pores): what is decided without a DOM, and the charts as SVG text. The panel is pores-ui.js,
// the analysis itself backend/app/helpers/pores.py. Unit-tested in tests/pores.test.mjs.
import { locale, tn, tr } from "../i18n.js";

export const PAGE = 50;            // pores in a page of the table
export const MIN_VOXELS = 27;      // smaller voids are mostly noise (a cube of 3 voxels)

/** The columns of the table: the server's sort key, the label, the title. */
export const COLUMNS = [
  ["id", tr("No."), tr("The pore's number: 1 is the largest")],
  ["voxels", tr("Volume"), tr("The volume of the pore")],
  ["voxels", tr("Diameter"), tr("The diameter of the sphere of the same volume")],
  ["a", tr("Longest axis"), tr("The longest axis of the ellipsoid with the same second moments: longer than the diameter when the pore is stretched")],
  ["z", tr("Slice"), tr("The XY slice its centre is on")],
];

/** More columns, for the analyses that have them (by what is in the summary). */
const MORE_COLUMNS = [
  ["sphericity", tr("Sphericity"), tr("The surface of the sphere of the same volume over the pore's own: 1 is a sphere. Little to go by below some 100 voxels"), "sphericity_median"],
  ["inscribed", tr("Inscribed"), tr("The diameter of the largest sphere that fits in the pore"), "voids", "thickness_mean"],
  ["thickness", tr("Thickness"), tr("The mean local thickness: over the pore's voxels, the diameter of the largest sphere inside it that covers the voxel"), "thickness_mean"],
  ["throats", tr("Throats"), tr("How many other pores it touches"), "throats"],
];
export const poreColumns = (summary) => [...COLUMNS.slice(0, 4), ...MORE_COLUMNS.filter((c) => c.slice(3).some((k) => summary[k] != null)), COLUMNS[4]];

/** The columns of the pore network's table. */
export const THROAT_COLUMNS = [
  ["id", tr("No."), tr("The throat's number")],
  ["a", tr("Pore 1"), tr("The larger of the two pores it joins")],
  ["b", tr("Pore 2"), tr("The smaller of the two pores it joins")],
  ["inscribed", tr("Diameter"), tr("The diameter of the largest sphere that passes")],
  ["area", tr("Area"), tr("The area the two pores share")],
  ["length", tr("Length"), tr("From the centre of one pore to that of the other")],
];

/** "3.21 %", with enough digits for a small porosity; "–" when there is none. */
export function percent(share) {
  if (share == null || !Number.isFinite(share)) return "\u2013";
  const p = share * 100;
  const digits = p === 0 || p >= 10 ? 1 : p >= 1 ? 2 : Math.min(6, 2 - Math.floor(Math.log10(p)));
  return `${p.toLocaleString(locale(), { maximumFractionDigits: digits })} %`;
}

/** What was found, in a line: "1,234 pores · porosity 3.21 %" ("" before the analysis is done). */
export function poresLine(spec) {
  if (spec?.pores == null) return "";
  return `${tn(spec.pores, "{n} pore", "{n} pores", { n: spec.pores.toLocaleString(locale()) })} \u00b7 ${tr("porosity {percent}", { percent: percent(spec.porosity) })}`;
}

/** The request for an analysis. A lower threshold at the bottom of the data's range is none. */
export function analysisRequest(form, rangeMin, fallbackName) {
  return {
    name: form.name.trim() || fallbackName, color: form.color, level: form.level, lo: form.lo > rangeMin ? form.lo : null, hi: form.hi,
    sigma: form.sigma, min_voxels: form.minVoxels, connectivity: form.corners ? 26 : 6, edge: form.edge ?? defaultEdge(form.regionId), region_id: form.regionId,
    split: !!(form.split || form.network), split_radius: form.splitRadius ?? 4, shape: !!form.shape, network: !!form.network,
    thickness_map: !!form.thickness, spatial: !!form.spatial,
  };
}

/** Voids at the edge: the air around a sample is left out of a whole volume, but the voids a region cuts are pores. */
export const defaultEdge = (regionId) => (regionId == null ? "drop" : "keep");

/** The settings of a finished analysis, in a line. */
export function settingsLine(spec, levelText) {
  const g = (v) => String(+(+v).toPrecision(6));
  return [
    spec.lo == null ? tr("values up to {hi}", { hi: g(spec.hi) }) : tr("values {lo} to {hi}", { lo: g(spec.lo), hi: g(spec.hi) }),
    levelText,
    spec.sigma ? tr("smoothing {sigma}", { sigma: g(spec.sigma) }) : tr("no smoothing"),
    tn(spec.min_voxels, "at least {n} voxel", "at least {n} voxels"),
    spec.connectivity === 6 ? tr("joined by faces") : tr("joined by corners too"),
    spec.edge === "drop" ? tr("voids at the edge left out") : tr("voids at the edge kept"),
    ...(spec.region_name ? [tr("inside {name}", { name: spec.region_name })] : []),
    ...(spec.split ? [tr("touching pores split, centres {n} voxels apart or more", { n: spec.split_radius })] : []),
  ].join(" \u00b7 ");
}

export const W = 340, LEFT = 40, RIGHT = 8;     // (the charts' size: stats-charts.js too)
export const f1 = (v) => v.toFixed(1);

/** The top of an axis: 1, 2 or 5 times a power of ten, at or above the largest value. */
export function niceTop(v) {
  if (!(v > 0)) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  return p * [1, 2, 5, 10].find((m) => m * p >= v * (1 - 1e-9));
}

function frame(h, top, yText, xLabels, label, marks) {
  const base = h - 16;
  const y = (v) => base - (v / top) * (base - 8);
  const grid = [0, top / 2, top].map((v) => `<line x1="${LEFT}" x2="${W - RIGHT}" y1="${f1(y(v))}" y2="${f1(y(v))}" class="pores-grid"/>
    <text x="${LEFT - 5}" y="${f1(y(v) + 3)}" text-anchor="end">${yText(v)}</text>`).join("");
  return `<svg class="pores-chart" viewBox="0 0 ${W} ${h}" role="img" aria-label="${label}">${grid}${marks(y, base)}
    ${xLabels.map(([x, text, anchor]) => `<text x="${f1(x)}" y="${h - 3}" text-anchor="${anchor}">${text}</text>`).join("")}</svg>`;
}

/**
 * The pores by equivalent diameter, as bars: their number, or (`by` "volumes") their share of the pore volume.
 * `length(v)` writes a length. Texts are the caller's own or numbers: nothing here needs escaping.
 */
export function histogramSvg(h, by, length, label = tr("Sizes of the pores")) {
  const values = by === "volumes" ? shares(h.volumes) : h.counts;
  if (!values.length) return "";
  const top = niceTop(Math.max(...values));
  const step = (W - LEFT - RIGHT) / values.length;
  const say = (v) => (by === "volumes" ? percent(v) : v.toLocaleString(locale()));
  const n = values.length;
  const at = (i) => LEFT + i * step;
  const mid = Math.floor(n / 2);
  const labels = [[LEFT, length(h.edges[0]), "start"], ...(n >= 6 ? [[at(mid), length(h.edges[mid]), "middle"]] : []), [W - RIGHT, length(h.edges[n]), "end"]];
  return frame(120, top, say, labels, label, (y, base) => values.map((v, i) => {
    const hgt = base - y(v), w = Math.max(1, Math.min(step - 2, 40)), x = at(i) + (step - w) / 2, r = Math.min(3, w / 2, hgt);
    const bar = v > 0 ? `<path class="pores-bar" d="M${f1(x)},${f1(base)}v${f1(r - hgt)}q0,${f1(-r)} ${f1(r)},${f1(-r)}h${f1(w - 2 * r)}q${f1(r)},0 ${f1(r)},${f1(r)}v${f1(hgt - r)}z"/>` : "";
    return `<g class="pores-hit"><title>${length(h.edges[i])} \u2013 ${length(h.edges[i + 1])}: ${say(v)}</title><rect x="${f1(at(i))}" y="0" width="${f1(step)}" height="${base}" fill="transparent"/>${bar}</g>`;
  }).join(""));
}

const shares = (v) => { const sum = v.reduce((a, b) => a + b, 0); return v.map((x) => (sum > 0 ? x / sum : 0)); };

/** Porosity along Z, as a line with gaps where nothing was analysed. `data-z` of a hit area is the slice to go to. */
export function profileSvg(p) {
  const n = p.z.length;
  const known = p.porosity.filter((v) => v != null);
  if (n < 2 || !known.length) return "";
  const top = niceTop(Math.max(...known));
  const z0 = p.z[0], z1 = p.z[n - 1];
  const x = (z) => LEFT + ((z - z0) / (z1 - z0)) * (W - LEFT - RIGHT);
  const step = (W - LEFT - RIGHT) / n;
  const slice = (i) => Math.floor(p.z[i]);
  return frame(110, top, percent, [[LEFT, tr("slice {n}", { n: slice(0) + 1 }), "start"], [W - RIGHT, String(slice(n - 1) + 1), "end"]], tr("Porosity along Z"), (y, base) => {
    let d = "", pen = false;
    p.porosity.forEach((v, i) => { if (v == null) { pen = false; return; } d += `${pen ? "L" : "M"}${f1(x(p.z[i]))},${f1(y(v))}`; pen = true; });
    return `<path class="pores-line" d="${d}"/>` + p.porosity.map((v, i) => (v == null ? "" : `<g class="pores-hit" data-z="${slice(i)}"><title>${tr("slice {n}", { n: slice(i) + 1 })}: ${percent(v)}</title>
      <rect x="${f1(x(p.z[i]) - step / 2)}" y="0" width="${f1(Math.max(step, 0.5))}" height="${base}" fill="transparent"/><circle cx="${f1(x(p.z[i]))}" cy="${f1(y(v))}" r="4"/></g>`)).join("");
  });
}

/** The local thickness as the bars of histogramSvg ("volumes"): one for each step of the diameter, or for a few of them. */
export function thicknessBins(t, step) {
  const first = Math.round(t.diameter[0] / step), last = Math.round(t.diameter.at(-1) / step);
  const wide = Math.max(1, Math.ceil((last - first + 1) / 30));
  const n = Math.ceil((last - first + 1) / wide);
  const volumes = new Array(n).fill(0);
  t.diameter.forEach((d, i) => { volumes[Math.floor((Math.round(d / step) - first) / wide)] += t.volume[i]; });
  return { edges: Array.from({ length: n + 1 }, (_, i) => (first + i * wide - 0.5) * step), counts: volumes, volumes };
}

/**
 * A line over a length, with a band around it and dashed lines to compare it with.
 * @param {{x: number[], y: number[], low?: number[], high?: number[], levels?: [number, string][], length: (v: number) => string, label: string}} o
 */
export function lengthSvg({ x, y: values, low, high, levels = [], length, label }) {
  if (x.length < 2) return "";
  const top = niceTop(Math.max(...values, ...(high ?? []), ...levels.map((l) => l[0])));
  const x0 = x[0], x1 = x.at(-1);
  const at = (v) => LEFT + ((v - x0) / (x1 - x0)) * (W - LEFT - RIGHT);
  const mid = (x0 + x1) / 2;
  const line = (ys, y) => ys.map((v, i) => `${f1(at(x[i]))},${f1(y(v))}`);
  return frame(120, top, percent, [[LEFT, length(x0), "start"], [at(mid), length(mid), "middle"], [W - RIGHT, length(x1), "end"]], label, (y, base) => {
    const band = high ? `<path class="pores-band" d="M${line(high, y).join("L")}L${line(low, y).reverse().join("L")}z"/>` : "";
    const marks = levels.map(([v, text]) => `<line class="pores-level" x1="${LEFT}" x2="${W - RIGHT}" y1="${f1(y(v))}" y2="${f1(y(v))}"/><text x="${W - RIGHT}" y="${f1(y(v) - 3)}" text-anchor="end">${text}</text>`).join("");
    const edge = (i) => (i <= 0 ? LEFT : i >= x.length ? W - RIGHT : (at(x[i - 1]) + at(x[i])) / 2);
    return `${band}${marks}<path class="pores-line" d="M${line(values, y).join("L")}"/>` + values.map((v, i) => `<g class="pores-hit"><title>${length(x[i])}: ${percent(v)}${high ? ` (${percent(low[i])} \u2013 ${percent(high[i])})` : ""}</title>
      <rect x="${f1(edge(i))}" y="0" width="${f1(Math.max(0.5, edge(i + 1) - edge(i)))}" height="${base}" fill="transparent"/><circle cx="${f1(at(x[i]))}" cy="${f1(y(v))}" r="4"/></g>`).join("");
  });
}
