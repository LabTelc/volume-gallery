// "Create dataset" of the Filter layout: what is decided without a DOM. The chain tuned on the screen is applied by the
// server to every slice of the volume (backend/app/helpers/filter_volume.py) and saved as a new volume in the same
// project. Unit-tested in tests/filter-dataset.test.mjs.
import { tr } from "../i18n.js";
import { serializeChain } from "./filter-chain.js";

/** The Filter layout is for everybody who has an account: guests of a share link and signed-out visitors do not get it. */
export function canUseFilter(role) {
  return role === "admin" || role === "editor" || role === "reader";
}

/** The layouts the slice views must not enter for this role (see SliceState's `blockedLayouts`). */
export function blockedLayoutsFor(role) {
  return canUseFilter(role) ? [] : ["filter"];
}

/** The filters that cost a lot per slice (the panel's T3 filters): a whole volume of them is worth a confirmation. */
export function heavyFilterIds(chain, heavyIds) {
  return chain.items.filter((it) => it.enabled && heavyIds.has(it.id)).map((it) => it.id);
}

/** The names of what a chain does, in order: the slab (when it is thicker than one slice) and each enabled filter. The same
 *  rule as describe() in backend/app/helpers/slice_filters.py, which names the dataset when the person gives no name. */
export function chainNames(chain) {
  const names = chain.items.filter((it) => it.enabled).map((it) => it.id);
  if (chain.source && chain.source.thickness > 1) names.unshift("slab");
  return names;
}

/** "Scan A_(median, gaussian)": the name a new dataset gets unless the person chooses one (at most 120 characters). */
export function defaultDatasetName(title, chain) {
  return `${title}_(${chainNames(chain).join(", ")})`.slice(0, 120);
}

/** True when the chain would change something: a filter is on, or the slab is thicker than one slice. */
export function chainHasWork(chain) {
  return chain.items.some((it) => it.enabled) || (chain.source && chain.source.thickness > 1);
}

/** The region typed into the panel as the server wants it: {x0, x1, y0, y1, z0, z1} with only the numbers that were given
 *  (a missing one is the whole extent), or null when nothing was given. `values`: the same keys, as strings or numbers. */
export function regionFromInputs(values) {
  const out = {};
  for (const key of ["x0", "x1", "y0", "y1", "z0", "z1"]) {
    const raw = values?.[key];
    if (raw === undefined || raw === null || `${raw}`.trim() === "") continue;
    const n = Math.floor(Number(raw));
    if (Number.isFinite(n)) out[key] = Math.max(0, n);
  }
  return Object.keys(out).length ? out : null;
}

/** What share of a level's voxels a region keeps (1 for none). `dims`: [x, y, z] of the level. */
export function regionShare(region, dims) {
  if (!region) return 1;
  const [w, h, d] = dims;
  const span = (lo, hi, n) => Math.max(0, Math.min(n, hi ?? n) - Math.max(0, lo ?? 0));
  return (span(region.x0, region.x1, w) * span(region.y0, region.y1, h) * span(region.z0, region.z1, d)) / (w * h * d);
}

/** "40 s", "12 min", "3 h 20 min": how long a copy is expected to take, in words. */
export function formatDuration(seconds) {
  if (!(seconds > 0)) return tr("a moment");
  if (seconds < 90) return `${Math.max(1, Math.round(seconds))} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return tr("{minutes} min", { minutes });
  const h = Math.floor(minutes / 60);
  return minutes % 60 ? tr("{h} h {x} min", { h, x: minutes % 60 }) : `${h} h`;
}

/** The body of POST /api/processing/filter-volume/{id} (and of .../estimate, which ignores the name). `window`: the window on
 *  the screen ({center, width}); `region`: see regionFromInputs. */
export function requestBody(chain, level, title, window, region = null) {
  const body = { chain: serializeChain(chain), level };
  if (region) body.region = region;
  const name = (title || "").trim();
  if (name) body.title = name;
  if (window && window.width > 0) body.window = { center: window.center, width: window.width };
  return body;
}

const GB = 1024 ** 3;
const fmt = (n) => (n >= GB ? `${(n / GB).toFixed(n >= 10 * GB ? 0 : 1)} GB` : n >= 1024 ** 2 ? `${Math.round(n / 1024 ** 2)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** What the person may still use, in a sentence ("" when nothing is limited). `quota` is FilterVolumeOptions.quota. */
export function budgetText(quota) {
  if (!quota) return "";
  const parts = [];
  if (quota.user_limit != null) parts.push(tr("You have {fmt} of {fmt2} left for your copies.", { fmt: fmt(Math.max(0, quota.user_limit - quota.user_used)), fmt2: fmt(quota.user_limit) }));
  if (quota.max_seconds != null) parts.push(tr("One copy may take at most {formatDuration}.", { formatDuration: formatDuration(quota.max_seconds) }));
  if (quota.project_limit != null) parts.push(tr("This project has {fmt} of {fmt2} left for copies.", { fmt: fmt(Math.max(0, quota.project_limit - quota.project_used)), fmt2: fmt(quota.project_limit) }));
  return parts.join(" ");
}

/** One line for a level in the list: "Level 1 · 1024 × 1024 × 900 · about 1.2 GB" (the reason follows when it may not be chosen). */
export function levelOptionText(level) {
  const [x, y, z] = level.dimensions;
  const base = tr("{x} \u00b7 {x2} \u00d7 {y} \u00d7 {z} \u00b7 about {fmt}", {
    x: level.level === 0 ? tr("Full resolution") : tr("1/{x} resolution", { x: 2 ** level.level }), x2: x, y, z, fmt: fmt(level.estimated_bytes),
  });
  return level.allowed ? base : tr("{base} (not now)", { base });
}

/** The level to start from: the server's default when it is allowed, else the finest allowed, else null. */
export function pickLevel(options) {
  if (!options || !options.levels) return null;
  const ok = (l) => options.levels.find((x) => x.level === l && x.allowed);
  if (ok(options.default_level)) return options.default_level;
  const first = options.levels.find((l) => l.allowed);
  return first ? first.level : null;
}

/** How a filtered copy says where it comes from: "median, gaussian · 1/2 resolution" (null for a volume that is not a copy).
 *  `v` is a VolumeRead (derived_from_id, derived_filters, derived_level). */
export function provenanceText(v) {
  if (!v || !v.derived_from_id) return null;
  const level = Number(v.derived_level) || 0;
  const filters = (v.derived_filters || []).join(", ") || tr("copy");
  return `${filters} \u00b7 ${level === 0 ? tr("full resolution") : tr("1/{x} resolution", { x: 2 ** level })}`;
}

/** What the new dataset's task says while it is made, for the line under the button. */
export function progressText(task) {
  if (!task) return "";
  if (task.status === "failed") return tr("Failed");
  if (task.status === "ready") return tr("Ready");
  if (task.status === "queued") return tr("Waiting for its turn…");
  const pct = task.progress_total > 0 ? Math.floor((100 * task.progress_done) / task.progress_total) : 0;
  return tr("Working… {pct} %", { pct });
}
