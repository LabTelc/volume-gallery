// The address of the compare view (viewers/compare.html), so a comparison can be shared by link like the other views:
//
//   ?cmp=<id>          the comparison (a project's short link adds id=<project>, which this page ignores)
//   &mode=side|blend|swipe|diff   side by side (default), B laid over A with `mix` opacity, a divider at `split`
//                      (0..1 of the width) with A on the left and B on the right, or the difference of the two
//   &mix=0.5 &split=0.5
//   &unlink=1          B's views move on their own (default: linked through the alignment)
//   &align=1           the "Align datasets" panel is open (editors)
//   ...                everything else is the slice views' own state of volume A (cursor, ang, roll, layout, ...;
//                      see SliceState.toParams): B's follows from it through the alignment.

export const MODES = ["side", "blend", "swipe", "diff"];
const OWN = ["cmp", "id", "mode", "mix", "split", "unlink", "align"];
const DEFAULTS = { mode: "side", mix: 0.5, split: 0.5, linked: true, align: false };

const get = (params, k) => (params instanceof URLSearchParams ? params.get(k) : params[k]) ?? null;
const unit = (v, fallback) => {
  const n = Number(v);
  return v !== null && v !== "" && Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : fallback;
};

/** The compare view's own settings from the page's query (unknown or malformed values: the defaults). */
export function decodeCompareState(params) {
  const id = Number(get(params, "cmp"));
  const mode = get(params, "mode");
  return {
    cmp: Number.isInteger(id) && id > 0 ? id : null,
    mode: MODES.includes(mode) ? mode : DEFAULTS.mode,
    mix: unit(get(params, "mix"), DEFAULTS.mix),
    split: unit(get(params, "split"), DEFAULTS.split),
    linked: get(params, "unlink") !== "1",
    align: get(params, "align") === "1",
  };
}

/** The slice views' part of the query: everything that is not the compare view's own. */
export function sliceParamsOf(params) {
  const out = new URLSearchParams();
  const entries = params instanceof URLSearchParams ? params.entries() : Object.entries(params);
  for (const [k, v] of entries) if (!OWN.includes(k)) out.set(k, v);
  return out;
}

/** The query string (without "?") for the compare view's settings and volume A's slice state. */
export function encodeCompareState(state, sliceParams = {}) {
  const q = new URLSearchParams();
  q.set("cmp", String(state.cmp));
  if (state.mode && state.mode !== DEFAULTS.mode && MODES.includes(state.mode)) q.set("mode", state.mode);
  if ((state.mode === "blend" || state.mode === "diff") && Math.abs(state.mix - DEFAULTS.mix) > 1e-3) q.set("mix", String(+state.mix.toFixed(3)));
  if (state.mode === "swipe" && Math.abs(state.split - DEFAULTS.split) > 1e-3) q.set("split", String(+state.split.toFixed(3)));
  if (state.linked === false) q.set("unlink", "1");
  if (state.align) q.set("align", "1");
  const entries = sliceParams instanceof URLSearchParams ? sliceParams.entries() : Object.entries(sliceParams);
  for (const [k, v] of entries) if (!OWN.includes(k) && v !== undefined && v !== null) q.set(k, String(v));
  return q.toString();
}
