// The page script of audit.html (it was an inline <script type="module"> there). Bundled by webpack.config.js.
import { locale, tr } from "../js/i18n.js";
import { api, requireLogin, getRole, getUsername, renderShell, wireLogout, escapeHtml } from "../js/api.js";

await requireLogin();
const role = getRole();
if (role !== "admin") window.location.href = "/index.html";

document.getElementById("shell").innerHTML = `
  ${renderShell("audit", role, getUsername())}
  <main>
    <div class="toolbar">
      <h1>${tr("Audit log")}</h1>
      <button type="button" id="export-btn" title="${tr("Download the rows that are loaded as a CSV file")}">${tr("Export CSV")}</button>
    </div>
    <p class="sub">${tr("Who did what, newest first: sign-ins, accounts and passwords, uploads and deletions, access grants and share links. Viewing is not logged.")}</p>
    <div id="error" style="display:none" class="error-box"></div>
    <form class="filters" id="filters">
      <select id="f-action" aria-label="${tr("Kind of event")}">
        <option value="">${tr("All events")}</option>
        <option value="auth.">${tr("Sign-ins")}</option>
        <option value="auth.login_failed">${tr("Failed sign-ins")}</option>
        <option value="auth.login_blocked">${tr("Refused sign-ins")}</option>
        <option value="user.">${tr("Accounts and passwords")}</option>
        <option value="volume.">${tr("Volumes")}</option>
        <option value="attachment.">${tr("Attachments")}</option>
        <option value="report.">${tr("Reports")}</option>
        <option value="task.">${tr("Processing tasks")}</option>
        <option value="mesh.">${tr("Meshes")}</option>
        <option value="pointcloud.">${tr("Point clouds")}</option>
        <option value="access.">${tr("Access grants")}</option>
        <option value="share.">${tr("Share links")}</option>
      </select>
      <input type="search" id="f-actor" placeholder="${tr("Done by (user)")}" aria-label="${tr("Done by")}" />
      <input type="search" id="f-target" placeholder="${tr("Done to (name, slug, code)")}" aria-label="${tr("Done to")}" />
      <input type="search" id="f-ip" placeholder="${tr("Address")}" aria-label="${tr("Address")}" />
      <button type="submit" class="primary">${tr("Filter")}</button>
    </form>
    <table class="responsive">
      <thead><tr><th>${tr("When")}</th><th>${tr("Who")}</th><th>${tr("What")}</th><th>${tr("To##whom or what an event is about")}</th><th>${tr("Address")}</th></tr></thead>
      <tbody id="rows"></tbody>
    </table>
    <p id="empty" class="dim" hidden>${tr("Nothing recorded for this filter.")}</p>
    <div class="more"><button type="button" id="more-btn" hidden>${tr("Load older events")}</button></div>
  </main>
`;
wireLogout();

const LABELS = {
  "auth.login": tr("signed in"),
  "auth.login_failed": tr("failed sign-in"),
  "auth.login_blocked": tr("sign-in refused (too many failures)"),
  "auth.logout": tr("signed out"),
  "user.create": tr("created user"),
  "user.password_link": tr("made a password link for"),
  "user.password_set": tr("set password of"),
  "user.update": tr("changed user"),
  "user.delete": tr("deleted user"),
  "volume.create": tr("uploaded volume"),
  "volume.delete": tr("deleted volume"),
  "volume.expire": tr("deleted (time limit) the filtered copy"),
  "volume.pin": tr("pinned or unpinned the filtered copy"),
  "attachment.add": tr("attached a file to"),
  "attachment.delete": tr("removed an attachment of"),
  "report.update": tr("edited the report of"),
  "report.image.add": tr("added a report image to"),
  "task.create": tr("asked for a task on"),
  "task.delete": tr("deleted a task of"),
  "comparison.create": tr("made a comparison with"),
  "comparison.update": tr("aligned or renamed a comparison with"),
  "comparison.delete": tr("deleted a comparison with"),
  "comparison.register": tr("started a registration of a comparison with"),
  "mesh.create": tr("uploaded mesh"),
  "mesh.delete": tr("deleted mesh"),
  "pointcloud.create": tr("uploaded point cloud"),
  "pointcloud.delete": tr("deleted point cloud"),
  "project.create": tr("created project"),
  "project.update": tr("changed project"),
  "project.delete": tr("deleted project"),
  "region.create": tr("added a region to"),
  "region.update": tr("changed a region of"),
  "region.delete": tr("deleted a region of"),
  "access.grant": tr("gave access to"),
  "access.process": tr("allowed or forbade filtered copies in the project"),
  "access.revoke": tr("removed access to"),
  "share.create": tr("created share link"),
  "share.delete": tr("deleted share link"),
  "share.revoke": tr("disabled share link (its bookmark or path was deleted)"),
};

// What kind of thing an event is about; one not listed here is shown as the server names it.
const KINDS = {
  volume: tr("volume"), mesh: tr("mesh"), pointcloud: tr("point cloud"), project: tr("project"), share: tr("share link"),
};

let events = [];
let next = null;
const body = document.getElementById("rows");

// "role: reader -> editor", "disabled: false -> true", "user: alice" ...
function detailText(e) {
  return Object.entries(e.detail || {})
    .map(([k, v]) => (Array.isArray(v) ? `${k}: ${v.join(" \u2192 ")}` : `${k}: ${v}`))
    .join(", ");
}

function rowHtml(e) {
  const bad = e.action === "auth.login_failed" || e.action === "auth.login_blocked";
  const when = new Date(e.at);
  const target = e.target_name ? escapeHtml(e.target_name) : "";
  return `<tr>
    <td class="when" title="${escapeHtml(when.toISOString())}">${escapeHtml(when.toLocaleString(locale()))}</td>
    <td>${e.actor_name ? escapeHtml(e.actor_name) : '<span class="dim">\u2014</span>'}</td>
    <td><span class="act${bad ? " bad" : ""}">${escapeHtml(LABELS[e.action] || e.action)}</span>
        <div class="detail">${escapeHtml(detailText(e))}</div></td>
    <td>${target}${e.target_type && e.target_type !== "user" ? ` <span class="dim">(${escapeHtml(KINDS[e.target_type] || e.target_type)})</span>` : ""}</td>
    <td class="ip">${escapeHtml(e.ip || "")}</td>
  </tr>`;
}

function filters() {
  return {
    action: document.getElementById("f-action").value,
    actor: document.getElementById("f-actor").value,
    target: document.getElementById("f-target").value,
    ip: document.getElementById("f-ip").value,
  };
}

async function load(more = false) {
  const err = document.getElementById("error");
  err.style.display = "none";
  try {
    const page = await api.adminAudit({ ...filters(), before: more ? next : null });
    events = more ? events.concat(page.events) : page.events;
    next = page.next_before;
  } catch (e) {
    err.textContent = e.message;
    err.style.display = "block";
    return;
  }
  body.innerHTML = events.map(rowHtml).join("");
  document.getElementById("empty").hidden = events.length > 0;
  document.getElementById("more-btn").hidden = !next;
}

document.getElementById("filters").addEventListener("submit", (e) => { e.preventDefault(); load(false); });
document.getElementById("f-action").addEventListener("change", () => load(false));
document.getElementById("more-btn").addEventListener("click", () => load(true));

document.getElementById("export-btn").addEventListener("click", () => {
  const cell = (v) => `"${String(v ?? "").replace(/"/g, '""').replace(/^([=+\-@])/, "'$1")}"`; // (no formulas in a spreadsheet)
  const lines = [["time (UTC)", "user", "action", "target type", "target", "details", "address"].map(cell).join(",")];
  for (const e of events) lines.push([e.at, e.actor_name, e.action, e.target_type, e.target_name, detailText(e), e.ip].map(cell).join(","));
  const url = URL.createObjectURL(new Blob([lines.join("\r\n")], { type: "text/csv" }));
  const a = Object.assign(document.createElement("a"), { href: url, download: "audit-log.csv" });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

load();
