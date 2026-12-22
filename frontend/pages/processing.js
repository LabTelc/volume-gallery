// The Processing page ("Queue"): work the server does in the background, and its results.
// Imports first: volumes, meshes and point clouds being sent from this browser (js/import-format.js keeps that record),
// waiting or converting on the server, and for a while after they are ready or failed (GET /api/processing/imports).
// Then the tasks: TIFF stacks, filtered datasets, registrations, report PDFs. A task is queued, running, ready (its file
// can be downloaded until it expires), failed or expired.
import { locale, tm, tn, tr } from "../js/i18n.js";
import { api, requireLogin, getRole, getUsername, renderShell, wireLogout, escapeHtml, formatBytes, startDownload } from "../js/api.js";
import { pageHint } from "../js/help.js";
import { taskTitle, taskPercent, timeLeft, lastLogMessage, isDatasetTask, isMeshTask, isRegionStatsTask, isRegistrationTask, registrationSummary } from "../js/task-format.js";
import { poresLine } from "../js/slice/pores.js";
import { comparisonRows, wireComparisonRows } from "../js/compare/compare-ui.js";
import { SENDING_KEY, readSending, forgetSending, sendingPercent, kindLabel, lastLogLine, importPercent, importLink, importState, isActiveImport } from "../js/import-format.js";

await requireLogin();
const role = getRole();
if (role === "guest") window.location.href = "/index.html";
const isEditor = role === "editor" || role === "admin";

document.getElementById("shell").innerHTML = `
  ${renderShell("processing", role, getUsername())}
  <main>
    <div class="toolbar">
      <div>
        <h1>${tr("Queue")}</h1>
        <p class="subtitle">${tr("Uploads being converted, work the server does on volumes, and what it has made.")}</p>
      </div>
    </div>
    ${pageHint("processing", role)}
    <div id="error" style="display:none" class="error-box"></div>
    <section id="imports-section" hidden>
      <h2>${tr("Imports")}</h2>
      <p class="dim">${tr("{x} A ready one stays listed for a day, a failed one for a week.", { x: isEditor ? tr("Volumes, meshes and point clouds being uploaded and converted.") : tr("Your volumes, meshes and point clouds being uploaded and converted.") })}</p>
      <div id="imports-list"></div>
      <h2 id="tasks-heading" style="margin-top:1.6rem" hidden>${tr("Tasks")}</h2>
    </section>
    <div id="list"></div>
    ${isEditor ? `<p class="dim" style="margin-top:1.2rem">${tr("What filtered datasets take of the disk, with Pin and Delete:")} <a href="/storage.html">${tr("Storage")}</a>.</p>` : ""}
    <p id="empty" class="dim" hidden>${tr("Nothing here yet. To make a TIFF stack, open a volume’s report page from the gallery and choose <strong>Download as TIFF stack</strong>.")}</p>
    <section id="align-section" style="margin-top:2rem" hidden>
      <h2>${tr("Align datasets")}</h2>
      <p class="dim">${tr("Comparisons of two volumes of a project: you align B to A yourself (matching points, or by hand), and the compare view shows them side by side.")}${isEditor ? ` ${tr("Start one with <strong>Compare two datasets</strong> on a project page or <strong>Compare</strong> in a volume’s viewer.")}` : ""}</p>
      <div id="align-list"></div>
    </section>
  </main>
`;
wireLogout();

const listEl = document.getElementById("list");
const emptyEl = document.getElementById("empty");
const errorEl = document.getElementById("error");
const showError = (message) => { errorEl.textContent = message; errorEl.style.display = message ? "block" : "none"; };

const STATUS = { queued: tr("waiting"), running: tr("running"), ready: tr("ready"), failed: tr("failed"), expired: tr("expired") };
let tasks = [];
let imports = [];
let sending = [];
const importsSection = document.getElementById("imports-section");
const importsList = document.getElementById("imports-list");
let timer = null;
const highlight = /^#task-(\d+)$/.exec(window.location.hash)?.[1];

// Editors stop and delete any task; somebody who asked for a filtered dataset only that one
const canStop = (t) => isEditor || ((isDatasetTask(t) || isRegionStatsTask(t)) && t.mine);

// Where a task's line leads: a filtered dataset to its viewer, a registration to its comparison, a file to its volume
const linkOf = (t) => (isRegistrationTask(t) ? `/viewers/compare.html?cmp=${encodeURIComponent(t.params.comparison_id)}&align=1`
  : isMeshTask(t) ? (t.status === "ready" ? `/viewers/mesh.html?id=${encodeURIComponent(t.params.mesh_id)}` : `/viewers/volume.html?id=${t.volume_id}`)
  : isDatasetTask(t) || isRegionStatsTask(t) ? `/viewers/volume.html?id=${t.volume_id}` : `/report.html?id=${t.volume_id}`);

function renderTask(t) {
  const pct = taskPercent(t);
  const active = t.status === "queued" || t.status === "running";
  let state = "";
  if (active) {
    state = `<div class="task-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" ${pct != null ? `aria-valuenow="${pct}"` : ""}>
        <div class="task-progress-bar${pct == null ? " indeterminate" : ""}" ${pct != null ? `style="width:${pct}%"` : ""}></div>
      </div>
      <div class="dim">${t.status === "queued" ? tr("Waiting for its turn") : isRegistrationTask(t) || isMeshTask(t) || isRegionStatsTask(t) ? `${pct ?? 0}%` : tr("{pct}% ({progress_done} of {progress_total} slices)", { pct: pct ?? 0, progress_done: t.progress_done, progress_total: t.progress_total })}</div>`;
  } else if (t.status === "ready" && isRegistrationTask(t)) {
    state = `<div class="dim">${tr("{registrationSummary} Open the comparison to apply it.", { registrationSummary: escapeHtml(registrationSummary(t.params.result)) })}</div>`;
  } else if (t.status === "ready" && isMeshTask(t)) {
    state = `<div class="dim">${tr("{formatBytes} on disk · made from “{volume_title}”", { formatBytes: formatBytes(t.result_bytes || 0), volume_title: escapeHtml(t.volume_title || "") })}</div>`;
  } else if (t.status === "ready" && isRegionStatsTask(t)) {
    const r = (t.params && t.params.result) || {};
    state = t.kind === "pores" ? `<div class="dim">${escapeHtml(poresLine(r))}</div>` : r.regions ? `<div class="dim">${tn(r.regions.length, "{n} region made", "{n} regions made")}</div>` : `<div class="dim">${r.mean == null ? tr("No result") : tr("Mean {replace} of {toLocaleString2} voxels", { replace: escapeHtml(Number(r.mean).toPrecision(6).replace(/\.?0+$/, "")), toLocaleString2: Number(r.count || 0).toLocaleString() })}</div>`;
  } else if (t.status === "ready" && isDatasetTask(t)) {
    state = `<div class="dim">${tr("{formatBytes} on disk · made from “{source_title}”", { formatBytes: formatBytes(t.result_bytes || 0), source_title: escapeHtml(t.params.source_title || "") })}</div>`;
  } else if (t.status === "ready") {
    state = `<div class="dim">${formatBytes(t.result_bytes || 0)} \u00b7 ${escapeHtml(timeLeft(t.expires_at))}</div>`;
  } else if (t.status === "failed") {
    state = `<div class="log-line failed">${escapeHtml(lastLogMessage(t))}</div>`;
  } else {
    state = `<div class="dim">${tr("The result was deleted after its retention time. Ask for it again from the volume.")}</div>`;
  }
  return `
    <div class="asset-row task-row${highlight && Number(highlight) === t.id ? " highlight" : ""}" data-task="${t.id}" id="task-${t.id}">
      <div class="meta">
        <div class="title">${escapeHtml(taskTitle(t))} <span class="status-badge ${t.status === "failed" ? "failed" : active ? "processing" : ""}">${active ? `<span class="mini-spinner"></span>` : ""}${STATUS[t.status] || t.status}</span></div>
        <div class="slug"><a href="${linkOf(t)}">${escapeHtml(isRegistrationTask(t) ? `B: ${t.volume_title || t.volume_slug} \u2192 A: ${t.params.volume_a_title || ""}` : isMeshTask(t) ? tr("{mesh_title} (from {volume_title})", { mesh_title: t.params.mesh_title || tr("mesh"), volume_title: t.volume_title || t.volume_slug }) : isRegionStatsTask(t) ? tr("{region_name} (in {volume_title})", { region_name: t.params.region_name || t.params.filename || tr("region"), volume_title: t.volume_title || t.volume_slug }) : t.volume_title || t.volume_slug)}</a>${t.created_by_name ? tr(" · asked by {created_by_name}", { created_by_name: escapeHtml(t.created_by_name) }) : ""} \u00b7 ${escapeHtml(new Date(t.created_at).toLocaleString(locale()))}</div>
        ${state}
      </div>
      <div class="actions">
        ${t.status === "ready" && (isDatasetTask(t) || isRegistrationTask(t) || isRegionStatsTask(t)) ? `<a class="primary" href="${linkOf(t)}">${tr("Open")}</a>` : t.status === "ready" ? `<button type="button" class="primary" data-download="${t.id}">${tr("Download")}</button>` : ""}
        ${t.status === "ready" && isDatasetTask(t) && canStop(t) && (!isMeshTask(t) || isEditor) ? `<button type="button" class="danger" data-drop-dataset="${t.id}" title="${tr("Delete the new dataset itself")}">${tr("Delete dataset")}</button>` : ""}
        ${canStop(t) && t.status !== "queued" ? `<button type="button" data-delete="${t.id}">${active ? tr("Stop") : isDatasetTask(t) || isRegistrationTask(t) || isRegionStatsTask(t) ? tr("Remove from list") : tr("Delete")}</button>` : ""}
        ${canStop(t) && t.status === "queued" ? `<button type="button" data-delete="${t.id}">${tr("Remove")}</button>` : ""}
      </div>
    </div>`;
}

const progressBar = (pct) => `<div class="task-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" ${pct != null ? `aria-valuenow="${pct}"` : ""}>
    <div class="task-progress-bar${pct == null ? " indeterminate" : ""}" ${pct != null ? `style="width:${pct}%"` : ""}></div>
  </div>`;
const badge = (label, kind) => `<span class="status-badge ${kind}">${kind === "processing" ? `<span class="mini-spinner"></span>` : ""}${tm(label)}</span>`;

// A file still being sent from this browser (the server does not know about it yet)
function renderSending(r) {
  const pct = sendingPercent(r);
  let state;
  if (r.state === "sending") {
    state = `${progressBar(pct)}<div class="dim">${pct != null ? tr("{pct}% ({formatBytes} of {formatBytes2})", { pct, formatBytes: formatBytes(r.loaded || 0), formatBytes2: formatBytes(r.total) }) : tr("Sending…")}</div>`;
  } else if (r.state === "interrupted") {
    state = `<div class="log-line failed">${tr("Sending stopped before the files were all sent: the Upload page was closed or reloaded. Upload it again.")}</div>`;
  } else {
    state = `<div class="log-line failed">${escapeHtml(r.message || tr("Upload failed"))}</div>`;
  }
  const active = r.state === "sending";
  return `
    <div class="asset-row task-row import-row" data-sending="${escapeHtml(r.id)}">
      <div class="meta">
        <div class="title">${escapeHtml(r.title || tr("Upload"))} ${badge(active ? tr("uploading") : r.state === "interrupted" ? tr("interrupted") : tr("failed"), active ? "processing" : "failed")}</div>
        <div class="slug">${tr("{kindLabel} · from this browser · {toLocaleString2}", { kindLabel: escapeHtml(kindLabel(r.kind)), toLocaleString2: escapeHtml(new Date(r.startedAt).toLocaleString(locale())) })}</div>
        ${state}
      </div>
      <div class="actions">
        ${active ? `<a href="/upload.html" title="${tr("The Upload page sending it is open in another tab")}">${tr("Uploading…")}</a>` : `<button type="button" data-forget-sending="${escapeHtml(r.id)}">${tr("Remove from list")}</button>`}
      </div>
    </div>`;
}

// A dataset the server has: waiting, converting, ready or failed
function renderImport(i) {
  const active = isActiveImport(i);
  const pct = importPercent(i);
  const line = lastLogLine(i);
  let state;
  if (i.status === "processing") {
    state = `${progressBar(pct)}${line ? `<div class="log-line">${escapeHtml(line)}</div>` : ""}`;
  } else if (i.status === "uploaded") {
    state = `<div class="dim">${tr("Waiting for its turn")}${line ? ` \u00b7 ${escapeHtml(line)}` : ""}</div>`;
  } else if (i.status === "failed") {
    state = `<div class="log-line failed">${escapeHtml(line || tr("Failed"))}</div>`;
  } else {
    state = `<div class="dim">${tr("Ready")}${i.finished_at ? ` \u00b7 ${escapeHtml(new Date(i.finished_at).toLocaleString(locale()))}` : ""}</div>`;
  }
  const where = i.kind === "mesh" && i.volume_title ? tr("mesh of “{volume_title}”", { volume_title: escapeHtml(i.volume_title) }) : escapeHtml(kindLabel(i.kind));
  return `
    <div class="asset-row task-row import-row" data-import="${i.kind}-${i.id}" id="import-${i.kind}-${i.id}">
      <div class="meta">
        <div class="title"><a href="${importLink(i)}">${escapeHtml(i.title || i.slug)}</a> ${badge(importState(i), i.status === "failed" ? "failed" : active ? "processing" : "")}</div>
        <div class="slug">${where}${i.project_id ? ` \u00b7 <a href="/project.html?id=${i.project_id}">${escapeHtml(i.project_title || tr("project"))}</a>` : ""}${i.created_by_name && !i.mine ? tr(" · uploaded by {created_by_name}", { created_by_name: escapeHtml(i.created_by_name) }) : ""}${i.created_at ? ` \u00b7 ${escapeHtml(new Date(i.created_at).toLocaleString(locale()))}` : ""}</div>
        ${state}
      </div>
      <div class="actions">
        ${i.status === "ready" ? `<a class="primary" href="${importLink(i)}">${tr("Open")}</a>` : i.project_id ? `<a href="/project.html?id=${i.project_id}">${tr("Project")}</a>` : ""}
      </div>
    </div>`;
}

function renderImports() {
  sending = readSending(localStorage, getUsername());
  const any = sending.length + imports.length > 0;
  importsSection.hidden = !any;
  document.getElementById("tasks-heading").hidden = !(any && tasks.length);
  importsList.innerHTML = sending.map(renderSending).join("") + imports.map(renderImport).join("");
}

function render() {
  renderImports();
  emptyEl.hidden = tasks.length + imports.length + sending.length > 0;
  listEl.innerHTML = tasks.map(renderTask).join("");
  if (highlight) document.getElementById(`task-${highlight}`)?.scrollIntoView({ block: "nearest" });
}

async function load() {
  try {
    [tasks, imports] = await Promise.all([api.listTasks(), api.listImports().catch(() => [])]);
    showError("");
    render();
  } catch (err) {
    showError(err.message);
  }
  // while something is being made the page follows it; otherwise it only refreshes now and then (expiry times)
  clearTimeout(timer);
  const busy = tasks.some((t) => t.status === "queued" || t.status === "running")
    || imports.some(isActiveImport) || sending.some((r) => r.state === "sending");
  timer = setTimeout(load, busy ? 2000 : 30000);
}

importsList.addEventListener("click", (e) => {
  const forget = e.target.closest("[data-forget-sending]");
  if (!forget) return;
  forgetSending(localStorage, forget.dataset.forgetSending);
  render();
});
// The Upload page in another tab writes its progress: follow it at once, and ask the server again when it is done
window.addEventListener("storage", (e) => {
  if (e.key !== null && e.key !== SENDING_KEY) return;
  const before = sending.filter((r) => r.state === "sending").length;
  render();
  if (sending.filter((r) => r.state === "sending").length < before) load();
});

listEl.addEventListener("click", async (e) => {
  const download = e.target.closest("[data-download]");
  const del = e.target.closest("[data-delete]");
  const dropDataset = e.target.closest("[data-drop-dataset]");
  try {
    if (dropDataset) {
      const task = tasks.find((t) => t.id === Number(dropDataset.dataset.dropDataset));
      const name = isMeshTask(task) ? task.params.mesh_title : task?.volume_title;
      if (!task || !window.confirm(isMeshTask(task) ? tr("Delete the dataset \u201c{name}\u201d? Its files are removed for good.", { name }) : tr("Delete the dataset \u201c{name}\u201d? Its files are removed for good; this frees the room it takes from your budget.", { name }))) return;
      dropDataset.disabled = true;
      if (isMeshTask(task)) await api.deleteMesh(task.params.mesh_id);
      else await api.deleteVolume(task.volume_id);
      await load();
      return;
    }
    if (download) {
      download.disabled = true;
      startDownload(await api.taskAccessUrl(Number(download.dataset.download)));
      setTimeout(() => { download.disabled = false; }, 3000);
    } else if (del) {
      const task = tasks.find((t) => t.id === Number(del.dataset.delete));
      const running = task && task.status === "running";
      const what = task && task.status === "ready" && isRegistrationTask(task) ? tr("Remove this registration from the list? An alignment saved from it stays.")
        : task && task.status === "ready" && isRegionStatsTask(task) ? tr("Remove this line from the list? The region keeps its statistics.")
        : task && task.status === "ready" && isDatasetTask(task) ? tr("Remove this line from the list? The new dataset stays.") : task && task.status === "ready" ? tr("Delete this result? It would have to be made again.") : running ? (task && isDatasetTask(task) ? tr("Stop this task and delete the unfinished dataset?") : tr("Stop this task and delete what it has made so far?")) : tr("Remove this task?");
      if (!window.confirm(what)) return;
      del.disabled = true;
      await api.deleteTask(task.id);
      await load();
    }
  } catch (err) {
    showError(err.message);
    if (download) download.disabled = false;
    if (del) del.disabled = false;
  }
});

// The "Align datasets" comparisons: aligned by hand in the compare view (a registration on the server, if asked for,
// shows in the list above); listed here with their state
async function loadComparisons() {
  const section = document.getElementById("align-section");
  try {
    const list = await api.listComparisons();
    section.hidden = !list.length;
    const box = document.getElementById("align-list");
    box.innerHTML = comparisonRows(list, { canEdit: isEditor });
    wireComparisonRows(box, list, loadComparisons);
  } catch (_) {
    section.hidden = true;
  }
}

load();
loadComparisons();
