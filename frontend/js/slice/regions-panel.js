// The Regions panel (Tools > Regions): the tools that draw regions, and the lists of them: those saved with the volume
// (regions-ui.js, without its own tool row) and the slice regions kept in this viewer (local-regions-ui.js).
//
//   On a slice: Rectangle · Ellipse · Polygon · Grow | In 3D: Box · Sphere · Cylinder
//
// A key is "r:<region tool>" (views.regionsTool) or "m:<ruler kind>": where regions cannot be saved (a share-link guest, the
// desktop viewer), Rectangle, Ellipse and Polygon are the ruler's slice regions, and the 3D shapes and Grow are not offered.
// The ruler has one of those kinds only while this panel draws with it: afterwards it is back at a distance, so that M and
// the Measure button always measure.

import { tr } from "../i18n.js";
import { ROI_TOOLS } from "./cursor.js";
import { mountLocalRegions } from "./local-regions-ui.js";
import { MEASURE_HINTS } from "./measure-ui.js";
import { markTool, toolbarHtml } from "./panel-toolbar.js";
import { mountRegions, TOOLS as REGION_TOOLS } from "./regions-ui.js";

const REGION_HINT = Object.fromEntries(REGION_TOOLS.map(([k, , hint]) => [k, hint]));
const hintOf = (key) => { const [kind, name] = key.split(":"); return kind === "r" ? REGION_HINT[name] : MEASURE_HINTS[name]; };

/** The tool bar's groups: [label, [[key, label], ...]]. */
export function toolGroups(canSave) {
  if (!canSave) return [[tr("On a slice"), [["m:rect", tr("Rectangle")], ["m:ellipse", tr("Ellipse")], ["m:polygon", tr("Polygon")]]]];
  return [
    [tr("On a slice"), [["r:rectangle", tr("Rectangle")], ["r:ellipse", tr("Ellipse")], ["r:polygon", tr("Polygon")], ["r:grow", tr("Grow")]]],
    [tr("In 3D"), [["r:box", tr("Box")], ["r:sphere", tr("Sphere")], ["r:cylinder", tr("Cylinder")]]],
  ];
}

/** Which tool button is on: the region tool chosen, else the ruler's kind while it draws a slice region, else none. */
export function activeTool({ regionTool, measuring, measureKind }) {
  if (regionTool) return `r:${regionTool}`;
  return measuring && ROI_TOOLS.includes(measureKind) ? `m:${measureKind}` : null;
}

/** The hint line for a tool key (null: none chosen). */
export function toolHint(key) {
  if (!key) return tr("Choose a tool and draw in a slice pane. Click a region in the list to select it.");
  return tr("{x} (Esc: stop.)", { x: hintOf(key) });
}

/**
 * @param {HTMLElement} host
 * @param {import("./slice-views.js").SliceViews} views
 * @param {{dataset: object, readOnly?: boolean, requestLayout: (layout: string) => Promise<void>}} o
 * @returns {() => void} unmount: the panel's tool is switched off
 */
export function mountRegionsPanel(host, views, { dataset, readOnly = false, requestLayout }) {
  const st = views.state;
  const canSave = dataset.role !== "guest" && !readOnly;
  host.innerHTML = `<div class="measure-panel">
    ${toolbarHtml(toolGroups(canSave), hintOf)}
    <div class="mr-hint" data-role="panel-hint"></div>
    <section class="mr-section">
      <div class="mr-head" title="${tr("Saved with the volume, with their statistics: on a slice (with a thickness) and in 3D")}">
        <span class="mr-title">${tr("Saved regions")}</span><span class="mr-count" data-role="count-regions">0</span>
        <span class="mr-head-actions">
          <button type="button" class="ctl-mini-btn" data-role="regions-csv" title="${tr("The regions and their statistics as a CSV file")}">${tr("Download CSV")}</button>
          <label class="mr-inline-toggle" title="${tr("Draw the regions in the slice views and over the 3D view")}"><span class="ctl-toggle-label">${tr("Show")}</span>
            <input type="checkbox" class="ctl-toggle-input" data-role="regions-show"><span class="ctl-toggle-track"></span></label>
        </span></div>
      <div class="regions-in-panel" data-role="regions"></div>
    </section>
    <div data-role="local"></div>
  </div>`;
  const $ = (role) => host.querySelector(`[data-role="${role}"]`);
  const hint = $("panel-hint"), count = $("count-regions"), regionsHost = $("regions"), showBox = $("regions-show");
  const active = () => activeTool({ regionTool: views.regionsTool?.tool, measuring: st.measuring, measureKind: st.measureKind });

  const unmountRegions = mountRegions(regionsHost, views, { dataset, readOnly, toolbar: false });
  const unmountLocal = mountLocalRegions($("local"), { views, canSave, importRois: (rois) => views.regionsTool?.importRois(rois) });
  // (the header's Show and Download CSV are the regions part's own, whose footer row is hidden here: one place per list)
  const inner = (role) => regionsHost.querySelector(`[data-role="${role}"]`);
  showBox.checked = inner("show-all").checked;
  showBox.addEventListener("change", () => { const b = inner("show-all"); b.checked = showBox.checked; b.dispatchEvent(new Event("change", { bubbles: true })); });
  $("regions-csv").addEventListener("click", () => inner("csv").click());

  function draw() {
    const on = active();
    markTool(host, on);
    hint.textContent = toolHint(on);
    count.textContent = String(views.regionsData?.list.length ?? 0);
  }

  host.querySelector(".mr-toolbar").addEventListener("click", async (e) => {
    const key = e.target.closest("[data-key]")?.dataset.key;
    if (!key) return;
    const [kind, name] = key.split(":");
    if (active() === key) {
      if (kind === "r") views.regionsTool.setTool(null); else st.setMeasuring(false);
      return;
    }
    if (st.layout === "3d") await requestLayout("quad");   // (regions are drawn in the slice panes)
    if (!views.regionsTool) return;   // (closed meanwhile)
    if (kind === "r") views.regionsTool.setTool(name);   // (switches the ruler off)
    else { st.setMeasureKind(name); st.setMeasuring(true); }
  });

  const offs = [
    st.on("measuring", ({ on }) => {
      if (on) views.regionsTool?.setTool(null);   // (the ruler takes the clicks)
      else if (ROI_TOOLS.includes(st.measureKind)) st.setMeasureKind("line");
      draw();
    }),
    st.on("measurekind", draw),
    st.on("regions", draw),
  ];
  draw();
  return () => {
    offs.forEach((off) => off());
    unmountLocal();
    unmountRegions();
    if (ROI_TOOLS.includes(st.measureKind)) { st.setMeasuring(false); st.setMeasureKind("line"); }
    host.innerHTML = "";
  };
}
