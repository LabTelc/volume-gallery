// A heavy (Apply) filter of the Filter layout, run on the GPU over a region of the slice (filter-view.js decides
// the region and keeps the result): non-local means, anisotropic diffusion, total-variation denoise,
// Richardson-Lucy (plain and regularised) and the ridge filter.
//
// The work is split into batches (rows of non-local means, iterations of the others, scales of the ridge filter).
// After each batch the job waits for the GPU (queue.onSubmittedWorkDone), measures how long the batch took and
// sizes the next one to stay inside the frame budget (filter-heavy-kernels.js nextBatchSize), then yields to the
// browser, so the page keeps responding (panning, the panel) while it runs. Cancel (an AbortSignal) stops it
// between batches; every texture of the job is freed whatever happens, except the result, which goes to the caller.

import { FilterPipeline, syntheticPlane } from "./filter-pipeline.js";
import { DIFFUSION_DT, RIDGE_EDGE_K, TV_TAU, heavyRef, nextBatchSize, noiseSigma, planeExtent, ridgeConstant } from "./filter-heavy-kernels.js";

const abortError = () => new DOMException("aborted", "AbortError");
const yieldToBrowser = () => new Promise((resolve) => setTimeout(resolve, 0));
const USAGE = () => GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST;

/** Full-size textures a job of each kind keeps at once (for the memory cap). */
export const JOB_TEXTURES = { nlm: 2, diffusion: 2, tv: 6, rl: 8, ridge: 6 };

export class HeavyJob {
  /**
   * @param {GPUDevice} device
   * @param {object} o
   * @param {object} o.step     the resolved step (filter-chain.js resolveChain / resolveAnalysis), with `c` for ridge
   * @param {GPUTexture} o.input  the region of the image the filter starts from (r32float, width x height); read only
   * @param {number} o.width @param {number} o.height
   * @param {AbortSignal} [o.signal]
   * @param {(fraction: number) => void} [o.onProgress]
   */
  constructor(device, { step, input, width, height, signal = null, onProgress = null }) {
    this.device = device;
    this.step = step;
    this.input = input;
    this.width = width;
    this.height = height;
    this.signal = signal;
    this.onProgress = onProgress;
    this.error = null;
    this.batches = 0;
    this.gpuMs = 0;
    this._own = [];
    this.p = new FilterPipeline(device, { onError: (m) => { this.error = m; } });
    this.p._setSize(width, height);
  }

  _tex(format = "r32float") {
    const t = this.device.createTexture({ size: [this.width, this.height], format, usage: USAGE(), label: `filter-heavy-${format}` });
    this._own.push(t);
    return t;
  }

  _io(src, dst) {
    return [{ binding: 0, resource: src.createView() }, { binding: 1, resource: dst.createView() }];
  }

  /**
   * Runs `total` units of work in adaptive batches: encode(start, count) adds the passes of units
   * [start, start + count) to the command buffer being built.
   */
  async _batched(total, encode, { first = 1, max = Infinity } = {}) {
    let done = 0, size = first;
    while (done < total) {
      if (this.signal?.aborted) throw abortError();
      const n = Math.min(size, total - done);
      const t0 = performance.now();
      this.p._begin(`filter-heavy-${this.step.id}`);
      encode(done, n);
      this.p._submit();
      await this.device.queue.onSubmittedWorkDone();
      const ms = performance.now() - t0;
      if (this.error) throw new Error(this.error);
      this.batches++;
      this.gpuMs += ms;
      done += n;
      size = nextBatchSize(n, ms, { max });
      this.onProgress?.(done / total);
      await yieldToBrowser();
    }
  }

  /**
   * Runs the filter. Resolves with its result (a new r32float texture of width x height that the caller owns and
   * destroys), rejects with an AbortError when cancelled.
   */
  async run() {
    const s = this.step, W = this.width, H = this.height, p = this.p;
    try {
      let result;
      if (s.id === "nlm") {
        result = this._tex();
        await this._batched(H, (r0, n) => {
          p._dispatch("nlm", this._io(this.input, result), {
            a: [(s.patch - 1) / 2, (s.search - 1) / 2, 1 / (s.strength * s.strength * s.sigma * s.sigma), 2 * s.sigma * s.sigma, r0, r0 + n, 0, 0],
            groups: [Math.ceil(W / 16), Math.ceil(n / 16)],
          });
        }, { first: 8, max: H });
      } else if (s.id === "diffusion") {
        let a = this._tex(), b = this._tex();
        let cur = this.input;
        await this._batched(s.iterations, (_, n) => {
          for (let i = 0; i < n; i++) {
            const out = cur === a ? b : a;
            p._dispatch("diffuse", this._io(cur, out), { w: W, h: H, a: [1 / (s.kappa * s.kappa), DIFFUSION_DT, 0, 0, 0, 0, 0, 0] });
            cur = out;
          }
        });
        result = cur;
      } else if (s.id === "tv") {
        const pa = this._tex("rg32float"), pb = this._tex("rg32float"), q = this._tex(), u = this._tex();
        this._clear(pa); // the dual field starts at zero
        let pcur = pa;
        await this._batched(s.iterations, (_, n) => {
          for (let i = 0; i < n; i++) {
            const pnext = pcur === pa ? pb : pa;
            p._dispatch("tv-w", [...this._io(pcur, q), { binding: 3, resource: this.input.createView() }], { w: W, h: H, a: [s.lambda, 0, 0, 0, 0, 0, 0, 0] });
            p._dispatch("tv-p", [...this._io(pcur, pnext), { binding: 3, resource: q.createView() }], { w: W, h: H, a: [TV_TAU, 0, 0, 0, 0, 0, 0, 0] });
            pcur = pnext;
          }
        });
        p._begin("filter-heavy-tv-out");
        p._dispatch("tv-out", [...this._io(this.input, u), { binding: 3, resource: pcur.createView() }], { w: W, h: H, a: [s.lambda, 0, 0, 0, 0, 0, 0, 0] });
        p._submit();
        result = u;
      } else if (s.id === "rl") {
        const v = this._tex(), xa = this._tex(), xb = this._tex(), tmp = this._tex(), b = this._tex(), r = this._tex(), cc = this._tex(), out = this._tex();
        p._begin("filter-heavy-rl-start");
        p._dispatch("affine", this._io(this.input, v), { w: W, h: H, a: [1, s.shift, 0, 0, 0, 0, 0, 0] }); // (signed data: >= 0)
        p._dispatch("affine", this._io(v, xa), { w: W, h: H, a: [1, 0, 0, 0, 0, 0, 0, 0] });
        p._submit();
        let x = xa;
        await this._batched(s.iterations, (_, n) => {
          for (let i = 0; i < n; i++) {
            const next = x === xa ? xb : xa;
            p._blur(x, tmp, b, s.sigma, W, H);
            p._dispatch("rl-ratio", [...this._io(v, r), { binding: 3, resource: b.createView() }], { w: W, h: H, a: [s.eps, 0, 0, 0, 0, 0, 0, 0] });
            p._blur(r, tmp, cc, s.sigma, W, H);
            p._dispatch("rl-update", [...this._io(x, next), { binding: 3, resource: cc.createView() }], { w: W, h: H, a: [s.lambda ?? 0, 0, 0, 0, 0, 0, 0, 0] });
            x = next;
          }
        });
        p._begin("filter-heavy-rl-end");
        p._dispatch("affine", this._io(x, out), { w: W, h: H, a: [1, -s.shift, 0, 0, 0, 0, 0, 0] });
        p._submit();
        result = out;
      } else if (s.id === "ridge") {
        const tmp = this._tex(), G = this._tex(), aa = this._tex(), ab = this._tex();
        let acc = aa;
        await this._batched(s.scales.length, (start, n) => {
          for (let i = start; i < start + n; i++) {
            const sigma = s.scales[i];
            // (a texture cannot be read and written by one pass: the maximum goes back and forth between two)
            const read = i === 0 ? ab : acc;
            const next = read === aa ? ab : aa;
            p._blur(this.input, tmp, G, sigma, W, H);
            p._dispatch("frangi", [...this._io(G, next), { binding: 3, resource: read.createView() }],
              { w: W, h: H, a: [sigma, s.c, s.bright ? 1 : 0, i === 0 ? 1 : 0, 0.5, RIDGE_EDGE_K, 0, 0] });
            acc = next;
          }
        });
        result = acc;
      } else {
        throw new Error(`Unknown heavy filter ${s.id}`);
      }
      // the result leaves the job in a texture of its own (the job's textures all go)
      const keep = this.device.createTexture({ size: [W, H], format: "r32float", usage: USAGE(), label: `filter-heavy-result-${s.id}` });
      const enc = this.device.createCommandEncoder();
      enc.copyTextureToTexture({ texture: result }, { texture: keep }, [W, H]);
      this.device.queue.submit([enc.finish()]);
      return keep;
    } finally {
      this.dispose();
    }
  }

  /** Zeroes a texture (the dual field of TV denoise). */
  _clear(t) {
    const bytes = t.format === "rg32float" ? 8 : 4;
    this.device.queue.writeTexture({ texture: t }, new Float32Array((this.width * this.height * bytes) / 4), { bytesPerRow: this.width * bytes, rowsPerImage: this.height }, [this.width, this.height]);
  }

  dispose() {
    for (const t of this._own) t.destroy(); // (after the submits: the GPU finishes with them first)
    this._own = [];
    this.p.dispose();
  }
}

/**
 * `?debug=slices` self-test of the heavy (Apply) filters: each runs as a HeavyJob, in its batches, on a synthetic
 * 96 x 96 plane and is compared with its CPU reference (filter-heavy-kernels.js heavyRef). The plane is smaller than
 * the other self-test's: the references of non-local means and Richardson-Lucy are slow in JavaScript.
 * @returns {Promise<Array<{name, maxAbs, maxRel}>>}  maxRel: of the data range (of 1 for the ridge filter's 0..1)
 */
export async function runHeavySelfTest(device) {
  const W = 96, H = 96;
  const data = Float64Array.from(syntheticPlane(W, H, 777));
  const ext = planeExtent(data, W);
  const range = ext.max - ext.min || 1;
  const noise = noiseSigma(data, W, H) || 1;
  const scales = [1.5, 2.5, 4];
  const cases = [
    ["non-local means 5 / 11", { id: "nlm", patch: 5, search: 11, strength: 1, sigma: noise }, range],
    ["anisotropic diffusion 12", { id: "diffusion", iterations: 12, kappa: 2 * noise }, range],
    ["total variation 40", { id: "tv", iterations: 40, lambda: 1.5 * noise }, range],
    ["Richardson-Lucy sigma 1.5, 10", { id: "rl", sigma: 1.5, iterations: 10, eps: 1e-6 * range, shift: 0, lambda: 0 }, range],
    ["RL-TV sigma 1.5, 10, lambda 0.002", { id: "rl", sigma: 1.5, iterations: 10, eps: 1e-6 * range, shift: 0, lambda: 0.002 }, range],
    ["ridge (Frangi), 3 scales", { id: "ridge", scales, bright: true, c: ridgeConstant(data, W, H, scales) || 1 }, 1],
  ];
  const input = device.createTexture({ size: [W, H], format: "r32float", usage: USAGE() | GPUTextureUsage.COPY_DST });
  device.queue.writeTexture({ texture: input }, Float32Array.from(data), { bytesPerRow: W * 4, rowsPerImage: H }, [W, H]);
  const reader = new FilterPipeline(device);
  const out = [];
  try {
    for (const [name, step, scale] of cases) {
      const job = new HeavyJob(device, { step, input, width: W, height: H });
      const tex = await job.run();
      let gpu;
      try { gpu = await reader.read(tex, W, H); } finally { tex.destroy(); }
      const cpu = heavyRef(data, W, H, step);
      let maxAbs = 0;
      for (let i = 0; i < gpu.length; i++) maxAbs = Math.max(maxAbs, Math.abs(gpu[i] - cpu[i]));
      out.push({ name: `${name} (${job.batches} batches)`, maxAbs, maxRel: maxAbs / scale });
    }
  } finally {
    reader.dispose();
    input.destroy();
  }
  return out;
}
