// The measurements' and notes' part of the Measure & regions panel (measure-panel.js: its tool bar, then these lists with
// the Regions panel's between them), and the CSS the measuring tools share. The measurements live in SliceState; this
// only shows them. Rows look like the regions' (eye, mark, name and value, actions).

import { tn, tr } from "../i18n.js";
import { deltas, formatLength, measureLabel, measuresCsv, MAX_MEASURES } from "./measure.js";
import { pathLength, pointsOf } from "./measure-kinds.js";
import { MAX_ROIS, MAX_ROI_DEPTH, roiCsv, roiIndex } from "./roi.js";
import { sliceRegionStats, statsSummary, statsTable } from "./stats-catalogue.js";
import { MAX_NOTES, NOTE_MAX_LENGTH, notesCsv } from "./notes.js";

const STYLE = `
.slice-pane[data-measuring="1"], .slice-pane[data-drawing="1"] { cursor: crosshair; }
.slice-pane [data-act="measure"][aria-pressed="true"], .slice-tools [data-tool="measure"][aria-pressed="true"] { background: var(--accent, #47e0c6); color: #000; }
.measure-hint { opacity: .75; font-size: .8em; line-height: 1.5; padding: 2px 0 6px; }
.measure-status { opacity: .75; font-size: .8em; padding: 0 0 4px; min-height: 1.2em; }
.measure-list { display: flex; flex-direction: column; gap: 2px; margin: 4px 0; }
.measure-row { display: flex; align-items: center; gap: 4px; padding: 1px 2px; border: 1px solid transparent; border-radius: var(--radius, 4px); }
.measure-row:hover { background: var(--panel-raised, rgba(255,255,255,.04)); }
.measure-mark { width: 12px; flex: none; text-align: center; opacity: .75; font-size: .9em; }
.measure-row .measure-name { font-weight: 600; }
.measure-row.sel { border-color: #ffd84a; }
.measure-row button { background: none; border: 0; color: inherit; cursor: pointer; padding: 4px 6px; font: inherit; }
.measure-row button:hover { background: var(--panel-raised, #222); }
.measure-row .measure-main { flex: 1; text-align: left; min-width: 0; display: flex; flex-direction: column; }
.measure-d { font-family: var(--mono, ui-monospace, monospace); }
.measure-sub { opacity: .65; font-size: .78em; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.measure-empty { opacity: .6; font-size: .85em; padding: 4px 2px; }
.measure-head { font-size: .72em; letter-spacing: .06em; text-transform: uppercase; opacity: .6; padding: 8px 0 2px; }
.measure-actions { display: flex; gap: 4px; padding: 2px 0 4px; }
.measure-actions[hidden] { display: none; }
.measure-row.roi, .measure-row.note { flex-wrap: wrap; }
.measure-row.roi.sel, .measure-row.note.sel { border-color: #ffd84a; }
.roi-stats { margin: 0; flex-basis: 100%; display: grid; grid-template-columns: auto 1fr; gap: 1px 10px; padding: 2px 8px 6px; font-size: .8em; }
.roi-stats dt { opacity: .6; } .roi-stats dd { margin: 0; font-family: var(--mono, ui-monospace, monospace); }
.roi-msg { flex-basis: 100%; padding: 2px 8px 6px; font-size: .8em; opacity: .75; }
.roi-msg.err { color: #ff8a80; opacity: 1; }
.roi-depth { flex-basis: 100%; display: flex; align-items: center; gap: 6px; padding: 0 8px 6px; font-size: .8em; }
.roi-depth input { width: 4.5em; background: var(--panel-raised, #222); color: inherit; border: 1px solid var(--line, #333); border-radius: var(--radius, 4px); padding: 2px 4px; font: inherit; }
.measure-row.note input[type="text"] { flex: 1; min-width: 0; background: transparent; color: inherit; border: 0; padding: 4px 6px; font: inherit; }
.measure-row.note input[type="text"]:focus { outline: 1px solid #7ac7ff; }
.measure-row button.measure-eye { display: flex; align-items: center; opacity: .75; }
.measure-row button.measure-eye:hover { opacity: 1; }
.measure-row.is-hidden { border-style: dashed; }
.measure-row.is-hidden .measure-main, .measure-row.is-hidden input[type="text"], .measure-row.is-hidden .roi-stats { opacity: .45; }
`;

export { EYE_OPEN, EYE_SHUT };

export function ensureMeasureStyles() {
  if (typeof document === "undefined" || document.getElementById("measure-style")) return;
  const st = document.createElement("style");
  st.id = "measure-style";
  st.textContent = STYLE;
  document.head.append(st);
}

const esc = (t) => String(t ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");


// The eye in a row of the list: shows or hides that one measurement, region or note in the panes and the 3D view
const EYE_OPEN = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>`;
const EYE_TITLE = { // [shown, hidden]
  measurement: [tr("Hide this measurement in the slice panes and the 3D view"), tr("Show this measurement in the slice panes and the 3D view")],
  region: [tr("Hide this region in the slice panes and the 3D view"), tr("Show this region in the slice panes and the 3D view")],
  note: [tr("Hide this note in the slice panes and the 3D view"), tr("Show this note in the slice panes and the 3D view")],
};
const EYE_SHUT = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M17.9 17.9A10.4 10.4 0 0 1 12 19c-6.4 0-10-7-10-7a18.4 18.4 0 0 1 5.1-5.9M9.9 5.2A9.6 9.6 0 0 1 12 5c6.4 0 10 7 10 7a18.5 18.5 0 0 1-2.2 3.2M14.1 14.1a3 3 0 1 1-4.2-4.2M2 2l20 20"/></svg>`;
const MARKS = { line: "\u2194", angle: "\u2220", path: "\u223f" };   // (a distance, an angle, a path: the mark before the name)
const eyeButton = (item, what) => `<button type="button" class="measure-eye" data-act="vis" aria-pressed="${item.hidden ? "false" : "true"}"
  title="${EYE_TITLE[what][item.hidden ? 1 : 0]}" aria-label="${item.hidden ? tr("Show") : tr("Hide")}">${item.hidden ? EYE_SHUT : EYE_OPEN}</button>`;
const hiddenClass = (item) => (item.hidden ? " is-hidden" : "");

const toggleRow = (role, label, checked, title) => `
  <label class="ctl-toggle-row" title="${esc(title)}">
    <span class="ctl-row-label ctl-toggle-label">${label}</span>
    <input type="checkbox" class="ctl-toggle-input" data-role="${role}" ${checked ? "checked" : ""}>
    <span class="ctl-toggle-track"></span>
  </label>`;

/** What each measuring tool's clicks do (the panel's hint line). */
export const MEASURE_HINTS = {
  line: tr("Click two points to measure between them. In a slice pane click (or press, drag and release); in the 3D view click — dragging still rotates."),
  angle: tr("Click a point on the first arm, then the vertex, then a point on the second arm. The angle is measured in physical units."),
  path: tr("Click points along the path. End it by clicking its last point again, pressing Enter or Finish. Esc cancels, Backspace takes back a point."),
  rect: tr("Drag out a rectangle in a slice pane (a pane on one of the volume's own axes): a slice region kept in this viewer."),
  ellipse: tr("Drag out an ellipse (the one inside the rectangle you drag) in a slice pane: a slice region kept in this viewer."),
  polygon: tr("Click the corners in a slice pane. Close it by clicking the first corner, pressing Enter or Finish. Esc cancels, Backspace takes back a corner."),
  note: tr("Click a slice pane or the 3D view to pin a note there, then type its text in the list below. Notes are kept with saved views and links."),
};
export const MEASURE_COMMON_HINT = tr("Drag a point to move it, Delete removes the selected one, M turns the ruler on and off.");

/**
 * The lists of the Measure & regions panel, drawn into `root`: Measurements, then `regionsSlot` (where the panel mounts the
 * regions), the slice regions kept in this viewer, Notes, and the footer (3D points, CSV, Clear all).
 * @param {HTMLElement} root
 * @param {{views: import("./slice-views.js").SliceViews, canSaveRegions?: boolean, importRois?: (rois: object[]) => void}} o
 *   canSaveRegions: slice regions are saved with the volume (the Regions part): those a link or saved view brought (roi=)
 *   are listed with "Save as regions" (importRois); otherwise (a share-link guest, the desktop viewer) slice regions are
 *   drawn and kept here, in the viewer, as before
 * @returns {{unmount: () => void, regionsSlot: HTMLElement}}
 */
export function mountMeasureLists(root, { views, canSaveRegions = false, importRois = null }) {
  ensureMeasureStyles();
  const st = views.state;
  const section = document.createElement("div");
  section.className = "measure-lists";
  const count = (role) => `<span class="mr-count" data-role="${role}">0</span>`;
  section.innerHTML = `
      <div class="measure-actions" data-role="pending-row" hidden>
        <button type="button" class="ctl-mini-btn" data-role="finish">${tr("Finish")}</button>
        <button type="button" class="ctl-mini-btn" data-role="undo-point">${tr("Undo point")}</button>
        <button type="button" class="ctl-mini-btn" data-role="cancel-pending">${tr("Cancel")}</button>
      </div>
      <section class="mr-section">
        <div class="mr-head"><span class="mr-title">${tr("Measurements")}</span>${count("count-measures")}
          <span class="mr-head-actions" title="${canSaveRegions ? tr("The measurements and notes as CSV, with the column names of the regions' CSV") : tr("The measurements, slice regions and notes as CSV, with the column names of the regions' CSV")}">
            <button type="button" class="ctl-mini-btn" data-role="measure-copy">${tr("Copy CSV")}</button>
            <button type="button" class="ctl-mini-btn" data-role="measure-csv">${tr("Download CSV")}</button></span></div>
        <div class="measure-list" data-role="measure-list"></div>
      </section>
      <section class="mr-section" data-role="regions-slot"></section>
      <section class="mr-section" data-role="sec-rois">
        <div class="mr-head" title="${canSaveRegions ? tr("Slice regions that came with a link or saved view: kept in this viewer only until they are saved") : tr("Regions drawn on one slice (with a thickness in slices), kept in this viewer: with the link and saved views")}">
          <span class="mr-title">${canSaveRegions ? tr("Slice regions from the link") : tr("Slice regions")}</span>${count("count-rois")}
          ${canSaveRegions ? `<span class="mr-head-actions"><button type="button" class="ctl-mini-btn" data-role="roi-save-btn" title="${tr("Save them with the volume as regions: shared, with their statistics. One saved before is not saved twice")}">${tr("Save as regions")}</button></span>` : ""}</div>
        <div class="measure-list" data-role="roi-list"></div>
      </section>
      <section class="mr-section">
        <div class="mr-head"><span class="mr-title">${tr("Notes")}</span>${count("count-notes")}
          <label class="mr-head-actions mr-inline-toggle" title="${tr("Show the pinned notes in the slice panes and the 3D view")}">
            <span class="ctl-toggle-label">${tr("Show")}</span>
            <input type="checkbox" class="ctl-toggle-input" data-role="notes-show" ${st.showNotes ? "checked" : ""}>
            <span class="ctl-toggle-track"></span></label></div>
        <div class="measure-list" data-role="note-list"></div>
      </section>
      <section class="mr-section mr-foot">
        <label class="mr-foot-row" data-only3d title="${tr("Where a click in the 3D view lands: on the surface of what is shown (approximate, accuracy shown) or on the three slice planes (exact)")}">
          <span class="ctl-row-label">${tr("3D points")}</span>
          <select class="ctl-select-input" data-role="pick3d">
            <option value="surface">${tr("On the volume (approximate)")}</option>
            <option value="planes">${tr("On the slice planes (exact)")}</option>
          </select>
          <button type="button" class="ctl-mini-btn danger" data-role="measure-clear" title="${canSaveRegions ? tr("Delete every measurement and note of this viewer (the saved regions stay)") : tr("Delete every measurement, slice region and note of this viewer (the saved regions stay)")}">${tr("Clear all")}</button>
        </label>
        <div class="measure-status" data-role="measure-status"></div>
      </section>`;
  root.append(section);
  const $ = (role) => section.querySelector(`[data-role="${role}"]`);

  const unit = () => st.unit ?? "micrometer";
  const iso = { x: 1, y: 1, z: 1 };

  // A list is drawn again when its data changes, but not while a field in it is being typed in (the field would lose the
  // focus): it is drawn when the field is left.
  const lists = new Map();
  function paint(role, draw, { force = false } = {}) {
    const box = $(role);
    const typing = box.contains(document.activeElement) && document.activeElement.tagName === "INPUT";
    if (typing && !force) { lists.set(role, draw); return; }
    lists.delete(role);
    draw(box);
  }
  section.addEventListener("focusout", () => setTimeout(() => { for (const [role, draw] of [...lists]) paint(role, draw); }, 0));

  function drawMeasures(box) {
    const rows = st.measures.map((m) => {
      const pts = pointsOf(m);
      const d = deltas(pts[0], pts[pts.length - 1], st.spacing);
      const tip = m.kind === "angle" ? tr("Angle at the middle point") : tr("Δx {formatLength}, Δy {formatLength2}, Δz {formatLength3}", { formatLength: formatLength(Math.abs(d.x), unit()), formatLength2: formatLength(Math.abs(d.y), unit()), formatLength3: formatLength(Math.abs(d.z), unit()) });
      const acc = m.acc ? tr(" · ±{x} voxels", { x: +m.acc.toPrecision(2) }) : "";
      const sub = m.kind === "angle" ? tr("at the middle point") : m.kind === "path" ? `${tn(pts.length - 1, "{n} segment", "{n} segments")} · ${+pathLength(pts, iso).toPrecision(4)} ${tr("voxels")}${acc}` : `${+pathLength(pts, iso).toPrecision(4)} ${tr("voxels")}${acc}`;
      return `<div class="measure-row ${m.id === st.measureSel ? "sel" : ""}${hiddenClass(m)}" data-id="${m.id}">
        ${eyeButton(m, "measurement")}<span class="measure-mark" aria-hidden="true">${MARKS[m.kind] ?? ""}</span>
        <button type="button" class="measure-main" data-act="select" title="${esc(tip)}"><span class="measure-name">${esc(m.name)}</span><span class="measure-sub"><span class="measure-d">${esc(measureLabel(m, st.spacing, unit()))}</span> · ${esc(sub)}</span></button>
        <button type="button" data-act="goto" title="${m.kind === "angle" ? tr("Move the slice cursor to the vertex") : tr("Move the slice cursor to the first point")}">⌖</button>
        <button type="button" data-act="del" title="${tr("Delete this measurement")}">✕</button></div>`;
    });
    box.innerHTML = rows.join("") || `<div class="measure-empty">${tr("None yet.")}</div>`;
  }

  function statsBlock(r) {
    const e = st.roiStats.get(r.id);
    if (!e) return `<div class="roi-msg">${tr("Measuring…")}</div>`;
    if (e.busy) return `<div class="roi-msg">${tr("Measuring… {done} of {total} slices", { done: e.done ?? 0, total: e.total ?? r.thickness })}</div>`;
    if (e.error) return `<div class="roi-msg err">${esc(e.error)}</div>`;
    // (the catalogue's table, as the Regions panel's: count, size, values, then the shape's outline)
    const s = sliceRegionStats(e.stats, unit());
    return statsTable(s, { unit: unit(), notes: s.notes });
  }

  function drawRois(box) {
    const rows = st.rois.map((r) => {
      const e = st.roiStats.get(r.id)?.stats;
      const head = e ? statsSummary(sliceRegionStats(e), unit()) : "…";   // (as a region's: mean · size)
      return `<div class="measure-row roi ${r.id === st.roiSel ? "sel" : ""}${hiddenClass(r)}" data-id="${r.id}">
        ${eyeButton(r, "region")}<span class="measure-mark" aria-hidden="true">▭</span>
        <button type="button" class="measure-main" data-act="select"><span class="measure-name">${esc(r.name)}</span><span class="measure-sub">${tr("{toUpperCase} slice {x}{x2} · {head}", { toUpperCase: r.plane.toUpperCase(), x: roiIndex(r) + 1, x2: r.thickness > 1 ? ` ± ${Math.floor(r.thickness / 2)}` : "", head: esc(head) })}</span></button>
        <button type="button" data-act="goto" title="${tr("Go to this slice")}">⌖</button>
        <button type="button" data-act="redo" title="${tr("Measure again")}">↻</button>
        <button type="button" data-act="del" title="${tr("Delete this region")}">✕</button>
        <label class="roi-depth" title="${tr("How many slices the region reaches through, centred on its own (1: just this slice)")}">${tr("Thickness")} <input type="number" min="1" max="${MAX_ROI_DEPTH}" step="1" value="${r.thickness}" data-act="thickness"> ${tr("slices")}</label>
        ${statsBlock(r)}</div>`;
    });
    box.innerHTML = rows.join("") || `<div class="measure-empty">${tr("None yet. Choose Rectangle, Ellipse or Polygon and draw in a slice pane.")}</div>`;
  }

  function drawNotes(box) {
    const rows = st.notes.map((n) => `<div class="measure-row note ${n.id === st.noteSel ? "sel" : ""}${hiddenClass(n)}" data-id="${n.id}">
        ${eyeButton(n, "note")}<span class="measure-mark" aria-hidden="true">✎</span>
        <input type="text" data-act="text" maxlength="${NOTE_MAX_LENGTH}" value="${esc(n.text)}" placeholder="${tr("Note {id}: type its text", { id: n.id })}" aria-label="${tr("Text of note {id}", { id: n.id })}">
        <button type="button" data-act="goto" title="${tr("Move the slice cursor to the note")}">⌖</button>
        <button type="button" data-act="del" title="${tr("Delete this note")}">✕</button></div>`);
    box.innerHTML = rows.join("") || `<div class="measure-empty">${tr("None yet.")}</div>`;
  }

  function renderTop() {
    const kind = st.measureKind;
    $("notes-show").checked = st.showNotes;
    $("pick3d").value = st.measure3dMode;
    const pendingRow = $("pending-row");
    const making = st.pendingPts.length > 0 && (kind === "path" || kind === "polygon");
    pendingRow.hidden = !making;
    const need = kind === "path" ? 2 : 3;
    $("finish").disabled = st.pendingPts.length < need;
    $("finish").textContent = kind === "polygon" ? tr("Close polygon") : tr("Finish path");
    $("measure-clear").disabled = !(st.measures.length || st.rois.length || st.notes.length);
    $("measure-copy").disabled = $("measure-csv").disabled = $("measure-clear").disabled;
    if (canSaveRegions) $("sec-rois").hidden = !st.rois.length;   // (only those a link brought, until they are saved)
    $("count-measures").textContent = String(st.measures.length);
    $("count-rois").textContent = String(st.rois.length);
    $("count-notes").textContent = String(st.notes.length);
    const tail = st.measures.length >= MAX_MEASURES ? tr(" Limit of {MAX_MEASURES} measurements reached.", { MAX_MEASURES }) : st.rois.length >= MAX_ROIS ? tr(" Limit of {MAX_ROIS} slice regions reached.", { MAX_ROIS }) : st.notes.length >= MAX_NOTES ? tr(" Limit of {MAX_NOTES} notes reached.", { MAX_NOTES }) : "";
    const units = tr("Lengths in {x}. Region statistics are of the stored voxel values.", { x: unit() === "micrometer" && !st.unit ? tr("micrometres (the voxel spacing is taken to be in micrometres)") : unit() });
    $("measure-status").textContent = `${views.measure3d?.status ? views.measure3d.status + ". " : ""}${units}${tail}`;
  }
  const renderMeasures = () => { renderTop(); paint("measure-list", drawMeasures); };
  const renderRois = () => { renderTop(); paint("roi-list", drawRois); };
  const renderNotes = (force = false) => { renderTop(); paint("note-list", drawNotes, { force }); };
  const renderAll = () => { renderTop(); paint("measure-list", drawMeasures); paint("roi-list", drawRois); paint("note-list", drawNotes); };
  renderAll();

  function rowOf(e, role) {
    const row = e.target.closest(".measure-row");
    return row && $(role).contains(row) ? row : null;
  }

  $("roi-save-btn")?.addEventListener("click", () => importRois?.(st.rois.map((r) => ({ ...r }))));
  $("notes-show").addEventListener("change", (e) => st.setShowNotes(e.target.checked));
  $("finish").addEventListener("click", () => { if (st.measureKind === "path") st.finishPath(); else st.finishPolygon(); });
  $("undo-point").addEventListener("click", () => st.undoPending());
  $("cancel-pending").addEventListener("click", () => st.setPending(null));

  $("measure-list").addEventListener("click", (e) => {
    const row = rowOf(e, "measure-list");
    const btn = e.target.closest("button");
    if (!row || !btn) return;
    const id = Number(row.dataset.id);
    const m = st.measures.find((q) => q.id === id);
    if (!m) return;
    if (btn.dataset.act === "del") st.removeMeasure(id);
    else if (btn.dataset.act === "vis") st.setMeasureHidden(id, !m.hidden);
    else if (btn.dataset.act === "goto") { const p = pointsOf(m)[m.kind === "angle" ? 1 : 0]; st.setCursor({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }, "measure"); st.selectMeasure(id); }
    else st.selectMeasure(id);
  });

  $("roi-list").addEventListener("click", (e) => {
    const row = rowOf(e, "roi-list");
    const btn = e.target.closest("button");
    if (!row || !btn) return;
    const id = Number(row.dataset.id);
    const r = st.rois.find((q) => q.id === id);
    if (!r) return;
    if (btn.dataset.act === "del") st.removeRoi(id);
    else if (btn.dataset.act === "vis") st.setRoiHidden(id, !r.hidden);
    else if (btn.dataset.act === "redo") { st.roiStats.delete(id); views.scheduleRoi(id, 0); renderRois(); }
    else if (btn.dataset.act === "goto") {
      const c = r.pts[0];
      st.setCursor({ x: Math.floor(c.x), y: Math.floor(c.y), z: Math.floor(c.z) }, "measure");
      st.selectRoi(id);
    } else st.selectRoi(id);
  });
  $("roi-list").addEventListener("change", (e) => {
    const row = rowOf(e, "roi-list");
    if (!row || e.target.dataset.act !== "thickness") return;
    st.setRoiThickness(Number(row.dataset.id), e.target.value);
    renderRois();
  });

  $("note-list").addEventListener("click", (e) => {
    const row = rowOf(e, "note-list");
    if (!row) return;
    const id = Number(row.dataset.id);
    const n = st.notes.find((q) => q.id === id);
    const btn = e.target.closest("button");
    if (!n) return;
    if (btn?.dataset.act === "del") st.removeNote(id);
    else if (btn?.dataset.act === "vis") st.setNoteHidden(id, !n.hidden);
    else if (btn?.dataset.act === "goto") { st.setCursor({ x: Math.floor(n.p.x), y: Math.floor(n.p.y), z: Math.floor(n.p.z) }, "measure"); st.selectNote(id); }
    else st.selectNote(id);
  });
  const commitNote = (e) => {
    const row = rowOf(e, "note-list");
    if (!row || e.target.dataset.act !== "text") return;
    st.setNoteText(Number(row.dataset.id), e.target.value);
  };
  $("note-list").addEventListener("change", commitNote);
  $("note-list").addEventListener("input", (e) => { // the text follows the typing in the panes, without redrawing this list
    const row = rowOf(e, "note-list");
    if (row && e.target.dataset.act === "text") st.setNoteText(Number(row.dataset.id), e.target.value);
  });
  $("note-list").addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === "Escape") { e.preventDefault(); e.target.blur(); st.setNoteEdit(null); }
    e.stopPropagation(); // (the panes' keys: Delete, Backspace, M ... are not for this field)
  });

  $("pick3d").addEventListener("change", (e) => st.setMeasure3dMode(e.target.value));
  $("measure-clear").addEventListener("click", () => st.clearMeasures());
  const csvText = () => {
    const parts = [];
    if (st.measures.length) parts.push(measuresCsv(st.measures, st.spacing, unit()));
    if (st.rois.length) parts.push(roiCsv(st.rois, (id) => st.roiStats.get(id)?.stats, unit()));
    if (st.notes.length) parts.push(notesCsv(st.notes));
    return parts.join("\n\n");
  };
  $("measure-copy").addEventListener("click", async (e) => {
    const csv = csvText();
    const btn = e.target;
    try { await navigator.clipboard.writeText(csv); btn.textContent = tr("Copied!"); } catch (_) { window.prompt(tr("Copy the measurements"), csv); btn.textContent = tr("Copy CSV"); }
    setTimeout(() => { btn.textContent = tr("Copy CSV"); }, 1500);
  });
  $("measure-csv").addEventListener("click", () => {
    const url = URL.createObjectURL(new Blob([csvText()], { type: "text/csv" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: `${(views.dataset?.title || "volume").replace(/[^\w.-]+/g, "_")}_measurements.csv` });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  const offs = [
    st.on("measure", renderMeasures),
    st.on("measuring", renderAll),
    st.on("measurekind", renderAll),
    st.on("measure3d", renderTop),
    st.on("measure3d-status", renderTop),
    st.on("roi", renderRois),
    st.on("notes", (e) => {
      if (e.kind === "text") return; // typed here: the field already shows it
      renderNotes(e.kind === "added");
      if (e.kind === "added" || e.kind === "edit") $("note-list").querySelector(`.measure-row[data-id="${st.noteEdit}"] input`)?.focus();
    }),
  ];
  return { unmount: () => { offs.forEach((off) => off()); section.remove(); }, regionsSlot: $("regions-slot") };
}
