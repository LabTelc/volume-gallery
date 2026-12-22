// The drawing of named 3D regions (Tools > Measure & regions; region-geom.js) in a slice pane: SVG strings in the pane's pixels, like
// annotation-svg.js. No DOM: unit-tested. A pane along its own axis shows the cut of each visible region through the slice
// it shows, filled lightly in the region's colour, with its name (and mean, once known). The selected region also shows,
// while the panel is open, its extent in the plane (dashed) and handles: one in the middle to move it, one on each side
// of the extent to move that face. A region the slice misses shows only when it is selected (dashed, dimmer).
//
// A grown region carries its voxels as a `mask` (regions-ui.js makes it from the server's): {url (an image of them in the
// region's colour), plane, a0, b0, a1, b1 (where the image's corners are along the plane's u and v, voxel coordinates), n0,
// n1 (the layer it is on, along the plane's normal), bits, w, h}. The pane along its plane, on that layer, shows the image;
// the panes across it show the runs of voxels their slice crosses, as a thin band. The grow preview is such a mask too.
// A region grown through the volume, or imported from a file, has a mask per slice: `sliceMask(r, axis, t)` (region-masks.js)
// gives the one this pane shows, when it is here. A selected shape also has a handle to turn it about the pane's normal
// (above it); a turned shape has no face handles (its size is set in the panel).

import { tr } from "../i18n.js";
import { labelSvg } from "./measure.js";
import { planeToPixel } from "./geometry.js";
import { PLANE_KEYS } from "./roi.js";
import { boxSpec, crossSection, footprint, isSlice, ringPoints, sliceSections, statsLine } from "./region-geom.js";
import { lineRuns } from "./region-grow.js";
import { poresLine } from "./pores.js";

const OUTLINE = "#000";
const ix = { x: 0, y: 1, z: 2 };

/** The coordinate (voxel units, along the pane's normal) of the slice an axis-aligned pane shows. */
export function sliceCoord(geom) {
  const n = PLANE_KEYS[geom.axis].n;
  return geom.point[ix[n]] / geom.spacing[n];
}

/**
 * @param {object} o
 * @param {object} o.geom    the pane's PaneGeometry (axis-aligned)
 * @param {object[]} o.regions  [{id, kind, spec, color, name, editable, stats}] (the visible ones)
 * @param {number|null} [o.selected]
 * @param {boolean} [o.editing]  the Regions panel is open: handles are offered
 * @param {{kind, spec}|null} [o.draft]  a region being dragged out
 * @param {object|null} [o.grow]  the grow preview: a mask (above) and its `color`
 * @param {(r: object, axis: string, t: number) => object|null} [o.sliceMask]  the slice of a region grown through the volume
 * @returns {{svg: string, handles: object[]}} handles: [{kind: "region", id, what: "center" | "face" | "turn" | "point", a, side, i, x, y}]
 *
 * A slice region (rectangle, ellipse, polygon) shows its outline on its own pane, within its thickness, and the bands where
 * the other panes' slices cross it (through its thickness). Selected: its extent dashed, a handle in the middle (moves it,
 * across the plane too: another slice), one on each side (sizes it, or its thickness across), and a polygon's corners.
 * The draft of a polygon being clicked out is `{kind: "polygon", open: true, pts: [[u, v], ...], plane, t}`.
 */
export function paneRegionSvg({ geom, regions, selected = null, editing = false, draft = null, grow = null, sliceMask = null, width, height, view, ppv, flip }) {
  const axis = geom.axis;
  const keys = PLANE_KEYS[axis];
  const t = sliceCoord(geom);
  const sp = geom.spacing;
  const parts = [];
  const handles = [];
  const px = (p) => {
    const { a, b } = geom.project(p);
    return planeToPixel(a, b, width, height, view, ppv, flip);
  };
  const at = (u, v) => px({ x: 0, y: 0, z: 0, [keys.u]: u, [keys.v]: v, [keys.n]: t });
  const path = (pts) => `M${pts.map((q) => `${q.x.toFixed(1)},${q.y.toFixed(1)}`).join("L")}Z`;
  const ring = (pts, color, { sel = false, dashed = false, fill = 0.14, dim = false } = {}) => {
    const d = path(pts);
    const dash = dashed ? ` stroke-dasharray="6 5"` : "";
    const op = dim ? 0.55 : 1;
    parts.push(`<path d="${d}" fill="none" stroke="${OUTLINE}" stroke-opacity="${0.6 * op}" stroke-width="${sel ? 4.5 : 3.5}"${dash}/>`,
      `<path d="${d}" fill="${fill ? color : "none"}" fill-opacity="${fill}" stroke="${color}" stroke-opacity="${op}" stroke-width="${sel ? 2.2 : 1.5}"${dash}/>`);
  };
  const handle = (p, color, round) => parts.push(round
    ? `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="5" fill="${color}" fill-opacity="0.45" stroke="${OUTLINE}" stroke-opacity="0.75" stroke-width="3"/><circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="5" fill="none" stroke="${color}" stroke-width="1.8"/>`
    : `<rect x="${(p.x - 4.5).toFixed(1)}" y="${(p.y - 4.5).toFixed(1)}" width="9" height="9" fill="${color}" fill-opacity="0.35" stroke="${OUTLINE}" stroke-opacity="0.75" stroke-width="3"/><rect x="${(p.x - 4.5).toFixed(1)}" y="${(p.y - 4.5).toFixed(1)}" width="9" height="9" fill="none" stroke="${color}" stroke-width="1.8"/>`);

  /** A mask (see the top): its top centre in pixels when drawn in this pane, else null. */
  const drawMask = (m, color) => {
    if (!m) return null;
    const mk = PLANE_KEYS[m.plane];
    if (axis === m.plane) {
      if (t < m.n0 || t >= m.n1) return null;
      const p0 = at(m.a0, m.b0), p1 = at(m.a1, m.b1);
      const sx = (p1.x - p0.x) / m.w, sy = (p1.y - p0.y) / m.h;
      parts.push(`<image href="${m.url}" x="0" y="0" width="${m.w}" height="${m.h}" preserveAspectRatio="none" style="image-rendering:pixelated" ` +
        `transform="matrix(${sx.toFixed(5)} 0 0 ${sy.toFixed(5)} ${p0.x.toFixed(2)} ${p0.y.toFixed(2)})"/>`);
      return { x: (p0.x + p1.x) / 2, y: Math.min(p0.y, p1.y) };
    }
    // across: this pane's normal is the mask's u or v; the slice fixes one column or row of the mask
    const n = keys.n;
    const fixed = n === mk.u ? "u" : "v";
    const [lo, hi, cells] = fixed === "u" ? [m.a0, m.a1, m.w] : [m.b0, m.b1, m.h];
    const k = Math.floor(((t - lo) / (hi - lo)) * cells);
    const runs = lineRuns(m.bits, m.w, m.h, fixed, k);
    if (!runs.length) return null;
    const along = fixed === "u" ? mk.v : mk.u;
    const [s0, s1, cnt] = fixed === "u" ? [m.b0, m.b1, m.h] : [m.a0, m.a1, m.w];
    const pt = (a, b) => px({ x: 0, y: 0, z: 0, [n]: t, [along]: a, [mk.n]: b });
    const pts = [];
    for (const [i0, i1] of runs) {
      const a0 = s0 + (i0 / cnt) * (s1 - s0), a1 = s0 + (i1 / cnt) * (s1 - s0);
      const q = [pt(a0, m.n0), pt(a1, m.n0), pt(a1, m.n1), pt(a0, m.n1)];
      pts.push(...q);
      parts.push(`<path d="${path(q)}" fill="${color}" fill-opacity="0.8" stroke="${color}" stroke-width="1.5"/>`);
    }
    return { x: pts.reduce((s, q) => s + q.x, 0) / pts.length, y: Math.min(...pts.map((q) => q.y)) };
  };

  for (const r of regions) {
    const sel = r.id === selected;
    if ((r.kind === "grown" && r.spec.mode === "3d") || r.kind === "mask" || r.kind === "pores") {
      // through the volume (or from a file): this pane's slice of it, once it is grown (until then, only the selected one's box)
      const b = boxSpec(r.kind, r.spec);
      const inBox = r.spec.bbox && t >= r.spec.bbox[{ x: 0, y: 1, z: 2 }[keys.n]][0] && t < r.spec.bbox[{ x: 0, y: 1, z: 2 }[keys.n]][1];
      const m = inBox && sliceMask ? sliceMask(r, axis, t) : null;
      const top = drawMask(m, r.color);
      const fp = footprint(b, axis);
      if (sel && inBox) ring(ringPoints({ type: "rect", ...fp }, axis, t).map(px), r.color, { dashed: true, fill: 0, dim: true });
      const line = r.kind === "pores" ? poresLine(r.spec) : statsLine(r.stats);
      if (top) parts.push(labelSvg(top.x, top.y - 8, line ? `${r.name}: ${line}` : r.name, r.color));
      else if (sel) {
        const c = at(fp.cu, fp.cv - fp.hv);
        parts.push(labelSvg(c.x, c.y - 8, `${r.name} (${!r.spec.bbox ? tr("not grown yet") : inBox ? "\u2026" : tr("not on this slice")})`, r.color));
      }
      if (editing && top) {
        const c = at(fp.cu, fp.cv);
        handles.push({ kind: "region", id: r.id, what: "center", x: c.x, y: c.y });
        parts.push(`<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="${sel ? 5 : 3}" fill="${r.color}" stroke="${OUTLINE}" stroke-opacity="0.7" stroke-width="1.5"/>`);
      }
      continue;
    }
    if (r.kind === "grown") {
      const top = drawMask(r.mask, r.color);
      const b = boxSpec(r.kind, r.spec);
      const onPlane = axis === r.spec.plane && top;
      if (sel && axis === r.spec.plane) {
        const fp = footprint(b, axis);
        ring(ringPoints({ type: "rect", ...fp }, axis, t).map(px), r.color, { dashed: true, fill: 0, dim: true });
      }
      const label = statsLine(r.stats) ? `${r.name}: ${statsLine(r.stats)}` : r.name;
      if (top) parts.push(labelSvg(top.x, top.y - 8, label, r.color));
      else if (sel && axis === r.spec.plane) {
        const fp = footprint(b, axis), c = at(fp.cu, fp.cv - fp.hv);
        parts.push(labelSvg(c.x, c.y - 8, tr("{name} (not on this slice)", { name: r.name }), r.color));
      }
      if (editing && onPlane) {
        const fp = footprint(b, axis), c = at(fp.cu, fp.cv);
        handles.push({ kind: "region", id: r.id, what: "center", x: c.x, y: c.y });
        parts.push(`<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="${sel ? 5 : 3}" fill="${r.color}" stroke="${OUTLINE}" stroke-opacity="0.7" stroke-width="1.5"/>`);
      }
      continue;
    }
    if (isSlice(r.kind)) {
      const secs = sliceSections(r.kind, r.spec, axis, t);
      if (!secs.length && !sel) continue;
      const label = statsLine(r.stats) ? `${r.name}: ${statsLine(r.stats)}` : r.name;
      const fp = footprint(r.spec, axis, sp, r.kind);
      const all = [];
      for (const s of secs) {
        const pts = ringPoints(s, axis, t, 72).map(px);
        ring(pts, r.color, { sel, fill: axis === r.spec.plane ? 0.14 : 0.5 });
        all.push(...pts);
      }
      if (sel) {
        const box = ringPoints({ type: "rect", ...fp }, axis, t).map(px);
        ring(box, r.color, { dashed: true, fill: 0, dim: true });
        if (!all.length) all.push(...box);
      }
      const top = { x: all.reduce((a, q) => a + q.x, 0) / all.length, y: Math.min(...all.map((q) => q.y)) };
      parts.push(labelSvg(top.x, top.y - 8, secs.length ? label : tr("{name} (not on this slice)", { name: r.name }), r.color));
      if (!editing) continue;
      const c = at(fp.cu, fp.cv);
      handles.push({ kind: "region", id: r.id, what: "center", x: c.x, y: c.y });
      if (sel) handle(c, r.color, true);
      else parts.push(`<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="3" fill="${r.color}" stroke="${OUTLINE}" stroke-opacity="0.7" stroke-width="1.5"/>`);
      if (!sel || !r.editable) continue;
      for (const [a, side, p] of [
        [keys.u, -1, at(fp.cu - fp.hu, fp.cv)], [keys.u, 1, at(fp.cu + fp.hu, fp.cv)],
        [keys.v, -1, at(fp.cu, fp.cv - fp.hv)], [keys.v, 1, at(fp.cu, fp.cv + fp.hv)],
      ]) {
        handles.push({ kind: "region", id: r.id, what: "face", a, side, x: p.x, y: p.y });
        handle(p, r.color, false);
      }
      if (r.kind === "polygon" && axis === r.spec.plane && secs.length) {
        r.spec.points.forEach(([u, v], i) => {
          const p = at(u, v);
          handles.push({ kind: "region", id: r.id, what: "point", i, x: p.x, y: p.y });
          parts.push(`<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="4" fill="${r.color}" stroke="${OUTLINE}" stroke-opacity="0.75" stroke-width="1.5"/>`);
        });
      }
      continue;
    }
    const sec = crossSection(r.kind, r.spec, axis, t, sp);
    if (!sec && !sel) continue;
    const label = statsLine(r.stats) ? `${r.name}: ${statsLine(r.stats)}` : r.name;
    let top;
    if (sec) {
      const pts = ringPoints(sec, axis, t, 72).map(px);
      ring(pts, r.color, { sel });
      top = { x: pts.reduce((s, q) => s + q.x, 0) / pts.length, y: Math.min(...pts.map((q) => q.y)) };
    }
    const fp = footprint(r.spec, axis, sp);
    if (sel) {
      const box = ringPoints({ type: "rect", ...fp }, axis, t).map(px);
      ring(box, r.color, { dashed: true, fill: 0, dim: true });
      if (!top) top = { x: box.reduce((s, q) => s + q.x, 0) / 4, y: Math.min(...box.map((q) => q.y)) };
    }
    parts.push(labelSvg(top.x, top.y - 8, sec ? label : tr("{name} (not on this slice)", { name: r.name }), r.color));
    if (!editing) continue;
    const c = at(fp.cu, fp.cv);
    handles.push({ kind: "region", id: r.id, what: "center", x: c.x, y: c.y });
    if (sel) handle(c, r.color, true);
    else parts.push(`<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="3" fill="${r.color}" stroke="${OUTLINE}" stroke-opacity="0.7" stroke-width="1.5"/>`);
    if (!sel || !r.editable) continue;
    // the turning handle: above the footprint, on a stalk from the centre
    const top_ = at(fp.cu, fp.cv - fp.hv), up = Math.hypot(top_.x - c.x, top_.y - c.y) || 1;
    const tp = { x: top_.x + ((top_.x - c.x) / up) * 22, y: top_.y + ((top_.y - c.y) / up) * 22 };
    parts.push(`<line x1="${c.x.toFixed(1)}" y1="${c.y.toFixed(1)}" x2="${tp.x.toFixed(1)}" y2="${tp.y.toFixed(1)}" stroke="${r.color}" stroke-opacity="0.6" stroke-width="1.2" stroke-dasharray="2 3"/>`,
      `<circle cx="${tp.x.toFixed(1)}" cy="${tp.y.toFixed(1)}" r="6.5" fill="none" stroke="${OUTLINE}" stroke-opacity="0.7" stroke-width="3.5"/>`,
      `<circle cx="${tp.x.toFixed(1)}" cy="${tp.y.toFixed(1)}" r="6.5" fill="none" stroke="${r.color}" stroke-width="1.8" stroke-dasharray="9 3"/>`);
    handles.push({ kind: "region", id: r.id, what: "turn", x: tp.x, y: tp.y });
    if (r.spec.rotation) continue;   // (a turned shape is sized in the panel)
    for (const [a, side, p] of [
      [keys.u, -1, at(fp.cu - fp.hu, fp.cv)], [keys.u, 1, at(fp.cu + fp.hu, fp.cv)],
      [keys.v, -1, at(fp.cu, fp.cv - fp.hv)], [keys.v, 1, at(fp.cu, fp.cv + fp.hv)],
    ]) {
      handles.push({ kind: "region", id: r.id, what: "face", a, side, x: p.x, y: p.y });
      handle(p, r.color, false);
    }
  }
  if (grow) {
    const top = drawMask(grow, grow.color);
    if (top && grow.label) parts.push(labelSvg(top.x, top.y - 8, grow.label, grow.color));
  }
  if (draft?.open) {   // (a polygon being clicked out: its corners so far, joined)
    const pts = draft.pts.map(([u, v]) => at(u, v));
    if (pts.length > 1) parts.push(`<path d="M${pts.map((q) => `${q.x.toFixed(1)},${q.y.toFixed(1)}`).join("L")}" fill="none" stroke="#ffd84a" stroke-width="1.6" stroke-dasharray="6 5"/>`);
    pts.forEach((q, i) => parts.push(`<circle cx="${q.x.toFixed(1)}" cy="${q.y.toFixed(1)}" r="${i === 0 && pts.length >= 3 ? 6 : 3.5}" fill="#ffd84a" fill-opacity="${i === 0 ? 0.5 : 1}" stroke="${OUTLINE}" stroke-opacity="0.7" stroke-width="1.5"/>`));
  } else if (draft) {
    for (const sec of isSlice(draft.kind) ? sliceSections(draft.kind, draft.spec, axis, t) : [crossSection(draft.kind, draft.spec, axis, t, sp)].filter(Boolean)) {
      ring(ringPoints(sec, axis, t, 72).map(px), "#ffd84a", { dashed: true });
    }
  }
  return { svg: parts.join(""), handles };
}
