// "Create mesh" of the viewer's Tools menu (a floating panel, see pages/volume.js): a range of intensities, previewed as
// a tint over the slice views (and, on request, as the 3D view's isosurface), which the server turns into a mesh dataset
// of the project: marching cubes over one level of the volume, then clean-up and simplification
// (backend/app/helpers/volume_mesh.py). The pure parts are in segment-mesh.js.
//
// What the person set is kept on the SliceViews object (`segmentForm`), so the panel opened again shows the same; the preview
// lives in SliceState (`segment`) and is switched off when the panel closes.
import { tm, tr } from "../i18n.js";
import { api, escapeHtml } from "../api.js";
import { formatDuration, regionFromInputs } from "./filter-dataset.js";
import {
  defaultMeshName, estimateSentence, fractionInRange, meshLevelText, meshRequestBody, niceValue, otsuThreshold, pickMeshLevel,
  shortCount, upperOrNull,
} from "./segment-mesh.js";

const POLL_MS = 2000;
const ESTIMATE_DELAY_MS = 900;
const CONFIRM_OVER_SECONDS = 15 * 60;
const COLOR = "#ff5a1f";

const hexToRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);

/**
 * @param {HTMLElement} host  where the tool is drawn (its content is replaced)
 * @param {import("./slice-views.js").SliceViews} views
 * @param {object} o
 * @param {{volumeId: number, title: string, role: string}} o.dataset
 * @param {() => ({counts: number[], min: number, max: number}|null)} o.getHistogram
 * @param {((value: number) => void)|null} [o.preview3d]  shows the 3D view as the isosurface at this value (null: not offered)
 * @returns {() => void} unmount
 */
export function mountSegmentMesh(host, views, { dataset, getHistogram, preview3d = null }) {
  const st = views.state;
  host.innerHTML = `<div class="filter-dataset segment-tool" data-role="seg-body"><div class="filter-note">${tr("Asking the server…")}</div></div>`;
  const body = host.querySelector('[data-role="seg-body"]');

  // what the person set, kept across rebuilds of the panel
  const form = (views.segmentForm ??= {
    preview: true, level: null, sigma: 0, close: true, minFaces: 100, keep: 0, smooth: 5, targetFaces: 1_000_000, title: "",
    color: COLOR, opacity: 0.45, region: {}, regionOpen: false, lo: null, hi: null, regionId: null,
  });
  // "Create mesh…" of the Regions panel: inside that region (and a grown region's range as the thresholds)
  if (views.meshRequest) {
    const q = views.meshRequest;
    views.meshRequest = null;
    form.regionId = q.regionId;
    if (q.lo != null) { form.lo = q.lo; form.hi = q.hi; }   // (-Infinity: from the bottom of the data)
    if (q.sigma != null) form.sigma = q.sigma;
  }
  // the named regions (Tools &gt; Measure & regions) the surface may be kept inside: those the Regions panel has, else asked for
  let regions = views.regionsData?.loaded ? views.regionsData.list : null;

  let options = null;
  let loadError = "";
  let task = views.segmentTask ?? null;   // the last mesh asked for here
  let message = "";
  let busy = false;
  let destroyed = false;
  let timer = 0;
  let estimate = null;
  let estimateTimer = 0;
  let estimateSeq = 0;
  let lastKey = "";

  /** [min, max] the sliders span: the histogram's range when there is one, else the data type's. */
  function range() {
    const h = getHistogram();
    if (h && h.max > h.min) return [h.min, h.max];
    if (options && Number.isFinite(options.data_min) && options.data_max - options.data_min < 1e9) return [options.data_min, options.data_max];
    return [0, 1];
  }
  const integer = () => options && !String(options.data_type).startsWith("float");
  const step = () => { const [a, b] = range(); return integer() ? 1 : +((b - a) / 1000).toPrecision(2); };

  function ensureThreshold() {
    const [a, b] = range();
    if (form.lo === -Infinity) form.lo = a;
    if (form.lo !== null) return;
    form.lo = otsuThreshold(getHistogram()) ?? (a + b) / 2;
    if (integer()) form.lo = Math.round(form.lo);
    form.hi = b;
  }

  /** The preview in the slice views follows the form (only while "Show in slices" is on). */
  function applyPreview() {
    if (!form.preview) { if (st.segment) st.setSegment(null); return; }
    const [, b] = range();
    st.setSegment({ lo: form.lo, hi: upperOrNull(form.hi, b), color: hexToRgb(form.color), opacity: form.opacity, outline: true });
  }

  const slider = (role, label, value, title) => {
    const [a, b] = range();
    const pct = b > a ? ((value - a) / (b - a)) * 100 : 0;
    return `
      <div class="ctl-slider-row" title="${title}">
        <span class="ctl-row-label ctl-slider-label">${label}</span>
        <div class="ctl-slider-track">
          <div class="ctl-slider-fill" data-role="fill-${role}" style="width:${Math.max(0, Math.min(100, pct))}%"></div>
          <input type="range" class="ctl-slider-input" data-role="slider-${role}" min="${a}" max="${b}" step="${step()}" value="${value}">
        </div>
        <input type="number" class="ctl-select-input slice-num" data-role="num-${role}" value="${niceValue(value, integer())}" step="${step()}" aria-label="${title}">
      </div>`;
  };

  function histogramShare() {
    const [, b] = range();
    const f = fractionInRange(getHistogram(), form.lo, upperOrNull(form.hi, b));
    return f === null ? "" : tr("About {toFixed} % of the voxels are in this range (histogram).", { toFixed: (f * 100).toFixed(f < 0.1 ? 1 : 0) });
  }

  function estimateLine() {
    if (!options?.can_process) return "";
    if (estimate === null) return tr("Working out what the mesh would be…");
    if (estimate.error) return `<span class="filter-unavailable">${escapeHtml(estimate.error)}</span>`;
    const text = escapeHtml(estimateSentence(estimate, options.unit, formatDuration));
    return estimate.allowed ? text : `${text} <span class="filter-unavailable">${escapeHtml(tm(estimate.reason) || "")}</span>`;
  }

  function draw() {
    if (destroyed) return;
    if (loadError) { body.innerHTML = `<div class="filter-note filter-unavailable">${escapeHtml(loadError)}</div>`; return; }
    if (!options) return;
    ensureThreshold();
    const [, b] = range();
    const level = pickMeshLevel(options, form.level);
    const running = task && (task.status === "queued" || task.status === "running");
    const can = options.can_process;
    const noUpper = upperOrNull(form.hi, b) === null;
    body.innerHTML = `
      <div class="filter-note">${tr("The voxels whose values are in the range become the inside of a mesh: its surface runs where the data crosses the thresholds (the line in the slices). The tint shows what is inside.")}</div>
      <label class="ctl-toggle-row" title="${tr("Tint the voxels in the range in the slice views")}">
        <span class="ctl-row-label ctl-toggle-label">${tr("Show in slices")}</span>
        <input type="checkbox" class="ctl-toggle-input" data-role="seg-preview" ${form.preview ? "checked" : ""}>
        <span class="ctl-toggle-track"></span>
      </label>
      ${slider("lo", tr("From"), form.lo, tr("Lower threshold, in the units of the data"))}
      ${slider("hi", tr("To"), form.hi, tr("Upper threshold; at the top of the range there is none"))}
      <div class="filter-row" style="gap:6px;flex-wrap:wrap">
        <button type="button" class="ctl-mini-btn" data-role="seg-otsu" title="${tr("Otsu's threshold of the histogram: the value that best splits it in two")}">${tr("Auto (Otsu)")}</button>
        <button type="button" class="ctl-mini-btn" data-role="seg-open" title="${tr("No upper threshold: everything above the lower one")}" ${noUpper ? "disabled" : ""}>${tr("No upper limit")}</button>
        ${preview3d ? `<button type="button" class="ctl-mini-btn" data-role="seg-3d" title="${tr("Show the 3D view as the isosurface at the lower threshold (the 3D view's ISO mode)")}">${tr("Show in 3D")}</button>` : ""}
        <input type="color" data-role="seg-color" value="${escapeHtml(form.color)}" title="${tr("Colour of the tint")}" aria-label="${tr("Colour of the tint")}" style="width:2.2em;height:1.6em;padding:0;border:none;background:none">
      </div>
      <div class="filter-note" data-role="seg-share">${escapeHtml(histogramShare())}</div>
      ${can ? `
      <div class="ctl-eyebrow ctl-subhead">${tr("Mesh")}</div>
      <label class="ctl-select-row"><span class="ctl-row-label ctl-select-label">${tr("Level")}</span>
        <select class="ctl-select-input" data-role="seg-level" aria-label="${tr("Level of the volume the mesh is made from")}">
          ${options.levels.map((l) => `<option value="${l.level}" ${l.level === level ? "selected" : ""}>${escapeHtml(meshLevelText(l, options.unit))}</option>`).join("")}
        </select></label>
      <label class="ctl-select-row" title="${tr("Gaussian smoothing of the data before the threshold, in voxels of the level (0 = none): noise makes a rough surface and many small pieces. The tint does not show it.")}">
        <span class="ctl-row-label ctl-select-label">${tr("Smooth data")}</span>
        <input type="number" class="ctl-select-input" data-role="seg-sigma" min="0" max="4" step="0.25" value="${form.sigma}"></label>
      <label class="ctl-select-row" title="${tr("Pieces of the surface with fewer triangles are dropped (specks of noise)")}">
        <span class="ctl-row-label ctl-select-label">${tr("Min piece")}</span>
        <input type="number" class="ctl-select-input" data-role="seg-min" min="0" step="10" value="${form.minFaces}"></label>
      <label class="ctl-select-row" title="${tr("Keep only this many of the largest pieces (0 = all)")}">
        <span class="ctl-row-label ctl-select-label">${tr("Largest")}</span>
        <input type="number" class="ctl-select-input" data-role="seg-keep" min="0" step="1" value="${form.keep}"></label>
      <label class="ctl-select-row" title="${tr("Taubin smoothing of the surface (steps; 0 = none). It removes the staircase of the voxels without shrinking the mesh.")}">
        <span class="ctl-row-label ctl-select-label">${tr("Smooth mesh")}</span>
        <input type="number" class="ctl-select-input" data-role="seg-smooth" min="0" max="100" step="1" value="${form.smooth}"></label>
      <label class="ctl-select-row" title="${tr("Simplify the mesh to at most this many triangles (0 = keep all)")}">
        <span class="ctl-row-label ctl-select-label">${tr("Triangles")}</span>
        <input type="number" class="ctl-select-input" data-role="seg-target" min="0" max="${options.max_target_faces}" step="100000" value="${form.targetFaces}"></label>
      <label class="ctl-toggle-row" title="${tr("Close the surface where the object is cut by the edge of the volume (or of the part chosen below), so that the mesh is watertight")}">
        <span class="ctl-row-label ctl-toggle-label">${tr("Closed at the edges")}</span>
        <input type="checkbox" class="ctl-toggle-input" data-role="seg-close" ${form.close ? "checked" : ""}>
        <span class="ctl-toggle-track"></span>
      </label>
      ${regionSelect()}
      <details data-role="seg-region" ${form.regionOpen ? "open" : ""}>
        <summary>${tr("Only part of the volume")}</summary>
        <div class="filter-note">${tr("In voxels of the chosen level. Empty = all.")}</div>
        ${[["z", tr("Slices")], ["y", tr("Rows")], ["x", tr("Columns")]].map(([a, label]) => `
        <label class="ctl-select-row"><span class="ctl-row-label ctl-select-label">${label}</span>
          <input type="number" min="0" step="1" class="ctl-select-input" data-role="seg-${a}0" value="${escapeHtml(form.region[`${a}0`] ?? "")}" placeholder="${tr("from")}" aria-label="${tr("{label} from", { label })}">
          <input type="number" min="0" step="1" class="ctl-select-input" data-role="seg-${a}1" value="${escapeHtml(form.region[`${a}1`] ?? "")}" placeholder="${tr("to")}" aria-label="${tr("{label} to", { label })}"></label>`).join("")}
      </details>
      <label class="ctl-select-row"><span class="ctl-row-label ctl-select-label">${tr("Name")}</span>
        <input type="text" class="ctl-select-input" data-role="seg-name" maxlength="120" value="${escapeHtml(form.title)}"
          placeholder="${escapeHtml(defaultMeshName(dataset.title, form.lo, upperOrNull(form.hi, b)))}" aria-label="${tr("Name of the new mesh")}"></label>
      <div class="filter-note" data-role="seg-estimate">${estimateLine()}</div>
      <div class="filter-row">
        <button type="button" class="ctl-mini-btn" data-role="seg-create" ${busy || running || estimate?.allowed === false ? "disabled" : ""}>${tr("Create mesh")}</button>
        <span class="filter-cost" role="status" aria-live="polite">${escapeHtml(message || progressText(task))}</span>
      </div>
      ${task ? `<div class="filter-note">${task.status === "ready"
        ? `<a href="/viewers/mesh.html?id=${task.params?.mesh_id}">${tr("Open the new mesh")}</a>`
        : `<a href="/processing.html#task-${task.id}">${tr("Follow it on the Processing page")}</a>`}</div>` : ""}`
      : `<div class="filter-note filter-unavailable">${tr("You may not create meshes in this project. Ask an editor to allow it for you.")}</div>`}`;
  }

  /** "Inside region": the surface of the voxels inside one of the named regions only (Tools &gt; Measure & regions). */
  function regionSelect() {
    const list = (regions ?? []).filter((r) => r.kind !== "pores" || r.spec.bbox);
    if (!list.length && form.regionId == null) return "";
    if (form.regionId != null && !list.some((r) => r.id === form.regionId)) form.regionId = null;
    return `<label class="ctl-select-row" title="${tr("Only the voxels inside this region (Tools &gt; Measure & regions): the surface is closed where the region cuts the object")}">
        <span class="ctl-row-label ctl-select-label">${tr("Inside region")}</span>
        <select class="ctl-select-input" data-role="seg-within">
          <option value="">${tr("The whole volume")}</option>
          ${list.map((r) => `<option value="${r.id}" ${r.id === form.regionId ? "selected" : ""}>${escapeHtml(r.name)}</option>`).join("")}
        </select></label>`;
  }

  function progressText(t) {
    if (!t) return "";
    if (t.status === "queued") return tr("Waiting…");
    if (t.status === "running") return t.progress_total ? tr("Working… {x} %", { x: Math.round((100 * t.progress_done) / t.progress_total) }) : tr("Working…");
    if (t.status === "ready") return tr("Done.");
    if (t.status === "failed") return (t.status_log || []).slice(-1)[0]?.replace(/^\S+\s+\S+\s+/, "") ?? tr("Failed");
    return t.status;
  }

  /** Moves a slider and its number field to the form's value (after Otsu, "no upper limit", typing). */
  function paintSlider(role) {
    const [a, b] = range();
    const v = form[role];
    const input = body.querySelector(`[data-role="slider-${role}"]`);
    if (!input) return;
    input.value = v;
    body.querySelector(`[data-role="fill-${role}"]`).style.width = `${b > a ? Math.max(0, Math.min(100, ((v - a) / (b - a)) * 100)) : 0}%`;
    const field = body.querySelector(`[data-role="num-${role}"]`);
    if (document.activeElement !== field) field.value = niceValue(v, integer());
  }

  function thresholdChanged() {
    paintSlider("lo");
    paintSlider("hi");
    const [, b] = range();
    const share = body.querySelector('[data-role="seg-share"]');
    if (share) share.textContent = histogramShare();
    const name = body.querySelector('[data-role="seg-name"]');
    if (name) name.placeholder = defaultMeshName(dataset.title, form.lo, upperOrNull(form.hi, b));
    const open = body.querySelector('[data-role="seg-open"]');
    if (open) open.disabled = upperOrNull(form.hi, b) === null;
    applyPreview();
    scheduleEstimate();
  }

  function setThreshold(role, value) {
    if (!Number.isFinite(value)) return;
    const [a, b] = range();
    value = Math.min(b, Math.max(a, value));
    form[role] = value;
    if (role === "lo" && form.hi < value) form.hi = value;
    if (role === "hi" && form.lo > value) form.lo = value;
    if (!form.preview) { form.preview = true; const t = body.querySelector('[data-role="seg-preview"]'); if (t) t.checked = true; }
    thresholdChanged();
  }

  function readForm() {
    const v = (role) => body.querySelector(`[data-role="${role}"]`);
    if (!v("seg-level")) return;
    form.level = Number(v("seg-level").value);
    form.sigma = Math.min(4, Math.max(0, parseFloat(v("seg-sigma").value) || 0));
    form.minFaces = Math.max(0, parseInt(v("seg-min").value, 10) || 0);
    form.keep = Math.max(0, parseInt(v("seg-keep").value, 10) || 0);
    form.smooth = Math.max(0, parseInt(v("seg-smooth").value, 10) || 0);
    form.targetFaces = Math.max(0, parseInt(v("seg-target").value, 10) || 0);
    form.close = v("seg-close").checked;
    form.title = v("seg-name").value;
    form.regionOpen = v("seg-region").open;
    if (v("seg-within")) form.regionId = v("seg-within").value === "" ? null : Number(v("seg-within").value);
    for (const key of ["x0", "x1", "y0", "y1", "z0", "z1"]) form.region[key] = v(`seg-${key}`).value;
  }

  function request() {
    const [, b] = range();
    return meshRequestBody({ ...form, level: pickMeshLevel(options, form.level), rangeMax: b, region: regionFromInputs(form.region) });
  }

  function scheduleEstimate(force = false) {
    if (!options?.can_process || destroyed) return;
    const req = request();
    const key = JSON.stringify([req.level, req.lo, req.hi, req.sigma, req.region, req.close, req.region_id]);
    if (!force && key === lastKey) return;
    lastKey = key;
    clearTimeout(estimateTimer);
    estimate = null;
    const slot = body.querySelector('[data-role="seg-estimate"]');
    if (slot) slot.innerHTML = estimateLine();
    const seq = ++estimateSeq;
    estimateTimer = setTimeout(async () => {
      try {
        const answer = await api.estimateVolumeMesh(dataset.volumeId, req);
        if (seq !== estimateSeq || destroyed) return;
        estimate = answer;
      } catch (err) {
        if (seq !== estimateSeq || destroyed) return;
        estimate = { error: err.message || tr("The server could not estimate it.") };
      }
      const el = body.querySelector('[data-role="seg-estimate"]');
      if (el) el.innerHTML = estimateLine();
      const btn = body.querySelector('[data-role="seg-create"]');
      if (btn) btn.disabled = busy || (task && (task.status === "queued" || task.status === "running")) || estimate?.allowed === false;
    }, ESTIMATE_DELAY_MS);
  }

  async function create() {
    readForm();
    if (estimate?.seconds > CONFIRM_OVER_SECONDS
        && !window.confirm(tr("This will take about {formatDuration} on the server. Continue?", { formatDuration: formatDuration(estimate.seconds) }))) return;
    if (estimate && options.max_faces && estimate.faces > 0.8 * options.max_faces
        && !window.confirm(tr("The surface may have about {shortCount} triangles, near the server's limit of {shortCount2}. Continue?", { shortCount: shortCount(estimate.faces), shortCount2: shortCount(options.max_faces) }))) return;
    busy = true;
    message = tr("Asking the server…");
    draw();
    try {
      task = views.segmentTask = await api.createVolumeMesh(dataset.volumeId, request());
      message = "";
      poll();
    } catch (err) {
      message = err.message || tr("The server refused.");
    }
    busy = false;
    draw();
  }

  function poll() {
    clearTimeout(timer);
    if (destroyed || !task || task.status === "ready" || task.status === "failed") return;
    timer = setTimeout(async () => {
      try {
        task = views.segmentTask = await api.getTask(task.id);
        draw();
      } catch (_) { /* a hiccup: ask again */ }
      poll();
    }, POLL_MS);
  }

  // ------------------------------------------------------------------------------------ events
  body.addEventListener("input", (e) => {
    const role = e.target.dataset.role;
    if (role === "slider-lo" || role === "slider-hi") setThreshold(role.slice(7), parseFloat(e.target.value));
  });
  body.addEventListener("change", (e) => {
    const role = e.target.dataset.role ?? "";
    if (role === "num-lo" || role === "num-hi") { setThreshold(role.slice(4), parseFloat(e.target.value)); paintSlider(role.slice(4)); return; }
    if (role === "seg-preview") { form.preview = e.target.checked; applyPreview(); return; }
    if (role === "seg-color") { form.color = e.target.value; applyPreview(); return; }
    if (role.startsWith("seg-")) { readForm(); scheduleEstimate(); }
  });
  body.addEventListener("click", (e) => {
    const role = e.target.closest("[data-role]")?.dataset.role;
    if (role === "seg-otsu") {
      const t = otsuThreshold(getHistogram());
      if (t === null) { message = tr("The histogram cannot be split."); draw(); return; }
      setThreshold("lo", integer() ? Math.round(t) : t);
      setThreshold("hi", range()[1]);
    } else if (role === "seg-open") {
      setThreshold("hi", range()[1]);
    } else if (role === "seg-3d") {
      preview3d?.(form.lo);
    } else if (role === "seg-create") {
      create();
    }
  });
  body.addEventListener("toggle", (e) => { if (e.target.matches('[data-role="seg-region"]')) form.regionOpen = e.target.open; }, true);

  (async () => {
    try {
      [options] = await Promise.all([api.volumeMeshOptions(dataset.volumeId),
        regions ? null : api.listRegions(dataset.volumeId).then((l) => { regions = l; }).catch(() => { regions = []; })]);
    } catch (err) {
      loadError = err.message || tr("Could not ask the server.");
    }
    if (destroyed) return;
    draw();
    if (options) { applyPreview(); scheduleEstimate(true); poll(); }
  })();

  return () => {
    destroyed = true;
    clearTimeout(timer);
    clearTimeout(estimateTimer);
    if (st.segment) st.setSegment(null);   // (the tint goes with the panel)
    host.replaceChildren();
  };
}
