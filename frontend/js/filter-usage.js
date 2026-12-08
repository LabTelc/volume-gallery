// The editors' view of the disk the filtered datasets take (Processing page): every copy with its size, who made it and when the
// time limit will delete it, the totals per person and per project against their budgets, and Pin / Delete for each copy.
// Backend: GET /api/processing/filter-usage, PATCH /api/processing/filter-copies/{id}, DELETE /api/volumes/{id}.
import { api, escapeHtml, formatBytes } from "./api.js";

const limitText = (used, limit) => (limit == null ? "no limit" : `${formatBytes(used)} of ${formatBytes(limit)}`);
const day = (iso) => (iso ? new Date(iso).toLocaleDateString() : "");

/** @param {HTMLElement} host   @param {() => void} [onChange]  called after a copy was deleted */
export function mountFilterUsage(host, onChange = () => {}) {
  host.innerHTML = `<h2>Filtered datasets</h2><div data-role="body" class="dim">Loading\u2026</div>`;
  const body = host.querySelector('[data-role="body"]');

  async function load() {
    try {
      render(await api.filterUsage());
    } catch (err) {
      body.classList.add("dim");
      body.textContent = err.message || "Could not load.";
    }
  }

  const cols = (...widths) => `<colgroup>${widths.map((w) => `<col style="width:${w}">`).join("")}</colgroup>`;

  function render(u) {
    // the person and the project tables have the same three columns at the same widths, so they line up
    const summary = (rows, label) => rows.length ? `<table class="fu-table">${cols("52%", "14%", "34%")}
      <thead><tr><th>${label}</th><th class="num">Copies</th><th>Uses</th></tr></thead><tbody>${rows.map((r) =>
      `<tr><td>${escapeHtml(r.name)}</td><td class="num">${r.count}</td><td class="${r.limit != null && r.used > r.limit ? "over" : ""}">${escapeHtml(limitText(r.used, r.limit))}</td></tr>`).join("")}</tbody></table>` : "";
    body.classList.remove("dim");
    body.innerHTML = `
      <p class="dim">Filtered datasets take ${escapeHtml(formatBytes(u.total_used))}. Free on the data disk after what queued copies reserved:
        ${escapeHtml(formatBytes(u.free_data))} (the server keeps ${escapeHtml(formatBytes(u.reserve))} free${u.reserved_by_queue ? `; queued copies have reserved ${escapeHtml(formatBytes(u.reserved_by_queue))}` : ""}).
        ${u.ttl_days ? `Copies made by readers are deleted ${u.ttl_days} days after they were made unless pinned.` : "Copies are kept until somebody deletes them."}</p>
      ${summary(u.users, "Person")}${summary(u.projects, "Project")}
      ${u.copies.length ? `<table class="fu-table" style="margin-top:1.2em">${cols("30%", "13%", "15%", "10%", "12%", "8%", "12%")}
        <thead><tr><th>Dataset</th><th>Made by</th><th>Project</th><th class="num">Size</th><th>Made</th><th class="ctr" title="A pinned copy is not deleted by the time limit">Pinned</th><th></th></tr></thead><tbody>${u.copies.map((c) => `
        <tr data-id="${c.id}"><td><a href="/viewers/volume.html?id=${c.id}">${escapeHtml(c.title)}</a>
            <div class="dim" style="font-size:0.85em">${escapeHtml(c.filters.join(", "))}${c.level ? ` \u00b7 level ${c.level}` : ""}${c.status !== "ready" ? ` \u00b7 ${escapeHtml(c.status)}` : ""}</div></td>
          <td>${escapeHtml(c.created_by_name || "")}</td><td>${escapeHtml(c.project_title || "")}</td><td class="num">${escapeHtml(formatBytes(c.bytes))}</td>
          <td>${escapeHtml(day(c.created_at))}${c.expires_at ? `<div class="dim" style="font-size:0.85em">expires ${escapeHtml(day(c.expires_at))}</div>` : ""}</td>
          <td class="ctr"><input type="checkbox" data-pin="${c.id}" ${c.pinned ? "checked" : ""} aria-label="Pinned: ${escapeHtml(c.title)}"></td>
          <td class="num"><button type="button" data-drop="${c.id}">Delete</button></td></tr>`).join("")}</tbody></table>` : `<p class="dim">No filtered datasets yet.</p>`}`;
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
    if (!window.confirm(`Delete the dataset \u201c${row.querySelector("a").textContent}\u201d? Its files are removed for good.`)) return;
    drop.disabled = true;
    try { await api.deleteVolume(Number(drop.dataset.drop)); onChange(); } catch (err) { window.alert(err.message); }
    load();
  });
  load();
  return { reload: load };
}
