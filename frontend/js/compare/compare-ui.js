// The entrances to the dual dataset comparison: "Compare with…" (a dialog to pick the second volume of the same project,
// editors only) and the list of a project's or a volume's comparisons with their alignment state. Used by the project
// page, the volume viewer and the Queue page; the comparison itself is viewers/compare.html.
import { api, escapeHtml } from "../api.js";
import { openModal } from "../organize.js";

export const compareUrl = (id, { align = false } = {}) => `/viewers/compare.html?cmp=${encodeURIComponent(id)}${align ? "&align=1" : ""}`;

const STATUS_LABEL = { draft: "not aligned yet", aligned: "aligned" };

/** A short line about the alignment: status, and the fit when there are landmarks. */
export function alignmentSummary(c, fmtLength = (um) => `${Math.abs(um) < 1e-6 ? 0 : +um.toPrecision(3)} µm`) {
  const parts = [STATUS_LABEL[c.status] ?? c.status];
  const n = c.transform?.landmarks?.length ?? 0;
  if (n) parts.push(`${n} landmark pair${n === 1 ? "" : "s"}`);
  if (c.rms != null) parts.push(`RMS ${fmtLength(c.rms)}`);
  if (c.scale != null && Math.abs(c.scale - 1) > 1e-6) parts.push(`scale ${+c.scale.toFixed(4)}`);
  return parts.join(" · ");
}

/** HTML rows of comparisons (titles escaped); buttons carry data-cmp-open / data-cmp-align / data-cmp-drop. */
export function comparisonRows(list, { canEdit = false } = {}) {
  return list.map((c) => `
    <div class="asset-row comparison-row" data-cmp="${c.id}">
      <div class="meta">
        <div class="title">${escapeHtml(c.title)} <span class="status-badge${c.status === "aligned" ? "" : " processing"}">${escapeHtml(STATUS_LABEL[c.status] ?? c.status)}</span></div>
        <div class="slug">A: ${escapeHtml(c.volume_a.title)} · B: ${escapeHtml(c.volume_b.title)}${c.project_title ? ` · ${escapeHtml(c.project_title)}` : ""}</div>
        <div class="dim">${escapeHtml(alignmentSummary(c))}${c.updated_by_name ? ` · last by ${escapeHtml(c.updated_by_name)}` : ""}</div>
      </div>
      <div class="actions">
        <a class="primary" href="${compareUrl(c.id)}">Open</a>
        ${canEdit && c.can_edit ? `<a href="${compareUrl(c.id, { align: true })}">Align</a>
        <button type="button" class="danger" data-cmp-drop="${c.id}">Delete</button>` : ""}
      </div>
    </div>`).join("");
}

/** Wires the Delete buttons of comparisonRows inside `root`; `onChange` runs after one was deleted. */
export function wireComparisonRows(root, list, onChange) {
  root.querySelectorAll("[data-cmp-drop]").forEach((btn) => btn.addEventListener("click", async () => {
    const c = list.find((x) => x.id === Number(btn.dataset.cmpDrop));
    if (!c || !window.confirm(`Delete the comparison “${c.title}” and its alignment? The two volumes stay.`)) return;
    btn.disabled = true;
    try {
      await api.deleteComparison(c.id);
      onChange?.();
    } catch (err) {
      btn.disabled = false;
      window.alert(err.message);
    }
  }));
}

/**
 * "Compare with…": choose volume A (unless given) and volume B among the ready volumes of one project, then make the
 * comparison (or open the one that exists) and go to its Align panel. `volumes`: [{id, title, status}].
 */
export function openComparePicker({ volumes, volumeA = null }) {
  const ready = volumes.filter((v) => v.status === "ready");
  const options = (selected, exclude) => ready.filter((v) => v.id !== exclude)
    .map((v) => `<option value="${v.id}"${v.id === selected ? " selected" : ""}>${escapeHtml(v.title)}</option>`).join("");
  const firstB = ready.find((v) => v.id !== (volumeA?.id ?? ready[0]?.id));
  const { el, close } = openModal(`
    <h2 style="margin-top:0">Compare two datasets</h2>
    <p class="dim" style="margin-top:-0.6em">Two volumes of this project, side by side. Next you align B to A: pick matching
      points in both, or move B by hand.</p>
    ${ready.length < 2 ? `<p class="dim">The project needs at least two ready volumes.</p>` : `
    <label>Volume A (the reference)
      <select id="cmp-a"${volumeA ? " disabled" : ""}>${options(volumeA?.id ?? ready[0].id, null)}</select></label>
    <label style="display:block;margin-top:0.6em">Volume B (aligned to A)
      <select id="cmp-b">${options(firstB?.id, volumeA?.id ?? ready[0].id)}</select></label>
    <label style="display:block;margin-top:0.6em">Title <span class="dim">(optional)</span>
      <input type="text" id="cmp-title" maxlength="200" placeholder="A ↔ B" /></label>`}
    <div class="error-box" id="cmp-error" style="display:none"></div>
    <div class="modal-actions">
      <button type="button" data-act="cancel">Cancel</button>
      <button type="button" class="primary" data-act="go"${ready.length < 2 ? " disabled" : ""}>Compare and align</button>
    </div>`, { className: "compare-modal" });
  const errorBox = el.querySelector("#cmp-error");
  const selA = el.querySelector("#cmp-a"), selB = el.querySelector("#cmp-b");
  el.querySelector('[data-act="cancel"]').addEventListener("click", close);
  selA?.addEventListener("change", () => {
    const a = Number(selA.value);
    const keep = Number(selB.value) !== a ? Number(selB.value) : ready.find((v) => v.id !== a)?.id;
    selB.innerHTML = options(keep, a);
  });
  el.querySelector('[data-act="go"]').addEventListener("click", async (e) => {
    const go = e.currentTarget;
    go.disabled = true;
    errorBox.style.display = "none";
    try {
      const c = await api.createComparison({
        volumeAId: Number(selA.value), volumeBId: Number(selB.value), title: el.querySelector("#cmp-title").value.trim() || null,
      });
      window.location.href = compareUrl(c.id, { align: c.status !== "aligned" });
    } catch (err) {
      errorBox.textContent = err.message;
      errorBox.style.display = "block";
      go.disabled = false;
    }
  });
}

export const COMPARE_ICON = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="1.5" y="2.5" width="5.5" height="11" rx="1"/><rect x="9" y="2.5" width="5.5" height="11" rx="1"/><path d="M8 1v14" stroke-dasharray="1.5 1.5"/></svg>`;

/**
 * The Compare button of a volume's viewer: the comparisons this volume is part of, and (editors) "Compare with
 * another volume…" of its project. `volume`: {id, title, project_id}.
 */
export async function openVolumeComparisons({ volume, isEditor }) {
  const { el, close } = openModal(`
    <h2 style="margin-top:0">Compare</h2>
    <p class="dim" style="margin-top:-0.6em">${escapeHtml(volume.title || "")} next to another volume of its project.</p>
    <div id="cmp-list"><p class="dim">Loading…</p></div>
    <div class="error-box" id="cmp-error" style="display:none"></div>
    <div class="modal-actions">
      <button type="button" data-act="cancel">Close</button>
      ${isEditor ? `<button type="button" class="primary" data-act="new" disabled>Compare with another volume…</button>` : ""}
    </div>`, { className: "compare-modal" });
  el.querySelector('[data-act="cancel"]').addEventListener("click", close);
  const box = el.querySelector("#cmp-list");
  const fail = (message) => { const e = el.querySelector("#cmp-error"); e.textContent = message; e.style.display = "block"; };
  const load = async () => {
    try {
      const list = await api.listComparisons({ volumeId: volume.id });
      box.innerHTML = list.length ? comparisonRows(list, { canEdit: isEditor })
        : `<p class="dim">This volume is not part of a comparison yet.${isEditor ? "" : " An editor can make one."}</p>`;
      wireComparisonRows(box, list, load);
    } catch (err) {
      box.innerHTML = "";
      fail(err.message);
    }
  };
  await load();
  const newBtn = el.querySelector('[data-act="new"]');
  if (!newBtn || volume.project_id == null) return;
  try {
    const project = await api.getProject(volume.project_id);
    const volumes = (project.datasets || []).filter((d) => d.type === "volume");
    newBtn.disabled = volumes.filter((v) => v.status === "ready").length < 2;
    if (newBtn.disabled) newBtn.title = "The project has no other ready volume";
    newBtn.addEventListener("click", () => { close(); openComparePicker({ volumes, volumeA: volume }); });
  } catch (err) {
    fail(err.message);
  }
}
