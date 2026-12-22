// The editors' view of the disk the filtered datasets take (Processing page): every copy with its size, who made it and when the
// time limit will delete it, the totals per person and per project against their budgets, and Pin / Delete for each copy.
// Backend: GET /api/processing/filter-usage, PATCH /api/processing/filter-copies/{id}, DELETE /api/volumes/{id}.
import { locale, tr } from "./i18n.js";
import { api, escapeHtml, formatBytes } from "./api.js";

const limitText = (used, limit) => (limit == null ? tr("no limit") : tr("{formatBytes} of {formatBytes2}", { formatBytes: formatBytes(used), formatBytes2: formatBytes(limit) }));
const day = (iso) => (iso ? new Date(iso).toLocaleDateString(locale()) : "");

/** @param {HTMLElement} host   @param {() => void} [onChange]  called after a copy was deleted */
export function mountFilterUsage(host, onChange = () => {}) {
  host.innerHTML = `<h2>${tr("Filtered datasets")}</h2><div data-role="body" class="dim">${tr("Loading…")}</div>`;
  const body = host.querySelector('[data-role="body"]');

  async function load() {
    try {
      render(await api.filterUsage());
    } catch (err) {
      body.classList.add("dim");
      body.textContent = err.message || tr("Could not load.");
    }
  }

  const cols = (...widths) => `<colgroup>${widths.map((w) => `<col style="width:${w}">`).join("")}</colgroup>`;

  function render(u) {
    // the person and the project tables have the same three columns at the same widths, so they line up
    const summary = (rows, label) => rows.length ? `<table class="fu-table">${cols("52%", "14%", "34%")}
      <thead><tr><th>${label}</th><th class="num">${tr("Copies")}</th><th>${tr("Uses")}</th></tr></thead><tbody>${rows.map((r) =>
      `<tr><td>${escapeHtml(r.name)}</td><td class="num">${r.count}</td><td class="${r.limit != null && r.used > r.limit ? "over" : ""}">${escapeHtml(limitText(r.used, r.limit))}</td></tr>`).join("")}</tbody></table>` : "";
    body.classList.remove("dim");
    body.innerHTML = `
      <p class="dim">${tr("Filtered datasets take {formatBytes}. Free on the data disk after what queued copies reserved: {formatBytes2} (the server keeps {formatBytes3} free{x}).", { formatBytes: escapeHtml(formatBytes(u.total_used)), formatBytes2: escapeHtml(formatBytes(u.free_data)), formatBytes3: escapeHtml(formatBytes(u.reserve)), x: u.reserved_by_queue ? tr("; queued copies have reserved {size}", { size: escapeHtml(formatBytes(u.reserved_by_queue)) }) : "" })}
        ${u.ttl_days ? tr("Copies made by readers are deleted {ttl_days} days after they were made unless pinned.", { ttl_days: u.ttl_days }) : tr("Copies are kept until somebody deletes them.")}</p>
      ${summary(u.users, tr("Person"))}${summary(u.projects, tr("Project"))}
      ${u.copies.length ? `<table class="fu-table" style="margin-top:1.2em">${cols("30%", "13%", "15%", "10%", "12%", "8%", "12%")}
        <thead><tr><th>${tr("Dataset")}</th><th>${tr("Made by")}</th><th>${tr("Project")}</th><th class="num">${tr("Size")}</th><th>${tr("Made")}</th><th class="ctr" title="${tr("A pinned copy is not deleted by the time limit")}">${tr("Pinned")}</th><th></th></tr></thead><tbody>${u.copies.map((c) => `
        <tr data-id="${c.id}"><td><a href="/viewers/volume.html?id=${c.id}">${escapeHtml(c.title)}</a>
            <div class="dim" style="font-size:0.85em">${escapeHtml(c.filters.join(", "))}${c.level ? tr(" · level {level}", { level: c.level }) : ""}${c.status !== "ready" ? ` \u00b7 ${escapeHtml(c.status)}` : ""}</div></td>
          <td>${escapeHtml(c.created_by_name || "")}</td><td>${escapeHtml(c.project_title || "")}</td><td class="num">${escapeHtml(formatBytes(c.bytes))}</td>
          <td>${escapeHtml(day(c.created_at))}${c.expires_at ? `<div class="dim" style="font-size:0.85em">${tr("expires {day}", { day: escapeHtml(day(c.expires_at)) })}</div>` : ""}</td>
          <td class="ctr"><input type="checkbox" data-pin="${c.id}" ${c.pinned ? "checked" : ""} aria-label="${tr("Pinned: {title}", { title: escapeHtml(c.title) })}"></td>
          <td class="num"><button type="button" data-drop="${c.id}">${tr("Delete")}</button></td></tr>`).join("")}</tbody></table>` : `<p class="dim">${tr("No filtered datasets yet.")}</p>`}`;
  }

  body.addEventListener("change", async (e) => {
    const pin = e.target.closest("[data-pin]");
    if (!pin) return;
    pin.disabled = true;
    try { await api.pinFilterCopy(Number(pin.dataset.pin), pin.checked); } catch (err) { pin.checked = !pin.checked; window.alert(err.message); }
    pin.disabled = false;
    load();
  });
  body.addEventListener("click", async (e) => {
    const drop = e.target.closest("[data-drop]");
    if (!drop) return;
    const row = drop.closest("tr");
    if (!window.confirm(tr("Delete the dataset “{textContent}”? Its files are removed for good.", { textContent: row.querySelector("a").textContent }))) return;
    drop.disabled = true;
    try { await api.deleteVolume(Number(drop.dataset.drop)); onChange(); } catch (err) { window.alert(err.message); }
    load();
  });
  load();
  return { reload: load };
}
