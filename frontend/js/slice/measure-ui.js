// The lists of the Measure panel (measure-panel.js): measurements and notes; and the rows, lists and CSS they share with the
// slice regions of the Regions panel (local-regions-ui.js). What is listed lives in SliceState; this only shows it.

import { tn, tr } from "../i18n.js";
import { deltas, formatLength, measureLabel, measuresCsv, MAX_MEASURES } from "./measure.js";
import { pathLength, pointsOf } from "./measure-kinds.js";
import { MAX_NOTES, NOTE_MAX_LENGTH, notesCsv } from "./notes.js";
import { downloadBlob } from "../export-image.js";
import { esc } from "./panel-toolbar.js";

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

// The eye in a row of the list: shows or hides that one measurement, region or note in the panes and the 3D view
const EYE_OPEN = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>`;
const EYE_TITLE = { // [shown, hidden]
  measurement: [tr("Hide this measurement in the slice panes and the 3D view"), tr("Show this measurement in the slice panes and the 3D view")],
  region: [tr("Hide this region in the slice panes and the 3D view"), tr("Show this region in the slice panes and the 3D view")],
  note: [tr("Hide this note in the slice panes and the 3D view"), tr("Show this note in the slice panes and the 3D view")],
};
const EYE_SHUT = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M17.9 17.9A10.4 10.4 0 0 1 12 19c-6.4 0-10-7-10-7a18.4 18.4 0 0 1 5.1-5.9M9.9 5.2A9.6 9.6 0 0 1 12 5c6.4 0 10 7 10 7a18.5 18.5 0 0 1-2.2 3.2M14.1 14.1a3 3 0 1 1-4.2-4.2M2 2l20 20"/></svg>`;
const MARKS = { line: "\u2194", angle: "\u2220", path: "\u223f" };   // (a distance, an angle, a path: the mark before the name)
export const eyeButton = (item, what) => `<button type="button" class="measure-eye" data-act="vis" aria-pressed="${item.hidden ? "false" : "true"}"
  title="${EYE_TITLE[what][item.hidden ? 1 : 0]}" aria-label="${item.hidden ? tr("Show") : tr("Hide")}">${item.hidden ? EYE_SHUT : EYE_OPEN}</button>`;
export const hiddenClass = (item) => (item.hidden ? " is-hidden" : "");

/** What the clicks of each of the ruler's tools do (the hint line of the Measure panel, and of the Regions panel for the slice regions). */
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
 * Draws a list again when its data changes, but not while a field in it is being typed in (the field would lose the focus):
 * then it is drawn when the field is left. Returns paint(role, draw, {force}); draw gets the element with that data-role.
 */
export function listPainter(section) {
  const waiting = new Map();
  function paint(role, draw, { force = false } = {}) {
    const box = section.querySelector(`[data-role="${role}"]`);
    const typing = box.contains(document.activeElement) && document.activeElement.tagName === "INPUT";
    if (typing && !force) { waiting.set(role, draw); return; }
    waiting.delete(role);
    draw(box);
  }
  section.addEventListener("focusout", () => setTimeout(() => { for (const [role, draw] of [...waiting]) paint(role, draw); }, 0));
  return paint;
}

/** The row of a shape made by several clicks (a path, a polygon), shown while it is being made. */
export const pendingRowHtml = (finish) => `
      <div class="measure-actions" data-role="pending-row" hidden>
        <button type="button" class="ctl-mini-btn" data-role="finish">${finish}</button>
        <button type="button" class="ctl-mini-btn" data-role="undo-point">${tr("Undo point")}</button>
        <button type="button" class="ctl-mini-btn" data-role="cancel-pending">${tr("Cancel")}</button>
      </div>`;

/** Wires that row: shown while `kind` is being made; `finish` needs `need` points. Returns its redraw function. */
export function wirePendingRow(section, st, { kind, need, finish }) {
  const $ = (role) => section.querySelector(`[data-role="${role}"]`);
  $("finish").addEventListener("click", finish);
  $("undo-point").addEventListener("click", () => st.undoPending());
  $("cancel-pending").addEventListener("click", () => st.setPending(null));
  return () => {
    $("pending-row").hidden = !(st.pendingPts.length && st.measureKind === kind);
    $("finish").disabled = st.pendingPts.length < need;
  };
}

/** A file name for a CSV of the volume. */
export const csvName = (views, what) => `${(views.dataset?.title || "volume").replace(/[^\w.-]+/g, "_")}_${what}.csv`;

/** The unit lengths are given in, as the panels say it. */
export const unitText = (st) => (st.unit ? st.unit : tr("micrometres (the voxel spacing is taken to be in micrometres)"));

/**
 * The lists of the Measure panel, drawn into `root`: Measurements, Notes, and the footer (3D points, Clear all).
 * @param {HTMLElement} root
 * @param {{views: import("./slice-views.js").SliceViews}} o
 * @returns {() => void} unmount
 */
export function mountMeasureLists(root, { views }) {
  ensureMeasureStyles();
  const st = views.state;
  const section = document.createElement("div");
  section.className = "measure-lists";
  const count = (role) => `<span class="mr-count" data-role="${role}">0</span>`;
  section.innerHTML = `${pendingRowHtml(tr("Finish path"))}
      <section class="mr-section">
        <div class="mr-head"><span class="mr-title">${tr("Measurements")}</span>${count("count-measures")}
          <span class="mr-head-actions" title="${tr("The measurements and notes as CSV, with the column names of the regions' CSV")}">
            <button type="button" class="ctl-mini-btn" data-role="measure-copy">${tr("Copy CSV")}</button>
            <button type="button" class="ctl-mini-btn" data-role="measure-csv">${tr("Download CSV")}</button></span></div>
        <div class="measure-list" data-role="measure-list"></div>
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
          <button type="button" class="ctl-mini-btn danger" data-role="measure-clear" title="${tr("Delete every measurement and note of this viewer (the regions stay)")}">${tr("Clear all")}</button>
        </label>
        <div class="measure-status" data-role="measure-status"></div>
      </section>`;
  root.append(section);
  const $ = (role) => section.querySelector(`[data-role="${role}"]`);

  const unit = () => st.unit ?? "micrometer";
  const iso = { x: 1, y: 1, z: 1 };

  const paint = listPainter(section);
  const drawPending = wirePendingRow(section, st, { kind: "path", need: 2, finish: () => st.finishPath() });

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

  function drawNotes(box) {
    const rows = st.notes.map((n) => `<div class="measure-row note ${n.id === st.noteSel ? "sel" : ""}${hiddenClass(n)}" data-id="${n.id}">
        ${eyeButton(n, "note")}<span class="measure-mark" aria-hidden="true">✎</span>
        <input type="text" data-act="text" maxlength="${NOTE_MAX_LENGTH}" value="${esc(n.text)}" placeholder="${tr("Note {id}: type its text", { id: n.id })}" aria-label="${tr("Text of note {id}", { id: n.id })}">
        <button type="button" data-act="goto" title="${tr("Move the slice cursor to the note")}">⌖</button>
        <button type="button" data-act="del" title="${tr("Delete this note")}">✕</button></div>`);
    box.innerHTML = rows.join("") || `<div class="measure-empty">${tr("None yet.")}</div>`;
  }

  function renderTop() {
    $("notes-show").checked = st.showNotes;
    $("pick3d").value = st.measure3dMode;
    drawPending();
    const none = !(st.measures.length || st.notes.length);
    for (const role of ["measure-clear", "measure-copy", "measure-csv"]) $(role).disabled = none;
    $("count-measures").textContent = String(st.measures.length);
    $("count-notes").textContent = String(st.notes.length);
    const tail = st.measures.length >= MAX_MEASURES ? tr(" Limit of {MAX_MEASURES} measurements reached.", { MAX_MEASURES }) : st.notes.length >= MAX_NOTES ? tr(" Limit of {MAX_NOTES} notes reached.", { MAX_NOTES }) : "";
    $("measure-status").textContent = `${views.measure3d?.status ? views.measure3d.status + ". " : ""}${tr("Lengths in {x}.", { x: unitText(st) })}${tail}`;
  }
  const renderMeasures = () => { renderTop(); paint("measure-list", drawMeasures); };
  const renderNotes = (force = false) => { renderTop(); paint("note-list", drawNotes, { force }); };
  const renderAll = () => { renderMeasures(); paint("note-list", drawNotes); };
  renderAll();

  function rowOf(e, role) {
    const row = e.target.closest(".measure-row");
    return row && $(role).contains(row) ? row : null;
  }

  $("notes-show").addEventListener("change", (e) => st.setShowNotes(e.target.checked));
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
    if (st.notes.length) parts.push(notesCsv(st.notes));
    return parts.join("\n\n");
  };
  $("measure-copy").addEventListener("click", async (e) => {
    const csv = csvText();
    const btn = e.target;
    try { await navigator.clipboard.writeText(csv); btn.textContent = tr("Copied!"); } catch (_) { window.prompt(tr("Copy the measurements"), csv); btn.textContent = tr("Copy CSV"); }
    setTimeout(() => { btn.textContent = tr("Copy CSV"); }, 1500);
  });
  $("measure-csv").addEventListener("click", () => downloadBlob(new Blob([csvText()], { type: "text/csv" }), csvName(views, "measurements")));

  const offs = [
    st.on("measure", renderMeasures),
    st.on("measuring", renderAll),
    st.on("measurekind", renderAll),
    st.on("measure3d", renderTop),
    st.on("measure3d-status", renderTop),
    st.on("notes", (e) => {
      if (e.kind === "text") return; // typed here: the field already shows it
      renderNotes(e.kind === "added");
      if (e.kind === "added" || e.kind === "edit") $("note-list").querySelector(`.measure-row[data-id="${st.noteEdit}"] input`)?.focus();
    }),
  ];
  return () => { offs.forEach((off) => off()); section.remove(); };
}
