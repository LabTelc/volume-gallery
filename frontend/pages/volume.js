// The page script of viewers/volume.html (it was an inline <script type="module"> there). Bundled by webpack.config.js.
import { tr } from "../js/i18n.js";

    import { blockedLayoutsFor, provenanceText } from "../js/slice/filter-dataset.js";
    import { api, requireLogin, getRole, getUsername, renderShell, wireLogout, safeUrl, isDesktop } from "../js/api.js";
    import { backToFolderButton } from "../js/back-link.js";
    import { syncHistogram, viewerDefaults } from "../js/histogram.js";
    import { decodeTf, encodeTf } from "../js/slice/transfer-function.js";
    import { TF_PRESETS, mountTfControls, wireSlider } from "../js/tf-controls.js";
    import { KilnViewer } from "kiln-render";
    import {
      ATLAS_VRAM_OPTIONS_MB,
      formatVram,
      loadSavedAtlasMB,
      planAtlas,
      saveAtlasMB,
    } from "../js/atlas-budget.js";
    import { setupSliceIntegration } from "../js/slice/slice-integration.js";
    import { COMPARE_ICON, openVolumeComparisons } from "../js/compare/compare-ui.js";
    import { CropEditor } from "../js/crop-editor.js";
    import { niceScaleLength } from "../js/scalebar.js";
    import { toggleHelpPanel } from "../js/help.js";
    import { makeDescriptionExpandable } from "../js/description.js";
    import { openExportPanel } from "../js/export-image.js";
    import { openFloatingPanel } from "../js/floating-panel.js";
    import { createTimeline } from "../js/timeline.js";
    import { decodeSpec, ANIM_PARAM } from "../js/anim-url.js";
    import { createPlayer } from "../js/playback.js";
    import { createPathStore, createBookmarkStore } from "../js/saved-paths.js";
    import { openBookmarksPanel } from "../js/bookmarks.js";
    import { interpolatePose, readPose, writePose } from "../js/animate.js";
    import { captureStill } from "../js/render-capture.js";
    import { startBrickCache, watchDataAccess, resetDataAccessWatch, onDataAccessExpired, setDataAccess, dataAccessExpiresAt, dataAccessTtlMs } from "../js/data-access.js";

    await requireLogin();
    const role = getRole();
    const params = new URLSearchParams(window.location.search);
    const volumeId = params.get("id");
    // VRAM the brick atlas may use (Advanced > VRAM allocation); remembered
    // per browser, see /js/atlas-budget.js.
    let atlasVramMB = loadSavedAtlasMB();

    const EXPAND_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M21 16v3a2 2 0 0 1-2 2h-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>`;
    const COLLAPSE_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3v3a2 2 0 0 1-2 2H4M15 3v3a2 2 0 0 0 2 2h3M4 16h3a2 2 0 0 1 2 2v3M20 16h-3a2 2 0 0 0-2 2v3"/></svg>`;
    const CUBE_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 8 12 3 3 8m18 0v8l-9 5m9-13-9 5m0 8-9-5V8m9 13v-8M3 8l9 5"/></svg>`;
    const HELP_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01"/></svg>`;
    const DOWNLOAD_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>`;
    const RULER_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 17 17 3l4 4L7 21z"/><path d="M7 13l2 2M10 10l2 2M13 7l2 2"/></svg>`;
    const ANIMATE_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polygon points="10 8 16 12 10 16 10 8"/></svg>`;
    const BOOKMARK_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/></svg>`;
    const REPORT_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="16" y2="17"/></svg>`;
    const FILTER_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/></svg>`;
    const PORES_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9.5"/><circle cx="9" cy="9" r="2.5"/><circle cx="15.5" cy="13" r="1.8"/><circle cx="9.5" cy="16" r="1.4"/></svg>`;
    const REGIONS_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="11" height="11" rx="1" stroke-dasharray="3 2"/><circle cx="15.5" cy="15.5" r="5.5"/></svg>`;
    const TOOLS_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>`;
    const LINK_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`;

    document.getElementById("shell").innerHTML = `
      ${renderShell("gallery", role, getUsername())}
      <main>
        <div id="content" style="display:flex; flex-direction:column; height:100%;"></div>
      </main>
    `;
    wireLogout();

    const content = document.getElementById("content");
    const $ = (id) => document.getElementById(id);

    // Escapes text for HTML, including inside attribute values (textContent -> innerHTML leaves quotes alone).
    function escapeHtml(s) {
      return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    }

    function webgpuStatus() {
      if (!window.isSecureContext) {
        const here = window.location.origin;
        return {
          ok: false,
          message:
            tr("WebGPU is blocked because this page isn't loaded from a secure origin (currently {here}). Browsers only expose WebGPU on https:// or http://localhost \u2014 a plain http://<ip> address doesn't qualify, even with a supported browser and GPU. Put this app behind HTTPS (see the README's \"HTTPS\" section), or for quick LAN testing in Chrome/Edge, visit chrome://flags/#unsafely-treat-insecure-origin-as-secure, add {here}, and relaunch the browser.", { here }),
        };
      }
      if (!("gpu" in navigator)) {
        return {
          ok: false,
          message:
            tr("This browser doesn't implement WebGPU. Use Chrome/Edge 113+, Safari 26+, or Firefox 141+, and make sure hardware acceleration is enabled in the browser's settings."),
        };
      }
      return { ok: true };
    }

    // ------------------------------------------------------------------
    // View state <-> URL. Parameter names and formats follow the upstream
    // kiln-render basic-viewer share link (mode, wc, ww, density, iso, tf,
    // tfpts, up, scale, cam, clipMin, clipMax, wireframe, axis, slices,
    // sliceVis), plus `id` (this volume) and `minLevel` (max detail level).
    // ------------------------------------------------------------------
    const MODES = ["dvr", "mip", "iso", "lod"];
    const UP_AXES = ["x", "y", "z", "-x", "-y", "-z"];

    const fx = (v, digits = 3) => Number(v).toFixed(digits);

    // Crop shapes (kiln-render patch 0007) travel in `crop`: shapes separated by ";", each
    // "type:flags:cx,cy,cz:sx,sy,sz:rx,ry,rz". flags: e|d (enabled / disabled) + i|o (remove the inside / the outside).
    const CROP_TYPES = ["plane", "box", "cylinder", "sphere"];
    function encodeCrop(shapes) {
      return shapes.map((s) => [
        s.type, (s.enabled ? "e" : "d") + (s.mode === "outside" ? "o" : "i"),
        s.center.map((v) => fx(v)).join(","), s.size.map((v) => fx(v)).join(","), s.rotation.map((v) => fx(v, 1)).join(","),
      ].join(":")).join(";");
    }
    function decodeCrop(str) {
      if (!str) return undefined;
      const shapes = [];
      for (const part of str.split(";")) {
        const [type, flags, c, s, r] = part.split(":");
        const center = numList(c, [3]), size = numList(s, [3]), rotation = numList(r, [3]);
        if (!CROP_TYPES.includes(type) || !/^[ed][io]$/.test(flags || "") || !center || !size || !rotation) return undefined;
        shapes.push({ type, enabled: flags[0] === "e", mode: flags[1] === "o" ? "outside" : "inside", center, size, rotation });
      }
      return shapes.length ? shapes : undefined;
    }

    function stateToParams(state, minLevel) {
      const p = new URLSearchParams();
      p.set("id", volumeId);
      p.set("mode", state.mode);
      p.set("wc", fx(state.windowCenter));
      p.set("ww", fx(state.windowWidth));
      p.set("density", fx(state.densityScale, 2));
      p.set("iso", fx(state.isoValue));
      p.set("tf", state.tfPreset);
      if (state.tfPreset === "custom" && state.tfColorStops) p.set("tfcol", encodeTf({ preset: "custom", stops: state.tfColorStops }));
      p.set("tfpts", state.tfPoints.map((pt) => `${fx(pt.x)},${fx(pt.y)}`).join(","));
      p.set("up", state.upAxis);
      p.set("scale", fx(state.renderScale, 2));
      p.set("cam", state.cam.map((v) => fx(v)).join(","));
      if (state.clipMin.some((v) => v !== 0)) p.set("clipMin", state.clipMin.map((v) => fx(v)).join(","));
      if (state.clipMax.some((v) => v !== 1)) p.set("clipMax", state.clipMax.map((v) => fx(v)).join(","));
      if (state.crop?.some((s) => s.enabled)) p.set("crop", encodeCrop(state.crop));
      if (state.showWireframe) p.set("wireframe", "1");
      if (state.showAxis) p.set("axis", "1");
      if (minLevel != null) p.set("minLevel", String(minLevel));
      return p;
    }

    // Lossless variant used when reloading in place (no URL rounding involved).
    function stateToOptions(state) {
      return {
        mode: state.mode,
        windowCenter: state.windowCenter,
        windowWidth: state.windowWidth,
        densityScale: state.densityScale,
        isoValue: state.isoValue,
        renderScale: state.renderScale,
        tfPreset: state.tfPreset,
        tfColorStops: state.tfColorStops ? state.tfColorStops.map((st) => ({ ...st })) : null,
        tfPoints: state.tfPoints.map((pt) => ({ x: pt.x, y: pt.y })),
        upAxis: state.upAxis,
        cam: state.cam,
        clipMin: state.clipMin,
        clipMax: state.clipMax,
        ...(state.crop ? { crop: state.crop.map((s) => ({ ...s, center: [...s.center], size: [...s.size], rotation: [...s.rotation] })) } : {}),
        showWireframe: state.showWireframe,
        showAxis: state.showAxis,
      };
    }

    function numList(str, counts) {
      if (!str) return undefined;
      const parts = str.split(",").map(Number);
      return counts.includes(parts.length) && parts.every(Number.isFinite) ? parts : undefined;
    }

    function paramsToOptions(p, numLodLevels) {
      const o = {};
      const num = (key) => {
        if (!p.has(key)) return undefined;
        const v = Number(p.get(key));
        return Number.isFinite(v) ? v : undefined;
      };
      const mode = p.get("mode");
      if (MODES.includes(mode)) o.mode = mode;
      const wc = num("wc"); if (wc !== undefined) o.windowCenter = wc;
      const ww = num("ww"); if (ww !== undefined) o.windowWidth = ww;
      const density = num("density"); if (density !== undefined) o.densityScale = density;
      const iso = num("iso"); if (iso !== undefined) o.isoValue = iso;
      const scale = num("scale"); if (scale !== undefined) o.renderScale = scale;
      const tf = p.get("tf");
      if (TF_PRESETS.some(([v]) => v === tf)) o.tfPreset = tf;
      else if (tf === "custom") {
        // custom colour stops travel in `tfcol` ("pos:rrggbb,..."); a malformed value drops the whole custom map
        const custom = decodeTf(p.get("tfcol"));
        if (custom && custom.preset === "custom") { o.tfPreset = "custom"; o.tfColorStops = custom.stops; }
      }
      const tfpts = (p.get("tfpts") || "").split(",").filter((x) => x !== "").map(Number);
      if (tfpts.length >= 2 && tfpts.length % 2 === 0 && tfpts.every(Number.isFinite)) {
        o.tfPoints = [];
        for (let i = 0; i < tfpts.length; i += 2) o.tfPoints.push({ x: tfpts[i], y: tfpts[i + 1] });
      }
      const up = p.get("up");
      if (UP_AXES.includes(up)) o.upAxis = up;
      const cam = numList(p.get("cam"), [3, 6, 12]); if (cam) o.cam = cam;  // 12: a rolled view (kiln patch 0003)
      const clipMin = numList(p.get("clipMin"), [3]); if (clipMin) o.clipMin = clipMin;
      const clipMax = numList(p.get("clipMax"), [3]); if (clipMax) o.clipMax = clipMax;
      const crop = decodeCrop(p.get("crop")); if (crop) o.crop = crop;
      if (p.get("wireframe") === "1") o.showWireframe = true;
      if (p.get("axis") === "1") o.showAxis = true;

      let minLevel = null;
      if (p.has("minLevel")) {
        const v = parseInt(p.get("minLevel"), 10);
        if (Number.isInteger(v) && v >= 0 && numLodLevels && v < numLodLevels) minLevel = v;
      }
      return { options: o, minLevel };
    }

    // ------------------------------------------------------------------
    // UI state that must survive a reload of the viewer (the side panel is
    // rebuilt for each KilnViewer, so its open/closed state lives here).
    // ------------------------------------------------------------------
    const uiState = { panelOpen: true, infoOpen: false, sceneOpen: true, advancedOpen: false, cropOpen: true, panelScroll: 0, scaleBar: true, freeRotation: true };

    function setPanelOpen(open) {
      uiState.panelOpen = open;
      const panel = document.querySelector(".ctl-panel");
      if (panel) panel.hidden = !open;
      $("panel-open").hidden = open;
    }

    function showStatus(text, { busy = true } = {}) {
      const el = $("status");
      el.style.display = "flex";
      el.replaceChildren();
      if (busy) {
        const sp = document.createElement("div");
        sp.className = "spinner";
        el.append(sp);
      }
      const span = document.createElement("span");
      span.textContent = text;
      el.append(span);
    }

    // state: "off" | "indeterminate" | "determinate"
    function setLoadUi(state, fraction = 0, text = "") {
      const on = state !== "off";
      $("load-progress").classList.toggle("active", on);
      $("load-progress").classList.toggle("indeterminate", state === "indeterminate");
      $("load-chip").classList.toggle("active", on);
      $("load-progress-bar").style.width = state === "determinate" ? `${Math.round(fraction * 100)}%` : "";
      if (text) $("load-text").textContent = text;
    }

    let currentViewer = null;
    let histogramPromise = null; // GET /api/volumes/{id}/histogram, started with the first load
    let histogramData = null; // its result; drawn behind the transfer function curve
    let showIsoIn3d = null; // (value) => the 3D view as the isosurface there; set by the control panel ("Mesh from volume")
    let sliceInfoPromise = null; // GET .../slices/{token}/info, started with the first load: the starting isoValue and ramp
    // Extra URL parameters owned by the slice views (cursor, layout, window); set once they exist
    let sliceUrlParams = () => ({});

    async function init() {
      if (!volumeId) {
        content.innerHTML = `<div class="error-box" style="margin:1.4em">${tr("No volume specified.")}</div>`;
        return;
      }
      let volume;
      try {
        volume = await api.getVolume(volumeId);
      } catch (err) {
        const safeMessage = escapeHtml(String(err?.message ?? tr("Failed to load volume.")));
        content.innerHTML = `<div class="error-box" style="margin:1.4em">${safeMessage}</div>`;
        return;
      }

      // Tools: Compare (another volume of the project), the Filter layout and Create mesh, as one menu of the top bar.
      const canFilter = !blockedLayoutsFor(role).includes("filter");
      const toolItems = [
        volume.project_id && role !== "guest" ? `<button type="button" role="menuitem" data-tool="compare" title="${tr("Compare this volume with another volume of its project: side by side, aligned")}">${COMPARE_ICON}<span>${tr("Compare")}</span></button>` : "",
        canFilter ? `<button type="button" role="menuitemcheckbox" aria-checked="false" data-tool="filter" data-gpu title="${tr("The Filter layout: original and filtered slice side by side, and new filtered datasets")}">${FILTER_ICON}<span>${tr("Filter")}</span></button>` : "",
        canFilter ? `<button type="button" role="menuitem" data-tool="mesh" data-gpu title="${tr("Make a mesh of the volume from a range of intensities, previewed in the slice views")}">${CUBE_ICON}<span>${tr("Create mesh")}</span></button>` : "",
        `<button type="button" role="menuitem" data-tool="pores" data-gpu title="${tr("Find the pores of the volume by a threshold: porosity, sizes, a table of every pore, and the pores in the slices and in 3D")}">${PORES_ICON}<span>${tr("Pores")}</span></button>`,
        `<button type="button" role="menuitem" data-tool="measure" data-gpu title="${tr("Measure & regions (also the Measure button, M): distances, angles, paths; regions saved with the volume, with their statistics, on a slice (rectangles, ellipses, polygons, grown, with a thickness) and in 3D (boxes, ellipsoids, cylinders, grown and imported ones); notes")}">${REGIONS_ICON}<span>${tr("Measure &amp; regions")}</span></button>`,
      ].filter(Boolean);
      const toolsMenu = toolItems.length ? `<div class="row-menu tools-menu">
        <button id="tools-btn" class="icon-btn" aria-haspopup="menu" aria-expanded="false" title="${tr("Compare with another volume, filter the slices, make a mesh, find pores or mark regions")}">${TOOLS_ICON}<span class="icon-btn-label">${tr("Tools")}</span></button>
        <div class="row-menu-list tools-menu-list" id="tools-list" role="menu" aria-label="${tr("Tools")}" hidden>${toolItems.join("")}</div>
      </div>` : "";
      content.innerHTML = `
        <div class="viewer-topbar">
          ${backToFolderButton(volume)}
          <div class="viewer-titles">
            <h1>${escapeHtml(volume.title)}</h1>
            ${volume.derived_from_id ? `<div class="viewer-desc" data-role="provenance">${tr("Filtered copy")}${volume.derived_from_title
              ? ` ${tr("of {volume}", { volume: `<a href="/viewers/volume.html?id=${volume.derived_from_id}">\u201c${escapeHtml(volume.derived_from_title)}\u201d</a>` })}` : ` ${tr("of a volume you cannot see (or that was deleted)")}`}
              \u00b7 ${escapeHtml(provenanceText(volume))}</div>` : ""}
            ${volume.description ? `<div class="viewer-desc">${escapeHtml(volume.description)}</div>` : ""}
          </div>
          <div class="viewer-topbar-actions">
            <div class="layout-seg" id="layout-seg" role="group" aria-label="${tr("View layout")}">
              <button type="button" data-layout="3d" title="${tr("3D view only")}">3D</button>
              <button type="button" data-layout="quad" title="${tr("3D view and the three slice views")}">${tr("Quad")}</button>
              <button type="button" data-layout="xy" title="${tr("XY pane: slices along Z (drag a crosshair line to tilt the planes)")}">${tr("XY")}</button>
              <button type="button" data-layout="xz" title="${tr("XZ plane: slices along Y")}">${tr("XZ")}</button>
              <button type="button" data-layout="yz" title="${tr("YZ plane: slices along X")}">${tr("YZ")}</button>
            </div>
            <div class="topbar-group" role="group" aria-label="${tr("Tools")}">
              <button id="measure-btn" class="icon-btn" aria-pressed="false" title="${tr("Measure &amp; regions (M): distances, angles, paths, regions on a slice and in 3D with their statistics, and notes")}">${RULER_ICON}<span class="icon-btn-label">${tr("Measure")}</span></button>
              <button id="animate-btn" class="icon-btn" title="${tr("Animation timeline: a camera path with clipping and transfer function changes, a 3D turntable or a slice sweep; play it or render a video")}">${ANIMATE_ICON}<span class="icon-btn-label">${tr("Animate")}</span></button>
            </div>
            <div class="topbar-group" role="group" aria-label="${tr("Save and share")}">
              <button id="bookmarks-btn" class="icon-btn" title="${tr("Save this view (camera, render settings, slice position) and come back to it later")}">${BOOKMARK_ICON}<span class="icon-btn-label">${tr("Saved views")}</span></button>
              <button id="export-btn" class="icon-btn" title="${tr("Save the 3D view or a slice as an image file at full resolution")}">${DOWNLOAD_ICON}<span class="icon-btn-label">${tr("Save image")}</span></button>
              ${isDesktop() ? "" : `<button id="share-btn" class="icon-btn" title="${tr("Copy a link to this exact view")}">${LINK_ICON}<span class="icon-btn-label">${tr("Copy link")}</span></button>`}
            </div>
            ${volume.project_id || volume.mesh_status === "ready" || toolsMenu ? `<div class="topbar-group" role="group" aria-label="${tr("Related")}">
              ${volume.project_id ? `<button id="report-btn" class="icon-btn" title="${tr("Open the project of this volume (report, attachments, other datasets) in a new tab")}">${REPORT_ICON}<span class="icon-btn-label">${tr("Open project")}</span></button>` : ""}
              ${toolsMenu}
              ${volume.mesh_status === "ready"
                ? `<button id="view-mesh" class="icon-btn" title="${tr("Open the attached mesh in the 3D mesh viewer")}">${CUBE_ICON}<span class="icon-btn-label">${tr("Open mesh")}</span></button>`
                : ""}
            </div>` : ""}
            <div class="topbar-group compact" role="group" aria-label="${tr("Window and help")}">
              <button id="fullscreen-btn" class="icon-btn" title="${tr("Fullscreen")}" aria-label="${tr("Fullscreen")}">${EXPAND_ICON}<span class="icon-btn-label">${tr("Fullscreen")}</span></button>
              <button id="help-btn" class="icon-btn" aria-label="${tr("Help")}" aria-pressed="false" title="${tr("Show help for this viewer next to the view")}">${HELP_ICON}<span class="icon-btn-label">${tr("Help")}</span></button>
            </div>
          </div>
        </div>
        <div class="viewer-canvas-wrap" id="canvas-wrap">
          <div class="viewer-canvas-area" id="canvas-area">
            <div class="slice-grid" id="slice-grid" data-layout="3d">
              <div class="slice-pane slice-pane-3d" id="pane-3d" data-visible="1"><canvas id="canvas"></canvas><div class="scale-bar" id="scale-bar" hidden><span class="scale-bar-label"></span><div class="scale-bar-line"></div></div></div>
              <div data-axis="xy"></div><div data-axis="xz"></div><div data-axis="yz"></div>
            </div>
            <div class="viewer-progress" id="load-progress"><div class="viewer-progress-bar" id="load-progress-bar"></div></div>
            <div class="viewer-load-chip" id="load-chip"><div class="spinner"></div><span id="load-text">${tr("Loading…")}</span></div>
            <div class="viewer-status" id="status"></div>
            <button type="button" class="ctl-chip" id="panel-open" style="right:12px; top:12px" hidden>${tr("Controls")}</button>
          </div>
        </div>
        <div id="anim-dock"></div>
      `;

      const descEl = content.querySelector(".viewer-desc");
      if (descEl) makeDescriptionExpandable(descEl, { title: volume.title, text: volume.description });

      const canvasWrap = $("canvas-wrap");

      $("panel-open").addEventListener("click", () => setPanelOpen(true));

      // The Tools menu. Filter and Create mesh need the slice views, which exist further down (and not without WebGPU).
      let slicesForTools = null;
      const toolsBtn = $("tools-btn");
      const toolsList = $("tools-list");
      const setToolsOpen = (open) => {
        if (!toolsList) return;
        toolsList.hidden = !open;
        toolsBtn.setAttribute("aria-expanded", String(open));
        if (open) toolsList.querySelector("button:not([hidden])")?.focus();
      };
      toolsBtn?.addEventListener("click", (e) => { e.stopPropagation(); setToolsOpen(toolsList.hidden); });
      document.addEventListener("click", (e) => { if (toolsList && !toolsList.hidden && !toolsList.contains(e.target)) setToolsOpen(false); });
      toolsList?.addEventListener("keydown", (e) => {
        if (e.key === "Escape") { setToolsOpen(false); toolsBtn.focus(); return; }
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
        e.preventDefault();
        const items = [...toolsList.querySelectorAll("button:not([hidden])")];
        const i = items.indexOf(document.activeElement);
        items[(i + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
      });
      // Create mesh and Regions: floating panels drawn by the slice views' code (opening one again closes it)
      const toolPanels = {
        mesh: { title: tr("Create mesh"), cls: "segment-tool-panel", width: 360, open: (host) => slicesForTools.openMeshTool(host), close: null },
        pores: { title: tr("Pores"), cls: "segment-tool-panel", width: 400, open: (host) => slicesForTools.openPoresTool(host), close: null },
        measure: { title: tr("Measure & regions"), cls: "segment-tool-panel regions-tool-panel", width: 400, open: (host, opts) => slicesForTools.openMeasurePanel(host, opts), close: null },
      };
      const closeToolPanel = (name) => toolPanels[name].close?.();
      const toolPanelListeners = [];
      const onToolPanel = (name, open) => toolPanelListeners.forEach((fn) => fn(name, open));
      const TOOL_ALIASES = { regions: "measure" };   // (Regions is part of Measure & regions)
      async function openToolPanel(name, opts = {}) {
        name = TOOL_ALIASES[name] ?? name;
        const t = toolPanels[name];
        if (t.close) { t.close(); return; }
        if (name === "mesh") closeToolPanel("pores"); else if (name === "pores") closeToolPanel("mesh");   // (both tint the slices)
        const host = document.createElement("div");
        host.className = t.cls;
        let unmount = null;
        let closed = false;
        const panel = openFloatingPanel({
          id: `${name}-tool`, title: t.title, content: host, anchor: toolsBtn, align: "right", width: t.width,
          onClose: () => { closed = true; t.close = null; unmount?.(); onToolPanel(name, false); },
        });
        t.close = panel?.close ?? null;
        onToolPanel(name, !!t.close);
        try {
          const off = await t.open(host, opts);
          if (closed) off(); else unmount = off;
        } catch (err) {
          host.innerHTML = `<div class="filter-note filter-unavailable">${tr("This tool needs the slice views, which are unavailable: {message}", { message: escapeHtml(err.message) })}</div>`;
        }
      }
      // a tool opened from another one (the Regions panel's "Create mesh…"): opened afresh
      window.addEventListener("vg:open-tool", (e) => {
        const name = TOOL_ALIASES[e.detail?.tool] ?? e.detail?.tool;
        if (!toolPanels[name] || !slicesForTools) return;
        toolPanels[name].close?.();
        openToolPanel(name);
      });
      toolsList?.addEventListener("click", (e) => {
        const item = e.target.closest("button[data-tool]");
        if (!item) return;
        setToolsOpen(false);
        const tool = item.dataset.tool;
        if (tool === "compare") openVolumeComparisons({ volume, isEditor: role === "editor" || role === "admin" });
        else if (tool === "filter" && slicesForTools) slicesForTools.requestLayout(slicesForTools.layout === "filter" ? "quad" : "filter");
        else if ((tool === "mesh" || tool === "measure" || tool === "pores") && slicesForTools) openToolPanel(tool);
      });
      $("report-btn")?.addEventListener("click", () => {
        // The sign-in is a cookie, shared by every tab and window: a new one needs nothing from this page.
        window.open(`/project.html?id=${volume.project_id}`, "_blank", "noopener,noreferrer");
      });
      const fullscreenBtn = $("fullscreen-btn");
      fullscreenBtn.addEventListener("click", () => {
        if (document.fullscreenElement) {
          document.exitFullscreen();
        } else {
          canvasWrap.requestFullscreen().catch((err) => alert(tr("Couldn't enter fullscreen: {message}", { message: err.message })));
        }
      });
      document.addEventListener("fullscreenchange", () => {
        const isFull = document.fullscreenElement === canvasWrap;
        fullscreenBtn.innerHTML = isFull
          ? `${COLLAPSE_ICON}<span class="icon-btn-label">${tr("Exit fullscreen")}</span>`
          : `${EXPAND_ICON}<span class="icon-btn-label">${tr("Fullscreen")}</span>`;
        fullscreenBtn.title = isFull ? tr("Exit fullscreen") : tr("Fullscreen");
        fullscreenBtn.setAttribute("aria-label", fullscreenBtn.title);
      });

      const gpu = webgpuStatus();
      if (!gpu.ok) {
        $("layout-seg").hidden = true;
        toolsList?.querySelectorAll("[data-gpu]").forEach((b) => { b.hidden = true; });   // (Filter and Create mesh: slice views)
        if (toolsList && !toolsList.querySelector("button:not([hidden])")) toolsBtn.hidden = true;
        showStatus(gpu.message, { busy: false });
        return;
      }

      // Levels are sharded-volume LOD indices: 0 = full resolution, higher
      // = coarser. Defaulting to the middle of the pyramid means the finest
      // (most memory/bandwidth-hungry) half is never streamed unless the
      // user explicitly asks for it — see the "Max detail level" control.
      const numLevels = volume.num_lod_levels;
      const fromUrl = paramsToOptions(params, numLevels);
      const defaultMinLevel = numLevels && numLevels > 1 ? Math.floor(numLevels / 2) : null;
      let activeMinLevel = fromUrl.minLevel ?? defaultMinLevel;
      // View/transfer-function state to hand to the next KilnViewer: initially
      // whatever the URL says, afterwards a snapshot of the live viewer.
      let nextOptions = fromUrl.options;

      // KilnViewer only tells its engine about a size change when the canvas
      // size differs from the element's current size. A canvas that was used
      // by a previous viewer already has the right size, so the new engine
      // never got sized and nothing was drawn. Every (re)load therefore uses
      // a brand-new canvas (starting at 1x1, so a resize is always seen).
      // loadToken discards the result of a load superseded by a newer one.
      let loadToken = 0;

      let stopStats = null;
      let stopScaleBar = null;
      let urlSync = null;

      // Slice views (xy / xz / yz panes + quad layout). Nothing is
      // fetched or allocated until a slice layout is chosen or the URL asks for one.
      const slices = setupSliceIntegration({
        grid: $("slice-grid"),
        seg: $("layout-seg"),
        blockedLayouts: blockedLayoutsFor(role), // the Filter layout is for everybody with an account, not for guests
        dataset: { volumeId, title: volume.title, role, levels: volume.num_lod_levels ?? 0 },
        preview3d: (value) => showIsoIn3d?.(value),
        getAccessUrl: async () => (await api.sliceAccessUrl(volumeId)).url,
        params,
        debug: params.get("debug") === "slices",
        onError: (message) => {
          showStatus(message, { busy: false });
          setTimeout(() => { if (currentViewer) $("status").style.display = "none"; }, 6000);
        },
      });
      sliceUrlParams = () => slices.toParams();
      let initialLayoutApplied = false;

      function replaceCanvas() {
        const canvas = document.createElement("canvas");
        canvas.id = "canvas";
        canvas.width = 1;
        canvas.height = 1;
        $("canvas").replaceWith(canvas);
        return canvas;
      }

      async function loadVolume(minLevel, overrideOptions = null) {
        const token = ++loadToken;
        activeMinLevel = minLevel;

        // Snapshot the live view + transfer function BEFORE tearing anything
        // down, so a reload (e.g. a new max detail level) changes nothing visually.
        if (currentViewer) {
          urlSync?.stop();
          urlSync = null;
          nextOptions = stateToOptions(currentViewer.getState());
        }
        if (overrideOptions) nextOptions = { ...nextOptions, ...overrideOptions }; // e.g. a bookmark's render settings
        showStatus(currentViewer ? tr("Reloading volume…") : tr("Requesting WebGPU device…"));
        setLoadUi("indeterminate", 0, tr("Loading…"));
        if (stopStats) {
          stopStats();
          stopStats = null;
        }
        if (stopScaleBar) {
          stopScaleBar();
          stopScaleBar = null;
        }
        if (currentViewer) {
          const old = currentViewer;
          currentViewer = null;
          slices.detachViewer();
          try {
            old.dispose();
          } catch (err) {
            console.warn("Viewer dispose failed:", err);
          }
        }
        canvasWrap.querySelector(".ctl-panel")?.remove();
        if (token !== loadToken) return;

        try {
          histogramPromise = histogramPromise || api.volumeHistogram(volumeId); // fetched once, in parallel
          sliceInfoPromise = sliceInfoPromise || api.sliceInfo(volumeId);
          const access = await api.volumeDataAccessUrl(volumeId, minLevel);
          if (token !== loadToken) return;
          // The brick cache worker (js/sw.js). On the first visit this waits until it controls the page,
          // so the first load is cached too; it never blocks for long or fails the load.
          await startBrickCache();
          watchDataAccess(volumeId); // asks for a reload when the data link expires
          resetDataAccessWatch();    // this is a fresh link: allow the notice again
          // Renew the token in the background before it runs out, without rebuilding the viewer
          setDataAccess({
            url: access.url,
            ttlMs: (access.expires_in_minutes || 0) * 60000,
            renew: async () => (await api.volumeDataAccessUrl(volumeId, minLevel)).url,
          });

          if (token !== loadToken) return;

          // The atlas gets the VRAM the user selected, but no more than this
          // dataset can fill. The engine clamps it to the device limits and
          // steps it down if the allocation fails.
          const atlas = await planAtlas(access.url, { vramMB: atlasVramMB });
          if (token !== loadToken) return;
          console.info(`[atlas] ${Math.round(atlas.budgetBytes / 1e6)} MB budget (${atlas.source})`);
          // The first view starts from the server's isoValue (the isosurface level) and ramp (the opacity curve of the
          // transfer function); a URL, a bookmark or the view before a reload has the last word.
          const [startHistogram, startInfo] = await Promise.all([histogramPromise, sliceInfoPromise]);
          if (token !== loadToken) return;
          const startOptions = { ...nextOptions };
          const defaults = viewerDefaults(startInfo, startHistogram, startOptions);
          if (startOptions.isoValue === undefined && defaults.isoValue !== undefined) startOptions.isoValue = defaults.isoValue;
          // (the seismic preset brings its own opacity curve)
          if (startOptions.tfPoints === undefined && startOptions.tfPreset !== "seismic" && defaults.tfPoints) startOptions.tfPoints = defaults.tfPoints;
          const viewer = await KilnViewer.create(replaceCanvas(), access.url, {
            ...startOptions,
            atlasBudgetBytes: atlas.budgetBytes,
          });
          if (token !== loadToken) {
            viewer.dispose();
            return;
          }
          currentViewer = viewer;
          $("status").style.display = "none";
          histogramData = await histogramPromise; // null if the volume has none: the preview then has no backdrop
          if (token !== loadToken) {
            viewer.dispose();
            return;
          }
          syncHistogram(viewer, histogramData);
          slices.setHistogram(histogramData); // the slice controls draw it behind their opacity curve
          buildControlPanel(viewer, canvasWrap, {
            slices, // the slice integration (the crop editor shares the 3D view's mouse with the ruler)
            numLodLevels: numLevels,
            minLevel,
            onMinLevelChange: (newMinLevel) => loadVolume(newMinLevel),
            atlasVramMB,
            onAtlasVramChange: (mb) => {
              atlasVramMB = mb;
              saveAtlasMB(mb);
              loadVolume(activeMinLevel);
            },
          });
          stopStats = startStatsLoop(viewer, atlas);
          stopScaleBar = startScaleBar(viewer, $("pane-3d"), $("scale-bar"));
          if (!uiState.freeRotation) viewer.camera.setFreeRotation?.(false);
          urlSync = startUrlSync(viewer, () => activeMinLevel);
          slices.attachViewer(viewer);
          slices.mountControls(canvasWrap.querySelector(".ctl-panel-body"));
          if (!initialLayoutApplied) {
            initialLayoutApplied = true;
            slices.applyInitial();
          }
          startAutoplay();
          openBookmarkLink();
        } catch (err) {
          if (token !== loadToken) return;
          console.error(err);
          setLoadUi("off");
          showStatus(tr("Could not load volume: {message}", { message: err.message }), { busy: false });
        }
      }

      loadVolume(activeMinLevel);

      // ---- Bookmarks: saved views (camera, render settings, slice position)
      // every bookmark is in the database: accounts make them (guests of a share link only open them), editors can also
      // make short /s/ links to them
      const bookmarkStore = createBookmarkStore({
        api, volumeId, canSave: role !== "guest", canShortLink: (role === "admin" || role === "editor") && !isDesktop(), local: isDesktop(),
      });

      // A small JPEG of the current 3D view, for the list. Best effort: a bookmark is fine without it.
      async function viewThumbnail(viewer) {
        try {
          const bitmap = await createImageBitmap(await viewer.captureImage("image/png"), { resizeWidth: 240, resizeQuality: "medium" });
          const c = document.createElement("canvas");
          c.width = bitmap.width;
          c.height = bitmap.height;
          c.getContext("2d").drawImage(bitmap, 0, 0);
          bitmap.close?.();
          const url = c.toDataURL("image/jpeg", 0.72);
          return url.length < 55000 ? url : null;
        } catch (_) {
          return null;
        }
      }

      async function captureBookmark() {
        const viewer = currentViewer;
        if (!viewer) throw new Error(tr("The 3D view is not ready yet"));
        const options = stateToOptions(viewer.getState());
        delete options.renderScale; // a performance setting of this screen, not part of a view
        let pose = null;
        try { pose = readPose(viewer.camera); } catch (_) { /* no free-rotation camera: the view still restores */ }
        const sliceParams = {};
        for (const [k, val] of Object.entries(sliceUrlParams())) sliceParams[k] = String(val);
        return {
          options,
          pose,
          min_level: Number.isInteger(activeMinLevel) ? activeMinLevel : null,
          slices: Object.keys(sliceParams).length ? sliceParams : null,
          thumb: await viewThumbnail(viewer),
        };
      }

      // The camera glides to a pose in a moment instead of jumping
      function flyTo(viewer, target, ms = 800) {
        return new Promise((resolve) => {
          let from;
          try { from = readPose(viewer.camera); } catch (_) { writePose(viewer.camera, target); resolve(); return; }
          viewer.camera.setFreeRotation?.(true);
          const t0 = performance.now();
          const step = (now) => {
            if (viewer !== currentViewer) { resolve(); return; }
            const t = Math.min(1, (now - t0) / ms);
            const eased = t * t * (3 - 2 * t);
            writePose(viewer.camera, t >= 1 ? target : interpolatePose(from, target, eased));
            if (t < 1) requestAnimationFrame(step); else resolve();
          };
          requestAnimationFrame(step);
        });
      }

      async function restoreBookmark(entry) {
        const b = entry.spec;
        player.stop(); // a running path would fight the camera
        if (b.slices || slices.views) {
          const layout = b.slices?.layout || "3d";
          await slices.requestLayout(layout);
          // the whole slice view: what the bookmark leaves out is the default, not what is on screen now
          if (slices.views && b.slices) slices.views.state.applyParams({ ...b.slices, layout }, { complete: true });
        }
        const viewer = currentViewer;
        if (!viewer) return;
        const current = stateToOptions(viewer.getState());
        const { cam, ...want } = b.options;
        const levelChanged = Number.isInteger(b.min_level) && b.min_level !== activeMinLevel;
        const settingsChanged = Object.keys(want).some((k) => JSON.stringify(want[k]) !== JSON.stringify(current[k]));
        if (settingsChanged || levelChanged) {
          // other render settings (mode, transfer function, clipping, ...): rebuild the viewer with them
          await loadVolume(levelChanged ? b.min_level : activeMinLevel, { ...want, ...(cam ? { cam } : {}) });
        } else if (b.pose) {
          await flyTo(viewer, b.pose);
        } else if (cam) {
          await loadVolume(activeMinLevel, { cam });
        }
      }

      // Playing a camera path, turntable or slice sweep on screen by itself, and the saved paths (this browser's,
      // and the shared ones editors keep on the server). ?play=<id> in the link starts a shared one.
      const player = createPlayer({
        host: canvasWrap,
        getViewer: () => currentViewer,
        getSlices: () => slices.views,
        is3dVisible: () => $("pane-3d").dataset.visible === "1" && !!currentViewer,
        onChange: (state) => {
          if (state !== "idle") return;
          const url = new URL(window.location.href); // stopped: the link no longer starts it again
          if (url.searchParams.has("play") || url.searchParams.has(ANIM_PARAM)) {
            url.searchParams.delete("play");
            url.searchParams.delete(ANIM_PARAM);
            history.replaceState(history.state, "", url.pathname + url.search + url.hash);
          }
        },
      });
      // saved paths are in the database like the bookmarks: accounts save them, guests of a share link only play them,
      // editors can also make short /s/ links to them
      const pathStore = createPathStore({
        api, volumeId, canSave: role !== "guest", canShortLink: (role === "admin" || role === "editor") && !isDesktop(), local: isDesktop(),
      });
      let autoplayStarted = false;
      let bookmarkLinkOpened = false;
      async function openBookmarkLink() { // ?bookmark=<id>
        const id = params.get("bookmark");
        if (!id || bookmarkLinkOpened) return;
        bookmarkLinkOpened = true;
        try {
          await restoreBookmark(await bookmarkStore.get(id));
        } catch (err) {
          console.error("[bookmark link]", err);
          showStatus(tr("Could not open the bookmark: {message}", { message: err.message }), { busy: false });
        }
      }
      async function startAutoplay() {
        const id = params.get("play");
        const animText = params.get(ANIM_PARAM); // a link to an animation that was never saved: the animation is in the link
        if ((!id && !animText) || autoplayStarted) return;
        autoplayStarted = true;
        try {
          let spec;
          if (id) spec = (await pathStore.get(id)).spec;
          else {
            spec = await decodeSpec(animText);
            if (!spec) throw new Error(tr("The animation in this link is damaged, too long or from a newer version"));
          }
          if (spec.kind === "slices") await slices.requestLayout(spec.axis);
          getTimeline().load(spec); // the timeline shows what plays (it stays hidden until Animate is pressed)
          await player.play(spec);
        } catch (err) {
          console.error("[autoplay]", err);
          showStatus(tr("Could not start the saved path: {message}", { message: err.message }), { busy: false });
        }
      }

      // Last resort when the background renewal of the data token (see setDataAccess) has failed: rebuilds the
      // viewer with a fresh one. The view, transfer function and clipping carry over, the bricks come back
      // from the browser's brick cache or the server. Resolves with the new viewer.
      async function refreshDataAccess() {
        await loadVolume(activeMinLevel);
        if (!currentViewer) throw new Error(tr("Access to the volume’s data could not be renewed"));
        return currentViewer;
      }

      // Share view URL button
      // Help: a floating panel, not a dialog, so the view stays usable while it is open.
      const helpBtn = document.getElementById("help-btn");
      helpBtn.addEventListener("click", () => {
        const open = toggleHelpPanel({ topic: "volume", role: getRole(), desktop: isDesktop(), onClose: () => helpBtn.setAttribute("aria-pressed", "false") });
        helpBtn.setAttribute("aria-pressed", String(open));
      });

      // Export: the 3D render at render scale 1.00 once everything has been streamed in, or a slice at
      // one pixel per voxel. Not modal, so it can stay open while you move to the next slice.
      const capture3d = async (onProgress) => {
        for (let attempt = 0; ; attempt++) {
          let viewer = currentViewer;
          if (!viewer) throw new Error(tr("The 3D view is not ready yet"));
          let expired = false;
          const unsubscribe = onDataAccessExpired(() => { expired = true; });
          try {
            if (dataAccessExpiresAt() != null && dataAccessExpiresAt() - Date.now() < Math.min(60000, dataAccessTtlMs() / 10)) {
              onProgress(tr("Renewing access to the data…"));
              viewer = await refreshDataAccess();
            }
            const current = viewer;
            return await captureStill(current, { isCurrent: () => current === currentViewer, onProgress, expired: () => expired });
          } catch (err) {
            if (!err.expired || attempt >= 2) throw err;
            onProgress(tr("Renewing access to the data…"));
            await refreshDataAccess(); // then draw it again
          } finally {
            unsubscribe();
          }
        }
      };

      const exportBtn = document.getElementById("export-btn");
      exportBtn.addEventListener("click", () => {
        const open = openExportPanel({
          anchor: exportBtn,
          baseName: volume.slug,
          description: volume.title,
          onClose: () => exportBtn.setAttribute("aria-pressed", "false"),
          targets: () => {
            const list = [];
            if (currentViewer && $("pane-3d").dataset.visible === "1") list.push({ id: "3d", kind: "3d", label: tr("3D render"), name: "3d" });
            const filter = slices.views?.filter; // (the Filter layout: its slice can be saved filtered, see "Include filters")
            for (const s of slices.views?.visibleSlices() ?? []) {
              list.push({ id: s.axis, kind: "slice", label: s.label, name: s.name, ...(filter ? { filters: true, filtersActive: filter.isActive(), filtersSkipped: filter.exportSkipped() } : {}) });
            }
            return list;
          },
          sizeOf: (id, area) => {
            if (id === "3d") { const c = $("canvas"); return c ? { width: c.width, height: c.height } : null; }
            return slices.views ? slices.views.exportRegion(id, area) : null;
          },
          capture: (id, opts, onProgress) => {
            if (id === "3d") return capture3d(onProgress);
            onProgress(tr("Loading the slice…"));
            return slices.views.exportSlice(id, { ...opts, onProgress });
          },
          note3d: () => (activeMinLevel > 0
            ? tr("It uses the data up to Max detail level {level}; set that to 0 under Advanced for the finest detail.", { level: activeMinLevel })
            : ""),
        });
        exportBtn.setAttribute("aria-pressed", String(!!open));
      });

      const bookmarksBtn = document.getElementById("bookmarks-btn");
      bookmarksBtn.addEventListener("click", () => {
        const open = openBookmarksPanel({
          anchor: bookmarksBtn,
          store: bookmarkStore,
          capture: captureBookmark,
          restore: restoreBookmark,
          onClose: () => bookmarksBtn.setAttribute("aria-pressed", "false"),
        });
        bookmarksBtn.setAttribute("aria-pressed", String(!!open));
      });

      // The ruler: measures distances in the slice panes and the 3D view. Its measurements live in the slice views'
      // state (they are made on demand); the button follows the ruler's state, which M and the Measure section change too.
      const measureBtn = document.getElementById("measure-btn");
      // The Measure button opens (and closes) the Measure & regions panel, with the ruler on; M (and the panes' ruler
      // buttons) turn the ruler on, which opens the panel too
      measureBtn.addEventListener("click", () => openToolPanel("measure", { startRuler: true }));
      toolPanelListeners.push((name, open) => { if (name === "measure") measureBtn.setAttribute("aria-pressed", String(open)); });
      slices.onMeasuring((on) => { if (on && !toolPanels.measure.close) openToolPanel("measure"); });
      slices.onLayout((layout) => { measureBtn.hidden = layout === "filter"; }); // (the Filter layout has no ruler)
      slicesForTools = slices;
      {
        const filterItem = toolsList?.querySelector('[data-tool="filter"]');
        const markFilter = (layout) => {
          filterItem?.setAttribute("aria-checked", String(layout === "filter"));
          toolsBtn?.classList.toggle("active", layout === "filter");
        };
        slices.onLayout((layout) => {
          markFilter(layout);
          if (layout === "filter") { closeToolPanel("mesh"); closeToolPanel("measure"); closeToolPanel("pores"); }   // (they draw in the other layouts' panes)
        });
      }

      // The animation timeline docks below the panes. It is made when first needed (a link can play an animation
      // before Animate is pressed) and keeps its settings and views while it is hidden.
      const animateBtn = document.getElementById("animate-btn");
      let timeline = null;
      function getTimeline() {
        if (!timeline) {
          timeline = createTimeline({
            dock: $("anim-dock"),
            baseName: volume.slug,
            description: volume.title,
            getViewer: () => currentViewer,
            getSlices: () => slices.views,
            getCanvas: () => $("canvas"),
            pane: $("pane-3d"),
            player,
            store: pathStore,
            bookmarks: bookmarkStore,
            access: {
              expiresAt: dataAccessExpiresAt,
              ttlMs: dataAccessTtlMs,
              renew: refreshDataAccess,
              onExpired: onDataAccessExpired,
            },
            onToggle: (open) => {
              animateBtn.setAttribute("aria-pressed", String(open));
              window.dispatchEvent(new Event("resize")); // the panes gained or lost height
            },
          });
        }
        return timeline;
      }
      animateBtn.addEventListener("click", () => getTimeline().toggle());

      document.getElementById("share-btn")?.addEventListener("click", async () => { // (none in the desktop edition)
        const currentViewQuery =
          window.location.search.replace(/^\?/, "") +
          (window.location.hash ? "&" + window.location.hash.slice(1) : "");
        const btn = document.getElementById("share-btn");
        const origHtml = btn.innerHTML;

        // Readers just copy the direct current view URL
        if (role !== "editor" && role !== "admin") {
          try {
            await navigator.clipboard.writeText(window.location.href);
            btn.textContent = tr("Copied!");
            setTimeout(() => { btn.innerHTML = origHtml; }, 1200);
          } catch (_) {}
          return;
        }

        let cfg;
        try {
          cfg = await api.suggestShareCode();
        } catch (_) {
          cfg = { min_length: 4, max_length: 16, suggested_code: "" };
        }

        let modalRoot = document.getElementById("modal-root");
        if (!modalRoot) {
          modalRoot = document.createElement("div");
          modalRoot.id = "modal-root";
          document.body.appendChild(modalRoot);
        }

        const DESC_DIRECT =
          tr("Copies a direct link to this camera angle and transfer function. The recipient must sign in with an account that has access.");
        const DESC_TIMED =
          tr("Generates a short, time-limited public link (/s/code) that opens this exact view directly without signing in.");

        modalRoot.innerHTML = `
          <div class="modal-backdrop" id="share-modal-backdrop">
            <div class="modal share-modal" role="dialog" aria-modal="true" aria-labelledby="share-modal-title">
              <div class="share-modal-head">
                <h2 id="share-modal-title">${tr("Share current view")}</h2>
              </div>

              <div class="share-mode-switch" id="share-mode-switch" data-mode="direct" role="tablist">
                <div class="share-mode-thumb"></div>
                <button type="button" class="share-mode-btn active" data-set-mode="direct" role="tab" aria-selected="true">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <rect x="3" y="11" width="18" height="11" rx="2" ry="2"/>
                    <path d="M7 11V7a5 5 0 0 1 10 0v4"/>
                  </svg>
                  <span>${tr("Members only")}</span>
                </button>
                <button type="button" class="share-mode-btn" data-set-mode="timed" role="tab" aria-selected="false">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <circle cx="12" cy="12" r="10"/>
                    <line x1="2" y1="12" x2="22" y2="12"/>
                    <path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>
                  </svg>
                  <span>${tr("Public token link")}</span>
                </button>
              </div>

              <p class="share-mode-desc" id="share-mode-desc">${DESC_DIRECT}</p>
              <div id="modal-error" style="display:none;margin-bottom:0.9em" class="error-box"></div>

              <div class="share-drawer" id="timed-drawer">
                <div class="share-drawer-inner">
                  <div class="share-drawer-card">
                    <div class="field" style="margin:0">
                      <label for="m-code">${tr("Short link name ({min_length}–{max_length} chars)", { min_length: cfg.min_length, max_length: cfg.max_length })}</label>
                      <div class="share-code-row">
                        <span class="share-code-prefix">/s/</span>
                        <input id="m-code" class="mono" value="${escapeHtml(cfg.suggested_code)}" minlength="${cfg.min_length}" maxlength="${cfg.max_length}" />
                        <button type="button" class="share-regen-btn" id="m-regen" title="${tr("Generate new random code")}" aria-label="${tr("Generate new random code")}">
                          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M21 2v6h-6"/>
                            <path d="M3 12a9 9 0 0 1 15-6.7L21 8"/>
                            <path d="M3 22v-6h6"/>
                            <path d="M21 12a9 9 0 0 1-15 6.7L3 16"/>
                          </svg>
                        </button>
                      </div>
                    </div>

                    <div class="field" style="margin:0">
                      <label for="m-exp">${tr("Expires after")}</label>
                      <select id="m-exp">
                        <option value="60">${tr("1 hour")}</option>
                        <option value="1440" selected>${tr("24 hours")}</option>
                        <option value="10080">${tr("7 days")}</option>
                        <option value="43200">${tr("30 days")}</option>
                        <option value="262800">${tr("6 months")}</option>
                        <option value="525600">${tr("1 year")}</option>
                        <option value="0">${tr("Never")}</option>
                      </select>
                    </div>
                  </div>
                </div>
              </div>

              <div class="modal-actions">
                <button type="button" id="m-cancel">${tr("Cancel")}</button>
                <button type="button" class="primary" id="m-submit" style="display:inline-flex;align-items:center;gap:0.45em">
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <rect x="9" y="9" width="13" height="13" rx="2" ry="2"/>
                    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>
                  </svg>
                  <span id="m-submit-label">${tr("Copy direct link")}</span>
                </button>
              </div>
            </div>
          </div>
        `;

        let mode = "direct";
        const switchEl = document.getElementById("share-mode-switch");
        const descEl = document.getElementById("share-mode-desc");
        const drawerEl = document.getElementById("timed-drawer");
        const submitLabel = document.getElementById("m-submit-label");
        const errBox = document.getElementById("modal-error");

        const close = () => { modalRoot.innerHTML = ""; };
        document.getElementById("m-cancel").addEventListener("click", close);
        document.getElementById("share-modal-backdrop").addEventListener("click", (e) => {
          if (e.target === e.currentTarget) close();
        });

        switchEl.querySelectorAll("[data-set-mode]").forEach((tabBtn) => {
          tabBtn.addEventListener("click", () => {
            mode = tabBtn.dataset.setMode;
            switchEl.dataset.mode = mode;
            switchEl.querySelectorAll("[data-set-mode]").forEach((b) => {
              const active = b.dataset.setMode === mode;
              b.classList.toggle("active", active);
              b.setAttribute("aria-selected", String(active));
            });
            descEl.textContent = mode === "timed" ? DESC_TIMED : DESC_DIRECT;
            drawerEl.classList.toggle("open", mode === "timed");
            submitLabel.textContent = mode === "timed" ? tr("Create & copy link") : tr("Copy direct link");
            errBox.style.display = "none";
          });
        });

        document.getElementById("m-regen").addEventListener("click", async () => {
          const n = await api.suggestShareCode();
          document.getElementById("m-code").value = n.suggested_code;
        });

        document.getElementById("m-submit").addEventListener("click", async () => {
          errBox.style.display = "none";
          try {
            let linkToCopy = window.location.href;
            if (mode === "timed") {
              const code = document.getElementById("m-code").value.trim();
              const exp = parseInt(document.getElementById("m-exp").value, 10);
              const res = await api.createShare({
                code,
                asset_type: "volume",
                asset_id: Number(volumeId),
                expires_in_minutes: exp,
                view_query: currentViewQuery,
              });
              linkToCopy = res.url;
            }
            if (navigator.clipboard) await navigator.clipboard.writeText(linkToCopy);
            btn.textContent = tr("Copied!");
            setTimeout(() => { btn.innerHTML = origHtml; }, 1200);
            close();
          } catch (err) {
            errBox.textContent = err.message;
            errBox.style.display = "block";
          }
        });
      });
      const viewMeshBtn = $("view-mesh");
      if (viewMeshBtn) {
        viewMeshBtn.addEventListener("click", () => {
          window.location.href = `/viewers/mesh.html?volume=${encodeURIComponent(volumeId)}`;
        });
      }

      const downloadBtn = $("download-mesh");
      if (downloadBtn) {
        downloadBtn.addEventListener("click", async () => {
          try {
            const access = await api.meshAccessUrl(volumeId);
            const target = safeUrl(access.url);
            if (!target) throw new Error(tr("The server returned an invalid download link."));
            window.location.href = target;
          } catch (err) {
            alert(err.message);
          }
        });
      }
    }

    // Keeps the page URL in sync with the live view (camera, mode, transfer
    // function, clip range, ...) so a reload or a copied link restores it.
    function startUrlSync(viewer, getMinLevel) {
      let last = window.location.search;
      const write = () => {
        try {
          const p = stateToParams(viewer.getState(), getMinLevel());
          for (const [k, v] of Object.entries(sliceUrlParams())) p.set(k, v);
          const now = new URLSearchParams(window.location.search);
          const play = now.get("play"); // a link that plays a saved path
          if (play) p.set("play", play);
          const anim = now.get(ANIM_PARAM); // a link that carries an animation that was not saved
          if (anim) p.set(ANIM_PARAM, anim);
          const qs = "?" + p.toString();
          if (qs !== last) {
            history.replaceState(history.state, "", window.location.pathname + qs + window.location.hash);
            last = qs;
          }
        } catch (_) {
          // replaceState can be rate-limited by the browser; the next tick retries.
        }
      };
      const timer = setInterval(write, 500);
      write();
      return { flush: write, stop: () => { write(); clearInterval(timer); } };
    }

    // The side panel: a segmented mode switch, a "swap region" whose contents
    // depend on the selected mode (transfer function + windowing + density
    // for DVR, windowing for MIP, + iso value for ISO), a collapsible Scene
    // section (up axis, wireframe/axis overlays, per-axis clip range in voxel
    // coordinates), a closed-by-default Info section (live render statistics)
    // and a collapsible Advanced section (render scale, max detail level,
    // LOD/jitter/TAA/indirection). The slice views have their own section.
    function buildControlPanel(viewer, container, lodOptions) {

      const renderer = viewer.renderer;
      const camera = viewer.camera;
      const [dimX, dimY, dimZ] = viewer.metadata.dimensions;
      const dims = { X: dimX, Y: dimY, Z: dimZ };

      const state = {
        mode: ["dvr", "mip", "iso"].includes(viewer.mode) ? viewer.mode : "dvr",
        lod: viewer.mode === "lod",
        upAxis: camera.getUpAxis(),
        clipMinX: Math.round(renderer.clipMin[0] * dimX),
        clipMinY: Math.round(renderer.clipMin[1] * dimY),
        clipMinZ: Math.round(renderer.clipMin[2] * dimZ),
        clipMaxX: Math.round(renderer.clipMax[0] * dimX) || dimX,
        clipMaxY: Math.round(renderer.clipMax[1] * dimY) || dimY,
        clipMaxZ: Math.round(renderer.clipMax[2] * dimZ) || dimZ,
      };

      function effectiveMode() {
        if (state.lod && state.mode === "dvr") return "lod";
        return state.mode; // MIP/ISO have no LOD-streaming variant
      }
      function applyMode() { viewer.mode = effectiveMode(); }

      const dirty = () => {
        renderer.markDirty();
        renderer.resetAccumulation();
      };

      // --- crop shapes (kiln-render patch 0007): one of each kind, each switchable and set to remove its inside
      // or its outside. Position is a fraction of the volume box; sizes are fractions of its longest side. ---
      const canCrop = typeof renderer.setCropShapes === "function";
      const slices = lodOptions.slices;
      const CROP_UI = {
        plane: { label: tr("Plane"), sides: ["\u2212 side", "+ side"], sizes: [] },
        box: { label: tr("Cube"), sizes: [[tr("Size X"), 0, 1 / 200, 150], [tr("Size Y"), 1, 1 / 200, 150], [tr("Size Z"), 2, 1 / 200, 150]] },
        cylinder: { label: tr("Cylinder"), sizes: [[tr("Radius"), 0, 1 / 100, 75], [tr("Length"), 1, 1 / 200, 150]] },
        sphere: { label: tr("Sphere"), sizes: [[tr("Radius"), 0, 1 / 100, 75]] },
      };
      const CROP_DIMS = [dimX, dimY, dimZ]; // a shape's position is shown in voxels (it is stored as a fraction of the volume box)
      const CROP_DEFAULT_SIZE = { plane: [0, 0, 0], box: [0.25, 0.25, 0.25], cylinder: [0.25, 0.25, 0], sphere: [0.25, 0, 0] };
      const PLANE_AXIS_ROTATION = { X: [0, 90, 0], Y: [-90, 0, 0], Z: [0, 0, 0] }; // turns the plane's normal onto +X / +Y / +Z
      const existingCrop = canCrop ? renderer.getCropShapes() : [];
      const cropList = CROP_TYPES.map((type) => {
        const e = existingCrop.find((s) => s.type === type);
        return e ? { ...e, center: [...e.center], size: [...e.size], rotation: [...e.rotation] }
          : { type, enabled: false, mode: "inside", center: [0.5, 0.5, 0.5], size: [...CROP_DEFAULT_SIZE[type]], rotation: [0, 0, 0] };
      });
      const cropSliderHtml = (role, label, min, max, value) => `
        <div class="ctl-slider-row">
          <span class="ctl-row-label ctl-slider-label">${label}</span>
          <div class="ctl-slider-track">
            <div class="ctl-slider-fill" data-role="fill-${role}"></div>
            <input type="range" class="ctl-slider-input" data-role="slider-${role}" min="${min}" max="${max}" step="1" value="${Math.round(value)}">
          </div>
          <span class="ctl-row-value ctl-mono" data-role="value-${role}"></span>
        </div>`;
      function cropShapeHtml(shape) {
        const ui = CROP_UI[shape.type];
        const sides = ui.sides || [tr("Remove inside"), tr("Remove outside")];
        const sideTitles = shape.type === "plane"
          ? [tr("Removes the part behind the plane (the side its normal points away from); the − side is the lower end of the axis"), tr("Removes the part in front of the plane (the side its normal points to)")]
          : [tr("Cuts the shape out of the volume"), tr("Keeps only what is inside the shape")];
        return `
          <div class="ctl-crop" data-crop="${shape.type}">
            <label class="ctl-toggle-row">
              <span class="ctl-row-label ctl-toggle-label">${ui.label}</span>
              <input type="checkbox" class="ctl-toggle-input" data-role="crop-on-${shape.type}" ${shape.enabled ? "checked" : ""}>
              <span class="ctl-toggle-track"></span>
            </label>
            <div class="ctl-crop-body"${shape.enabled ? "" : " hidden"}>
              <div class="ctl-segmented" data-role="crop-mode-${shape.type}">
                ${["inside", "outside"].map((m, i) => `<button type="button" class="ctl-segment${shape.mode === m ? " active" : ""}" data-mode="${m}" title="${sideTitles[i]}">${sides[i]}</button>`).join("")}
              </div>
              ${shape.type === "plane" ? `<div class="ctl-segmented" data-role="crop-axis-plane" title="${tr("Turn the plane so that it is perpendicular to an axis")}">
                ${["X", "Y", "Z"].map((a) => `<button type="button" class="ctl-segment" data-axis="${a}">${tr("Normal {a}", { a })}</button>`).join("")}
              </div>` : ""}
              ${["X", "Y", "Z"].map((a, i) => cropSliderHtml(`crop-${shape.type}-p${i}`, tr("Position {a}", { a }), 0, CROP_DIMS[i], shape.center[i] * CROP_DIMS[i])).join("")}
              ${ui.sizes.map(([label, i, scale, max]) => cropSliderHtml(`crop-${shape.type}-s${i}`, label, 1, max, shape.size[i] / scale)).join("")}
              ${["X", "Y", "Z"].map((a, i) => cropSliderHtml(`crop-${shape.type}-r${i}`, tr("Rotate {a}", { a }), -180, 180, shape.rotation[i])).join("")}
            </div>
          </div>`;
      }

      const arrowSvg = `<svg class="ctl-panel-arrow" viewBox="0 0 8 8" width="8" height="8"><path d="M2 0l4 4-4 4z" fill="currentColor"/></svg>`;
      const collapsibleArrow = arrowSvg.replace('class="ctl-panel-arrow"', 'class="ctl-collapsible-arrow"');

      const panel = document.createElement("aside");
      panel.className = "ctl-panel";
      panel.hidden = !uiState.panelOpen;
      panel.innerHTML = `
        <div class="ctl-panel-header">
          <span>${tr("Volume controls")}</span>
          <button type="button" class="ctl-close" data-role="panel-close" aria-label="${tr("Close controls")}" title="${tr("Close")}">×</button>
        </div>
        <div class="ctl-panel-body">
          <div data-role="tf-host"></div>

          <div class="ctl-collapsible${uiState.sceneOpen ? " open" : ""}" data-key="sceneOpen">
            <button type="button" class="ctl-collapsible-header">
              ${collapsibleArrow}
              <span class="ctl-eyebrow">${tr("View")}</span>
            </button>
            <div class="ctl-collapsible-body">
              <label class="ctl-select-row">
                <span class="ctl-row-label ctl-select-label">${tr("Up axis")}</span>
                <select class="ctl-select-input" data-role="up-axis">
                  ${UP_AXES.map((a) =>
                    `<option value="${a}"${state.upAxis === a ? " selected" : ""}>${a.toUpperCase()}</option>`
                  ).join("")}
                </select>
              </label>
              <label class="ctl-toggle-row">
                <span class="ctl-row-label ctl-toggle-label">${tr("Wireframe")}</span>
                <input type="checkbox" class="ctl-toggle-input" data-role="wireframe" ${renderer.showWireframe ? "checked" : ""}>
                <span class="ctl-toggle-track"></span>
              </label>
              <label class="ctl-toggle-row">
                <span class="ctl-row-label ctl-toggle-label">${tr("Axes")}</span>
                <input type="checkbox" class="ctl-toggle-input" data-role="axes" ${renderer.showAxis ? "checked" : ""}>
                <span class="ctl-toggle-track"></span>
              </label>
              ${typeof camera.setFreeRotation === "function" ? `<label class="ctl-toggle-row" title="${tr("On: drag turns the volume freely about the screen's axes, over the poles, and Shift + drag rolls it. Off: turntable, the chosen up axis stays up.")}">
                <span class="ctl-row-label ctl-toggle-label">${tr("Free rotation")}</span>
                <input type="checkbox" class="ctl-toggle-input" data-role="freerot" ${camera.isFreeRotation() ? "checked" : ""}>
                <span class="ctl-toggle-track"></span>
              </label>` : ""}
              <label class="ctl-toggle-row" title="${tr("Length reference at the orbit target, assuming the voxel spacing in volume.json is in micrometres")}">
                <span class="ctl-row-label ctl-toggle-label">${tr("Scale bar (3D view)")}</span>
                <input type="checkbox" class="ctl-toggle-input" data-role="scalebar" ${uiState.scaleBar ? "checked" : ""}>
                <span class="ctl-toggle-track"></span>
              </label>
            </div>
          </div>

          <div class="ctl-collapsible${uiState.cropOpen ? " open" : ""}" data-key="cropOpen">
            <button type="button" class="ctl-collapsible-header" title="${canCrop ? tr("Remove parts of the volume from the view: an axis-aligned box, or a plane, a cube, a cylinder or a sphere (the inside of the shape or everything outside it)") : tr("Remove parts of the volume from the view: an axis-aligned box")}">
              ${collapsibleArrow}
              <span class="ctl-eyebrow">${tr("Crop")}</span>
              ${canCrop ? `<span class="ctl-crop-count" data-role="crop-count"></span>` : ""}
            </button>
            <div class="ctl-collapsible-body">
              <span class="ctl-row-label ctl-subhead" title="${tr("Keep only the part of the volume between the sliders on each axis")}">${tr("Box clip (axis-aligned)")}</span>
              <div data-role="clip-rows">
                ${["X", "Y", "Z"].map((axis) => `
                  <div class="ctl-slider-row">
                    <span class="ctl-row-label ctl-slider-label">${tr("Clip {axis}", { axis })}</span>
                    <div class="ctl-range-track" data-role="clip-track-${axis}">
                      <div class="ctl-range-fill" data-role="clip-fill-${axis}"></div>
                      <input type="range" class="ctl-range-input" data-role="clip-min-${axis}" min="0" max="${dims[axis]}" step="1" value="${state["clipMin" + axis]}">
                      <input type="range" class="ctl-range-input" data-role="clip-max-${axis}" min="0" max="${dims[axis]}" step="1" value="${state["clipMax" + axis]}">
                    </div>
                    <span class="ctl-row-value ctl-mono" data-role="clip-value-${axis}">${state["clipMin" + axis]}–${state["clipMax" + axis]}</span>
                  </div>
                `).join("")}
              </div>
              ${canCrop ? `
              <div class="ctl-crop-edit">
                <span class="ctl-row-label">${tr("Mouse in the 3D view")}</span>
                <div class="ctl-segmented" data-role="crop-mouse">
                  <button type="button" class="ctl-segment active" data-mode="view" title="${tr("The mouse moves the camera")}">${tr("Move the view")}</button>
                  <button type="button" class="ctl-segment" data-mode="edit" title="${tr("The mouse edits the selected crop shape (Esc: back to the view). The right button and the wheel still move the camera")}">${tr("Edit crop shape")}</button>
                </div>
                <div class="ctl-crop-edit-body" data-role="crop-edit-body" hidden>
                  <div class="ctl-segmented" data-role="crop-tool">
                    <button type="button" class="ctl-segment active" data-tool="move" title="${tr("Drag an arrow to move along an axis, or anywhere else to move in the screen plane")}">${tr("Move")}</button>
                    <button type="button" class="ctl-segment" data-tool="rotate" title="${tr("Drag a ring to turn about that axis of the shape, or anywhere else to turn it like a trackball")}">${tr("Rotate")}</button>
                    <button type="button" class="ctl-segment" data-tool="scale" title="${tr("Drag a square to resize along that axis, or anywhere else to scale all sizes together")}">${tr("Scale")}</button>
                  </div>
                  <div class="ctl-segmented" data-role="crop-pick" title="${tr("The shape the mouse edits (you can also click a shape's outline)")}">
                    ${cropList.map((s) => `<button type="button" class="ctl-segment" data-pick="${s.type}">${CROP_UI[s.type].label}</button>`).join("")}
                  </div>
                  <div class="ctl-crop-hint" data-role="crop-hint"></div>
                </div>
              </div>
              ${cropList.map(cropShapeHtml).join("")}
              ` : ""}
            </div>
          </div>

          <div class="ctl-collapsible${uiState.infoOpen ? " open" : ""}" data-key="infoOpen">
            <button type="button" class="ctl-collapsible-header">
              ${collapsibleArrow}
              <span class="ctl-eyebrow">${tr("Info")}</span>
            </button>
            <div class="ctl-collapsible-body">
              <div class="viewer-stats-text" id="stats-text">—</div>
            </div>
          </div>
          <div class="ctl-collapsible${uiState.advancedOpen ? " open" : ""}" data-key="advancedOpen">
            <button type="button" class="ctl-collapsible-header">
              ${collapsibleArrow}
              <span class="ctl-eyebrow">${tr("Advanced")}</span>
            </button>
            <div class="ctl-collapsible-body">
              <div class="ctl-slider-row">
                <span class="ctl-row-label ctl-slider-label">${tr("Render scale")}</span>
                <div class="ctl-slider-track">
                  <div class="ctl-slider-fill" data-role="fill-renderScale"></div>
                  <input type="range" class="ctl-slider-input" data-role="slider-renderScale" min="0.25" max="1" step="0.25" value="${viewer.renderScale}">
                </div>
                <span class="ctl-row-value ctl-mono" data-role="value-renderScale">${viewer.renderScale.toFixed(2)}</span>
              </div>
              ${lodOptions.numLodLevels && lodOptions.numLodLevels > 1
                  ? `
              <label class="ctl-select-row" title="${tr("Level 0 = full resolution; higher levels are coarser downsamples. Levels finer than this are never streamed, regardless of how close the camera gets. Changing it reloads the volume; the view and transfer function are kept.")}">
                <span class="ctl-row-label ctl-select-label">${tr("Max detail level")}</span>
                <select class="ctl-select-input" data-role="min-level">
                  ${Array.from({ length: lodOptions.numLodLevels }, (_, i) => i)
                    .map((i) => {
                      const label = i === 0 ? tr("0 (full res)") : i === lodOptions.numLodLevels - 1 ? tr("{i} (coarsest)", { i }) : String(i);
                      const selected = i === (lodOptions.minLevel ?? 0) ? " selected" : "";
                      return `<option value="${i}"${selected}>${label}</option>`;
                    })
                    .join("")}
                </select>
              </label>`
                  : ""}
              <label class="ctl-select-row" title="${tr("Upper limit for the GPU memory used to cache volume bricks. A larger allocation keeps more of the volume resident, so less is evicted and downloaded again; it is never larger than the volume needs, and the engine lowers it if the GPU cannot allocate it. Changing it reloads the volume; the view and transfer function are kept.")}">
                <span class="ctl-row-label ctl-select-label">${tr("VRAM allocation")}</span>
                <select class="ctl-select-input" data-role="atlas-vram">
                  ${ATLAS_VRAM_OPTIONS_MB.map(
                    (mb) => `<option value="${mb}"${mb === lodOptions.atlasVramMB ? " selected" : ""}>${formatVram(mb)}</option>`
                  ).join("")}
                </select>
              </label>
              <label class="ctl-toggle-row${state.mode !== "dvr" ? " disabled" : ""}" title="${tr("Level of detail: coarser data is used where it cannot be told apart from full resolution. Only available for DVR mode")}">
                <span class="ctl-row-label ctl-toggle-label">${tr("Adaptive detail (LOD)")}</span>
                <input type="checkbox" class="ctl-toggle-input" data-role="lod" ${state.lod ? "checked" : ""} ${state.mode !== "dvr" ? "disabled" : ""}>
                <span class="ctl-toggle-track"></span>
              </label>
              <label class="ctl-toggle-row" title="${tr("Jitters the ray start positions to hide wood-grain banding; the noise this adds is averaged out by temporal smoothing")}">
                <span class="ctl-row-label ctl-toggle-label">${tr("Reduce banding (jitter)")}</span>
                <input type="checkbox" class="ctl-toggle-input" data-role="jitter" ${renderer.enableJitter ? "checked" : ""}>
                <span class="ctl-toggle-track"></span>
              </label>
              <label class="ctl-toggle-row" title="${tr("Temporal anti-aliasing: blends successive frames to smooth edges and noise")}">
                <span class="ctl-row-label ctl-toggle-label">${tr("Temporal smoothing (TAA)")}</span>
                <input type="checkbox" class="ctl-toggle-input" data-role="taa" ${renderer.enableTAA ? "checked" : ""}>
                <span class="ctl-toggle-track"></span>
              </label>
              <label class="ctl-toggle-row" title="${tr("Engine option: look bricks up through an indirection table. Leave as it is unless you are debugging the renderer")}">
                <span class="ctl-row-label ctl-toggle-label">${tr("Brick indirection")}</span>
                <input type="checkbox" class="ctl-toggle-input" data-role="indirection" ${renderer.useIndirection ? "checked" : ""}>
                <span class="ctl-toggle-track"></span>
              </label>
            </div>
          </div>
        </div>
      `;
      container.appendChild(panel);

      // Only slices on screen (XY / XZ / YZ): the 3D render controls have nothing to act on, so they are hidden
      // (the slice views and the ruler stay). See `.ctl-panel.slice-only` in the page's CSS.
      const applySliceOnly = (layout) => panel.classList.toggle("slice-only", layout !== "3d" && layout !== "quad");
      applySliceOnly(lodOptions.slices.layout);
      const offLayout = lodOptions.slices.onLayout((layout) => { if (!panel.isConnected) offLayout(); else applySliceOnly(layout); });

      const panelBody = panel.querySelector(".ctl-panel-body");
      panelBody.scrollTop = uiState.panelScroll;
      panelBody.addEventListener("scroll", () => { uiState.panelScroll = panelBody.scrollTop; });
      panel.querySelector('[data-role="panel-close"]').addEventListener("click", () => setPanelOpen(false));
      $("panel-open").hidden = uiState.panelOpen;


      // --- generic dual-handle range row (clip sliders), values in voxel
      // units. Both <input type=range> share one visual track; each only
      // captures pointer events on its own thumb (see .ctl-range-input CSS),
      // and JS clamps min <= max on interaction. ---
      function wireClipAxis(axis, dim, apply) {
        const minInput = panel.querySelector(`[data-role="clip-min-${axis}"]`);
        const maxInput = panel.querySelector(`[data-role="clip-max-${axis}"]`);
        const fill = panel.querySelector(`[data-role="clip-fill-${axis}"]`);
        const valueEl = panel.querySelector(`[data-role="clip-value-${axis}"]`);
        const paint = () => {
          let lo = parseInt(minInput.value, 10);
          let hi = parseInt(maxInput.value, 10);
          if (lo > hi) { [lo, hi] = [hi, lo]; minInput.value = lo; maxInput.value = hi; }
          const loPct = (lo / dim) * 100;
          const hiPct = (hi / dim) * 100;
          fill.style.left = `calc(${loPct}% + ${6 - loPct / 100 * 12}px)`;
          fill.style.width = `calc(${hiPct - loPct}% - ${(hiPct - loPct) / 100 * 12}px)`;
          valueEl.textContent = `${lo}\u2013${hi}`;
          return [lo, hi];
        };
        const onInput = () => { const [lo, hi] = paint(); apply(lo / dim, hi / dim); };
        minInput.addEventListener("input", onInput);
        maxInput.addEventListener("input", onInput);
        paint();
      }

      // --- the transfer function editor (render mode, colours, opacity curve, density / iso: js/tf-controls.js) ---
      const tfControls = mountTfControls(panel.querySelector('[data-role="tf-host"]'), viewer, {
        getHistogram: () => histogramData,
        setMode: (m) => {
          state.mode = m;
          applyMode();
          // LOD toggle availability depends on mode: update the Advanced section's toggle rather than re-render the panel.
          const lodInput = panel.querySelector('[data-role="lod"]');
          const lodRow = lodInput.closest(".ctl-toggle-row");
          const lodAvailable = state.mode === "dvr";
          lodInput.disabled = !lodAvailable;
          lodRow.classList.toggle("disabled", !lodAvailable);
        },
      });
      showIsoIn3d = (value) => tfControls.showIso(value);

      // --- Scene section ---
      panel.querySelector('[data-role="up-axis"]').addEventListener("change", (evt) => {
        camera.setUpAxis(evt.target.value);
      });
      panel.querySelector('[data-role="wireframe"]').addEventListener("change", (evt) => {
        renderer.showWireframe = evt.target.checked;
      });
      panel.querySelector('[data-role="axes"]').addEventListener("change", (evt) => {
        renderer.showAxis = evt.target.checked;
      });
      panel.querySelector('[data-role="freerot"]')?.addEventListener("change", (evt) => {
        uiState.freeRotation = evt.target.checked;
        camera.setFreeRotation(evt.target.checked);
      });
      panel.querySelector('[data-role="scalebar"]').addEventListener("change", (evt) => {
        uiState.scaleBar = evt.target.checked;
        $("scale-bar").hidden = !uiState.scaleBar || !$("scale-bar").dataset.ready;
      });

      wireClipAxis("X", dimX, (lo, hi) => { renderer.clipMin[0] = lo; renderer.clipMax[0] = hi; dirty(); });
      wireClipAxis("Y", dimY, (lo, hi) => { renderer.clipMin[1] = lo; renderer.clipMax[1] = hi; dirty(); });
      wireClipAxis("Z", dimZ, (lo, hi) => { renderer.clipMin[2] = lo; renderer.clipMax[2] = hi; dirty(); });

      // --- Crop section: every change sends the whole list to the renderer ---
      if (canCrop) {
        const countEl = panel.querySelector('[data-role="crop-count"]');
        let editor = null;
        const applyCrop = () => {
          renderer.setCropShapes(cropList.map((s) => ({ ...s, center: [...s.center], size: [...s.size], rotation: [...s.rotation] })));
          dirty();
          const on = cropList.filter((s) => s.enabled).length;
          countEl.textContent = on ? tr("{on} on", { on }) : "";
          editor?.refresh();
          syncEditUi();
        };
        // Sliders as the mouse editor needs to move them (it changes the shapes directly; the sliders follow).
        const sliderSetters = {};
        const syncSliders = (shape) => {
          const st = sliderSetters[shape.type];
          for (let i = 0; i < 3; i++) {
            st.p[i](shape.center[i] * CROP_DIMS[i]);
            st.r[i](shape.rotation[i]);
          }
          for (const [i, set] of Object.entries(st.s)) set(shape.size[i] / CROP_UI[shape.type].sizes.find((q) => q[1] === +i)[2]);
        };
        // The "Mouse in the 3D view" controls: view / edit switch, tool, which shape
        const mouseRoot = panel.querySelector(".ctl-crop-edit");
        const editBody = mouseRoot.querySelector('[data-role="crop-edit-body"]');
        const HINTS = {
          move: tr("Drag an arrow to move along that axis, anywhere else to move in the screen plane."),
          rotate: tr("Drag a ring to turn about that axis of the shape, anywhere else to turn it like a trackball."),
          scale: tr("Drag a square to resize along that axis, anywhere else to scale all sizes together."),
        };
        function syncEditUi() {
          if (!editor) return;
          mouseRoot.querySelectorAll('[data-role="crop-mouse"] .ctl-segment').forEach((b) => b.classList.toggle("active", b.dataset.mode === editor.mode));
          editBody.hidden = editor.mode !== "edit";
          mouseRoot.querySelectorAll('[data-role="crop-tool"] .ctl-segment').forEach((b) => b.classList.toggle("active", b.dataset.tool === editor.tool));
          mouseRoot.querySelectorAll('[data-role="crop-pick"] .ctl-segment').forEach((b) => {
            const s = cropList.find((q) => q.type === b.dataset.pick);
            b.disabled = !s.enabled;
            b.classList.toggle("active", s.enabled && editor.selected === s.type);
          });
          const hint = mouseRoot.querySelector('[data-role="crop-hint"]');
          const sel = cropList.find((s) => s.type === editor.selected && s.enabled);
          hint.textContent = !sel ? tr("Switch a shape on to edit it.")
            : sel.type === "plane" && editor.tool === "scale" ? tr("A plane has no size. Use Move or Rotate.")
            : HINTS[editor.tool];
        }
        editor = new CropEditor({
          host: $("pane-3d"),
          shapes: cropList,
          getViewer: () => viewer,
          getLayout: () => slices.views?.state.layout ?? "3d",
          onChange: (shape) => { syncSliders(shape); applyCrop(); },
          alive: () => panel.isConnected,
        });
        slices.setDblClickGuard(() => panel.isConnected && editor.mode === "edit"); // (the left button belongs to the shape there)
        editor.on(() => {
          if (editor.mode === "edit" && slices.measuring) slices.toggleMeasure(); // the ruler and the shape editor both want the mouse
          syncEditUi();
        });
        const offMeasuring = slices.onMeasuring((on) => {
          if (!panel.isConnected) offMeasuring();
          else if (on) editor.setMode("view");
        });
        mouseRoot.querySelectorAll('[data-role="crop-mouse"] .ctl-segment').forEach((b) => b.addEventListener("click", () => editor.setMode(b.dataset.mode)));
        mouseRoot.querySelectorAll('[data-role="crop-tool"] .ctl-segment').forEach((b) => b.addEventListener("click", () => editor.setTool(b.dataset.tool)));
        mouseRoot.querySelectorAll('[data-role="crop-pick"] .ctl-segment').forEach((b) => b.addEventListener("click", () => editor.select(b.dataset.pick)));
        const pct = (v) => `${Math.round(v)}%`;
        const vox = (v) => String(Math.round(v)); // absolute position, in voxels
        const deg = (v) => `${Math.round(v)}\u00b0`;
        for (const shape of cropList) {
          const t = shape.type;
          const root = panel.querySelector(`.ctl-crop[data-crop="${t}"]`);
          root.querySelector(`[data-role="crop-on-${t}"]`).addEventListener("change", (evt) => {
            shape.enabled = evt.target.checked;
            root.querySelector(".ctl-crop-body").hidden = !shape.enabled;
            applyCrop();
          });
          root.querySelectorAll(`[data-role="crop-mode-${t}"] .ctl-segment`).forEach((btn) => btn.addEventListener("click", () => {
            shape.mode = btn.dataset.mode;
            root.querySelectorAll(`[data-role="crop-mode-${t}"] .ctl-segment`).forEach((b) => b.classList.toggle("active", b === btn));
            applyCrop();
          }));
          const setters = sliderSetters[t] = { p: [], r: [], s: {} };
          for (let i = 0; i < 3; i++) {
            setters.p[i] = wireSlider(root, `crop-${t}-p${i}`, (v) => { shape.center[i] = v / CROP_DIMS[i]; applyCrop(); }, vox);
            setters.r[i] = wireSlider(root, `crop-${t}-r${i}`, (v) => { shape.rotation[i] = v; applyCrop(); }, deg);
          }
          for (const [, i, scale] of CROP_UI[t].sizes) setters.s[i] = wireSlider(root, `crop-${t}-s${i}`, (v) => { shape.size[i] = v * scale; applyCrop(); }, pct);
          if (t === "plane") {
            root.querySelectorAll('[data-role="crop-axis-plane"] .ctl-segment').forEach((btn) => btn.addEventListener("click", () => {
              const rot = PLANE_AXIS_ROTATION[btn.dataset.axis];
              rot.forEach((v, i) => { // moving the sliders also repaints them (and applies the rotation)
                const input = root.querySelector(`[data-role="slider-crop-plane-r${i}"]`);
                input.value = v;
                input.dispatchEvent(new Event("input"));
              });
            }));
          }
        }
        countEl.textContent = cropList.some((s) => s.enabled) ? tr("{length} on", { length: cropList.filter((s) => s.enabled).length }) : "";
        syncEditUi();

        // An animation changes the crop shapes (the renderer already has them): the list, the switches, the sides
        // and the sliders follow.
        let cropFrame = 0;
        const onCropChanged = (evt) => {
          if (!panel.isConnected) { window.removeEventListener("vg-crop-changed", onCropChanged); return; } // the panel was rebuilt
          for (const shape of cropList) {
            const s = (evt.detail?.shapes ?? []).find((q) => q.type === shape.type);
            if (!s) continue;
            shape.enabled = !!s.enabled;
            shape.mode = s.mode === "outside" ? "outside" : "inside";
            shape.center = [...s.center];
            shape.size = [...s.size];
            shape.rotation = [...s.rotation];
          }
          cancelAnimationFrame(cropFrame);
          cropFrame = requestAnimationFrame(() => {
            for (const shape of cropList) {
              const t = shape.type;
              const root = panel.querySelector(`.ctl-crop[data-crop="${t}"]`);
              if (!root) continue;
              root.querySelector(`[data-role="crop-on-${t}"]`).checked = shape.enabled;
              root.querySelector(".ctl-crop-body").hidden = !shape.enabled;
              root.querySelectorAll(`[data-role="crop-mode-${t}"] .ctl-segment`).forEach((b) => b.classList.toggle("active", b.dataset.mode === shape.mode));
              syncSliders(shape);
            }
            const on = cropList.filter((s) => s.enabled).length;
            countEl.textContent = on ? tr("{on} on", { on }) : "";
            editor?.refresh();
            syncEditUi();
          });
        };
        window.addEventListener("vg-crop-changed", onCropChanged);
      }

      // An animation changes the transfer function (colours, opacity curve, window, density): the panel follows.
      let tfFrame = 0;
      const onTfChanged = (evt) => {
        if (!panel.isConnected) { window.removeEventListener("vg-tf-changed", onTfChanged); return; } // the panel was rebuilt
        cancelAnimationFrame(tfFrame);
        tfFrame = requestAnimationFrame(() => tfControls.refresh({ settled: !!evt.detail?.settled }));
      };
      window.addEventListener("vg-tf-changed", onTfChanged);

      // --- Advanced section ---
      wireSlider(panel, "renderScale", (v) => { viewer.renderScale = v; }, (v) => v.toFixed(2));
      const minLevelSelect = panel.querySelector('[data-role="min-level"]');
      if (minLevelSelect) {
        minLevelSelect.addEventListener("change", (evt) => {
          // Which levels exist at all is baked into the signed URL kiln-render
          // fetches from, so this reloads the viewer. The current view and
          // transfer function are carried over (see loadVolume()).
          lodOptions.onMinLevelChange(parseInt(evt.target.value, 10));
        });
      }
      panel.querySelector('[data-role="atlas-vram"]').addEventListener("change", (evt) => {
        // The atlas is allocated when the viewer is created, so this reloads
        // it (view and transfer function carried over, as for max detail level).
        lodOptions.onAtlasVramChange(parseInt(evt.target.value, 10));
      });
      panel.querySelector('[data-role="lod"]').addEventListener("change", (evt) => {
        state.lod = evt.target.checked;
        applyMode();
      });
      panel.querySelector('[data-role="jitter"]').addEventListener("change", (evt) => {
        renderer.enableJitter = evt.target.checked;
      });
      panel.querySelector('[data-role="taa"]').addEventListener("change", (evt) => {
        renderer.enableTAA = evt.target.checked;
      });
      panel.querySelector('[data-role="indirection"]').addEventListener("change", (evt) => {
        renderer.useIndirection = evt.target.checked;
      });

      // --- collapsible sections (Scene / Advanced); open state is remembered
      // across reloads in uiState ---
      panel.querySelectorAll(".ctl-collapsible").forEach((section) => {
        section.querySelector(".ctl-collapsible-header").addEventListener("click", () => {
          section.classList.toggle("open");
          uiState[section.dataset.key] = section.classList.contains("open");
        });
      });
    }

    // "10³ ≈ 580 MB": the atlas textures the engine actually allocated.
    function atlasVramLabel(viewer, meta, atlas) {
      const r = viewer.engine.resources;
      const texBytes = meta.bitDepth <= 8 ? 1 : 2;
      const mb = Math.round((r.numChannels * r.atlasSize ** 3 * texBytes) / 1e6);
      return `${r.gridSize}\u00b3 \u2248 ${mb} MB${atlasCapWarning(r, texBytes, atlas) ? " \u26a0 capped" : ""}`;
    }

    // Stock kiln-render never allocates more than a 10^3 atlas. If the budget
    // allowed an 11^3 one and the engine still stopped at 10^3 or less, either
    // the bundle was not patched (backend/kiln-patches) or the GPU ran out of
    // memory and the engine stepped down (it logs that as a [Kiln] warning).
    let atlasCapWarned = false;
    function atlasCapWarning(r, texBytes, atlas) {
      const grid11Bytes = r.numChannels * texBytes * (11 * 66) ** 3;
      const capped = r.gridSize <= 10 && atlas.budgetBytes >= grid11Bytes;
      if (capped && !atlasCapWarned) {
        atlasCapWarned = true;
        console.error(
          `[atlas] ${Math.round(atlas.budgetBytes / 1e6)} MB requested but the atlas is ${r.gridSize}\u00b3 ` +
          `(\u2248${Math.round((r.numChannels * r.atlasSize ** 3 * texBytes) / 1e6)} MB). ` +
          "The kiln-render bundle is probably unpatched (the Docker `kiln` stage applies " +
          "backend/kiln-patches; rebuild the image and hard-refresh) or the GPU ran out of memory."
        );
      }
      return capped;
    }

    // Drives the info box and the loading indicator for one viewer. Returns a
    // function that stops it.
    // ------------------------------------------------------------------
    // Scale bar. The voxel spacing in volume.json (metadata.voxelSpacing) is taken to be micrometres.
    // The camera is a perspective one orbiting a target and its distance is in "normalized" units,
    // in which the longest physical edge of the volume is 1. So what lies at the orbit target (the
    // middle of the view unless panned) is drawn at
    //   pixels per normalized unit = canvas height / (2 * distance * tan(fovY / 2))
    // and the bar is exact there; nearer or farther parts of the volume are drawn larger or smaller.
    // ------------------------------------------------------------------
    function startScaleBar(viewer, pane, el) {
      const { dimensions, voxelSpacing } = viewer.metadata;
      el.hidden = true;
      delete el.dataset.ready;
      if (!voxelSpacing || !voxelSpacing.every((s) => s > 0)) return () => {};
      const umPerNormalized = Math.max(...dimensions.map((n, i) => n * voxelSpacing[i]));
      const label = el.querySelector(".scale-bar-label");
      const line = el.querySelector(".scale-bar-line");
      const tanHalfFov = Math.tan(viewer.camera.fovY / 2);
      let raf = 0;
      let last = "";
      const tick = () => {
        raf = requestAnimationFrame(tick);
        const canvas = pane.querySelector("canvas");
        const h = canvas?.clientHeight;
        const w = canvas?.clientWidth;
        const distance = viewer.camera.getOrbitState()[2];
        if (!h || !w || !(distance > 0)) return;
        const umPerPx = (umPerNormalized * 2 * distance * tanHalfFov) / h;
        const maxPx = Math.max(60, Math.min(150, w * 0.25));
        const key = `${umPerPx.toPrecision(4)}|${maxPx}`;
        if (key === last) return;
        last = key;
        const nice = niceScaleLength(umPerPx * maxPx);
        if (!nice) return;
        const { um, text } = nice;
        line.style.width = `${Math.round(um / umPerPx)}px`;
        label.textContent = text;
        el.dataset.ready = "1";
        el.hidden = !uiState.scaleBar;
      };
      tick();
      return () => {
        cancelAnimationFrame(raf);
        el.hidden = true;
      };
    }

    function startStatsLoop(viewer, atlas) {
      const statsEl = $("stats-text");
      const meta = viewer.metadata;
      let frames = 0;
      let lastFpsTime = performance.now();
      let fps = 0;

      viewer.onBeforeFrame = () => {
        frames++;
        const now = performance.now();
        if (now - lastFpsTime >= 500) {
          fps = (frames * 1000) / (now - lastFpsTime);
          frames = 0;
          lastFpsTime = now;
        }
      };

      let running = true;
      let rafId = 0;
      let lastUiTime = 0;
      let lastLoaded = -1;
      let lastBytes = -1;
      let lastActivity = performance.now();
      let idleSince = null;

      function frame(now) {
        if (!running) return;
        rafId = requestAnimationFrame(frame);
        if (now - lastUiTime < 250) return;
        lastUiTime = now;

        const s = viewer.streamingManager.getStats();

        // Loading = bricks still queued/in flight, or the streamer hasn't
        // produced its first desired set yet. "Still making progress" guards
        // against a full atlas leaving requests queued forever.
        if (s.loadedCount !== lastLoaded || s.totalBytesDownloaded !== lastBytes) {
          lastLoaded = s.loadedCount;
          lastBytes = s.totalBytesDownloaded;
          lastActivity = now;
        }
        const started = s.desiredCount > 0 || s.pendingCount > 0;
        const busy = !started || (s.pendingCount > 0 && now - lastActivity < 3000);
        if (busy) {
          idleSince = null;
          if (!started) {
            setLoadUi("indeterminate", 0, tr("Preparing…"));
          } else {
            const frac = s.desiredCount > 0 ? Math.min(1, s.loadedCount / s.desiredCount) : 0;
            setLoadUi("determinate", frac, tr("Loading {x}%  ({loadedCount}/{desiredCount} bricks)", { x: Math.round(frac * 100), loadedCount: s.loadedCount, desiredCount: s.desiredCount }));
          }
        } else {
          idleSince ??= now;
          if (now - idleSince > 600) setLoadUi("off"); // short grace period avoids flicker
        }

        if (uiState.infoOpen) {
          const [dx, dy, dz] = meta.dimensions;
          const mb = (s.totalBytesDownloaded / (1024 * 1024)).toFixed(1);
          const kbs = (s.bytesPerSecond / 1024).toFixed(0);
          statsEl.textContent =
            `fps          ${fps.toFixed(0)}\n` +
            `dimensions   ${dx}\u00d7${dy}\u00d7${dz}\n` +
            `bit depth    ${meta.bitDepth}-bit \u00d7 ${meta.numChannels}ch\n` +
            `lod levels   ${meta.maxLod + 1}\n` +
            `bricks       ${s.loadedCount}/${s.desiredCount} loaded\n` +
            `atlas        ${s.atlasUsage}/${s.atlasCapacity}\n` +
            `atlas vram   ${atlasVramLabel(viewer, meta, atlas)} (${atlas.source})\n` +
            `downloaded   ${mb} MB (${kbs} KB/s)\n` +
            (s.timeToFirstRender != null ? `first frame  ${s.timeToFirstRender.toFixed(0)} ms\n` : "");
        }
      }
      rafId = requestAnimationFrame(frame);

      return () => {
        running = false;
        cancelAnimationFrame(rafId);
        viewer.onBeforeFrame = undefined;
        setLoadUi("off");
      };
    }

    init();
