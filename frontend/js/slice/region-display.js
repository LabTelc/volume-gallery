// The saved regions of a volume as the slice panes and the 3D view draw them, whichever panel is open: the Measure & regions
// panel (regions-ui.js) and the Pores panel (pores-ui.js) share one list. It lives on the SliceViews object (`regionsData`),
// so it outlives the panels, and the regions stay drawn after they close.
import { api } from "../api.js";
import { PLANE_KEYS } from "./roi.js";
import { maskPixels, runsToBits } from "./region-grow.js";
import { RegionSliceMasks } from "./region-masks.js";
import { RegionLabels3d } from "./region-labels-3d.js";

const SIDE = 4096;               // masks are read from slices of at most this many pixels a side
const AXIS_IX = { x: 0, y: 1, z: 2 };

/** An image of a mask's bits in a colour, as a data URL. */
export function maskUrl(bits, w, h, color) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  c.getContext("2d").putImageData(new ImageData(maskPixels(bits, w, h, color), w, h), 0, 0);
  return c.toDataURL();
}

const is3d = (r) => r.kind === "grown" && r.spec.mode === "3d";

/**
 * @param {import("./slice-views.js").SliceViews} views
 * @param {{volumeId: number, levels?: number}} dataset
 * @returns {{data: object, publish: () => void, replace: (r: object) => void, load: () => Promise<object[]>}}
 */
export function regionDisplay(views, dataset) {
  if (views.regionsDisplay) return views.regionsDisplay;
  const st = views.state;
  const volumeId = dataset.volumeId;
  const data = (views.regionsData ??= { list: [], loaded: false, selected: null, hidden: new Set(), showAll: true, tool: null, level: 0, masks: new Map() });
  data.sliceMasks ??= new RegionSliceMasks({
    fetch: (id, slice) => api.getRegionMask(volumeId, id, 0, slice), makeUrl: maskUrl, toBits: runsToBits, onReady: () => views.requestRender(),
  });
  st.regionSliceMask = (r, axis, t) => data.sliceMasks.get(r, axis, t);
  data.style3d ??= "surface";
  data.labels3d ??= new RegionLabels3d({ views, files: () => api.regionFiles(volumeId) });
  data.labels3d.setStyle(data.style3d);

  // (the pores of an analysis that has found none, or not finished: nothing to draw)
  const shown = () => (data.showAll ? data.list.filter((r) => !data.hidden.has(r.id) && (r.kind !== "pores" || r.spec.bbox)) : []);

  /** What the panes and the 3D view draw. */
  function publish() {
    st.setRegions(shown().map((r) => ({ id: r.id, kind: r.kind, spec: r.spec, color: r.color, name: r.name, editable: r.can_edit, stats: r.stats,
      mask: r.kind === "grown" && !is3d(r) ? maskOf(r) : null, updated: `${r.updated_at}|${r.stats?.computed_at ?? ""}` })), data.selected);
  }

  /** A grown region's mask for the panes (region-svg.js), fetched once per version of the region; null until it is here. */
  function maskOf(r) {
    const key = r.updated_at;
    let e = data.masks.get(r.id);
    if (!e || e.key !== key) {
      e = { key, m: null };
      data.masks.set(r.id, e);
      const keys = PLANE_KEYS[r.spec.plane];
      const side = Math.max(st.dims[keys.u], st.dims[keys.v]);
      let level = 0;
      while (side / 2 ** level > SIDE && level < (Number(dataset.levels) || 0)) level++;
      api.getRegionMask(volumeId, r.id, level).then((m) => {
        if (data.masks.get(r.id) !== e) return;
        const iu = AXIS_IX[keys.u], iv = AXIS_IX[keys.v], n = AXIS_IX[keys.n];
        e.m = {
          plane: m.plane, bits: runsToBits(m.runs, m.width, m.height), w: m.width, h: m.height,
          a0: m.u0 * m.scale[iu], a1: (m.u0 + m.width) * m.scale[iu], b0: m.v0 * m.scale[iv], b1: (m.v0 + m.height) * m.scale[iv],
          n0: m.index * m.scale[n], n1: (m.index + 1) * m.scale[n],
        };
        publish();
      }).catch(() => { /* (drawn without its voxels) */ });
    }
    if (!e.m) return null;
    if (e.color !== r.color) { e.color = r.color; e.url = maskUrl(e.m.bits, e.m.w, e.m.h, r.color); }
    return { ...e.m, url: e.url };
  }

  function replace(r) {
    const i = data.list.findIndex((q) => q.id === r.id);
    if (i >= 0) data.list[i] = r; else data.list.push(r);
  }

  /** The server's list. A region that is not shown by default is hidden the first time. */
  async function load() {
    const list = await api.listRegions(volumeId);
    if (!data.loaded) for (const r of list) if (!r.visible) data.hidden.add(r.id);
    data.list = list;
    data.loaded = true;
    if (data.selected !== null && !list.some((r) => r.id === data.selected)) data.selected = null;
    return list;
  }

  return (views.regionsDisplay = { data, publish, replace, load });
}
