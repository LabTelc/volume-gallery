// Glue between the viewer page and the slice views: lazy creation (nothing slice-related
// is fetched or allocated until a slice layout is chosen), the layout switcher, URL
// parameters, and the 3D overlay's link to the current kiln viewer.

import { tm, tr } from "../i18n.js";
import { SliceViews } from "./slice-views.js";
import { mountSliceControls, mountSlicePlaceholder } from "./slice-controls.js";
import { mountMeasurePanel } from "./measure-panel.js";
import { mountRegionsPanel } from "./regions-panel.js";
import { ROI_TOOLS } from "./cursor.js";
import { mountDebugPanel } from "./debug-panel.js";
import { mountFilterDebug } from "./filter-debug.js";
import { mountSegmentMesh } from "./segment-mesh-ui.js";
import { mountPores } from "./pores-ui.js";
import { isReadOnly } from "../api.js";

/**
 * @param {object} o
 * @param {HTMLElement} o.grid        `.slice-grid`
 * @param {HTMLElement} o.seg         layout switcher: buttons with data-layout
 * @param {() => Promise<string>} o.getAccessUrl
 * @param {URLSearchParams} o.params  the page's initial query parameters
 * @param {(message: string) => void} o.onError
 * @param {boolean} [o.debug]
 * @param {string[]} [o.blockedLayouts]  layouts the person may not enter: their buttons are hidden and setLayout refuses them
 * @param {{volumeId: number, title: string, role: string}|null} [o.dataset]  for the Filter layout's "Create dataset" and "Create mesh"
 * @param {((value: number) => void)|null} [o.preview3d]  "Create mesh"'s "Show in 3D": the 3D view as the isosurface at this value
 */
export function setupSliceIntegration({ grid, seg, getAccessUrl, params, onError, debug = false, fetchFn, blockedLayouts = [], dataset = null, preview3d = null }) {
  let views = null;
  let creating = null;
  let viewer = null;
  let unmountControls = null;
  const measuringListeners = new Set(); // called with the ruler's state; they survive the slice views being created later
  const layoutListeners = new Set();    // called with the layout name; the same
  let unsubMeasuring = null;
  let unmountDebug = null;
  let controlsHost = null;
  let histogram = null; // the volume's intensity histogram: drawn behind the opacity curve of the controls
  const buttons = [...seg.querySelectorAll("button[data-layout]")];
  for (const b of buttons) if (blockedLayouts.includes(b.dataset.layout)) b.hidden = true; // (the Filter layout: not for guests)

  const highlight = (layout) => {
    for (const b of buttons) b.classList.toggle("active", b.dataset.layout === layout);
  };
  highlight("3d");

  async function ensure() {
    if (views) return views;
    creating ??= SliceViews.create({ grid, getAccessUrl, params, fetchFn, blockedLayouts, dataset })
      .then((v) => {
        views = v;
        if (histogram) v.state.setDataRange(histogram.min, histogram.max);
        const announce = (layout) => { highlight(layout); layoutListeners.forEach((fn) => fn(layout)); };
        v.state.on("layout", ({ layout }) => announce(layout));
        // the views can start in another layout than "3d" (a reloaded page, a link: the parameters are applied as they
        // are made, before anybody listens), and a later request for that same layout changes nothing, so no
        // "layout" event would ever tell the page (the control panel kept its 3D-only rows on screen)
        announce(v.state.layout);
        unsubMeasuring = v.state.on("measuring", ({ on }) => measuringListeners.forEach((fn) => fn(on)));
        if (viewer) v.attachViewer(viewer);
        if (controlsHost) {
          unmountControls?.(); // the placeholder, if that is what is mounted
          unmountControls = mountSliceControls(controlsHost, v, { getHistogram: () => histogram });
        }
        if (debug) {
          const offPanel = mountDebugPanel(grid.parentElement ?? grid, v);
          const offFilter = mountFilterDebug(grid.parentElement ?? grid, v); // (the Filter layout's stage 1 and self-test)
          unmountDebug = () => { offPanel(); offFilter(); };
        }
        return v;
      })
      .finally(() => { creating = null; });
    return creating;
  }

  async function requestLayout(layout) {
    if (blockedLayouts.includes(layout)) layout = "quad"; // (a link or a saved view that opens the Filter layout)
    if (layout === "3d" && !views) { highlight("3d"); return; }
    seg.dataset.busy = "1";
    try {
      const v = await ensure();
      v.state.setLayout(layout);
      highlight(v.state.layout);
    } catch (err) {
      console.error("[slice] cannot start the slice views:", err);
      highlight(views?.state.layout ?? "3d");
      onError?.(tr("Slice views unavailable: {message}", { message: tm(err.message) }));
    } finally {
      delete seg.dataset.busy;
    }
  }

  /** "Cursor in 3D view" before the views exist: creates them (staying in the 3D layout). */
  async function enableCursor() {
    try {
      const v = await ensure();
      v.state.setOption("show3dCursor", true);
    } catch (err) {
      console.error("[slice] cannot start the slice views:", err);
      onError?.(tr("Slice views unavailable: {message}", { message: tm(err.message) }));
    }
  }

  /** The ruler on (before the slice views exist this creates them, staying in the 3D layout). */
  async function enableMeasure() {
    try {
      const v = await ensure();
      v.state.setMeasuring(true);
    } catch (err) {
      console.error("[slice] cannot start the slice views:", err);
      onError?.(tr("Measuring needs the slice views, which are unavailable: {message}", { message: tm(err.message) }));
    }
  }

  async function toggleMeasure() {
    if (views) views.state.setMeasuring(!views.state.measuring);
    else await enableMeasure();
  }

  for (const b of buttons) b.addEventListener("click", () => requestLayout(b.dataset.layout));

  /** Double-click on a view: it fills the whole area, or (when it already does) the quad layout comes back. */
  const toggleMaximize3d = () => requestLayout((views?.state.layout ?? "3d") === "3d" ? "quad" : "3d");
  const pane3d = grid.querySelector("#pane-3d");
  let dblClickBlocked = () => false; // the page can veto it (the crop editor uses the left button in the 3D view)
  pane3d?.addEventListener("dblclick", (e) => {
    if (e.target.closest("button, input, select, a, label") || views?.state.measuring || dblClickBlocked()) return;
    toggleMaximize3d();
  });

  return {
    requestLayout,
    /** Call when the page loads: opens the layout named in the URL, if any. */
    applyInitial() {
      const layout = params.get("layout");
      if (layout && layout !== "3d") return requestLayout(layout);
      if (params.get("meas") || params.get("roi") || params.get("notes")) return ensure().catch((err) => onError?.(tr("The measurements, regions and notes in the link need the slice views: {message}", { message: tm(err.message) }))); // the link carries measurements, regions of interest or notes
    },
    toggleMeasure,
    /**
     * "Create mesh" of the Tools menu: draws the mesh tool into `host` (creating the slice views when needed, and showing
     * them, since the tool's preview tints them). Resolves with its unmount function.
     */
    async openMeshTool(host) {
      const v = await ensure();
      if (v.state.layout === "3d" || v.state.layout === "filter") await requestLayout("quad");
      return mountSegmentMesh(host, v, { dataset, getHistogram: () => histogram, preview3d });
    },
    /** "Pores" of the Tools menu (pores-ui.js): shown in the slice panes, as Create mesh. */
    async openPoresTool(host) {
      const v = await ensure();
      if (v.state.layout === "3d" || v.state.layout === "filter") await requestLayout("quad");
      return mountPores(host, v, { dataset, readOnly: isReadOnly(), getHistogram: () => histogram });
    },
    /** The Measure panel (measure-panel.js): the Measure button and M. The ruler is turned on with it. */
    async openMeasurePanel(host) {
      const v = await ensure();
      if (v.state.layout === "filter") await requestLayout("quad");
      return mountMeasurePanel(host, v);
    },
    /** The Regions panel (regions-panel.js): Tools > Regions. No tool is chosen yet. */
    async openRegionsPanel(host) {
      const v = await ensure();
      if (v.state.layout === "filter") await requestLayout("quad");
      return mountRegionsPanel(host, v, { dataset, readOnly: isReadOnly(), requestLayout });
    },
    /** fn(on) whenever the ruler is switched on or off; returns an unsubscribe function. */
    onMeasuring(fn) { measuringListeners.add(fn); return () => measuringListeners.delete(fn); },
    get measuring() { return !!views?.state.measuring; },
    /** Whether the ruler is on for the Regions panel, drawing a slice region (see regions-panel.js), not for measuring. */
    get drawingRegion() { return !!views?.state.measuring && ROI_TOOLS.includes(views.state.measureKind); },
    /** fn(layout) whenever the layout changes ("3d", "quad", "xy", "xz", "yz", "filter"); returns an unsubscribe function. */
    onLayout(fn) { layoutListeners.add(fn); return () => layoutListeners.delete(fn); },
    get layout() { return views?.state.layout ?? "3d"; },
    /** Lets the page stop a double-click in the 3D view from maximizing it: fn() -> true to ignore it. */
    setDblClickGuard(fn) { dblClickBlocked = fn ?? (() => false); },
    /** The volume's intensity histogram as the server stores it ({counts, min, max}); null if it has none. */
    setHistogram(h) { histogram = h ?? null; if (histogram) views?.state.setDataRange(histogram.min, histogram.max); },
    attachViewer(v) { viewer = v; views?.attachViewer(v); },
    detachViewer() { viewer = null; views?.detachViewer(); },
    /** (Re)builds the panel section; call after every control panel build. */
    mountControls(panelBody) {
      controlsHost = panelBody;
      unmountControls?.();
      unmountControls = views ? mountSliceControls(panelBody, views, { getHistogram: () => histogram }) : mountSlicePlaceholder(panelBody, enableCursor);
    },
    /** Extra query parameters for the page's URL sync (empty until the slice views exist). */
    toParams() { return views ? views.toParams() : {}; },
    get views() { return views; },
    dispose() {
      unmountControls?.();
      unsubMeasuring?.();
      unmountDebug?.();
      views?.dispose();
      views = null;
    },
  };
}
