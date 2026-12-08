// Stage 1 of the Filter layout: runs the filter chain on the GPU, once per slice and chain, at the slice image's
// own texel resolution. Its result (an r32float texture) is what the filtered pane draws with the ordinary
// display shader (stage 2, slice-renderer.js), so panning, zooming, the window, gamma and colours never run it
// again. See filter-view.js for when it runs and filter-kernels.js for the CPU mirror of every pass here.
//
//   source: the original pane's texture (r8 / r16 uint / sint or r32float; only read), or the slab (slabBegin /
//     slabAdd / slabFinish: the planes around the slice combined into one r32float texture)
//     -> convert to r32float (float32, not float16: half floats keep ~11 bits and would round 16-bit data)
//     -> the filters in order, each a few compute passes between full-size scratch textures   = runChain()
//     -> the analysis view, blended with the chain's output                                   = runAnalysis()
//
// The chain's output and the final picture are kept ("pinned") between runs, so a window change re-runs only
// the analysis pass. Every run is one command buffer: whatever is drawn after it was submitted sees the finished
// result (the queue keeps order), so a half-filtered image is never on screen.
//
// Memory: the scratch textures are a pool that grows with the chain's needs (multi-scale detail needs four at
// once: 64 MB each at 4096 x 4096), plus two-channel textures for box means, the small pyramids, and the slab's
// result. freeTextures(), freeSlab() and dispose() give them back.

import { CANNY_MIN_SIGMA, CANNY_PASSES, cannyRef, gradientP99, orientationRef, vanCittertRef } from "./filter-heavy-kernels.js";
import {
  BALL_RADIUS_MAX, DOG_SIGMA_MAX, EDGE_MIN_SIGMA, FLATTEN_SIGMA_MAX, MULTISCALE_SIGMA_MAX, PROFILE_CLIP, PROFILE_MIN_SAMPLES,
  PROFILE_PASSES, analysisRef, applyStepsRef, claheGrid, gaussianKernel, octagonSegments, percentileWindow, pyramidLevels,
  ringMaxRadius, slabCombineRef,
} from "./filter-kernels.js";
import { MAX_KERNEL_RADIUS } from "./filter-chain.js";

const WG = 16; // workgroup side: 16 x 16 = 256 invocations, the WebGPU default limit

// The uniform block of every pass: two vec4 of settings and up to 64 kernel weights (w[k] for offsets 0..63).
const PARAMS_WGSL = /* wgsl */ `
struct Params {
  a: vec4f,
  b: vec4f,
  w: array<vec4f, 16>,
};`;
const PARAMS_BYTES = 18 * 16;

// One float input texture and one float output (storage) texture; at() clamps like the display shader's texel()
const IO_WGSL = /* wgsl */ `
${PARAMS_WGSL}
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var dst: texture_storage_2d<r32float, write>;
@group(0) @binding(2) var<uniform> P: Params;

fn at(p: vec2i) -> f32 {
  let d = vec2i(textureDimensions(src));
  return textureLoad(src, clamp(p, vec2i(0), d - vec2i(1)), 0).r;
}

fn wt(k: i32) -> f32 {
  return P.w[k / 4][k % 4];
}
`;

const HEAD = /* wgsl */ `
@compute @workgroup_size(${WG}, ${WG})
fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(dst);
  if (id.x >= size.x || id.y >= size.y) {
    return;
  }
  let c = vec2i(id.xy);`;

const store = "textureStore(dst, c, vec4f(out, 0.0, 0.0, 0.0));";

/** The integer (or float) source to r32float. */
const convertWgsl = (type) => /* wgsl */ `
@group(0) @binding(0) var src: texture_2d<${type}>;
@group(0) @binding(1) var dst: texture_storage_2d<r32float, write>;
${HEAD}
  let out = f32(textureLoad(src, c, 0).r);
  ${store}
}`;

// The classic 19 compare-exchanges that leave the median of 9 values in m[4] (Paeth / Devillard).
const MED9 = [[1, 2], [4, 5], [7, 8], [0, 1], [3, 4], [6, 7], [1, 2], [4, 5], [7, 8], [0, 3], [5, 8], [4, 7], [3, 6], [1, 4], [2, 5], [4, 7], [4, 2], [6, 4], [4, 2]];

/** Median of the (2r + 1)^2 window: r = 1 with the network above, r = 2, 3 with Wirth's selection (partial quickselect). */
const MEDIAN_WGSL = /* wgsl */ `
${IO_WGSL}
${HEAD}
  let r = i32(P.a.x);
  var out = 0.0;
  if (r <= 1) {
    var m: array<f32, 9>;
    var n = 0;
    for (var dy = -1; dy <= 1; dy++) {
      for (var dx = -1; dx <= 1; dx++) {
        m[n] = at(c + vec2i(dx, dy));
        n++;
      }
    }
    ${MED9.map(([i, j]) => `{ let lo = min(m[${i}], m[${j}]); let hi = max(m[${i}], m[${j}]); m[${i}] = lo; m[${j}] = hi; }`).join("\n    ")}
    out = m[4];
  } else {
    var a: array<f32, 49>;
    var n = 0;
    for (var dy = -r; dy <= r; dy++) {
      for (var dx = -r; dx <= r; dx++) {
        a[n] = at(c + vec2i(dx, dy));
        n++;
      }
    }
    // Wirth: the k-th smallest of a[0..n) (k the middle); terminates for any input (a NaN only stops a scan early)
    let k = n / 2;
    var l = 0;
    var hi = n - 1;
    var guard = 0;
    loop {
      if (l >= hi || guard > 512) {
        break;
      }
      guard++;
      let x = a[k];
      var i = l;
      var j = hi;
      loop {
        loop {
          if (!(a[i] < x) || i >= hi) { break; }
          i++;
        }
        loop {
          if (!(x < a[j]) || j <= l) { break; }
          j--;
        }
        if (i <= j) {
          let t = a[i];
          a[i] = a[j];
          a[j] = t;
          i++;
          j--;
        }
        if (i > j) { break; }
      }
      if (j < k) { l = i; }
      if (k < i) { hi = j; }
    }
    out = a[k];
  }
  ${store}
}`;

/** One pass of a separable symmetric kernel: P.a.x radius, P.a.y 0 = along x, 1 = along y; weights in P.w. */
const CONV1D_WGSL = /* wgsl */ `
${IO_WGSL}
${HEAD}
  let r = i32(P.a.x);
  var dir = vec2i(1, 0);
  if (P.a.y > 0.5) { dir = vec2i(0, 1); }
  var out = wt(0) * at(c);
  for (var k = 1; k <= r; k++) {
    out += wt(k) * (at(c - dir * k) + at(c + dir * k));
  }
  ${store}
}`;

/** Sharpen 3 x 3: v + s (4v - up - down - left - right) / 4. P.a.x strength. */
const SHARPEN_WGSL = /* wgsl */ `
${IO_WGSL}
${HEAD}
  let v = at(c);
  let lap = 4.0 * v - at(c + vec2i(0, -1)) - at(c + vec2i(0, 1)) - at(c + vec2i(-1, 0)) - at(c + vec2i(1, 0));
  let out = v + P.a.x * lap / 4.0;
  ${store}
}`;

/** Halves an image: the mean of each 2 x 2 block (edges clamped). */
const DOWN_WGSL = /* wgsl */ `
${IO_WGSL}
${HEAD}
  let s = c * 2;
  let out = (at(s) + at(s + vec2i(1, 0)) + at(s + vec2i(0, 1)) + at(s + vec2i(1, 1))) * 0.25;
  ${store}
}`;

/**
 * Two inputs: src (the image) and aux.
 *   P.a.w = 0 unsharp mask: aux is gaussian(src); P.a.x amount, P.a.y threshold (data units)
 *   P.a.w = 1 / 2 flatten background, subtract / divide: aux is the blurred coarse image; P.a.x its scale (2^k);
 *     stats[0] its mean
 */
const COMBINE_WGSL = /* wgsl */ `
${IO_WGSL}
@group(0) @binding(3) var aux: texture_2d<f32>;
@group(0) @binding(4) var<storage, read> stats: array<f32>;

fn auxAt(p: vec2i) -> f32 {
  let d = vec2i(textureDimensions(aux));
  return textureLoad(aux, clamp(p, vec2i(0), d - vec2i(1)), 0).r;
}

// bilinear read of aux at a continuous texel coordinate (texel i covers [i, i + 1))
fn auxBilinear(p: vec2f) -> f32 {
  let f = p - vec2f(0.5);
  let i = vec2i(floor(f));
  let t = f - floor(f);
  let a = auxAt(i);
  let b = auxAt(i + vec2i(1, 0));
  let d = auxAt(i + vec2i(0, 1));
  let e = auxAt(i + vec2i(1, 1));
  return mix(mix(a, b, t.x), mix(d, e, t.x), t.y);
}

${HEAD}
  let v = at(c);
  let mode = i32(P.a.w + 0.5);
  var out = v;
  if (mode == 0) {
    let d = v - auxAt(c);
    var soft = d;
    if (P.a.y > 0.0) { soft = d * smoothstep(0.0, P.a.y, abs(d)); }
    out = v + P.a.x * soft;
  } else {
    let bg = auxBilinear((vec2f(c) + vec2f(0.5)) / P.a.x);
    let m = stats[0];
    if (mode == 1) {
      out = v - bg + m;
    } else {
      out = v * m / max(bg, 1e-6 * max(abs(m), 1.0));
    }
  }
  ${store}
}`;

/** The mean of a (small) image into stats[0]: one workgroup; each invocation sums a strided share, then a tree. */
const MEAN_WGSL = /* wgsl */ `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> stats: array<f32>;
var<workgroup> part: array<f32, 256>;

@compute @workgroup_size(256)
fn main(@builtin(local_invocation_index) li: u32) {
  let d = textureDimensions(src);
  let n = d.x * d.y;
  var s = 0.0;
  for (var i = li; i < n; i += 256u) {
    s += textureLoad(src, vec2u(i % d.x, i / d.x), 0).r;
  }
  part[li] = s / f32(n); // (divided early: the partial sums stay small, so float32 keeps their precision)
  workgroupBarrier();
  for (var k = 128u; k > 0u; k = k >> 1u) {
    if (li < k) {
      part[li] += part[li + k];
    }
    workgroupBarrier();
  }
  if (li == 0u) {
    stats[0] = part[0];
  }
}`;

// ----------------------------------------------------------------------------------------- patch 2 shaders

/** Bilateral: weighted mean over the (2r + 1)^2 window. P.a: radius, 1 / (2 sigmaSpace^2), 1 / (2 sigmaRange^2). */
const BILATERAL_WGSL = /* wgsl */ `
${IO_WGSL}
${HEAD}
  let r = i32(P.a.x);
  let v = at(c);
  var sw = 0.0;
  var sv = 0.0;
  for (var dy = -r; dy <= r; dy++) {
    for (var dx = -r; dx <= r; dx++) {
      let q = at(c + vec2i(dx, dy));
      let d = q - v;
      let wt = exp(-f32(dx * dx + dy * dy) * P.a.y - d * d * P.a.z);
      sw += wt;
      sv += wt * q;
    }
  }
  let out = sv / sw;
  ${store}
}`;

/** Two channels (rg32float) in, two out: the setting of the passes that work on pairs. */
const RG_IO_WGSL = /* wgsl */ `
${PARAMS_WGSL}
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var dst: texture_storage_2d<rg32float, write>;
@group(0) @binding(2) var<uniform> P: Params;
`;

/**
 * Box mean of both channels along rows (P.a.y = 0) or columns (1), radius P.a.x, edges clamped: one invocation per
 * line keeps a running sum (one texel in, one out per step: the cost does not grow with the radius). The sum is
 * started afresh every 64 texels so float32 rounding cannot pile up along a long line.
 */
const BOX_WGSL = /* wgsl */ `
${RG_IO_WGSL}
fn ld(line: i32, i: i32, cols: bool) -> vec2f {
  if (cols) { return textureLoad(src, vec2i(line, i), 0).rg; }
  return textureLoad(src, vec2i(i, line), 0).rg;
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let d = vec2i(textureDimensions(src));
  let cols = P.a.y > 0.5;
  var lines = d.y;
  var len = d.x;
  if (cols) {
    lines = d.x;
    len = d.y;
  }
  let line = i32(id.x);
  if (line >= lines) {
    return;
  }
  let r = i32(P.a.x);
  let n = f32(2 * r + 1);
  var s = vec2f(0.0);
  for (var i = 0; i < len; i++) {
    if (i % 64 == 0) {
      s = vec2f(0.0);
      for (var k = -r; k <= r; k++) {
        s += ld(line, clamp(i + k, 0, len - 1), cols);
      }
    } else {
      s += ld(line, min(i + r, len - 1), cols) - ld(line, max(i - r - 1, 0), cols);
    }
    var p = vec2i(i, line);
    if (cols) { p = vec2i(line, i); }
    textureStore(dst, p, vec4f(s / n, 0.0, 0.0));
  }
}`;

/** (v - P.a.x, (v - P.a.x)^2): what box means of a value and its square start from (shifted: small squares). */
const PACK_WGSL = /* wgsl */ `
${RG_IO_WGSL}
${HEAD}
  let v = textureLoad(src, c, 0).r - P.a.x;
  textureStore(dst, c, vec4f(v, v * v, 0.0, 0.0));
}`;

/** Guided filter, the coefficients: from (mean, mean of squares) to (a, b); P.a.x = eps. */
const GUIDED_AB_WGSL = /* wgsl */ `
${RG_IO_WGSL}
${HEAD}
  let m = textureLoad(src, c, 0).rg;
  let vr = max(m.y - m.x * m.x, 0.0);
  let a = vr / (vr + P.a.x);
  textureStore(dst, c, vec4f(a, m.x - a * m.x, 0.0, 0.0));
}`;

/** Guided filter, the output: box(a) (v - shift) + box(b) + shift; aux holds (box(a), box(b)); P.a.x = shift. */
const GUIDED_OUT_WGSL = /* wgsl */ `
${IO_WGSL}
@group(0) @binding(3) var aux: texture_2d<f32>;
${HEAD}
  let ab = textureLoad(aux, c, 0).rg;
  let out = ab.x * (at(c) - P.a.x) + ab.y + P.a.x;
  ${store}
}`;

// bilinear read of a (possibly coarser) texture at a continuous texel coordinate (texel i covers [i, i + 1))
const BILINEAR_FN = /* wgsl */ `
fn bilinearOf(t: texture_2d<f32>, p: vec2f) -> f32 {
  let d = vec2i(textureDimensions(t)) - vec2i(1);
  let f = p - vec2f(0.5);
  let i = vec2i(floor(f));
  let u = f - floor(f);
  let a = textureLoad(t, clamp(i, vec2i(0), d), 0).r;
  let b = textureLoad(t, clamp(i + vec2i(1, 0), vec2i(0), d), 0).r;
  let e = textureLoad(t, clamp(i + vec2i(0, 1), vec2i(0), d), 0).r;
  let g = textureLoad(t, clamp(i + vec2i(1, 1), vec2i(0), d), 0).r;
  return mix(mix(a, b, u.x), mix(e, g, u.x), u.y);
}`;

/**
 * Multi-scale detail: L3 + gc (L2 - L3) + gm (L1 - L2) + gf (L0 - L1). P.a: gf, gm, gc; P.b: the scale (2^k) of
 * the level each blur lives on (1 = full size).
 */
const MULTISCALE_WGSL = /* wgsl */ `
${IO_WGSL}
@group(0) @binding(3) var l1: texture_2d<f32>;
@group(0) @binding(4) var l2: texture_2d<f32>;
@group(0) @binding(5) var l3: texture_2d<f32>;
${BILINEAR_FN}
${HEAD}
  let p = vec2f(c) + vec2f(0.5);
  let v = at(c);
  let a1 = bilinearOf(l1, p / P.b.x);
  let a2 = bilinearOf(l2, p / P.b.y);
  let a3 = bilinearOf(l3, p / P.b.z);
  let out = a3 + P.a.z * (a2 - a3) + P.a.y * (a1 - a2) + P.a.x * (v - a1);
  ${store}
}`;

/**
 * CLAHE, the curves: one workgroup per tile counts the tile's values inside [lo, hi] into 256 bins (shared
 * atomics), clips at P.a.z times the mean bin count, spreads the excess evenly and writes the cumulative curve at
 * the 257 bin edges to luts[tile * 257 ..]. P.a: lo, hi, clip, tile size; P.b: tiles across, tiles down.
 * (On the GPU: the chain's image lives there, and reading it back would stall the frame.)
 */
const CLAHE_HIST_WGSL = /* wgsl */ `
${PARAMS_WGSL}
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> luts: array<f32>;
@group(0) @binding(2) var<uniform> P: Params;
var<workgroup> hist: array<atomic<u32>, 256>;
var<workgroup> part: array<f32, 256>;
var<workgroup> part2: array<f32, 256>;

@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  atomicStore(&hist[li], 0u);
  workgroupBarrier();
  let d = vec2i(textureDimensions(src));
  let size = i32(P.a.w);
  let x0 = i32(wg.x) * size;
  let y0 = i32(wg.y) * size;
  let tw = max(min(x0 + size, d.x) - x0, 1);
  let th = max(min(y0 + size, d.y) - y0, 0);
  let count = u32(tw * th);
  let lo = P.a.x;
  let span = P.a.y - P.a.x;
  for (var i = li; i < count; i += 256u) {
    let p = vec2i(x0 + i32(i % u32(tw)), y0 + i32(i / u32(tw)));
    let v = textureLoad(src, p, 0).r;
    if (v >= lo && v <= P.a.y) {
      atomicAdd(&hist[min(255u, u32(floor((v - lo) / span * 256.0)))], 1u);
    }
  }
  workgroupBarrier();
  let h = f32(atomicLoad(&hist[li]));
  part[li] = h;
  workgroupBarrier();
  for (var k = 128u; k > 0u; k = k >> 1u) {
    if (li < k) { part[li] += part[li + k]; }
    workgroupBarrier();
  }
  let n = part[0];
  workgroupBarrier();
  let limit = P.a.z * n / 256.0;
  part2[li] = max(0.0, h - limit);
  workgroupBarrier();
  for (var k = 128u; k > 0u; k = k >> 1u) {
    if (li < k) { part2[li] += part2[li + k]; }
    workgroupBarrier();
  }
  let excess = part2[0];
  workgroupBarrier();
  part[li] = min(h, limit) + excess / 256.0;
  workgroupBarrier();
  if (li == 0u) {
    let base = (wg.y * u32(P.b.x) + wg.x) * 257u;
    var e = 0.0;
    luts[base] = 0.0;
    for (var b = 0u; b < 256u; b++) {
      if (n > 0.0) { e += part[b] / n; } else { e = f32(b + 1u) / 256.0; }
      luts[base + b + 1u] = e;
    }
  }
}`;

/** CLAHE, the pixels: the bilinear mix of the four surrounding tiles' curves; outside [lo, hi] unchanged. */
const CLAHE_APPLY_WGSL = /* wgsl */ `
${IO_WGSL}
@group(0) @binding(3) var<storage, read> luts: array<f32>;

fn curve(tile: i32, t: f32) -> f32 {
  let fb = t * 256.0;
  let b = min(255u, u32(floor(fb)));
  let base = u32(tile) * 257u;
  let e0 = luts[base + b];
  return e0 + (fb - f32(b)) * (luts[base + b + 1u] - e0);
}

${HEAD}
  let v = at(c);
  var out = v;
  if (v >= P.a.x && v <= P.a.y) {
    let t = (v - P.a.x) / (P.a.y - P.a.x);
    let nx = i32(P.b.x);
    let ny = i32(P.b.y);
    let g = (vec2f(c) + vec2f(0.5)) / P.a.w - vec2f(0.5);
    let i0 = vec2i(floor(g));
    let f = g - floor(g);
    let xa = clamp(i0.x, 0, nx - 1);
    let xb = clamp(i0.x + 1, 0, nx - 1);
    let ya = clamp(i0.y, 0, ny - 1);
    let yb = clamp(i0.y + 1, 0, ny - 1);
    let top = mix(curve(ya * nx + xa, t), curve(ya * nx + xb, t), f.x);
    let bottom = mix(curve(yb * nx + xa, t), curve(yb * nx + xb, t), f.x);
    out = P.a.x + mix(top, bottom, f.y) * (P.a.y - P.a.x);
  }
  ${store}
}`;

/**
 * Ring suppression / destripe, the profile: one workgroup per entry (a radius, a column or a row) takes its samples
 * (P.a.x: 0 = the circle of radius e around (P.a.y, P.a.z), bilinear, inside the image only; 1 = column e;
 * 2 = row e), and writes (the mean of the samples within 2.5 standard deviations, valid 0 / 1) to prof[e]. Three
 * passes over the samples (mean, spread, robust mean) keep float32 sums of squares small.
 */
const PROFILE_WGSL = /* wgsl */ `
${PARAMS_WGSL}
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var<storage, read_write> prof: array<vec2f>;
@group(0) @binding(2) var<uniform> P: Params;
var<workgroup> s1: array<f32, 64>;
var<workgroup> s2: array<f32, 64>;

fn bil(p: vec2f) -> f32 {
  let d = vec2i(textureDimensions(src)) - vec2i(1);
  let f = p - vec2f(0.5);
  let i = vec2i(floor(f));
  let u = f - floor(f);
  let a = textureLoad(src, clamp(i, vec2i(0), d), 0).r;
  let b = textureLoad(src, clamp(i + vec2i(1, 0), vec2i(0), d), 0).r;
  let e = textureLoad(src, clamp(i + vec2i(0, 1), vec2i(0), d), 0).r;
  let g = textureLoad(src, clamp(i + vec2i(1, 1), vec2i(0), d), 0).r;
  return mix(mix(a, b, u.x), mix(e, g, u.x), u.y);
}

fn samples(e: i32) -> i32 {
  let d = vec2i(textureDimensions(src));
  let mode = i32(P.a.x + 0.5);
  if (mode == 1) { return d.y; }
  if (mode == 2) { return d.x; }
  return max(64, i32(round(6.283185307179586 * f32(e))));
}

// (value, 1) for a sample that counts, (0, 0) for one outside the image
fn sampleAt(e: i32, j: i32, n: i32) -> vec2f {
  let mode = i32(P.a.x + 0.5);
  if (mode == 1) { return vec2f(textureLoad(src, vec2i(e, j), 0).r, 1.0); }
  if (mode == 2) { return vec2f(textureLoad(src, vec2i(j, e), 0).r, 1.0); }
  let d = vec2f(textureDimensions(src));
  let th = 6.283185307179586 * f32(j) / f32(n);
  let p = vec2f(P.a.y, P.a.z) + f32(e) * vec2f(cos(th), sin(th));
  if (p.x < 0.0 || p.y < 0.0 || p.x > d.x || p.y > d.y) { return vec2f(0.0, 0.0); }
  return vec2f(bil(p), 1.0);
}

fn reduce2(li: u32) {
  for (var k = 32u; k > 0u; k = k >> 1u) {
    if (li < k) {
      s1[li] += s1[li + k];
      s2[li] += s2[li + k];
    }
    workgroupBarrier();
  }
}

@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {
  let e = i32(wg.x);
  let n = samples(e);
  var s = 0.0;
  var k = 0.0;
  for (var j = i32(li); j < n; j += 64) {
    let q = sampleAt(e, j, n);
    s += q.x * q.y;
    k += q.y;
  }
  s1[li] = s;
  s2[li] = k;
  workgroupBarrier();
  reduce2(li);
  let cnt = s2[0];
  let mean = s1[0] / max(cnt, 1.0);
  workgroupBarrier();
  var vv = 0.0;
  for (var j = i32(li); j < n; j += 64) {
    let q = sampleAt(e, j, n);
    vv += q.y * (q.x - mean) * (q.x - mean);
  }
  s1[li] = vv;
  s2[li] = 0.0;
  workgroupBarrier();
  reduce2(li);
  let sd = sqrt(s1[0] / max(cnt, 1.0));
  workgroupBarrier();
  s = 0.0;
  k = 0.0;
  for (var j = i32(li); j < n; j += 64) {
    let q = sampleAt(e, j, n);
    if (q.y > 0.5 && abs(q.x - mean) <= 2.5 * sd) {
      s += q.x;
      k += 1.0;
    }
  }
  s1[li] = s;
  s2[li] = k;
  workgroupBarrier();
  reduce2(li);
  if (li == 0u) {
    if (cnt < ${PROFILE_MIN_SAMPLES}.0) {
      prof[e] = vec2f(0.0, 0.0);
    } else if (s2[0] > 0.0) {
      prof[e] = vec2f(s1[0] / s2[0], 1.0);
    } else {
      prof[e] = vec2f(mean, 1.0);
    }
  }
}`;

/**
 * The smooth version of a profile (filter-kernels.js profileFit): per entry a weighted local linear fit of the
 * valid neighbours. P.a: entries, half-width, sigma, cut (0 = first pass; 1 = values cut around `prev` at stats[1]).
 * Worked relative to the entry's own value, so the float32 sums stay small.
 */
const PROFILE_FIT_WGSL = /* wgsl */ `
${PARAMS_WGSL}
@group(0) @binding(0) var<storage, read> prof: array<vec2f>;
@group(0) @binding(1) var<storage, read> prev: array<f32>;
@group(0) @binding(2) var<uniform> P: Params;
@group(0) @binding(3) var<storage, read> stats: array<f32>;
@group(0) @binding(4) var<storage, read_write> fit: array<f32>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let i = i32(id.x);
  let n = i32(P.a.x);
  if (i >= n) {
    return;
  }
  let r = i32(P.a.y);
  let k2 = 1.0 / (2.0 * P.a.z * P.a.z);
  let cut = P.a.w > 0.5;
  let lim = stats[1];
  let ref0 = prof[i].x;
  var S = 0.0;
  var Sk = 0.0;
  var Skk = 0.0;
  var Sm = 0.0;
  var Skm = 0.0;
  for (var k = -r; k <= r; k++) {
    let j = i + k;
    if (j < 0 || j >= n) { continue; }
    let q = prof[j];
    if (q.y < 0.5) { continue; }
    var m = q.x;
    if (cut) { m = prev[j] + clamp(q.x - prev[j], -lim, lim); }
    m = m - ref0;
    let wt = exp(-f32(k * k) * k2);
    let fk = f32(k);
    S += wt;
    Sk += wt * fk;
    Skk += wt * fk * fk;
    Sm += wt * m;
    Skm += wt * fk * m;
  }
  let det = S * Skk - Sk * Sk;
  var out = 0.0;
  if (S > 0.0) {
    if (det > 1e-9 * S * S) { out = (Sm * Skk - Sk * Skm) / det; } else { out = Sm / S; }
  }
  fit[i] = out + ref0;
}`;

/** The cut of the next fit: PROFILE_CLIP times the mean absolute residual of the valid entries, into stats[1]. */
const PROFILE_MAD_WGSL = /* wgsl */ `
@group(0) @binding(0) var<storage, read> prof: array<vec2f>;
@group(0) @binding(1) var<storage, read> fit: array<f32>;
@group(0) @binding(2) var<storage, read_write> stats: array<f32>;
var<workgroup> s1: array<f32, 256>;
var<workgroup> s2: array<f32, 256>;

@compute @workgroup_size(256)
fn main(@builtin(local_invocation_index) li: u32) {
  let n = arrayLength(&fit);
  var s = 0.0;
  var k = 0.0;
  for (var i = li; i < n; i += 256u) {
    let q = prof[i];
    if (q.y > 0.5) {
      s += abs(q.x - fit[i]);
      k += 1.0;
    }
  }
  s1[li] = s;
  s2[li] = k;
  workgroupBarrier();
  for (var j = 128u; j > 0u; j = j >> 1u) {
    if (li < j) {
      s1[li] += s1[li + j];
      s2[li] += s2[li + j];
    }
    workgroupBarrier();
  }
  if (li == 0u) {
    stats[1] = ${PROFILE_CLIP.toFixed(4)} * s1[0] / max(s2[0], 1.0);
  }
}`;

/**
 * Ring suppression / destripe, the pixels: v - strength * (profile - fit) at the pixel's radius (linear between
 * radii) or column / row. P.a: mode (0 ring, 1 columns, 2 rows), strength, centre x, centre y; P.b.x: last entry.
 */
const PROFILE_APPLY_WGSL = /* wgsl */ `
${IO_WGSL}
@group(0) @binding(3) var<storage, read> prof: array<vec2f>;
@group(0) @binding(4) var<storage, read> fit: array<f32>;

fn residual(i: i32) -> f32 {
  let q = prof[i];
  if (q.y < 0.5) { return 0.0; }
  return q.x - fit[i];
}

${HEAD}
  let mode = i32(P.a.x + 0.5);
  let last = i32(P.b.x);
  var corr = 0.0;
  if (mode == 0) {
    let dd = length(vec2f(c) + vec2f(0.5) - vec2f(P.a.z, P.a.w));
    let i0 = min(last, i32(floor(dd)));
    let i1 = min(last, i0 + 1);
    corr = mix(residual(i0), residual(i1), dd - floor(dd));
  } else if (mode == 1) {
    corr = residual(c.x);
  } else {
    corr = residual(c.y);
  }
  let out = at(c) - P.a.y * corr;
  ${store}
}`;

/**
 * Rolling ball, one line direction of the octagon: min (erosion) or max (dilation) over the segment of half-length
 * P.a.y through each pixel, by van Herk / Gil-Werman: per line, running extrema forward inside blocks of the
 * segment's length (kept in g) and backward, combined, so the cost does not grow with the length. The line is
 * padded at both ends with its end values, which is the same as clipping the segment to the image.
 * P.a: direction (0 rows, 1 columns, 2 diagonal (1, 1), 3 diagonal (1, -1)), half-length, max (1) / min (0),
 * the stride of g per line.
 */
const LINE_WGSL = /* wgsl */ `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var dst: texture_storage_2d<r32float, write>;
${PARAMS_WGSL}
@group(0) @binding(2) var<uniform> P: Params;
@group(0) @binding(3) var<storage, read_write> g: array<f32>;

fn ext(a: f32, b: f32, isMax: bool) -> f32 {
  if (isMax) { return max(a, b); }
  return min(a, b);
}

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let dims = vec2i(textureDimensions(src));
  let w = dims.x;
  let h = dims.y;
  let dir = i32(P.a.x + 0.5);
  let hl = i32(P.a.y);
  let isMax = P.a.z > 0.5;
  let stride = i32(P.a.w);
  var lines = h;
  if (dir == 1) { lines = w; }
  if (dir >= 2) { lines = w + h - 1; }
  let L = i32(id.x);
  if (L >= lines) {
    return;
  }
  var s = vec2i(0, L);
  var dirv = vec2i(1, 0);
  var len = w;
  if (dir == 1) {
    s = vec2i(L, 0);
    dirv = vec2i(0, 1);
    len = h;
  } else if (dir == 2) {
    dirv = vec2i(1, 1);
    if (L < h) { s = vec2i(0, h - 1 - L); } else { s = vec2i(L - h + 1, 0); }
    len = min(w - s.x, h - s.y);
  } else if (dir == 3) {
    dirv = vec2i(1, -1);
    if (L < h) { s = vec2i(0, L); } else { s = vec2i(L - h + 1, h - 1); }
    len = min(w - s.x, s.y + 1);
  }
  let K = 2 * hl + 1;
  let plen = len + 2 * hl;
  let base = L * stride;
  var acc = 0.0;
  for (var q = 0; q < plen; q++) {
    let v = textureLoad(src, s + dirv * clamp(q - hl, 0, len - 1), 0).r;
    if (q % K == 0) { acc = v; } else { acc = ext(acc, v, isMax); }
    g[base + q] = acc;
  }
  var hacc = 0.0;
  for (var q = plen - 1; q >= 0; q--) {
    let v = textureLoad(src, s + dirv * clamp(q - hl, 0, len - 1), 0).r;
    if (q % K == K - 1 || q == plen - 1) { hacc = v; } else { hacc = ext(hacc, v, isMax); }
    if (q < len) {
      textureStore(dst, s + dirv * q, vec4f(ext(hacc, g[base + q + 2 * hl], isMax), 0.0, 0.0, 0.0));
    }
  }
}`;

/**
 * The analysis views (filter-kernels.js analysisImageRef), blended with the chain's output src:
 * out = v + blend (analysis - v). P.a: mode (0 edges, 1 LoG, 2 variance, 3 DoG), gain, window centre, window width;
 * P.b: blend, sigma^2 (LoG), the scales of auxA and auxB (DoG). auxA: the smoothed image (edges, LoG), the box
 * means of (v - centre, (v - centre)^2) (variance) or the small blur (DoG); auxB: the large blur (DoG).
 */
const ANALYSIS_WGSL = /* wgsl */ `
${IO_WGSL}
@group(0) @binding(3) var auxA: texture_2d<f32>;
@group(0) @binding(4) var auxB: texture_2d<f32>;
${BILINEAR_FN}

fn A(p: vec2i) -> f32 {
  let d = vec2i(textureDimensions(auxA)) - vec2i(1);
  return textureLoad(auxA, clamp(p, vec2i(0), d), 0).r;
}

${HEAD}
  let mode = i32(P.a.x + 0.5);
  let gain = P.a.y;
  let ctr = P.a.z;
  let W = P.a.w;
  let lo = ctr - 0.5 * W;
  let v = at(c);
  var an = v;
  if (mode == 0) {
    let gx = (3.0 * (A(c + vec2i(1, -1)) - A(c + vec2i(-1, -1))) + 10.0 * (A(c + vec2i(1, 0)) - A(c + vec2i(-1, 0))) + 3.0 * (A(c + vec2i(1, 1)) - A(c + vec2i(-1, 1)))) / 32.0;
    let gy = (3.0 * (A(c + vec2i(-1, 1)) - A(c + vec2i(-1, -1))) + 10.0 * (A(c + vec2i(0, 1)) - A(c + vec2i(0, -1))) + 3.0 * (A(c + vec2i(1, 1)) - A(c + vec2i(1, -1)))) / 32.0;
    an = lo + clamp(gain * length(vec2f(gx, gy)) / (0.25 * W), 0.0, 1.0) * W;
  } else if (mode == 1) {
    let L = P.b.y * (A(c + vec2i(1, 0)) + A(c + vec2i(-1, 0)) + A(c + vec2i(0, 1)) + A(c + vec2i(0, -1)) - 4.0 * A(c));
    an = ctr + clamp(gain * L / (0.1 * W), -1.0, 1.0) * 0.5 * W;
  } else if (mode == 2) {
    let m = textureLoad(auxA, c, 0).rg;
    let sd = sqrt(max(0.0, m.y - m.x * m.x));
    an = lo + clamp(gain * sd / (0.25 * W), 0.0, 1.0) * W;
  } else {
    let p = vec2f(c) + vec2f(0.5);
    let dg = bilinearOf(auxA, p / P.b.z) - bilinearOf(auxB, p / P.b.w);
    an = ctr + clamp(gain * dg / (0.25 * W), -1.0, 1.0) * 0.5 * W;
  }
  let out = v + P.b.x * (an - v);
  ${store}
}`;

/** src * P.a.x (the slab's mean: the sum over the planes, divided). */
const SCALE_WGSL = /* wgsl */ `
${IO_WGSL}
${HEAD}
  let out = at(c) * P.a.x;
  ${store}
}`;

/** The slab: a plane (of the data's own type) added into the accumulator: sum (0), max (1) or min (2); P.a.y = 1 starts it. */
const slabAccWgsl = (type) => /* wgsl */ `
${PARAMS_WGSL}
@group(0) @binding(0) var plane: texture_2d<${type}>;
@group(0) @binding(1) var dst: texture_storage_2d<r32float, write>;
@group(0) @binding(2) var<uniform> P: Params;
@group(0) @binding(3) var acc: texture_2d<f32>;
${HEAD}
  let v = f32(textureLoad(plane, c, 0).r);
  var out = v;
  if (P.a.y < 0.5) {
    let a = textureLoad(acc, c, 0).r;
    let m = i32(P.a.x + 0.5);
    if (m == 0) { out = a + v; } else if (m == 1) { out = max(a, v); } else { out = min(a, v); }
  }
  ${store}
}`;

/** The slab's median: a plane put into layer P.a.x of the layer stack. */
const slabLayerWgsl = (type) => /* wgsl */ `
${PARAMS_WGSL}
@group(0) @binding(0) var plane: texture_2d<${type}>;
@group(0) @binding(1) var dst: texture_storage_2d_array<r32float, write>;
@group(0) @binding(2) var<uniform> P: Params;
${HEAD}
  textureStore(dst, c, i32(P.a.x), vec4f(f32(textureLoad(plane, c, 0).r), 0.0, 0.0, 0.0));
}`;

/** The slab's median of P.a.x layers (at most 9; an even count: the mean of the middle two). */
const SLAB_MEDIAN_WGSL = /* wgsl */ `
${PARAMS_WGSL}
@group(0) @binding(0) var layers: texture_2d_array<f32>;
@group(0) @binding(1) var dst: texture_storage_2d<r32float, write>;
@group(0) @binding(2) var<uniform> P: Params;
${HEAD}
  let n = i32(P.a.x);
  var a: array<f32, 9>;
  for (var i = 0; i < n; i++) {
    a[i] = textureLoad(layers, c, i, 0).r;
  }
  for (var i = 1; i < n; i++) {
    let x = a[i];
    var j = i - 1;
    loop {
      if (j < 0) { break; }
      if (a[j] <= x) { break; }
      a[j + 1] = a[j];
      j--;
    }
    a[j + 1] = x;
  }
  var out = a[n / 2];
  if (n % 2 == 0) { out = 0.5 * (a[n / 2 - 1] + a[n / 2]); }
  ${store}
}`;

// ----------------------------------------------------------------------------------------- patch 3 shaders

/** Van Cittert, one step: clamp(x + (v - b), lo, hi); src = x, aux1 = v (the input), aux2 = b = gaussian(x). P.a: lo, hi. */
const VC_STEP_WGSL = /* wgsl */ `
${IO_WGSL}
@group(0) @binding(3) var aux1: texture_2d<f32>;
@group(0) @binding(4) var aux2: texture_2d<f32>;
${HEAD}
  let out = clamp(at(c) + (textureLoad(aux1, c, 0).r - textureLoad(aux2, c, 0).r), P.a.x, P.a.y);
  ${store}
}`;

/**
 * A heavy filter's cached result over the live image: inside the core rectangle (P.b: x0, y0, x1, y1) the cached
 * texture (its texel 0 at P.a.x, P.a.y of the image), elsewhere the image itself.
 */
const COMPOSITE_WGSL = /* wgsl */ `
${IO_WGSL}
@group(0) @binding(3) var cache: texture_2d<f32>;
${HEAD}
  var out = at(c);
  let f = vec2f(c);
  if (f.x >= P.b.x && f.y >= P.b.y && f.x < P.b.z && f.y < P.b.w) {
    out = textureLoad(cache, c - vec2i(i32(P.a.x), i32(P.a.y)), 0).r;
  }
  ${store}
}`;

/**
 * Canny, gradient: the Scharr gradient of the smoothed image as (magnitude, direction code); the code is the
 * neighbour step along the gradient, signed like it ((dx + 1) * 3 + (dy + 1); filter-heavy-kernels.js cannyDirection).
 */
const CANNY_GRAD_WGSL = /* wgsl */ `
${RG_IO_WGSL}
fn S(p: vec2i) -> f32 {
  let d = vec2i(textureDimensions(src)) - vec2i(1);
  return textureLoad(src, clamp(p, vec2i(0), d), 0).r;
}
${HEAD}
  let gx = (3.0 * (S(c + vec2i(1, -1)) - S(c + vec2i(-1, -1))) + 10.0 * (S(c + vec2i(1, 0)) - S(c + vec2i(-1, 0))) + 3.0 * (S(c + vec2i(1, 1)) - S(c + vec2i(-1, 1)))) / 32.0;
  let gy = (3.0 * (S(c + vec2i(-1, 1)) - S(c + vec2i(-1, -1))) + 10.0 * (S(c + vec2i(0, 1)) - S(c + vec2i(0, -1))) + 3.0 * (S(c + vec2i(1, 1)) - S(c + vec2i(1, -1)))) / 32.0;
  var a = degrees(atan2(gy, gx));
  if (a < 0.0) { a += 180.0; }
  var d = vec2i(-1, 1);
  if (a < 22.5 || a >= 157.5) { d = vec2i(1, 0); } else if (a < 67.5) { d = vec2i(1, 1); } else if (a < 112.5) { d = vec2i(0, 1); }
  if (gx * f32(d.x) + gy * f32(d.y) < 0.0) { d = -d; }
  textureStore(dst, c, vec4f(length(vec2f(gx, gy)), f32((d.x + 1) * 3 + (d.y + 1)), 0.0, 0.0));
}`;

/** Canny, thinning and thresholds: 2 strong, 1 weak, 0 none. P.a: low, high. */
const CANNY_NMS_WGSL = /* wgsl */ `
${IO_WGSL}
fn M(p: vec2i) -> f32 {
  let d = vec2i(textureDimensions(src)) - vec2i(1);
  return textureLoad(src, clamp(p, vec2i(0), d), 0).r;
}
${HEAD}
  let g = textureLoad(src, c, 0).rg;
  let code = i32(g.y + 0.5);
  let d = vec2i(code / 3 - 1, code % 3 - 1);
  let m = g.x;
  var out = 0.0;
  if (m > M(c - d) && m >= M(c + d)) {
    if (m >= P.a.y) { out = 2.0; } else if (m >= P.a.x) { out = 1.0; }
  }
  ${store}
}`;

/** Canny, one hysteresis pass: a weak pixel with a strong neighbour becomes strong. */
const CANNY_HYST_WGSL = /* wgsl */ `
${IO_WGSL}
${HEAD}
  var out = at(c);
  if (out > 0.5 && out < 1.5) {
    for (var dy = -1; dy <= 1; dy++) {
      for (var dx = -1; dx <= 1; dx++) {
        if ((dx != 0 || dy != 0) && at(c + vec2i(dx, dy)) > 1.5) { out = 2.0; }
      }
    }
  }
  ${store}
}`;

/** Orientation: the structure tensor's terms gx^2, gx gy, gy^2 (central differences) into three textures. */
const ORIENT_TENSOR_WGSL = /* wgsl */ `
@group(0) @binding(0) var src: texture_2d<f32>;
@group(0) @binding(1) var jxx: texture_storage_2d<r32float, write>;
@group(0) @binding(3) var jxy: texture_storage_2d<r32float, write>;
@group(0) @binding(4) var jyy: texture_storage_2d<r32float, write>;
fn at(p: vec2i) -> f32 {
  let d = vec2i(textureDimensions(src)) - vec2i(1);
  return textureLoad(src, clamp(p, vec2i(0), d), 0).r;
}
@compute @workgroup_size(${WG}, ${WG})
fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(jxx);
  if (id.x >= size.x || id.y >= size.y) {
    return;
  }
  let c = vec2i(id.xy);
  let gx = (at(c + vec2i(1, 0)) - at(c - vec2i(1, 0))) * 0.5;
  let gy = (at(c + vec2i(0, 1)) - at(c - vec2i(0, 1))) * 0.5;
  textureStore(jxx, c, vec4f(gx * gx, 0.0, 0.0, 0.0));
  textureStore(jxy, c, vec4f(gx * gy, 0.0, 0.0, 0.0));
  textureStore(jyy, c, vec4f(gy * gy, 0.0, 0.0, 0.0));
}`;

/** Orientation: (hue = orientation / 180 degrees, coherence) from the smoothed tensor (src = Jxx, aux1 = Jxy, aux2 = Jyy). */
const ORIENT_HS_WGSL = /* wgsl */ `
${RG_IO_WGSL}
@group(0) @binding(3) var aux1: texture_2d<f32>;
@group(0) @binding(4) var aux2: texture_2d<f32>;
${HEAD}
  let a = textureLoad(src, c, 0).r;
  let b = textureLoad(aux1, c, 0).r;
  let e = textureLoad(aux2, c, 0).r;
  let tr = a + e;
  var deg = degrees(0.5 * atan2(2.0 * b, a - e)) + 90.0;
  deg = deg - 180.0 * floor(deg / 180.0);
  var coh = 0.0;
  if (tr > 0.0) { coh = min(1.0, sqrt((a - e) * (a - e) + 4.0 * b * b) / tr); }
  textureStore(dst, c, vec4f(deg / 180.0, coh, 0.0, 0.0));
}`;

/** The display of an analysis whose image is not an intensity: Canny (auxA = states) and Ridge (auxA = cached vesselness). */
const ANALYSIS2_WGSL = /* wgsl */ `
${IO_WGSL}
@group(0) @binding(3) var auxA: texture_2d<f32>;
${HEAD}
  let mode = i32(P.a.x + 0.5);
  let ctr = P.a.z;
  let W = P.a.w;
  let v = at(c);
  var an = v;
  if (mode == 4) {
    // Canny: edge pixels at the top of the window, the rest at the bottom
    if (textureLoad(auxA, c, 0).r > 1.5) { an = ctr + 0.5 * W; } else { an = ctr - 0.5 * W; }
  } else {
    // Ridge: the cached vesselness (0..1) inside its core (P.w[0]: x0, y0 of the cache; P.w[1]: the core rect)
    let o = vec2i(i32(P.w[0].x), i32(P.w[0].y));
    let f = vec2f(c);
    let r = P.w[1];
    if (f.x >= r.x && f.y >= r.y && f.x < r.z && f.y < r.w) {
      an = ctr - 0.5 * W + clamp(P.a.y * textureLoad(auxA, c - o, 0).r, 0.0, 1.0) * W;
    }
  }
  let out = v + P.b.x * (an - v);
  ${store}
}`;

// --- heavy (Apply) filters: they run on a region texture, in batches (filter-heavy.js)

/**
 * Non-local means over rows [P.b.x, P.b.y) (one batch). P.a: patch radius, search radius, 1 / (h^2 sigma^2), 2 sigma^2.
 * w = exp(-max(D - 2 sigma^2, 0) / (h^2 sigma^2)), D the mean squared difference of the two patches.
 */
const NLM_WGSL = /* wgsl */ `
${IO_WGSL}
@compute @workgroup_size(${WG}, ${WG})
fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(dst);
  let c = vec2i(i32(id.x), i32(id.y) + i32(P.b.x));
  if (id.x >= size.x || c.y >= i32(P.b.y) || c.y >= i32(size.y)) {
    return;
  }
  let pr = i32(P.a.x);
  let sr = i32(P.a.y);
  let np = f32((2 * pr + 1) * (2 * pr + 1));
  var sw = 0.0;
  var sv = 0.0;
  for (var qy = -sr; qy <= sr; qy++) {
    for (var qx = -sr; qx <= sr; qx++) {
      let q = c + vec2i(qx, qy);
      var D = 0.0;
      for (var py = -pr; py <= pr; py++) {
        for (var px = -pr; px <= pr; px++) {
          let d = at(c + vec2i(px, py)) - at(q + vec2i(px, py));
          D += d * d;
        }
      }
      let wt = exp(-max(D / np - P.a.w, 0.0) * P.a.z);
      sw += wt;
      sv += wt * at(q);
    }
  }
  let out = sv / sw;
  ${store}
}`;

/** Perona-Malik, one step: v + dt * sum c(|d|) d over the 4 neighbours, c = 1 / (1 + d^2 / kappa^2). P.a: 1 / kappa^2, dt. */
const DIFFUSE_WGSL = /* wgsl */ `
${IO_WGSL}
${HEAD}
  let v = at(c);
  var s = 0.0;
  for (var k = 0; k < 4; k++) {
    var o = vec2i(1, 0);
    if (k == 1) { o = vec2i(-1, 0); } else if (k == 2) { o = vec2i(0, 1); } else if (k == 3) { o = vec2i(0, -1); }
    let d = at(c + o) - v;
    s += d / (1.0 + d * d * P.a.x);
  }
  let out = v + P.a.y * s;
  ${store}
}`;

// The divergence (backward differences, the adjoint of the forward gradient) of a two-channel field
const DIV_FN = /* wgsl */ `
fn pAt(t: texture_2d<f32>, p: vec2i) -> vec2f {
  return textureLoad(t, p, 0).rg;
}
fn divOf(t: texture_2d<f32>, c: vec2i) -> f32 {
  let d = vec2i(textureDimensions(t));
  let p = pAt(t, c);
  var ax = p.x;
  if (c.x == d.x - 1) { ax = -pAt(t, c - vec2i(1, 0)).x; } else if (c.x > 0) { ax = p.x - pAt(t, c - vec2i(1, 0)).x; }
  var ay = p.y;
  if (c.y == d.y - 1) { ay = -pAt(t, c - vec2i(0, 1)).y; } else if (c.y > 0) { ay = p.y - pAt(t, c - vec2i(0, 1)).y; }
  return ax + ay;
}`;

/** Chambolle: q = div p - f / lambda. src = p (rg), aux = f. P.a.x = lambda. */
const TV_W_WGSL = /* wgsl */ `
${IO_WGSL}
@group(0) @binding(3) var f: texture_2d<f32>;
${DIV_FN}
${HEAD}
  let out = divOf(src, c) - textureLoad(f, c, 0).r / P.a.x;
  ${store}
}`;

/** Chambolle: p <- (p + tau grad q) / (1 + tau |grad q|) (forward differences, 0 at the far edges). src = p, aux = q. P.a.x = tau. */
const TV_P_WGSL = /* wgsl */ `
${RG_IO_WGSL}
@group(0) @binding(3) var q: texture_2d<f32>;
${HEAD}
  let d = vec2i(textureDimensions(q));
  let v = textureLoad(q, c, 0).r;
  var g = vec2f(0.0);
  if (c.x < d.x - 1) { g.x = textureLoad(q, c + vec2i(1, 0), 0).r - v; }
  if (c.y < d.y - 1) { g.y = textureLoad(q, c + vec2i(0, 1), 0).r - v; }
  let p = (textureLoad(src, c, 0).rg + P.a.x * g) / (1.0 + P.a.x * length(g));
  textureStore(dst, c, vec4f(p, 0.0, 0.0));
}`;

/** Chambolle: u = f - lambda div p. src = f, aux = p. P.a.x = lambda. */
const TV_OUT_WGSL = /* wgsl */ `
${IO_WGSL}
@group(0) @binding(3) var dual: texture_2d<f32>;
${DIV_FN}
${HEAD}
  let out = at(c) - P.a.x * divOf(dual, c);
  ${store}
}`;

/** a * src + b (P.a.x, P.a.y): Richardson-Lucy's shift of signed data and back. */
const AFFINE_WGSL = /* wgsl */ `
${IO_WGSL}
${HEAD}
  let out = P.a.x * at(c) + P.a.y;
  ${store}
}`;

/** Richardson-Lucy: v / max(b, eps). src = v, aux = b = G(x). P.a.x = eps. */
const RL_RATIO_WGSL = /* wgsl */ `
${IO_WGSL}
@group(0) @binding(3) var b: texture_2d<f32>;
${HEAD}
  let out = at(c) / max(textureLoad(b, c, 0).r, P.a.x);
  ${store}
}`;

/**
 * Richardson-Lucy: x <- max(0, x * c / reg), reg = max(1 - lambda div(grad x / |grad x|), 0.1) when P.a.x = lambda > 0.
 * src = x, aux = c = G(v / G(x)). (filter-heavy-kernels.js curvature: forward gradient, backward divergence.)
 */
const RL_UPDATE_WGSL = /* wgsl */ `
${IO_WGSL}
@group(0) @binding(3) var cc: texture_2d<f32>;
fn X(p: vec2i) -> f32 {
  return textureLoad(src, p, 0).r;
}
// the unit gradient at p (forward differences, 0 at the far edges)
fn nrm(p: vec2i, d: vec2i) -> vec2f {
  let v = X(p);
  var g = vec2f(0.0);
  if (p.x < d.x - 1) { g.x = X(p + vec2i(1, 0)) - v; }
  if (p.y < d.y - 1) { g.y = X(p + vec2i(0, 1)) - v; }
  let m = length(g);
  if (m > 0.0) { return g / m; }
  return vec2f(0.0);
}
${HEAD}
  let d = vec2i(textureDimensions(src));
  var reg = 1.0;
  if (P.a.x > 0.0) {
    let n = nrm(c, d);
    var ax = n.x;
    if (c.x == d.x - 1) { ax = -nrm(c - vec2i(1, 0), d).x; } else if (c.x > 0) { ax = n.x - nrm(c - vec2i(1, 0), d).x; }
    var ay = n.y;
    if (c.y == d.y - 1) { ay = -nrm(c - vec2i(0, 1), d).y; } else if (c.y > 0) { ay = n.y - nrm(c - vec2i(0, 1), d).y; }
    reg = max(1.0 - P.a.x * (ax + ay), 0.1);
  }
  let out = max(0.0, X(c) * textureLoad(cc, c, 0).r / reg);
  ${store}
}`;

/**
 * Ridge (Frangi), one scale: from G (src, the blurred image) the scale-normalised Hessian and gradient, the
 * vesselness (filter-heavy-kernels.js vesselness), and the maximum with the scales before (aux = the accumulator).
 * P.a: sigma, c, bright (1 / 0), first (1: no accumulator yet); P.b: beta, the edge factor k.
 */
const FRANGI_WGSL = /* wgsl */ `
${IO_WGSL}
@group(0) @binding(3) var acc: texture_2d<f32>;
${HEAD}
  let s = P.a.x;
  let s2 = s * s;
  let g0 = at(c);
  let hxx = (at(c + vec2i(1, 0)) - 2.0 * g0 + at(c - vec2i(1, 0))) * s2;
  let hyy = (at(c + vec2i(0, 1)) - 2.0 * g0 + at(c - vec2i(0, 1))) * s2;
  let hxy = (at(c + vec2i(1, 1)) - at(c + vec2i(1, -1)) - at(c + vec2i(-1, 1)) + at(c + vec2i(-1, -1))) * 0.25 * s2;
  let gr = length(vec2f(at(c + vec2i(1, 0)) - at(c - vec2i(1, 0)), at(c + vec2i(0, 1)) - at(c - vec2i(0, 1))) * 0.5) * s;
  let m = 0.5 * (hxx + hyy);
  let dd = sqrt(0.25 * (hxx - hyy) * (hxx - hyy) + hxy * hxy);
  var l1 = m - dd;
  var l2 = m + dd;
  if (abs(l1) > abs(l2)) {
    let t = l1;
    l1 = l2;
    l2 = t;
  }
  var v = 0.0;
  let bright = P.a.z > 0.5;
  if (l2 != 0.0 && ((bright && l2 < 0.0) || (!bright && l2 > 0.0))) {
    let rb = l1 / l2;
    let e = gr / (P.b.y * abs(l2));
    v = exp(-rb * rb / (2.0 * P.b.x * P.b.x)) * (1.0 - exp(-(l1 * l1 + l2 * l2) / (2.0 * P.a.y * P.a.y))) * exp(-0.5 * e * e);
  }
  var out = v;
  if (P.a.w < 0.5) { out = max(v, textureLoad(acc, c, 0).r); }
  ${store}
}`;

export const SHADERS = {
  "convert-uint": convertWgsl("u32"),
  "convert-sint": convertWgsl("i32"),
  "convert-float": convertWgsl("f32"),
  median: MEDIAN_WGSL,
  conv1d: CONV1D_WGSL,
  sharpen: SHARPEN_WGSL,
  down: DOWN_WGSL,
  combine: COMBINE_WGSL,
  mean: MEAN_WGSL,
  bilateral: BILATERAL_WGSL,
  box: BOX_WGSL,
  pack: PACK_WGSL,
  "guided-ab": GUIDED_AB_WGSL,
  "guided-out": GUIDED_OUT_WGSL,
  multiscale: MULTISCALE_WGSL,
  "clahe-hist": CLAHE_HIST_WGSL,
  "clahe-apply": CLAHE_APPLY_WGSL,
  profile: PROFILE_WGSL,
  "profile-fit": PROFILE_FIT_WGSL,
  "profile-mad": PROFILE_MAD_WGSL,
  "profile-apply": PROFILE_APPLY_WGSL,
  line: LINE_WGSL,
  analysis: ANALYSIS_WGSL,
  scale: SCALE_WGSL,
  "slab-acc-uint": slabAccWgsl("u32"),
  "slab-acc-sint": slabAccWgsl("i32"),
  "slab-acc-float": slabAccWgsl("f32"),
  "slab-layer-uint": slabLayerWgsl("u32"),
  "slab-layer-sint": slabLayerWgsl("i32"),
  "slab-layer-float": slabLayerWgsl("f32"),
  "slab-median": SLAB_MEDIAN_WGSL,
  "vc-step": VC_STEP_WGSL,
  composite: COMPOSITE_WGSL,
  "canny-grad": CANNY_GRAD_WGSL,
  "canny-nms": CANNY_NMS_WGSL,
  "canny-hyst": CANNY_HYST_WGSL,
  "orient-tensor": ORIENT_TENSOR_WGSL,
  "orient-hs": ORIENT_HS_WGSL,
  analysis2: ANALYSIS2_WGSL,
  nlm: NLM_WGSL,
  diffuse: DIFFUSE_WGSL,
  "tv-w": TV_W_WGSL,
  "tv-p": TV_P_WGSL,
  "tv-out": TV_OUT_WGSL,
  affine: AFFINE_WGSL,
  "rl-ratio": RL_RATIO_WGSL,
  "rl-update": RL_UPDATE_WGSL,
  frangi: FRANGI_WGSL,
};

// The passes that read the Params block. ("auto" layouts leave out a binding the entry point does not use, and a
// bind group with an entry the layout lacks is invalid.)
const NO_PARAMS = new Set(["convert-uint", "convert-sint", "convert-float", "down", "mean", "profile-mad", "orient-tensor"]);

/** Workgroups along x for a pass that has one invocation (or one workgroup) per line / entry. */
const PER_LINE = 64;

const TEX_USAGE = () => GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC;
const STORAGE = () => GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST;
const zeros = () => [0, 0, 0, 0, 0, 0, 0, 0];

export class FilterPipeline {
  /**
   * @param {GPUDevice} device
   * @param {{onError?: (message: string) => void}} [o]  told about a validation or out-of-memory error of a run
   */
  constructor(device, { onError = null } = {}) {
    this.device = device;
    this.onError = onError;
    this._pipelines = new Map();
    this._size = null;       // [width, height] of the full-size textures
    this._pool = [];         // full-size r32float scratch textures
    this._rgPool = [];       // full-size rg32float scratch textures (box means of pairs)
    this._busy = new Set();  // taken during the run being encoded
    this._levels = new Map(); // key -> texture: pyramids and the smaller images of a run
    this._buffers = new Map(); // key -> storage buffer
    this._params = [];       // uniform buffers, one per pass of a run (reused from run to run)
    this._stats = device.createBuffer({ size: 16, usage: STORAGE() });
    this.chainOut = null;    // the chain's output (the analysis works from it): pinned between runs
    this.result = null;      // the final picture: pinned between runs
    this.slabTex = null;     // the slab's result (r32float), kept while its key stays
    this.orientTex = null;   // the orientation colouring's (hue, coherence), rg32float, when that view was last run
    this._slab = null;       // the slab being built: { mode, count, n, acc: [a, b], cur, layers }
    this.runs = 0;           // how many times the chain has run (the debug panel shows it)
    this.analysisRuns = 0;   // how many times only the analysis pass has run
    this.lastSteps = 0;
  }

  _pipeline(name) {
    let p = this._pipelines.get(name);
    if (!p) {
      const module = this.device.createShaderModule({ code: SHADERS[name], label: `filter-${name}` });
      p = this.device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "main" }, label: `filter-${name}` });
      this._pipelines.set(name, p);
    }
    return p;
  }

  // ------------------------------------------------------------------------------------------- resources

  /** The full-size textures are for width x height (other sizes: all scratch textures go). */
  _setSize(width, height) {
    if (this._size && this._size[0] === width && this._size[1] === height) return;
    this._freeScratch();
    this._size = [width, height];
  }

  _pinned() {
    return new Set([this.chainOut, this.result, this.slabTex].filter(Boolean));
  }

  /** A free full-size texture of `format` for the run being encoded (made when none is free). */
  _take(format = "r32float") {
    const pool = format === "r32float" ? this._pool : this._rgPool;
    const pinned = this._pinned();
    let t = pool.find((x) => !this._busy.has(x) && !pinned.has(x));
    if (!t) {
      t = this.device.createTexture({ size: this._size, format, usage: TEX_USAGE(), label: `filter-${format}-${pool.length}` });
      pool.push(t);
    }
    this._busy.add(t);
    return t;
  }

  _release(...ts) {
    for (const t of ts) this._busy.delete(t);
  }

  /** A texture of its own for `key` (a pyramid level, a coarse image), remade when its size changes. */
  _level(key, width, height, format = "r32float") {
    const t = this._levels.get(key);
    if (t && t.width === width && t.height === height && t.format === format) return t;
    t?.destroy();
    const n = this.device.createTexture({ size: [width, height], format, usage: TEX_USAGE(), label: `filter-${key}` });
    this._levels.set(key, n);
    return n;
  }

  /** A storage buffer for `key` of at least `bytes` (grown, never shrunk while it lives). */
  _buffer(key, bytes) {
    const size = Math.max(16, Math.ceil(bytes / 16) * 16);
    const b = this._buffers.get(key);
    if (b && b.size >= size) return b;
    b?.destroy();
    const n = this.device.createBuffer({ size, usage: STORAGE(), label: `filter-${key}` });
    this._buffers.set(key, n);
    return n;
  }

  /** A uniform buffer for pass `i` of a run, filled with a (8 numbers) and w (kernel weights). */
  _paramsBuffer(i, a, w = null) {
    let buf = this._params[i];
    if (!buf) {
      buf = this.device.createBuffer({ size: PARAMS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      this._params[i] = buf;
    }
    const data = new Float32Array(PARAMS_BYTES / 4);
    data.set(a.slice(0, 8));
    if (w) data.set(w, 8);
    this.device.queue.writeBuffer(buf, 0, data);
    return buf;
  }

  // ------------------------------------------------------------------------------------------- encoding

  /** Starts a command buffer; passes are added with this._dispatch until this._submit(). */
  _begin(label) {
    this.device.pushErrorScope("out-of-memory");
    this.device.pushErrorScope("validation");
    this._enc = this.device.createCommandEncoder({ label });
    this._pass = 0;
  }

  /**
   * One compute pass. entries: the bind group without the Params block (added for the passes that read it).
   * groups: workgroups [x, y?] (default: one invocation per texel of a w x h image, 16 x 16 per group).
   */
  _dispatch(name, entries, { w = 0, h = 0, a = zeros(), weights = null, groups = null } = {}) {
    const pipeline = this._pipeline(name);
    const all = [...entries];
    if (!NO_PARAMS.has(name)) all.push({ binding: 2, resource: { buffer: this._paramsBuffer(this._pass++, a, weights) } });
    const bg = this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: all });
    const cp = this._enc.beginComputePass({ label: `filter-${name}` });
    cp.setPipeline(pipeline);
    cp.setBindGroup(0, bg);
    if (groups) cp.dispatchWorkgroups(...groups);
    else cp.dispatchWorkgroups(Math.ceil(w / WG), Math.ceil(h / WG));
    cp.end();
  }

  _submit() {
    this.device.queue.submit([this._enc.finish()]);
    this._enc = null;
    this._busy.clear();
    const report = (e) => { if (e) { console.error("[filter] the GPU refused a filter pass:", e.message); this.onError?.(e.message); } };
    this.device.popErrorScope().then(report, () => {});
    this.device.popErrorScope().then(report, () => {});
  }

  // small helpers that add passes
  _io(src, dst) {
    return [{ binding: 0, resource: src.createView() }, { binding: 1, resource: dst.createView() }];
  }

  /** Separable Gaussian of src into dst (tmp: a scratch texture of the same size), w x h. */
  _blur(src, tmp, dst, sigma, w, h) {
    const k = gaussianKernel(sigma, MAX_KERNEL_RADIUS);
    const weights = Float32Array.from(k);
    this._dispatch("conv1d", this._io(src, tmp), { w, h, a: [k.length - 1, 0, 0, 0, 0, 0, 0, 0], weights });
    this._dispatch("conv1d", this._io(tmp, dst), { w, h, a: [k.length - 1, 1, 0, 0, 0, 0, 0, 0], weights });
  }

  /**
   * A large blur (filter-kernels.js pyramidBlur): src halved k times while sigma / 2^k > maxSigma, blurred there.
   * Returns { tex, scale (2^k), owned } (owned: a pool texture the caller releases).
   */
  _pyramidBlur(src, sigma, maxSigma, slot) {
    const [W, H] = this._size;
    const k = pyramidLevels(sigma, maxSigma);
    if (k === 0) {
      const tmp = this._take(), out = this._take();
      this._blur(src, tmp, out, sigma, W, H);
      this._release(tmp);
      return { tex: out, scale: 1, owned: true };
    }
    let lvl = src, w = W, h = H;
    for (let i = 0; i < k; i++) {
      const nw = Math.ceil(w / 2), nh = Math.ceil(h / 2);
      const t = this._level(`${slot}-${i}`, nw, nh);
      this._dispatch("down", this._io(lvl, t), { w: nw, h: nh });
      lvl = t; w = nw; h = nh;
    }
    const tmp = this._level(`${slot}-tmp`, w, h), out = this._level(`${slot}-blur`, w, h);
    this._blur(lvl, tmp, out, sigma / 2 ** k, w, h);
    return { tex: out, scale: 2 ** k, owned: false, w, h };
  }

  /** Box means of (v - shift, (v - shift)^2) over the (2r + 1)^2 window, into a rg32float pool texture. */
  _boxPair(src, r, shift) {
    const [W, H] = this._size;
    const packed = this._take("rg32float"), tmp = this._take("rg32float"), out = this._take("rg32float");
    this._dispatch("pack", this._io(src, packed), { w: W, h: H, a: [shift, 0, 0, 0, 0, 0, 0, 0] });
    this._boxRG(packed, tmp, out, r);
    this._release(packed, tmp);
    return out;
  }

  _boxRG(src, tmp, dst, r) {
    const [W, H] = this._size;
    this._dispatch("box", this._io(src, tmp), { a: [r, 0, 0, 0, 0, 0, 0, 0], groups: [Math.ceil(H / PER_LINE)] });
    this._dispatch("box", this._io(tmp, dst), { a: [r, 1, 0, 0, 0, 0, 0, 0], groups: [Math.ceil(W / PER_LINE)] });
  }

  /** The flatten rule with a background on a coarse level (scale 2^k): its mean into stats, then combine. */
  _flattenCombine(cur, background, scale, mode) {
    const [W, H] = this._size;
    this._dispatch("mean", [{ binding: 0, resource: background.createView() }, { binding: 1, resource: { buffer: this._stats } }], { groups: [1] });
    const out = this._take();
    this._dispatch("combine", [...this._io(cur, out), { binding: 3, resource: background.createView() }, { binding: 4, resource: { buffer: this._stats } }],
      { w: W, h: H, a: [scale, 0, 0, mode === "divide" ? 2 : 1, 0, 0, 0, 0] });
    return out;
  }

  /** Ring suppression (mode 0) or destripe (1 columns, 2 rows): the profile, its robust fit, the correction. */
  _profileFilter(cur, mode, { strength, width, cx = 0, cy = 0 }) {
    const [W, H] = this._size;
    const n = mode === 0 ? ringMaxRadius(W, H, cx, cy) + 1 : mode === 1 ? W : H;
    const prof = this._buffer("prof", n * 8), fitA = this._buffer("fitA", n * 4), fitB = this._buffer("fitB", n * 4);
    this._dispatch("profile", [{ binding: 0, resource: cur.createView() }, { binding: 1, resource: { buffer: prof, size: n * 8 } }],
      { a: [mode, cx, cy, 0, 0, 0, 0, 0], groups: [n] });
    const half = Math.max(1, (width - 1) / 2), sigma = Math.max(width / 6, 0.5);
    let prev = fitB, fit = fitA;
    for (let pass = 0; pass < PROFILE_PASSES; pass++) {
      if (pass > 0) {
        this._dispatch("profile-mad", [{ binding: 0, resource: { buffer: prof, size: n * 8 } }, { binding: 1, resource: { buffer: prev, size: n * 4 } },
          { binding: 2, resource: { buffer: this._stats } }], { groups: [1] });
      }
      this._dispatch("profile-fit", [
        { binding: 0, resource: { buffer: prof, size: n * 8 } }, { binding: 1, resource: { buffer: prev, size: n * 4 } },
        { binding: 3, resource: { buffer: this._stats } }, { binding: 4, resource: { buffer: fit, size: n * 4 } },
      ], { a: [n, half, sigma, pass > 0 ? 1 : 0, 0, 0, 0, 0], groups: [Math.ceil(n / PER_LINE)] });
      [prev, fit] = [fit, prev];
    }
    const out = this._take();
    this._dispatch("profile-apply", [...this._io(cur, out), { binding: 3, resource: { buffer: prof, size: n * 8 } }, { binding: 4, resource: { buffer: prev, size: n * 4 } }],
      { w: W, h: H, a: [mode, strength, cx, cy, n - 1, 0, 0, 0] });
    return out;
  }

  /** Erosion or dilation of `src` (w x h, a level texture) with the octagon of radius R, into a level texture. */
  _octagon(src, w, h, R, isMax, slot) {
    const { a, b } = octagonSegments(R);
    const stride = Math.max(w, h) + 2 * Math.max(a, b, 0);
    const g = this._buffer("line", (w + h) * stride * 4);
    let cur = src, flip = 0;
    [[0, a], [1, a], [2, b], [3, b]].forEach(([dir, half]) => {
      if (half <= 0) return;
      const out = this._level(`${slot}-${flip}`, w, h);
      flip ^= 1;
      const lines = dir === 0 ? h : dir === 1 ? w : w + h - 1;
      this._dispatch("line", [...this._io(cur, out), { binding: 3, resource: { buffer: g } }],
        { a: [dir, half, isMax ? 1 : 0, stride, 0, 0, 0, 0], groups: [Math.ceil(lines / PER_LINE)] });
      cur = out;
    });
    return cur;
  }

  // ------------------------------------------------------------------------------------------------ stage 1

  /**
   * Runs the filter chain on `source` and keeps the output (this.chainOut). With no steps the output is the
   * source as float (the slab's texture itself, or a converted copy).
   * @param {{texture: GPUTexture, sample: "uint"|"sint"|"float", width: number, height: number}} source
   * @param {object[]} steps  filter-chain.js resolveChain
   * @returns {GPUTexture}
   */
  runChain(source, steps) {
    const { width: W, height: H } = source;
    this._setSize(W, H);
    this.chainOut = null; // (both are computed again: their textures may be reused, the queue keeps the order)
    this.result = null;
    this._begin("filter-chain");
    let cur;
    if (source.texture === this.slabTex && !steps.length) {
      cur = this.slabTex;
    } else if (source.texture === this.slabTex) {
      cur = this.slabTex; // (read only: the first step writes elsewhere)
    } else {
      cur = this._take();
      this._dispatch(`convert-${source.sample}`, this._io(source.texture, cur), { w: W, h: H });
    }
    const swap = (next) => { if (cur !== this.slabTex) this._release(cur); cur = next; };
    for (const s of steps) {
      if (s.id === "median") {
        const out = this._take();
        this._dispatch("median", this._io(cur, out), { w: W, h: H, a: [s.radius, 0, 0, 0, 0, 0, 0, 0] });
        swap(out);
      } else if (s.id === "sharpen") {
        const out = this._take();
        this._dispatch("sharpen", this._io(cur, out), { w: W, h: H, a: [s.strength, 0, 0, 0, 0, 0, 0, 0] });
        swap(out);
      } else if (s.id === "gaussian") {
        const tmp = this._take(), out = this._take();
        this._blur(cur, tmp, out, s.sigma, W, H);
        this._release(tmp);
        swap(out);
      } else if (s.id === "unsharp") {
        const tmp = this._take(), b = this._take();
        this._blur(cur, tmp, b, s.sigma, W, H);
        this._dispatch("combine", [...this._io(cur, tmp), { binding: 3, resource: b.createView() }, { binding: 4, resource: { buffer: this._stats } }],
          { w: W, h: H, a: [s.amount, s.threshold, 0, 0, 0, 0, 0, 0] });
        this._release(b);
        swap(tmp);
      } else if (s.id === "flatten") {
        const bg = this._pyramidBlur(cur, s.sigma, FLATTEN_SIGMA_MAX, "flat");
        const out = this._flattenCombine(cur, bg.tex, bg.scale, s.mode);
        if (bg.owned) this._release(bg.tex);
        swap(out);
      } else if (s.id === "rollingball") {
        const k = pyramidLevels(s.radius, BALL_RADIUS_MAX);
        let lvl = cur, w = W, h = H;
        for (let i = 0; i < k; i++) {
          const nw = Math.ceil(w / 2), nh = Math.ceil(h / 2);
          const t = this._level(`ball-${i}`, nw, nh);
          this._dispatch("down", this._io(lvl, t), { w: nw, h: nh });
          lvl = t; w = nw; h = nh;
        }
        if (k === 0) { // (the morphology works on level textures: copy the full-size image into one)
          const t = this._level("ball-full", W, H);
          this._dispatch("scale", this._io(cur, t), { w: W, h: H, a: [1, 0, 0, 0, 0, 0, 0, 0] });
          lvl = t;
        }
        const R = s.radius / 2 ** k;
        const eroded = this._octagon(lvl, w, h, R, false, "ball-e");
        const opened = this._octagon(eroded, w, h, R, true, "ball-d");
        swap(this._flattenCombine(cur, opened, 2 ** k, s.mode));
      } else if (s.id === "bilateral") {
        const out = this._take();
        this._dispatch("bilateral", this._io(cur, out),
          { w: W, h: H, a: [s.radius, 1 / (2 * s.sigmaSpace ** 2), 1 / (2 * s.sigmaRange ** 2), 0, 0, 0, 0, 0] });
        swap(out);
      } else if (s.id === "guided") {
        const means = this._boxPair(cur, s.radius, s.shift ?? 0);
        const ab = this._take("rg32float"), tmp = this._take("rg32float"), mab = this._take("rg32float");
        this._dispatch("guided-ab", this._io(means, ab), { w: W, h: H, a: [s.eps, 0, 0, 0, 0, 0, 0, 0] });
        this._boxRG(ab, tmp, mab, s.radius);
        const out = this._take();
        this._dispatch("guided-out", [...this._io(cur, out), { binding: 3, resource: mab.createView() }], { w: W, h: H, a: [s.shift ?? 0, 0, 0, 0, 0, 0, 0, 0] });
        this._release(means, ab, tmp, mab);
        swap(out);
      } else if (s.id === "clahe") {
        const { size, nx, ny } = claheGrid(W, H, s.tiles);
        const luts = this._buffer("clahe", nx * ny * 257 * 4);
        this._dispatch("clahe-hist", [{ binding: 0, resource: cur.createView() }, { binding: 1, resource: { buffer: luts } }],
          { a: [s.lo, s.hi, s.clip, size, nx, ny, 0, 0], groups: [nx, ny] });
        const out = this._take();
        this._dispatch("clahe-apply", [...this._io(cur, out), { binding: 3, resource: { buffer: luts } }], { w: W, h: H, a: [s.lo, s.hi, s.clip, size, nx, ny, 0, 0] });
        swap(out);
      } else if (s.id === "multiscale") {
        const L = [s.s1, s.s2, s.s3].map((sigma, i) => this._pyramidBlur(cur, sigma, MULTISCALE_SIGMA_MAX, `ms${i}`));
        const out = this._take();
        this._dispatch("multiscale", [...this._io(cur, out), ...L.map((l, i) => ({ binding: 3 + i, resource: l.tex.createView() }))],
          { w: W, h: H, a: [s.fine, s.medium, s.coarse, 0, L[0].scale, L[1].scale, L[2].scale, 0] });
        for (const l of L) if (l.owned) this._release(l.tex);
        swap(out);
      } else if (s.id === "ring") {
        swap(this._profileFilter(cur, 0, { strength: s.strength, width: s.smooth, cx: s.cx * W, cy: s.cy * H }));
      } else if (s.id === "destripe") {
        swap(this._profileFilter(cur, s.rows ? 2 : 1, { strength: s.strength, width: s.width }));
      } else if (s.id === "vancittert") {
        // x0 = v; x <- clamp(x + (v - G(x))) (v: the step's input, kept until the last iteration)
        let x = cur;
        for (let i = 0; i < s.iterations; i++) {
          const tmp = this._take(), b = this._take(), next = this._take();
          this._blur(x, tmp, b, s.sigma, W, H);
          this._dispatch("vc-step", [...this._io(x, next), { binding: 3, resource: cur.createView() }, { binding: 4, resource: b.createView() }],
            { w: W, h: H, a: [s.lo, s.hi, 0, 0, 0, 0, 0, 0] });
          this._release(tmp, b);
          if (x !== cur) this._release(x);
          x = next;
        }
        swap(x);
      } else if (s.id === "cached") {
        // a heavy filter's result over the live image, inside its core (filter-view.js)
        const out = this._take();
        this._dispatch("composite", [...this._io(cur, out), { binding: 3, resource: s.texture.createView() }],
          { w: W, h: H, a: [s.ox, s.oy, 0, 0, s.core.x0, s.core.y0, s.core.x1, s.core.y1] });
        swap(out);
      } else {
        throw new Error(`Unknown filter ${s.id}`);
      }
    }
    this._submit();
    this.chainOut = cur;
    this.result = cur;
    this.runs++;
    this.lastSteps = steps.length;
    return cur;
  }

  /**
   * The analysis pass on the chain's output (this.chainOut), into this.result; null clears it (the result is the
   * chain's output). Runs alone when only the window changed.
   */
  runAnalysis(a) {
    const src = this.chainOut;
    if (!src) return null;
    if (!a) { this.result = src; return src; }
    const [W, H] = this._size;
    this.result = null; // (computed again; the chain's output stays pinned)
    this._begin("filter-analysis");
    if (a.id === "canny" || a.id === "orientation" || a.id === "ridge-cached") return this._analysis2(src, a);
    let auxA = src, auxB = src, owned = [], scaleA = 1, scaleB = 1, mode = 0;
    if (a.id === "edges" || a.id === "log") {
      mode = a.id === "edges" ? 0 : 1;
      if (a.sigma >= EDGE_MIN_SIGMA) {
        const tmp = this._take(), out = this._take();
        this._blur(src, tmp, out, a.sigma, W, H);
        this._release(tmp);
        auxA = out; owned.push(out);
      }
    } else if (a.id === "variance") {
      mode = 2;
      auxA = this._boxPair(src, a.radius, a.center);
      owned.push(auxA);
    } else {
      mode = 3;
      const s = this._pyramidBlur(src, a.small, DOG_SIGMA_MAX, "dogA"), l = this._pyramidBlur(src, a.large, DOG_SIGMA_MAX, "dogB");
      auxA = s.tex; scaleA = s.scale; auxB = l.tex; scaleB = l.scale;
      if (s.owned) owned.push(s.tex);
      if (l.owned) owned.push(l.tex);
    }
    const out = this._take();
    this._dispatch("analysis", [...this._io(src, out), { binding: 3, resource: auxA.createView() }, { binding: 4, resource: auxB.createView() }],
      { w: W, h: H, a: [mode, a.gain, a.center, a.width, a.blend, a.sigma ? a.sigma * a.sigma : 0, scaleA, scaleB] });
    this._release(...owned);
    this._submit();
    this.result = out;
    this.analysisRuns++;
    return out;
  }

  /**
   * The analysis views of patch 3 (inside runAnalysis's command buffer): Canny (thinned, thresholded edges),
   * Orientation (hue and coherence into this.orientTex for the display; the picture itself is the chain's output)
   * and the cached Ridge result.
   */
  _analysis2(src, a) {
    const [W, H] = this._size;
    const owned = [];
    let out = null;
    if (a.id === "canny") {
      let S = src;
      if (a.sigma >= CANNY_MIN_SIGMA) {
        const tmp = this._take();
        S = this._take();
        this._blur(src, tmp, S, a.sigma, W, H);
        this._release(tmp);
        owned.push(S);
      }
      const grad = this._take("rg32float");
      this._dispatch("canny-grad", this._io(S, grad), { w: W, h: H });
      let state = this._take(), next = this._take();
      this._dispatch("canny-nms", this._io(grad, state), { w: W, h: H, a: [a.low, a.high, 0, 0, 0, 0, 0, 0] });
      for (let i = 0; i < CANNY_PASSES; i++) {
        this._dispatch("canny-hyst", this._io(state, next), { w: W, h: H });
        [state, next] = [next, state];
      }
      out = this._take();
      this._dispatch("analysis2", [...this._io(src, out), { binding: 3, resource: state.createView() }],
        { w: W, h: H, a: [4, a.gain ?? 1, a.center, a.width, a.blend, 0, 0, 0] });
      owned.push(grad, state, next);
    } else if (a.id === "orientation") {
      const j = [this._take(), this._take(), this._take()];
      this._dispatch("orient-tensor", [{ binding: 0, resource: src.createView() }, { binding: 1, resource: j[0].createView() }, { binding: 3, resource: j[1].createView() }, { binding: 4, resource: j[2].createView() }], { w: W, h: H });
      const blurred = j.map((t) => {
        const tmp = this._take(), b = this._take();
        this._blur(t, tmp, b, a.sigma, W, H);
        this._release(tmp);
        return b;
      });
      const hs = this._level("orient", W, H, "rg32float");
      this._dispatch("orient-hs", [...this._io(blurred[0], hs), { binding: 3, resource: blurred[1].createView() }, { binding: 4, resource: blurred[2].createView() }], { w: W, h: H });
      owned.push(...j, ...blurred);
      this.orientTex = hs;
      out = src; // (the colours are made by the display from orientTex; the values stay the chain's)
    } else {
      out = this._take();
      this._dispatch("analysis2", [...this._io(src, out), { binding: 3, resource: a.texture.createView() }],
        { w: W, h: H, a: [5, a.gain ?? 1, a.center, a.width, a.blend, 0, 0, 0], weights: Float32Array.of(a.ox, a.oy, 0, 0, a.core.x0, a.core.y0, a.core.x1, a.core.y1) });
    }
    this._release(...owned);
    this._submit();
    this.result = out;
    this.analysisRuns++;
    return out;
  }

  /** Stage 1 in one call (the self-test, the export): the chain, then the analysis. */
  run(source, steps, analysis = null) {
    this.runChain(source, steps);
    return this.runAnalysis(analysis);
  }

  // ------------------------------------------------------------------------------------------------ the slab

  /**
   * Starts a slab of `count` planes of width x height: "average" | "max" | "min" add each plane into two ping-pong
   * float accumulators (a plane texture can go as soon as it is added); "median" keeps every plane as a layer.
   */
  slabBegin(width, height, mode, count) {
    this.slabAbort();
    const usage = TEX_USAGE();
    const mk = (label, layers = 1) => this.device.createTexture({ size: [width, height, layers], format: "r32float", usage, label });
    this._slab = mode === "median"
      ? { mode, count, n: 0, width, height, layers: mk("filter-slab-layers", Math.max(2, count)) }
      : { mode, count, n: 0, width, height, acc: [mk("filter-slab-a"), mk("filter-slab-b")], cur: -1 };
  }

  /** Adds a plane (a texture of the data's own type, `sample` its kind) to the slab being built. */
  slabAdd(texture, sample) {
    const sl = this._slab;
    if (!sl) return;
    this._begin("filter-slab-add");
    if (sl.mode === "median") {
      this._dispatch(`slab-layer-${sample}`, [{ binding: 0, resource: texture.createView() }, { binding: 1, resource: sl.layers.createView({ dimension: "2d-array" }) }],
        { w: sl.width, h: sl.height, a: [sl.n, 0, 0, 0, 0, 0, 0, 0] });
    } else {
      const from = sl.cur < 0 ? sl.acc[1] : sl.acc[sl.cur];
      const to = sl.acc[sl.cur < 0 ? 0 : 1 - sl.cur];
      this._dispatch(`slab-acc-${sample}`, [{ binding: 0, resource: texture.createView() }, { binding: 1, resource: to.createView() }, { binding: 3, resource: from.createView() }],
        { w: sl.width, h: sl.height, a: [{ average: 0, max: 1, min: 2 }[sl.mode], sl.cur < 0 ? 1 : 0, 0, 0, 0, 0, 0, 0] });
      sl.cur = sl.acc.indexOf(to);
    }
    this._submit();
    sl.n++;
  }

  /** Finishes the slab: its result becomes this.slabTex (the previous one goes); the working textures go too. */
  slabFinish() {
    const sl = this._slab;
    if (!sl || !sl.n) return null;
    const out = this.device.createTexture({ size: [sl.width, sl.height], format: "r32float", usage: TEX_USAGE(), label: "filter-slab" });
    this._begin("filter-slab-finish");
    if (sl.mode === "median") {
      this._dispatch("slab-median", [{ binding: 0, resource: sl.layers.createView({ dimension: "2d-array" }) }, { binding: 1, resource: out.createView() }],
        { w: sl.width, h: sl.height, a: [sl.n, 0, 0, 0, 0, 0, 0, 0] });
    } else {
      this._dispatch("scale", this._io(sl.acc[sl.cur], out), { w: sl.width, h: sl.height, a: [sl.mode === "average" ? 1 / sl.n : 1, 0, 0, 0, 0, 0, 0, 0] });
    }
    this._submit();
    this._slab = null;
    for (const t of [sl.layers, ...(sl.acc ?? [])]) t?.destroy(); // (after the submit: the GPU finishes with them first)
    if (this.chainOut === this.slabTex) this.chainOut = null;
    if (this.result === this.slabTex) this.result = null;
    this.slabTex?.destroy();
    this.slabTex = out;
    return out;
  }

  /** Drops the slab being built (its working textures); the finished slab stays. */
  slabAbort() {
    const sl = this._slab;
    this._slab = null;
    for (const t of [sl?.layers, ...(sl?.acc ?? [])]) t?.destroy();
  }

  /** Drops the finished slab (the chain then starts from the single slice again). */
  freeSlab() {
    this.slabAbort();
    if (this.chainOut === this.slabTex) this.chainOut = null;
    if (this.result === this.slabTex) this.result = null;
    this.slabTex?.destroy();
    this.slabTex = null;
  }

  // --------------------------------------------------------------------------------------------- the rest

  /** Reads a single-channel float texture back (the self-test, the export). */
  /** Reads an rg32float texture back (the orientation colouring): [r0, g0, r1, g1, ...]. */
  async readRG(texture, width, height) {
    const bytesPerRow = Math.ceil((width * 8) / 256) * 256;
    const buf = this.device.createBuffer({ size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    try {
      const enc = this.device.createCommandEncoder();
      enc.copyTextureToBuffer({ texture }, { buffer: buf, bytesPerRow }, [width, height]);
      this.device.queue.submit([enc.finish()]);
      await buf.mapAsync(GPUMapMode.READ);
      const src = new Float32Array(buf.getMappedRange());
      const out = new Float32Array(width * height * 2);
      for (let y = 0; y < height; y++) out.set(src.subarray((y * bytesPerRow) / 4, (y * bytesPerRow) / 4 + 2 * width), y * width * 2);
      buf.unmap();
      return out;
    } finally {
      buf.destroy();
    }
  }

  async read(texture, width, height) {
    const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
    const buf = this.device.createBuffer({ size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    try {
      const enc = this.device.createCommandEncoder();
      enc.copyTextureToBuffer({ texture }, { buffer: buf, bytesPerRow }, [width, height]);
      this.device.queue.submit([enc.finish()]);
      await buf.mapAsync(GPUMapMode.READ);
      const src = new Float32Array(buf.getMappedRange());
      const out = new Float32Array(width * height);
      for (let y = 0; y < height; y++) out.set(src.subarray((y * bytesPerRow) / 4, (y * bytesPerRow) / 4 + width), y * width);
      buf.unmap();
      return out;
    } finally {
      buf.destroy();
    }
  }

  /** What it holds: textures and their bytes, runs (for the debug panel). */
  stats() {
    const sl = this._slab;
    const texs = [...this._pool, ...this._rgPool, ...this._levels.values(), this.slabTex, sl?.layers, ...(sl?.acc ?? [])].filter(Boolean);
    const bytes = texs.reduce((s, t) => s + t.width * t.height * (t.depthOrArrayLayers || 1) * (t.format === "rg32float" ? 8 : 4), 0)
      + [...this._buffers.values()].reduce((s, b) => s + b.size, 0);
    return { runs: this.runs, analysisRuns: this.analysisRuns, textures: texs.length, textureMB: +(bytes / 1e6).toFixed(1), lastSteps: this.lastSteps };
  }

  _freeScratch() {
    for (const t of [...this._pool, ...this._rgPool, ...this._levels.values()]) if (t !== this.slabTex) t.destroy();
    this._pool = [];
    this._rgPool = [];
    this._levels.clear();
    this._busy.clear();
    this.orientTex = null;
    if (this.chainOut !== this.slabTex) this.chainOut = null;
    if (this.result !== this.slabTex) this.result = null;
  }

  /** Gives the scratch textures back (an empty chain needs none); the slab stays (see freeSlab). */
  freeTextures() {
    this._freeScratch();
    for (const b of this._buffers.values()) b.destroy();
    this._buffers.clear();
    this._size = null;
    this.chainOut = null;
    this.result = null;
  }

  dispose() {
    this.freeTextures();
    this.freeSlab();
    for (const b of this._params) b.destroy();
    this._params = [];
    this._stats.destroy();
    this._pipelines.clear();
  }
}

// ------------------------------------------------------------------------------------------------ self-test

/** A deterministic synthetic 16-bit plane: a ramp, a bright bar, a dark disc, noise and a few hot / dead pixels. */
export function syntheticPlane(width = 128, height = 128, seed = 12345) {
  const data = new Uint16Array(width * height);
  let s = seed >>> 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      let v = 8000 + 60 * x + 25 * y + ((s / 2 ** 32) - 0.5) * 1200;
      if (x >= 40 && x < 46) v += 9000;
      if ((x - 90) ** 2 + (y - 70) ** 2 < 15 ** 2) v -= 5000;
      const r = Math.hypot(x + 0.5 - 64, y + 0.5 - 64);
      if (Math.abs(r - 30) < 1) v += 700; // (a ring, for ring suppression)
      data[y * width + x] = Math.max(0, Math.min(65535, Math.round(v)));
    }
  }
  for (const [x, y, v] of [[10, 10, 65535], [100, 20, 0], [64, 100, 65535], [30, 90, 0]]) data[y * width + x] = v;
  return data;
}

/**
 * Runs every filter on the GPU for syntheticPlane() and compares it with the CPU reference (filter-kernels.js).
 * @param {GPUDevice} device
 * @returns {Promise<{name: string, maxAbs: number, maxRel: number}[]>}  maxRel: maxAbs over the data's range
 */
export async function runSelfTest(device) {
  const W = 128, H = 128;
  const data = syntheticPlane(W, H);
  let lo = Infinity, hi = -Infinity;
  for (const v of data) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
  const upload = (d) => {
    const t = device.createTexture({ size: [W, H], format: "r16uint", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    device.queue.writeTexture({ texture: t }, d, { bytesPerRow: W * 2, rowsPerImage: H }, [W, H]);
    return t;
  };
  const src = upload(data);
  const range = percentileWindow(data, "uint16", 0.5, 99.5);
  const win = { center: (lo + hi) / 2, width: hi - lo };
  const pr = { lo: range.center - range.width / 2, hi: range.center + range.width / 2 };
  const A = (a) => ({ blend: 1, gain: 1, center: win.center, width: win.width, ...a });
  const cases = [
    ["convert only (no filter)", []],
    ["median 3x3", [{ id: "median", radius: 1 }]],
    ["median 5x5", [{ id: "median", radius: 2 }]],
    ["median 7x7", [{ id: "median", radius: 3 }]],
    ["gaussian sigma 1", [{ id: "gaussian", sigma: 1 }]],
    ["gaussian sigma 5", [{ id: "gaussian", sigma: 5 }]],
    ["sharpen 0.5", [{ id: "sharpen", strength: 0.5 }]],
    ["unsharp 1 / 1.5", [{ id: "unsharp", amount: 1, sigma: 1.5, threshold: 0 }]],
    ["unsharp threshold 300", [{ id: "unsharp", amount: 2, sigma: 1.5, threshold: 300 }]],
    ["flatten subtract 100", [{ id: "flatten", sigma: 100, mode: "subtract" }]],
    ["flatten divide 20", [{ id: "flatten", sigma: 20, mode: "divide" }]],
    ["flatten subtract 6 (no pyramid)", [{ id: "flatten", sigma: 6, mode: "subtract" }]],
    ["rolling ball 10", [{ id: "rollingball", radius: 10, mode: "subtract" }]],
    ["rolling ball 40 divide (pyramid)", [{ id: "rollingball", radius: 40, mode: "divide" }]],
    ["bilateral r3", [{ id: "bilateral", radius: 3, sigmaSpace: 1.5, sigmaRange: 1500 }]],
    ["guided r4", [{ id: "guided", radius: 4, eps: 1000 ** 2, shift: win.center }]],
    ["clahe medium", [{ id: "clahe", clip: 2, tiles: 8, lo: pr.lo, hi: pr.hi }]],
    ["multi-scale 0.5 / 2 / 1", [{ id: "multiscale", fine: 0.5, medium: 2, coarse: 1, s1: 1, s2: 3, s3: 8 }]],
    ["ring suppression", [{ id: "ring", strength: 1, smooth: 31, cx: 0.5, cy: 0.5 }]],
    ["destripe columns", [{ id: "destripe", rows: false, width: 51, strength: 1 }]],
    ["destripe rows", [{ id: "destripe", rows: true, width: 21, strength: 1 }]],
    ["chain median 3 > gaussian 1 > unsharp", [{ id: "median", radius: 1 }, { id: "gaussian", sigma: 1 }, { id: "unsharp", amount: 1, sigma: 1.5, threshold: 0 }]],
    ["analysis edges", [], A({ id: "edges", sigma: 1 })],
    ["analysis LoG", [], A({ id: "log", sigma: 1.5 })],
    ["analysis variance", [], A({ id: "variance", radius: 3 })],
    ["analysis DoG (blend 0.5)", [], A({ id: "dog", small: 1, large: 12, blend: 0.5 })],
    ["van Cittert sigma 1.5, 5 iterations", [{ id: "vancittert", sigma: 1.5, iterations: 5, lo, hi }]],
  ];
  const pipe = new FilterPipeline(device);
  const out = [];
  const compare = (name, gpu, cpu) => {
    let maxAbs = 0;
    for (let i = 0; i < gpu.length; i++) maxAbs = Math.max(maxAbs, Math.abs(gpu[i] - cpu[i]));
    out.push({ name, maxAbs, maxRel: maxAbs / (hi - lo) });
  };
  const planes = [syntheticPlane(W, H, 1), syntheticPlane(W, H, 2), syntheticPlane(W, H, 3)];
  const planeTex = planes.map(upload);
  try {
    for (const [name, steps, analysis] of cases) {
      const tex = pipe.run({ texture: src, sample: "uint", width: W, height: H }, steps, analysis ?? null);
      const gpu = await pipe.read(tex, W, H);
      let cpu = steps[0]?.id === "vancittert" ? vanCittertRef(Float64Array.from(data), W, H, steps[0]) : applyStepsRef(data, W, H, steps);
      if (analysis) cpu = analysisRef(cpu, W, H, analysis);
      compare(name, gpu, cpu);
    }
    // Canny: a yes / no per pixel, so a gradient right at a threshold may go either way in float32; the share of
    // pixels that differ is reported (ok under 0.1 %)
    {
      const p99 = gradientP99(data, W, H);
      const a = A({ id: "canny", sigma: 1.2, low: 0.1 * p99, high: 0.25 * p99 });
      const gpu = await pipe.read(pipe.run({ texture: src, sample: "uint", width: W, height: H }, [], a), W, H);
      const e = cannyRef(Float64Array.from(data), W, H, a);
      let diff = 0;
      for (let i = 0; i < e.length; i++) if ((gpu[i] > win.center) !== (e[i] === 1)) diff++;
      out.push({ name: "analysis Canny (share differing)", maxAbs: diff / e.length, maxRel: diff / e.length < 1e-3 ? 0 : 1 });
    }
    // Orientation: hue (a direction, compared around the circle and weighted by the coherence, since the hue of a
    // pixel without a direction means nothing) and coherence, both 0..1
    {
      pipe.run({ texture: src, sample: "uint", width: W, height: H }, [], A({ id: "orientation", sigma: 3 }));
      const rg = await pipe.readRG(pipe.orientTex, W, H);
      const ref = orientationRef(Float64Array.from(data), W, H, { sigma: 3 });
      let hueErr = 0, cohErr = 0;
      for (let i = 0; i < W * H; i++) {
        const d = Math.abs(rg[2 * i] - ref.hue[i]);
        hueErr = Math.max(hueErr, ref.coherence[i] * Math.min(d, 1 - d));
        cohErr = Math.max(cohErr, Math.abs(rg[2 * i + 1] - ref.coherence[i]));
      }
      out.push({ name: "orientation hue (x coherence)", maxAbs: hueErr, maxRel: hueErr });
      out.push({ name: "orientation coherence", maxAbs: cohErr, maxRel: cohErr });
    }
    for (const mode of ["average", "max", "min", "median"]) {
      pipe.slabBegin(W, H, mode, planes.length);
      for (const t of planeTex) pipe.slabAdd(t, "uint");
      const tex = pipe.slabFinish();
      compare(`slab ${mode} of 3`, await pipe.read(tex, W, H), slabCombineRef(planes, mode));
    }
  } finally {
    pipe.dispose();
    src.destroy();
    for (const t of planeTex) t.destroy();
  }
  return out;
}
