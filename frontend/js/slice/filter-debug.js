// `?debug=slices`, Filter layout part: a read-out of stage 1 (how often it ran, the textures it holds) and a GPU
// self-test of every filter against its CPU reference (filter-kernels.js). Mounted next to debug-panel.js by
// slice-integration.js (a file of its own: debug-panel.js keeps CRLF line endings that a patch could not touch
// reliably).

import { runSelfTest } from "./filter-pipeline.js";
import { runHeavySelfTest } from "./filter-heavy.js";

const BOX = "position:absolute;left:8px;bottom:8px;z-index:21;display:flex;flex-direction:column;align-items:flex-start;gap:4px;max-width:60ch;font:11px/1.35 ui-monospace,monospace;color:#9fe";

export function mountFilterDebug(host, views) {
  const box = document.createElement("div");
  box.className = "filter-debug";
  box.style.cssText = BOX;
  box.innerHTML = `
    <pre style="margin:0;padding:6px 8px;background:#000b;border:1px solid #fff2;border-radius:6px;white-space:pre-wrap;pointer-events:none"></pre>
    <button type="button" style="font:inherit;padding:3px 8px;color:#9fe;background:#000c;border:1px solid #fff4;border-radius:5px;cursor:pointer"
      title="Run every filter on the GPU for a synthetic plane (128 x 128; 96 x 96 for the Apply filters) and compare with the CPU reference">Filter self-test</button>`;
  host.appendChild(box);
  const out = box.querySelector("pre");
  const btn = box.querySelector("button");
  let selfTest = "";

  function tick() {
    const f = views.filter?.stats();
    out.textContent = [
      f ? `filter: ${f.filters} active${f.bypass ? " (bypassed)" : ""}, chain runs ${f.runs}, analysis-only runs ${f.analysisRuns}${f.slab ? `, slab ${f.slab}` : ""}, ${f.textures} textures ${f.textureMB} MB, ${f.locked ? "locked" : "unlocked"}` +
        `\n        heavy: ${f.heavy}${f.noise != null ? `, noise sigma ${f.noise.toPrecision(3)}` : ""}`
        : "filter: not in the Filter layout (no textures)",
      selfTest,
    ].filter(Boolean).join("\n");
  }

  btn.addEventListener("click", async () => {
    btn.disabled = true;
    selfTest = "filter self-test: running…";
    tick();
    try {
      const rows = [...await runSelfTest(views.device), ...await runHeavySelfTest(views.device)];
      // float32 on the GPU against float64 on the CPU: a few units in the last place; ok = under 1e-4 of the range
      selfTest = ["filter self-test, max |GPU - CPU| in data units:", ...rows.map((r) =>
        `  ${r.name.padEnd(38)} ${r.maxAbs.toExponential(2)}  ${r.maxRel < 1e-4 ? "ok" : "CHECK"}`)].join("\n");
      console.table(rows);
    } catch (err) {
      selfTest = `filter self-test failed: ${err.message}`;
      console.error("[filter] self-test failed:", err);
    } finally {
      btn.disabled = false;
      tick();
    }
  });

  tick();
  const timer = setInterval(tick, 400);
  const off = views.state.on("change", tick);
  return () => { clearInterval(timer); off(); box.remove(); };
}
