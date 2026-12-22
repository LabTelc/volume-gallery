// The Filter layout's slab source: loads the planes around the slice and combines them on the GPU into the image
// the filter chain starts from (FilterPipeline.slabBegin / slabAdd / slabFinish).
//
// The planes are loaded like any slice (views.client.loadPlane with st.paneGeomAt at the shifted cursor, the same
// pattern as exportSlice and slicePos in slice-views.js), so the block cache serves what neighbouring planes share
// (64-voxel blocks: a slab of 9 aligned slices often needs no new block at all). Each plane is added to the
// accumulator as soon as it arrives and its texture goes at once: average / maximum / minimum never hold more than
// two float accumulators; median keeps one float layer per plane (at most 9). The working memory is capped
// (slabMemoryClamp: the thickness is reduced, and the card says so).
//
// The slice itself comes from the original pane's texture (it is never loaded twice). One AbortController per
// slab: a new slice, a new thickness or mode, leaving the layout or Cancel abort the downloads still running.

import { tr } from "../i18n.js";
import { slabIndices, slabMemoryClamp } from "./filter-kernels.js";
import { textureFormatFor } from "./geometry.js";

const PARALLEL = 2; // planes requested at the same time (the pane's own loads keep the higher priority)

export class SlabLoader {
  /**
   * @param {import("./slice-views.js").SliceViews} views
   * @param {import("./filter-pipeline.js").FilterPipeline} pipeline
   * @param {{onProgress?: Function, onDone?: Function, onError?: Function}} handlers  each called with the job
   */
  constructor(views, pipeline, { onProgress = null, onDone = null, onError = null } = {}) {
    this.views = views;
    this.pipeline = pipeline;
    this.onProgress = onProgress;
    this.onDone = onDone;
    this.onError = onError;
    this.job = null; // the slab being loaded: { key, ac, total, done, thickness, wanted, clamped, slow }
  }

  /**
   * Starts loading the slab `source` ({ thickness, mode }) around the image `pane` shows (complete). `key` names it.
   * @returns {object} the job
   */
  start(key, source, pane) {
    this.cancel();
    const views = this.views, st = views.state, device = views.device;
    const sh = pane.shown;
    const axis = pane.axis;
    const fmt = textureFormatFor(sh.plane.dtype);
    const { width, height } = sh.plane;
    const mem = slabMemoryClamp({ width, height, mode: source.mode, thickness: source.thickness, bytesPerVoxel: fmt.bytes });
    const info = views.sliceInfo(axis);
    const indices = slabIndices(info.index, info.count, mem.thickness);
    const job = {
      key, ac: new AbortController(), total: indices.length, done: 0, wanted: source.thickness, thickness: mem.thickness,
      clamped: mem.clamped, slow: !!views.client.stats?.().slow, error: null,
    };
    this.job = job;
    this.pipeline.slabBegin(width, height, source.mode, indices.length);
    this.pipeline.slabAdd(pane.gpu.texture, fmt.sample); // the slice itself, from the texture on screen
    job.done = 1;
    this.onProgress?.(job);
    const others = indices.filter((k) => k !== info.index);
    const geomOf = (k) => st.paneGeomAt(axis, views.slicePos(axis, k)); // (the frame of the image on screen: same size)
    let next = 0;
    const worker = async () => {
      while (next < others.length && this.job === job) {
        const k = others[next++];
        const { assembler } = await views.client.loadPlane(geomOf(k).spec(), { axis, channel: st.channel, priority: 1, signal: job.ac.signal });
        if (this.job !== job) return;
        const plane = assembler.plane;
        if (plane.width !== width || plane.height !== height) throw new Error(tr("A plane of the slab has a different size"));
        const tex = device.createTexture({ size: [width, height], format: fmt.format, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
        device.queue.writeTexture({ texture: tex }, plane.data, { bytesPerRow: width * fmt.bytes, rowsPerImage: height }, [width, height]);
        this.pipeline.slabAdd(tex, fmt.sample);
        tex.destroy(); // (after the submit: the GPU finishes with it first)
        job.done++;
        this.onProgress?.(job);
      }
    };
    Promise.all(Array.from({ length: Math.min(PARALLEL, others.length) }, worker))
      .then(() => {
        if (this.job !== job) return;
        this.pipeline.slabFinish();
        this.job = null;
        this.onDone?.(job);
      })
      .catch((err) => {
        if (this.job !== job) return;
        this.job = null;
        this.pipeline.slabAbort();
        if (err?.name === "AbortError") return;
        job.error = err.message || String(err);
        console.error("[filter] the slab could not be loaded:", err);
        this.onError?.(job);
      });
    return job;
  }

  /** Stops the slab being loaded (its downloads are aborted; the last finished slab stays). */
  cancel() {
    const job = this.job;
    if (!job) return;
    this.job = null;
    job.ac.abort();
    this.pipeline.slabAbort();
  }
}
