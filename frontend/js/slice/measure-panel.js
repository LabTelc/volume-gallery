// The Measure panel (the top bar's Measure button, M in a pane, the panes' ruler button): the ruler's tools and the lists of
// what they made (measure-ui.js).
//
//   Distance · Angle · Path · Note
//
// They are kinds of the ruler (SliceState.measureKind, measuring on). Regions have their own panel (regions-panel.js); both
// can be open, and choosing a tool in one switches the other's off.

import { tr } from "../i18n.js";
import { ROI_TOOLS } from "./cursor.js";
import { MEASURE_COMMON_HINT, MEASURE_HINTS, mountMeasureLists } from "./measure-ui.js";
import { markTool, toolbarHtml } from "./panel-toolbar.js";

/** The panel's tools: [measure kind, label]. */
export const TOOLS = [["line", tr("Distance")], ["angle", tr("Angle")], ["path", tr("Path")], ["note", tr("Note")]];

/** Which of the panel's tools is on (null: none, or the ruler is drawing a slice region for the Regions panel). */
export function activeTool({ measuring, measureKind }) {
  return measuring && !ROI_TOOLS.includes(measureKind) ? measureKind : null;
}

/** The hint line for a tool (null: none chosen). */
export function toolHint(kind) {
  if (!kind) return tr("Choose a tool. M turns the ruler on and off; the lists below select, show or hide, and delete.");
  return `${MEASURE_HINTS[kind]} ${MEASURE_COMMON_HINT}`;
}

/**
 * Draws the panel and turns the ruler on, with the last tool it had.
 * @param {HTMLElement} host
 * @param {import("./slice-views.js").SliceViews} views
 * @returns {() => void} unmount: the ruler is switched off
 */
export function mountMeasurePanel(host, views) {
  const st = views.state;
  host.innerHTML = `<div class="measure-panel">
    ${toolbarHtml([[null, TOOLS]], (kind) => MEASURE_HINTS[kind])}
    <div class="mr-hint" data-role="panel-hint"></div>
    <div data-role="lists"></div>
  </div>`;
  const hint = host.querySelector('[data-role="panel-hint"]');
  const unmountLists = mountMeasureLists(host.querySelector('[data-role="lists"]'), { views });

  function draw() {
    const on = activeTool(st);
    markTool(host, on);
    hint.textContent = toolHint(on);
  }

  host.querySelector(".mr-toolbar").addEventListener("click", (e) => {
    const kind = e.target.closest("[data-key]")?.dataset.key;
    if (!kind) return;
    if (activeTool(st) === kind) { st.setMeasuring(false); return; }
    st.setMeasureKind(kind);
    st.setMeasuring(true);   // (the Regions panel then drops its tool)
  });

  const offs = [st.on("measuring", draw), st.on("measurekind", draw)];
  if (ROI_TOOLS.includes(st.measureKind)) st.setMeasureKind("line");
  st.setMeasuring(true);
  draw();
  return () => {
    offs.forEach((off) => off());
    unmountLists();
    if (activeTool(st)) st.setMeasuring(false);
    host.innerHTML = "";
  };
}
