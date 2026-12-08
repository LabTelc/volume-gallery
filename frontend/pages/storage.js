// The page script of storage.html: what the server's disks hold, and what the filtered datasets take of them.
// Admins see the disks, every asset's size and the folders no asset points at (GET /api/admin/storage); editors and admins see the
// filtered datasets with their sizes, owners and budgets, and can pin or delete them (js/filter-usage.js). Bundled by webpack.config.js.
import { api, requireLogin, getRole, getUsername, renderShell, wireLogout, escapeHtml } from "../js/api.js";
import { mountFilterUsage } from "../js/filter-usage.js";

await requireLogin();
const role = getRole();
const isAdmin = role === "admin";
if (!isAdmin && role !== "editor") window.location.href = "/index.html";

document.getElementById("shell").innerHTML = `
  ${renderShell("storage", role, getUsername())}
  <main>
    <div class="toolbar">
      <div>
        <h1>Storage</h1>
        <p class="subtitle">${isAdmin ? "What the server\u2019s disks hold, and what filtered datasets take of them." : "What filtered datasets take of the server\u2019s disk."}</p>
      </div>
      <button type="button" id="refresh-btn" title="Load the numbers again${isAdmin ? " (disk usage is measured afresh)" : ""}">Refresh</button>
    </div>
    <div id="error" style="display:none" class="error-box"></div>
    ${isAdmin ? `<section id="storage-panel"><p class="dim">Measuring the data folders\u2026</p></section>` : ""}
    <section id="filter-usage-host" style="margin-top:1.6em"></section>
  </main>
`;
wireLogout();

// ---------------------------------------------------------------- formatting
const esc = escapeHtml;
function bytes(n) {
  if (n == null) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0, v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${i === 0 ? v : v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)} ${units[i]}`;
}
function ago(iso) {
  if (!iso) return "never";
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 90) return "just now";
  if (s < 5400) return `${Math.round(s / 60)} min ago`;
  if (s < 129600) return `${Math.round(s / 3600)} h ago`;
  if (s < 86400 * 60) return `${Math.round(s / 86400)} d ago`;
  return new Date(iso).toLocaleDateString();
}
const TYPE_LABEL = { project: "Project", volume: "Volume", mesh: "Mesh", pointcloud: "Point cloud" };
const manageHref = (type, id) => `/manage.html?kind=${encodeURIComponent(type)}&id=${encodeURIComponent(id)}`;

function showError(err) {
  const box = document.getElementById("error");
  box.textContent = err ? (err.message || String(err)) : "";
  box.style.display = err ? "block" : "none";
}

// ---------------------------------------------------------------- disks and assets (admins)
let storage = null;

function diskBlock(title, d) {
  if (!d) return "";
  const pct = d.total ? Math.round((d.used / d.total) * 100) : 0;
  return `<div class="stat"><div class="l">${esc(title)}</div><div class="n">${bytes(d.free)} free</div>
    <div class="bar big" style="margin:0.4em 0"><i style="width:${pct}%"></i></div>
    <div class="d">${bytes(d.used)} of ${bytes(d.total)} used (${pct}%)</div></div>`;
}

function renderStorage() {
  const s = storage;
  const kinds = [["project", "Projects"], ["volume", "Volumes"], ["mesh", "Meshes"], ["pointcloud", "Point clouds"]];
  const assetsTotal = kinds.reduce((n, [k]) => n + (s.kind_bytes[k] || 0), 0);
  const biggest = Math.max(1, ...s.assets.map((a) => a.bytes));
  const leftoverTotal = s.leftovers.reduce((n, l) => n + l.bytes, 0);
  document.getElementById("storage-panel").innerHTML = `
    <div class="stats">
      ${diskBlock("Data disk", s.disk)}
      ${diskBlock("Scratch disk", s.processing_disk)}
      <div class="stat"><div class="l">Assets</div><div class="n">${bytes(assetsTotal)}</div>
        <div class="d">${kinds.map(([k, l]) => `${l.toLowerCase()} ${bytes(s.kind_bytes[k])}`).join(" · ")}</div></div>
      <div class="stat"><div class="l">Other</div><div class="n">${bytes(s.database_bytes + s.staging_bytes + s.processing_bytes + leftoverTotal)}</div>
        <div class="d">database ${bytes(s.database_bytes)} · waiting uploads ${bytes(s.staging_bytes)} · scratch ${bytes(s.processing_bytes)}${leftoverTotal ? ` · leftovers ${bytes(leftoverTotal)}` : ""}</div></div>
    </div>
    ${s.missing.length ? `<div class="error-box"><strong>Folder missing</strong> for ${s.missing.length} asset${s.missing.length === 1 ? "" : "s"} marked ready: ${s.missing.map((m) => `<a href="${manageHref(m.type, m.id)}">${esc(m.title)}</a>`).join(", ")}</div>` : ""}
    <div class="filters">
      <select id="s-type" aria-label="Asset type">
        <option value="">All assets</option><option value="project">Projects</option><option value="volume">Volumes</option>
        <option value="mesh">Meshes</option><option value="pointcloud">Point clouds</option>
      </select>
      <span class="sub">Sizes are what the files occupy on disk. Measured ${esc(ago(s.scanned_at))}.</span>
    </div>
    <table class="responsive">
      <thead><tr><th>Asset</th><th>Type</th><th>Status</th><th class="num">Files</th><th class="num">On disk</th><th style="width:22%"></th></tr></thead>
      <tbody id="storage-body"></tbody>
    </table>
    ${s.leftovers.length ? `
      <h2 style="margin-top:1.6em">Folders no asset points at</h2>
      <p class="dim" style="font-size:0.9em">These folders sit in the data directory but belong to no volume, mesh or point cloud — usually what an interrupted delete or upload left behind. Nothing here is removed automatically.</p>
      <table class="responsive">
        <thead><tr><th>Folder</th><th>Type</th><th class="num">Files</th><th class="num">On disk</th></tr></thead>
        <tbody>${s.leftovers.map((l) => `<tr><td class="mono">${esc(l.slug)}</td><td>${esc(TYPE_LABEL[l.type] || l.type)}</td><td class="num">${l.files}</td><td class="num">${bytes(l.bytes)}</td></tr>`).join("")}</tbody>
      </table>` : ""}`;
  const body = () => {
    const t = document.getElementById("s-type").value;
    document.getElementById("storage-body").innerHTML = s.assets.filter((a) => !t || a.type === t).map((a) => `
      <tr>
        <td><a href="${manageHref(a.type, a.id)}">${esc(a.title)}</a> <span class="sub mono">${esc(a.slug)}</span></td>
        <td>${esc(TYPE_LABEL[a.type] || a.type)}</td>
        <td>${esc(a.status)}</td>
        <td class="num">${a.files}</td>
        <td class="num">${bytes(a.bytes)}</td>
        <td><div class="bar"><i style="width:${Math.max(1, Math.round((a.bytes / biggest) * 100))}%"></i></div></td>
      </tr>`).join("") || `<tr><td colspan="6" class="dim">Nothing here.</td></tr>`;
  };
  document.getElementById("s-type").addEventListener("change", body);
  body();
}

async function loadStorage(refresh = false) {
  document.getElementById("storage-panel").innerHTML = `<p class="dim">Measuring the data folders…</p>`;
  storage = await api.adminStorage(refresh);
  renderStorage();
}


// ---------------------------------------------------------------- filtered datasets (editors and admins)
const usage = mountFilterUsage(document.getElementById("filter-usage-host"));

document.getElementById("refresh-btn").addEventListener("click", async (e) => {
  e.target.disabled = true;
  try {
    showError(null);
    await Promise.all([isAdmin ? loadStorage(true) : null, usage.reload()]);
  } catch (err) { showError(err); }
  e.target.disabled = false;
});

if (isAdmin) loadStorage().catch(showError);
