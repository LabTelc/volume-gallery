// "Pores" of the viewer's Tools menu (a floating panel, see pages/volume.js): a threshold, previewed as a tint over the slice
// panes, whose voids the server tells apart, numbers and measures (backend/app/helpers/pores.py; a task on the Queue page).
// An analysis is one saved region of kind "pores" (region-display.js draws it in the panes and in 3D, and the Measure &
// regions panel lists it too); here are its porosity, the sizes of its pores, the porosity along Z and the table of them all.
//
// What the person set is kept on the SliceViews object (`poresForm`); the preview (`segment` of the slice state) goes when
// the panel closes, the pores stay drawn. The pure parts are in pores.js.
import { locale, tr } from "../i18n.js";
import { api, escapeHtml, startDownload } from "../api.js";
import { levelLabel } from "../task-format.js";
import { formatLength } from "./measure.js";
import { formatPower } from "./measure-kinds.js";
import { EYE_OPEN, EYE_SHUT } from "./measure-ui.js";
import { regionDisplay } from "./region-display.js";
import { COLORS } from "./region-geom.js";
import {
  MIN_VOXELS, PAGE, THROAT_COLUMNS, analysisRequest, defaultEdge, histogramSvg, lengthSvg, percent, poreColumns, poresLine, profileSvg, settingsLine, thicknessBins,
} from "./pores.js";
import { fractionInRange, niceValue, otsuThreshold } from "./segment-mesh.js";

const POLL_MS = 2000;
const hexToRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
const busyState = (r) => r.stats_state === "queued" || r.stats_state === "running";

/**
 * @param {HTMLElement} host  where the tool is drawn (its content is replaced)
 * @param {import("./slice-views.js").SliceViews} views
 * @param {object} o
 * @param {{volumeId: number, title: string, role: string, levels?: number}} o.dataset
 * @param {() => ({counts: number[], min: number, max: number}|null)} o.getHistogram
 * @param {boolean} [o.readOnly]  the desktop viewer: results are shown, nothing is started
 * @returns {() => void} unmount
 */
export function mountPores(host, views, { dataset, getHistogram, readOnly = false }) {
  const st = views.state;
  const volumeId = dataset.volumeId;
  const canAdd = dataset.role !== "guest" && !readOnly;
  const display = regionDisplay(views, dataset);
  const { data, publish, replace } = display;
  const form = (views.poresForm ??= {
    preview: true, lo: null, hi: null, level: 0, sigma: 1, minVoxels: MIN_VOXELS, corners: true, edge: null, regionId: null, name: "",
    color: null, open: null, current: null, by: "counts", table: "pores", sort: "id", descending: false,
    more: false, split: false, splitRadius: 4, shape: false, network: false, thickness: false, spatial: false,
  });
  let destroyed = false;
  let pollTimer = 0;
  let message = "";
  let starting = false;
  let found = null;        // {id, summary, histogram, profile, thickness, spatial} of the analysis shown
  let page = null;         // {id, total, offset, rows}
  let token = 0;
  let methods = null;      // {porespy}: what the server can do (null: not known yet)

  host.innerHTML = `<div class="regions-tool pores-tool">
    <div class="filter-note filter-unavailable" data-role="msg" role="status" aria-live="polite" hidden></div>
    <div data-role="new"></div>
    <div class="regions-list" data-role="list"></div>
    <div data-role="result"></div>
  </div>`;
  const $ = (role) => host.querySelector(`[data-role="${role}"]`);
  const analyses = () => data.list.filter((r) => r.kind === "pores");
  /** A colour no saved region has yet (or, with all taken, the next in turn). */
  const freeColor = () => COLORS.find((c) => !data.list.some((r) => r.color === c)) ?? COLORS[data.list.length % COLORS.length];
  const current = () => analyses().find((r) => r.id === form.current) ?? null;
  const isInteger = () => { const h = getHistogram(); return !!h && Number.isInteger(h.min) && Number.isInteger(h.max) && h.max - h.min > 2; };

  function range() {
    const h = getHistogram();
    return h && h.max > h.min ? [h.min, h.max] : [0, 1];
  }
  const round = (v) => (isInteger() ? Math.round(v) : v);

  function ensureThreshold() {
    const [a, b] = range();
    if (form.hi === null) form.hi = round(otsuThreshold(getHistogram()) ?? (a + b) / 2);
    if (form.lo === null) form.lo = a;
  }

  function say(text) {
    message = text;
    $("msg").hidden = !text;
    $("msg").textContent = text;
  }

  /** The tint: only while the settings are open. */
  function applyPreview() {
    if (!canAdd || !form.preview || !form.open) { if (st.segment) st.setSegment(null); return; }
    st.setSegment({ lo: form.lo, hi: form.hi, color: hexToRgb(form.color), opacity: 0.45, outline: true });
  }

  // ------------------------------------------------------------------------------------------------ the settings

  const toggle = (role, label, title, on, off = false) => `<label class="ctl-toggle-row" title="${title}">
        <span class="ctl-row-label ctl-toggle-label">${label}</span>
        <input type="checkbox" class="ctl-toggle-input" data-role="${role}" ${on ? "checked" : ""} ${off ? "disabled" : ""}>
        <span class="ctl-toggle-track"></span></label>`;

  /** What can be measured beyond the voids themselves. PoreSpy, on the server, does all but the shapes. */
  function moreHtml() {
    const equal = Math.max(st.spacing.x, st.spacing.y, st.spacing.z) <= Math.min(st.spacing.x, st.spacing.y, st.spacing.z) * 1.01;
    const off = !methods?.porespy || !equal;
    const why = methods && !methods.porespy ? tr("This server has no PoreSpy: only the shapes can be measured.")
      : !equal ? tr("Only the shapes can be measured: the rest needs voxels of equal width, height and depth.") : "";
    return `<details class="pores-more" data-role="more" ${form.more ? "open" : ""}><summary>${tr("More measurements")}</summary>
      ${why ? `<div class="filter-note">${why}</div>` : ""}
      ${toggle("split", tr("Split touching pores"), tr("Cuts the voids where they are narrow (SNOW), so that pores that run into each other are counted apart. Irregular voids may be cut into too many"), !off && (form.split || form.network), off)}
      <label class="ctl-select-row" title="${tr("The centres of two pores are at least so many voxels apart. Raise it when irregular pores are cut into too many pieces")}">
        <span class="ctl-row-label">${tr("Centres apart")}</span>
        <input type="number" class="ctl-select-input" data-role="split-radius" min="2" max="12" step="1" value="${form.splitRadius}" ${off || !(form.split || form.network) ? "disabled" : ""}><span class="region-unit">${tr("voxels")}</span></label>
      ${toggle("network", tr("Pore network"), tr("The throats between the split pores: which pores touch, the size of the opening and the distance. For connected (open) porosity, keep the voids at the edge"), !off && form.network, off)}
      ${toggle("shape", tr("Shapes"), tr("The surface and the sphericity of each pore"), form.shape)}
      ${toggle("thickness", tr("Local thickness"), tr("How wide the void is at each place: the largest sphere inside it that covers the place. Says more than the diameter for irregular or connected pores"), !off && form.thickness, off)}
      ${toggle("spatial", tr("Spatial statistics"), tr("How the pores are spread (two-point correlation), and how large a sample must be for its porosity to be the material's"), !off && form.spatial, off)}
    </details>`;
  }

  const slider = (role, label, title) => {
    const [a, b] = range(), v = form[role];
    const step = isInteger() ? 1 : +((b - a) / 1000).toPrecision(2);
    return `<div class="ctl-slider-row" title="${title}">
        <span class="ctl-row-label ctl-slider-label">${label}</span>
        <div class="ctl-slider-track">
          <div class="ctl-slider-fill" data-role="fill-${role}" style="width:${share(v)}%"></div>
          <input type="range" class="ctl-slider-input" data-role="slider-${role}" min="${a}" max="${b}" step="${step}" value="${v}" aria-label="${title}">
        </div>
        <input type="number" class="ctl-select-input slice-num" data-role="num-${role}" value="${niceValue(v, isInteger())}" step="any" aria-label="${title}">
      </div>`;
  };
  const share = (v) => { const [a, b] = range(); return b > a ? Math.max(0, Math.min(100, ((v - a) / (b - a)) * 100)) : 0; };

  function shareText() {
    const f = fractionInRange(getHistogram(), form.lo, form.hi);
    return f === null ? "" : tr("About {percent} of the voxels are in this range, the air around the sample included.", { percent: percent(f) });
  }

  function minText() {
    const [x, y, z] = ["x", "y", "z"].map((a) => st.spacing[a] * 2 ** form.level);
    return tr("a diameter of {length}", { length: formatLength(Math.cbrt((6 * form.minVoxels * x * y * z) / Math.PI), st.unit ?? "micrometer") });
  }

  function drawNew() {
    const box = $("new");
    if (!canAdd || !data.loaded) { box.innerHTML = ""; return; }
    if (!form.open) {
      box.innerHTML = `<button type="button" class="ctl-mini-btn" data-act="open">${tr("New analysis…")}</button>`;
      return;
    }
    ensureThreshold();
    const levels = Math.max(0, Number(dataset.levels) || 0);
    const regions = data.list.filter((r) => r.kind !== "pores" && (r.spec.bbox || !(r.kind === "grown" && r.spec.mode === "3d")));
    if (form.regionId != null && data.loaded && !regions.some((r) => r.id === form.regionId)) form.regionId = null;
    const edge = form.edge ?? defaultEdge(form.regionId);
    box.innerHTML = `
      <div class="filter-note">${tr("The dark voxels, up to the threshold, are voids; the tint shows them. Voids that touch each other are one pore.")}</div>
      <label class="ctl-toggle-row" title="${tr("Tint the voxels in the range in the slice views")}">
        <span class="ctl-row-label ctl-toggle-label">${tr("Show in slices")}</span>
        <input type="checkbox" class="ctl-toggle-input" data-role="preview" ${form.preview ? "checked" : ""}>
        <span class="ctl-toggle-track"></span>
      </label>
      ${slider("hi", tr("Up to"), tr("The threshold: voxels up to this value are void"))}
      ${slider("lo", tr("From"), tr("The lowest value of a void; at the bottom of the range there is no lower limit"))}
      <div class="filter-row"><button type="button" class="ctl-mini-btn" data-act="otsu" title="${tr("Otsu's threshold of the histogram: the value that best splits it in two")}">${tr("Auto (Otsu)")}</button></div>
      <div class="filter-note" data-role="share">${escapeHtml(shareText())}</div>
      <label class="ctl-select-row" title="${tr("The resolution the pores are looked for at. Coarser is much faster, and loses the small pores")}">
        <span class="ctl-row-label">${tr("Level")}</span>
        <select class="ctl-select-input" data-role="level">${Array.from({ length: levels + 1 }, (_, l) => `<option value="${l}" ${l === form.level ? "selected" : ""}>${escapeHtml(levelLabel(l))}</option>`).join("")}</select></label>
      <label class="ctl-select-row" title="${tr("Gaussian smoothing before the threshold, in voxels of the level (0: none). Without it, noise makes many false pores; too much of it closes small ones. The tint does not show it.")}">
        <span class="ctl-row-label">${tr("Smoothing")}</span>
        <input type="number" class="ctl-select-input" data-role="sigma" min="0" max="4" step="0.25" value="${form.sigma}"></label>
      <label class="ctl-select-row" title="${tr("Smaller voids count as material, not as pores: below some 3 voxels across, a void cannot be told from noise")}">
        <span class="ctl-row-label">${tr("Smallest")}</span>
        <input type="number" class="ctl-select-input" data-role="min" min="1" step="1" value="${form.minVoxels}"><span class="region-unit">${tr("voxels")}</span></label>
      <div class="filter-note" data-role="min-text">${escapeHtml(minText())}</div>
      ${regions.length ? `<label class="ctl-select-row" title="${tr("Look for pores only inside this region (Tools > Regions)")}">
        <span class="ctl-row-label">${tr("Inside")}</span>
        <select class="ctl-select-input" data-role="region"><option value="">${tr("The whole volume")}</option>
          ${regions.map((r) => `<option value="${r.id}" ${r.id === form.regionId ? "selected" : ""}>${escapeHtml(r.name)}</option>`).join("")}</select></label>` : ""}
      <label class="ctl-select-row" title="${tr("Voids that reach the edge of the volume (or of the region). Left out: they are the air outside the sample, neither pore nor material. Kept: they are pores, marked in the table")}">
        <span class="ctl-row-label">${tr("At the edge")}</span>
        <select class="ctl-select-input" data-role="edge">
          <option value="drop" ${edge === "drop" ? "selected" : ""}>${tr("Leave out (the air outside)")}</option>
          <option value="keep" ${edge === "keep" ? "selected" : ""}>${tr("Keep as pores")}</option></select></label>
      <label class="ctl-toggle-row" title="${tr("On: voids that touch by a corner are one pore. Off: only through the sides of the voxels")}">
        <span class="ctl-row-label ctl-toggle-label">${tr("Corners connect")}</span>
        <input type="checkbox" class="ctl-toggle-input" data-role="corners" ${form.corners ? "checked" : ""}>
        <span class="ctl-toggle-track"></span></label>
      ${moreHtml()}
      <label class="ctl-select-row"><span class="ctl-row-label">${tr("Name")}</span>
        <input type="text" class="ctl-select-input" data-role="name" maxlength="120" value="${escapeHtml(form.name)}" placeholder="${escapeHtml(defaultName())}">
        <input type="color" data-role="color" value="${escapeHtml(form.color)}" title="${tr("Colour")}" aria-label="${tr("Colour")}"></label>
      <div class="filter-row region-actions">
        <button type="button" class="ctl-mini-btn primary" data-act="start" ${starting ? "disabled" : ""} title="${tr("A task on the Queue page: a large volume at full resolution takes minutes")}">${tr("Find pores")}</button>
        ${analyses().length ? `<button type="button" class="ctl-mini-btn" data-act="close">${tr("Cancel")}</button>` : ""}
      </div>`;
  }

  /** The first "Pores 1", "Pores 2", ... that no analysis has. */
  function defaultName() {
    const names = new Set(analyses().map((r) => r.name));
    let n = 1;
    while (names.has(tr("Pores {n}", { n }))) n++;
    return tr("Pores {n}", { n });
  }

  function setThreshold(role, value) {
    if (!Number.isFinite(value)) return;
    const [a, b] = range();
    form[role] = Math.min(b, Math.max(a, value));
    if (form.lo > form.hi) form[role === "lo" ? "hi" : "lo"] = form[role];
    for (const k of ["lo", "hi"]) {
      $(`slider-${k}`).value = form[k];
      $(`fill-${k}`).style.width = `${share(form[k])}%`;
      if (document.activeElement !== $(`num-${k}`)) $(`num-${k}`).value = niceValue(form[k], isInteger());
    }
    if (!form.preview) { form.preview = true; $("preview").checked = true; }
    $("share").textContent = shareText();
    applyPreview();
  }

  async function start() {
    starting = true;
    say("");
    drawNew();
    try {
      const able = methods?.porespy ? form : { ...form, split: false, network: false, thickness: false, spatial: false };
      const r = await api.startPores(volumeId, analysisRequest(able, range()[0], defaultName()));
      replace(r);
      Object.assign(form, { open: false, name: "", current: r.id, color: freeColor() });
      data.selected = r.id;
    } catch (err) {
      say(String(err?.message ?? err));
    }
    starting = false;
    if (destroyed) return;
    refresh();
  }

  // ------------------------------------------------------------------------------------------------ the analyses

  function stateText(r) {
    if (r.stats_state === "ready") return poresLine(r.spec);
    if (r.stats_state === "failed") return tr("analysis failed");
    if (r.stats_state === "queued") return tr("waiting on the Queue page");
    if (r.stats_state === "running") return tr("Working… {x} %", { x: Math.round((r.progress ?? 0) * 100) });
    return tr("stopped before it was done");
  }

  function drawList() {
    const box = $("list");
    if (!data.loaded) { box.innerHTML = `<div class="filter-note">${tr("Loading…")}</div>`; return; }
    if (!analyses().length && !canAdd) { box.innerHTML = `<div class="filter-note">${tr("No pore analysis of this volume yet.")}</div>`; return; }
    box.innerHTML = analyses().map((r) => {
      const hidden = data.hidden.has(r.id);
      return `<div class="region-row${r.id === form.current ? " sel" : ""}${hidden ? " is-hidden" : ""}" data-id="${r.id}">
        <button type="button" class="region-eye" data-act="eye" aria-pressed="${!hidden}" aria-label="${hidden ? tr("Show pores") : tr("Hide pores")}" title="${hidden ? tr("Show pores") : tr("Hide pores")}">${hidden ? EYE_SHUT : EYE_OPEN}</button>
        <span class="region-swatch" style="background:${escapeHtml(r.color)}"></span>
        <button type="button" class="region-main" data-act="select">
          <span class="region-name">${escapeHtml(r.name)}</span>
          <span class="region-sub">${escapeHtml(stateText(r))}</span>
        </button></div>`;
    }).join("");
  }

  const cell = (label, value, title = "") => `<div class="pores-tile" title="${title}"><span class="pores-value">${escapeHtml(value)}</span><span class="pores-label">${label}</span></div>`;

  function drawResult() {
    const box = $("result");
    const r = current();
    if (!r) { box.innerHTML = ""; return; }
    const del = r.can_edit ? `<button type="button" class="ctl-mini-btn danger" data-act="delete">${busyState(r) ? tr("Stop and delete") : tr("Delete")}</button>` : "";
    const settings = `<div class="filter-note">${escapeHtml(settingsLine(r.spec, levelLabel(r.spec.level ?? 0)))}</div>`;
    if (r.stats_state !== "ready") {
      box.innerHTML = `${settings}
        ${r.stats_state === "failed" ? `<div class="filter-note filter-unavailable">${escapeHtml(r.stats_error || tr("The analysis failed"))}</div>` : ""}
        <div class="filter-row region-actions">${r.task_id ? `<a href="/processing.html#task-${r.task_id}">${tr("Follow it on the Processing page")}</a>` : ""}${del}</div>`;
      return;
    }
    if (found?.id !== r.id) { box.innerHTML = `${settings}<div class="filter-note">${tr("Loading…")}</div>`; return; }
    const s = found.summary, unit = s.unit || "micrometer";
    const len = (v) => formatLength(v, unit);
    const n = (v) => v.toLocaleString(locale());
    const notes = [
      s.outside_voxels ? tr("Left out as the outside: {volume}.", { volume: formatPower((s.outside_voxels / s.analysed_voxels) * s.analysed_volume, unit, 3) }) : "",
      s.small_voids ? tr("{n} voids below the smallest size count as material ({percent} of it all).", { n: n(s.small_voids), percent: percent(s.small_voxels / s.analysed_voxels) }) : "",
      s.at_edge ? tr("{n} of the pores reach the edge, so their size is cut (* in the table).", { n: n(s.at_edge) }) : "",
      s.voids != null ? tr("{pores} pores cut from {voids} voids.", { pores: n(s.pores), voids: n(s.voids) }) : "",
    ].filter(Boolean).join(" ");
    const head = (title, note = "") => `<div class="pores-head"><span class="ctl-eyebrow">${title}</span>${note ? `<span class="filter-note">${note}</span>` : ""}</div>`;
    const sp = found.spatial;
    box.innerHTML = `
      <div class="pores-tiles">
        ${cell(tr("Porosity"), percent(s.porosity), tr("The volume of the pores in what was analysed (without the outside)"))}
        ${cell(tr("Pores"), n(s.pores))}
        ${s.pores ? cell(tr("Median diameter"), len(s.diameter_median), tr("The diameter of the sphere of the same volume")) + cell(tr("Largest"), len(s.diameter_max), tr("The diameter of the sphere of the same volume")) : ""}
        ${s.sphericity_median != null ? cell(tr("Median sphericity"), s.sphericity_median.toLocaleString(locale(), { minimumFractionDigits: 2, maximumFractionDigits: 2 }), tr("1 is a sphere")) : ""}
        ${s.surface != null ? cell(tr("Surface"), formatPower(s.surface, unit, 2), tr("The surface of all pores together")) : ""}
        ${s.throats != null ? cell(tr("Throats"), n(s.throats), tr("Openings between two pores")) + cell(tr("Throats per pore"), s.throats_mean.toLocaleString(locale(), { maximumFractionDigits: 2 })) : ""}
        ${s.throat_median != null ? cell(tr("Median throat"), len(s.throat_median), tr("The diameter of the largest sphere that passes")) : ""}
        ${s.thickness_mean != null ? cell(tr("Mean thickness"), len(s.thickness_mean), tr("The local thickness, over the volume of the pores")) : ""}
      </div>
      ${settings}
      ${notes ? `<div class="filter-note">${escapeHtml(notes)}</div>` : ""}
      ${s.pores ? `
      <div class="pores-head"><span class="ctl-eyebrow">${tr("Sizes")}</span>
        <select class="ctl-select-input" data-role="by" aria-label="${tr("What the bars show")}">
          <option value="counts" ${form.by === "counts" ? "selected" : ""}>${tr("Number of pores")}</option>
          <option value="volumes" ${form.by === "volumes" ? "selected" : ""}>${tr("Share of the pore volume")}</option></select></div>
      <div data-role="histogram">${histogramSvg(found.histogram, form.by, len)}</div>
      <div class="pores-head"><span class="ctl-eyebrow">${tr("Porosity along Z")}</span><span class="filter-note">${tr("click: go to the slice")}</span></div>
      ${profileSvg(found.profile)}
      ${found.thickness ? head(tr("Local thickness"), tr("share of the pore volume")) + histogramSvg(thicknessBins(found.thickness, 2 * s.voxel_size[0]), "volumes", len, tr("Local thickness")) : ""}
      ${sp ? head(tr("Two-point correlation"), tr("both points in a pore, by distance"))
        + lengthSvg({ x: sp.correlation.distance, y: sp.correlation.probability, levels: [[sp.porosity ** 2, tr("no relation")]], length: len, label: tr("Two-point correlation") })
        + head(tr("Porosity by sample size"), tr("cubes at random places: mean, and 90 % of them"))
        + lengthSvg({ x: sp.rev.size, y: sp.rev.mean, low: sp.rev.low, high: sp.rev.high, length: len, label: tr("Porosity by sample size") }) : ""}
      ${sp === null && r.spec.spatial ? `<div class="filter-note">${tr("No spatial statistics: no box without the air around the sample is large enough.")}</div>` : ""}
      ${s.throats != null ? `<div class="pores-head"><span class="pores-tabs" role="group" aria-label="${tr("Table")}">
          <button type="button" class="ctl-mini-btn" data-table="pores" aria-pressed="${form.table !== "throats"}">${tr("Pores")}</button>
          <button type="button" class="ctl-mini-btn" data-table="throats" aria-pressed="${form.table === "throats"}">${tr("Throats")}</button></span><span class="filter-note">${tr("click: go there")}</span></div>`
        : head(tr("Pores"), tr("click: go to the pore"))}
      <div data-role="table"></div>` : ""}
      <div class="filter-row region-actions">
        ${s.pores ? `<button type="button" class="ctl-mini-btn" data-act="csv" title="${tr("Every pore with its volume, position, mean value and axes")}">${tr("Download CSV")}</button>` : ""}
        ${s.throats ? `<button type="button" class="ctl-mini-btn" data-act="csv-throats" title="${tr("Every throat with the numbers of its two pores")}">${tr("Throats as CSV")}</button>` : ""}
        <button type="button" class="ctl-mini-btn" data-act="regions" title="${tr("Name, colour, how it is drawn in 3D, and export of the numbered pores as NRRD: Tools > Regions")}">${tr("Colour and export…")}</button>
        ${del}
      </div>`;
    drawTable();
  }

  function drawTable() {
    const box = $("table");
    if (!box) return;
    if (page?.id !== form.current) { box.innerHTML = `<div class="filter-note">${tr("Loading…")}</div>`; return; }
    const unit = found?.summary.unit || "micrometer";
    const last = Math.min(page.total, page.offset + PAGE);
    const throats = page.table === "throats";
    const columns = throats ? THROAT_COLUMNS : poreColumns(found?.summary ?? {});
    const len = (v) => formatLength(v, unit);
    const cells = {
      sphericity: (p) => p.sphericity.toLocaleString(locale(), { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
      inscribed: (p) => len(p.inscribed), thickness: (p) => len(p.thickness), throats: (p) => p.throats,
    };
    const rowOf = (p) => (throats
      ? `<td><button type="button" class="link-btn" title="${tr("Go to this throat")}">${p.id}</button></td><td>${p.a}</td><td>${p.b}</td><td>${len(p.inscribed)}</td><td>${formatPower(p.area, unit, 2)}</td><td>${len(p.length)}</td>`
      : `<td><button type="button" class="link-btn" title="${tr("Go to this pore")}">${p.id}</button>${p.edge ? "*" : ""}</td><td>${formatPower(p.volume, unit, 3)}</td><td>${len(p.diameter)}</td><td>${len(p.axes[0])}</td>${columns.filter(([k]) => cells[k]).map(([k]) => `<td>${cells[k](p)}</td>`).join("")}<td>${Math.floor(p.center[2]) + 1}</td>`);
    box.innerHTML = `<div class="pores-scroll"><table class="pores-table"><thead><tr>
        ${columns.map(([key, label, title]) => `<th aria-sort="${form.sort === key ? (form.descending ? "descending" : "ascending") : "none"}"><button type="button" data-sort="${key}" title="${title}">${label}${form.sort === key ? (form.descending ? " \u2193" : " \u2191") : ""}</button></th>`).join("")}
      </tr></thead><tbody>
        ${page.rows.map((p) => `<tr data-pore="${p.id}">${rowOf(p)}</tr>`).join("")}
      </tbody></table></div>
      ${page.total > PAGE ? `<div class="filter-row pores-pages">
        <button type="button" class="ctl-mini-btn" data-act="prev" ${page.offset ? "" : "disabled"}>${tr("Previous")}</button>
        <span class="filter-note">${tr("{from}–{to} of {total}", { from: (page.offset + 1).toLocaleString(locale()), to: last.toLocaleString(locale()), total: page.total.toLocaleString(locale()) })}</span>
        <button type="button" class="ctl-mini-btn" data-act="next" ${last < page.total ? "" : "disabled"}>${tr("Next")}</button></div>` : ""}`;
  }

  async function loadResult() {
    const r = current();
    if (!r || r.stats_state !== "ready" || found?.id === r.id) return;
    try {
      const got = await api.getPores(volumeId, r.id);
      if (destroyed || form.current !== r.id) return;
      found = { ...got, id: r.id };
      drawResult();
      if (got.summary.pores) loadPage(0);
    } catch (err) {
      if (!destroyed) say(String(err?.message ?? err));
    }
  }

  async function loadPage(offset) {
    const id = form.current, mine = ++token;
    if (found?.summary.throats == null) form.table = "pores";
    const table = form.table;
    const columns = table === "throats" ? THROAT_COLUMNS : poreColumns(found?.summary ?? {});
    if (!columns.some(([k]) => k === form.sort)) Object.assign(form, { sort: "id", descending: false });
    try {
      const got = await api.poreRows(volumeId, id, { table, sort: form.sort, descending: form.descending, offset, limit: PAGE });
      if (destroyed || mine !== token || form.current !== id) return;
      page = { ...got, id, table };
      drawTable();
    } catch (err) {
      if (!destroyed) say(String(err?.message ?? err));
    }
  }

  function select(id) {
    if (form.current !== id) { found = null; page = null; }
    form.current = id;
    data.selected = id;
    publish();
    drawList();
    drawResult();
    loadResult();
  }

  async function remove(r) {
    if (!window.confirm(tr("Delete the pore analysis “{name}” with all its pores?", { name: r.name }))) return;
    try {
      await api.deleteRegion(volumeId, r.id);
      data.list = data.list.filter((q) => q.id !== r.id);
      if (data.selected === r.id) data.selected = null;
      form.current = analyses().at(-1)?.id ?? null;
      found = page = null;
      if (!analyses().length) form.open = canAdd;
      say("");
    } catch (err) {
      say(String(err?.message ?? err));
    }
    refresh();
  }

  function refresh() {
    if (destroyed) return;
    publish();
    drawNew();
    applyPreview();
    drawList();
    drawResult();
    loadResult();
    poll();
  }

  function poll() {
    clearTimeout(pollTimer);
    if (destroyed || !analyses().some(busyState)) return;
    pollTimer = setTimeout(async () => {
      for (const r of analyses().filter(busyState)) {
        try { replace(await api.getRegion(volumeId, r.id)); } catch (_) { /* (next time) */ }
      }
      if (destroyed) return;
      publish();
      drawList();
      if (current() && found?.id !== form.current) { drawResult(); loadResult(); }
      poll();
    }, POLL_MS);
  }

  const goTo = (p) => st.setCursor(Object.fromEntries(["x", "y", "z"].map((a) => [a, Math.min(Math.max(Math.floor(p[a]), 0), st.dims[a] - 1)])), "pores");

  // ------------------------------------------------------------------------------------------------ input

  const onInput = (e) => {
    const role = e.target.dataset.role ?? "";
    if (role.startsWith("slider-")) setThreshold(role.slice(7), parseFloat(e.target.value));
  };
  const onChange = (e) => {
    const role = e.target.dataset.role ?? "", el = e.target;
    if (role.startsWith("num-")) setThreshold(role.slice(4), parseFloat(el.value));
    else if (role === "preview") { form.preview = el.checked; applyPreview(); }
    else if (role === "level") { form.level = Number(el.value); $("min-text").textContent = minText(); }
    else if (role === "sigma") el.value = form.sigma = Math.min(4, Math.max(0, parseFloat(el.value) || 0));
    else if (role === "min") { el.value = form.minVoxels = Math.max(1, Math.round(parseFloat(el.value)) || 1); $("min-text").textContent = minText(); }
    else if (role === "region") { form.regionId = el.value === "" ? null : Number(el.value); form.edge = null; $("edge").value = defaultEdge(form.regionId); }
    else if (role === "edge") form.edge = el.value;
    else if (role === "corners") form.corners = el.checked;
    else if (role === "shape" || role === "thickness" || role === "spatial") form[role] = el.checked;
    else if (role === "split" || role === "network") {   // (a network is one of split pores)
      form[role] = el.checked;
      if (role === "network" && el.checked) form.split = true;
      if (role === "split" && !el.checked) form.network = false;
      for (const k of ["split", "network"]) $(k).checked = form[k];
      $("split-radius").disabled = !form.split;
    } else if (role === "split-radius") el.value = form.splitRadius = Math.min(12, Math.max(2, Math.round(parseFloat(el.value)) || 4));
    else if (role === "name") form.name = el.value;
    else if (role === "color") { form.color = el.value; applyPreview(); }
    else if (role === "by") { form.by = el.value; $("histogram").innerHTML = histogramSvg(found.histogram, form.by, (v) => formatLength(v, found.summary.unit || "micrometer")); }
  };
  const onClick = async (e) => {
    const sort = e.target.closest("[data-sort]")?.dataset.sort;
    if (sort) {
      // (numbers and slices from the first, sizes from the largest)
      form.descending = form.sort === sort ? !form.descending : sort !== "id" && sort !== "z";
      form.sort = sort;
      loadPage(0);
      return;
    }
    const table = e.target.closest("[data-table]")?.dataset.table;
    if (table) {
      if (table === form.table) return;
      Object.assign(form, { table, sort: "id", descending: false });
      for (const b of host.querySelectorAll("[data-table]")) b.setAttribute("aria-pressed", String(b.dataset.table === table));
      loadPage(0);
      return;
    }
    const pore = e.target.closest("[data-pore]");
    if (pore) {
      const p = page.rows.find((q) => q.id === Number(pore.dataset.pore));
      goTo({ x: p.center[0], y: p.center[1], z: p.center[2] });
      return;
    }
    const z = e.target.closest("[data-z]");
    if (z) { goTo({ ...st.cursor, z: Number(z.dataset.z) }); return; }
    const act = e.target.closest("[data-act]")?.dataset.act;
    const row = e.target.closest(".region-row");
    const r = current();
    if (row && act === "eye") {
      const id = Number(row.dataset.id);
      if (data.hidden.has(id)) data.hidden.delete(id); else data.hidden.add(id);
      publish();
      drawList();
    } else if (row) select(Number(row.dataset.id));
    else if (act === "open" || act === "close") { form.open = act === "open"; drawNew(); applyPreview(); }
    else if (act === "otsu") {
      const t = otsuThreshold(getHistogram());
      if (t === null) { say(tr("The histogram cannot be split.")); return; }
      setThreshold("lo", range()[0]);
      setThreshold("hi", round(t));
    } else if (act === "start") start();
    else if (act === "prev") loadPage(Math.max(0, page.offset - PAGE));
    else if (act === "next") loadPage(page.offset + PAGE);
    else if (act === "delete" && r) remove(r);
    else if (act === "regions" && r) {
      data.selected = r.id;
      window.dispatchEvent(new CustomEvent("vg:open-tool", { detail: { tool: "regions" } }));
    } else if ((act === "csv" || act === "csv-throats") && r) {
      try { startDownload(await api.poresCsv(volumeId, r.id, act === "csv" ? "pores" : "throats")); } catch (err) { say(String(err?.message ?? err)); }
    }
  };
  const onToggle = (e) => { if (e.target.dataset?.role === "more") form.more = e.target.open; };
  host.addEventListener("toggle", onToggle, true);   // (it does not bubble)
  host.addEventListener("input", onInput);
  host.addEventListener("change", onChange);
  host.addEventListener("click", onClick);
  // (the other panel renamed, recoloured, hid or deleted one)
  const offRegions = st.on("regions", () => { if (!destroyed) { drawList(); if (form.current != null && !current()) { form.current = null; drawResult(); } } });

  drawNew();
  drawList();
  (async () => {
    try { await display.load(); } catch (err) { data.loaded = true; if (!destroyed) say(String(err?.message ?? err)); }
    if (destroyed) return;
    const chosen = analyses().find((r) => r.id === data.selected) ?? current() ?? analyses().at(-1);
    form.current = chosen?.id ?? null;
    if (chosen) data.selected = chosen.id;
    form.color ??= freeColor();
    form.open ??= !analyses().length;
    if (!canAdd) form.open = false;
    refresh();
    if (!canAdd) return;
    try { methods = await api.poresMethods(volumeId); } catch (_) { methods = { porespy: false }; }
    if (!destroyed && $("more")) $("more").outerHTML = moreHtml();
  })();

  return () => {
    destroyed = true;
    clearTimeout(pollTimer);
    offRegions?.();
    host.removeEventListener("toggle", onToggle, true);
    host.removeEventListener("input", onInput);
    host.removeEventListener("change", onChange);
    host.removeEventListener("click", onClick);
    if (st.segment) st.setSegment(null);
    host.replaceChildren();
  };
}
