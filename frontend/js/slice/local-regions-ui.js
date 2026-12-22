// The slice regions kept in this viewer (SliceState.rois, `roi=` in links and saved views), as a list of the Regions panel
// (regions-panel.js). Where regions are saved with the volume, only those a link or saved view brought are listed, to be
// saved; a share-link guest and the desktop viewer draw theirs here.

import { tr } from "../i18n.js";
import { downloadBlob } from "../export-image.js";
import { csvName, ensureMeasureStyles, eyeButton, hiddenClass, listPainter, pendingRowHtml, unitText, wirePendingRow } from "./measure-ui.js";
import { esc } from "./panel-toolbar.js";
import { MAX_ROIS, MAX_ROI_DEPTH, roiCsv, roiIndex } from "./roi.js";
import { sliceRegionStats, statsSummary, statsTable } from "./stats-catalogue.js";

/**
 * @param {HTMLElement} root
 * @param {{views: import("./slice-views.js").SliceViews, canSave: boolean, importRois: (rois: object[]) => void}} o
 *   canSave: regions are saved with the volume: the list has "Save as regions" (importRois) and is hidden while empty
 * @returns {() => void} unmount
 */
export function mountLocalRegions(root, { views, canSave, importRois }) {
  ensureMeasureStyles();
  const st = views.state;
  const section = document.createElement("section");
  section.className = "mr-section";
  section.innerHTML = `${pendingRowHtml(tr("Close polygon"))}
        <div class="mr-head" title="${canSave ? tr("Slice regions that came with a link or saved view: kept in this viewer only until they are saved") : tr("Regions drawn on one slice (with a thickness in slices), kept in this viewer: with the link and saved views")}">
          <span class="mr-title">${canSave ? tr("Slice regions from the link") : tr("Slice regions")}</span><span class="mr-count" data-role="count-rois">0</span>
          <span class="mr-head-actions">
            ${canSave ? `<button type="button" class="ctl-mini-btn" data-role="roi-save-btn" title="${tr("Save them with the volume as regions: shared, with their statistics. One saved before is not saved twice")}">${tr("Save as regions")}</button>` : ""}
            <button type="button" class="ctl-mini-btn" data-role="roi-csv" title="${tr("The slice regions and their statistics as a CSV file")}">${tr("Download CSV")}</button>
            <button type="button" class="ctl-mini-btn danger" data-role="roi-clear" title="${tr("Delete every slice region of this viewer (the saved regions stay)")}">${tr("Clear all")}</button></span></div>
        <div class="measure-list" data-role="roi-list"></div>
        <div class="measure-status" data-role="roi-status"></div>`;
  root.append(section);
  const $ = (role) => section.querySelector(`[data-role="${role}"]`);
  const unit = () => st.unit ?? "micrometer";
  const paint = listPainter(section);
  const drawPending = wirePendingRow(section, st, { kind: "polygon", need: 3, finish: () => st.finishPolygon() });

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

  function renderRois() {
    section.hidden = canSave && !st.rois.length;
    drawPending();
    $("count-rois").textContent = String(st.rois.length);
    $("roi-csv").disabled = $("roi-clear").disabled = !st.rois.length;
    const tail = st.rois.length >= MAX_ROIS ? tr(" Limit of {MAX_ROIS} slice regions reached.", { MAX_ROIS }) : "";
    $("roi-status").textContent = `${tr("Lengths in {x}.", { x: unitText(st) })} ${tr("Region statistics are of the stored voxel values.")}${tail}`;
    paint("roi-list", drawRois);
  }
  renderRois();

  function rowOf(e, role) {
    const row = e.target.closest(".measure-row");
    return row && $(role).contains(row) ? row : null;
  }

  $("roi-save-btn")?.addEventListener("click", () => importRois(st.rois.map((r) => ({ ...r }))));
  $("roi-csv").addEventListener("click", () => downloadBlob(new Blob([roiCsv(st.rois, (id) => st.roiStats.get(id)?.stats, unit())], { type: "text/csv" }), csvName(views, "slice_regions")));
  $("roi-clear").addEventListener("click", () => st.clearRois());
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

  const offs = [st.on("roi", renderRois), st.on("measure", drawPending), st.on("measurekind", drawPending)];
  return () => { offs.forEach((off) => off()); section.remove(); };
}
