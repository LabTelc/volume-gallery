// The page script of shares.html (it was an inline <script type="module"> there). Bundled by webpack.config.js.
import { locale, tm, tn, tr } from "../js/i18n.js";
import { api, requireLogin, getRole, getUsername, renderShell, wireLogout, escapeHtml } from "../js/api.js";

await requireLogin();
const role = getRole();
if (role !== "admin") window.location.href = "/index.html";
if (location.hash === "#storage") window.location.replace("/storage.html"); // (Storage was a tab of this page)

document.getElementById("shell").innerHTML = `
  ${renderShell("shares", role, getUsername())}
  <main>
    <div class="toolbar">
      <h1>${tr("Shares")}</h1>
      <button type="button" id="refresh-btn" title="${tr("Load the numbers again")}">${tr("Refresh")}</button>
    </div>
    <div id="error" style="display:none" class="error-box"></div>
    <section id="links-panel">
      <div class="stats" id="link-stats"></div>
      <div class="filters">
        <input type="search" id="q" placeholder="${tr("Search code, asset, creator…")}" aria-label="${tr("Search")}" />
        <select id="f-state" aria-label="${tr("State")}">
          <option value="">${tr("All states")}</option><option value="active">${tr("Active")}</option>
          <option value="expired">${tr("Expired")}</option><option value="revoked">${tr("Revoked")}</option>
        </select>
        <select id="f-type" aria-label="${tr("Asset type")}">
          <option value="">${tr("All assets")}</option><option value="project">${tr("Projects")}</option><option value="volume">${tr("Volumes")}</option>
          <option value="mesh">${tr("Meshes")}</option><option value="pointcloud">${tr("Point clouds")}</option>
        </select>
        <select id="f-sort" aria-label="${tr("Sort")}">
          <option value="newest">${tr("Newest first")}</option><option value="views">${tr("Most views")}</option>
          <option value="last">${tr("Last viewed")}</option><option value="expiry">${tr("Expiring soonest")}</option>
          <option value="size">${tr("Largest asset")}</option>
        </select>
      </div>
      <table class="responsive">
        <thead><tr><th>${tr("Link")}</th><th>${tr("Asset")}</th><th>${tr("Access")}</th><th>${tr("Views")}</th><th>${tr("Created")}</th><th></th></tr></thead>
        <tbody id="links-body"><tr><td colspan="6" class="dim">${tr("Loading…")}</td></tr></tbody>
      </table>
      <p class="sub" id="links-foot"></p>
    </section>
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
function left(sec) {
  if (sec == null) return "";
  if (sec < 90) return tr("under a minute");
  if (sec < 5400) return tr("{x} min", { x: Math.round(sec / 60) });
  if (sec < 172800) return `${Math.round(sec / 3600)} h`;
  return `${Math.round(sec / 86400)} d`;
}
const when = (iso) => new Date(iso).toLocaleString(locale());
function ago(iso) {
  if (!iso) return "never";
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 90) return tr("just now");
  if (s < 5400) return tr("{x} min ago", { x: Math.round(s / 60) });
  if (s < 129600) return tr("{x} h ago", { x: Math.round(s / 3600) });
  if (s < 86400 * 60) return tr("{x} d ago", { x: Math.round(s / 86400) });
  return new Date(iso).toLocaleDateString(locale());
}
const TYPE_LABEL = { project: tr("Project"), volume: tr("Volume"), mesh: tr("Mesh"), pointcloud: tr("Point cloud") };
const manageHref = (type, id) => `/manage.html?kind=${encodeURIComponent(type)}&id=${encodeURIComponent(id)}`;

function spark(daily) {
  const max = Math.max(1, ...daily);
  const w = 4, gap = 1, h = 18;
  const bars = daily.map((n, i) => {
    const bh = n ? Math.max(2, Math.round((n / max) * h)) : 1;
    return `<rect x="${i * (w + gap)}" y="${h - bh}" width="${w}" height="${bh}" opacity="${n ? 1 : 0.3}"><title>${tn(n, "{n} view", "{n} views")}</title></rect>`;
  }).join("");
  return `<svg class="spark" width="${daily.length * (w + gap)}" height="${h}" role="img" aria-label="${tr("Views per day, last {n} days", { n: daily.length })}">${bars}</svg>`;
}

function showError(err) {
  const box = document.getElementById("error");
  box.textContent = err ? (err.message || String(err)) : "";
  box.style.display = err ? "block" : "none";
}

// ---------------------------------------------------------------- share links
let overview = null;

function renderStats() {
  const s = overview.summary;
  document.getElementById("link-stats").innerHTML = `
    <div class="stat"><div class="l">${tr("Links")}</div><div class="n">${s.total}</div>
      <div class="d"><span class="okc">${tr("{active} active", { active: s.active })}</span> · ${tr("{expired} expired · {revoked} revoked", { expired: s.expired, revoked: s.revoked })}${s.never_expire ? tr(" · {never_expire} never expire", { never_expire: s.never_expire }) : ""}</div></div>
    <div class="stat"><div class="l">${tr("Views")}</div><div class="n">${s.views_total}</div>
      <div class="d">${tr("{views_24h} in 24 h · {views_7d} in 7 d · {views_30d} in 30 d", { views_24h: s.views_24h, views_7d: s.views_7d, views_30d: s.views_30d })}</div></div>
    <div class="stat"><div class="l">${tr("Assets shared")}</div><div class="n">${s.assets_shared}</div>
      <div class="d">${tr("{bytes} on disk", { bytes: bytes(s.bytes_shared) })}${s.orphaned ? ` · <span class="warn">${tn(s.orphaned, "{n} link to deleted assets", "{n} links to deleted assets")}</span>` : ""}</div></div>`;
}

function matches(x, q) {
  if (!q) return true;
  const hay = [x.code, x.asset.title, x.asset.slug, x.created_by_name, x.asset.created_by_name, x.view_query, ...x.related.map((r) => r.title)]
    .filter(Boolean).join(" ").toLowerCase();
  return q.toLowerCase().split(/\s+/).every((w) => hay.includes(w));
}
const SORTS = {
  newest: (a, b) => b.created_at.localeCompare(a.created_at),
  views: (a, b) => b.stats.views_total - a.stats.views_total,
  last: (a, b) => (b.stats.last_viewed_at || "").localeCompare(a.stats.last_viewed_at || ""),
  expiry: (a, b) => (a.state === "active" ? (a.seconds_left ?? Infinity) : Infinity + 1) - (b.state === "active" ? (b.seconds_left ?? Infinity) : Infinity + 1) || 0,
  size: (a, b) => (b.asset.bytes ?? -1) - (a.asset.bytes ?? -1),
};

function assetCell(x) {
  const a = x.asset;
  if (!a.exists) return `<span class="pill">${esc(TYPE_LABEL[a.type] || a.type)}</span> <span class="warn">${tr("asset deleted")}</span><div class="sub mono">${tr("id {id}", { id: a.id })}</div>`;
  const related = x.related.map((r) =>
    `<div>+ ${esc(TYPE_LABEL[r.type] || r.type)} <a href="${manageHref(r.type, r.id)}">${esc(r.title)}</a> · ${bytes(r.bytes)}</div>`).join("");
  const extras = [];
  if (x.paths_count) extras.push(tn(x.paths_count, "{n} saved path", "{n} saved paths"));
  if (x.bookmarks_count) extras.push(tn(x.bookmarks_count, "{n} bookmark", "{n} bookmarks"));
  if (x.sibling_links) extras.push(tn(x.sibling_links, "{n} other link to it", "{n} other links to it"));
  return `<span class="pill">${esc(TYPE_LABEL[a.type] || a.type)}</span>
    <a href="${manageHref(a.type, a.id)}">${esc(a.title)}</a>
    <div class="sub"><span class="mono">${esc(a.slug)}</span> · ${tr("{tm}{x} · {bytes} on disk", { tm: esc(tm(a.status)), x: a.status !== "ready" ? " ⚠" : "", bytes: bytes(a.bytes) })}${a.created_by_name ? tr(" · by {created_by_name}", { created_by_name: esc(a.created_by_name) }) : ""}</div>
    ${related ? `<div class="related">${related}</div>` : ""}
    ${extras.length ? `<div class="related">${esc(extras.join(" · "))}</div>` : ""}`;
}

function accessCell(x) {
  const color = x.state === "active" ? "var(--ok)" : x.state === "revoked" ? "var(--danger)" : "var(--text-dim)";
  const expiry = x.never_expires ? tr("never expires")
    : x.state === "active" ? `<span title="${esc(when(x.expires_at))}">${tr("ends in {left}", { left: left(x.seconds_left) })}</span>`
    : `<span title="${esc(when(x.expires_at))}">${x.state === "expired" ? "ended " + ago(x.expires_at) : esc(when(x.expires_at))}</span>`;
  const flags = [];
  if (x.can_download) flags.push(tr("download allowed"));
  if (x.min_lod != null) flags.push(tr("lower resolution only (LOD {min_lod}+)", { min_lod: x.min_lod }));
  return `<span class="pill" style="color:${color};border-color:${color}">${esc(x.state)}</span>
    <div class="sub">${expiry}</div>
    ${flags.length ? `<div class="sub">${esc(flags.join(" · "))}</div>` : ""}
    ${x.view_query ? `<div class="sub">${tr("opens with")} <span class="mono clip" title="${esc(x.view_query)}">${esc(x.view_query)}</span></div>` : ""}`;
}

function viewsCell(x) {
  const st = x.stats;
  return `<strong class="mono">${st.views_total}</strong>
    <div class="sub">${st.views_24h} · ${st.views_7d} · ${st.views_30d} <span title="${tr("views in the last 24 hours · 7 days · 30 days")}">(24 h · 7 d · 30 d)</span></div>
    ${spark(st.daily)}
    <div class="sub">${tr("last viewed {ago}", { ago: esc(ago(st.last_viewed_at)) })}</div>`;
}

function renderLinks() {
  const q = document.getElementById("q").value.trim();
  const fs = document.getElementById("f-state").value;
  const ft = document.getElementById("f-type").value;
  const sort = SORTS[document.getElementById("f-sort").value] || SORTS.newest;
  const rows = overview.shares
    .filter((x) => (!fs || x.state === fs) && (!ft || x.asset.type === ft) && matches(x, q))
    .sort(sort);
  document.getElementById("links-body").innerHTML = rows.map((x) => `
    <tr>
      <td><a class="mono" href="${esc(x.url)}" target="_blank" rel="noopener">${esc(x.code)}</a></td>
      <td>${assetCell(x)}</td>
      <td>${accessCell(x)}</td>
      <td>${viewsCell(x)}</td>
      <td><span title="${esc(when(x.created_at))}">${esc(ago(x.created_at))}</span><div class="sub">${x.created_by_name ? "by " + esc(x.created_by_name) : tr("creator removed")}</div></td>
      <td class="row-actions">
        <button type="button" data-copy="${esc(x.url)}">${tr("Copy URL")}</button>
        <button type="button" class="danger" data-del="${x.id}" data-code="${esc(x.code)}">${tr("Delete")}</button>
      </td>
    </tr>`).join("") || `<tr><td colspan="6" class="dim">${overview.shares.length ? tr("No link matches the filters.") : tr("No share links yet.")}</td></tr>`;
  document.getElementById("links-foot").textContent =
    tr("Showing {shown} of {total}. Per-day numbers come from a view log that starts when this page was introduced; the all-time count includes earlier views.", { shown: rows.length, total: overview.shares.length });
}

async function loadLinks() {
  overview = await api.adminShares();
  renderStats();
  renderLinks();
}

document.getElementById("links-body").addEventListener("click", async (e) => {
  const copy = e.target.closest("[data-copy]");
  if (copy) {
    try { await navigator.clipboard.writeText(copy.dataset.copy); copy.textContent = tr("Copied!"); }
    catch { copy.textContent = tr("Copy failed"); }
    setTimeout(() => (copy.textContent = tr("Copy URL")), 1500);
    return;
  }
  const del = e.target.closest("[data-del]");
  if (del) {
    if (!confirm(tr("Delete the share link “{code}”? Anyone using it loses access. This cannot be undone.", { code: del.dataset.code }))) return;
    try { await api.deleteShare(del.dataset.del); showError(null); await loadLinks(); } catch (err) { showError(err); }
  }
});
for (const id of ["q", "f-state", "f-type", "f-sort"]) {
  document.getElementById(id).addEventListener(id === "q" ? "input" : "change", () => overview && renderLinks());
}

// ---------------------------------------------------------------- refresh
document.getElementById("refresh-btn").addEventListener("click", async (e) => {
  e.target.disabled = true;
  try {
    showError(null);
    await loadLinks();
  } catch (err) { showError(err); }
  e.target.disabled = false;
});

loadLinks().catch(showError);
