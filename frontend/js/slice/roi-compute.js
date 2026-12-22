// Measures a region of interest: loads the slice image(s) the region lies on, at full resolution, and collects the voxel values
// inside it (roi.js). No DOM, no WebGPU: the caller gives the state (for the geometry of the planes) and the plane client.
//
// The values are the stored ones (the slice views' own samples, not the picture): a thick slice (slab) counts as it is shown, and
// a region that reaches through several slices reads each slice on its own.

import { tr } from "../i18n.js";
import { slabOn } from "./slab.js";
import { PLANE_KEYS, StatsAccumulator, describeRoi, roiIndex, shapeInPlane, shapeMetrics } from "./roi.js";

/** The slices (voxel layers along the pane's normal) a region reads: `thickness` of them centred on its own, kept inside the volume. */
export function roiSlices(roi, dims) {
  const n = PLANE_KEYS[roi.plane].n;
  const idx = roiIndex(roi);
  const first = idx - Math.floor((roi.thickness - 1) / 2);
  const out = [];
  for (let i = Math.max(0, first); i < Math.min(dims[n], first + roi.thickness); i++) out.push(i);
  return out;
}

/**
 * @param {object} o
 * @param {object} o.roi
 * @param {import("./cursor.js").SliceState} o.state     for paneGeomAt, slab, spacing, dims, pos
 * @param {{loadPlane: Function}} o.client               the plane client (loadPlane(spec, { axis, channel, priority, signal, slab }))
 * @param {number} [o.channel]
 * @param {number} [o.maxSide]  the largest slice image to ask for (a coarser one is used when the slice is larger)
 * @param {AbortSignal} [o.signal]
 * @param {(done: number, total: number) => void} [o.onProgress]
 * @returns {Promise<ReturnType<typeof describeRoi>>}
 */
export async function computeRoiStats({ roi, state, client, channel = 0, maxSide = 16384, signal, onProgress }) {
  const keys = PLANE_KEYS[roi.plane];
  const slices = roiSlices(roi, state.dims);
  if (!slices.length) throw new Error(tr("The region is outside the volume"));
  const acc = new StatsAccumulator();
  const useSlab = roi.thickness === 1;       // a thick slice is measured as shown; a stack reads plain slices
  let pixel = 0, metrics = null;
  for (let k = 0; k < slices.length; k++) {
    if (signal?.aborted) throw Object.assign(new Error(tr("Cancelled")), { cancelled: true });
    const geom = state.paneGeomAt(roi.plane, { ...state.pos, [keys.n]: slices[k] + 0.5 }, maxSide);
    const { assembler } = await client.loadPlane(geom.spec(), { axis: roi.plane, channel, priority: 2, signal, slab: useSlab ? state.slabFor(geom) : null });
    const plane = assembler?.plane;
    if (!plane?.data) throw new Error(tr("The slice could not be read"));
    const shape = shapeInPlane(roi, geom);
    if (k === 0) { pixel = geom.pixel; metrics = shapeMetrics(shape); }
    acc.addShape(plane, shape);
    onProgress?.(k + 1, slices.length);
  }
  const stats = acc.result();
  if (!stats.count) throw new Error(tr("The region covers no voxel (it is smaller than one pixel or outside the volume)"));
  const layers = useSlab && slabOn(state.slab) ? state.slab.count : 1;
  return describeRoi({ stats, pixel, thickness: state.spacing[keys.n] * layers, slices: slices.length, metrics });
}
