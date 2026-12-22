// WebGPU renderer for slice panes: one 2D integer/float texture per pane,
// exact window/level in the shader, bilinear when magnified, box filter when
// zoomed out. Values are read with textureLoad, so no sampler and no special
// GPU feature are needed: r8/r16 uint/sint and r32float all work everywhere.

import { tr } from "../i18n.js";
import { textureFormatFor, minifyTaps } from "./geometry.js";
import { TF_SIZE, buildLutTable, presetStops } from "./transfer-function.js";
import { EQUALISE_SIZE } from "./filter-kernels.js";

const WGSL = (sampleType, toF32) => /* wgsl */ `
struct U {
  a: vec4f,  // target size (px), plane point at the centre (voxels)
  b: vec4f,  // pixels per voxel (u, v), flip (u, v)
  c: vec4f,  // plane extent in voxels (u, v), window centre, window width
  d: vec4f,  // taps per pixel side, stride of the texture, invert (0/1), background
  e: vec4f,  // colour lookup table: enabled (0/1), number of entries, gamma
  f: vec4f,  // display effects: interpolation (0 nearest, 1 bilinear, 2 bicubic), clipping tint (0/1), contour levels (0 = off), relief strength (0 = off)
  g: vec4f,  // relief: the direction the light travels on screen (x, y; y down), voxels per texel; orientation colouring (0 = off, else its saturation)
  h: vec4f,  // tone curve (0 off, 1 sigmoid, 2 log, 3 square root), its contrast and midpoint; equalise strength (0 = off)
  i: vec4f,  // segmentation preview: on (0/1), lower and upper threshold (data units), opacity of the tint
  j: vec4f,  // segmentation preview: tint colour (rgb), outline (0/1): a line where the mesh's surface will be
};
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(1) var plane: texture_2d<${sampleType}>;
@group(0) @binding(2) var lut: texture_2d<f32>;   // transfer function: N x 2; row 0 colours (indexed by the colour-scale position), row 1 opacity (red; indexed by the windowed value)
@group(0) @binding(3) var eqCurve: texture_2d<f32>; // the equalise curve: 256 x 1 samples over the windowed value (r32float)
@group(0) @binding(4) var orient: texture_2d<f32>;  // orientation colouring: (hue, coherence) per texel of the plane (rg32float)

fn hsv(h: f32, s: f32, v: f32) -> vec3f {
  let k = (vec3f(5.0, 3.0, 1.0) + h * 6.0) % vec3f(6.0);
  return v - v * s * clamp(min(k, vec3f(4.0) - k), vec3f(0.0), vec3f(1.0));
}


fn texel(p: vec2i) -> f32 {
  let dims = vec2i(textureDimensions(plane));
  let q = clamp(p, vec2i(0), dims - vec2i(1));
  let t = textureLoad(plane, q, 0).r;
  return ${toF32};
}

// continuous texture coordinate (texel i covers [i, i + 1)) -> value
fn bilinear(p: vec2f) -> f32 {
  let f = p - vec2f(0.5);
  let i = vec2i(floor(f));
  let t = f - floor(f);
  let a = texel(i);
  let b = texel(i + vec2i(1, 0));
  let c = texel(i + vec2i(0, 1));
  let d = texel(i + vec2i(1, 1));
  return mix(mix(a, b, t.x), mix(c, d, t.x), t.y);
}

// Catmull-Rom weights of the texels at offsets -1, 0, 1, 2 for a fraction t between texel 0 and texel 1
fn catmullRom(t: f32) -> vec4f {
  let t2 = t * t;
  let t3 = t2 * t;
  return vec4f(-0.5 * t3 + t2 - 0.5 * t, 1.5 * t3 - 2.5 * t2 + 1.0, -1.5 * t3 + 2.0 * t2 + 0.5 * t, 0.5 * t3 - 0.5 * t2);
}

// bicubic (Catmull-Rom, 16 texels): sharper than bilinear when magnified; it can overshoot at edges, as any
// sharpening interpolation does (the window clamps the result)
fn bicubic(p: vec2f) -> f32 {
  let f = p - vec2f(0.5);
  let i = vec2i(floor(f));
  let t = f - floor(f);
  let wx = catmullRom(t.x);
  let wy = catmullRom(t.y);
  var acc = 0.0;
  for (var j = 0; j < 4; j++) {
    var row = 0.0;
    for (var k = 0; k < 4; k++) {
      row += wx[k] * texel(i + vec2i(k - 1, j - 1));
    }
    acc += wy[j] * row;
  }
  return acc;
}

// the tone curve on a windowed value (filter-kernels.js toneCurve is its CPU mirror)
fn toneCurve(x: f32, mode: i32, contrast: f32, mid: f32) -> f32 {
  if (mode == 2) { return log(1.0 + 99.0 * x) / log(100.0); }
  if (mode == 3) { return sqrt(max(x, 0.0)); }
  if (mode != 1) { return x; }
  let a = 12.0 * abs(contrast);
  let s0 = 1.0 / (1.0 + exp(a * mid));
  let s1 = 1.0 / (1.0 + exp(-a * (1.0 - mid)));
  if (contrast > 0.0) {
    return (1.0 / (1.0 + exp(-a * (x - mid))) - s0) / (s1 - s0);
  }
  let y = s0 + x * (s1 - s0);
  return clamp(mid - log(1.0 / y - 1.0) / a, 0.0, 1.0);
}

// the equalise curve at x (0..1), linear between its samples
fn equalised(x: f32) -> f32 {
  let n = f32(textureDimensions(eqCurve).x);
  let f = clamp(x, 0.0, 1.0) * (n - 1.0);
  let i = min(i32(floor(f)), i32(n) - 2);
  let a = textureLoad(eqCurve, vec2i(i, 0), 0).r;
  let b = textureLoad(eqCurve, vec2i(i + 1, 0), 0).r;
  return a + (f - f32(i)) * (b - a);
}

// the windowed value of one texel (0..1), for the relief's gradient
fn windowed(p: vec2i) -> f32 {
  return clamp((texel(p) - (u.c.z - u.c.w * 0.5)) / u.c.w, 0.0, 1.0);
}

@vertex
fn vs(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  var p = array<vec2f, 3>(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  return vec4f(p[i], 0.0, 1.0);
}

@fragment
fn fs(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let size = u.a.xy;
  let centre = u.a.zw;
  let ppv = u.b.xy;
  let flip = u.b.zw;
  let extent = u.c.xy;
  let bg = u.d.w;

  let p = centre + flip * (pos.xy - size * 0.5) / ppv;       // plane coordinates, voxels
  // (no early return here: fwidth below must be reached by every fragment of a quad; texel() clamps, so the
  // value of a fragment outside the plane is computed harmlessly and then thrown away)
  let outside = p.x < 0.0 || p.y < 0.0 || p.x >= extent.x || p.y >= extent.y;

  let stride = u.d.y;
  let taps = i32(u.d.x);
  let tc = (p - vec2f(0.5)) / stride + vec2f(0.5);          // texture coordinate: texel i holds voxel i * stride
  var v = 0.0;
  if (taps <= 1) {
    let mode = i32(u.f.x + 0.5);
    if (mode == 0) {
      v = texel(vec2i(floor(tc)));
    } else if (mode == 2) {
      v = bicubic(tc);
    } else {
      v = bilinear(tc);
    }
  } else {
    var acc = 0.0;
    for (var j = 0; j < taps; j++) {
      for (var i = 0; i < taps; i++) {
        let o = (vec2f(f32(i), f32(j)) + vec2f(0.5)) / f32(taps) - vec2f(0.5);
        let q = p + flip * o / ppv;
        acc += texel(vec2i(floor((q - vec2f(0.5)) / stride + vec2f(0.5))));
      }
    }
    v = acc / f32(taps * taps);
  }

  let lo = u.c.z - u.c.w * 0.5;
  let g0 = clamp((v - lo) / u.c.w, 0.0, 1.0);   // the windowed value
  let levels = u.f.z;
  let cx = g0 * levels;                          // iso-contours: lines where this crosses a whole number
  let fw = fwidth(cx);                           // (how fast it changes per screen pixel: the lines stay ~1 px wide)
  // segmentation preview: the field the server's marching cubes uses, min(v - lo, hi - v): > 0 inside the range; its
  // zero line is where the surface of the mesh will be
  let segF = min(v - u.i.y, u.i.z - v);
  let segW = fwidth(segF);
  if (outside) {
    return vec4f(bg, bg, bg, 1.0);
  }

  // the curves of the display effects (equalise, then the tone curve) reshape the windowed value before gamma
  var gc = g0;
  if (u.h.w > 0.0) { gc = gc + u.h.w * (equalised(gc) - gc); }
  gc = toneCurve(gc, i32(u.h.x + 0.5), u.h.y, u.h.z);
  var g = pow(gc, 1.0 / max(u.e.z, 1e-3));      // gamma: > 1 brightens the mid-tones (opacity keeps following g0)
  if (u.f.w > 0.0) {
    // relief: central differences of the windowed value, per voxel (one window width per voxel is a strong
    // slope), turned into screen directions and lit along the light's direction
    let t = vec2i(floor(tc));
    let dx = (windowed(t + vec2i(1, 0)) - windowed(t - vec2i(1, 0))) * 0.5 / u.g.z;
    let dy = (windowed(t + vec2i(0, 1)) - windowed(t - vec2i(0, 1))) * 0.5 / u.g.z;
    g = clamp(g + u.f.w * dot(vec2f(flip.x * dx, flip.y * dy), u.g.xy), 0.0, 1.0);
  }
  if (u.d.z > 0.5) { g = 1.0 - g; }
  var rgb = vec3f(g, g, g);
  if (u.g.w > 0.0) {
    // orientation colouring: hue = direction, saturation = coherence, value = the windowed value (gamma and invert
    // act on it); the colour table is not used
    let od = vec2i(textureDimensions(orient)) - vec2i(1);
    let hs = textureLoad(orient, clamp(vec2i(floor(tc)), vec2i(0), od), 0).rg;
    rgb = hsv(hs.x, hs.y * u.g.w, g);
  } else if (u.e.x > 0.5) {
    let n = u.e.y;
    let f = g * (n - 1.0);
    let i0 = i32(floor(f));
    let i1 = min(i0 + 1, i32(n) - 1);
    let c0 = textureLoad(lut, vec2i(i0, 0), 0).rgb;
    let c1 = textureLoad(lut, vec2i(i1, 0), 0).rgb;
    // opacity follows the data value, not the (possibly inverted) colour scale
    let fa = g0 * (n - 1.0);
    let j0 = i32(floor(fa));
    let j1 = min(j0 + 1, i32(n) - 1);
    let alpha = mix(textureLoad(lut, vec2i(j0, 1), 0).r, textureLoad(lut, vec2i(j1, 1), 0).r, fa - floor(fa));
    rgb = mix(vec3f(bg), mix(c0, c1, f - floor(f)), alpha);
  }
  if (u.f.y > 0.5) { // clipping indicator: what the window flattens to black or white is tinted
    if (v < lo) {
      rgb = mix(rgb, vec3f(0.15, 0.4, 1.0), 0.5);
    } else if (v > lo + u.c.w) {
      rgb = mix(rgb, vec3f(1.0, 0.2, 0.15), 0.5);
    }
  }
  if (u.i.x > 0.5) {
    if (segF >= 0.0) { rgb = mix(rgb, u.j.rgb, u.i.w); }
    if (u.j.w > 0.5) {
      let a = 1.0 - clamp(abs(segF) / max(segW, 1e-6), 0.0, 1.0);
      rgb = mix(rgb, u.j.rgb, a);
    }
  }
  if (levels > 0.0 && g0 > 0.0 && g0 < 1.0) { // (not in the clipped areas: g0 is constant there)
    let d = abs(fract(cx + 0.5) - 0.5);
    let a = 1.0 - clamp(d / max(fw, 1e-6), 0.0, 1.0);
    rgb = mix(rgb, vec3f(1.0, 0.82, 0.2), a);
  }
  return vec4f(rgb, 1.0);
}
`;

const SAMPLE = {
  uint: { type: "u32", toF32: "f32(t)" },
  sint: { type: "i32", toF32: "f32(t)" },
  float: { type: "f32", toF32: "t" },
};

/** WGSL source for a texture sample kind ("uint" | "sint" | "float"). */
export function shaderSource(sample) {
  const s = SAMPLE[sample];
  return WGSL(s.type, s.toF32);
}

/** Size of the uniform block in bytes (10 vec4f; see the struct U in the shader). */
export const UNIFORM_BYTES = 160;

/** The upper threshold the shader is given when there is none (everything above the lower one is inside). */
export const NO_UPPER = 3.0e38;

/**
 * The 40 floats of the uniform block (see the struct U in the shader). `segment` ({lo, hi, color: [r, g, b] 0..1,
 * opacity, outline}; hi null: no upper bound) tints the voxels a mesh made from the volume would enclose. The display effects (`interpolation`
 * 0 / 1 / 2, `clipping`, `contours`, `relief`, `reliefAngle`, `voxelsPerTexel`, `tone` 0..3, `toneContrast`,
 * `toneMidpoint`, `equalise`) default to off, so a pane that does not set them draws exactly as before (bilinear,
 * no tint, no lines, no relief, no curves).
 */
export function buildUniforms(v, stride = 1) {
  const taps = stride > 1 ? 1 : minifyTaps(v.ppv);
  // the light comes from `reliefAngle` degrees clockwise from the top of the screen; it travels the other way
  const a = ((v.reliefAngle ?? 315) * Math.PI) / 180;
  const seg = v.segment && Number.isFinite(v.segment.lo) ? v.segment : null;
  return new Float32Array([
    v.width, v.height, v.view.centerU, v.view.centerV,
    v.ppv.u, v.ppv.v, v.flip.u, v.flip.v,
    v.extent.u, v.extent.v, v.window.center, Math.max(v.window.width, 1e-6),
    taps, stride, v.invert ? 1 : 0, v.background ?? 0.06,
    v.lut ? 1 : 0, TF_SIZE, v.gamma ?? 1, 0,
    v.interpolation ?? 1, v.clipping ? 1 : 0, v.contours ?? 0, v.relief ?? 0,
    -Math.sin(a), Math.cos(a), Math.max(v.voxelsPerTexel ?? stride, 1e-6), v.orientation ?? 0,
    v.tone ?? 0, v.toneContrast ?? 0, v.toneMidpoint ?? 0.5, v.equalise ?? 0,
    seg ? 1 : 0, seg ? seg.lo : 0, seg ? (seg.hi ?? NO_UPPER) : 0, seg ? (seg.opacity ?? 0.45) : 0,
    ...(seg?.color ?? [1, 0.25, 0.2]), seg && seg.outline !== false ? 1 : 0,
  ]);
}

export class SliceRenderer {
  /** @param {GPUDevice} device */
  constructor(device) {
    this.device = device;
    this._pipelines = new Map();
    this.uploadBytes = 0;
    // One transfer function (colour lookup table) shared by every pane
    this.lutTexture = device.createTexture({
      size: [TF_SIZE, 2],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.setLut(buildLutTable(presetStops("gray"), null));
    // The equalise curve of the Filter layout's display effect (identity until it is set; only a pane drawn with
    // `equalise` > 0 reads it)
    this.curveTexture = device.createTexture({ size: [EQUALISE_SIZE, 1], format: "r32float", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    this.setCurve(null);
    // The orientation colouring's (hue, coherence) texture of the Filter layout (a 1 x 1 stand-in until it is set;
    // only a pane drawn with `orientation` > 0 reads it)
    this._orientDummy = device.createTexture({ size: [1, 1], format: "rg32float", usage: GPUTextureUsage.TEXTURE_BINDING });
    this.orientTexture = this._orientDummy;
    this._orientVersion = 0;
  }

  /** The texture orientation colouring reads (null: none); the panes' bind groups follow it. */
  setOrientation(texture) {
    const t = texture ?? this._orientDummy;
    if (t === this.orientTexture) return;
    this.orientTexture = t;
    this._orientVersion++;
  }

  /** Uploads the equalise curve (EQUALISE_SIZE samples, 0..1); null puts the identity back. */
  setCurve(curve) {
    const c = curve ?? Float32Array.from({ length: EQUALISE_SIZE }, (_, i) => i / (EQUALISE_SIZE - 1));
    this.device.queue.writeTexture({ texture: this.curveTexture }, Float32Array.from(c), { bytesPerRow: EQUALISE_SIZE * 4 }, [EQUALISE_SIZE, 1]);
  }

  /** Uploads the transfer function: the TF_SIZE x 2 table of buildLutTable (see transfer-function.js). */
  setLut(rgba) {
    this.device.queue.writeTexture({ texture: this.lutTexture }, rgba, { bytesPerRow: TF_SIZE * 4 }, [TF_SIZE, 2]);

  }

  _pipeline(sample, targetFormat) {
    const key = `${sample}/${targetFormat}`;
    let p = this._pipelines.get(key);
    if (!p) {
      const module = this.device.createShaderModule({ code: shaderSource(sample) });
      p = this.device.createRenderPipeline({
        layout: "auto",
        vertex: { module, entryPoint: "vs" },
        fragment: { module, entryPoint: "fs", targets: [{ format: targetFormat }] },
        primitive: { topology: "triangle-list" },
      });
      this._pipelines.set(key, p);
    }
    return p;
  }

  /** Per-pane GPU state (texture + uniform buffer). */
  createPane() {
    return {
      texture: null,
      format: null,
      width: 0,
      height: 0,
      plane: null,
      uniforms: this.device.createBuffer({ size: UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
      bindGroups: new Map(),
    };
  }

  /** Uploads a plane ({width, height, dtype, data}) into the pane's texture. */
  upload(pane, plane) {
    const fmt = textureFormatFor(plane.dtype);
    if (!fmt) throw new Error(tr("Unsupported plane data type {dtype}", { dtype: plane.dtype }));
    const max = this.device.limits.maxTextureDimension2D;
    if (plane.width > max || plane.height > max) {
      throw new Error(tr("Plane {width}x{height} exceeds the GPU texture limit ({max})", { width: plane.width, height: plane.height, max }));
    }
    if (!pane.texture || pane.width !== plane.width || pane.height !== plane.height || pane.format !== fmt.format) {
      pane.texture?.destroy();
      pane.texture = this.device.createTexture({
        size: [plane.width, plane.height],
        format: fmt.format,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      pane.format = fmt.format;
      pane.width = plane.width;
      pane.height = plane.height;
      pane.bindGroups.clear();
    }
    this.device.queue.writeTexture(
      { texture: pane.texture },
      plane.data,
      { bytesPerRow: plane.width * fmt.bytes, rowsPerImage: plane.height },
      [plane.width, plane.height],
    );
    pane.plane = { axis: plane.axis, index: plane.index, stride: plane.stride ?? 1, dtype: plane.dtype };
    this.uploadBytes += plane.data.byteLength;
  }

  /** Uploads rows [r0, r1] (inclusive) of a plane that was uploaded in full before (a plane that is being filled in). */
  uploadRows(pane, plane, r0, r1) {
    const fmt = textureFormatFor(plane.dtype);
    if (!pane.texture || pane.width !== plane.width || pane.height !== plane.height || pane.format !== fmt?.format) {
      this.upload(pane, plane);
      return;
    }
    r0 = Math.max(0, r0);
    r1 = Math.min(plane.height - 1, r1);
    if (r1 < r0) return;
    const rows = r1 - r0 + 1;
    this.device.queue.writeTexture(
      { texture: pane.texture, origin: [0, r0] },
      plane.data,
      { offset: r0 * plane.width * fmt.bytes, bytesPerRow: plane.width * fmt.bytes, rowsPerImage: rows },
      [plane.width, rows],
    );
    this.uploadBytes += rows * plane.width * fmt.bytes;
  }

  /**
   * Draws the pane's current plane into `target` (a GPUTextureView of `targetFormat`).
   * @param {object} v
   * @param {number} v.width @param {number} v.height   target size in pixels
   * @param {{u:number,v:number}} v.extent   plane size in voxels
   * @param {{centerU:number,centerV:number}} v.view
   * @param {{u:number,v:number}} v.ppv   target pixels per voxel
   * @param {{u:number,v:number}} v.flip
   * @param {{center:number,width:number}} v.window
   * @param {number} [v.gamma]   display gamma (1 = linear; > 1 brightens the mid-tones)
   */
  draw(pane, target, targetFormat, v) {
    const dtype = pane.plane?.dtype;
    const fmt = dtype && textureFormatFor(dtype);
    const encoder = this.device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [{ view: target, loadOp: "clear", storeOp: "store", clearValue: { r: 0.06, g: 0.06, b: 0.07, a: 1 } }],
    });
    if (fmt && pane.texture) {
      this.device.queue.writeBuffer(pane.uniforms, 0, buildUniforms(v, pane.plane.stride));
      const pipeline = this._pipeline(fmt.sample, targetFormat);
      const key = `${fmt.sample}/${targetFormat}/${this._orientVersion}`;
      let bg = pane.bindGroups.get(key);
      if (!bg) {
        pane.bindGroups.clear(); // (a pane draws with one set at a time: older ones would only pile up)
        bg = this.device.createBindGroup({
          layout: pipeline.getBindGroupLayout(0),
          entries: [
            { binding: 0, resource: { buffer: pane.uniforms } },
            { binding: 1, resource: pane.texture.createView() },
            { binding: 2, resource: this.lutTexture.createView() },
            { binding: 3, resource: this.curveTexture.createView() },
            { binding: 4, resource: this.orientTexture.createView() },
          ],
        });
        pane.bindGroups.set(key, bg);
      }
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, bg);
      pass.draw(3);
    }
    pass.end();
    this.device.queue.submit([encoder.finish()]);
  }

  /**
   * Draws the pane's plane into an offscreen RGBA image and reads it back (for saving as a file).
   * `v` is the same description draw() takes; it is rendered in horizontal bands so the readback
   * buffer stays small however tall the image is.
   * @returns {Promise<Uint8ClampedArray>} width * height * 4 bytes, row by row
   */
  async renderToPixels(pane, v) {
    const { width, height } = v;
    const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
    const bandRows = Math.max(1, Math.min(height, Math.floor(96e6 / bytesPerRow)));
    const out = new Uint8ClampedArray(width * height * 4);
    const texture = this.device.createTexture({
      size: [width, bandRows],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
    });
    const buffer = this.device.createBuffer({ size: bytesPerRow * bandRows, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    try {
      for (let y0 = 0; y0 < height; y0 += bandRows) {
        const rows = Math.min(bandRows, height - y0);
        // the shader maps pixel (x, y) of a target of size (w, h) to the plane around the view centre:
        // moving the centre by the band's offset from the middle of the whole image gives the same pixels
        const shift = (y0 + rows / 2 - height / 2) / v.ppv.v;
        const band = { ...v, width, height: rows, view: { ...v.view, centerV: v.view.centerV + v.flip.v * shift } };
        this.draw(pane, texture.createView(), "rgba8unorm", band);
        const encoder = this.device.createCommandEncoder();
        encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, [width, rows]);
        this.device.queue.submit([encoder.finish()]);
        await buffer.mapAsync(GPUMapMode.READ);
        const src = new Uint8Array(buffer.getMappedRange());
        for (let r = 0; r < rows; r++) out.set(src.subarray(r * bytesPerRow, r * bytesPerRow + width * 4), (y0 + r) * width * 4);
        buffer.unmap();
      }
    } finally {
      texture.destroy();
      buffer.destroy();
    }
    return out;
  }

  destroyPane(pane) {
    pane.texture?.destroy();
    pane.uniforms.destroy();
    pane.texture = null;
    pane.bindGroups.clear();
  }

  dispose() {
    this._pipelines.clear();
    this.lutTexture.destroy();
    this.curveTexture.destroy();
    this._orientDummy.destroy();
  }
}

/** Requests a device suitable for the slice panes. Returns null when WebGPU is unavailable. */
export async function requestSliceDevice() {
  if (!navigator.gpu) return null;
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) return null;
  const device = await adapter.requestDevice({
    requiredLimits: {
      maxTextureDimension2D: adapter.limits.maxTextureDimension2D,
    },
  });
  return device;
}
