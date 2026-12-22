// "Regions" of the viewer's Tools menu (a floating panel, see pages/volume.js): named 3D regions of the volume, kept on the
// server (backend/app/routers/regions.py) with a colour, a description and the statistics of the voxels inside them.
// Shapes are drawn in a slice pane (Box: a rectangle; Sphere and Cylinder: from the centre out) and edited with handles
// there or with the fields here; region-geom.js does the geometry, region-svg.js the drawing in the panes, and
// overlay-3d.js the wireframes over the 3D view.
//
// Grow: a click in a slice pane is the seed. The slice is read at full resolution (region-grow.js): Otsu's threshold of the
// square around the click gives the range of values taken in (the click's side of it), a tolerance slider moves it, and the
// flood fill of the slice from the click is the live preview. Saving sends the recipe (seed, range, connectivity); the
// server grows it again on the voxels and measures it. Saved grown regions are drawn from the server's mask.
// "Grow in 3D" sends the same recipe with a level: a task on the Queue page grows it through the volume (6- or
// 26-connected) and keeps its mask; the panes then ask for the slice of it they show (region-masks.js).
//
// The regions and what the person chose (which are hidden, which is selected) live on the SliceViews object
// (`regionsData`), so the panel opened again shows the same, and the regions stay drawn after the panel closes (without
// handles). Hiding a region is for this viewer only; "Shown when the volume opens" is the region's stored default.
//
// A shape can be turned (the round handle above it in a pane, or the Turn angles here). Import makes regions of a label
// volume (a task on the Queue page: one region per label value; kind "mask"). Export downloads one region's voxels (NRRD,
// TIFF) or all of them as OME-Zarr labels; "Create mesh…" opens Create mesh inside the region. "In 3D" draws the shown
// regions inside the 3D rendering (region-labels-3d.js).
import { locale, lowerLabel, tn, tr } from "../i18n.js";
import { groupCharts } from "./stats-charts.js";
import { GROUPS, loadCatalogue, statsRows, statsTable } from "./stats-catalogue.js";
import { EYE_OPEN, EYE_SHUT } from "./measure-ui.js";
import { api, escapeHtml } from "../api.js";
import { downloadBlob } from "../export-image.js";
import { levelLabel } from "../task-format.js";
import { formatPower } from "./measure-kinds.js";
import { PaneGeometry } from "./geometry.js";
import { PLANE_KEYS, formatValue } from "./roi.js";
import { around, autoRange, extent, floodFill, otsu } from "./region-grow.js";
import { maskUrl, regionDisplay } from "./region-display.js";
import { poresLine, settingsLine } from "./pores.js";
import {
  AUTO_STATS_VOXELS, AXES, COLORS, KIND_LABELS, REGION_KINDS, SLICE_KINDS, isSlice, boxSpec, boxVoxels, clampCentre, cleanShape, eulerFromQuat, quatFromEuler,
  kindLabel, regionFromRoi, regionsCsv, sameSlice, sizeText, statsLine, withKind,
} from "./region-geom.js";

const POLL_MS = 2000;
export const TOOLS = [["rectangle", tr("Rectangle"), tr("Drag a rectangle in a slice pane: a slice region on that slice (its thickness, in slices, is set below)")],
  ["ellipse", tr("Ellipse"), tr("Drag the rectangle around an ellipse in a slice pane: a slice region on that slice")],
  ["polygon", tr("Polygon"), tr("Click the corners in a slice pane; click the first one again (or Enter) to close it. Backspace: take the last corner back")],
  ["grow", tr("Grow"), tr("Click a voxel in a slice pane: the region grows over the connected voxels of similar value on that slice (Grown on slice; Grow in 3D continues it through the volume)")],
  ["box", tr("Box"), tr("Drag a rectangle in a slice pane: a box as deep as it is wide")],
  ["sphere", tr("Sphere"), tr("Drag from the centre outwards in a slice pane: a sphere (an ellipsoid once its sizes differ)")],
  ["cylinder", tr("Cylinder"), tr("Drag from the centre outwards in a slice pane: a cylinder along that pane's normal, as long as it is wide")]];
const SLICE_TOOLS = new Set(["rectangle", "ellipse", "polygon", "grow"]);   // (then a gap: the 3D shapes)
const STATE_TEXT = { queued: tr("Waiting on the Queue page…"), running: tr("Computing…") };

const num = (v) => String(+Number(v).toFixed(2));
const sig = (v) => String(+Number(v).toPrecision(6));
const GROW_SIDE = 4096;          // the grow preview and the masks shown read slices of at most this many pixels a side
const PREVIEW_COLOR = "#ffd84a";
const AXIS_IX = { x: 0, y: 1, z: 2 };
const GROW_VOXELS = 512_000_000;  // growing in 3D starts with the finest level of at most so many voxels (any level can be chosen)
const hasShape = (r) => r.kind !== "grown" && r.kind !== "mask" && r.kind !== "pores";
const is3d = (r) => r.kind === "grown" && r.spec.mode === "3d";
const IMPORT_TYPES = ".vgobj,.tif,.tiff,.zip,.nrrd,.nhdr,.nii,.gz";
const STYLES_3D = [["off", tr("Off")], ["tint", tr("Tinted")], ["surface", tr("Surface")]];


/**
 * @param {HTMLElement} host  where the panel is drawn (its content is replaced)
 * @param {import("./slice-views.js").SliceViews} views
 * @param {object} o
 * @param {{volumeId: number, title: string, role: string, levels?: number}} o.dataset  levels: the coarsest level's index
 * @param {boolean} [o.readOnly]   the desktop viewer: nothing is changed
 * @param {boolean} [o.toolbar]    its own row of drawing tools (false: the tool bar of regions-panel.js picks them,
 *                                 through `views.regionsTool` {setTool, tool, canAdd, importRois} while this is mounted)
 * @returns {() => void} unmount
 */
export function mountRegions(host, views, { dataset, readOnly = false, toolbar = true }) {
  const st = views.state;
  const volumeId = dataset.volumeId;
  const canAdd = dataset.role !== "guest" && !readOnly;
  const { data, publish, replace, load: loadList } = regionDisplay(views, dataset);   // (what the panes and the 3D view draw)
  let grow = null;        // the grow preview: {axis, seed, geom, plane, su, sv, value, split, lowest, highest, tol, lo, hi, conn, fill}
  let growToken = 0;
  let destroyed = false;
  let message = "";
  let pollTimer = 0;
  const saving = new Map();   // region id -> a PATCH on its way (the next change waits for it)
  let importTask = data.importTask ?? null;   // the last import asked for here: {id, status, ...}
  let importTimer = 0;
  let exportFormat = data.exportFormat ?? "nrrd";
  loadCatalogue(api).then(() => { if (!destroyed) drawStats(); });   // (the server's statistics catalogue: its labels and titles; the built-in copy until then)

  host.innerHTML = `<div class="regions-tool">
    <div class="filter-note" data-role="msg" hidden></div>
    ${canAdd && toolbar ? `<div class="regions-tools" role="group" aria-label="${tr("Draw a region")}">
      <span class="ctl-row-label">${tr("Add")}</span>
      ${TOOLS.map(([k, label, title], i) => `${i && SLICE_TOOLS.has(TOOLS[i - 1][0]) && !SLICE_TOOLS.has(k) ? `<span class="regions-tools-gap" aria-hidden="true"></span>` : ""}<button type="button" class="ctl-mini-btn" data-tool="${k}" aria-pressed="false" title="${escapeHtml(title)}">${label}</button>`).join("")}
    </div>
    <div class="filter-note" data-role="hint" hidden></div>` : ""}
    <div class="regions-list" data-role="list"></div>
    <div data-role="detail"></div>
    <div class="regions-foot" data-role="foot-show">
      <label class="ctl-toggle-row" title="${tr("Draw the regions in the slice views and over the 3D view")}">
        <span class="ctl-row-label ctl-toggle-label">${tr("Show regions")}</span>
        <input type="checkbox" class="ctl-toggle-input" data-role="show-all" ${data.showAll ? "checked" : ""}>
        <span class="ctl-toggle-track"></span>
      </label>
      <button type="button" class="ctl-mini-btn" data-role="csv" title="${tr("The regions and their statistics as a CSV file")}">${tr("Download CSV")}</button>
    </div>
    <div class="regions-foot">
      <label class="ctl-select-row" title="${tr("The shown regions inside the 3D rendering, in their colours (at most 8: the selected one first). Surface: the region's surface; Tinted: the visible material inside it. Like everything in the 3D view, material in front hides a region inside the sample: lower the density or the transfer function's opacity, or crop, to see it")}">
        <span class="ctl-row-label">${tr("In 3D")}</span>
        <select class="ctl-select-input" data-role="style3d">${STYLES_3D.map(([k, l]) => `<option value="${k}" ${k === data.style3d ? "selected" : ""}>${l}</option>`).join("")}</select>
      </label>
    </div>
    <div class="regions-foot">
      <label class="ctl-select-row" title="${tr("What Export all saves. Voxels: every region as OME-Zarr labels (one label image per region) in a ZIP, at the level chosen next to Export (the full resolution when none is chosen). VG objects: every shape in one file, by its position and size, to import into any dataset (grown and imported regions have no shape and are left out)")}">
        <span class="ctl-row-label">${tr("All")}</span>
        <select class="ctl-select-input" data-role="export-all-format">
          <option value="zarr" ${data.exportAllFormat === "object" ? "" : "selected"}>${tr("Voxels (Zarr ZIP)")}</option>
          <option value="object" ${data.exportAllFormat === "object" ? "selected" : ""}>${tr("VG objects")}</option>
        </select>
      </label>
      <button type="button" class="ctl-mini-btn" data-role="export-all" title="${tr("Download every region in the chosen format")}">${tr("Export all")}</button>
      ${canAdd ? `<button type="button" class="ctl-mini-btn" data-role="import" title="${tr("Bring back regions exported here (one region, or the ZIP of Export all), place a VG object (.vgobj: a shape by its position and size, from any dataset), or make regions of a label volume: a TIFF stack (one file, or a ZIP of TIFF slices as the exports make), NRRD (3D Slicer's .seg.nrrd too) or NIfTI file of the volume's size (or of one of its levels); each label value becomes a region")}">${tr("Import…")}</button>
      <input type="file" data-role="import-file" accept="${IMPORT_TYPES}" hidden>` : ""}
    </div>
    <div class="filter-note" data-role="import-note" hidden></div>
  </div>`;
  const $ = (role) => host.querySelector(`[data-role="${role}"]`);

  const regionOf = (id) => data.list.find((r) => r.id === id);

  // ------------------------------------------------------------------------------------------------ import, export

  async function startImport(file) {
    say("");
    importTask = { status: "uploading", progress: 0, filename: file.name };
    drawImport();
    try {
      importTask = data.importTask = await api.importRegions(volumeId, file, (f) => { if (importTask?.status === "uploading") { importTask.progress = f; drawImport(); } });
    } catch (err) {
      importTask = data.importTask = null;
      drawImport();
      failed(err);
      return;
    }
    drawImport();
    pollImport();
  }

  function pollImport() {
    clearTimeout(importTimer);
    if (destroyed || !importTask?.id || importTask.status === "ready" || importTask.status === "failed") return;
    importTimer = setTimeout(async () => {
      try { importTask = data.importTask = await api.getTask(importTask.id); } catch (_) { /* (next time) */ }
      if (destroyed) return;
      drawImport();
      if (importTask.status === "ready") load();
      pollImport();
    }, POLL_MS);
  }

  function drawImport() {
    const el = $("import-note");
    const t = importTask;
    el.hidden = !t;
    if (!t) return;
    const name = escapeHtml(t.params?.filename ?? t.filename ?? tr("the file"));
    let text;
    if (t.status === "uploading") text = tr("Sending {name}… {x} %", { name, x: Math.round((t.progress || 0) * 100) });
    else if (t.status === "queued") text = tr("Importing {name}: waiting on the Queue page…", { name });
    else if (t.status === "running") text = tr("Importing {name}…{x}", { name, x: t.progress_total ? ` ${Math.round((100 * t.progress_done) / t.progress_total)} %` : "" });
    else if (t.status === "ready") text = `${tr("Imported {name}.", { name })} <button type="button" class="link-btn" data-act="import-ok">${tr("OK")}</button>`;
    else text = `${escapeHtml((t.status_log || []).slice(-1)[0]?.replace(/^\S+\s+\S+\s+/, "") ?? tr("The import failed"))} <button type="button" class="link-btn" data-act="import-ok">${tr("OK")}</button>`;
    el.innerHTML = text;
    el.classList.toggle("filter-unavailable", t.status === "failed");
  }

  /** Downloads a region (or with null every region): the server gives a URL with a token in it, which the browser opens. */
  /** The export format for a region: a VG object only for a shape (a grown or imported region is voxels). */
  const formatFor = (r) => (exportFormat === "object" && !hasShape(r) ? "nrrd" : exportFormat);

  async function exportRegion(id) {
    say(id == null ? tr("Preparing the regions…") : tr("Preparing the file…"));
    try {
      const level = data.exportLevel ?? 0;
      const { url, left_out: leftOut } = await api.exportRegion(volumeId, id, { format: id == null ? data.exportAllFormat ?? "zarr" : formatFor(regionOf(id)), level });
      say(leftOut ? tn(leftOut, "{n} grown or imported region has no shape and is not in the file.", "{n} grown or imported regions have no shape and are not in the file.") : "");
      const a = document.createElement("a");
      a.href = url;
      a.rel = "noopener";
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (err) {
      failed(err);
    }
  }

  /** Create mesh inside the region: a grown region's range is the threshold. */
  function meshOf(r) {
    views.meshRequest = { regionId: r.id, ...(r.kind === "grown" ? { lo: r.spec.lo, hi: r.spec.hi } : r.kind === "pores" ? { lo: r.spec.lo ?? -Infinity, hi: r.spec.hi, sigma: r.spec.sigma } : {}) };
    window.dispatchEvent(new CustomEvent("vg:open-tool", { detail: { tool: "mesh" } }));
  }

  function hooks() {
    return destroyed ? null : { tool: data.tool, onCreate, onChange, onSelect: select, onCancel: () => setTool(null), onDelete: remove, onSeed };
  }

  function setTool(tool) {
    data.tool = canAdd ? tool : null;
    if (data.tool !== "grow" && grow) { grow = null; growToken++; st.setRegionGrow(null); drawDetail(true); }
    if (data.tool && st.measuring) st.setMeasuring(false);   // (one tool takes the clicks at a time)
    st.setRegionEdit(hooks());
    drawTools();
  }

  function say(text) {
    message = text;
    const el = $("msg");
    el.hidden = !text;
    el.textContent = text;
    el.classList.toggle("filter-unavailable", !!text);
  }

  function failed(err) {
    say(String(err?.message ?? err));
  }

  // ------------------------------------------------------------------------------------------------ server

  async function load() {
    try {
      await loadList();
      if (destroyed) return;
      say("");
      if (views.pendingRoiImport) await importRois(views.pendingRoiImport.splice(0));   // (says what it saved)
    } catch (err) {
      failed(err);
    }
    publish();
    drawAll();
    schedulePoll();
  }

  /**
   * The slice regions a link or saved view brought (roi=, kept in the viewer until now) saved as regions: those already
   * saved (the same shape) are not saved twice; each one saved leaves the viewer's list.
   */
  async function importRois(rois) {
    if (!canAdd || !rois.length) return;
    let saved = 0, skipped = 0;
    for (const roi of rois) {
      const want = regionFromRoi(roi);
      try {
        if (data.list.some((r) => sameSlice(r, want))) skipped++;
        else {
          const r = await api.createRegion(volumeId, { ...want, color: COLORS[data.list.length % COLORS.length] });
          replace(r);
          saved++;
        }
        st.removeRoi(roi.id);
      } catch (err) {
        failed(err);
        return;
      }
    }
    say(`${tn(saved, "{n} slice region saved.", "{n} slice regions saved.")}${skipped ? ` ${tr("Already there: {skipped}.", { skipped })}` : ""}`);
  }

  async function onCreate(kind, spec) {
    const n = data.list.length + 1;
    const body = {
      name: `${{ ...KIND_LABELS, ellipsoid: tr("Sphere") }[kind]} ${n}`, kind,
      spec: kind === "grown" ? spec : clampCentre(spec, st.dims, kind), color: COLORS[(n - 1) % COLORS.length],
    };
    setTool(null);
    try {
      const r = await api.createRegion(volumeId, body);
      replace(r);
      data.selected = r.id;
      say("");
      publish();
      drawAll();
      autoStats(r);
      schedulePoll();
    } catch (err) {
      failed(err);
    }
  }

  /** A shape changed in a pane (`final`: the drag ended) or in the fields. */
  function onChange(id, spec, final) {
    const r = regionOf(id);
    if (!r || !r.can_edit) return;
    r.spec = spec;
    r.stats = null;
    r.stats_state = "none";
    publish();
    drawList();
    if (final) {
      drawDetail(true);
      save(id, { spec });
    } else {
      drawShapeFields();
    }
  }

  async function save(id, patch) {
    const before = saving.get(id);
    const job = (async () => {
      try { await before; } catch (_) { /* (reported by its own caller) */ }
      const r = await api.updateRegion(volumeId, id, patch);
      if (destroyed) return r;
      replace(r);
      say("");
      publish();
      drawList();
      drawDetail();
      if (patch.spec || patch.kind) autoStats(r);
      schedulePoll();
      return r;
    })();
    saving.set(id, job);
    try {
      await job;
    } catch (err) {
      await load();   // (back to what the server has; then why, which the reload would otherwise clear)
      failed(err);
    } finally {
      if (saving.get(id) === job) saving.delete(id);
    }
  }

  async function remove(id) {
    const r = regionOf(id);
    if (!r || !window.confirm(tr("Delete the region “{name}”?", { name: r.name }))) return;
    try {
      await api.deleteRegion(volumeId, id);
      data.list = data.list.filter((q) => q.id !== id);
      data.masks.delete(id);
      if (data.selected === id) data.selected = null;
      say("");
    } catch (err) {
      failed(err);
    }
    publish();
    drawAll();
  }

  /** Small regions get their statistics right away (a large one waits for "Compute", which may queue a task). */
  function autoStats(r) {
    if (!canAdd || r.kind === "mask" || r.kind === "pores" || r.stats_state !== "none" || boxVoxels(r.spec, r.kind) > AUTO_STATS_VOXELS) return;
    compute(r.id, 0);
  }

  /** `more`: {groups, referenceId} of the statistics besides the basic ones. */
  async function compute(id, level, more = {}) {
    const r = regionOf(id);
    if (!r) return;
    r.stats_state = "running";
    drawList();
    drawStats();
    try {
      replace(await api.computeRegionStats(volumeId, id, level, more));
      say("");
    } catch (err) {
      const q = regionOf(id);
      if (q) { q.stats_state = "failed"; q.stats_error = String(err?.message ?? err); }
    }
    if (destroyed) return;
    publish();
    drawList();
    drawStats();
    schedulePoll();
  }

  function schedulePoll() {
    clearTimeout(pollTimer);
    if (destroyed || !data.list.some((r) => r.task_id && (r.stats_state === "queued" || r.stats_state === "running"))) return;
    pollTimer = setTimeout(async () => {
      for (const r of data.list.filter((q) => q.task_id && (q.stats_state === "queued" || q.stats_state === "running"))) {
        try { replace(await api.getRegion(volumeId, r.id)); } catch (_) { /* (next time) */ }
      }
      if (destroyed) return;
      publish();
      drawList();
      drawStats();
      drawShapeFields();   // (a region grown meanwhile has its size now)
      schedulePoll();
    }, POLL_MS);
  }

  // ------------------------------------------------------------------------------------------------ grow

  /** A click in a pane with Grow chosen: read the slice through it, find the range, fill. */
  async function onSeed(axis, p) {
    const keys = PLANE_KEYS[axis];
    const seed = { x: 0, y: 0, z: 0 };
    for (const a of AXES) seed[a] = Math.min(Math.max(Math.floor(p[a]), 0), st.dims[a] - 1);
    const sp = st.spacing;
    const ext = Math.max(st.dims[keys.u] * sp[keys.u], st.dims[keys.v] * sp[keys.v]);
    let pixel = sp[keys.u] === sp[keys.v] ? sp[keys.u] : Math.min(sp[keys.u], sp[keys.v]);
    if (ext / pixel > GROW_SIDE) pixel = ext / GROW_SIDE;
    const pos = { x: seed.x + 0.5, y: seed.y + 0.5, z: seed.z + 0.5 };
    const geom = new PaneGeometry({ axis, R: st.R, psi: st.psi, pos, dims: st.dims, spacing: sp, pixel });
    const token = ++growToken;
    say(tr("Reading the slice…"));
    try {
      const { assembler } = await views.client.loadPlane(geom.spec(), { axis, channel: st.channel, priority: 2 });
      const plane = assembler?.plane;
      if (!plane?.data) throw new Error(tr("The slice could not be read"));
      if (destroyed || token !== growToken) return;
      const q = geom.project(pos);
      const su = Math.min(plane.width - 1, Math.max(0, Math.floor(q.a))), sv = Math.min(plane.height - 1, Math.max(0, Math.floor(q.b)));
      const value = plane.data[sv * plane.width + su];
      const split = otsu(around(plane, su, sv));
      const { lo: lowest, hi: highest } = extent(plane.data);
      grow = { axis, seed, geom, plane, su, sv, value, split, lowest, highest, tol: grow?.tol ?? 0, conn: grow?.conn ?? 4, lo: 0, hi: 0, fill: null,
        level: grow?.level ?? defaultGrowLevel(), limit: grow?.limit ?? null };
      say("");
      setAutoRange();
      refill();
      drawDetail(true);
    } catch (err) {
      if (token === growToken) failed(err);
    }
  }

  function setAutoRange() {
    const r = autoRange(grow.split ?? { t: grow.value, mu0: grow.value, mu1: grow.value }, grow.value, grow.lowest, grow.highest, grow.tol);
    grow.lo = r.lo;
    grow.hi = r.hi;
    grow.side = r.side;
  }

  /** The fill for the current range, shown in the panes (and its numbers in the panel). */
  function refill() {
    const g = grow;
    g.fill = floodFill(g.plane, g.su, g.sv, g.lo, g.hi, g.conn);
    if (!g.fill) { st.setRegionGrow(null); drawGrowResult(); return; }
    const f = g.fill, keys = PLANE_KEYS[g.axis];
    const p0 = g.geom.unproject(f.u0, f.v0), p1 = g.geom.unproject(f.u0 + f.w, f.v0 + f.h);
    const n = g.seed[keys.n];
    st.setRegionGrow({
      plane: g.axis, bits: f.bits, w: f.w, h: f.h, a0: p0[keys.u], a1: p1[keys.u], b0: p0[keys.v], b1: p1[keys.v], n0: n, n1: n + 1,
      url: maskUrl(f.bits, f.w, f.h, PREVIEW_COLOR), color: PREVIEW_COLOR, label: "preview",
    });
    drawGrowResult();
  }

  function growResultText() {
    const g = grow;
    if (!g.fill) return tr("The clicked value ({sig}) is outside the range.", { sig: sig(g.value) });
    const share = (100 * g.fill.count) / (g.plane.width * g.plane.height);
    const px = g.geom.pixel;
    return tr("{toLocaleString2} pixels · {formatPower} · {x} % of the slice · mean {formatValue}", { toLocaleString2: g.fill.count.toLocaleString(), formatPower: formatPower(g.fill.count * px * px, st.unit ?? "micrometer", 2), x: share < 0.1 ? share.toFixed(3) : share.toFixed(1), formatValue: formatValue(g.fill.mean) });
  }

  function drawGrowResult() {
    const el = $("grow-result");
    if (el && grow) { el.textContent = growResultText(); el.classList.toggle("filter-unavailable", !grow.fill); }
    for (const b of host.querySelectorAll('[data-act="grow-save"], [data-act="grow-3d"]')) b.disabled = !grow?.fill;
  }

  function growHtml() {
    const g = grow, keys = PLANE_KEYS[g.axis];
    const tolPct = Math.round(g.tol * 100);
    return `
      <div class="ctl-eyebrow ctl-subhead">${tr("Grow on {toUpperCase} slice {x}", { toUpperCase: g.axis.toUpperCase(), x: g.seed[keys.n] + 1 })}</div>
      <div class="filter-note">${tr("From voxel {x}, {y}, {z} (value {sig}). Otsu's threshold around it: {sig2}; {x2} Click another voxel to start again.", { x: g.seed.x, y: g.seed.y, z: g.seed.z, sig: escapeHtml(sig(g.value)), sig2: escapeHtml(sig(g.split?.t ?? g.value)), x2: g.side === "low" ? tr("the region takes the lower values.") : tr("the region takes the higher values.") })}</div>
      <div class="region-xyz region-range" title="${tr("The values taken in (both included)")}">
        <span class="ctl-row-label">${tr("Range")}</span>
        <input type="number" class="ctl-select-input" data-grow="lo" step="any" value="${sig(g.lo)}" aria-label="${tr("Lowest value")}">
        <input type="number" class="ctl-select-input" data-grow="hi" step="any" value="${sig(g.hi)}" aria-label="${tr("Highest value")}">
      </div>
      <label class="ctl-select-row region-tol" title="${tr("Moves the threshold by a share of the gap between the two classes' means: to the right takes in more")}">
        <span class="ctl-row-label">${tr("Tolerance")}</span>
        <input type="range" min="-50" max="50" step="1" value="${tolPct}" data-grow="tol" ${g.split ? "" : "disabled"}>
        <span class="region-tol-val" data-role="tol-val">${tolPct > 0 ? "+" : ""}${tolPct} %</span>
      </label>
      <label class="ctl-toggle-row" title="${tr("Off: voxels join through their sides only. On: through their corners too")}">
        <span class="ctl-row-label ctl-toggle-label">${tr("Corners connect")}</span>
        <input type="checkbox" class="ctl-toggle-input" data-grow="conn" ${g.conn === 8 ? "checked" : ""}>
        <span class="ctl-toggle-track"></span></label>
      <div class="filter-note" data-role="grow-result"></div>
      <div class="ctl-eyebrow ctl-subhead">${tr("Through the volume")}</div>
      <div class="ctl-select-row" title="${tr("The level the region is grown at: coarser is faster; its statistics can be computed at any level later")}">
        <span class="ctl-row-label">${tr("Level")}</span>
        <select class="ctl-select-input" data-grow="level">${levelOptions(g.level)}</select></div>
      <label class="ctl-select-row" title="${tr("Stop when the region would have more voxels than this (it has leaked out of the object); empty: no limit")}">
        <span class="ctl-row-label">${tr("Limit")}</span>
        <input type="number" class="ctl-select-input" data-grow="limit" min="1" step="1" placeholder="${tr("no limit")}" value="${g.limit ?? ""}"><span class="region-unit">${tr("voxels")}</span></label>
      <div class="filter-row region-actions">
        <button type="button" class="ctl-mini-btn primary" data-act="grow-3d" title="${tr("Grow the region from this voxel through the whole volume with this range: a task on the Queue page")}">${tr("Grow in 3D")}</button>
        <button type="button" class="ctl-mini-btn" data-act="grow-save" title="${tr("Save the region on this slice only; the server grows it again on the voxels of the slice and measures it")}">${tr("Save on this slice")}</button>
        <button type="button" class="ctl-mini-btn" data-act="grow-cancel">${tr("Cancel")}</button>
      </div>`;
  }

  /** The levels a region may be grown at in 3D, the finest that is small enough chosen (by default). */
  function defaultGrowLevel() {
    const levels = Math.max(0, Number(dataset.levels) || 0);
    let l = 0;
    while (l < levels && (st.dims.x * st.dims.y * st.dims.z) / 8 ** l > GROW_VOXELS) l++;
    return l;
  }

  function levelOptions(chosen) {
    const levels = Math.max(0, Number(dataset.levels) || 0);
    return Array.from({ length: levels + 1 }, (_, l) => {
      const n = Math.round((st.dims.x * st.dims.y * st.dims.z) / 8 ** l);
      return `<option value="${l}" ${l === chosen ? "selected" : ""}>${tr("{levelLabel} (~{x} voxels)", { levelLabel: escapeHtml(levelLabel(l)), x: n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e8 ? 0 : 1)} M` : n.toLocaleString() })}</option>`;
    }).join("");
  }

  async function grow3d() {
    const g = grow;
    if (!g?.fill) return;
    const spec = { seed: [g.seed.x, g.seed.y, g.seed.z], plane: g.axis, lo: g.lo, hi: g.hi, connectivity: g.conn, mode: "3d", level: g.level };
    if (g.limit) spec.max_voxels = g.limit;
    await onCreate("grown", spec);
  }

  async function saveGrow() {
    const g = grow;
    if (!g?.fill) return;
    const spec = { seed: [g.seed.x, g.seed.y, g.seed.z], plane: g.axis, lo: g.lo, hi: g.hi, connectivity: g.conn };
    await onCreate("grown", spec);
  }

  function growInput(el) {
    const g = grow;
    if (!g) return;
    const k = el.dataset.grow;
    if (k === "tol") {
      g.tol = Number(el.value) / 100;
      setAutoRange();
      $("tol-val").textContent = `${g.tol > 0 ? "+" : ""}${Math.round(g.tol * 100)} %`;
      for (const f of ["lo", "hi"]) { const i = host.querySelector(`[data-grow="${f}"]`); if (i) i.value = sig(g[f]); }
    } else if (k === "lo" || k === "hi") {
      const v = Number(el.value);
      if (!Number.isFinite(v)) return;
      g[k] = v;
    } else if (k === "conn") {
      g.conn = el.checked ? 8 : 4;
    } else if (k === "level") {
      g.level = Number(el.value);
      return;
    } else if (k === "limit") {
      const v = Math.round(Number(el.value));
      g.limit = el.value && v >= 1 ? v : null;
      return;
    }
    refill();
  }

  function select(id) {
    if (grow) setTool(null);
    if (data.selected === id) return;
    data.selected = id;
    publish();
    drawList();
    drawDetail(true);
    host.querySelector(`.region-row[data-id="${id}"]`)?.scrollIntoView({ block: "nearest" });
  }

  // ------------------------------------------------------------------------------------------------ drawing

  function drawTools() {
    if (!canAdd) return;
    for (const b of host.querySelectorAll("[data-tool]")) {
      const on = b.dataset.tool === data.tool;
      b.setAttribute("aria-pressed", String(on));
      b.classList.toggle("on", on);
    }
    const hint = $("hint");
    if (!hint) return;   // (the tool bar of regions-panel.js shows the tool and its hint)
    hint.hidden = !data.tool;
    hint.textContent = data.tool ? tr("{x} (Esc: stop).", { x: TOOLS.find((t) => t[0] === data.tool)[2] }) : "";
  }

  function stateText(r) {
    if (r.kind === "pores") {
      if (r.stats_state === "ready") return poresLine(r.spec);
      if (r.stats_state === "failed") return tr("analysis failed");
    }
    if (r.stats_state === "ready") return statsLine(r.stats) || tr("statistics ready");
    if (r.stats_state === "failed") return is3d(r) && !r.spec.bbox ? tr("growing failed") : tr("statistics failed");
    const verb = is3d(r) && !r.stats ? tr("growing") : tr("computing");
    if (STATE_TEXT[r.stats_state]) return r.progress != null ? `${verb}\u2026 ${Math.round(r.progress * 100)} %` : r.stats_state === "queued" ? tr("waiting on the Queue page") : `${verb}\u2026`;
    return tr("no statistics yet");
  }

  function drawList() {
    const box = $("list");
    if (!data.loaded) { box.innerHTML = `<div class="filter-note">${tr("Loading…")}</div>`; return; }
    if (!data.list.length) {
      box.innerHTML = `<div class="filter-note">${tr("No regions yet.{x}", { x: canAdd ? tr(" Choose a tool and draw in a slice pane (Polygon: click its corners; Grow: click a voxel), or Import a label volume.") : "" })}</div>`;
      return;
    }
    box.innerHTML = data.list.map((r) => {
      const hidden = data.hidden.has(r.id);
      return `<div class="region-row${r.id === data.selected ? " sel" : ""}${hidden ? " is-hidden" : ""}" data-id="${r.id}">
        <button type="button" class="region-eye" data-act="eye" aria-pressed="${!hidden}" title="${hidden ? tr("Show this region (in this viewer)") : tr("Hide this region (in this viewer)")}" aria-label="${hidden ? tr("Show region") : tr("Hide region")}">${hidden ? EYE_SHUT : EYE_OPEN}</button>
        <span class="region-swatch" style="background:${escapeHtml(r.color)}"></span>
        <button type="button" class="region-main" data-act="select">
          <span class="region-name">${escapeHtml(r.name)}</span>
          <span class="region-sub">${escapeHtml(kindLabel(r))} \u00b7 ${escapeHtml(stateText(r))}</span>
        </button>
      </div>`;
    }).join("");
  }

  function shapeFields(r) {
    const dis = r.can_edit ? "" : "disabled";
    const row = (label, key, values, title) => `
      <div class="region-xyz" title="${title}">
        <span class="ctl-row-label">${label}</span>
        ${AXES.map((a, i) => `<input type="number" class="ctl-select-input" data-field="${key}" data-i="${i}" step="1" value="${num(values[i])}" aria-label="${label} ${a}" ${dis}>`).join("")}
      </div>`;
    const turn = eulerFromQuat(r.spec.rotation);
    return `${row(tr("Centre"), "center", r.spec.center, tr("The centre, in voxels of the full resolution (x, y, z)"))}
      ${row(tr("Size"), "size", r.spec.half.map((h) => 2 * h), tr("The size along its own x, y and z (the volume's, when it is not turned), in voxels of the full resolution (a cylinder: its length along its axis, its diameters across)"))}
      <div class="region-xyz" title="${tr("Turned about the volume's X, then Y, then Z axis, in degrees (in physical space: with the voxel size). In a pane: drag the round handle above the shape (Shift: steps of 15°)")}">
        <span class="ctl-row-label">${tr("Turn")}</span>
        ${AXES.map((a, i) => `<input type="number" class="ctl-select-input" data-field="turn" data-i="${i}" step="1" min="-180" max="180" value="${num(turn[i])}" aria-label="${tr("Turn about {toUpperCase} in degrees", { toUpperCase: a.toUpperCase() })}" ${dis}>`).join("")}
      </div>
      <div class="filter-note" data-role="size-text">${escapeHtml(sizeText(r.kind, r.spec, st.spacing, st.unit ?? "micrometer"))}</div>`;
  }

  function grownFields(r) {
    const dis = r.can_edit ? "" : "disabled";
    const s = r.spec;
    const how = s.mode === "3d"
      ? tr("Grown through the volume at {lowerLabel} from voxel {join}.", { lowerLabel: escapeHtml(lowerLabel(levelLabel(s.level ?? 0))), join: s.seed.join(", ") })
      : tr("Grown on its slice from voxel {join}.", { join: s.seed.join(", ") });
    const limit = s.mode === "3d" ? `<label class="ctl-select-row" title="${tr("Stop when the region would have more voxels than this; empty: no limit. Changing it grows the region again")}">
        <span class="ctl-row-label">${tr("Limit")}</span>
        <input type="number" class="ctl-select-input" data-field="max_voxels" min="1" step="1" placeholder="${tr("no limit")}" value="${s.max_voxels ?? ""}" ${dis}><span class="region-unit">${tr("voxels")}</span></label>` : "";
    return `<div class="filter-note">${how}</div>
      <div class="region-xyz region-range" title="${tr("The values taken in (both included); changing them grows the region again")}">
        <span class="ctl-row-label">${tr("Range")}</span>
        <input type="number" class="ctl-select-input" data-field="lo" step="any" value="${sig(s.lo)}" aria-label="${tr("Lowest value")}" ${dis}>
        <input type="number" class="ctl-select-input" data-field="hi" step="any" value="${sig(s.hi)}" aria-label="${tr("Highest value")}" ${dis}>
      </div>
      <label class="ctl-toggle-row" title="${tr("Off: voxels join through their sides only. On: through their corners too")}">
        <span class="ctl-row-label ctl-toggle-label">${tr("Corners connect")}</span>
        <input type="checkbox" class="ctl-toggle-input" data-field="connectivity" ${s.connectivity === 8 ? "checked" : ""} ${dis}>
        <span class="ctl-toggle-track"></span></label>
      ${limit}
      <div class="filter-note" data-role="size-text">${escapeHtml(sizeText(r.kind, s, st.spacing, st.unit ?? "micrometer"))}</div>`;
  }

  function drawShapeFields() {
    const r = regionOf(data.selected);
    const box = $("shape");
    if (!r || !box) return;
    if (host.contains(document.activeElement) && box.contains(document.activeElement)) return;
    box.innerHTML = fieldsOf(r);
  }

  function sliceFields(r) {
    const dis = r.can_edit ? "" : "disabled";
    const k = PLANE_KEYS[r.spec.plane];
    return `<div class="region-xyz" title="${tr("The slice it is drawn on ({toUpperCase}, counted from 1) and how many slices it reaches through, centred on it", { toUpperCase: k.n.toUpperCase() })}">
        <span class="ctl-row-label">${tr("{toUpperCase} slice", { toUpperCase: r.spec.plane.toUpperCase() })}</span>
        <input type="number" class="ctl-select-input" data-field="slice" step="1" min="1" max="${st.dims[k.n]}" value="${r.spec.index + 1}" aria-label="${tr("Slice")}" ${dis}>
        <span class="ctl-row-label">${tr("Thickness")}</span>
        <input type="number" class="ctl-select-input" data-field="thickness" step="1" min="1" value="${r.spec.thickness}" aria-label="${tr("Thickness in slices")}" ${dis}>
      </div>
      <div class="filter-note" data-role="size-text">${escapeHtml(sizeText(r.kind, r.spec, st.spacing, st.unit ?? "micrometer"))}</div>`;
  }

  function fieldsOf(r) {
    if (r.kind === "grown") return grownFields(r);
    if (isSlice(r.kind)) return sliceFields(r);
    if (r.kind === "pores") return `<div class="filter-note">${escapeHtml(settingsLine(r.spec, levelLabel(r.spec.level ?? 0)))}</div>
      <button type="button" class="ctl-mini-btn" data-act="pores" title="${tr("Sizes, porosity along Z and the table of the pores: Tools > Pores")}">${tr("Open in Pores")}</button>`;
    if (r.kind === "mask") return `<div class="filter-note" data-role="size-text">${escapeHtml(sizeText(r.kind, r.spec, st.spacing, st.unit ?? "micrometer"))}</div>`;
    return shapeFields(r);
  }

  /** The groups that were computed, each under its name: its remark, its table, its charts. */
  function groupsHtml(s) {
    const unit = s.unit || "micrometer";
    return GROUPS.map(({ key, label, note }) => {
      if (!statsRows(s, { unit, group: key }).length) return "";
      const against = key === "reference" && s.settings?.reference ? tr("Against “{name}”.", { name: s.settings.reference.name }) : "";
      const charts = groupCharts(key, s, unit).map(([heading, remark, svg]) => `<div class="pores-head"><span class="ctl-eyebrow">${heading}</span><span class="filter-note">${remark}</span></div>${svg}`).join("");
      return `<details class="stats-group" data-group="${key}" ${data.shutGroups?.has(key) ? "" : "open"}><summary>${label}</summary>
        ${against || note ? `<div class="filter-note">${escapeHtml([against, note].filter(Boolean).join(" "))}</div>` : ""}
        ${statsTable(s, { unit, group: key, className: "region-stats" })}${charts}</details>`;
    }).join("");
  }

  /** What to compute besides the basic statistics, and the region SNR and CNR are taken against. */
  function moreHtml(r, busy) {
    const chosen = (data.groups ??= new Set());
    const others = data.list.filter((q) => q.id !== r.id && q.kind !== "pores");
    if (!others.some((q) => q.id === data.referenceId)) data.referenceId = others[0]?.id ?? null;
    if (!others.length) chosen.delete("reference");
    return `<details class="pores-more" data-role="more-stats" ${data.moreStats ? "open" : ""}><summary>${chosen.size ? tr("More statistics ({n} chosen)", { n: chosen.size }) : tr("More statistics")}</summary>
      ${GROUPS.map(({ key, label, title }) => `<label class="ctl-toggle-row" title="${key === "reference" && !others.length ? tr("Needs another region to compare with") : title}">
        <span class="ctl-row-label ctl-toggle-label">${label}</span>
        <input type="checkbox" class="ctl-toggle-input" data-stats-group="${key}" ${chosen.has(key) ? "checked" : ""} ${busy || (key === "reference" && !others.length) ? "disabled" : ""}>
        <span class="ctl-toggle-track"></span></label>${key === "reference" && chosen.has(key) ? `<label class="ctl-select-row"><span class="ctl-row-label">${tr("Compare with")}</span>
        <select class="ctl-select-input" data-role="reference" ${busy ? "disabled" : ""}>${others.map((q) => `<option value="${q.id}" ${q.id === data.referenceId ? "selected" : ""}>${escapeHtml(q.name)}</option>`).join("")}</select></label>` : ""}`).join("")}
      <div class="filter-note">${tr("They take about ten times as long; a large region at full resolution takes minutes, on the Queue page.")}</div>
    </details>`;
  }

  function statsHtml(r) {
    const s = r.stats;
    let body;
    if (r.stats_state === "ready" && s) {
      const when = new Date(s.computed_at).toLocaleString(locale());
      body = statsTable(s, { unit: s.unit || "micrometer", className: "region-stats", group: "basic",
        extra: [[tr("Level"), levelLabel(s.level), tr("The resolution level the statistics were computed at")], [tr("Computed"), when]] }) + groupsHtml(s);
    } else if (r.stats_state === "failed") {
      body = `<div class="filter-note filter-unavailable">${escapeHtml(r.stats_error || tr("The statistics could not be computed"))}</div>`;
    } else if (STATE_TEXT[r.stats_state]) {
      const what = is3d(r) && r.task_id && !r.stats ? (r.stats_state === "queued" ? tr("Waiting on the Queue page to grow through the volume…") : tr("Growing through the volume…")) : STATE_TEXT[r.stats_state];
      body = `<div class="filter-note">${what}${r.progress != null ? ` ${Math.round(r.progress * 100)} %` : ""}</div>`;
    } else {
      body = `<div class="filter-note">${r.updated_at !== r.created_at ? tr("Not computed for this shape yet.") : tr("Not computed yet.")}</div>`;
    }
    const busy = r.stats_state === "queued" || r.stats_state === "running";
    const levels = Math.max(0, Number(dataset.levels) || 0);
    const controls = canAdd && r.kind !== "pores" && !(is3d(r) && !r.spec.bbox) ? `${moreHtml(r, busy)}<div class="filter-row region-compute">
        <select class="ctl-select-input" data-role="level" title="${tr("The resolution the statistics are computed at (coarser: faster)")}" ${busy ? "disabled" : ""}>
          ${Array.from({ length: levels + 1 }, (_, l) => `<option value="${l}" ${l === data.level ? "selected" : ""}>${escapeHtml(levelLabel(l))}</option>`).join("")}
        </select>
        <button type="button" class="ctl-mini-btn" data-act="compute" ${busy ? "disabled" : ""} title="${tr("Compute the statistics of the voxels inside the region (a large region becomes a task on the Queue page)")}">${r.stats_state === "ready" ? tr("Compute again") : tr("Compute")}</button>
      </div>` : "";
    return body + controls;
  }

  function levelSelect(role, value, title) {
    const levels = Math.max(0, Number(dataset.levels) || 0);
    return `<select class="ctl-select-input" data-role="${role}" title="${escapeHtml(title)}">
      ${Array.from({ length: levels + 1 }, (_, l) => `<option value="${l}" ${l === value ? "selected" : ""}>${escapeHtml(levelLabel(l))}</option>`).join("")}
    </select>`;
  }

  function drawStats() {
    const r = regionOf(data.selected);
    const box = $("stats");
    if (r && box) box.innerHTML = statsHtml(r);
  }

  /** The selected region's fields. Left alone while one of them is being typed in, unless `force`. */
  function drawDetail(force = false) {
    const box = $("detail");
    if (grow) {
      if (!force && box.dataset.id === "grow" && box.contains(document.activeElement)) return;
      box.dataset.id = "grow";
      box.innerHTML = growHtml();
      drawGrowResult();
      return;
    }
    const r = regionOf(data.selected);
    if (!r) { box.innerHTML = ""; return; }
    if (!force && box.dataset.id === String(r.id) && box.contains(document.activeElement)) { drawStats(); return; }
    box.dataset.id = String(r.id);
    const dis = r.can_edit ? "" : "disabled";
    box.innerHTML = `
      <div class="ctl-eyebrow ctl-subhead">${escapeHtml(r.name)}</div>
      <label class="ctl-select-row"><span class="ctl-row-label">${tr("Name")}</span>
        <input type="text" class="ctl-select-input" data-field="name" maxlength="120" value="${escapeHtml(r.name)}" ${dis}></label>
      ${!hasShape(r) ? `<div class="ctl-select-row"><span class="ctl-row-label">${tr("Shape")}</span>
        <span class="region-grown-kind">${r.kind === "pores" ? escapeHtml(poresLine(r.spec)) || tr("Pores") : r.kind === "mask" ? tr("Imported from a file") : is3d(r) ? tr("Grown through the volume") : tr("Grown on one slice")}</span>
        <input type="color" data-field="color" value="${escapeHtml(r.color)}" title="${tr("Colour")}" aria-label="${tr("Colour")}" ${dis}></div>` : `<div class="ctl-select-row"><span class="ctl-row-label">${tr("Shape")}</span>
        <select class="ctl-select-input" data-field="kind" ${dis}>${(isSlice(r.kind) ? SLICE_KINDS : REGION_KINDS).map((k) => `<option value="${k}" ${k === r.kind ? "selected" : ""}>${KIND_LABELS[k]}</option>`).join("")}</select>
        ${r.kind === "cylinder" ? `<select class="ctl-select-input region-axis" data-field="axis" title="${tr("The cylinder's axis")}" ${dis}>${AXES.map((a) => `<option value="${a}" ${a === (r.spec.axis ?? "z") ? "selected" : ""}>${tr("along {toUpperCase}", { toUpperCase: a.toUpperCase() })}</option>`).join("")}</select>` : ""}
        <input type="color" data-field="color" value="${escapeHtml(r.color)}" title="${tr("Colour")}" aria-label="${tr("Colour")}" ${dis}>
      </div>`}
      <div data-role="shape">${fieldsOf(r)}</div>
      <label class="region-desc"><span class="ctl-row-label">${tr("Description")}</span>
        <textarea class="ctl-select-input" data-field="description" rows="3" maxlength="4000" ${dis}>${escapeHtml(r.description)}</textarea></label>
      ${r.can_edit ? `<label class="ctl-toggle-row" title="${tr("Whether the region is shown when somebody opens the volume (each viewer can still hide it)")}">
        <span class="ctl-row-label ctl-toggle-label">${tr("Shown when the volume opens")}</span>
        <input type="checkbox" class="ctl-toggle-input" data-field="visible" ${r.visible ? "checked" : ""}>
        <span class="ctl-toggle-track"></span></label>` : ""}
      <div class="ctl-eyebrow ctl-subhead">${tr("Statistics")}</div>
      <div data-role="stats">${statsHtml(r)}</div>
      <div class="filter-row region-actions">
        <button type="button" class="ctl-mini-btn" data-act="goto" title="${tr("Move the slice cursor to the region's centre")}">${tr("Go to")}</button>
        <button type="button" class="ctl-mini-btn" data-act="mesh" title="${r.kind === "grown" ? tr("Create mesh: the surface of a threshold inside this region (its range is the threshold)") : tr("Create mesh: the surface of a threshold inside this region")}">${tr("Create mesh…")}</button>
        ${r.can_edit ? `<button type="button" class="ctl-mini-btn danger" data-act="delete">${tr("Delete")}</button>` : ""}
        <span class="filter-note region-author">${r.created_by_name ? tr("by {created_by_name}", { created_by_name: escapeHtml(r.created_by_name) }) : ""}</span>
      </div>
      <div class="filter-row region-actions">
        <select class="ctl-select-input" data-role="export-format" title="${tr("NRRD: the region's box, with its place in the volume and the voxel size (gzip; opens in 3D Slicer, Fiji, napari). TIFF slices: a ZIP of one TIFF per slice of the whole volume, 255 inside and 0 outside (laid out as the volume's TIFF stack export). VG object: the shape itself, by its position and size, to import into any dataset as an editable shape")}">
          <option value="nrrd" ${formatFor(r) === "nrrd" ? "selected" : ""}>NRRD</option>
          <option value="tiff" ${formatFor(r) === "tiff" ? "selected" : ""}>${tr("TIFF slices (ZIP)")}</option>
          <option value="object" ${formatFor(r) === "object" ? "selected" : ""} ${hasShape(r) ? "" : "disabled"}>${tr("VG object{x}", { x: hasShape(r) ? "" : tr(" (shapes only)") })}</option>
        </select>
        <span data-role="export-level-box" ${formatFor(r) === "object" ? "hidden" : ""}>${levelSelect("export-level", data.exportLevel ?? 0, tr("The resolution of the file (coarser: smaller)"))}</span>
        <button type="button" class="ctl-mini-btn" data-act="export" title="${tr("Download the region: its voxels as a mask (NRRD, TIFF: 1 or 255 inside, 0 outside; NRRD of pores: the number of each pore) or its shape (VG object)")}">${tr("Export")}</button>
      </div>`;
  }

  function drawAll() {
    drawTools();
    drawList();
    drawDetail(true);
    if (message) say(message);
  }

  // ------------------------------------------------------------------------------------------------ input

  function fieldChange(el) {
    const r = regionOf(data.selected);
    if (!r || !r.can_edit) return;
    const f = el.dataset.field;
    if (f === "name") { if (el.value.trim() && el.value !== r.name) { r.name = el.value; drawList(); publish(); save(r.id, { name: el.value }); } return; }
    if (f === "description") { if (el.value !== r.description) save(r.id, { description: el.value }); return; }
    if (f === "color") { r.color = el.value; drawList(); publish(); save(r.id, { color: el.value }); return; }
    if (f === "visible") { save(r.id, { visible: el.checked }); return; }
    if (f === "kind") {
      const spec = withKind(r.spec, el.value, r.kind);
      r.kind = el.value;
      onChange(r.id, spec, false);
      drawDetail(true);
      save(r.id, { kind: el.value, spec });
      return;
    }
    if (f === "lo" || f === "hi" || f === "connectivity" || f === "max_voxels") {
      const { bbox, ...spec } = r.spec;
      if (f === "connectivity") spec.connectivity = el.checked ? 8 : 4;
      else if (f === "max_voxels") { const v = Math.round(Number(el.value)); if (el.value && v >= 1) spec.max_voxels = v; else delete spec.max_voxels; }
      else { const v = Number(el.value); if (!Number.isFinite(v)) return; spec[f] = v; }
      r.stats_state = "running";
      drawStats();
      save(r.id, { spec });
      return;
    }
    if (f === "slice" || f === "thickness") {
      const v = Math.round(Number(el.value));
      if (!Number.isFinite(v)) return;
      onChange(r.id, clampCentre({ ...r.spec, [f === "slice" ? "index" : "thickness"]: f === "slice" ? v - 1 : v }, st.dims, r.kind), true);
      return;
    }
    if (f === "axis") { onChange(r.id, cleanShape({ ...r.spec, axis: el.value }, r.kind), true); return; }
    if (f === "turn") {
      const angles = [...host.querySelectorAll('input[data-field="turn"]')].map((el2) => Number(el2.value) || 0);
      onChange(r.id, clampCentre(cleanShape({ ...r.spec, rotation: quatFromEuler(angles) }, r.kind), st.dims, r.kind), true);
      return;
    }
    if (f === "center" || f === "size") {
      const v = Number(el.value);
      if (!Number.isFinite(v)) return;
      const spec = { ...r.spec, center: [...r.spec.center], half: [...r.spec.half] };
      if (f === "center") spec.center[Number(el.dataset.i)] = v;
      else spec.half[Number(el.dataset.i)] = v / 2;
      onChange(r.id, clampCentre(cleanShape(spec, r.kind), st.dims, r.kind), true);
    }
  }

  const onClick = (e) => {
    const tool = e.target.closest("[data-tool]");
    if (tool) { setTool(data.tool === tool.dataset.tool ? null : tool.dataset.tool); return; }
    const row = e.target.closest(".region-row");
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (row && act === "eye") {
      const id = Number(row.dataset.id);
      if (data.hidden.has(id)) data.hidden.delete(id); else data.hidden.add(id);
      publish();
      drawList();
      return;
    }
    if (row) { select(Number(row.dataset.id)); return; }
    const r = regionOf(data.selected);
    if (act === "goto" && r) {
      const centre = r.kind === "grown" ? r.spec.seed.map((v) => v + 0.5) : boxSpec(r.kind, r.spec).center;
      if (isSlice(r.kind)) centre[AXIS_IX[PLANE_KEYS[r.spec.plane].n]] = r.spec.index + 0.5;   // (its own slice)
      const [x, y, z] = centre.map((c, i) => Math.min(Math.max(Math.floor(c), 0), [st.dims.x, st.dims.y, st.dims.z][i] - 1));
      st.setCursor({ x, y, z }, "regions");
    } else if (act === "pores" && r) window.dispatchEvent(new CustomEvent("vg:open-tool", { detail: { tool: "pores" } }));
    else if (act === "delete" && r) remove(r.id);
    else if (act === "compute" && r) compute(r.id, data.level, { groups: [...(data.groups ?? [])], referenceId: data.groups?.has("reference") ? data.referenceId : null });
    else if (act === "export" && r) exportRegion(r.id);
    else if (act === "mesh" && r) meshOf(r);
    else if (act === "import-ok") { importTask = data.importTask = null; drawImport(); }
    else if (e.target.closest('[data-role="export-all"]')) exportRegion(null);
    else if (e.target.closest('[data-role="import"]')) $("import-file").click();
    else if (act === "grow-save") saveGrow();
    else if (act === "grow-3d") grow3d();
    else if (act === "grow-cancel") setTool(null);
    else if (e.target.closest('[data-role="csv"]')) {
      downloadBlob(new Blob([regionsCsv(data.list)], { type: "text/csv" }), `${(dataset.title || "volume").replace(/[^\w.-]+/g, "_")}_regions.csv`);
    }
  };
  const onChangeEvent = (e) => {
    if (e.target.dataset.role === "show-all") { data.showAll = e.target.checked; publish(); return; }
    if (e.target.dataset.role === "level") { data.level = Number(e.target.value); return; }
    if (e.target.dataset.role === "reference") { data.referenceId = Number(e.target.value); return; }
    const group = e.target.dataset.statsGroup;
    if (group) {
      if (e.target.checked) data.groups.add(group); else data.groups.delete(group);
      drawStats();
      host.querySelector(`[data-stats-group="${group}"]`)?.focus();
      return;
    }
    if (e.target.dataset.role === "export-level") { data.exportLevel = Number(e.target.value); return; }
    if (e.target.dataset.role === "export-all-format") { data.exportAllFormat = e.target.value; return; }
    if (e.target.dataset.role === "export-format") { exportFormat = data.exportFormat = e.target.value; $("export-level-box").hidden = exportFormat === "object"; return; }
    if (e.target.dataset.role === "style3d") { data.style3d = e.target.value; data.labels3d.setStyle(data.style3d); return; }
    if (e.target.dataset.role === "import-file") { const f = e.target.files?.[0]; e.target.value = ""; if (f) startImport(f); return; }
    if (e.target.dataset.grow && e.target.dataset.grow !== "tol") { growInput(e.target); return; }
    if (e.target.dataset.field) fieldChange(e.target);
  };
  const onInput = (e) => { if (e.target.dataset.grow === "tol") growInput(e.target); };
  const onKey = (e) => {
    if (e.key === "Escape" && data.tool) { e.stopPropagation(); setTool(null); }
    if (e.key === "Enter" && e.target.matches('input[data-field]')) e.target.blur();
  };
  const onToggle = (e) => {   // (what is folded stays so when the statistics are drawn again)
    if (e.target.dataset?.role === "more-stats") data.moreStats = e.target.open;
    const group = e.target.dataset?.group;
    if (group) { data.shutGroups ??= new Set(); if (e.target.open) data.shutGroups.delete(group); else data.shutGroups.add(group); }
  };
  host.addEventListener("toggle", onToggle, true);   // (it does not bubble)
  host.addEventListener("click", onClick);
  host.addEventListener("change", onChangeEvent);
  host.addEventListener("keydown", onKey);
  host.addEventListener("input", onInput);

  st.setRegionEdit(hooks());
  // (the Pores panel hid, added or deleted one)
  const offRegions = st.on("regions", () => { if (!destroyed && data.loaded) { drawList(); if (!grow && !regionOf(data.selected)) drawDetail(); } });
  views.regionsTool = {
    setTool, canAdd, get tool() { return data.tool; },
    importRois: (rois) => { if (data.loaded) importRois(rois).then(drawAll); else (views.pendingRoiImport ??= []).push(...rois); },
  };
  drawAll();
  drawImport();
  pollImport();
  if (data.loaded) { publish(); schedulePoll(); }
  load();

  return () => {
    destroyed = true;
    offRegions?.();
    views.regionsTool = null;
    clearTimeout(pollTimer);
    clearTimeout(importTimer);
    host.removeEventListener("toggle", onToggle, true);
    host.removeEventListener("click", onClick);
    host.removeEventListener("change", onChangeEvent);
    host.removeEventListener("keydown", onKey);
    host.removeEventListener("input", onInput);
    growToken++;
    st.setRegionGrow(null);
    data.tool = null;
    st.setRegionEdit(null);   // (the regions stay drawn, without handles)
    host.replaceChildren();
  };
}
