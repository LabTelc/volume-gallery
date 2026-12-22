// The drawing of regions of interest and pinned notes in a slice pane: SVG strings in the pane's pixels, like
// paneMeasureSvg in measure.js. No DOM: unit-tested. Regions live on axis-aligned slices, so a pane shows the
// regions of its own plane that lie on the slice it shows; a note shows on the slice its point is on.

import { tr } from "../i18n.js";
import { labelSvg, onSlice } from "./measure.js";
import { planeToPixel } from "./geometry.js";
import { roiOutline } from "./roi.js";
import { sliceRegionStats, statsSummary } from "./stats-catalogue.js";
import { shortNote } from "./notes.js";

const OUTLINE = "#000";
const ROI_COLOR = "#ff9f43", ROI_SELECTED = "#ffd84a", NOTE_COLOR = "#7ac7ff";

/** The one-line statistics beside a slice region's name: "mean … · area", as a region's (or nothing before they are known). */
export function roiLine(stats, unit) {
  return stats ? statsSummary(sliceRegionStats(stats, unit), unit) : "";
}

/**
 * Regions (and the one being drawn) of a pane.
 * @param {object} o
 * @param {object} o.geom  the pane's PaneGeometry
 * @param {object[]} o.rois  the state's regions
 * @param {number|null} [o.selected]
 * @param {{shape, axis, pts}|null} [o.draft]  a rectangle or ellipse being dragged out (not yet a region)
 * @param {{pts: object[], axis: string}|null} [o.pendingPoly]  a polygon being clicked together
 * @param {object|null} [o.rubber]  the point under the pointer while a polygon is being made
 * @param {(id: number) => object|undefined} [o.statsOf]
 * @returns {{svg: string, handles: object[]}} handles: [{ kind: "roi", id, end, x, y }] for the points that can be dragged
 */
export function paneRoiSvg({ geom, rois, selected = null, draft = null, pendingPoly = null, rubber = null, statsOf = () => undefined, unit, width, height, view, ppv, flip }) {
  const parts = [];
  const handles = [];
  const px = (p) => {
    const { a, b } = geom.project(p);
    return planeToPixel(a, b, width, height, view, ppv, flip);
  };
  const path = (pts, close) => `M${pts.map((q) => `${q.x.toFixed(1)},${q.y.toFixed(1)}`).join("L")}${close ? "Z" : ""}`;
  const draw = (pts, color, { dashed = false, fill = true, close = true, sel = false } = {}) => {
    const d = path(pts, close);
    const dash = dashed ? ` stroke-dasharray="6 5"` : "";
    parts.push(`<path d="${d}" fill="none" stroke="${OUTLINE}" stroke-opacity="0.7" stroke-width="${sel ? 4.5 : 3.5}"${dash}/>`,
      `<path d="${d}" fill="${fill ? color : "none"}" fill-opacity="0.12" stroke="${color}" stroke-width="${sel ? 2.2 : 1.5}"${dash}/>`);
  };
  const square = (pt, color, sel) => parts.push(
    `<rect x="${(pt.x - 4.5).toFixed(1)}" y="${(pt.y - 4.5).toFixed(1)}" width="9" height="9" fill="${color}" fill-opacity="0.35" stroke="${OUTLINE}" stroke-opacity="0.7" stroke-width="3"/>`,
    `<rect x="${(pt.x - 4.5).toFixed(1)}" y="${(pt.y - 4.5).toFixed(1)}" width="9" height="9" fill="none" stroke="${color}" stroke-width="${sel ? 2.4 : 1.8}"/>`);
  const topOf = (pts) => ({ x: pts.reduce((s, q) => s + q.x, 0) / pts.length, y: Math.min(...pts.map((q) => q.y)) });

  for (const roi of rois) {
    if (roi.axis !== geom.axis || !onSlice(geom, roi.pts[0])) continue;
    const sel = roi.id === selected;
    const color = sel ? ROI_SELECTED : ROI_COLOR;
    const outline = roiOutline(roi, 64).map(px);
    draw(outline, color, { sel });
    roi.pts.forEach((p, i) => {
      const pt = px(p);
      handles.push({ kind: "roi", id: roi.id, end: i, x: pt.x, y: pt.y });
      square(pt, color, sel);
    });
    const top = topOf(outline);
    const line = roiLine(statsOf(roi.id), unit);
    parts.push(labelSvg(top.x, top.y - 8, line ? `${roi.name}: ${line}` : roi.name, color));
  }
  if (draft && draft.axis === geom.axis) {
    const outline = roiOutline({ ...draft, id: 0 }, 64).map(px);
    draw(outline, ROI_SELECTED, { dashed: true });
  }
  if (pendingPoly && pendingPoly.axis === geom.axis && pendingPoly.pts.length) {
    const chain = (rubber ? [...pendingPoly.pts, rubber] : pendingPoly.pts).map(px);
    draw(chain, ROI_SELECTED, { dashed: true, fill: chain.length > 2, close: false });
    pendingPoly.pts.forEach((p, i) => {
      const pt = px(p);
      handles.push({ kind: "roi-pending", id: null, end: i, x: pt.x, y: pt.y });
      square(pt, ROI_SELECTED, i === 0 && pendingPoly.pts.length >= 3); // the first one closes the polygon
    });
  }
  return { svg: parts.join(""), handles };
}

/**
 * The notes of a pane: a pin at the point and the text beside it, for the notes on the slice the pane shows.
 * @returns {{svg: string, handles: object[]}} handles: [{ kind: "note", id, end: 0, x, y }]
 */
export function paneNotesSvg({ geom, notes, selected = null, width, height, view, ppv, flip }) {
  const parts = [];
  const handles = [];
  for (const n of notes) {
    if (!onSlice(geom, n.p)) continue;
    const { a, b } = geom.project(n.p);
    const pt = planeToPixel(a, b, width, height, view, ppv, flip);
    const sel = n.id === selected;
    const color = sel ? ROI_SELECTED : NOTE_COLOR;
    handles.push({ kind: "note", id: n.id, end: 0, x: pt.x, y: pt.y });
    parts.push(
      `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="${sel ? 6.5 : 5.5}" fill="${color}" stroke="${OUTLINE}" stroke-opacity="0.8" stroke-width="2"/>`,
      `<circle cx="${pt.x.toFixed(1)}" cy="${pt.y.toFixed(1)}" r="1.8" fill="${OUTLINE}" fill-opacity="0.8"/>`);
    const text = n.text ? shortNote(n.text) : tr("Note {id}", { id: n.id });
    parts.push(labelSvg(pt.x + 10, pt.y + 4, text, color, "start"));
  }
  return { svg: parts.join(""), handles };
}
