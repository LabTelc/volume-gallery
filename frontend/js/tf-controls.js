// The 3D view's transfer function editor: the render mode (DVR / MIP / ISO), the colour map (a preset, or "Custom"
// colour stops edited on a strip), the opacity curve drawn over the data histogram, undo / redo, and the density
// (DVR) or the iso value (ISO). Used by the volume viewer's control panel (pages/volume.js) and, once per volume, by
// the dual dataset view (pages/compare.js). It reads and writes the kiln-render viewer it is given; everything it
// shows comes from that viewer, so mounting it again (after a reload) shows the state as it is.
import { tr } from "./i18n.js";
import { syncHistogram, transferAxis } from "./histogram.js";
import { insertStop, sampleStops, rgbToHex } from "./slice/transfer-function.js";
import { History, bindUndoKeys } from "./tf-history.js";

export const TF_PRESETS = [
  ["coolwarm", "Cool-Warm"], ["grayscale", tr("Grayscale")],
  ["grayscale-inverted", tr("Grayscale (inverted)")], ["hot", tr("Hot")],
  ["cool", tr("Cool")], ["viridis", tr("Viridis")], ["plasma", tr("Plasma")],
  ["seismic", tr("Seismic")],
];
export const RENDER_MODES = ["dvr", "mip", "iso"];
const MODE_LABELS = { dvr: "DVR", mip: "MIP", iso: "ISO" };
const MODE_TITLES = {
  dvr: tr("Direct volume rendering: semi-transparent view through the volume, coloured by the transfer function"),
  mip: tr("Maximum intensity projection: shows the brightest value along each ray"),
  iso: tr("Isosurface: a solid surface where the data crosses the iso value"),
};

// --- generic slider row (single handle): wires an <input type=range> plus its fill bar and numeric readout. Wiring
// only paints the current value; `apply(value)` runs on user input only, so merely building a panel (e.g. after a
// reload) can never nudge the view. Returns a function that moves the slider from code (without calling `apply`). ---
export function wireSlider(root, role, apply, format) {
  const input = root.querySelector(`[data-role="slider-${role}"]`);
  const fill = root.querySelector(`[data-role="fill-${role}"]`);
  const value = root.querySelector(`[data-role="value-${role}"]`);
  const paint = () => {
    const v = parseFloat(input.value);
    const pct = ((v - parseFloat(input.min)) / (parseFloat(input.max) - parseFloat(input.min))) * 100;
    fill.style.width = `calc(6px + (100% - 12px) * ${pct / 100})`;
    value.textContent = format(v);
  };
  input.addEventListener("input", () => { paint(); apply(parseFloat(input.value)); });
  paint();
  return (v) => { input.value = v; paint(); };
}

/**
 * Builds the editor in `host` (its contents are replaced).
 * @param {HTMLElement} host
 * @param {object} viewer  a kiln-render KilnViewer
 * @param {{ getHistogram?: () => object|null, setMode?: (mode: string) => void }} [opts]
 *   getHistogram: the volume's histogram (as the server stores it), drawn behind the curve.
 *   setMode: applies a render mode picked here ("dvr" | "mip" | "iso"); by default `viewer.mode = mode`.
 * @returns {{ refresh: (o?: {settled?: boolean}) => void, mode: string, destroy: () => void }}
 *   refresh: shows the viewer's transfer function again after it was changed elsewhere (an animation; `settled`
 *   once it is over, which also rebuilds the colour strip).
 */
export function mountTfControls(host, viewer, { getHistogram = () => null, setMode = (m) => { viewer.mode = m; } } = {}) {
  const renderer = viewer.renderer;
  const tf = viewer.transferFunction;
  // "Custom" colour stops need kiln-render patch 0006; without it the preset list stays as it was.
  const canCustomColours = typeof tf.setColorStops === "function";
  const tfPresetChoices = canCustomColours ? [...TF_PRESETS, ["custom", tr("Custom")]] : TF_PRESETS;
  const state = { mode: RENDER_MODES.includes(viewer.mode) ? viewer.mode : "dvr", tfPreset: tf.preset };
  const dirty = () => {
    renderer.markDirty();
    renderer.resetAccumulation();
  };
  const panel = host;
  host.innerHTML = `
    <div class="ctl-segmented" data-role="mode-segmented">
      ${RENDER_MODES.map((m) => `<button type="button" class="ctl-segment${state.mode === m ? " active" : ""}" data-mode="${m}" title="${MODE_TITLES[m]}">${MODE_LABELS[m]}</button>`).join("")}
    </div>
    <div class="ctl-swap-region" data-role="swap-region"></div>`;

  // --- transfer function editor: the gradient/opacity curve is drawn by
  // kiln-render's renderPreview() on the bottom canvas; the control points
  // are drawn on a transparent overlay that also receives all pointer
  // input. Pointer capture keeps a drag alive when the cursor leaves the
  // canvas (or the panel) and values are clamped to 0..1, so every extreme
  // is reachable. Drag a point or a line segment to move it, double-click
  // empty space or a line to add a point, double-click a point to remove it.
  // The first and last point stay at x = 0 and x = 1 (kiln-render re-adds
  // them otherwise); only their opacity moves. ---
  let tfResizeObserver = null;

  // --- undo / redo of the transfer function (colour map, colour stops, opacity curve, density).
  // Every change below calls tfEdit(key) first, which remembers the state as it is; all the changes of one
  // drag or slider move share a key, so they are one step. Ctrl+Z / Ctrl+Shift+Z work after a click in the editor. ---
  const tfHist = new History();
  let tfGesture = 0;
  const tfNewGesture = () => `g${++tfGesture}`;
  const tfSnapshot = () => ({
    preset: tf.preset,
    colors: tf.getColorStops?.()?.map((s) => ({ ...s })) ?? null, // (null while a built-in preset is selected)
    opacity: tf.getOpacityPoints().map((p) => ({ x: p.x, y: p.y })),
    density: renderer.densityScale,
  });
  const swapEl = () => panel.querySelector('[data-role="swap-region"]');
  function syncTfUndo() {
    const undoBtn = swapEl().querySelector('[data-role="tf-undo"]');
    const redoBtn = swapEl().querySelector('[data-role="tf-redo"]');
    if (undoBtn) undoBtn.disabled = !tfHist.canUndo;
    if (redoBtn) redoBtn.disabled = !tfHist.canRedo;
  }
  function tfEdit(key = null) {
    if (tfHist.checkpoint(tfSnapshot(), key)) syncTfUndo();
  }
  function tfRestore(snap) {
    if (snap.colors && canCustomColours) tf.setColorStops(snap.colors.map((c) => ({ ...c })));
    else tf.setPreset(snap.preset);
    tf.setOpacityPoints(snap.opacity.map((p) => ({ ...p })));
    renderer.densityScale = snap.density;
    state.tfPreset = tf.preset;
    dirty();
    renderSwapRegion(); // the preset, sliders, curve and colour strip all follow
  }
  const tfUndo = () => { const snap = tfHist.undo(tfSnapshot()); if (snap) tfRestore(snap); };
  const tfRedo = () => { const snap = tfHist.redo(tfSnapshot()); if (snap) tfRestore(snap); };

  function wireTfCanvas(root) {
    const canvas = root.querySelector(".ctl-tf-canvas");
    const overlay = root.querySelector(".ctl-tf-overlay");
    let drag = null; // { type: "point", index, ... } | { type: "line", index, startPt, startP0, startP1, ... }; both: { startX, startY (client px), moved }
    let hover = -1; // the point under the pointer (drawn larger)
    const X_GAP = 0.002; // closest two points may get along x
    const DRAG_SLOP = 3; // px the pointer must travel before a press becomes a drag (a plain click or double-click moves nothing)

    function redraw() {
      const rect = canvas.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return; // panel closed
      const dpr = window.devicePixelRatio || 1;
      const cw = Math.max(1, Math.round(rect.width * dpr));
      const ch = Math.max(1, Math.round(rect.height * dpr));
      if (canvas.width !== cw || canvas.height !== ch) {
        canvas.width = cw;
        canvas.height = ch;
      }
      syncHistogram(viewer, getHistogram()); // no-op unless the intensity axis changed (float data)
      tf.renderPreview(canvas, viewer.windowCenter, viewer.windowWidth);

      const stageRect = overlay.getBoundingClientRect();
      const ow = Math.round(stageRect.width * dpr);
      const oh = Math.round(stageRect.height * dpr);
      if (overlay.width !== ow || overlay.height !== oh) {
        overlay.width = ow;
        overlay.height = oh;
      }
      const ctx = overlay.getContext("2d");
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, stageRect.width, stageRect.height);

      const ox = rect.left - stageRect.left;
      const oy = rect.top - stageRect.top;
      const points = tf.getOpacityPoints();

      if (drag?.type === "line" && points[drag.index] && points[drag.index + 1]) {
        const p0 = points[drag.index];
        const p1 = points[drag.index + 1];
        ctx.beginPath();
        ctx.moveTo(ox + p0.x * rect.width, oy + (1 - p0.y) * rect.height);
        ctx.lineTo(ox + p1.x * rect.width, oy + (1 - p1.y) * rect.height);
        ctx.lineWidth = 3;
        ctx.strokeStyle = "#e8a33d";
        ctx.stroke();
      }

      ctx.lineWidth = 2;
      points.forEach((p, i) => {
        const active =
          (drag?.type === "point" && drag.index === i) ||
          (drag?.type === "line" && (drag.index === i || drag.index + 1 === i));
        const lit = active || (!drag && hover === i);
        ctx.beginPath();
        ctx.arc(ox + p.x * rect.width, oy + (1 - p.y) * rect.height, lit ? 7 : 5.5, 0, Math.PI * 2);
        ctx.fillStyle = lit ? "#ffc15e" : "#e8a33d";
        ctx.strokeStyle = lit ? "#ffffff" : "rgba(20,23,28,0.9)";
        ctx.fill();
        ctx.stroke();
      });
    }

    // Normalised (0..1) position relative to the preview canvas. Clamped,
    // so a pointer that left the canvas still maps to its nearest edge.
    function pointFromEvent(evt) {
      const rect = canvas.getBoundingClientRect();
      const x = Math.min(1, Math.max(0, (evt.clientX - rect.left) / rect.width));
      const y = Math.min(1, Math.max(0, 1 - (evt.clientY - rect.top) / rect.height));
      return { x, y };
    }

    function nearestPointIndex(pt, thresholdPx = 11) {
      const points = tf.getOpacityPoints();
      const rect = canvas.getBoundingClientRect();
      let best = -1, bestDist = Infinity;
      points.forEach((p, i) => {
        const dx = (p.x - pt.x) * rect.width;
        const dy = (p.y - pt.y) * rect.height;
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (dist < bestDist) { bestDist = dist; best = i; }
      });
      return bestDist <= thresholdPx ? best : -1;
    }

    function nearestSegmentIndex(pt, thresholdPx = 10) {
      const points = tf.getOpacityPoints();
      const rect = canvas.getBoundingClientRect();
      const px = pt.x * rect.width;
      const py = pt.y * rect.height;
      let best = -1, bestDist = Infinity;
      for (let i = 0; i < points.length - 1; i++) {
        const ax = points[i].x * rect.width;
        const ay = points[i].y * rect.height;
        const bx = points[i + 1].x * rect.width;
        const by = points[i + 1].y * rect.height;
        const abx = bx - ax;
        const aby = by - ay;
        const lenSq = abx * abx + aby * aby;
        const t = lenSq > 0 ? Math.min(1, Math.max(0, ((px - ax) * abx + (py - ay) * aby) / lenSq)) : 0;
        const dist = Math.hypot(px - (ax + t * abx), py - (ay + t * aby));
        if (dist < bestDist) {
          bestDist = dist;
          best = i;
        }
      }
      return bestDist <= thresholdPx ? best : -1;
    }

    function applyPoints(points, key = null) {
      tfEdit(key);
      tf.setOpacityPoints(points);
      dirty();
      redraw();
    }

    function endDrag() {
      if (drag === null) return;
      drag = null;
      tfHist.endGesture();
      overlay.style.cursor = "crosshair";
      redraw();
    }

    overlay.addEventListener("pointerdown", (evt) => {
      if (evt.button !== 0) return;
      evt.preventDefault();
      const pt = pointFromEvent(evt);
      const points = tf.getOpacityPoints();
      const ptIdx = nearestPointIndex(pt);
      const press = { startX: evt.clientX, startY: evt.clientY, moved: false, key: tfNewGesture() };
      if (ptIdx >= 0) {
        drag = { type: "point", index: ptIdx, ...press };
      } else {
        const segIdx = nearestSegmentIndex(pt);
        if (segIdx >= 0) {
          drag = {
            type: "line",
            index: segIdx,
            startPt: pt,
            startP0: { x: points[segIdx].x, y: points[segIdx].y },
            startP1: { x: points[segIdx + 1].x, y: points[segIdx + 1].y },
            ...press,
          };
        }
      }
      if (drag) {
        overlay.setPointerCapture(evt.pointerId);
        overlay.style.cursor = "grabbing";
        redraw();
      }
    });
    overlay.addEventListener("pointermove", (evt) => {
      const pt = pointFromEvent(evt);
      if (drag === null) {
        const idx = nearestPointIndex(pt);
        overlay.style.cursor = idx >= 0 || nearestSegmentIndex(pt) >= 0 ? "grab" : "crosshair";
        if (idx !== hover) { hover = idx; redraw(); }
        return;
      }
      if (!drag.moved) {
        if (Math.hypot(evt.clientX - drag.startX, evt.clientY - drag.startY) < DRAG_SLOP) return;
        drag.moved = true;
      }
      const points = tf.getOpacityPoints();
      if (drag.type === "point") {
        const idx = drag.index;
        if (idx < 0 || idx >= points.length) return;
        let x = pt.x;
        if (idx === 0) x = 0;
        else if (idx === points.length - 1) x = 1;
        else {
          const lo = points[idx - 1].x + X_GAP, hi = points[idx + 1].x - X_GAP;
          x = lo > hi ? (points[idx - 1].x + points[idx + 1].x) / 2 : Math.min(hi, Math.max(lo, x));
        }
        points[idx] = { x, y: pt.y };
        applyPoints(points, drag.key);
      } else if (drag.type === "line") {
        const idx = drag.index;
        if (idx < 0 || idx + 1 >= points.length) return;
        const { startPt, startP0, startP1 } = drag;
        const dx = pt.x - startPt.x;
        const dy = pt.y - startPt.y;
        // A segment that has an end point (x = 0 or 1) as one of its ends can only slide up and down.
        const pinned = idx === 0 || idx + 1 === points.length - 1;
        const minDx = pinned ? 0 : points[idx - 1].x + X_GAP - startP0.x;
        const maxDx = pinned ? 0 : points[idx + 2].x - X_GAP - startP1.x;
        const clampedDx = minDx > maxDx ? 0 : Math.min(maxDx, Math.max(minDx, dx));
        const minDy = -Math.min(startP0.y, startP1.y);
        const maxDy = 1 - Math.max(startP0.y, startP1.y);
        const clampedDy = Math.min(maxDy, Math.max(minDy, dy));
        points[idx] = { x: startP0.x + clampedDx, y: startP0.y + clampedDy };
        points[idx + 1] = { x: startP1.x + clampedDx, y: startP1.y + clampedDy };
        applyPoints(points, drag.key);
      }
    });
    overlay.addEventListener("pointerleave", () => { if (!drag && hover !== -1) { hover = -1; redraw(); } });
    overlay.addEventListener("pointerup", endDrag);
    overlay.addEventListener("pointercancel", endDrag);
    overlay.addEventListener("lostpointercapture", endDrag);
    overlay.addEventListener("dblclick", (evt) => {
      const pt = pointFromEvent(evt);
      const points = tf.getOpacityPoints();
      const idx = nearestPointIndex(pt);
      if (idx >= 0) {
        if (idx <= 0 || idx >= points.length - 1) return; // keep the end points
        points.splice(idx, 1);
      } else {
        if (points.some((p) => Math.abs(p.x - pt.x) < X_GAP)) return; // no room: a point is already there along x
        points.push(pt);
        points.sort((a, b) => a.x - b.x);
      }
      applyPoints(points);
    });

    tfResizeObserver?.disconnect();
    tfResizeObserver = new ResizeObserver(() => redraw());
    tfResizeObserver.observe(overlay);

    redraw();
    return redraw;
  }

  // --- colour editor (preset "Custom"): a strip under the TF canvas with one handle per colour
  // stop. Drag a handle to move it (the end stops stay at 0 and 1), click the strip to add a stop
  // coloured like the map at that spot, double-click or Delete to remove one, arrow keys nudge the
  // selected stop. The colour box and position field below edit the selected stop. kiln-render
  // keeps the stops (tf.getColorStops()), so share links and in-place reloads carry them. ---
  let selStop = 0;
  let lastCustomStops = null; // restored when "Custom" is picked again after a built-in preset
  const MIN_GAP = 0.001;

  // The current colour map as a short list of stops (collinear ones dropped), the starting point
  // when switching from a built-in preset to editing.
  function currentColourStops() {
    const n = 17;
    let stops = Array.from({ length: n }, (_, i) => ({ pos: i / (n - 1), color: rgbToHex(tf.getColor(i / (n - 1))) }));
    for (let i = 1; i < stops.length - 1;) {
      const a = stops[i - 1], b = stops[i + 1];
      const expect = sampleStops([a, b], stops[i].pos);
      const got = tf.getColor(stops[i].pos);
      if (expect.every((v, k) => Math.abs(v - got[k]) <= 3)) stops.splice(i, 1); else i++;
    }
    return stops;
  }

  function wireColorEditor(root) {
    const host = root.querySelector('[data-role="tf-colors"]');
    let bar = null, drag = null;
    let lastAdd = -Infinity; // when a click last added a stop: its double-click must not delete it again
    let pressedStop = -1; // the stop the last press landed on (a double-click's own coordinates are rounded, so it is not hit-tested again)

    const gradient = (stops) =>
      `linear-gradient(to right, ${stops.map((s) => `${s.color} ${(s.pos * 100).toFixed(2)}%`).join(", ")})`;

    function commit(stops, key = null) {
      tfEdit(key);
      tf.setColorStops(stops);
      state.tfPreset = tf.preset;
      dirty();
      if (redrawTf) redrawTf();
      paint();
    }

    function paint() {
      const stops = tf.getColorStops();
      if (!bar || !stops) return;
      selStop = Math.min(selStop, stops.length - 1);
      bar.style.background = gradient(stops);
      if (bar.children.length !== stops.length) {
        bar.replaceChildren(...stops.map(() => Object.assign(document.createElement("div"), { className: "ctl-cs-stop" })));
      }
      stops.forEach((s, i) => {
        const el = bar.children[i];
        el.style.left = `${s.pos * 100}%`;
        el.style.setProperty("--c", s.color);
        el.classList.toggle("sel", i === selStop);
        el.classList.toggle("end", i === 0 || i === stops.length - 1);
      });
      const interior = selStop > 0 && selStop < stops.length - 1;
      const colorInput = host.querySelector('[data-role="cs-color"]');
      if (colorInput.value !== stops[selStop].color) colorInput.value = stops[selStop].color;
      const posInput = host.querySelector('[data-role="cs-pos"]');
      if (document.activeElement !== posInput) posInput.value = stops[selStop].pos.toFixed(3);
      posInput.disabled = !interior;
      host.querySelector('[data-role="cs-remove"]').disabled = !interior;
    }

    function build() {
      bar = null;
      if (!tf.getColorStops()) {
        host.innerHTML = canCustomColours
          ? `<button type="button" class="ctl-mini-btn" data-role="cs-edit">${tr("Edit colours&hellip;")}</button>`
          : "";
        host.hidden = !canCustomColours;
        host.querySelector('[data-role="cs-edit"]')?.addEventListener("click", () => {
          selectPreset("custom");
          root.querySelector('[data-role="tf-preset"]').value = "custom";
        });
        return;
      }
      host.hidden = false;
      host.innerHTML = `
        <div class="ctl-cs-bar" data-role="cs-bar" tabindex="0" title="${tr("Click to add a colour stop; drag a stop to move it; double-click or press Delete to remove it")}"></div>
        <div class="ctl-cs-row">
          <input type="color" data-role="cs-color" aria-label="${tr("Colour of the selected stop")}" title="${tr("Colour of the selected stop")}">
          <label class="ctl-cs-pos">${tr("Pos")} <input type="number" data-role="cs-pos" min="0" max="1" step="0.01" aria-label="${tr("Position of the selected stop")}"></label>
          <span class="ctl-cs-spacer"></span>
          <button type="button" class="ctl-mini-btn" data-role="cs-remove" title="${tr("Remove the selected stop")}">${tr("Remove")}</button>
          <button type="button" class="ctl-mini-btn" data-role="cs-reverse" title="${tr("Flip the colour map")}">${tr("Reverse")}</button>
        </div>`;
      bar = host.querySelector('[data-role="cs-bar"]');
      wire();
      paint();
    }

    function posFromEvent(evt) {
      const rect = bar.getBoundingClientRect();
      return Math.min(1, Math.max(0, (evt.clientX - rect.left) / rect.width));
    }
    function hitStop(pos) {
      const stops = tf.getColorStops();
      const widthPx = bar.getBoundingClientRect().width;
      let best = -1, bestDist = Infinity;
      stops.forEach((s, i) => {
        const d = Math.abs(s.pos - pos) * widthPx;
        if (d < bestDist) { bestDist = d; best = i; }
      });
      return bestDist <= 8 ? best : -1;
    }
    function removeStop(i) {
      const stops = tf.getColorStops();
      if (i <= 0 || i >= stops.length - 1) return;
      stops.splice(i, 1);
      selStop = Math.min(selStop, stops.length - 1);
      commit(stops);
    }
    function moveStop(i, pos, key = null) {
      const stops = tf.getColorStops();
      if (i <= 0 || i >= stops.length - 1) return;
      stops[i].pos = Math.min(stops[i + 1].pos - MIN_GAP, Math.max(stops[i - 1].pos + MIN_GAP, pos));
      commit(stops, key);
    }

    function wire() {
      bar.addEventListener("pointerdown", (evt) => {
        if (evt.button !== 0) return;
        evt.preventDefault();
        bar.focus();
        bar.setPointerCapture(evt.pointerId);
        const pos = posFromEvent(evt);
        const key = tfNewGesture(); // adding a stop and dragging it afterwards is one step
        let idx = hitStop(pos);
        if (idx < 0) {
          const stops = insertStop(tf.getColorStops(), pos);
          idx = stops.reduce((best, s, i) => (Math.abs(s.pos - pos) < Math.abs(stops[best].pos - pos) ? i : best), 0);
          selStop = idx;
          lastAdd = performance.now();
          commit(stops, key);
        }
        selStop = idx;
        pressedStop = idx;
        drag = { index: idx, key };
        paint();
      });
      bar.addEventListener("pointermove", (evt) => {
        if (drag) moveStop(drag.index, posFromEvent(evt), drag.key);
      });
      const endDrag = () => { drag = null; tfHist.endGesture(); };
      bar.addEventListener("pointerup", endDrag);
      bar.addEventListener("pointercancel", endDrag);
      bar.addEventListener("lostpointercapture", endDrag);
      bar.addEventListener("dblclick", (evt) => {
        // (a double-click on empty strip adds a stop with its first click; the second one must not remove it)
        if (performance.now() - lastAdd < 600) return;
        if (pressedStop > 0) removeStop(pressedStop);
      });
      bar.addEventListener("keydown", (evt) => {
        if (evt.key === "Delete" || evt.key === "Backspace") {
          evt.preventDefault();
          removeStop(selStop);
        } else if (evt.key === "ArrowLeft" || evt.key === "ArrowRight") {
          evt.preventDefault();
          const step = (evt.shiftKey ? 0.05 : 0.01) * (evt.key === "ArrowLeft" ? -1 : 1);
          moveStop(selStop, tf.getColorStops()[selStop].pos + step, "arrow"); // (holding the key down is one step)
        }
      });
      bar.addEventListener("keyup", () => tfHist.endGesture());
      bar.addEventListener("blur", () => tfHist.endGesture());
      const colorInput = host.querySelector('[data-role="cs-color"]');
      colorInput.addEventListener("input", (evt) => { // (fires all the time while the picker is open: one step until it closes)
        const stops = tf.getColorStops();
        stops[selStop].color = evt.target.value;
        commit(stops, "color");
      });
      colorInput.addEventListener("change", () => tfHist.endGesture());
      host.querySelector('[data-role="cs-pos"]').addEventListener("change", (evt) => {
        const v = Number(evt.target.value);
        if (Number.isFinite(v)) moveStop(selStop, v);
        paint();
      });
      host.querySelector('[data-role="cs-remove"]').addEventListener("click", () => removeStop(selStop));
      host.querySelector('[data-role="cs-reverse"]').addEventListener("click", () => {
        const stops = tf.getColorStops().map((s) => ({ ...s, pos: 1 - s.pos })).sort((a, b) => a.pos - b.pos);
        selStop = stops.length - 1 - selStop;
        commit(stops);
      });
    }

    build();
    return build;
  }

  // Switches the colour map: a built-in preset, or "custom" (the last custom stops, else the
  // current colours as an editable starting point).
  function selectPreset(value) {
    tfEdit();
    if (value === "custom") {
      const stops = tf.getColorStops() ?? lastCustomStops ?? currentColourStops();
      selStop = 0;
      tf.setColorStops(stops);
    } else {
      const keep = tf.getColorStops();
      if (keep) lastCustomStops = keep;
      tf.setPreset(value);
    }
    state.tfPreset = tf.preset;
    dirty();
    if (redrawTf) redrawTf();
    if (rebuildColorEditor) rebuildColorEditor();
  }
  let rebuildColorEditor = null;

  // --- swap region: rebuilt whenever the mode changes, since which
  // controls are relevant differs by mode. ---
  let redrawTf = null;
  function renderSwapRegion() {
    const swap = panel.querySelector('[data-role="swap-region"]');
    const showDensity = state.mode === "dvr";
    const showIso = state.mode === "iso";
    // The iso value is an intensity of the data (the viewer keeps it as a fraction of the transfer function's
    // intensity axis; while that axis is not known yet, the fraction itself is shown).
    const isoAxis = transferAxis(viewer.metadata, getHistogram()?.dtype) ?? [0, 1];
    const [isoLo, isoHi] = isoAxis;
    const isoSpan = isoHi - isoLo;
    const isoInteger = isoSpan >= 255 && Number.isInteger(isoLo) && Number.isInteger(isoHi) && isoSpan <= 65535;
    const isoStep = isoInteger ? 1 : +(isoSpan / 1000).toPrecision(2);
    const isoShown = (frac) => +(isoLo + Math.min(1, Math.max(0, frac)) * isoSpan).toPrecision(7);
    const isoFrac = (v) => Math.min(1, Math.max(0, (v - isoLo) / isoSpan));
    swap.innerHTML = `
      <label class="ctl-select-row">
        <span class="ctl-row-label ctl-select-label">${tr("Preset")}</span>
        <select class="ctl-select-input" data-role="tf-preset">
          ${tfPresetChoices.map(([v, label]) => `<option value="${v}"${state.tfPreset === v ? " selected" : ""}>${label}</option>`).join("")}
        </select>
      </label>
      <div class="ctl-tf-canvas-container">
        <div class="ctl-tf-stage">
          <canvas class="ctl-tf-canvas"></canvas>
          <canvas class="ctl-tf-overlay"></canvas>
        </div>
        <div class="ctl-tf-colors" data-role="tf-colors"></div>
      </div>
      <div class="ctl-tf-help">${tr("Drag points or lines &#x00b7; double-click to add or remove")}</div>
      <div class="ctl-select-row" style="justify-content:flex-end;gap:6px">
        <button type="button" class="ctl-mini-btn" data-role="tf-undo" title="${tr("Undo the last change to the transfer function (Ctrl+Z)")}">${tr("Undo")}</button>
        <button type="button" class="ctl-mini-btn" data-role="tf-redo" title="${tr("Redo (Ctrl+Shift+Z)")}">${tr("Redo")}</button></div>
      ${showDensity ? `
      <div class="ctl-slider-row">
        <span class="ctl-row-label ctl-slider-label">${tr("Density")}</span>
        <div class="ctl-slider-track">
          <div class="ctl-slider-fill" data-role="fill-density"></div>
          <input type="range" class="ctl-slider-input" data-role="slider-density" min="0.1" max="10" step="0.1" value="${renderer.densityScale}">
        </div>
        <span class="ctl-row-value ctl-mono" data-role="value-density">${renderer.densityScale.toFixed(2)}</span>
      </div>` : ""}
      ${showIso ? `
      <div class="ctl-slider-row">
        <span class="ctl-row-label ctl-slider-label">${tr("Iso value")}</span>
        <div class="ctl-slider-track">
          <div class="ctl-slider-fill" data-role="fill-iso"></div>
          <input type="range" class="ctl-slider-input" data-role="slider-iso" min="${isoLo}" max="${isoHi}" step="${isoStep}" value="${isoShown(viewer.isoValue)}">
        </div>
        <input type="number" class="ctl-num" data-role="num-iso" min="${isoLo}" max="${isoHi}" step="${isoStep}" value="${isoShown(viewer.isoValue)}" aria-label="${tr("Iso value (an intensity of the data; type an exact value)")}" title="${tr("Intensity of the surface, in the units of the data: type an exact value")}">
      </div>` : ""}
    `;

    if (showDensity) wireSlider(swap, "density", (v) => { tfEdit("slider-density"); renderer.densityScale = v; dirty(); }, (v) => v.toFixed(2));
    for (const role of ["density"]) { // released: the next move is a new step
      swap.querySelector(`[data-role="slider-${role}"]`)?.addEventListener("change", () => tfHist.endGesture());
    }
    swap.querySelector('[data-role="tf-undo"]').addEventListener("click", tfUndo);
    swap.querySelector('[data-role="tf-redo"]').addEventListener("click", tfRedo);
    if (showIso) {
      const slider = swap.querySelector('[data-role="slider-iso"]');
      const field = swap.querySelector('[data-role="num-iso"]');
      const fill = swap.querySelector('[data-role="fill-iso"]');
      const paintIso = () => {
        const f = isoFrac(parseFloat(slider.value));
        fill.style.width = `calc(6px + (100% - 12px) * ${f || 0})`;
      };
      paintIso();
      slider.addEventListener("input", () => {
        const v = parseFloat(slider.value);
        viewer.isoValue = isoFrac(v);
        if (document.activeElement !== field) field.value = +v.toPrecision(7);
        paintIso();
      });
      field.addEventListener("change", () => { // an exact value typed by the user (clamped to the data's range)
        const v = parseFloat(field.value);
        if (!Number.isFinite(v)) { field.value = isoShown(viewer.isoValue); return; }
        const f = isoFrac(v);
        viewer.isoValue = f;
        slider.value = field.value = isoShown(f);
        paintIso();
      });
    }

    swap.querySelector('[data-role="tf-preset"]').addEventListener("change", (evt) => {
      selectPreset(evt.target.value);
    });

    redrawTf = wireTfCanvas(swap);
    rebuildColorEditor = wireColorEditor(swap);
    syncTfUndo();
  }
  renderSwapRegion();
  bindUndoKeys(swapEl(), { undo: tfUndo, redo: tfRedo });

  // --- mode segmented control ---
  const modeButtons = [...host.querySelectorAll('[data-role="mode-segmented"] .ctl-segment')];
  for (const btn of modeButtons) {
    btn.addEventListener("click", () => {
      state.mode = btn.dataset.mode;
      for (const b of modeButtons) b.classList.toggle("active", b === btn);
      setMode(state.mode);
      renderSwapRegion();
    });
  }

  return {
    refresh({ settled = false } = {}) {
      state.tfPreset = tf.preset;
      const presetSelect = host.querySelector('[data-role="tf-preset"]');
      if (presetSelect && [...presetSelect.options].some((o) => o.value === tf.preset)) presetSelect.value = tf.preset;
      const density = host.querySelector('[data-role="slider-density"]');
      if (density && Number.isFinite(renderer.densityScale)) {
        density.value = renderer.densityScale;
        const label = host.querySelector('[data-role="value-density"]');
        if (label) label.textContent = renderer.densityScale.toFixed(2);
      }
      if (redrawTf) redrawTf();
      if (settled && rebuildColorEditor) rebuildColorEditor(); // the colour editor follows once the animation is over
    },
    get mode() { return state.mode; },
    /** The 3D view as the isosurface at `value` (an intensity of the data): what "Mesh from volume" will make. */
    showIso(value) {
      const [lo, hi] = transferAxis(viewer.metadata, getHistogram()?.dtype) ?? [0, 1];
      if (!(hi > lo) || !Number.isFinite(value)) return;
      viewer.isoValue = Math.min(1, Math.max(0, (value - lo) / (hi - lo)));
      modeButtons.find((b) => b.dataset.mode === "iso")?.click();   // (the mode, the buttons and the iso slider follow)
      dirty();
    },
    destroy() {
      tfResizeObserver?.disconnect();
      host.replaceChildren();
    },
  };
}
