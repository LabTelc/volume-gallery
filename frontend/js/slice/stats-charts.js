// The curves of a region's statistics (Tools > Regions; computed by backend/app/helpers/stats_more.py) as SVG text: the power
// spectrum, the autocorrelation and the values from the centre outwards. In the style of the pores' charts. No DOM.
import { tr } from "../i18n.js";
import { formatLength } from "./measure.js";
import { LEFT, RIGHT, W, f1 } from "./pores.js";
import { formatValue } from "./stats-catalogue.js";

const H = 110;

/**
 * A line through (x, y) with three labels on each axis. `log`: y by its logarithm (values of 0 or less are left out);
 * `from`, `to`: the ends of the y axis when they are not the data's; `level`: [y, text] of a dashed line.
 */
export function curveSvg({ x, y, xText, yText = formatValue, title = xText, label, log = false, from, to, level }) {
  const points = x.map((v, i) => [v, y[i]]).filter(([, v]) => Number.isFinite(v) && (!log || v > 0));
  if (points.length < 2) return "";
  const scale = log ? Math.log10 : (v) => v;
  const back = log ? (v) => 10 ** v : (v) => v;
  const ys = points.map(([, v]) => scale(v));
  let lo = from ?? Math.min(...ys), hi = to ?? Math.max(...ys);
  if (!(hi - lo > 1e-12 * Math.abs(hi))) { lo -= Math.abs(lo) * 0.01 || 1; hi += Math.abs(hi) * 0.01 || 1; }
  const x0 = points[0][0], x1 = points.at(-1)[0], base = H - 16;
  const px = (v) => LEFT + ((v - x0) / (x1 - x0)) * (W - LEFT - RIGHT);
  const py = (v) => base - ((v - lo) / (hi - lo)) * (base - 8);
  const grid = [lo, (lo + hi) / 2, hi].map((v) => `<line x1="${LEFT}" x2="${W - RIGHT}" y1="${f1(py(v))}" y2="${f1(py(v))}" class="pores-grid"/>
    <text x="${LEFT - 5}" y="${f1(py(v) + 3)}" text-anchor="end">${yText(back(v))}</text>`).join("");
  const dashed = level ? `<line class="pores-level" x1="${LEFT}" x2="${W - RIGHT}" y1="${f1(py(level[0]))}" y2="${f1(py(level[0]))}"/><text x="${W - RIGHT}" y="${f1(py(level[0]) - 3)}" text-anchor="end">${level[1]}</text>` : "";
  const edge = (i) => (i <= 0 ? LEFT : i >= points.length ? W - RIGHT : (px(points[i - 1][0]) + px(points[i][0])) / 2);
  const line = points.map(([a], i) => `${f1(px(a))},${f1(py(ys[i]))}`).join("L");
  const hits = points.map(([a, b], i) => `<g class="pores-hit"><title>${title(a)}: ${formatValue(b)}</title><rect x="${f1(edge(i))}" y="0" width="${f1(Math.max(0.5, edge(i + 1) - edge(i)))}" height="${base}" fill="transparent"/><circle cx="${f1(px(a))}" cy="${f1(py(ys[i]))}" r="4"/></g>`).join("");
  const labels = [[LEFT, x0, "start"], [px((x0 + x1) / 2), (x0 + x1) / 2, "middle"], [W - RIGHT, x1, "end"]].map(([at, v, anchor]) => `<text x="${f1(at)}" y="${H - 3}" text-anchor="${anchor}">${xText(v)}</text>`).join("");
  return `<svg class="pores-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${label}">${grid}${dashed}<path class="pores-line" d="M${line}"/>${hits}${labels}</svg>`;
}

const short = (v) => (v !== 0 && (Math.abs(v) >= 1e5 || Math.abs(v) < 1e-2) ? v.toExponential(0).replace("e+", "e") : String(+v.toPrecision(3)));

/** The charts of a group of statistics, as [heading, remark, svg]; none when its curves are not there. */
export function groupCharts(group, stats, unit = "micrometer") {
  const curves = stats?.curves ?? {};
  const len = (v) => (v === 0 ? "0" : formatLength(v, unit));
  const out = [];
  const add = (key, heading, remark, options) => {
    const c = curves[key];
    const svg = c ? curveSvg({ x: c.x, y: c.y, label: heading, ...options }) : "";
    if (svg) out.push([heading, remark, svg]);
  };
  if (group === "frequency") {
    add("power_spectrum", tr("Power spectrum"), tr("by the size of the structures, logarithmic"), { log: true, yText: short, xText: (f) => len(1 / f) });
    add("autocorrelation", tr("Autocorrelation"), tr("by distance"), { from: Math.min(0, ...(curves.autocorrelation?.y ?? [])), to: 1, yText: short, xText: len, level: [Math.exp(-1), "1/e"] });
  }
  if (group === "spatial") {
    add("radial_profile", tr("From the centre outwards"), tr("mean value"), { yText: short, title: (r) => `${Math.round(r * 100)} %`, xText: (r) => (r < 0.2 ? tr("centre") : r > 0.8 ? tr("outermost") : "") });
  }
  return out;
}
