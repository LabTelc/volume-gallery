// The dual dataset view (viewers/compare.html?cmp=<id>): volume A and volume B of a comparison, each in its own slice
// views (and 3D view), side by side or laid over each other (blend, swipe, difference). B is aligned to A by the
// comparison's transform (js/compare/transform.js), applied live: A's cursor, planes, zoom and pan put B's on the same
// anatomy, and the other way round. Editors align the two here ("Align datasets"): matching points picked with the two
// cursors, fitted by least squares, and a manual nudge; the transform is saved with the comparison.
import { locale, tn, tr } from "../js/i18n.js";
import { api, requireLogin, getRole, getUsername, renderShell, wireLogout, escapeHtml, isDesktop } from "../js/api.js";
import { backToFolderButton } from "../js/back-link.js";
import { SliceViews } from "../js/slice/slice-views.js";
import { mountSliceControls } from "../js/slice/slice-controls.js";
import { AXES, fitScale, planeToPixel } from "../js/slice/geometry.js";
import { decodeCompareState, encodeCompareState, sliceParamsOf } from "../js/compare/compare-url.js";
import { alignmentSummary } from "../js/compare/compare-ui.js";
import { lastLogMessage, registrationSummary, taskPercent } from "../js/task-format.js";
import * as X from "../js/compare/transform.js";
import { readPose, writePose } from "../js/animate.js";
import { loadSavedAtlasMB, planAtlas } from "../js/atlas-budget.js";
import { startBrickCache } from "../js/data-access.js";
import { syncHistogram, viewerDefaults } from "../js/histogram.js";
import { mountTfControls } from "../js/tf-controls.js";

await requireLogin();
const role = getRole();
const isEditor = role === "editor" || role === "admin";
const query = new URLSearchParams(window.location.search);
const ui = decodeCompareState(query);
const SIDES = ["a", "b"];
const OTHER = { a: "b", b: "a" };
// (no Quad: two quad layouts side by side are too small to compare anything; the Filter layout is the volume viewer's)
const LAYOUTS = [["3d", "3D", tr("The 3D views")],
  ["xy", "XY", tr("XY plane: slices along Z")], ["xz", "XZ", tr("XZ plane: slices along Y")], ["yz", "YZ", tr("YZ plane: slices along X")]];
const MODES = [["side", tr("Side by side"), tr("A on the left, B on the right")], ["blend", tr("Blend"), tr("B laid over A, see-through")],
  ["swipe", tr("Swipe"), tr("B over A up to a divider you drag")], ["diff", tr("Difference"), tr("Where A and B differ shows bright")]];

document.body.querySelector("#shell").innerHTML = `${renderShell("gallery", role, getUsername())}<main id="content"></main>`;
wireLogout();
const content = document.getElementById("content");
const $ = (id) => document.getElementById(id);

function fail(message) {
  content.innerHTML = `<div class="error-box" style="margin:1.4em">${escapeHtml(message)}</div>`;
}

const fmtLen = (um) => {
  if (um == null || !Number.isFinite(um)) return "–";
  if (Math.abs(um) < 1e-6) return "0 µm"; // (rounding: a pair that fits exactly)
  const a = Math.abs(um);
  if (a >= 1e4) return `${+(um / 1000).toPrecision(4)} mm`;
  if (a < 1 && a > 0) return `${+(um * 1000).toPrecision(3)} nm`;
  return `${+um.toPrecision(4)} µm`;
};
const fmtPt = (p) => p.map((v) => (Math.abs(v) >= 1000 ? Math.round(v) : +v.toFixed(1))).join(", ");

let cmp;
if (!ui.cmp) {
  fail(tr("No comparison specified."));
} else {
  try {
    cmp = await api.getComparison(ui.cmp);
  } catch (err) {
    fail(/not found/i.test(err.detail ?? err.message) ? tr("This comparison does not exist, or you cannot see both of its volumes.") : err.message);
  }
}
if (cmp) await start();

// ===================================================================================================== the page

async function start() {
  const S = { a: { vol: cmp.volume_a }, b: { vol: cmp.volume_b } };
  const canAlign = isEditor && cmp.can_edit;
  let mode = ui.mode, mix = ui.mix, split = ui.split, linked = ui.linked;
  let panelTab = ui.align && canAlign ? "align" : null; // "align" | "display" | null (closed)

  const col = (side) => `
    <div class="compare-col" data-side="${side}">
      <button type="button" class="compare-label" data-tools="${side}" title="${tr("Colours and transfer function of {toUpperCase}", { toUpperCase: side.toUpperCase() })}">${side.toUpperCase()} · ${escapeHtml(S[side].vol.title)}</button>
      <div class="slice-grid" data-layout="3d">
        <div class="slice-pane slice-pane-3d" data-visible="1"><canvas></canvas></div>
        <div data-axis="xy"></div><div data-axis="xz"></div><div data-axis="yz"></div>
      </div>
    </div>`;
  content.innerHTML = `
    <div class="viewer-topbar">
      ${backToFolderButton({ project_id: cmp.project_id })}
      <div class="viewer-titles">
        <h1>${escapeHtml(cmp.title)}</h1>
        <div class="viewer-desc">A: <a href="/viewers/volume.html?id=${cmp.volume_a.id}">${escapeHtml(cmp.volume_a.title)}</a>
          · B: <a href="/viewers/volume.html?id=${cmp.volume_b.id}">${escapeHtml(cmp.volume_b.title)}</a>
          · <span id="summary">${escapeHtml(alignmentSummary(cmp, fmtLen))}</span></div>
      </div>
      <div class="viewer-topbar-actions">
        <div class="layout-seg" id="layout-seg" role="group" aria-label="${tr("View layout")}">
          ${LAYOUTS.map(([k, l, t]) => `<button type="button" data-layout="${k}" title="${t}">${l}</button>`).join("")}</div>
        <div class="layout-seg" id="mode-seg" role="group" aria-label="${tr("How A and B are shown")}">
          ${MODES.map(([k, l, t]) => `<button type="button" data-mode="${k}" title="${t}">${l}</button>`).join("")}</div>
        <label class="compare-mix" id="mix-box" title="${tr("How strongly B shows over A")}">B <input type="range" id="mix" min="0" max="1" step="0.01" value="${mix}" aria-label="${tr("Opacity of B")}" /></label>
        <div class="topbar-group">
          <button type="button" id="link-btn" aria-pressed="${linked}" title="${tr("Move B's views with A's (and A's with B's) through the alignment")}">${tr("Linked")}</button>
          <button type="button" id="lock-btn" aria-pressed="false" title="${tr("Lock B's slices: B keeps the slices it has loaded and moves them on screen as the alignment changes, so aligning loads nothing. Load fetches B's real slices once; unlock to have B load as it follows A")}">${tr("Lock B")}</button>
          <button type="button" id="load-btn" hidden title="${tr("Load B's slices where the alignment puts them (B stays locked)")}">${tr("Load B")}</button>
          ${canAlign ? `<button type="button" id="align-btn" aria-pressed="false" title="${tr("Align datasets: match points in A and B, or move B by hand")}">${tr("Align")}</button>` : ""}
          <button type="button" id="display-btn" aria-pressed="false" title="${tr("Colours and transfer function of A and of B, for the views on screen (slices or 3D)")}">${tr("Display")}</button>
        </div>
        <div class="topbar-group">
          ${isDesktop() ? "" : `<button type="button" id="copy-btn" title="${tr("Copy a link to this view (whoever can see both volumes can open it)")}">${tr("Copy link")}</button>`}
          ${isEditor && cmp.project_id != null && !isDesktop() ? `<button type="button" id="short-btn" title="${tr("Make a short link of the project that opens this view (30 days); a guest of it sees the project and both volumes")}">${tr("Short link")}</button>` : ""}
        </div>
      </div>
    </div>
    <div class="compare-wrap">
      <div class="compare-stage" id="stage" data-mode="${mode}">
        ${col("a")}${col("b")}
        <div class="compare-held" id="held-note" hidden></div>
        <div class="compare-divider" id="divider" role="separator" aria-orientation="vertical" aria-label="${tr("Divider between A and B")}" tabindex="0"></div>
        <div class="compare-status" id="status">${tr("Loading the slice views…")}</div>
      </div>
      <aside class="ctl-panel" id="panel" hidden>
        <div class="ctl-panel-header"><span id="panel-title"></span><button type="button" class="ctl-close" id="panel-close" aria-label="${tr("Close")}">×</button></div>
        <div class="ctl-panel-body" id="align-body" hidden></div>
        <div id="display-body" hidden style="flex:1;min-height:0;display:flex;flex-direction:column">
          <div class="cmp-tabs" style="padding:0.85em 0.85em 0"><button type="button" data-disp="a" class="active">A · ${escapeHtml(cmp.volume_a.title)}</button><button type="button" data-disp="b">B · ${escapeHtml(cmp.volume_b.title)}</button></div>
          <div class="ctl-panel-body" data-disp-body="a"><div data-role="tools-3d"></div></div>
          <div class="ctl-panel-body" data-disp-body="b" hidden><div data-role="tools-3d"></div></div>
        </div>
      </aside>
    </div>`;
  const stage = $("stage");
  for (const side of SIDES) S[side].col = stage.querySelector(`.compare-col[data-side="${side}"]`);

  // ------------------------------------------------------------------------------------------ slice views
  const paramsA = sliceParamsOf(query);
  if (!LAYOUTS.some(([k]) => k === paramsA.get("layout"))) paramsA.set("layout", "xy"); // (Quad and Filter are not offered here)
  try {
    const [va, vb] = await Promise.all(SIDES.map((side) => SliceViews.create({
      grid: S[side].col.querySelector(".slice-grid"),
      getAccessUrl: async () => (await api.sliceAccessUrl(S[side].vol.id)).url,
      params: side === "a" ? paramsA : { layout: paramsA.get("layout") },
      blockedLayouts: ["filter", "quad"],
    })));
    S.a.views = va;
    S.b.views = vb;
  } catch (err) {
    $("status").textContent = tr("The slice views are unavailable: {message}", { message: err.message });
    return;
  }
  $("status").hidden = true;
  for (const side of SIDES) {
    const s = S[side];
    s.frame = X.frameOf(s.views.info);
    s.histogram = null;
    api.volumeHistogram(s.vol.id).then((h) => { if (h) { s.histogram = h; s.views.state.setDataRange(h.min, h.max); } }).catch(() => {});
    s.views.onRender = () => { drawMarkers(side); if (locked) requestWarp(); };
  }

  // ------------------------------------------------------------------------------------------- the transform
  let T = cmp.transform ? { matrix: [...cmp.transform.matrix], translation: [...cmp.transform.translation] } : X.fromParams({}, S.a.frame, S.b.frame);
  let Ti = X.invert(T);
  let fitMode = cmp.transform?.mode ?? "similarity";
  let landmarks = (cmp.transform?.landmarks ?? []).map((l) => ({ a: [...l.a], b: [...l.b] }));
  let dirty = false;
  const mapping = (from) => (from === "a" ? T : Ti);

  function setTransform(next) {
    T = next;
    Ti = X.invert(T);
    dirty = true;
    camKeys.a = camKeys.b = null; // the 3D views follow at once
    renderFit();
    syncSliders();
    if (linked) scheduleLink("a");
    requestMarkers();
  }

  // ----------------------------------------------------------------------- linking B's views to A's (and back)
  let linking = false, linkFrom = null, linkRaf = 0;
  function scheduleLink(from) {
    if (!linked || linking) return;
    if (locked && S.a.views.state.layout !== "3d") { setHeldStale(true); requestWarp(); return; } // B keeps its slices
    linkFrom = from;
    if (!linkRaf) linkRaf = requestAnimationFrame(runLink);
  }
  function runLink() {
    linkRaf = 0;
    const from = linkFrom;
    linkFrom = null;
    if (!from || !linked) return;
    linking = true;
    try {
      link(S[from], S[OTHER[from]], mapping(from));
    } finally {
      linking = false;
    }
  }
  function link(src, dst, M) {
    const s = src.views.state, d = dst.views.state;
    if (d.layout !== s.layout) d.setLayout(s.layout);
    d.setFrame({ R: X.mapOrientation(M, s.R), psi: s.psi, pos: X.mapCursor(M, src.frame, dst.frame, s.pos) }, "link");
    for (const axis of AXES) {
      const ps = src.views.panes[axis], pd = dst.views.panes[axis];
      if (!pd.visible || !ps.visible) continue;
      d.flips[axis] = { ...s.flips[axis] };
      const gs = s.paneGeom(axis), gd = d.paneGeom(axis);
      const view = X.mapView(M,
        { geom: gs, frame: src.frame, view: s.views[axis], fit: fitScale(gs.baseExt, ps.size.width, ps.size.height) },
        { geom: gd, frame: dst.frame, fit: fitScale(gd.baseExt, pd.size.width, pd.size.height) });
      if ([view.zoom, view.centerU, view.centerV].every(Number.isFinite) && view.zoom > 0) d.setView(axis, view, "link");
    }
  }
  const LINKED_EVENTS = new Set(["cursor", "orientation", "view", "layout"]);
  for (const side of SIDES) {
    S[side].views.state.on("change", (e) => {
      if (e.event === "layout") highlightLayout();
      if (e.source === "link" || linking) return;
      if (LINKED_EVENTS.has(e.event)) scheduleLink(side);
      if (e.event !== "interact") scheduleUrl();
    });
  }
  // the panes change size with the window, the panel and the mode: link again once they have
  new ResizeObserver(() => requestAnimationFrame(() => scheduleLink("a"))).observe(stage);

  // ------------------------------------------------------------------------------------------- layout and mode
  function highlightLayout() {
    const layout = S.a.views.state.layout;
    for (const b of $("layout-seg").querySelectorAll("button")) b.classList.toggle("active", b.dataset.layout === layout);
    if (layout === "3d") ensure3d();
    $("display-body").dataset.view = layout === "3d" ? "3d" : "slices"; // the tools of the views on screen only
  }
  $("layout-seg").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-layout]");
    if (!b) return;
    for (const side of SIDES) S[side].views.state.setLayout(b.dataset.layout);
    if (locked && linked && b.dataset.layout !== "3d") loadB(); // (a new plane has to be loaded anyway)
    else scheduleLink("a");
  });
  function applyMode() {
    stage.dataset.mode = mode;
    stage.style.setProperty("--mix", String(mix));
    stage.style.setProperty("--split", String(split));
    for (const b of $("mode-seg").querySelectorAll("button")) b.classList.toggle("active", b.dataset.mode === mode);
    $("mix-box").hidden = !(mode === "blend" || mode === "diff");
    if (mode !== "side" && !linked) setLinked(true); // an overlay only means something when B follows A
  }
  $("mode-seg").addEventListener("click", (e) => {
    const b = e.target.closest("button[data-mode]");
    if (!b) return;
    mode = b.dataset.mode;
    applyMode();
    scheduleUrl();
  });
  $("mix").addEventListener("input", (e) => { mix = Number(e.target.value); applyMode(); scheduleUrl(); });
  const divider = $("divider");
  divider.addEventListener("pointerdown", (e) => {
    divider.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const r = stage.getBoundingClientRect();
      split = Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width));
      applyMode();
    };
    const up = () => { divider.removeEventListener("pointermove", move); divider.removeEventListener("pointerup", up); scheduleUrl(); };
    divider.addEventListener("pointermove", move);
    divider.addEventListener("pointerup", up);
  });
  divider.addEventListener("keydown", (e) => {
    const step = e.key === "ArrowLeft" ? -0.02 : e.key === "ArrowRight" ? 0.02 : 0;
    if (!step) return;
    split = Math.min(1, Math.max(0, split + step));
    applyMode();
    scheduleUrl();
    e.preventDefault();
  });

  function setLinked(on) {
    linked = on;
    $("link-btn").setAttribute("aria-pressed", String(on));
    $("link-btn").textContent = on ? tr("Linked") : tr("Unlinked");
    if (on) { camKeys.a = camKeys.b = null; scheduleLink("a"); }
    else if (mode !== "side") { mode = "side"; applyMode(); }
    syncHeld();
    renderLinkHint();
    scheduleUrl();
  }
  $("link-btn").addEventListener("click", () => setLinked(!linked));

  // ------------------------------------------------- Lock B: align on the slices B has, load only when asked
  // Following A means a new oblique plane of B, loaded from the server, after every nudge of the alignment. Locked, B
  // keeps the slices it has loaded and does not follow A: its panes are drawn moved, turned and scaled to where the
  // alignment puts them (heldImageWarp: exact in the plane; a turn out of the plane or a shift along the normal only
  // shows once B loads). "Load B" links B once (B loads its real slices there) and B stays locked.
  let locked = false, heldStale = false, warpRaf = 0, loadToken = 0;
  const held = () => locked && linked && S.a.views.state.layout !== "3d";
  function setLocked(on) {
    locked = on;
    $("lock-btn").setAttribute("aria-pressed", String(on));
    $("lock-btn").textContent = on ? tr("B locked") : tr("Lock B");
    if (!on) { setHeldStale(false); scheduleLink("a"); }
    syncHeld();
  }
  $("lock-btn").addEventListener("click", () => setLocked(!locked));
  $("load-btn").addEventListener("click", () => loadB());
  function setHeldStale(on) {
    heldStale = on;
    $("load-btn").classList.toggle("stale", on);
    syncHeld();
  }
  function syncHeld() {
    const on = held();
    stage.dataset.held = on ? "1" : "0"; // (B's slice panes take no pointer input then: A leads)
    $("load-btn").hidden = !locked;
    const note = $("held-note");
    note.hidden = !on;
    note.textContent = heldStale ? tr("B: held slice, moved to fit · Load B to see its real slice") : tr("B: held slice");
    requestWarp();
  }
  /** B's slices where the alignment puts them, loaded now (B stays locked). */
  function loadB() {
    if (!linked) return;
    linking = true;
    try { link(S.a, S.b, T); } finally { linking = false; }
    setHeldStale(false);
    const btn = $("load-btn");
    btn.textContent = tr("Loading…"); // (pressing it again meanwhile loads for the alignment as it is then: the latest wins)
    const token = ++loadToken;
    const done = () => Object.values(S.b.views.panes).every((p) => !p.visible || (!p.load && p.shown?.complete));
    const wait = () => {
      if (token !== loadToken) return;
      if (!done()) { requestAnimationFrame(wait); return; }
      btn.textContent = tr("Load B");
      requestWarp();
    };
    requestAnimationFrame(wait);
  }
  function requestWarp() {
    if (!warpRaf) warpRaf = requestAnimationFrame(applyWarp);
  }
  function applyWarp() {
    warpRaf = 0;
    const on = held();
    for (const axis of AXES) {
      const pa = S.a.views.panes[axis], pb = S.b.views.panes[axis];
      const els = [pb.canvas, pb.el.querySelector(".slice-svg"), markerSvgs.get(pb.el)].filter(Boolean);
      let css = "";
      if (on && pa.visible && pb.visible && pa.size.width && pb.size.width) {
        const pane = (side, p) => ({ geom: S[side].views.state.paneGeom(axis), view: p.absView(), ppv: p.ppv(), flip: S[side].views.state.flips[axis],
          width: p.size.width, height: p.size.height, frame: S[side].frame });
        const w = X.heldImageWarp(T, pane("a", pa), pane("b", pb));
        if ([w.a, w.b, w.c, w.d, w.e, w.f].every(Number.isFinite) && !X.isIdentityWarp(w, pb.size.width, pb.size.height)) {
          css = `matrix(${w.a},${w.b},${w.c},${w.d},${w.e},${w.f})`;
        }
      }
      for (const el of els) { el.style.transformOrigin = css ? "0 0" : ""; el.style.transform = css; }
    }
  }

  // -------------------------------------------------------------------------------------------- side panel
  function openPanel(tab, side = null) {
    panelTab = tab;
    $("panel").hidden = !tab;
    $("align-body").hidden = tab !== "align";
    $("display-body").hidden = tab !== "display";
    $("panel-title").textContent = tab === "align" ? tr("Align datasets") : tr("Display");
    $("align-btn")?.setAttribute("aria-pressed", String(tab === "align"));
    $("display-btn").setAttribute("aria-pressed", String(tab === "display"));
    if (tab === "align") buildAlignPanel();
    if (tab === "display") { buildDisplayPanel(); if (side) showDisplaySide(side); }
    scheduleUrl();
  }
  $("panel-close").addEventListener("click", () => openPanel(null));
  $("align-btn")?.addEventListener("click", () => openPanel(panelTab === "align" ? null : "align"));
  $("display-btn").addEventListener("click", () => openPanel(panelTab === "display" ? null : "display"));
  for (const side of SIDES) S[side].col.querySelector(".compare-label").addEventListener("click", () => openPanel("display", side));

  // Display: one tab per volume, each with that volume's own tools, for the views on screen only: the slice views'
  // colours, window and gamma in XY / XZ / YZ, the 3D view's render mode, colours and transfer function in 3D
  // (#display-body[data-view] hides the other set).
  let displayBuilt = false;
  const dispBody = (side) => $("display-body").querySelector(`[data-disp-body="${side}"]`);
  function buildDisplayPanel() {
    if (displayBuilt) return;
    displayBuilt = true;
    for (const side of SIDES) mountSliceControls(dispBody(side), S[side].views, { getHistogram: () => S[side].histogram });
    mount3dTools();
    $("display-body").querySelector(".cmp-tabs").addEventListener("click", (e) => {
      const b = e.target.closest("button[data-disp]");
      if (b) showDisplaySide(b.dataset.disp);
    });
  }
  function showDisplaySide(side) {
    for (const x of $("display-body").querySelectorAll("[data-disp]")) x.classList.toggle("active", x.dataset.disp === side);
    for (const s of SIDES) dispBody(s).hidden = s !== side;
  }
  // The 3D tools exist once the 3D views do (they start with the first visit to the 3D layout)
  const tfTools = { a: null, b: null };
  function mount3dTools(error = null) {
    if (!displayBuilt) return;
    for (const side of SIDES) {
      const host = dispBody(side).querySelector('[data-role="tools-3d"]');
      if (tfTools[side]) continue;
      if (three) tfTools[side] = mountTfControls(host, three[side], { getHistogram: () => S[side].histogram });
      else host.innerHTML = `<p class="cmp-help">${error ? tr("The 3D view is unavailable: {error}", { error: escapeHtml(error) }) : tr("Loading the 3D view…")}</p>`;
    }
  }

  // ---------------------------------------------------------------------------------- the Align datasets task
  const SLIDERS = [
    ["rx", tr("Turn X"), -180, 180, 0.1, "°"], ["ry", tr("Turn Y"), -90, 90, 0.1, "°"], ["rz", tr("Turn Z"), -180, 180, 0.1, "°"],
    ["s", tr("Scale"), 0.5, 2, 0.0001, "×"],
    ["tx", tr("Shift X"), null, null, 0.1, "µm"], ["ty", tr("Shift Y"), null, null, 0.1, "µm"], ["tz", tr("Shift Z"), null, null, 0.1, "µm"],
  ];
  const shiftRange = Math.max(...S.a.frame.extent, ...S.b.frame.extent);
  let alignBuilt = false;

  function buildAlignPanel() {
    if (alignBuilt) { renderLandmarks(); renderFit(); syncSliders(); return; }
    alignBuilt = true;
    const body = $("align-body");
    body.innerHTML = `
      <div class="cmp-sec">
        <h3>${tr("1 · Matching points")}</h3>
        <p class="cmp-help">${tr("Drag A’s cursor (the centre of its crosshair) onto a feature, scrolling through the slices as needed, drag B’s cursor onto the same feature in B, then press <strong>Add pair</strong>. Three pairs or more, spread out in all directions, fit the alignment.")}</p>
        <p class="cmp-help" id="link-hint"></p>
        <div class="cmp-actions"><button type="button" class="primary" data-act="add">${tr("Add pair from the two cursors")}</button></div>
        <table class="cmp-lm" aria-label="${tr("Matching points")}"><thead><tr><th>#</th><th>${tr("A (µm)")}</th><th>${tr("B (µm)")}</th><th>${tr("Error")}</th><th></th></tr></thead><tbody id="lm-rows"></tbody></table>
        <div class="cmp-row" style="margin-top:8px"><label for="fit-mode">${tr("Allow")}</label>
          <select id="fit-mode"><option value="similarity">${tr("turn, shift and scale")}</option><option value="rigid">${tr("turn and shift only (rigid)")}</option></select></div>
        <div class="cmp-actions"><button type="button" data-act="fit">${tr("Fit to the points")}</button></div>
        <div class="cmp-fit" id="fit-line"></div>
      </div>
      <div class="cmp-sec">
        <h3>${tr("2 · Adjust by hand")}</h3>
        <p class="cmp-help">${tr("Turn, scale and shift B about the volumes’ centres. With the views linked, <strong>Blend</strong>, <strong>Swipe</strong> or <strong>Difference</strong> above show how well B lies on A. Each change makes B load a new slice; with <strong>Lock B</strong> on, B's slice is moved into place on screen instead, with nothing loaded, and <strong>Load B</strong> fetches the real one when you want to check.")}</p>
        ${SLIDERS.map(([k, label, lo, hi, step, unit]) => `
          <div class="cmp-row"><label for="sl-${k}">${label}</label>
            <input type="range" id="sl-${k}" data-param="${k}" min="${lo ?? -shiftRange}" max="${hi ?? shiftRange}" step="${step}" />
            <input type="number" id="nb-${k}" data-param="${k}" step="${step}" aria-label="${label} (${unit})" /><span class="dim">${unit}</span></div>`).join("")}
        <div class="cmp-actions"><button type="button" data-act="reset">${tr("Centre on centre")}</button></div>
      </div>
      <div class="cmp-sec">
        <h3>${tr("3 · Refine on the server")}</h3>
        <p class="cmp-help">${tr("The server compares the voxels of A and B and improves the alignment shown now (saved or not; the turn and scale allowed above apply). It should already be roughly right: within about 10–15° and a sixth of the volume. The result is offered here to look at; nothing is saved until you save it.")}</p>
        <div class="cmp-row"><label for="reg-metric">${tr("Compare by")}</label>
          <select id="reg-metric"><option value="ncc">${tr("correlation (the same kind of scan)")}</option><option value="mi">${tr("mutual information (different contrast)")}</option></select></div>
        <div class="cmp-row"><label for="reg-quality">${tr("Detail")}</label>
          <select id="reg-quality"><option value="fast">${tr("fast (up to 128³ voxels of each)")}</option><option value="fine">${tr("fine (up to 256³ voxels of each)")}</option></select></div>
        <div class="cmp-actions"><button type="button" data-act="register">${tr("Register on the server")}</button></div>
        <div id="reg-state" role="status"></div>
      </div>
      <div class="cmp-sec">
        <h3>${tr("4 · Save")}</h3>
        <div class="cmp-actions"><button type="button" class="primary" data-act="save">${tr("Save as aligned")}</button><button type="button" data-act="draft">${tr("Save as draft")}</button></div>
        <div class="cmp-msg" id="align-msg" role="status"></div>
      </div>`;
    body.querySelector("#fit-mode").value = fitMode;
    body.querySelector("#fit-mode").addEventListener("change", (e) => {
      fitMode = e.target.value;
      if (fitMode === "rigid") {
        const p = X.toParams(T, S.a.frame, S.b.frame);
        if (Math.abs(p.s - 1) > 1e-9) setTransform(X.fromParams({ ...p, s: 1 }, S.a.frame, S.b.frame));
      }
      syncSliders();
      dirty = true;
    });
    body.addEventListener("input", (e) => {
      const k = e.target.dataset?.param;
      if (!k) return;
      const v = Number(e.target.value);
      if (!Number.isFinite(v)) return;
      const p = { ...X.toParams(T, S.a.frame, S.b.frame), [k]: v };
      if (k === "s" && !(v > 0)) return;
      setTransform(X.fromParams(p, S.a.frame, S.b.frame));
    });
    body.addEventListener("click", onAlignClick);
    if (cmp.status !== "aligned" && landmarks.length < 3 && linked && mode === "side") setLinked(false); // picking points needs free cursors
    renderLandmarks();
    renderFit();
    syncSliders();
    renderLinkHint();
    loadLatestRegistration();
  }

  function renderLinkHint() {
    const hint = $("link-hint");
    if (!hint) return;
    hint.textContent = linked
      ? tr("The views are linked: B follows A through the current alignment. To pick points, press Linked to move A and B on their own.")
      : tr("The views are not linked, so you can move A’s and B’s cursors on their own. Press Unlinked to link them again.");
  }

  function syncSliders() {
    if (!alignBuilt) return;
    const p = X.toParams(T, S.a.frame, S.b.frame);
    for (const [k] of SLIDERS) {
      for (const el of [$(`sl-${k}`), $(`nb-${k}`)]) {
        if (!el || el === document.activeElement) continue;
        el.value = String(k === "s" ? +p[k].toFixed(6) : +p[k].toFixed(2));
      }
    }
    $("sl-s").disabled = $("nb-s").disabled = fitMode === "rigid";
  }

  function renderLandmarks() {
    if (!alignBuilt) return;
    const { res, rms } = X.residuals(T, landmarks);
    const sorted = [...res].sort((x, y) => x - y);
    const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
    $("lm-rows").innerHTML = landmarks.length ? landmarks.map((l, i) => {
      const bad = res.length >= 3 && res[i] > Math.max(2 * (rms ?? 0), 3 * median) && res[i] > 1e-6;
      return `<tr><td>${i + 1}</td><td>${fmtPt(l.a)}</td><td>${fmtPt(l.b)}</td><td class="res${bad ? " bad" : ""}" title="${bad ? tr("Much worse than the others: is this pair picked right?") : ""}">${fmtLen(res[i])}</td>
        <td><button type="button" data-go="${i}" title="${tr("Move both cursors to this pair")}">${tr("Go")}</button><button type="button" data-set-a="${i}" title="${tr("Move this point of A to A's cursor")}">A</button><button type="button" data-set-b="${i}" title="${tr("Move this point of B to B's cursor")}">B</button><button type="button" data-del="${i}" title="${tr("Delete this pair")}" aria-label="${tr("Delete pair {x}", { x: i + 1 })}">×</button></td></tr>`;
    }).join("") : `<tr><td colspan="5" class="dim">${tr("No pairs yet.")}</td></tr>`;
    $("align-body").querySelector('[data-act="fit"]').disabled = landmarks.length === 0;
  }

  function renderFit() {
    renderLandmarks();
    const line = $("fit-line");
    if (!line) return;
    const { rms } = X.residuals(T, landmarks);
    const p = X.toParams(T, S.a.frame, S.b.frame);
    line.textContent = tr("{x} · scale {x2}", { x: rms == null ? tr("No pairs to measure the fit by") : tn(landmarks.length, "RMS error {error} over {n} pair", "RMS error {error} over {n} pairs", { error: fmtLen(rms) }), x2: +p.s.toFixed(4) });
  }

  const cursorPhys = (side) => X.voxelToPhys(S[side].frame, S[side].views.state.pos);
  function msg(text, error = false) {
    const el = $("align-msg");
    if (!el) return;
    el.textContent = text;
    el.classList.toggle("error", error);
  }

  async function onAlignClick(e) {
    const b = e.target.closest("button");
    if (!b) return;
    const idx = (k) => Number(b.dataset[k]);
    if (b.dataset.act === "add") {
      if (linked) { msg(tr("Press Linked first: with the views linked, B's cursor only repeats the alignment there is."), true); return; }
      if (landmarks.length >= X.MAX_LANDMARKS) { msg(tr("At most {MAX_LANDMARKS} pairs.", { MAX_LANDMARKS: X.MAX_LANDMARKS }), true); return; }
      landmarks.push({ a: cursorPhys("a"), b: cursorPhys("b") });
      dirty = true;
      autoFit();
    } else if (b.dataset.go !== undefined) {
      const l = landmarks[idx("go")];
      const wasLinked = linked;
      linked = false; // (move both cursors to the pair, not one through the other)
      S.a.views.state.setPos(X.physToVoxel(S.a.frame, l.a));
      S.b.views.state.setPos(X.physToVoxel(S.b.frame, l.b));
      linked = wasLinked;
    } else if (b.dataset.setA !== undefined) {
      landmarks[idx("setA")].a = cursorPhys("a");
      dirty = true;
      autoFit();
    } else if (b.dataset.setB !== undefined) {
      landmarks[idx("setB")].b = cursorPhys("b");
      dirty = true;
      autoFit();
    } else if (b.dataset.del !== undefined) {
      landmarks.splice(idx("del"), 1);
      dirty = true;
      renderFit();
      requestMarkers();
    } else if (b.dataset.act === "fit") {
      fit(true);
    } else if (b.dataset.act === "reset") {
      setTransform(X.fromParams({}, S.a.frame, S.b.frame));
    } else if (b.dataset.act === "save" || b.dataset.act === "draft") {
      await save(b.dataset.act === "save" ? "aligned" : "draft", b);
    } else if (b.dataset.act === "register") {
      await startRegistration(b);
    } else if (b.dataset.act === "reg-apply") {
      applyRegistration();
    } else if (b.dataset.act === "reg-dismiss") {
      regDismissed = regTask?.id ?? null;
      renderRegistration();
    } else if (b.dataset.act === "reg-stop") {
      if (regTask && window.confirm(tr("Stop this registration?"))) {
        try { await api.deleteTask(regTask.id); } catch (err) { msg(err.message, true); }
        regTask = null;
        renderRegistration();
      }
    }
  }

  // ------------------------------------------------- 3 · Refine on the server (registration.py, a processing task)
  // The server refines the alignment shown now; the result is offered, and Apply puts it on screen like a fit does.
  let regTask = null, regTimer = 0, regDismissed = null, regApplied = null;
  async function startRegistration(button) {
    button.disabled = true;
    try {
      regTask = await api.registerComparison(cmp.id, {
        start: { matrix: T.matrix, translation: T.translation, mode: fitMode, landmarks },
        metric: $("reg-metric").value, quality: $("reg-quality").value,
      });
      regDismissed = regApplied = null;
      followRegistration();
    } catch (err) {
      msg(err.message, true);
    } finally {
      button.disabled = false;
    }
  }
  function followRegistration() {
    clearTimeout(regTimer);
    renderRegistration();
    if (regTask && (regTask.status === "queued" || regTask.status === "running")) {
      regTimer = setTimeout(async () => {
        try { regTask = await api.getTask(regTask.id); } catch (_) { regTask = null; }
        followRegistration();
      }, 1500);
    }
  }
  function renderRegistration() {
    const box = $("reg-state");
    if (!box) return;
    const t = regTask;
    const busy = t && (t.status === "queued" || t.status === "running");
    const button = $("align-body").querySelector('[data-act="register"]');
    if (button) button.hidden = !!busy;
    if (!t || t.id === regDismissed) { box.innerHTML = ""; return; }
    const when = t.finished_at ? ` <span class="dim">(${escapeHtml(new Date(t.finished_at).toLocaleString(locale()))})</span>` : "";
    if (busy) {
      const pct = taskPercent(t);
      box.innerHTML = `<div class="task-progress" role="progressbar" aria-valuemin="0" aria-valuemax="100"${pct != null ? ` aria-valuenow="${pct}"` : ""}>
          <div class="task-progress-bar${pct == null ? " indeterminate" : ""}"${pct != null ? ` style="width:${pct}%"` : ""}></div></div>
        <div class="cmp-help">${t.status === "queued" ? tr("Waiting for its turn on the server…") : tr("Registering… {pct}% · {lastLogMessage}", { pct: pct ?? 0, lastLogMessage: escapeHtml(lastLogMessage(t)) })}</div>
        <div class="cmp-actions"><button type="button" data-act="reg-stop">${tr("Stop")}</button></div>`;
    } else if (t.status === "ready" && t.params?.result) {
      const r = t.params.result;
      const applied = regApplied === t.id;
      box.innerHTML = `<div class="cmp-fit">${escapeHtml(registrationSummary(r))}${when}</div>
        ${r.improved ? `<div class="cmp-actions">${applied ? `<span class="dim">${locked ? tr("Applied: look at it (Blend, Difference, Load B), then save.") : tr("Applied: look at it (Blend, Difference), then save.")}</span>`
          : `<button type="button" class="primary" data-act="reg-apply">${tr("Apply")}</button>`}<button type="button" data-act="reg-dismiss">${tr("Dismiss")}</button></div>` : ""}`;
    } else if (t.status === "failed") {
      box.innerHTML = `<div class="cmp-msg error">${tr("The registration failed: {replace}{when}", { replace: escapeHtml(lastLogMessage(t).replace(/^Failed: /, "")), when })}</div>`;
    } else {
      box.innerHTML = "";
    }
  }
  function applyRegistration() {
    const r = regTask?.params?.result;
    if (!r?.improved) return;
    fitMode = r.mode || fitMode;
    if ($("fit-mode")) $("fit-mode").value = fitMode;
    setTransform({ matrix: [...r.matrix], translation: [...r.translation] });
    regApplied = regTask.id;
    renderRegistration();
    msg(tr("The registration is applied (not saved yet)."));
  }
  async function loadLatestRegistration() {
    try {
      const [latest] = await api.listRegistrations(cmp.id);
      if (!latest) return;
      regTask = latest;
      // (a finished one from before the last save is history: shown only while it is newer than the saved alignment)
      const saved = cmp.updated_at ? Date.parse(cmp.updated_at) : 0;
      if (latest.status === "ready" && latest.finished_at && Date.parse(latest.finished_at) < saved) regDismissed = latest.id;
      followRegistration();
    } catch (_) { /* (nothing to offer) */ }
  }

  // A new or moved pair fits again at once: three pairs or more fit everything, one or two only the shift
  function autoFit() {
    if (landmarks.length >= X.MIN_FIT_PAIRS) fit(false);
    else { setTransform(X.fitTranslation(T, landmarks)); msg(`${tr("B is shifted to match the pairs.")} ${fitMode === "similarity" ? tr("Pairs still needed to fit the turn and the scale: {n}.", { n: X.MIN_FIT_PAIRS - landmarks.length }) : tr("Pairs still needed to fit the turn: {n}.", { n: X.MIN_FIT_PAIRS - landmarks.length })}`); }
    requestMarkers();
  }

  function fit(loud) {
    try {
      setTransform(X.fitLandmarks(landmarks, { scale: fitMode === "similarity" }));
      msg(loud ? tr("Fitted to the points.") : "");
    } catch (err) {
      if (landmarks.length) setTransform(X.fitTranslation(T, landmarks));
      msg(err.message, true);
    }
  }

  async function save(status, button) {
    button.disabled = true;
    msg(tr("Saving…"));
    try {
      cmp = await api.updateComparison(cmp.id, {
        transform: { matrix: T.matrix, translation: T.translation, mode: fitMode, landmarks },
        status,
      });
      dirty = false;
      $("summary").textContent = alignmentSummary(cmp, fmtLen);
      msg(status === "aligned" ? tr("Saved. The comparison is aligned.") : tr("Saved as a draft."));
    } catch (err) {
      msg(err.message, true);
    } finally {
      button.disabled = false;
    }
  }
  window.addEventListener("beforeunload", (e) => { if (dirty && canAlign) { e.preventDefault(); e.returnValue = ""; } });

  // ------------------------------------------------------------------- markers of the matching points in the panes
  const markerSvgs = new Map(); // pane element -> its svg
  let markerRaf = 0;
  function requestMarkers() {
    if (markerRaf) return;
    markerRaf = requestAnimationFrame(() => { markerRaf = 0; drawMarkers("a"); drawMarkers("b"); });
  }
  function drawMarkers(side) {
    const s = S[side];
    if (!s?.views) return;
    const st = s.views.state;
    const show = panelTab === "align";
    const tol = 2 * Math.max(st.spacing.x, st.spacing.y, st.spacing.z); // a point this close to the plane is shown
    for (const axis of AXES) {
      const pane = s.views.panes[axis];
      let svg = markerSvgs.get(pane.el);
      if (!svg) {
        svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("class", "cmp-marker");
        pane.el.appendChild(svg);
        markerSvgs.set(pane.el, svg);
      }
      if (!show || !pane.visible) { svg.innerHTML = ""; continue; }
      const g = st.paneGeom(axis), view = pane.absView(), ppv = pane.ppv(), flip = st.flips[axis];
      const color = side === "a" ? "#4fd1c5" : "#f687b3";
      svg.innerHTML = landmarks.map((l, i) => {
        const pr = g.project(X.physToVoxel(s.frame, side === "a" ? l.a : l.b));
        if (Math.abs(pr.h) > tol) return "";
        const px = planeToPixel(pr.a, pr.b, pane.size.width, pane.size.height, view, ppv, flip);
        const o = (1 - Math.abs(pr.h) / tol) * 0.7 + 0.3;
        return `<g opacity="${o.toFixed(2)}"><circle cx="${px.x.toFixed(1)}" cy="${px.y.toFixed(1)}" r="6" fill="none" stroke="#000" stroke-width="4"/>` +
          `<circle cx="${px.x.toFixed(1)}" cy="${px.y.toFixed(1)}" r="6" fill="none" stroke="${color}" stroke-width="2"/>` +
          `<text x="${(px.x + 9).toFixed(1)}" y="${(px.y - 8).toFixed(1)}" font-size="12" font-family="ui-monospace, monospace" fill="${color}" stroke="#000" stroke-width="3" paint-order="stroke">${i + 1}</text></g>`;
      }).join("");
    }
  }

  // --------------------------------------------------------------------------------------- the 3D views
  const camKeys = { a: null, b: null };
  let lead3d = "a";
  let three = null; // {a: viewer, b: viewer, worlds}
  let threeStarting = null;
  for (const side of SIDES) {
    const pane = S[side].col.querySelector(".slice-pane-3d");
    for (const ev of ["pointerdown", "wheel", "touchstart"]) pane.addEventListener(ev, () => { lead3d = side; }, { passive: true });
  }
  function ensure3d() {
    if (three || threeStarting) return;
    threeStarting = (async () => {
      try {
        const { KilnViewer } = await import("kiln-render");
        await startBrickCache();
        const vram = Math.max(256, Math.round(loadSavedAtlasMB() / 2)); // two volumes share the GPU
        const viewers = {};
        for (const side of SIDES) {
          const access = await api.volumeDataAccessUrl(S[side].vol.id);
          const atlas = await planAtlas(access.url, { vramMB: vram });
          const canvas = S[side].col.querySelector(".slice-pane-3d canvas");
          const histogram = S[side].histogram ?? await api.volumeHistogram(S[side].vol.id).catch(() => null);
          // (the first view starts from the server's isoValue and opacity ramp, as the volume viewer's does)
          const defaults = viewerDefaults(S[side].views.info, histogram);
          const options = { atlasBudgetBytes: atlas.budgetBytes };
          if (defaults.isoValue !== undefined) options.isoValue = defaults.isoValue;
          if (defaults.tfPoints) options.tfPoints = defaults.tfPoints;
          viewers[side] = await KilnViewer.create(canvas, access.url, options);
          syncHistogram(viewers[side], histogram);
          viewers[side].camera.setFreeRotation?.(true);
          S[side].views.attachViewer(viewers[side]);
        }
        const worlds = Object.fromEntries(SIDES.map((side) => [side, X.worldOf(S[side].frame, viewers[side].engine.config.normalizedSize)]));
        three = { ...viewers, worlds };
        mount3dTools();
        requestAnimationFrame(cameraLoop);
      } catch (err) {
        console.error("[compare] 3D views unavailable:", err);
        mount3dTools(err.message);
        for (const side of SIDES) {
          const pane = S[side].col.querySelector(".slice-pane-3d");
          if (!pane.querySelector(".compare-status")) pane.insertAdjacentHTML("beforeend", `<div class="compare-status">${tr("3D view unavailable: {message}", { message: escapeHtml(err.message) })}</div>`);
        }
      } finally {
        threeStarting = null;
      }
    })();
  }
  const poseKey = (cam) => { try { return JSON.stringify(readPose(cam, null, null, { clip: false, crop: false })); } catch { return null; } };
  function cameraLoop() {
    if (!three) return;
    if (linked) {
      const src = lead3d, dst = OTHER[src];
      const key = poseKey(three[src].camera);
      if (key && key !== camKeys[src]) {
        camKeys[src] = key;
        writePose(three[dst].camera, X.mapCamera(mapping(src), three.worlds[src], three.worlds[dst], JSON.parse(key)));
        camKeys[dst] = poseKey(three[dst].camera);
      }
    }
    requestAnimationFrame(cameraLoop);
  }

  // --------------------------------------------------------------------------------------------- links
  let urlTimer = 0;
  function scheduleUrl() {
    clearTimeout(urlTimer);
    urlTimer = setTimeout(() => {
      const q = encodeCompareState({ cmp: cmp.id, mode, mix, split, linked, align: panelTab === "align" }, S.a.views.toParams());
      window.history.replaceState(null, "", `${window.location.pathname}?${q}`);
    }, 250);
  }
  const flash = (btn, text) => { const old = btn.textContent; btn.textContent = text; setTimeout(() => { btn.textContent = old; }, 1400); };
  $("copy-btn")?.addEventListener("click", async (e) => { // (none in the desktop edition)
    try {
      await navigator.clipboard.writeText(window.location.href);
      flash(e.currentTarget, tr("Copied!"));
    } catch (_) {
      window.prompt(tr("Copy this link:"), window.location.href);
    }
  });
  $("short-btn")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const viewQuery = encodeCompareState({ cmp: cmp.id, mode, mix, split, linked }, S.a.views.toParams());
      const res = await api.createShare({ asset_type: "project", asset_id: cmp.project_id, expires_in_minutes: 30 * 24 * 60, view_query: viewQuery });
      try { await navigator.clipboard.writeText(res.url); flash(btn, tr("Copied!")); } catch (_) { window.prompt(tr("Copy this link:"), res.url); }
    } catch (err) {
      window.alert(err.message);
    } finally {
      btn.disabled = false;
    }
  });

  // ----------------------------------------------------------------------------------------------- start
  applyMode();
  setLinked(linked);
  highlightLayout();
  if (panelTab) openPanel(panelTab);
  scheduleLink("a");
}
