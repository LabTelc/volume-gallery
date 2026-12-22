// The middle column of the Filter layout: the plane, Auto window, the filter chain (the slab source first, the
// cards that can be reordered, the analysis view last) and the display effects. Reuses the control panel's classes
// (ctl-slider-row, ctl-select-row, ctl-toggle-row, ctl-mini-btn, ctl-segment) so it looks like the rest of the viewer.
//
// It keeps no state: everything is in the FilterView (`ctl`), which calls render() when the cards change
// (a filter added, removed, moved, switched, collapsed, reset, a parameter that shows or hides others),
// renderEffects() when the display effects do, refreshSource() for the slab's progress, and refresh() for the
// small things (the slice read-out, the status line, the buttons' states). Moving a slider changes the model
// without re-rendering, so the slider keeps the pointer and the keyboard focus.

import { tm, tr } from "../i18n.js";
import { AXES, AXIS_INFO } from "./geometry.js";
import { edgeModel } from "./filter-heavy-kernels.js";
import { canUseFilter } from "./filter-dataset.js";
import { mountDatasetSection } from "./filter-dataset-ui.js";
import {
  ANALYSES, ANALYSIS_BLEND, CATEGORIES, DISPLAY_EFFECTS, FILTERS, RING_UNAVAILABLE, SOURCE, TIERS, filterDef,
  resolveAnalysis, resolveSource,
} from "./filter-chain.js";

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const UNIT_SHORT = { voxels: "vx", "% of window": "% W", "°": "°", "": "" };
const fmtNum = (v) => String(+(+v).toPrecision(4));
const shown = (p, params) => !p.when || Object.entries(p.when).every(([k, v]) => params[k] === v);

/**
 * One parameter: a slider with a number field, a select for a choice, a switch for an on / off.
 * `scope`: the attributes that tell the handlers whose parameter it is (data-uid / data-source / data-analysis / data-effect).
 */
function paramRow(p, value, scope, disabled = false) {
  const unit = UNIT_SHORT[p.unit] ?? tm(p.unit);
  const label = `${p.label}${unit ? ` (${unit})` : ""}`;
  const title = p.unit && !(p.unit in UNIT_SHORT) ? tr("{label} in {unit}", { label: p.label, unit: tm(p.unit) }) : p.scale === "voxels" ? tr("{label} in voxels of the finest spacing", { label: p.label }) : p.scale === "window" ? tr("{label} in percent of the window width", { label: p.label }) : p.label;
  const dis = disabled ? " disabled" : "";
  if (p.type === "bool") {
    return `
      <label class="ctl-toggle-row" title="${esc(title)}">
        <span class="ctl-row-label ctl-toggle-label">${esc(p.label)}</span>
        <input type="checkbox" class="ctl-toggle-input" data-param="${p.key}" ${scope}${value ? " checked" : ""}${dis}>
        <span class="ctl-toggle-track"></span>
      </label>`;
  }
  if (p.options) {
    return `
      <label class="ctl-select-row" title="${esc(title)}">
        <span class="ctl-row-label ctl-select-label">${esc(label)}</span>
        <select class="ctl-select-input" data-param="${p.key}" ${scope}${dis}>${p.options.map((o) =>
          `<option value="${esc(o.value)}"${o.value === value ? " selected" : ""}>${esc(o.label)}</option>`).join("")}</select>
      </label>`;
  }
  const pct = ((value - p.min) / (p.max - p.min)) * 100;
  return `
    <div class="ctl-slider-row" title="${esc(title)}">
      <span class="ctl-row-label ctl-slider-label">${esc(label)}</span>
      <div class="ctl-slider-track">
        <div class="ctl-slider-fill" data-fill="${p.key}" style="width:${pct}%"></div>
        <input type="range" class="ctl-slider-input" data-param="${p.key}" ${scope} min="${p.min}" max="${p.max}" step="${p.step}" value="${value}" aria-label="${esc(label)}"${dis}>
      </div>
      <input type="number" class="ctl-select-input slice-num filter-num" data-param-num="${p.key}" ${scope} min="${p.min}" max="${p.max}" step="${p.step}" value="${fmtNum(value)}" aria-label="${esc(label)}"${dis}>
    </div>`;
}

/** The parameter rows of a filter: the plain ones, then an "Advanced" section (collapsed) for the advanced ones. */
function paramRows(def, params, scope, disabled = false) {
  const visible = def.params.filter((p) => !p.hidden && shown(p, params));
  const plain = visible.filter((p) => !p.advanced).map((p) => paramRow(p, params[p.key], scope, disabled)).join("");
  const adv = visible.filter((p) => p.advanced);
  if (!adv.length) return plain;
  const open = params.advanced ? " open" : "";
  return `${plain}<details class="filter-advanced"${open}><summary>${tr("Advanced")}</summary>${adv.map((p) => paramRow(p, params[p.key], scope, disabled)).join("")}</details>`;
}

const TIER_TITLE = {
  T0: tr("runs on every change"), T1: tr("runs on every change"), T2: tr("runs once per slice or setting and is cached"),
  T3: tr("runs only when you press Apply, on the visible area; panning outside it or changing a setting makes it stale"),
};

/** A small plot of the edge profile (dots) and the fitted blurred step (line), with the fitted sigma. */
function edgePlot(m) {
  const W = 220, H = 70, P = 4;
  const n = m.profile.length;
  let lo = Infinity, hi = -Infinity;
  for (const v of m.profile) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
  if (!(hi > lo)) hi = lo + 1;
  const L = (n - 1) * m.step || 1;
  const X = (x) => P + (x / L) * (W - 2 * P), Y = (v) => H - P - ((v - lo) / (hi - lo)) * (H - 2 * P);
  const dots = Array.from(m.profile, (v, i) => `<circle cx="${X(i * m.step).toFixed(1)}" cy="${Y(v).toFixed(1)}" r="1.3"/>`).join("");
  let curve = "";
  if (m.fit.ok) {
    const pts = [];
    for (let k = 0; k <= 80; k++) { const x = (k / 80) * L; pts.push(`${X(x).toFixed(1)},${Y(edgeModel(x, m.fit)).toFixed(1)}`); }
    curve = `<polyline points="${pts.join(" ")}" fill="none" stroke="#7aff9e" stroke-width="1.5"/>`;
  }
  const label = m.fit.ok ? tr("Edge profile and fitted blurred step, sigma {toFixed} voxels", { toFixed: m.fit.sigma.toFixed(2) }) : tr("Edge profile (no fit)");
  return `<svg class="filter-edge-plot" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(label)}">
    <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" fill="none" stroke="currentColor" stroke-opacity="0.25"/>
    <g fill="currentColor" fill-opacity="0.75">${dots}</g>${curve}</svg>`;
}

/**
 * @param {HTMLElement} root  the panel's element (the middle column)
 * @param {import("./filter-view.js").FilterView} ctl
 * @returns {{render: () => void, renderEffects: () => void, refresh: () => void, refreshSource: () => void, destroy: () => void}}
 */
export function mountFilterPanel(root, ctl) {
  root.className = "filter-panel";
  root.setAttribute("role", "region");
  root.setAttribute("aria-label", tr("Filters"));
  const groups = CATEGORIES.map((cat) => {
    const list = FILTERS.filter((f) => f.category === cat);
    return list.length ? `<optgroup label="${esc(cat)}">${list.map((f) => `<option value="${f.id}" title="${esc(f.hint ?? "")}">${esc(f.label)}</option>`).join("")}</optgroup>` : "";
  }).join("");
  root.innerHTML = `
    <div class="filter-sec">
      <div class="ctl-eyebrow">${tr("Plane")}</div>
      <div class="ctl-segmented filter-axes" role="group" aria-label="${tr("Plane of the Filter view")}">
        ${AXES.map((a) => `<button type="button" class="ctl-segment" data-axis="${a}" aria-pressed="false" title="${tr("{label} plane: slices along {toUpperCase}", { label: AXIS_INFO[a].label, toUpperCase: AXIS_INFO[a].normal.toUpperCase() })}">${AXIS_INFO[a].label}</button>`).join("")}
      </div>
      <div class="filter-slice" data-role="slice"></div>
      <div class="filter-status" data-role="status" role="status" aria-live="polite"></div>
    </div>
    <div class="filter-sec">
      <div class="filter-row">
        <button type="button" class="ctl-mini-btn" data-role="auto-window" title="${tr("Set the window of every slice pane to the 0.5 to 99.5 percentile of the original slice shown on the left")}">${tr("Auto window (all panes)")}</button>
        <button type="button" class="ctl-mini-btn" data-role="reset-window" title="${tr("Back to the window that spans the data's whole range")}">${tr("Full range")}</button>
      </div>
      <div class="filter-window" data-role="window"></div>
    </div>
    <div class="filter-sec">
      <label class="ctl-select-row">
        <span class="ctl-row-label ctl-select-label">${tr("Add filter")}</span>
        <select class="ctl-select-input" data-role="add" aria-label="${tr("Add a filter to the end of the chain")}">
          <option value="">${tr("Choose…")}</option>${groups}
        </select>
      </label>
      <div data-role="source"></div>
      <div class="filter-chain" data-role="chain" role="list" aria-label="${tr("Filter chain, applied from top to bottom")}"></div>
      <div class="filter-empty" data-role="empty">${tr("No filters yet: the right pane shows the original slice. Add one above.")}</div>
      <div data-role="analysis"></div>
      <div class="filter-footer">
        <button type="button" class="ctl-mini-btn" data-role="reset-all" title="${tr("Remove every filter, the slab and the analysis view, and switch the display effects off")}">${tr("Reset all")}</button>
        <button type="button" class="ctl-mini-btn" data-role="bypass" aria-pressed="false" title="${tr("Show the original in the right pane, keeping the chain")}">${tr("Bypass all")}</button>
        <span class="filter-cost" data-role="cost"></span>
      </div>
    </div>
    <div class="filter-sec">
      <div class="ctl-eyebrow ctl-subhead">${tr("Display effects")}</div>
      <div class="filter-note">${tr("Applied while drawing, after the window; not reorderable.")}</div>
      <div data-role="effects"></div>
    </div>
    <div class="filter-sec" data-role="dataset" hidden></div>`;
  const q = (role) => root.querySelector(`[data-role="${role}"]`);
  const chainEl = q("chain");
  const sourceEl = q("source");
  const analysisEl = q("analysis");
  const effectsEl = q("effects");
  // "New dataset": the chain applied to the whole volume on the server (everybody who may be in this layout sees it; the server
  // says whether they may make one)
  const datasetEl = q("dataset");
  const dataset = ctl.views?.dataset && canUseFilter(ctl.views.dataset.role) ? mountDatasetSection(datasetEl, ctl) : null;
  datasetEl.hidden = !dataset;

  // ----------------------------------------------------------------------------------------- the top
  root.querySelector(".filter-axes").addEventListener("click", (e) => {
    const b = e.target.closest("[data-axis]");
    if (b) ctl.setAxis(b.dataset.axis);
  });
  q("auto-window").addEventListener("click", () => ctl.autoWindow());
  q("reset-window").addEventListener("click", () => ctl.resetWindow());
  q("add").addEventListener("change", (e) => {
    const id = e.target.value;
    e.target.value = "";
    if (!id) return;
    ctl.add(id);
    chainEl.querySelector(".filter-card:last-child [data-act='enable']")?.focus(); // the new card: where the keyboard is now
  });
  q("reset-all").addEventListener("click", () => ctl.resetAll());
  q("bypass").addEventListener("click", () => ctl.setBypass(!ctl.bypass));

  // ----------------------------------------------------------------------------------------- the cards
  function ringNote(it) {
    if (!ctl.ringAvailable) return `<div class="filter-note filter-unavailable" role="note">${esc(RING_UNAVAILABLE)}</div>`;
    const p = it.params;
    const picking = ctl.picking === it.uid;
    return `
      <div class="filter-row filter-centre">
        <span class="ctl-row-label">${tr("Centre {toFixed} %, {toFixed2} %", { toFixed: (p.cx * 100).toFixed(1), toFixed2: (p.cy * 100).toFixed(1) })}</span>
        <button type="button" class="ctl-mini-btn${picking ? " on" : ""}" data-act="pick" data-uid="${it.uid}" aria-pressed="${picking}"
          title="${tr("Then click the rotation axis in either pane (the click does not move the slice)")}">${picking ? tr("Click in a pane…") : tr("Pick centre")}</button>
        <button type="button" class="ctl-mini-btn" data-act="centre" data-uid="${it.uid}" title="${tr("Back to the middle of the image")}">${tr("Middle")}</button>
      </div>`;
  }

  /**
   * The Apply part of a heavy (T3) card: whether its result is applied, stale or not there, Apply (highlighted
   * when stale), the job's progress with Cancel, and the last note. `key`: the card's uid, or "analysis".
   */
  function heavyBlock(key, disabled = false) {
    const h = ctl.heavyInfo(key);
    const running = h.job;
    const other = ctl.job && !running;
    const label = h.state === "valid" ? tr("Applied") : h.state === "stale" ? `${tr("Stale: Apply again")}${h.reason ? ` (${h.reason})` : ""}` : tr("Not applied: bypassed until you press Apply");
    const scope = key === "analysis" ? "data-analysis" : `data-uid="${key}"`;
    return `
      <div class="filter-heavy" data-heavy="${key}">
        ${running ? `<div class="filter-progress" role="progressbar" aria-label="${tr("Applying")}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(running.progress * 100)}">
            <div class="filter-progress-bar" style="width:${running.progress * 100}%"></div></div>` : ""}
        <div class="filter-row">
          <span class="ctl-row-label filter-heavy-state ${h.state}">${running ? tr("Applying… {x} %", { x: Math.round(running.progress * 100) }) : esc(label)}</span>
          ${running
            ? `<button type="button" class="ctl-mini-btn" data-act="cancel-job" ${scope} title="${tr("Stop (the last applied result, if any, stays)")}">${tr("Cancel")}</button>`
            : `<button type="button" class="ctl-mini-btn${h.state === "stale" ? " on" : ""}" data-act="apply" ${scope}${disabled || other ? " disabled" : ""}
                title="${other ? tr("Another filter is being applied") : tr("Run it on the visible area (plus a margin); the filters after it then run live on its result")}">${tr("Apply")}</button>`}
        </div>
        ${h.note ? `<div class="filter-note" role="status">${esc(h.note)}</div>` : ""}
      </div>`;
  }

  /** "Measure blur from an edge" (deconvolution cards): the button and the last measurement's plot. */
  function edgeBlock(it) {
    const waiting = ctl.edge?.uid === it.uid;
    const m = ctl.edgeFits.get(it.uid);
    return `
      <div class="filter-row">
        <button type="button" class="ctl-mini-btn${waiting ? " on" : ""}" data-act="edge" data-uid="${it.uid}" aria-pressed="${waiting}"
          title="${tr("Then drag a short line across one sharp edge in the left pane; the blur fitted to it sets σ (the slice does not move)")}">${waiting ? tr("Drag across an edge in the left pane…") : tr("Measure blur from an edge")}</button>
      </div>
      ${m ? edgePlot(m) : ""}`;
  }

  function card(it, i, n) {
    const def = filterDef(it.id);
    const scope = `data-uid="${it.uid}"`;
    const unavailable = it.id === "ring" && !ctl.ringAvailable;
    return `
      <div class="filter-card${it.enabled && !unavailable ? "" : " off"}" role="listitem" data-uid="${it.uid}" aria-label="${tr("{label}, {x} of {n}{x2}{x3}", { label: esc(def.label), x: i + 1, n, x2: it.enabled ? "" : tr(", off"), x3: unavailable ? tr(", not available here") : "" })}">
        <div class="filter-card-head">
          <button type="button" class="filter-grip" data-act="grip" ${scope} aria-label="${tr("Reorder {label}: drag, or Alt+Up / Alt+Down", { label: esc(def.label) })}" title="${tr("Drag to reorder (or Alt+↑ / Alt+↓)")}">⠇</button>
          <input type="checkbox" data-act="enable" ${scope} ${it.enabled ? "checked" : ""} aria-label="${tr("Apply {label}", { label: esc(def.label) })}" title="${tr("Apply this filter")}">
          <span class="filter-card-title" title="${esc(def.hint ?? "")}">${esc(def.label)}</span>
          <button type="button" class="filter-icon" data-act="up" ${scope} ${i === 0 ? "disabled" : ""} aria-label="${tr("Move {label} up", { label: esc(def.label) })}" title="${tr("Move up (Alt+↑)")}">▴</button>
          <button type="button" class="filter-icon" data-act="down" ${scope} ${i === n - 1 ? "disabled" : ""} aria-label="${tr("Move {label} down", { label: esc(def.label) })}" title="${tr("Move down (Alt+↓)")}">▾</button>
          <button type="button" class="filter-icon" data-act="collapse" ${scope} aria-expanded="${!it.collapsed}" aria-label="${it.collapsed ? tr("Show the settings of {label}", { label: esc(def.label) }) : tr("Hide the settings of {label}", { label: esc(def.label) })}" title="${it.collapsed ? tr("Show settings") : tr("Hide settings")}">${it.collapsed ? "▸" : "▿"}</button>
          <button type="button" class="filter-icon" data-act="remove" ${scope} aria-label="${tr("Remove {label}", { label: esc(def.label) })}" title="${tr("Remove")}">×</button>
        </div>
        <div class="filter-card-body"${it.collapsed ? " hidden" : ""}>
          ${def.warning ? `<div class="filter-note filter-warning" role="note">${esc(def.warning)}</div>` : ""}
          ${it.id === "ring" ? ringNote(it) : ""}
          ${paramRows(def, it.params, scope, unavailable)}
          ${def.edgeHelper ? edgeBlock(it) : ""}
          ${def.heavy ? heavyBlock(it.uid, !it.enabled) : ""}
          <div class="filter-card-foot">
            <span class="filter-tier" title="${tr("Cost class: {x}", { x: TIER_TITLE[def.tier] })}">${TIERS[def.tier]}${def.noIdentity ? tr(" · always changes the image a little") : ""}</span>
            <button type="button" class="ctl-mini-btn" data-act="reset" ${scope} title="${tr("Back to the default settings of this filter")}">${tr("Reset")}</button>
          </div>
        </div>
      </div>`;
  }

  /** The slab (the source): always first, not reorderable. */
  function renderSource() {
    const src = ctl.chain.source;
    const on = !!resolveSource(ctl.chain);
    sourceEl.innerHTML = `
      <div class="filter-card filter-source${on ? "" : " off"}" aria-label="${tr("Slab source, first in the chain{x}", { x: on ? "" : tr(", off") })}">
        <div class="filter-card-head">
          <span class="filter-grip filter-fixed" aria-hidden="true" title="${tr("Always first")}">≡</span>
          <span class="filter-card-title" title="${esc(SOURCE.hint)}">${esc(SOURCE.label)} <span class="filter-scope">${tr("source")}</span></span>
          <button type="button" class="filter-icon" data-act="collapse" aria-expanded="${!src.collapsed}" aria-label="${src.collapsed ? tr("Show the slab settings") : tr("Hide the slab settings")}" title="${src.collapsed ? tr("Show settings") : tr("Hide settings")}">${src.collapsed ? "▸" : "▿"}</button>
        </div>
        <div class="filter-card-body"${src.collapsed ? " hidden" : ""}>
          ${paramRows(SOURCE, src.params, "data-source")}
          <div data-role="slab-progress"></div>
          <div class="filter-card-foot">
            <span class="filter-tier">${tr("{x} · thickness 1 = off", { x: TIERS[SOURCE.tier] })}</span>
            <button type="button" class="ctl-mini-btn" data-act="reset" title="${tr("Back to one slice")}">${tr("Reset")}</button>
          </div>
        </div>
      </div>`;
    refreshSource();
  }

  /** The slab's progress, its notes (clamped, slow link) and Cancel. */
  function refreshSource() {
    const el = sourceEl.querySelector('[data-role="slab-progress"]');
    if (!el) return;
    const s = ctl.slabStatus;
    const loading = !!ctl.slab.job;
    const on = !!resolveSource(ctl.chain);
    const notes = [];
    if (on && s?.clamped) notes.push(tr("Reduced to {thickness} slices: {wanted} would need more than 512 MB of graphics memory for this slice.", { thickness: s.thickness, wanted: s.wanted }));
    if (on && s?.slow) notes.push(tr("The connection is slow: each extra slice is a real download."));
    if (on && s && s.total < s.thickness) notes.push(tr("Only {total} slices exist here (the end of the volume).", { total: s.total }));
    if (s?.error) notes.push(tr("Failed: {error}", { error: s.error }));
    el.innerHTML = `
      ${loading ? `<div class="filter-progress" role="progressbar" aria-label="${tr("Loading the slab")}" aria-valuemin="0" aria-valuemax="${s.total}" aria-valuenow="${s.done}">
          <div class="filter-progress-bar" style="width:${(s.done / s.total) * 100}%"></div></div>
        <div class="filter-row"><span class="ctl-row-label">${tr("Loading slice {done} of {total}…", { done: s.done, total: s.total })}</span>
          <button type="button" class="ctl-mini-btn" data-act="cancel-slab" title="${tr("Stop loading (the slab goes back to one slice)")}">${tr("Cancel")}</button></div>` : ""}
      ${notes.map((t) => `<div class="filter-note">${esc(t)}</div>`).join("")}`;
  }

  /** The analysis view: always last, one at a time, with its blend. */
  function renderAnalysis() {
    const a = ctl.chain.analysis;
    const def = a.kind === "none" ? null : filterDef(a.kind);
    const on = !!resolveAnalysis(ctl.chain);
    analysisEl.innerHTML = `
      <div class="filter-card filter-analysis${on ? "" : " off"}" aria-label="${tr("Analysis view, last in the chain")}">
        <div class="filter-card-head">
          <span class="filter-grip filter-fixed" aria-hidden="true" title="${tr("Always last")}">≡</span>
          <span class="filter-card-title" title="${tr("The last pass: a map of edges, outlines, texture or a band of sizes, blended with the chain's output; it follows the window")}">${tr("Analysis view")}</span>
          <button type="button" class="filter-icon" data-act="collapse" aria-expanded="${!a.collapsed}" aria-label="${a.collapsed ? tr("Show the analysis settings") : tr("Hide the analysis settings")}" title="${a.collapsed ? tr("Show settings") : tr("Hide settings")}">${a.collapsed ? "▸" : "▿"}</button>
        </div>
        <div class="filter-card-body"${a.collapsed ? " hidden" : ""}>
          <label class="ctl-select-row">
            <span class="ctl-row-label ctl-select-label">${tr("View")}</span>
            <select class="ctl-select-input" data-role="analysis-kind" aria-label="${tr("Analysis view")}">
              <option value="none"${a.kind === "none" ? " selected" : ""}>${tr("None")}</option>
              ${ANALYSES.map((x) => `<option value="${x.id}"${a.kind === x.id ? " selected" : ""} title="${esc(x.hint)}">${esc(x.label)}</option>`).join("")}
            </select>
          </label>
          ${def?.warning ? `<div class="filter-note filter-warning" role="note">${esc(def.warning)}</div>` : ""}
          ${a.kind === "orientation" ? `<div class="filter-note" role="note">${tr("Colours come from the direction, not from the colour table: the colour table is not used while this view is on. Blend sets the saturation.")}</div>` : ""}
          ${def ? paramRows(def, a.params[a.kind], "data-analysis") + paramRow(ANALYSIS_BLEND, a.blend, "data-analysis") : ""}
          ${def?.heavy ? heavyBlock("analysis") : ""}
          ${def ? `<div class="filter-card-foot"><span class="filter-tier" title="${tr("Cost class: {x}", { x: TIER_TITLE[def.tier] })}">${TIERS[def.tier]} · ${a.kind === "orientation" ? tr("colours the chain's output") : tr("follows the window")}</span>
            <button type="button" class="ctl-mini-btn" data-act="reset" title="${tr("Back to the default settings of this view")}">${tr("Reset")}</button></div>` : ""}
        </div>
      </div>`;
  }

  /** Rebuilds the cards (keeping the keyboard focus on the same control of the same card, if it is still there). */
  function render() {
    const a = document.activeElement;
    const focus = root.contains(a) ? { uid: a.dataset.uid, act: a.dataset.act, param: a.dataset.param ?? a.dataset.paramNum, role: a.dataset.role, src: "source" in a.dataset, an: "analysis" in a.dataset } : null;
    const items = ctl.chain.items;
    chainEl.innerHTML = items.map((it, i) => card(it, i, items.length)).join("");
    q("empty").hidden = items.length > 0;
    renderSource();
    renderAnalysis();
    if (focus) {
      let el = null;
      if (focus.uid) {
        const sel = focus.act ? `[data-act="${focus.act}"][data-uid="${focus.uid}"]` : `[data-param="${focus.param}"][data-uid="${focus.uid}"]`;
        el = chainEl.querySelector(sel) ?? chainEl.querySelector(`[data-act="grip"][data-uid="${focus.uid}"]`);
      } else if (focus.src && focus.param) el = sourceEl.querySelector(`[data-param="${focus.param}"]`);
      else if (focus.an && focus.param) el = analysisEl.querySelector(`[data-param="${focus.param}"]`);
      else if (focus.role) el = q(focus.role);
      if (el && !el.disabled && el !== document.activeElement) el.focus();
    }
    refresh();
  }

  /** Puts a parameter's slider, fill and number in step with the model (after clamping). */
  function syncParam(container, key, value, p) {
    if (!container || !p) return;
    const r = container.querySelector(`input[type="range"][data-param="${key}"]`);
    if (r && document.activeElement !== r) r.value = value;
    const n = container.querySelector(`[data-param-num="${key}"]`);
    if (n && document.activeElement !== n) n.value = fmtNum(value);
    const f = container.querySelector(`[data-fill="${key}"]`);
    if (f && !p.options && p.type !== "bool") f.style.width = `${((value - p.min) / (p.max - p.min)) * 100}%`;
  }
  /** The value of a parameter control, typed for its schema. */
  const valueOf = (t, p) => (p.type === "bool" ? t.checked : p.options && typeof p.default === "number" ? Number(t.value) : t.value);

  const uidOf = (el) => Number(el.dataset.uid);
  const itemOf = (uid) => ctl.chain.items.find((it) => it.uid === uid);
  const paramDef = (def, key) => (key === "blend" ? ANALYSIS_BLEND : def.params.find((p) => p.key === key));

  function onParamInput(e) {
    const t = e.target;
    const key = t.dataset.param ?? t.dataset.paramNum;
    if (!key) return;
    if (t.dataset.paramNum && e.type === "input") return; // (a number field applies on change: typing "1" on the way to "15" must not run)
    if (t.dataset.uid) {
      const uid = uidOf(t);
      const it0 = itemOf(uid);
      if (!it0) return;
      const p = paramDef(filterDef(it0.id), key);
      ctl.setParam(uid, key, valueOf(t, p));
      const it = itemOf(uid);
      if (!it) return;
      syncParam(chainEl.querySelector(`.filter-card[data-uid="${uid}"]`), key, it.params[key], p);
      if (t.dataset.paramNum) t.value = fmtNum(it.params[key]);
    } else if ("source" in t.dataset) {
      const p = paramDef(SOURCE, key);
      if (e.type === "input" && t.type === "range") { // (the slab loads planes: it follows the slider when it is let go)
        const n = sourceEl.querySelector(`[data-param-num="${key}"]`);
        if (n) n.value = fmtNum(t.value);
        return;
      }
      ctl.setSourceParam(key, valueOf(t, p));
      const params = ctl.chain.source.params;
      for (const k of Object.keys(params)) syncParam(sourceEl, k, params[k], paramDef(SOURCE, k)); // (median clamps the thickness)
      const sel = sourceEl.querySelector('select[data-param="mode"]');
      if (sel) sel.value = params.mode;
      sourceEl.querySelector(".filter-source")?.classList.toggle("off", !resolveSource(ctl.chain));
    } else if ("analysis" in t.dataset) {
      const a = ctl.chain.analysis;
      const def = filterDef(a.kind);
      if (!def) return;
      const p = paramDef(def, key);
      ctl.setAnalysisParam(key, valueOf(t, p));
      const now = ctl.chain.analysis;
      const v = key === "blend" ? now.blend : now.params[now.kind][key];
      syncParam(analysisEl, key, v, p);
      if (t.dataset.paramNum) t.value = fmtNum(v);
    }
  }
  for (const el of [chainEl, sourceEl, analysisEl]) {
    el.addEventListener("input", onParamInput);
    el.addEventListener("change", (e) => {
      const t = e.target;
      if (t.dataset.act === "enable") { ctl.enable(uidOf(t), t.checked); return; }
      if (t.dataset.role === "analysis-kind") { ctl.setAnalysis(t.value); return; }
      onParamInput(e);
    });
  }
  chainEl.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-act]");
    if (!b || b.dataset.act === "grip") return;
    const uid = uidOf(b);
    const i = ctl.chain.items.findIndex((it) => it.uid === uid);
    switch (b.dataset.act) {
      case "up": ctl.move(uid, i - 1); break;
      case "down": ctl.move(uid, i + 1); break;
      case "collapse": ctl.collapse(uid, !itemOf(uid).collapsed); break;
      case "remove": {
        const next = ctl.chain.items[i + 1] ?? ctl.chain.items[i - 1];
        ctl.remove(uid);
        (next ? chainEl.querySelector(`[data-act="grip"][data-uid="${next.uid}"]`) : q("add"))?.focus();
        break;
      }
      case "reset": ctl.resetParams(uid); break;
      case "pick": ctl.startPick(uid); break;
      case "edge": ctl.startEdge(uid); break;
      case "apply": ctl.apply(uid); break;
      case "cancel-job": ctl.cancelJob(); break;
      case "centre": ctl.setParam(uid, "cx", 0.5); ctl.setParam(uid, "cy", 0.5); render(); break;
      default: break;
    }
  });
  sourceEl.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-act]");
    if (!b) return;
    if (b.dataset.act === "collapse") ctl.collapseSource(!ctl.chain.source.collapsed);
    else if (b.dataset.act === "reset") ctl.resetSource();
    else if (b.dataset.act === "cancel-slab") ctl.cancelSlab();
  });
  analysisEl.addEventListener("click", (e) => {
    const b = e.target.closest("button[data-act]");
    if (!b) return;
    if (b.dataset.act === "collapse") ctl.collapseAnalysis(!ctl.chain.analysis.collapsed);
    else if (b.dataset.act === "reset") ctl.resetAnalysis();
    else if (b.dataset.act === "apply") ctl.apply("analysis");
    else if (b.dataset.act === "cancel-job") ctl.cancelJob();
  });
  // Alt+Up / Alt+Down anywhere in a card moves it (the focus stays on the same control: render() keeps it)
  chainEl.addEventListener("keydown", (e) => {
    if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
    const cardEl = e.target.closest(".filter-card");
    if (!cardEl) return;
    e.preventDefault();
    const uid = Number(cardEl.dataset.uid);
    const i = ctl.chain.items.findIndex((it) => it.uid === uid);
    ctl.move(uid, i + (e.key === "ArrowUp" ? -1 : 1));
  });
  root.addEventListener("keydown", (e) => { // Esc stops picking a centre or measuring an edge
    if (e.key !== "Escape") return;
    if (ctl.picking) ctl.startPick(ctl.picking);
    else if (ctl.edge) ctl.startEdge(ctl.edge.uid);
  });

  // Dragging a card by its grip: the card follows the pointer and a placeholder shows where it will land.
  let drag = null;
  chainEl.addEventListener("pointerdown", (e) => {
    const grip = e.target.closest('[data-act="grip"]');
    if (!grip || e.button !== 0) return;
    const cardEl = grip.closest(".filter-card");
    const r = cardEl.getBoundingClientRect();
    e.preventDefault();
    grip.setPointerCapture(e.pointerId);
    const ph = document.createElement("div");
    ph.className = "filter-placeholder";
    ph.style.height = `${r.height}px`;
    cardEl.before(ph);
    cardEl.classList.add("dragging");
    Object.assign(cardEl.style, { position: "fixed", left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, zIndex: 30, pointerEvents: "none" });
    drag = { id: e.pointerId, grip, card: cardEl, ph, dy: e.clientY - r.top, uid: Number(cardEl.dataset.uid) };
  });
  const dragMove = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    drag.card.style.top = `${e.clientY - drag.dy}px`;
    const others = [...chainEl.querySelectorAll(".filter-card")].filter((c) => c !== drag.card);
    const before = others.find((c) => { const b = c.getBoundingClientRect(); return e.clientY < b.top + b.height / 2; });
    if (before) { if (drag.ph.nextElementSibling !== before) before.before(drag.ph); } else if (chainEl.lastElementChild !== drag.ph) chainEl.append(drag.ph);
  };
  const dragEnd = (e, cancel = false) => {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag;
    drag = null;
    const index = [...chainEl.children].filter((c) => c !== d.card).indexOf(d.ph);
    d.card.removeAttribute("style");
    d.card.classList.remove("dragging");
    d.ph.remove();
    if (!cancel && index >= 0) ctl.move(d.uid, index);
    chainEl.querySelector(`[data-act="grip"][data-uid="${d.uid}"]`)?.focus();
  };
  chainEl.addEventListener("pointermove", dragMove);
  chainEl.addEventListener("pointerup", (e) => dragEnd(e));
  chainEl.addEventListener("pointercancel", (e) => dragEnd(e, true));

  // ----------------------------------------------------------------------------------------- display effects
  function renderEffects() {
    effectsEl.innerHTML = DISPLAY_EFFECTS.map((d) => {
      const fx = ctl.effects[d.id];
      const scope = `data-effect="${d.id}"`;
      return `
        <div class="filter-effect" data-effect-block="${d.id}">
          <label class="ctl-toggle-row" title="${esc(d.hint)}${d.panes === "both" ? tr(" (both panes)") : tr(" (right pane only)")}">
            <span class="ctl-row-label ctl-toggle-label">${esc(d.label)} <span class="filter-scope">${d.panes === "both" ? tr("both panes") : tr("right pane")}</span></span>
            <input type="checkbox" class="ctl-toggle-input" data-effect-toggle="${d.id}" ${fx.enabled ? "checked" : ""}>
            <span class="ctl-toggle-track"></span>
          </label>
          ${fx.enabled && d.params.length ? `<div class="filter-effect-body">${paramRows(d, fx.params, scope)}
            <div class="filter-card-foot"><span></span><button type="button" class="ctl-mini-btn" data-effect-reset="${d.id}">${tr("Reset")}</button></div></div>` : ""}
        </div>`;
    }).join("");
  }
  function onEffectInput(e) {
    const t = e.target;
    if (t.dataset.effectToggle) {
      if (e.type === "change") ctl.enableEffect(t.dataset.effectToggle, t.checked);
      return;
    }
    const id = t.dataset.effect;
    const key = t.dataset.param ?? t.dataset.paramNum;
    if (!id || !key) return;
    if (t.dataset.paramNum && e.type === "input") return;
    const p = filterDef(id).params.find((x) => x.key === key);
    ctl.setEffectParam(id, key, valueOf(t, p));
    syncParam(effectsEl.querySelector(`[data-effect-block="${id}"]`), key, ctl.effects[id].params[key], p);
    if (t.dataset.paramNum) t.value = fmtNum(ctl.effects[id].params[key]);
  }
  effectsEl.addEventListener("input", onEffectInput);
  effectsEl.addEventListener("change", onEffectInput);
  effectsEl.addEventListener("click", (e) => {
    const b = e.target.closest("[data-effect-reset]");
    if (b) ctl.resetEffect(b.dataset.effectReset);
  });

  // ----------------------------------------------------------------------------------------- small things
  function refresh() {
    dataset?.update();
    const st = ctl.state;
    for (const b of root.querySelectorAll(".filter-axes [data-axis]")) {
      const on = b.dataset.axis === st.filterAxis;
      b.classList.toggle("active", on);
      b.setAttribute("aria-pressed", String(on));
    }
    const views = ctl.views;
    const axis = st.filterAxis;
    let slice = "";
    if (views.panes[axis]?.visible) {
      const info = views.sliceInfo(axis);
      slice = info.own
        ? tr("Slice {x} / {count} along {toUpperCase}", { x: info.index + 1, count: info.count, toUpperCase: AXIS_INFO[axis].normal.toUpperCase() })
        : tr("Tilted plane, {x} of {count}", { x: info.index + 1, count: info.count });
    }
    slice += ctl.locked ? " · locked" : " · unlocked";
    if (q("slice").textContent !== slice) q("slice").textContent = slice;
    const noise = ctl.noise;
    const status = ctl.error ?? (ctl.picking ? tr("Click the centre of the rings in either pane (Esc stops)")
      : ctl.edge ? tr("Drag a short line across one sharp edge in the left pane (Esc stops)")
      : `${ctl.status}${noise != null && ctl.status ? tr(" · Noise σ about {fmtNum}", { fmtNum: fmtNum(noise) }) : ""}`);
    q("status").textContent = status;
    q("status").classList.toggle("error", !!ctl.error);
    const w = st.window;
    const fmt = (v) => (Math.abs(v) >= 1000 ? String(Math.round(v)) : String(+v.toPrecision(4)));
    q("window").textContent = tr("Window {fmt} to {fmt2}", { fmt: fmt(w.center - w.width / 2), fmt2: fmt(w.center + w.width / 2) });
    const by = q("bypass");
    by.setAttribute("aria-pressed", String(ctl.bypass));
    by.classList.toggle("on", ctl.bypass);
    const c = ctl.chain;
    const enabled = c.items.filter((it) => it.enabled).map((it) => filterDef(it.id));
    const n = enabled.length + (resolveSource(c) ? 1 : 0) + (c.analysis.kind !== "none" ? 1 : 0);
    const cached = resolveSource(c) || enabled.some((d) => d.tier === "T2");
    q("cost").textContent = ctl.bypass ? tr("Bypassed") : n ? tr("{x} · {n} active", { x: cached ? tr("Cached") : tr("Live"), n }) : tr("No active filter");
    q("cost").title = tr("Cost: Live filters run on every change of the slice or their settings; Cached ones (slab, T2 filters) take a moment once and are kept; Apply ones run only when asked; panning and zooming never run them");
  }

  /** The Apply parts of the heavy cards only (their state, the job's progress), without rebuilding the cards. */
  function refreshHeavy() {
    for (const el of root.querySelectorAll("[data-heavy]")) {
      const key = el.dataset.heavy === "analysis" ? "analysis" : Number(el.dataset.heavy);
      const it = key === "analysis" ? null : ctl.chain.items.find((x) => x.uid === key);
      const hadFocus = el.contains(document.activeElement) ? document.activeElement.dataset.act : null;
      el.outerHTML = heavyBlock(key, it ? !it.enabled : false);
      if (hadFocus) {
        const again = root.querySelector(`[data-heavy="${key}"] [data-act="${hadFocus}"]`) ?? root.querySelector(`[data-heavy="${key}"] button`);
        again?.focus();
      }
    }
    refresh();
  }

  render();
  renderEffects();
  return {
    render,
    renderEffects,
    refresh,
    refreshSource,
    refreshHeavy,
    destroy() { drag = null; dataset?.destroy(); root.replaceChildren(); },
  };
}
