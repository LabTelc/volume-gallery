// Thick slices ("slabs"): a pane can show, instead of the one plane through the cursor, the mean, median or
// maximum of `count` parallel planes around it, one voxel apart along the pane's normal (the slices of the stack
// it looks at, for a pane along its own axis). No DOM, no WebGPU: unit-tested in frontend/tests/.
//
// PlaneClient (plane-client.js) loads the planes like any other (plans, cached blocks, the stream) and gives them
// to a SlabAssembler, which combines them pixel by pixel into an image in the data's own type. It has the shape of
// a PlaneAssembler (width, height, plane, data, pending, complete, takeDirty), so the worker and the panes treat
// it as one image; it fills in as the planes do. A pixel combines only the planes whose sample is inside the
// volume (near a face of the volume the slab is thinner there, not darkened by the zeros outside).

import { textureFormatFor } from "./geometry.js";

export const SLAB_MODES = ["mean", "median", "max"];
export const SLAB_LABELS = { off: "Off", mean: "Mean", median: "Median", max: "Maximum" };
export const SLAB_MAX = 64; // planes in a slab, at most
export const SLAB_DEFAULT_COUNT = 5;

/** Offsets of the planes of a slab of `count`, in steps, centred on the plane through the cursor (0). */
export function slabOffsets(count) {
  const n = Math.max(1, Math.min(SLAB_MAX, Math.round(count)));
  return Array.from({ length: n }, (_, i) => i - (n - 1) / 2);
}

/**
 * One voxel along the unit normal `n` (physical x, y, z), as a physical vector: n scaled so that it crosses one
 * voxel of the spacing `spacing` ({x, y, z}). For an axis-aligned plane it is the next slice of the stack.
 */
export function slabStep(n, spacing) {
  const s = [spacing.x, spacing.y, spacing.z];
  const len = 1 / Math.hypot(n[0] / s[0], n[1] / s[1], n[2] / s[2]);
  return [n[0] * len, n[1] * len, n[2] * len];
}

/** Whether a slab setting { mode, count } is on (a slab of one plane is the plane itself). */
export function slabOn(slab) {
  return !!slab && SLAB_MODES.includes(slab.mode) && Math.round(slab.count) >= 2;
}

export class SlabAssembler {
  /**
   * @param {{mode: "mean"|"median"|"max", count: number, width: number, height: number}} o
   */
  constructor({ mode, count, width, height }) {
    if (!SLAB_MODES.includes(mode)) throw new Error(`Unknown slab mode ${mode}`);
    this.mode = mode;
    this.count = count;
    this.width = width;
    this.height = height;
    this.parts = new Array(count).fill(null); // the PlaneAssembler of each plane, once its plan is there
    this.data = null;
    this.plane = null;
    this.dirty = null;
    this._scratch = new Float64Array(count);
    this._ranges = null; // per part: Int32Array of [cLo, cHi] per row (the columns whose sample is inside the volume)
  }

  /** The image exists (the first plane has its plan). */
  get ready() {
    return this.data !== null;
  }

  get pending() {
    let n = 0;
    for (const p of this.parts) n += p ? p.pending : 1;
    return n;
  }

  get complete() {
    return this.parts.every((p) => p && p.complete);
  }

  has(i) {
    return this.parts[i] !== null;
  }

  /** Plane `i` of the slab (its PlaneAssembler) is there: everything it shows so far is combined in. */
  attach(i, asm) {
    if (this.parts[i] === asm) return;
    if (asm.width !== this.width || asm.height !== this.height) throw new Error("The planes of a slab must be the same size");
    this.parts[i] = asm;
    if (!this.data) {
      const fmt = textureFormatFor(asm.plane.dtype);
      this.data = new fmt.array(this.width * this.height);
      this.integer = fmt.sample !== "float";
      this.plane = { width: this.width, height: this.height, dtype: asm.plane.dtype, data: this.data, stride: 1 };
      this._ranges = new Array(this.count).fill(null);
    }
    this._ranges[i] = insideRanges(asm);
    asm.takeDirty();
    this._combine(0, this.height - 1);
  }

  /** Combines the rows the planes changed since the last call. */
  refresh() {
    if (!this.data) return;
    let r0 = Infinity, r1 = -Infinity;
    for (const p of this.parts) {
      const d = p?.takeDirty();
      if (d) { r0 = Math.min(r0, d.r0); r1 = Math.max(r1, d.r1); }
    }
    if (r0 <= r1) this._combine(r0, r1);
  }

  /** Rows [r0, r1] of the combined image changed since the last call, or null. */
  takeDirty() {
    const d = this.dirty;
    this.dirty = null;
    return d;
  }

  _combine(r0, r1) {
    const { width: w, parts, data, mode, integer } = this;
    const vals = this._scratch;
    const present = [];
    for (let i = 0; i < parts.length; i++) if (parts[i]) present.push(i);
    const srcs = present.map((i) => parts[i].data);
    const ranges = present.map((i) => this._ranges[i]);
    for (let r = r0; r <= r1; r++) {
      const row = r * w;
      for (let c = 0; c < w; c++) {
        let n = 0;
        for (let k = 0; k < srcs.length; k++) {
          const rg = ranges[k];
          if (c < rg[2 * r] || c > rg[2 * r + 1]) continue; // this plane's sample is outside the volume
          vals[n++] = srcs[k][row + c];
        }
        let v = 0;
        if (n) {
          if (mode === "max") {
            v = vals[0];
            for (let k = 1; k < n; k++) if (vals[k] > v) v = vals[k];
          } else if (mode === "mean") {
            for (let k = 0; k < n; k++) v += vals[k];
            v /= n;
          } else {
            for (let a = 1; a < n; a++) { // insertion sort: n is small
              const x = vals[a];
              let b = a - 1;
              while (b >= 0 && vals[b] > x) { vals[b + 1] = vals[b]; b--; }
              vals[b + 1] = x;
            }
            const m = n >> 1;
            v = n & 1 ? vals[m] : (vals[m - 1] + vals[m]) / 2;
          }
        }
        data[row + c] = integer ? Math.round(v) : v;
      }
    }
    if (!this.dirty) this.dirty = { r0, r1 };
    else {
      this.dirty.r0 = Math.min(this.dirty.r0, r0);
      this.dirty.r1 = Math.max(this.dirty.r1, r1);
    }
  }
}

/**
 * For each row of a plane (a PlaneAssembler: p0, du, dv in voxel index space, dims), the columns whose sample
 * p0 + r * dv + c * du is inside the volume ([-0.5, dim - 0.5) on every axis, as the assembler tests it), as
 * [cLo, cHi] (cLo > cHi: none).
 */
export function insideRanges({ p0, du, dv, dims, width, height }) {
  const out = new Int32Array(2 * height);
  for (let r = 0; r < height; r++) {
    let lo = 0, hi = width - 1;
    for (let k = 0; k < 3 && lo <= hi; k++) {
      const base = p0[k] + r * dv[k];
      const a = du[k];
      const min = -0.5, max = dims[k] - 0.5; // base + c * a in [min, max)
      if (Math.abs(a) < 1e-12) {
        if (!(base >= min && base < max)) { lo = 1; hi = 0; }
        continue;
      }
      let c0 = (min - base) / a, c1 = (max - base) / a;
      if (a < 0) [c0, c1] = [c1, c0];
      // c in [c0, c1) for a > 0, (c0, c1] for a < 0; the 1e-9 keeps exact boundaries on the right side
      lo = Math.max(lo, a > 0 ? Math.ceil(c0 - 1e-9) : Math.floor(c0) + 1);
      hi = Math.min(hi, a > 0 ? Math.ceil(c1 - 1e-9) - 1 : Math.floor(c1 + 1e-9));
    }
    out[2 * r] = lo;
    out[2 * r + 1] = hi;
  }
  return out;
}
