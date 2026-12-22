// The Measure & regions panel (the top bar's Measure button, M, Tools > Measure & regions): one tool bar, grouped, for
// everything drawn on the volume, and three lists: Measurements (measure-ui.js), Regions (regions-ui.js, without its own
// tool row) and Notes. A tool stays chosen until Esc or its button again; one hint line says what clicks do.
//
//   Distance · Angle · Path | Rectangle · Ellipse · Polygon · Grow | Box · Sphere · Cylinder | Note
//
// Measuring tools (and Note) are the ruler's kinds (SliceState.measureKind, measuring on); region tools are the regions
// part's (views.regionsTool). Choosing one switches the other off. Where regions cannot be saved (a share-link guest, the
// desktop viewer), Rectangle, Ellipse and Polygon are the ruler's slice regions, kept in the viewer, and the 3D shapes and
// Grow are not offered.

import { tr } from "../i18n.js";
import { MEASURE_COMMON_HINT, MEASURE_HINTS, mountMeasureLists } from "./measure-ui.js";
import { mountRegions, TOOLS as REGION_TOOLS } from "./regions-ui.js";

const esc = (t) => String(t ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const MEASURE_TITLES = { line: tr("Distance"), angle: tr("Angle"), path: tr("Path"), rect: tr("Rectangle"), ellipse: tr("Ellipse"), polygon: tr("Polygon"), note: tr("Note") };
const REGION_HINT = Object.fromEntries(REGION_TOOLS.map(([k, , hint]) => [k, hint]));

/** The tool bar's groups: [id, label, [[key, label], ...]]; a key is "m:<measure kind>" or "r:<region tool>". */
export function toolGroups(canSaveRegions) {
  return [
    ["measure", tr("Measure"), [["m:line", tr("Distance")], ["m:angle", tr("Angle")], ["m:path", tr("Path")]]],
    ["slice", tr("On a slice"), canSaveRegions
      ? [["r:rectangle", tr("Rectangle")], ["r:ellipse", tr("Ellipse")], ["r:polygon", tr("Polygon")], ["r:grow", tr("Grow")]]
      : [["m:rect", tr("Rectangle")], ["m:ellipse", tr("Ellipse")], ["m:polygon", tr("Polygon")]]],
    ...(canSaveRegions ? [["shape", tr("In 3D"), [["r:box", tr("Box")], ["r:sphere", tr("Sphere")], ["r:cylinder", tr("Cylinder")]]]] : []),
    ["note", tr("Note"), [["m:note", tr("Note")]]],
  ];
}

/** Which tool button is on: the region tool chosen, else the ruler's kind while it is on, else none. */
export function activeTool({ regionTool, measuring, measureKind }) {
  if (regionTool) return `r:${regionTool}`;
  return measuring ? `m:${measureKind}` : null;
}

/** The hint line for a tool key (null: none chosen). */
export function toolHint(key) {
  if (!key) return tr("Choose a tool. M turns the ruler on and off; the lists below select, show or hide, and delete.");
  const [kind, name] = key.split(":");
  return kind === "r" ? tr("{x} (Esc: stop.)", { x: REGION_HINT[name] }) : `${MEASURE_HINTS[name]} ${MEASURE_COMMON_HINT}`;
}

/**
 * @param {HTMLElement} host
 * @param {import("./slice-views.js").SliceViews} views
 * @param {{dataset: object|null, readOnly?: boolean, requestLayout: (layout: string) => Promise<void>, startRuler?: boolean}} o
 *   startRuler: turn the ruler on (the Measure button, M), with the last kind it had
 * @returns {() => void} unmount: the ruler and any region tool are switched off
 */
export function mountMeasurePanel(host, views, { dataset, readOnly = false, requestLayout, startRuler = false }) {
  const st = views.state;
  const canSave = !!dataset && dataset.role !== "guest" && !readOnly;
  // the tool bar: one labelled segmented switch per group (as the layout and theme switches), the chosen tool raised
  host.innerHTML = `<div class="measure-panel">
    <div class="mr-toolbar measure-toolbar" role="toolbar" aria-label="${tr("Tools")}">
      ${toolGroups(canSave).map(([id, group, list]) => `<div class="mr-group" data-group="${id}" role="group" aria-label="${esc(group)}">
        <span class="mr-group-label">${esc(group)}</span>
        <span class="mr-seg">${list.map(([key, label]) => {
          const [kind, name] = key.split(":");
          const title = kind === "r" ? REGION_HINT[name] : MEASURE_HINTS[name];
          return `<button type="button" data-key="${key}" aria-pressed="false" title="${esc(`${MEASURE_TITLES[name] ?? label}: ${title}`)}">${label}</button>`;
        }).join("")}</span>
      </div>`).join("")}
    </div>
    <div class="mr-hint" data-role="panel-hint"></div>
    <div data-role="lists"></div>
  </div>`;
  const hint = host.querySelector('[data-role="panel-hint"]');
  const tool = () => views.regionsTool?.tool ?? null;

  const lists = mountMeasureLists(host.querySelector('[data-role="lists"]'), {
    views, canSaveRegions: canSave, importRois: (rois) => views.regionsTool?.importRois(rois),
  });
  // the regions between the measurements and the notes, with the same heading style
  const head = document.createElement("div");
  head.className = "mr-head";
  head.title = tr("Saved with the volume, with their statistics: on a slice (with a thickness) and in 3D");
  head.innerHTML = `<span class="mr-title">${tr("Regions")}</span><span class="mr-count" data-role="count-regions">0</span>
    <span class="mr-head-actions">
      <button type="button" class="ctl-mini-btn" data-role="regions-csv" title="${tr("The regions and their statistics as a CSV file")}">${tr("Download CSV")}</button>
      <label class="mr-inline-toggle" title="${tr("Draw the regions in the slice views and over the 3D view")}"><span class="ctl-toggle-label">${tr("Show")}</span>
        <input type="checkbox" class="ctl-toggle-input" data-role="regions-show"><span class="ctl-toggle-track"></span></label>
    </span>`;
  const regionsHost = document.createElement("div");
  regionsHost.className = "regions-in-panel";
  lists.regionsSlot.append(head, regionsHost);
  const regionCount = head.querySelector('[data-role="count-regions"]');
  // (the header's Show and Download CSV are the regions part's own, whose footer row is hidden here: one place per list)
  const inner = (role) => regionsHost.querySelector(`[data-role="${role}"]`);
  const showBox = head.querySelector('[data-role="regions-show"]');
  showBox.checked = inner("show-all")?.checked ?? true;
  showBox.addEventListener("change", () => { const b = inner("show-all"); if (b) { b.checked = showBox.checked; b.dispatchEvent(new Event("change", { bubbles: true })); } });
  head.querySelector('[data-role="regions-csv"]').addEventListener("click", () => inner("csv")?.click());
  const unmountRegions = mountRegions(regionsHost, views, { dataset, readOnly, toolbar: false });

  function draw() {
    const on = activeTool({ regionTool: tool(), measuring: st.measuring, measureKind: st.measureKind });
    for (const b of host.querySelectorAll("[data-key]")) {
      b.classList.toggle("on", b.dataset.key === on);
      b.setAttribute("aria-pressed", String(b.dataset.key === on));
    }
    hint.textContent = toolHint(on);
    regionCount.textContent = String(views.regionsData?.list.length ?? 0);
  }

  host.querySelector(".measure-toolbar").addEventListener("click", async (e) => {
    const b = e.target.closest("[data-key]");
    if (!b) return;
    const [kind, name] = b.dataset.key.split(":");
    const on = b.classList.contains("on");
    if (kind === "r") {
      if (on) { views.regionsTool?.setTool(null); return; }
      if (st.layout === "3d") await requestLayout("quad");   // (regions are drawn in the slice panes)
      st.setMeasuring(false);
      views.regionsTool?.setTool(name);
    } else {
      views.regionsTool?.setTool(null);
      if (on) { st.setMeasuring(false); return; }
      st.setMeasureKind(name);
      st.setMeasuring(true);
    }
    draw();
  });

  const offs = [
    st.on("measuring", ({ on }) => { if (on && tool()) views.regionsTool.setTool(null); draw(); }),   // (M: the ruler takes the clicks)
    st.on("measurekind", draw),
    st.on("regions", draw),
  ];
  if (startRuler && !st.measuring) st.setMeasuring(true);
  draw();
  return () => {
    offs.forEach((off) => off());
    unmountRegions();
    lists.unmount();
    if (st.measuring) st.setMeasuring(false);
    host.innerHTML = "";
  };
}
