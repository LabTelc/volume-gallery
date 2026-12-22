// The filter chain of the Filter layout: which filters exist (the registry), the user's chain of them (add,
// remove, reorder, enable, parameters) and the display effects. No DOM, no WebGPU: unit-tested in
// frontend/tests/filter-chain.test.mjs.
//
// Everything here is display-only. A chain describes how the right pane of the Filter layout derives its picture
// from the slice the left pane shows; the volume, the server and every export stay untouched.
//
// Units. Parameters are stored as the user sees them: sizes in finest-voxel units ("voxels", the smallest voxel
// spacing of the volume), strengths relative to the window width ("window", percent of W) or plain numbers.
// resolveChain() turns them into what the GPU needs for the slice on screen: sizes in texels of that slice's
// image (a coarse image has texels of several voxels, see texelsPerVoxel) and strengths in data units. The
// cache key of a filtered image is built from the resolved values, so it changes exactly when the picture would.
//
// The models are plain objects and every operation returns a new one (the panel re-renders from it, the tests
// compare them); nothing is mutated in place.

// TODO(filter-view): the chain and the lock live for the page session only. Saving them in the URL or in
// bookmarks needs a compact encoding of serializeChain() and a place in SliceState.toParams(); not done yet.

import { tr } from "../i18n.js";

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** Groups of the "Add filter" menu, in menu order ("Source" and "Analysis" have cards of their own). */
export const CATEGORIES = Object.freeze([tr("Source"), tr("Denoise"), tr("Sharpen"), tr("Deconvolution"), tr("Contrast"), tr("Background"), tr("CT artefacts"), tr("Analysis")]);

/**
 * Cost classes. T0/T1 run live on every change; T2 runs once per slice or parameter change and is cached;
 * T3 runs only after Apply. Patch 1 has T1 filters only.
 */
export const TIERS = Object.freeze({ T0: tr("Live"), T1: tr("Live"), T2: tr("Cached"), T3: tr("Apply") });

// A parameter: { key, label, min, max, step, default, unit, scale, options?, neutral?, type?, advanced?, when?, hidden? }
//   scale "voxels": a size in finest voxels (converted to texels); "window": percent of the window width
//   (converted to data units); "none": used as it is.
//   options: the allowed values of a choice ([{ value, label }]); min / max are left out for a choice of words.
//   neutral: the value at which the filter does nothing (may lie outside the slider's range; used by the tests
//   and by resolveChain to skip a filter that would not change the picture).
//   odd: only odd values (a window with a centre). type "bool": an on / off switch (default true / false). advanced: shown in the card's collapsed "Advanced"
//   section. when: { key: value }: shown only while another parameter of the card has that value. hidden: not a
//   slider (set by a control of its own, e.g. the ring centre's "Pick centre").
// A filter may have `noIdentity: true` (no setting leaves the picture unchanged) and `constrain(params, changedKey)`
// (keeps parameters consistent with each other, e.g. a band-pass whose largest size must exceed the smallest).
// heavy: true (tier T3): it runs only when Apply is pressed, on the visible area, and its result is cached (see
// filter-view.js and filter-heavy-kernels.js heavyStatus). warning: a plain sentence the card always shows.
// edgeHelper: the card offers "Measure blur from an edge" for its sigma.

// --------------------------------------------------------------------------------------- patch 3: heavy filters

const HEAVY_FILTERS = [
  {
    id: "nlm", label: tr("Non-local means"), category: tr("Denoise"), tier: "T3", kind: "image", heavy: true,
    hint: tr("Averages pixels whose surroundings look alike, from all over a search window"),
    warning: tr("Can smooth faint real texture."),
    params: [
      { key: "strength", label: tr("Strength h"), min: 0.5, max: 3, step: 0.05, default: 1, unit: "\u00d7 noise", scale: "none" },
      { key: "patch", label: tr("Patch"), min: 3, max: 5, step: 2, default: 5, unit: "texels", scale: "none",
        options: [{ value: 3, label: "3 \u00d7 3" }, { value: 5, label: "5 \u00d7 5" }] },
      { key: "search", label: tr("Search window"), min: 7, max: 15, step: 4, default: 11, unit: "texels", scale: "none",
        options: [{ value: 7, label: "7 \u00d7 7" }, { value: 11, label: "11 \u00d7 11" }, { value: 15, label: "15 \u00d7 15" }] },
    ],
  },
  {
    id: "diffusion", label: tr("Anisotropic diffusion"), category: tr("Denoise"), tier: "T3", kind: "image", heavy: true,
    hint: tr("Perona-Malik: smooths within regions, stops at edges stronger than the threshold"),
    warning: tr("Can wash out low-contrast detail into flat patches."),
    params: [
      { key: "iterations", label: tr("Iterations"), min: 1, max: 50, step: 1, default: 10, unit: "", scale: "none" },
      { key: "threshold", label: tr("Edge threshold"), min: 0.5, max: 10, step: 0.1, default: 3, unit: "\u00d7 noise", scale: "none" },
    ],
  },
  {
    id: "tv", label: tr("Total-variation denoise"), category: tr("Denoise"), tier: "T3", kind: "image", heavy: true,
    hint: tr("Chambolle's projection: removes noise, keeps sharp edges"),
    warning: tr("Turns gentle gradients into flat plateaus."),
    params: [
      { key: "strength", label: tr("Strength"), min: 0.1, max: 5, step: 0.05, default: 1, unit: "\u00d7 noise", scale: "none" },
      { key: "iterations", label: tr("Iterations"), min: 20, max: 200, step: 1, default: 80, unit: "", scale: "none" },
    ],
  },
  {
    id: "vancittert", label: tr("Iterative sharpen (Van Cittert)"), category: tr("Sharpen"), tier: "T2", kind: "image",
    hint: tr("Adds back what a blur of the given width took away, a few times over"),
    warning: tr("Amplifies noise with every iteration."),
    params: [
      { key: "sigma", label: tr("Blur width σ"), min: 0.5, max: 3, step: 0.1, default: 1, unit: "voxels", scale: "voxels" },
      { key: "iterations", label: tr("Iterations"), min: 1, max: 10, step: 1, default: 3, unit: "", scale: "none" },
    ],
  },
  {
    id: "rl", label: tr("Deconvolution (Richardson-Lucy)"), category: tr("Deconvolution"), tier: "T3", kind: "image", heavy: true, edgeHelper: true,
    hint: tr("Undoes a Gaussian blur of the given width (the scanner's resolution) step by step"),
    warning: tr("Deconvolution can create ringing, amplify noise and invent fine detail. Keep iterations low and compare with the original."),
    params: [
      { key: "sigma", label: tr("Blur width σ"), min: 0.5, max: 4, step: 0.05, default: 1, unit: "voxels", scale: "voxels" },
      { key: "iterations", label: tr("Iterations"), min: 1, max: 50, step: 1, default: 10, unit: "", scale: "none" },
    ],
  },
  {
    id: "rltv", label: tr("Deconvolution, regularised (RL-TV)"), category: tr("Deconvolution"), tier: "T3", kind: "image", heavy: true, edgeHelper: true,
    hint: tr("Richardson-Lucy with a total-variation term that holds noise back"),
    warning: tr("Deconvolution can create ringing, amplify noise and invent fine detail. Keep iterations low and compare with the original."),
    params: [
      { key: "sigma", label: tr("Blur width σ"), min: 0.5, max: 4, step: 0.05, default: 1, unit: "voxels", scale: "voxels" },
      { key: "iterations", label: tr("Iterations"), min: 1, max: 50, step: 1, default: 10, unit: "", scale: "none" },
      { key: "lambda", label: tr("Regularisation λ"), min: 0, max: 0.05, step: 0.0005, default: 0.002, unit: "", scale: "none" },
    ],
  },
];

/** @type {ReadonlyArray<object>} */
export const FILTERS = Object.freeze([
  {
    id: "median", label: tr("Median"), category: tr("Denoise"), tier: "T1", kind: "image",
    hint: tr("Removes speckle and hot pixels; keeps edges"),
    params: [
      { key: "size", label: tr("Size"), min: 3, max: 7, step: 2, default: 3, unit: "voxels", scale: "none",
        options: [{ value: 3, label: "3 × 3" }, { value: 5, label: "5 × 5" }, { value: 7, label: "7 × 7" }] },
    ],
  },
  {
    id: "gaussian", label: tr("Gaussian blur"), category: tr("Denoise"), tier: "T1", kind: "image",
    hint: tr("Smooths noise and detail alike"),
    params: [
      { key: "sigma", label: tr("Radius σ"), min: 0.5, max: 5, step: 0.1, default: 1, unit: "voxels", scale: "voxels", neutral: 0 },
    ],
  },
  {
    id: "sharpen", label: tr("Sharpen 3×3"), category: tr("Sharpen"), tier: "T1", kind: "image",
    hint: tr("Boosts the finest detail (and the noise)"),
    params: [
      { key: "strength", label: tr("Strength"), min: 0, max: 2, step: 0.05, default: 0.5, unit: "", scale: "none", neutral: 0 },
    ],
  },
  {
    id: "unsharp", label: tr("Unsharp mask"), category: tr("Sharpen"), tier: "T1", kind: "image",
    hint: tr("Boosts detail of about the given radius; the threshold spares small differences (noise)"),
    params: [
      { key: "amount", label: tr("Amount"), min: 0, max: 5, step: 0.05, default: 1, unit: "", scale: "none", neutral: 0 },
      { key: "sigma", label: tr("Radius σ"), min: 0.5, max: 5, step: 0.1, default: 1.5, unit: "voxels", scale: "voxels" },
      { key: "threshold", label: tr("Threshold"), min: 0, max: 10, step: 0.1, default: 0, unit: "% of window", scale: "window" },
    ],
  },
  {
    id: "flatten", label: tr("Flatten background"), category: tr("Background"), tier: "T1", kind: "image",
    hint: tr("Removes slow brightness changes (uneven illumination, cupping) and keeps the mean level"),
    params: [
      { key: "method", label: tr("Method"), default: "gaussian", unit: "", scale: "none",
        options: [{ value: "gaussian", label: tr("Gaussian") }, { value: "ball", label: tr("Rolling ball") }] },
      { key: "radius", label: tr("Radius σ"), min: 20, max: 400, step: 1, default: 100, unit: "voxels", scale: "voxels", when: { method: "gaussian" } },
      { key: "ball", label: tr("Ball radius"), min: 3, max: 100, step: 1, default: 30, unit: "voxels", scale: "voxels", when: { method: "ball" } },
      { key: "mode", label: tr("Mode"), default: "subtract", unit: "", scale: "none",
        options: [{ value: "subtract", label: tr("Subtract") }, { value: "divide", label: tr("Divide") }] },
    ],
  },
  {
    id: "bilateral", label: tr("Edge-preserving smooth"), category: tr("Denoise"), tier: "T2", kind: "image",
    hint: tr("Bilateral filter: averages neighbours of similar value only, so noise goes and edges stay"),
    params: [
      { key: "strength", label: tr("Strength"), min: 0, max: 100, step: 1, default: 30, unit: "", scale: "none", neutral: 0 },
      { key: "advanced", label: tr("Override"), type: "bool", default: false, unit: "", scale: "none", advanced: true },
      { key: "radius", label: tr("Radius"), min: 1, max: 6, step: 1, default: 3, unit: "texels", scale: "none", advanced: true, when: { advanced: true } },
      { key: "range", label: tr("Range sensitivity"), min: 1, max: 50, step: 0.5, default: 10, unit: "% of window", scale: "window", advanced: true, when: { advanced: true } },
    ],
  },
  {
    id: "guided", label: tr("Guided filter"), category: tr("Denoise"), tier: "T2", kind: "image", noIdentity: true,
    hint: tr("Self-guided filter (He et al.): smooths flat areas, keeps edges stronger than the threshold; it changes every image a little"),
    params: [
      { key: "radius", label: tr("Radius"), min: 1, max: 16, step: 1, default: 4, unit: "voxels", scale: "voxels" },
      { key: "eps", label: tr("Edge threshold"), min: 0.1, max: 20, step: 0.1, default: 2, unit: "% of window", scale: "window" },
    ],
  },
  {
    id: "clahe", label: tr("Local contrast (CLAHE)"), category: tr("Contrast"), tier: "T2", kind: "image",
    hint: tr("Contrast-limited adaptive histogram equalisation over the slice's 0.5 to 99.5 percentile range (independent of the window)"),
    params: [
      { key: "clip", label: tr("Strength (clip limit)"), min: 1, max: 8, step: 0.1, default: 2, unit: "", scale: "none" },
      { key: "tiles", label: tr("Tiles"), default: "medium", unit: "", scale: "none",
        options: [{ value: "fine", label: tr("Fine (16)") }, { value: "medium", label: tr("Medium (8)") }, { value: "coarse", label: tr("Coarse (4)") }] },
    ],
  },
  {
    id: "multiscale", label: tr("Multi-scale detail"), category: tr("Sharpen"), tier: "T1", kind: "image",
    hint: tr("Boosts or calms detail at three scales (about 1, 3 and 8 voxels); all gains 1 leave the slice as it is"),
    params: [
      { key: "fine", label: tr("Fine"), min: 0, max: 3, step: 0.05, default: 1, unit: "", scale: "none", neutral: 1 },
      { key: "medium", label: tr("Medium"), min: 0, max: 3, step: 0.05, default: 1, unit: "", scale: "none", neutral: 1 },
      { key: "coarse", label: tr("Coarse"), min: 0, max: 3, step: 0.05, default: 1, unit: "", scale: "none", neutral: 1 },
    ],
  },
  {
    id: "ring", label: tr("Ring suppression"), category: tr("CT artefacts"), tier: "T1", kind: "image",
    hint: tr("Removes concentric ring artefacts around the rotation axis (axial XY slices only)"),
    params: [
      { key: "strength", label: tr("Strength"), min: 0, max: 1, step: 0.01, default: 1, unit: "", scale: "none", neutral: 0 },
      { key: "smooth", label: tr("Smoothness"), min: 5, max: 101, step: 2, odd: true, default: 31, unit: "radial samples", scale: "none" },
      { key: "cx", label: tr("Centre x"), min: 0, max: 1, step: 0.0001, default: 0.5, unit: "", scale: "none", hidden: true },
      { key: "cy", label: tr("Centre y"), min: 0, max: 1, step: 0.0001, default: 0.5, unit: "", scale: "none", hidden: true },
    ],
  },
  {
    id: "destripe", label: tr("Destripe"), category: tr("CT artefacts"), tier: "T1", kind: "image",
    hint: tr("Removes straight stripes (rings seen from the side in XZ / YZ slices)"),
    params: [
      { key: "direction", label: tr("Stripes along"), default: "columns", unit: "", scale: "none",
        options: [{ value: "columns", label: tr("Columns (vertical)") }, { value: "rows", label: tr("Rows (horizontal)") }] },
      { key: "width", label: tr("Width"), min: 5, max: 201, step: 2, odd: true, default: 51, unit: "texels", scale: "none" },
      { key: "strength", label: tr("Strength"), min: 0, max: 1, step: 0.01, default: 1, unit: "", scale: "none", neutral: 0 },
    ],
  },
  ...HEAVY_FILTERS,
]);

/** Ring suppression works only where rings are circles: the axial (XY) plane, axis-aligned. */
export const RING_UNAVAILABLE = tr("Rings are circular only in the axial (XY) plane; use Destripe in XZ or YZ");

/** Median keeps every plane of the slab on the GPU at once: at most this many. */
export const SLAB_MEDIAN_MAX = 9;

/** The source stage (always first, not reorderable): a thick slab of planes around the slice. */
export const SOURCE = Object.freeze({
  id: "slab", label: tr("Slab"), category: tr("Source"), tier: "T2", kind: "source",
  hint: tr("Combines several parallel slices around this one (loaded like any slice); the left pane stays a single slice"),
  params: [
    { key: "thickness", label: tr("Thickness"), min: 1, max: 31, step: 2, odd: true, default: 1, unit: "slices", scale: "none", neutral: 1 },
    { key: "mode", label: tr("Mode"), default: "average", unit: "", scale: "none",
      options: [{ value: "average", label: tr("Average") }, { value: "max", label: tr("Maximum") }, { value: "min", label: tr("Minimum") }, { value: "median", label: tr("Median (up to 9)") }] },
  ],
  constrain(params) {
    if (params.mode === "median" && params.thickness > SLAB_MEDIAN_MAX) return { ...params, thickness: SLAB_MEDIAN_MAX };
    return params;
  },
});

/** The analysis views: one at a time, the last pass, blended with the chain's output. */
export const ANALYSES = Object.freeze([
  {
    id: "edges", label: tr("Edge map"), category: tr("Analysis"), tier: "T1", kind: "analysis",
    hint: tr("Gradient magnitude (Scharr) of the smoothed image"),
    params: [
      { key: "sigma", label: tr("Smoothing σ"), min: 0, max: 3, step: 0.1, default: 1, unit: "voxels", scale: "voxels" },
      { key: "gain", label: tr("Gain"), min: 0.1, max: 10, step: 0.1, default: 1, unit: "", scale: "none" },
    ],
  },
  {
    id: "log", label: tr("Outlines (LoG)"), category: tr("Analysis"), tier: "T1", kind: "analysis",
    hint: tr("Laplacian of Gaussian: outlines of blobs of about this size; zero is mid-grey"),
    params: [
      { key: "sigma", label: tr("Size σ"), min: 0.5, max: 6, step: 0.1, default: 1.5, unit: "voxels", scale: "voxels" },
      { key: "gain", label: tr("Gain"), min: 0.1, max: 10, step: 0.1, default: 1, unit: "", scale: "none" },
    ],
  },
  {
    id: "variance", label: tr("Local variance"), category: tr("Analysis"), tier: "T1", kind: "analysis",
    hint: tr("Standard deviation in a square window: texture and noise"),
    params: [
      { key: "size", label: tr("Window"), min: 3, max: 31, step: 2, odd: true, default: 7, unit: "texels", scale: "none" },
      { key: "gain", label: tr("Gain"), min: 0.1, max: 10, step: 0.1, default: 1, unit: "", scale: "none" },
    ],
  },
  {
    id: "dog", label: tr("Band-pass (DoG)"), category: tr("Analysis"), tier: "T1", kind: "analysis",
    hint: tr("Difference of Gaussians: keeps structures between the two sizes; zero is mid-grey"),
    params: [
      { key: "small", label: tr("Smallest size"), min: 0.5, max: 10, step: 0.1, default: 1, unit: "voxels", scale: "voxels" },
      { key: "large", label: tr("Largest size"), min: 1, max: 50, step: 0.1, default: 4, unit: "voxels", scale: "voxels" },
      { key: "gain", label: tr("Gain"), min: 0.1, max: 10, step: 0.1, default: 1, unit: "", scale: "none" },
    ],
    // the largest size stays larger than the smallest: the one that was not just moved gives way
    constrain(params, changed) {
      const gap = 0.1;
      if (params.large >= params.small + gap) return params;
      if (changed === "large") {
        const large = Math.max(params.large, 0.5 + gap);
        return { ...params, large, small: Math.max(0.5, large - gap) };
      }
      return { ...params, large: Math.min(50, params.small + gap) };
    },
  },
  {
    id: "canny", label: tr("Canny edges"), category: tr("Analysis"), tier: "T2", kind: "analysis",
    hint: tr("Thin edge lines: smoothing, gradient, thinning and hysteresis; thresholds in percent of the slice's strong gradients"),
    params: [
      { key: "sigma", label: tr("Smoothing σ"), min: 0.5, max: 3, step: 0.1, default: 1.2, unit: "voxels", scale: "voxels" },
      { key: "low", label: tr("Low threshold"), min: 0, max: 100, step: 1, default: 10, unit: "% of p99", scale: "none" },
      { key: "high", label: tr("High threshold"), min: 0, max: 100, step: 1, default: 30, unit: "% of p99", scale: "none" },
    ],
    // the high threshold stays at or above the low one: the one not just moved gives way
    constrain(params, changed) {
      if (params.high >= params.low) return params;
      return changed === "high" ? { ...params, low: params.high } : { ...params, high: params.low };
    },
  },
  {
    id: "ridge", label: tr("Ridge enhancement (Frangi)"), category: tr("Analysis"), tier: "T3", kind: "analysis", heavy: true,
    hint: tr("Lines and thin tubes of the given widths stand out; blobs and flat areas do not"),
    warning: tr("Answers to any elongated structure of that width, noise streaks included."),
    params: [
      { key: "smallest", label: tr("Smallest σ"), min: 1, max: 6, step: 0.1, default: 1, unit: "voxels", scale: "voxels" },
      { key: "largest", label: tr("Largest σ"), min: 1, max: 12, step: 0.1, default: 4, unit: "voxels", scale: "voxels" },
      { key: "structures", label: tr("Structures"), default: "bright", unit: "", scale: "none",
        options: [{ value: "bright", label: tr("Bright") }, { value: "dark", label: tr("Dark##structures in a slice") }] },
    ],
    constrain(params, changed) {
      if (params.largest >= params.smallest) return params;
      return changed === "largest" ? { ...params, smallest: params.largest } : { ...params, largest: params.smallest };
    },
  },
  {
    id: "orientation", label: tr("Orientation colouring"), category: tr("Analysis"), tier: "T2", kind: "analysis",
    hint: tr("Colour = local direction of the structures (0 to 180 degrees), saturation = how clearly they have one, brightness = the slice"),
    params: [
      { key: "sigma", label: tr("Smoothing σ"), min: 2, max: 10, step: 0.1, default: 4, unit: "voxels", scale: "voxels" },
    ],
  },
]);

/** The analysis card's blend between the chain's output (0) and the analysis image (100). */
export const ANALYSIS_BLEND = Object.freeze({ key: "blend", label: tr("Blend"), min: 0, max: 100, step: 1, default: 100, unit: "%", scale: "none" });

/**
 * Display effects: applied while the picture is drawn, after window and gamma (stage 2). A fixed block with an
 * on / off switch each, not part of the reorderable chain. `panes`: "both" = both panes of the Filter layout,
 * "filtered" = the right pane only.
 */
export const DISPLAY_EFFECTS = Object.freeze([
  {
    id: "interpolation", label: tr("Zoom interpolation"), kind: "display", tier: "T0", panes: "both",
    hint: tr("How a magnified slice is drawn between voxel centres"),
    params: [
      { key: "mode", label: tr("Mode"), default: "smooth", unit: "", scale: "none",
        options: [{ value: "pixel", label: tr("Pixel (nearest)") }, { value: "smooth", label: tr("Smooth (bilinear)") }, { value: "sharp", label: tr("Sharp (bicubic)") }] },
    ],
  },
  {
    id: "clipping", label: tr("Clipping indicator"), kind: "display", tier: "T0", panes: "both",
    hint: tr("Tints values below the window blue and above it red"),
    params: [],
  },
  {
    id: "contours", label: tr("Iso-contour lines"), kind: "display", tier: "T0", panes: "filtered",
    hint: tr("Lines where the windowed value crosses equal steps"),
    params: [
      { key: "levels", label: tr("Levels"), min: 2, max: 32, step: 1, default: 8, unit: "", scale: "none" },
    ],
  },
  {
    id: "tone", label: tr("Tone curve"), kind: "display", tier: "T0", panes: "filtered",
    hint: tr("Reshapes the windowed values before gamma: S-curve, logarithm or square root"),
    params: [
      { key: "mode", label: tr("Curve"), default: "sigmoid", unit: "", scale: "none",
        options: [{ value: "sigmoid", label: tr("Sigmoid") }, { value: "log", label: tr("Log") }, { value: "sqrt", label: tr("Square root") }] },
      { key: "contrast", label: tr("Contrast"), min: -1, max: 1, step: 0.01, default: 0, unit: "", scale: "none", neutral: 0, when: { mode: "sigmoid" } },
      { key: "midpoint", label: tr("Midpoint"), min: 0, max: 1, step: 0.01, default: 0.5, unit: "", scale: "none", when: { mode: "sigmoid" } },
    ],
  },
  {
    id: "equalise", label: tr("Equalise histogram"), kind: "display", tier: "T0", panes: "filtered",
    hint: tr("Spreads the values inside the window evenly (from the slice's histogram), blended by the strength"),
    params: [
      { key: "strength", label: tr("Strength"), min: 0, max: 1, step: 0.01, default: 0, unit: "", scale: "none", neutral: 0 },
    ],
  },
  {
    id: "relief", label: tr("Relief shading"), kind: "display", tier: "T0", panes: "filtered",
    hint: tr("Lights the slice from one side, like a relief map"),
    params: [
      { key: "angle", label: tr("Light from"), min: 0, max: 360, step: 1, default: 315, unit: "°", scale: "none" },
      { key: "strength", label: tr("Strength"), min: 0, max: 5, step: 0.05, default: 1, unit: "", scale: "none", neutral: 0 },
    ],
  },
]);

const BY_ID = new Map([...FILTERS, SOURCE, ...ANALYSES, ...DISPLAY_EFFECTS].map((f) => [f.id, f]));

/** The registry entry of a filter or display effect, or null. */
export function filterDef(id) {
  return BY_ID.get(id) ?? null;
}

/** Default parameter values of a filter. */
export function defaultParams(id) {
  const def = filterDef(id);
  return def ? Object.fromEntries(def.params.map((p) => [p.key, p.default])) : {};
}

/**
 * A parameter value brought into its schema: a number clamped to [min, max] and to the nearest allowed option;
 * a choice of words kept only when it is one of the options. Returns undefined for a value that cannot be used.
 */
export function coerceParam(param, value) {
  if (param.type === "bool") {
    if (value === true || value === "true" || value === 1 || value === "1") return true;
    if (value === false || value === "false" || value === 0 || value === "0") return false;
    return undefined;
  }
  if (param.options && typeof param.default === "string") {
    return param.options.some((o) => o.value === value) ? value : undefined;
  }
  const v = Number(value);
  if (!Number.isFinite(v)) return undefined;
  if (param.options) { // a choice of numbers: the nearest one
    let best = param.options[0].value;
    for (const o of param.options) if (Math.abs(o.value - v) < Math.abs(best - v)) best = o.value;
    return best;
  }
  const c = clamp(v, param.min, param.max);
  // odd sizes (a window with a centre texel): the nearest odd value inside the range
  return param.odd ? clamp(2 * Math.round((c - 1) / 2) + 1, param.min, param.max) : c;
}

// --------------------------------------------------------------------------------------------- the chain

/** The slab source at its defaults (thickness 1: off). */
const createSource = () => ({ params: defaultParams(SOURCE.id), collapsed: true });
/** No analysis view; each kind remembers its own parameters. */
const createAnalysis = () => ({ kind: "none", blend: ANALYSIS_BLEND.default, collapsed: false, params: Object.fromEntries(ANALYSES.map((a) => [a.id, defaultParams(a.id)])) });

/**
 * An empty chain. items: the reorderable image filters, { uid, id, enabled, collapsed, params }. source: the
 * slab (always first; it is not an item, so nothing can move it). analysis: the analysis view (always last;
 * one kind at a time).
 */
export function createChain() {
  return { items: [], nextUid: 1, source: createSource(), analysis: createAnalysis() };
}

/** Adds image filter `id` (with its default parameters) at the end, or at `index`. Other ids are ignored. */
export function addFilter(chain, id, index = chain.items.length) {
  const def = filterDef(id);
  if (!def || def.kind !== "image") return chain;
  const item = { uid: chain.nextUid, id, enabled: true, collapsed: false, params: defaultParams(id) };
  const items = [...chain.items];
  items.splice(clamp(Math.round(index), 0, items.length), 0, item);
  return { ...chain, items, nextUid: chain.nextUid + 1 };
}

export function removeFilter(chain, uid) {
  if (!chain.items.some((it) => it.uid === uid)) return chain;
  return { ...chain, items: chain.items.filter((it) => it.uid !== uid) };
}

/** Moves item `uid` so that it ends up at position `toIndex` (clamped to the chain). */
export function moveFilter(chain, uid, toIndex) {
  const from = chain.items.findIndex((it) => it.uid === uid);
  if (from < 0) return chain;
  const to = clamp(Math.round(toIndex), 0, chain.items.length - 1);
  if (to === from) return chain;
  const items = [...chain.items];
  const [it] = items.splice(from, 1);
  items.splice(to, 0, it);
  return { ...chain, items };
}

const updateItem = (chain, uid, fn) => {
  let changed = false;
  const items = chain.items.map((it) => {
    if (it.uid !== uid) return it;
    const next = fn(it);
    if (next !== it) changed = true;
    return next;
  });
  return changed ? { ...chain, items } : chain; // (nothing changed: the same object, so callers can skip work)
};

export function setEnabled(chain, uid, enabled) {
  return updateItem(chain, uid, (it) => (it.enabled === !!enabled ? it : { ...it, enabled: !!enabled }));
}

export function setCollapsed(chain, uid, collapsed) {
  return updateItem(chain, uid, (it) => (it.collapsed === !!collapsed ? it : { ...it, collapsed: !!collapsed }));
}

/** One parameter set on a params object of filter `def` (coerced, then constrained); the same object if nothing changed. */
function withParam(def, params, key, value) {
  const p = def?.params.find((q) => q.key === key);
  if (!p) return params;
  const v = coerceParam(p, value);
  if (v === undefined || v === params[key]) return params;
  const next = { ...params, [key]: v };
  return def.constrain ? def.constrain(next, key) : next;
}

/** Sets one parameter (brought into its range; a value that cannot be used changes nothing). */
export function setParam(chain, uid, key, value) {
  return updateItem(chain, uid, (it) => {
    const params = withParam(filterDef(it.id), it.params, key, value);
    return params === it.params ? it : { ...it, params };
  });
}

// ---- the source (slab)

export function setSourceParam(chain, key, value) {
  const params = withParam(SOURCE, chain.source.params, key, value);
  return params === chain.source.params ? chain : { ...chain, source: { ...chain.source, params } };
}

export function resetSource(chain) {
  return { ...chain, source: { ...chain.source, params: defaultParams(SOURCE.id) } };
}

export function setSourceCollapsed(chain, collapsed) {
  return chain.source.collapsed === !!collapsed ? chain : { ...chain, source: { ...chain.source, collapsed: !!collapsed } };
}

// ---- the analysis view

/** Chooses the analysis view: "none" or one of ANALYSES (its parameters are remembered per kind). */
export function setAnalysis(chain, kind) {
  if (kind !== "none" && !ANALYSES.some((a) => a.id === kind)) return chain;
  return kind === chain.analysis.kind ? chain : { ...chain, analysis: { ...chain.analysis, kind } };
}

/** Sets a parameter of the chosen analysis view, or the blend ("blend"). */
export function setAnalysisParam(chain, key, value) {
  const a = chain.analysis;
  if (key === "blend") {
    const v = coerceParam(ANALYSIS_BLEND, value);
    return v === undefined || v === a.blend ? chain : { ...chain, analysis: { ...a, blend: v } };
  }
  if (a.kind === "none") return chain;
  const params = withParam(filterDef(a.kind), a.params[a.kind], key, value);
  return params === a.params[a.kind] ? chain : { ...chain, analysis: { ...a, params: { ...a.params, [a.kind]: params } } };
}

/** The chosen analysis view's parameters and the blend back to their defaults. */
export function resetAnalysis(chain) {
  const a = chain.analysis;
  const params = a.kind === "none" ? a.params : { ...a.params, [a.kind]: defaultParams(a.kind) };
  return { ...chain, analysis: { ...a, blend: ANALYSIS_BLEND.default, params } };
}

export function setAnalysisCollapsed(chain, collapsed) {
  return chain.analysis.collapsed === !!collapsed ? chain : { ...chain, analysis: { ...chain.analysis, collapsed: !!collapsed } };
}

/** The parameters of one item back to their defaults. */
export function resetFilter(chain, uid) {
  return updateItem(chain, uid, (it) => ({ ...it, params: defaultParams(it.id) }));
}

/** Everything back to the start: no filters, no slab, no analysis (the uid counter keeps counting, so old uids never come back). */
export function clearChain(chain) {
  return { items: [], nextUid: chain.nextUid, source: createSource(), analysis: createAnalysis() };
}

/** A plain description of the chain (ids, switches, parameters), for a future URL / bookmark encoding. */
export function serializeChain(chain) {
  const a = chain.analysis ?? createAnalysis();
  return {
    v: 1,
    items: chain.items.map((it) => ({ id: it.id, enabled: it.enabled, params: { ...it.params } })),
    source: { ...(chain.source ?? createSource()).params },
    analysis: { kind: a.kind, blend: a.blend, params: a.kind === "none" ? {} : { ...a.params[a.kind] } },
  };
}

/** The inverse of serializeChain(); unknown filters and parameters are dropped, values brought into range. */
export function deserializeChain(data) {
  let chain = createChain();
  if (!data || data.v !== 1 || !Array.isArray(data.items)) return chain;
  for (const d of data.items) {
    if (filterDef(d?.id)?.kind !== "image") continue;
    chain = addFilter(chain, d.id);
    const uid = chain.items[chain.items.length - 1].uid;
    if (d.enabled === false) chain = setEnabled(chain, uid, false);
    for (const [k, v] of Object.entries(d.params ?? {})) chain = setParam(chain, uid, k, v);
  }
  for (const [k, v] of Object.entries(data.source ?? {})) chain = setSourceParam(chain, k, v);
  if (data.analysis) {
    chain = setAnalysis(chain, data.analysis.kind);
    for (const [k, v] of Object.entries(data.analysis.params ?? {})) chain = setAnalysisParam(chain, k, v);
    if (data.analysis.blend !== undefined) chain = setAnalysisParam(chain, "blend", data.analysis.blend);
  }
  return chain;
}

// ------------------------------------------------------------------------------------------------- units

/**
 * Texels of a slice image per finest voxel. A pane's image has square pixels of physical size `pixel` (the
 * finest voxel spacing, or more when the plane would be larger than the GPU allows; see PaneGeometry); its
 * texture holds every `stride`-th pixel.
 * @param {{pixel: number, finest: number, stride?: number}} o
 */
export function texelsPerVoxel({ pixel, finest, stride = 1 }) {
  const t = finest / (pixel * (stride || 1));
  return Number.isFinite(t) && t > 0 ? t : 1;
}

/** A size in finest voxels as texels of the slice image (see texelsPerVoxel). */
export function voxelsToTexels(size, o) {
  return size * texelsPerVoxel(o);
}

/** Below this sigma (texels) a Gaussian's neighbours weigh less than 1e-5 of the centre: the filter is skipped. */
export const MIN_SIGMA_TEXELS = 0.2;
/** The largest kernel radius (texels) a Gaussian pass takes (its weights fit the shader's uniform block). */
export const MAX_KERNEL_RADIUS = 63;

const round6 = (v) => (typeof v === "number" ? +v.toPrecision(6) : v);

/**
 * The enabled filters with their parameters in GPU units, for the slice on screen; filters that would not
 * change the picture (an amount of 0, a radius that rounds to nothing at this resolution) are left out.
 * @param {{items: object[]}} chain
 * @param {{texelsPerVoxel?: number, windowWidth?: number, planeRange?: {lo: number, hi: number}, ringAvailable?: boolean}} [ctx]
 *   planeRange: the slice's 0.5 / 99.5 percentiles (CLAHE works in it); ringAvailable: the plane is axial (XY, aligned)
 * @returns {object[]} steps: { id, ... } (median: radius; gaussian: sigma; sharpen: strength;
 *   unsharp: amount, sigma, threshold (data units); flatten: sigma, mode; rollingball: radius, mode;
 *   bilateral: radius, sigmaSpace, sigmaRange; guided: radius, eps; clahe: clip, tiles, lo, hi;
 *   multiscale: fine, medium, coarse, s1, s2, s3; ring: strength, smooth, cx, cy; destripe: rows, width, strength)
 */
export function resolveChain(chain, {
  texelsPerVoxel: tpv = 1, windowWidth = 1, windowCenter = 0, planeRange = null, ringAvailable = true,
  sigmaNoise = 1, extent = { min: 0, max: 1 }, dataRange = null,
} = {}) {
  const noise = Math.max(sigmaNoise, 1e-6 * Math.max(extent.max - extent.min, 1)); // (a noise-free slice: no division by zero)
  const steps = [];
  for (const it of chain.items) {
    if (!it.enabled) continue;
    const p = it.params;
    switch (it.id) {
      case "median": {
        // a size of 3 / 5 / 7 voxels is a radius of 1 / 2 / 3 voxels; on a coarse image fewer texels
        const radius = clamp(Math.round(((p.size - 1) / 2) * tpv), 0, 3);
        if (radius > 0) steps.push({ id: "median", radius });
        break;
      }
      case "gaussian": {
        const sigma = p.sigma * tpv;
        if (sigma >= MIN_SIGMA_TEXELS) steps.push({ id: "gaussian", sigma: round6(Math.min(sigma, MAX_KERNEL_RADIUS / 3)) });
        break;
      }
      case "sharpen":
        if (p.strength !== 0) steps.push({ id: "sharpen", strength: round6(p.strength) });
        break;
      case "unsharp": {
        const sigma = p.sigma * tpv;
        if (p.amount !== 0 && sigma >= MIN_SIGMA_TEXELS) {
          steps.push({ id: "unsharp", amount: round6(p.amount), sigma: round6(Math.min(sigma, MAX_KERNEL_RADIUS / 3)), threshold: round6((p.threshold / 100) * windowWidth) });
        }
        break;
      }
      case "flatten":
        if (p.method === "ball") steps.push({ id: "rollingball", radius: round6(Math.max(p.ball * tpv, 1)), mode: p.mode });
        else steps.push({ id: "flatten", sigma: round6(Math.max(p.radius * tpv, 1)), mode: p.mode });
        break;
      case "bilateral": {
        // simple mode: one strength s sets both sizes; Advanced overrides them. sigmaSpace = radius / 2 (the
        // window reaches two spatial sigmas), sigmaRange in data units.
        const s = p.strength / 100;
        if (!p.advanced && s === 0) break;
        const radius = p.advanced ? p.radius : Math.round(1 + 5 * s);
        const pct = p.advanced ? p.range : 2 + 28 * s;
        steps.push({ id: "bilateral", radius, sigmaSpace: radius / 2, sigmaRange: round6(Math.max((pct / 100) * windowWidth, 1e-6)) });
        break;
      }
      case "guided":
        // (shift: worked around the window centre so the squares stay small in float32; the result is the same)
        steps.push({ id: "guided", radius: Math.max(1, Math.round(p.radius * tpv)), eps: round6(Math.max(((p.eps / 100) * windowWidth) ** 2, 1e-12)), shift: round6(windowCenter) });
        break;
      case "clahe":
        if (planeRange && planeRange.hi > planeRange.lo) {
          steps.push({ id: "clahe", clip: round6(p.clip), tiles: CLAHE_TILES[p.tiles] ?? 8, lo: round6(planeRange.lo), hi: round6(planeRange.hi) });
        }
        break;
      case "multiscale":
        if (p.fine !== 1 || p.medium !== 1 || p.coarse !== 1) {
          steps.push({ id: "multiscale", fine: round6(p.fine), medium: round6(p.medium), coarse: round6(p.coarse), s1: round6(1 * tpv), s2: round6(3 * tpv), s3: round6(8 * tpv) });
        }
        break;
      case "ring":
        if (ringAvailable && p.strength !== 0) steps.push({ id: "ring", strength: round6(p.strength), smooth: p.smooth, cx: round6(p.cx), cy: round6(p.cy) });
        break;
      case "destripe":
        if (p.strength !== 0) steps.push({ id: "destripe", rows: p.direction === "rows", width: p.width, strength: round6(p.strength) });
        break;
      case "vancittert": {
        // clamped to the data type's range (float data: none)
        const [lo, hi] = dataRange ?? [-3.4e38, 3.4e38];
        steps.push({ id: "vancittert", sigma: round6(Math.max(p.sigma * tpv, MIN_SIGMA_TEXELS)), iterations: p.iterations, lo, hi });
        break;
      }
      // heavy filters: their parameters here; whether their cached result is used is decided by the Filter view
      case "nlm":
        steps.push({ id: "nlm", heavy: true, uid: it.uid, patch: p.patch, search: p.search, strength: round6(p.strength), sigma: round6(noise) });
        break;
      case "diffusion":
        steps.push({ id: "diffusion", heavy: true, uid: it.uid, iterations: p.iterations, kappa: round6(p.threshold * noise) });
        break;
      case "tv":
        steps.push({ id: "tv", heavy: true, uid: it.uid, iterations: p.iterations, lambda: round6(p.strength * noise) });
        break;
      case "rl":
      case "rltv": {
        // signed data are shifted to be non-negative (by the slice's minimum) and back; eps: 1e-6 of the data range
        const range = Math.max(extent.max - extent.min, 1e-6);
        steps.push({
          id: "rl", heavy: true, uid: it.uid, sigma: round6(Math.max(p.sigma * tpv, MIN_SIGMA_TEXELS)), iterations: p.iterations,
          eps: round6(1e-6 * range), shift: round6(extent.min < 0 ? -extent.min : 0), lambda: it.id === "rltv" ? round6(p.lambda) : 0,
        });
        break;
      }
      default:
        break;
    }
  }
  return steps;
}

/** Tiles across the longer side of the slice, per CLAHE setting. */
export const CLAHE_TILES = Object.freeze({ fine: 16, medium: 8, coarse: 4 });

/** The slab the chain starts from, or null for the single slice (thickness 1). */
export function resolveSource(chain) {
  const p = chain.source?.params;
  if (!p || p.thickness <= 1) return null;
  return { thickness: p.thickness, mode: p.mode };
}

/**
 * The analysis pass, or null (none chosen, or a blend of 0). It maps its result into the window (formulas in
 * filter-kernels.js analysisRef), so it depends on the window's centre and width.
 */
export function resolveAnalysis(chain, { texelsPerVoxel: tpv = 1, windowWidth = 1, windowCenter = 0.5, gradientP99 = 1 } = {}) {
  const a = chain.analysis;
  if (!a || a.kind === "none" || a.blend === 0) return null;
  const p = a.params[a.kind];
  const base = { id: a.kind, blend: round6(a.blend / 100), gain: round6(p.gain), center: round6(windowCenter), width: round6(windowWidth) };
  if (a.kind === "edges") return { ...base, sigma: round6(p.sigma * tpv) };
  if (a.kind === "log") return { ...base, sigma: round6(Math.max(p.sigma * tpv, 0.3)) };
  if (a.kind === "variance") return { ...base, radius: (p.size - 1) / 2 };
  if (a.kind === "canny") return { ...base, sigma: round6(p.sigma * tpv), low: round6((p.low / 100) * gradientP99), high: round6((p.high / 100) * gradientP99) };
  if (a.kind === "orientation") return { ...base, sigma: round6(Math.max(p.sigma * tpv, 0.5)) };
  if (a.kind === "ridge") {
    return { ...base, heavy: true, scales: [p.smallest, Math.sqrt(p.smallest * p.largest), p.largest].map((s) => round6(Math.max(s * tpv, 0.5))), bright: p.structures === "bright" };
  }
  return { ...base, small: round6(p.small * tpv), large: round6(Math.max(p.large * tpv, p.small * tpv + 0.05)) };
}

/**
 * The key a heavy filter's cached result belongs to: the source and the resolved parameters of every filter up to
 * and including item `uid` (or, for "analysis", of the whole chain and the analysis view). Filters after it are
 * not part of it: changing them never makes the result stale.
 */
export function heavyPrefixKey(chain, uid, ctx = {}) {
  const source = resolveSource(chain);
  if (uid === "analysis") {
    const a = resolveAnalysis(chain, ctx);
    const { blend, gain, center, width, ...own } = a ?? {}; // (the mapping into the window stays live)
    return JSON.stringify([source, resolveChain(chain, ctx), a ? own : null]);
  }
  const i = chain.items.findIndex((it) => it.uid === uid);
  if (i < 0) return "";
  return JSON.stringify([source, resolveChain({ ...chain, items: chain.items.slice(0, i + 1) }, ctx)]);
}

/**
 * How far (texels) a change of one input pixel can reach in the output: what a band of an export must carry
 * on each side. Infinity for filters that use the whole image (a background, tiles, a profile).
 */
export function radiusOfInfluence(steps, analysis = null) {
  const r3 = (sigma) => Math.ceil(3 * sigma);
  let r = 0;
  for (const s of steps) {
    switch (s.id) {
      case "median": r += s.radius; break;
      case "gaussian": r += r3(s.sigma); break;
      case "sharpen": r += 1; break;
      case "unsharp": r += r3(s.sigma); break;
      case "bilateral": r += s.radius; break;
      case "guided": r += 2 * s.radius; break; // (two box means in a row)
      case "multiscale": r += r3(s.s3) + 2; break; // (+ the coarse level's bilinear read)
      case "vancittert": r += r3(s.sigma) * s.iterations; break;
      default: return Infinity; // flatten, rollingball, clahe, ring, destripe
    }
  }
  if (analysis) {
    if (analysis.id === "edges" || analysis.id === "log") r += r3(analysis.sigma) + 1;
    else if (analysis.id === "canny") r += r3(analysis.sigma) + 2 + 8; // (+ thinning, + 8 hysteresis passes)
    else if (analysis.id === "orientation") r += r3(analysis.sigma) + 1;
    else if (analysis.id === "ridge") return Infinity;
    else if (analysis.id === "variance") r += analysis.radius;
    else r += r3(analysis.large) + 2;
  }
  return r;
}

/** Whether any enabled filter's result depends on the window width (then a window change re-runs the chain). */
export function usesWindow(chain) {
  return chain.items.some((it) => it.enabled && (
    (it.id === "unsharp" && it.params.threshold > 0 && it.params.amount !== 0)
    || (it.id === "bilateral" && (it.params.advanced || it.params.strength > 0))
    || it.id === "guided"));
}

/**
 * The cache keys of the stages: source (the slab), chain (source + filters) and analysis (chain + analysis,
 * which depends on the window). A window change that leaves `chain` alone re-runs the analysis pass only.
 */
export function stageKeys(chain, ctx = {}) {
  const source = JSON.stringify(resolveSource(chain));
  const steps = JSON.stringify(resolveChain(chain, ctx));
  const analysis = JSON.stringify(resolveAnalysis(chain, ctx));
  return { source, chain: `${source}|${steps}`, analysis: `${source}|${steps}|${analysis}` };
}

/**
 * A key that changes exactly when the filtered picture would: the resolved steps. Disabled filters, collapsed
 * cards and parameters of disabled filters do not change it.
 */
export function chainHash(chain, ctx) {
  return JSON.stringify(resolveChain(chain, ctx));
}

// ---------------------------------------------------------------------------------------- display effects

/** The display effects, all off, with their default parameters. */
export function createEffects() {
  return Object.fromEntries(DISPLAY_EFFECTS.map((d) => [d.id, { enabled: false, params: defaultParams(d.id) }]));
}

export function setEffectEnabled(effects, id, enabled) {
  if (!effects[id] || effects[id].enabled === !!enabled) return effects;
  return { ...effects, [id]: { ...effects[id], enabled: !!enabled } };
}

export function setEffectParam(effects, id, key, value) {
  const p = filterDef(id)?.params.find((q) => q.key === key);
  if (!effects[id] || !p) return effects;
  const v = coerceParam(p, value);
  if (v === undefined || v === effects[id].params[key]) return effects;
  return { ...effects, [id]: { ...effects[id], params: { ...effects[id].params, [key]: v } } };
}

export function resetEffect(effects, id) {
  if (!effects[id]) return effects;
  return { ...effects, [id]: { ...effects[id], params: defaultParams(id) } };
}

/** What the display shader needs: interpolation 0 pixel / 1 smooth / 2 sharp, clipping 0/1, contour levels
 *  (0 = off), relief strength (0 = off) and its light angle (degrees), the tone curve, the equalise strength. */
export function effectUniforms(effects) {
  const on = (id) => !!effects?.[id]?.enabled;
  const mode = on("interpolation") ? effects.interpolation.params.mode : "smooth";
  return {
    interpolation: mode === "pixel" ? 0 : mode === "sharp" ? 2 : 1,
    clipping: on("clipping") ? 1 : 0,
    contours: on("contours") ? effects.contours.params.levels : 0,
    relief: on("relief") ? effects.relief.params.strength : 0,
    reliefAngle: effects?.relief?.params.angle ?? 315,
    // tone curve: 0 off, 1 sigmoid, 2 log, 3 square root (a sigmoid of contrast 0 is the identity: off)
    tone: on("tone") ? ({ sigmoid: effects.tone.params.contrast === 0 ? 0 : 1, log: 2, sqrt: 3 }[effects.tone.params.mode] ?? 0) : 0,
    toneContrast: effects?.tone?.params.contrast ?? 0,
    toneMidpoint: effects?.tone?.params.midpoint ?? 0.5,
    equalise: on("equalise") ? effects.equalise.params.strength : 0,
  };
}
