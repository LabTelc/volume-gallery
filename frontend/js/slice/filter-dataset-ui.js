// The "New dataset" section at the bottom of the Filter layout's panel: choose a level and a name, and the server applies
// the chain to every slice of the volume and saves the result as a new dataset in the same project. The pure parts
// (the default name, the request, the texts) are in filter-dataset.js.
import { api, escapeHtml, formatBytes } from "../api.js";
import { serializeChain } from "./filter-chain.js";
import {
  budgetText, chainHasWork, defaultDatasetName, formatDuration, levelOptionText, pickLevel, progressText, regionFromInputs, regionShare, requestBody,
} from "./filter-dataset.js";

const POLL_MS = 2000;
const ESTIMATE_DELAY_MS = 900;   // after the last change of the chain, the level or the region
const CONFIRM_OVER_SECONDS = 15 * 60;

/**
 * @param {HTMLElement} host  the section's element
 * @param {import("./filter-view.js").FilterView} ctl
 * @returns {{update: () => void, destroy: () => void}}  update() after the chain changed (the default name follows it)
 */
export function mountDatasetSection(host, ctl) {
  const info = ctl.views?.dataset ?? null; // { volumeId, title, role }
  host.innerHTML = `
    <div class="ctl-eyebrow ctl-subhead">New dataset</div>
    <div class="filter-note">Applies this chain to every slice of the volume on the server (the XY planes, along Z) and saves the result as a
      new dataset in this project. Strengths follow the window as it is now.</div>
    <div data-role="body" class="filter-dataset"></div>`;
  const body = host.querySelector('[data-role="body"]');
  let options = null;
  let loadError = "";
  let task = null;
  let timer = 0;
  let busy = false;
  let message = "";
  let destroyed = false;
  let estimate = null;       // the server's answer for what is on the screen now: {seconds, estimated_bytes, allowed, reason} | {error}
  let estimateTimer = 0;
  let estimateSeq = 0;

  async function load() {
    if (!info) { loadError = "Not available here."; return draw(); }
    try {
      options = await api.filterVolumeOptions(info.volumeId);
    } catch (err) {
      loadError = err.message || "Could not ask the server.";
    }
    draw();
  }

  const nameInput = () => body.querySelector('[data-role="ds-name"]');
  const levelSelect = () => body.querySelector('[data-role="ds-level"]');

  function readRegionValues() {
    const out = {};
    for (const key of ["x0", "x1", "y0", "y1", "z0", "z1"]) out[key] = body.querySelector(`[data-role="ds-${key}"]`)?.value ?? "";
    return out;
  }
  const currentRegion = () => regionFromInputs(readRegionValues());

  /** The line under the form: the server's timed estimate when it has one, else the size from the level list scaled to the region. */
  function estimateText(chosen) {
    const share = regionShare(currentRegion(), chosen.dimensions);
    const size = escapeHtml(formatBytes(estimate?.estimated_bytes ?? chosen.estimated_bytes * share));
    if (!chosen.allowed) return "";
    if (estimate === null) return `About ${size} on the server\u2019s disk. Working out how long it takes\u2026`;
    if (estimate.error) return `About ${size} on the server\u2019s disk.`;
    const how = `${escapeHtml(formatDuration(estimate.seconds))} on this server`;
    return estimate.allowed
      ? `About ${size} on the server\u2019s disk, and about ${how}.`
      : `<span class="filter-unavailable">${escapeHtml(estimate.reason || "This would take too long.")}</span>`;
  }

  /** Asks the server how long this copy would take, a moment after the last change (it filters one sample slice). */
  let lastKey = "";
  function scheduleEstimate(force = false) {
    const key = JSON.stringify([serializeChain(ctl.chain), levelSelect()?.value, readRegionValues(), ctl.state.window]);
    if (!force && key === lastKey) return;   // (the panel refreshes for many reasons; only a change of what would be asked matters)
    lastKey = key;
    clearTimeout(estimateTimer);
    estimate = null;
    const slot = body.querySelector('[data-role="ds-estimate"]');
    if (slot && options) slot.innerHTML = estimateText(options.levels.find((l) => l.level === Number(levelSelect()?.value)) ?? options.levels[0]);
    if (destroyed || !options?.can_process || !info || !chainHasWork(ctl.chain)) return;
    const seq = ++estimateSeq;
    estimateTimer = setTimeout(async () => {
      const level = Number(levelSelect()?.value);
      try {
        const answer = await api.estimateFilterVolume(info.volumeId, requestBody(ctl.chain, level, "", ctl.state.window, currentRegion()));
        if (seq !== estimateSeq || destroyed) return;
        estimate = answer;
      } catch (err) {
        if (seq !== estimateSeq || destroyed) return;
        estimate = { error: err.message || "failed" };
      }
      const chosen = options.levels.find((l) => l.level === level) ?? options.levels[0];
      const el = body.querySelector('[data-role="ds-estimate"]');
      if (el) el.innerHTML = `${estimateText(chosen)} ${escapeHtml(budgetText(options.quota))}`.trim();
      const btn = body.querySelector('[data-role="ds-create"]');
      if (btn && estimate && estimate.allowed === false) btn.disabled = true;
    }, ESTIMATE_DELAY_MS);
  }

  function draw() {
    if (destroyed) return;
    const keepName = nameInput()?.value ?? "";
    const keepLevel = levelSelect()?.value;
    const keepRegion = readRegionValues();
    const keepRegionOpen = body.querySelector('[data-role="ds-region"]')?.open ?? false;
    if (loadError) { body.innerHTML = `<div class="filter-note filter-unavailable">${escapeHtml(loadError)}</div>`; return; }
    if (!options) { body.innerHTML = `<div class="filter-note">Asking the server\u2026</div>`; return; }
    if (!options.can_process) {
      body.innerHTML = `<div class="filter-note filter-unavailable">You may not create datasets in this project. Ask an editor to allow it for you.</div>`;
      return;
    }
    const level = keepLevel !== undefined && options.levels.some((l) => String(l.level) === keepLevel) ? Number(keepLevel) : pickLevel(options);
    const chosen = options.levels.find((l) => l.level === level);
    const placeholder = defaultDatasetName(info.title, ctl.chain);
    const work = chainHasWork(ctl.chain);
    const budget = budgetText(options.quota);
    const stopped = task && (task.status === "queued" || task.status === "running");
    body.innerHTML = `
      <label class="ctl-select-row">
        <span class="ctl-row-label ctl-select-label">Level</span>
        <select class="ctl-select-input" data-role="ds-level" aria-label="Level of the volume to filter">
          ${options.levels.map((l) => `<option value="${l.level}" ${l.level === level ? "selected" : ""} ${l.allowed ? "" : "disabled"}>${escapeHtml(levelOptionText(l))}</option>`).join("")}
        </select>
      </label>
      <label class="ctl-select-row">
        <span class="ctl-row-label ctl-select-label">Name</span>
        <input type="text" class="ctl-select-input" data-role="ds-name" maxlength="120" value="${escapeHtml(keepName)}" placeholder="${escapeHtml(placeholder)}" aria-label="Name of the new dataset">
      </label>
      <details data-role="ds-region" ${keepRegionOpen ? "open" : ""}>
        <summary>Only part of the volume</summary>
        <div class="filter-note">In voxels of the chosen level${chosen ? ` (${chosen.dimensions.join(" \u00d7 ")})` : ""}. Empty = all. Slices are filtered whole, so
          the result is what the full volume would give there; only the slices and the area you give are kept.</div>
        ${[["z", "Slices"], ["y", "Rows"], ["x", "Columns"]].map(([a, label]) => `
        <label class="ctl-select-row"><span class="ctl-row-label ctl-select-label">${label}</span>
          <input type="number" min="0" step="1" class="ctl-select-input" data-role="ds-${a}0" value="${escapeHtml(keepRegion[`${a}0`] ?? "")}" placeholder="from" aria-label="${label} from">
          <input type="number" min="0" step="1" class="ctl-select-input" data-role="ds-${a}1" value="${escapeHtml(keepRegion[`${a}1`] ?? "")}" placeholder="to" aria-label="${label} to"></label>`).join("")}
      </details>
      ${chosen && !chosen.allowed && chosen.reason ? `<div class="filter-note filter-unavailable">${escapeHtml(chosen.reason)}</div>` : ""}
      ${chosen ? `<div class="filter-note" data-role="ds-estimate">${estimateText(chosen)}${budget ? ` ${escapeHtml(budget)}` : ""}</div>` : ""}
      <div class="filter-row">
        <button type="button" class="ctl-mini-btn" data-role="ds-create" ${busy || stopped || !work || !chosen || !chosen.allowed ? "disabled" : ""}
          title="${work ? "Make the dataset" : "Add a filter first"}">Create dataset</button>
        <span class="filter-cost" data-role="ds-status" role="status" aria-live="polite">${escapeHtml(message || (task ? progressText(task) : ""))}</span>
      </div>
      ${task ? `<div class="filter-note">${task.status === "ready"
        ? `<a href="/viewers/volume.html?id=${task.volume_id}">Open the new dataset</a>`
        : `<a href="/processing.html#task-${task.id}">Follow it on the Processing page</a>`}</div>` : ""}`;
  }

  async function create() {
    const level = Number(levelSelect().value);
    if (estimate && estimate.allowed !== false && estimate.seconds > CONFIRM_OVER_SECONDS
        && !window.confirm(`This will take about ${formatDuration(estimate.seconds)} on the server. Continue?`)) return;
    busy = true;
    message = "Asking the server\u2026";
    draw();
    try {
      task = await api.createFilterVolume(info.volumeId, requestBody(ctl.chain, level, nameInput().value, ctl.state.window, currentRegion()));
      message = "";
      poll();
    } catch (err) {
      message = err.message || "The server refused.";
      task = null;
    }
    busy = false;
    options = await api.filterVolumeOptions(info.volumeId).catch(() => options); // (the budget changed)
    draw();
  }

  function poll() {
    clearTimeout(timer);
    if (destroyed || !task || task.status === "ready" || task.status === "failed") return;
    timer = setTimeout(async () => {
      try {
        task = await api.getTask(task.id);
        if (task.status === "failed") message = (task.status_log || []).slice(-1)[0]?.replace(/^\S+\s+/, "") ?? "Failed";
        else message = "";
        if (task.status === "ready" || task.status === "failed") options = await api.filterVolumeOptions(info.volumeId).catch(() => options);
        draw();
      } catch (_) { /* a hiccup: ask again */ }
      poll();
    }, POLL_MS);
  }

  body.addEventListener("click", (e) => { if (e.target.closest('[data-role="ds-create"]')) create(); });
  body.addEventListener("change", (e) => {
    if (e.target.matches('[data-role="ds-level"]')) { draw(); scheduleEstimate(); }
    else if (e.target.matches('[data-role^="ds-"][type="number"]')) { scheduleEstimate(); }
  });
  load().then(() => scheduleEstimate(true));
  return {
    update() { // the chain changed: the placeholder name and the button follow it (the typed name is kept)
      const input = nameInput();
      if (input) input.placeholder = defaultDatasetName(info.title, ctl.chain);
      const btn = body.querySelector('[data-role="ds-create"]');
      if (btn) btn.disabled = busy || !chainHasWork(ctl.chain) || (task && (task.status === "queued" || task.status === "running"));
      scheduleEstimate();
    },
    destroy() { destroyed = true; clearTimeout(timer); clearTimeout(estimateTimer); },
  };
}
