// The Processing page: work the server does on volumes in the background, and its results. Today that is making
// TIFF stacks (asked for from a volume's report page or its viewer); other kinds of task will show up here too.
// A task is queued, running, ready (its file can be downloaded until it expires), failed or expired.
import { api, requireLogin, getRole, getUsername, renderShell, wireLogout, escapeHtml, formatBytes, startDownload } from "../js/api.js";
import { pageHint } from "../js/help.js";
import { taskTitle, taskPercent, timeLeft, lastLogMessage, isDatasetTask, isRegistrationTask, registrationSummary } from "../js/task-format.js";
import { comparisonRows, wireComparisonRows } from "../js/compare/compare-ui.js";

await requireLogin();
const role = getRole();
if (role === "guest") window.location.href = "/index.html";
const isEditor = role === "editor" || role === "admin";

document.getElementById("shell").innerHTML = `
  ${renderShell("processing", role, getUsername())}
  <main>
    <div class="toolbar">
      <div>
        <h1>Queue</h1>
        <p class="subtitle">Work the server does on volumes, and what it has made.</p>
      </div>
    </div>
    ${pageHint("processing", role)}
    <div id="error" style="display:none" class="error-box"></div>
    <div id="list"></div>
    ${isEditor ? `<p class="dim" style="margin-top:1.2rem">What filtered datasets take of the disk, with Pin and Delete: <a href="/storage.html">Storage</a>.</p>` : ""}
    <p id="empty" class="dim" hidden>Nothing here yet. To make a TIFF stack, open a volume\u2019s report page from the gallery and choose <strong>Download as TIFF stack</strong>.</p>
    <section id="align-section" style="margin-top:2rem" hidden>
      <h2>Align datasets</h2>
      <p class="dim">Comparisons of two volumes of a project: you align B to A yourself (matching points, or by hand), and
        the compare view shows them side by side.${isEditor ? " Start one with <strong>Compare two datasets</strong> on a project page or <strong>Compare</strong> in a volume’s viewer." : ""}</p>
      <div id="align-list"></div>
    </section>
  </main>
`;
wireLogout();

const listEl = document.getElementById("list");
const emptyEl = document.getElementById("empty");
const errorEl = document.getElementById("error");
const showError = (message) => { errorEl.textContent = message; errorEl.style.display = message ? "block" : "none"; };

const STATUS = { queued: "waiting", running: "running", ready: "ready", failed: "failed", expired: "expired" };
let tasks = [];
let timer = null;
const highlight = /^#task-(\d+)$/.exec(window.location.hash)?.[1];

// Editors stop and delete any task; somebody who asked for a filtered dataset only that one
const canStop = (t) => isEditor || (isDatasetTask(t) && t.mine);

// Where a task's line leads: a filtered dataset to its viewer, a registration to its comparison, a file to its volume
const linkOf = (t) => (isRegistrationTask(t) ? `/viewers/compare.html?cmp=${encodeURIComponent(t.params.comparison_id)}&align=1`
  : isDatasetTask(t) ? `/viewers/volume.html?id=${t.volume_id}` : `/report.html?id=${t.volume_id}`);

function renderTask(t) {
  const pct = taskPercent(t);
  const active = t.status === "queued" || t.status === "running";
  let state = "";
  if (active) {
    state = `<div class="task-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100" ${pct != null ? `aria-valuenow="${pct}"` : ""}>
        <div class="task-progress-bar${pct == null ? " indeterminate" : ""}" ${pct != null ? `style="width:${pct}%"` : ""}></div>
      </div>
      <div class="dim">${t.status === "queued" ? "Waiting for its turn" : isRegistrationTask(t) ? `${pct ?? 0}%` : `${pct ?? 0}% (${t.progress_done} of ${t.progress_total} slices)`}</div>`;
  } else if (t.status === "ready" && isRegistrationTask(t)) {
    state = `<div class="dim">${escapeHtml(registrationSummary(t.params.result))} Open the comparison to apply it.</div>`;
  } else if (t.status === "ready" && isDatasetTask(t)) {
    state = `<div class="dim">${formatBytes(t.result_bytes || 0)} on disk \u00b7 made from \u201c${escapeHtml(t.params.source_title || "")}\u201d</div>`;
  } else if (t.status === "ready") {
    state = `<div class="dim">${formatBytes(t.result_bytes || 0)} \u00b7 ${escapeHtml(timeLeft(t.expires_at))}</div>`;
  } else if (t.status === "failed") {
    state = `<div class="log-line failed">${escapeHtml(lastLogMessage(t))}</div>`;
  } else {
    state = `<div class="dim">The result was deleted after its retention time. Ask for it again from the volume.</div>`;
  }
  return `
    <div class="asset-row task-row${highlight && Number(highlight) === t.id ? " highlight" : ""}" data-task="${t.id}" id="task-${t.id}">
      <div class="meta">
        <div class="title">${escapeHtml(taskTitle(t))} <span class="status-badge ${t.status === "failed" ? "failed" : active ? "processing" : ""}">${active ? `<span class="mini-spinner"></span>` : ""}${STATUS[t.status] || t.status}</span></div>
        <div class="slug"><a href="${linkOf(t)}">${escapeHtml(isRegistrationTask(t) ? `B: ${t.volume_title || t.volume_slug} \u2192 A: ${t.params.volume_a_title || ""}` : t.volume_title || t.volume_slug)}</a>${t.created_by_name ? ` \u00b7 asked by ${escapeHtml(t.created_by_name)}` : ""} \u00b7 ${escapeHtml(new Date(t.created_at).toLocaleString())}</div>
        ${state}
      </div>
      <div class="actions">
        ${t.status === "ready" && (isDatasetTask(t) || isRegistrationTask(t)) ? `<a class="primary" href="${linkOf(t)}">Open</a>` : t.status === "ready" ? `<button type="button" class="primary" data-download="${t.id}">Download</button>` : ""}
        ${t.status === "ready" && isDatasetTask(t) && canStop(t) ? `<button type="button" class="danger" data-drop-dataset="${t.id}" title="Delete the new dataset itself">Delete dataset</button>` : ""}
        ${canStop(t) && t.status !== "queued" ? `<button type="button" data-delete="${t.id}">${active ? "Stop" : isDatasetTask(t) || isRegistrationTask(t) ? "Remove from list" : "Delete"}</button>` : ""}
        ${canStop(t) && t.status === "queued" ? `<button type="button" data-delete="${t.id}">Remove</button>` : ""}
      </div>
    </div>`;
}

function render() {
  emptyEl.hidden = tasks.length > 0;
  listEl.innerHTML = tasks.map(renderTask).join("");
  if (highlight) document.getElementById(`task-${highlight}`)?.scrollIntoView({ block: "nearest" });
}

async function load() {
  try {
    tasks = await api.listTasks();
    showError("");
    render();
  } catch (err) {
    showError(err.message);
  }
  // while something is being made the page follows it; otherwise it only refreshes now and then (expiry times)
  clearTimeout(timer);
  const busy = tasks.some((t) => t.status === "queued" || t.status === "running");
  timer = setTimeout(load, busy ? 2000 : 30000);
}

listEl.addEventListener("click", async (e) => {
  const download = e.target.closest("[data-download]");
  const del = e.target.closest("[data-delete]");
  const dropDataset = e.target.closest("[data-drop-dataset]");
  try {
    if (dropDataset) {
      const task = tasks.find((t) => t.id === Number(dropDataset.dataset.dropDataset));
      if (!task || !window.confirm(`Delete the dataset \u201c${task.volume_title}\u201d? Its files are removed for good; this frees the room it takes from your budget.`)) return;
      dropDataset.disabled = true;
      await api.deleteVolume(task.volume_id);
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
      const what = task && task.status === "ready" && isRegistrationTask(task) ? "Remove this registration from the list? An alignment saved from it stays."
        : task && task.status === "ready" && isDatasetTask(task) ? "Remove this line from the list? The new dataset stays." : task && task.status === "ready" ? "Delete this result? It would have to be made again." : running ? (task && isDatasetTask(task) ? "Stop this task and delete the unfinished dataset?" : "Stop this task and delete what it has made so far?") : "Remove this task?";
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
