// How processing tasks and TIFF-stack levels are described to people (the TIFF dialog and the Processing page).
// Pure functions, no DOM: tests/task-format.test.mjs.

import { lowerLabel, tr } from "./i18n.js";

const UNITS = { um: "\u00b5m", "\u03bcm": "\u00b5m", nm: "nm", mm: "mm", cm: "cm", m: "m" };

/** "Full resolution", "1/2 resolution", "1/4 resolution" ... for a pyramid level (each level halves every side). */
export function levelLabel(level) {
  return level <= 0 ? tr("Full resolution") : tr("1/{x} resolution", { x: 2 ** level });
}

/** "10 \u00d7 10 \u00d7 20 \u00b5m" from [x, y, z] and the volume's unit ("" when there is no unit). */
export function formatVoxelSize(size, unit) {
  if (!Array.isArray(size) || size.length < 3) return "";
  const num = (v) => String(Number(v.toPrecision(4)));
  const u = unit ? ` ${UNITS[String(unit).toLowerCase()] || unit}` : "";
  const same = size[0] === size[1] && size[1] === size[2];
  return (same ? num(size[0]) : size.slice(0, 3).map(num).join(" \u00d7 ")) + u;
}

/** "isotropic voxel size 10 \u00b5m" (all three sides equal) or "voxel size 10 \u00d7 10 \u00d7 20 \u00b5m"; "" without a size. */
export function describeVoxelSize(size, unit) {
  const text = formatVoxelSize(size, unit);
  if (!text) return "";
  return `${size[0] === size[1] && size[1] === size[2] ? tr("isotropic voxel size") : tr("voxel size")} ${text}`;
}

/** The level a person most likely wants: the finest whose stack is at most `limit` bytes and may be requested;
 *  when none is, the coarsest that may be. null when nothing may be requested. */
export function pickDefaultLevel(levels, limit = 1024 ** 3) {
  const allowed = levels.filter((l) => l.allowed !== false);
  if (!allowed.length) return null;
  const fits = allowed.filter((l) => l.bytes <= limit);
  return (fits.length ? fits[0] : allowed[allowed.length - 1]).level;
}

/** "23 h 10 min left", "45 min left", "less than a minute left", or "expired" for an ISO time. */
export function timeLeft(iso, now = Date.now()) {
  if (!iso) return "";
  const ms = Date.parse(iso) - now;
  if (!(ms > 0)) return "expired";
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return tr("less than a minute left");
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days >= 1) return tr("{days} d {hours} h left", { days, hours });
  if (hours >= 1) return tr("{hours} h {x} min left", { hours, x: minutes % 60 });
  return tr("{minutes} min left", { minutes });
}

/** 0..100 for a task that reports progress (done / total slices), or null when it does not (yet). */
export function taskPercent(task) {
  if (!task || !(task.progress_total > 0)) return null;
  return Math.max(0, Math.min(100, Math.floor((100 * task.progress_done) / task.progress_total)));
}

const KINDS = { tiff_export: tr("TIFF stack"), filter_volume: tr("Filtered dataset"), register_volumes: tr("Registration"), volume_mesh: tr("Mesh from volume"), region_stats: tr("Region statistics"), region_grow: tr("Region growing"), region_import: tr("Region import"), pores: tr("Pore analysis") };

/** What a task is, for a list: "TIFF stack \u00b7 full resolution". */
export function taskTitle(task) {
  const kind = KINDS[task.kind] || task.kind;
  if (task.kind === "tiff_export") return `${kind} \u00b7 ${lowerLabel(levelLabel(Number(task.params && task.params.level) || 0))}`;
  if (task.kind === "filter_volume") {
    const filters = (task.params && task.params.filters) || [];
    return `${kind} \u00b7 ${filters.join(", ") || tr("copy")} \u00b7 ${lowerLabel(levelLabel(Number(task.params && task.params.level) || 0))}`;
  }
  if (task.kind === "volume_mesh") {
    return `${kind} \u00b7 ${(task.params && task.params.mesh_title) || tr("mesh")} \u00b7 ${lowerLabel(levelLabel(Number(task.params && task.params.level) || 0))}`;
  }
  if (task.kind === "register_volumes") return `${kind} \u00b7 ${(task.params && task.params.comparison_title) || tr("comparison")}`;
  if (task.kind === "region_import") return `${kind} \u00b7 ${(task.params && task.params.filename) || tr("labels")}`;
  if (task.kind === "region_stats" || task.kind === "region_grow" || task.kind === "pores") {
    return `${kind} \u00b7 ${(task.params && task.params.region_name) || tr("region")} \u00b7 ${lowerLabel(levelLabel(Number(task.params && task.params.level) || 0))}`;
  }
  return kind;
}

/** A task of a region (Tools > Regions): its statistics, growing it through the volume, or importing regions
 * from a label volume. No file; params.result has {count, mean, volume, ...} ({regions: [ids], level} for an import). */
export function isRegionStatsTask(task) {
  return !!task && (task.kind === "region_stats" || task.kind === "region_grow" || task.kind === "region_import" || task.kind === "pores");
}

/** The automatic registration of a comparison (its result is a transform, offered in the compare view). */
export function isRegistrationTask(task) {
  return !!task && task.kind === "register_volumes";
}

const fmtUm = (um) => (Math.abs(um) >= 1e4 ? `${+(um / 1000).toPrecision(3)} mm` : `${+um.toPrecision(3)} \u00b5m`);

/**
 * What a registration found, in a sentence: "Similarity 0.256 \u2192 0.938 (correlation): B turned 6.7\u00b0 and moved
 * 55.2 \u00b5m." ("" without a result).
 */
export function registrationSummary(result) {
  if (!result) return "";
  const name = result.metric === "mi" ? tr("mutual information") : tr("correlation");
  const sim = (v) => (Number.isFinite(v) ? v.toFixed(3) : "\u2013");
  if (!result.improved) return tr("The alignment could not be improved (similarity {sim}, {name}): it may be too far off for the search, or already as good as the data allows.", { sim: sim(result.before), name });
  const scale = result.scale_change != null && Math.abs(result.scale_change - 1) > 1e-4 ? `, scaled \u00d7${+result.scale_change.toFixed(4)}` : "";
  return tr("Similarity {sim} → {sim2} ({name}): B turned {x}° and moved {fmtUm}{scale}.", { sim: sim(result.before), sim2: sim(result.after), name, x: +(result.turn_deg ?? 0).toFixed(2), fmtUm: fmtUm(result.shift_um ?? 0), scale });
}

/** Tasks whose result is a new dataset, not a file to download. */
export function isDatasetTask(task) {
  return !!task && (task.kind === "filter_volume" || task.kind === "volume_mesh");
}

/** A mesh made from a volume (its task's volume is the SOURCE; params.mesh_id is the new mesh). */
export function isMeshTask(task) {
  return !!task && task.kind === "volume_mesh";
}

/** The last line of a task's log without its time ("Failed: ..."), for the reason a task failed. */
export function lastLogMessage(task) {
  const lines = (task && task.status_log) || [];
  return lines.length ? lines[lines.length - 1].replace(/^\d{2}:\d{2}:\d{2}\s+/, "") : "";
}
