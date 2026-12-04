// The "New dataset" section at the bottom of the Filter layout's panel: choose a level and a name, and the server applies
// the chain to every slice of the volume and saves the result as a new dataset in the same project. The pure parts
// (the default name, the request, the texts) are in filter-dataset.js.
import { api, escapeHtml, formatBytes } from "../api.js";
import { FILTERS } from "./filter-chain.js";
import {
  budgetText, chainHasWork, chainNames, defaultDatasetName, heavyFilterIds, levelOptionText, pickLevel, progressText, requestBody,
} from "./filter-dataset.js";

const HEAVY = new Set(FILTERS.filter((f) => f.heavy).map((f) => f.id));
const POLL_MS = 2000;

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

  function draw() {
    if (destroyed) return;
    const keepName = nameInput()?.value ?? "";
    const keepLevel = levelSelect()?.value;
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
      ${chosen && !chosen.allowed && chosen.reason ? `<div class="filter-note filter-unavailable">${escapeHtml(chosen.reason)}</div>` : ""}
      ${chosen ? `<div class="filter-note">About ${escapeHtml(formatBytes(chosen.estimated_bytes))} on the server\u2019s disk${budget ? `. ${escapeHtml(budget)}` : ""}</div>` : ""}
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
    const heavy = heavyFilterIds(ctl.chain, HEAVY);
    if (heavy.length && !window.confirm(`This chain has slow filters (${heavy.join(", ")}). Running them on every slice can take a long time. Continue?`)) return;
    busy = true;
    message = "Asking the server\u2026";
    draw();
    try {
      task = await api.createFilterVolume(info.volumeId, requestBody(ctl.chain, level, nameInput().value, ctl.state.window));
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
  body.addEventListener("change", (e) => { if (e.target.matches('[data-role="ds-level"]')) draw(); });
  load();
  return {
    update() { // the chain changed: the placeholder name and the button follow it (the typed name is kept)
      const input = nameInput();
      if (input) input.placeholder = defaultDatasetName(info.title, ctl.chain);
      const btn = body.querySelector('[data-role="ds-create"]');
      if (btn) btn.disabled = busy || !chainHasWork(ctl.chain) || (task && (task.status === "queued" || task.status === "running"));
    },
    destroy() { destroyed = true; clearTimeout(timer); },
  };
}
