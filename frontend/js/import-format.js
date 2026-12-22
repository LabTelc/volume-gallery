// Imports on the Queue page: uploaded volumes, meshes and point clouds while they are sent, wait and convert, and for a
// while after (GET /api/processing/imports keeps a ready one a day and a failed one a week).
//
// The server only learns about an upload once the browser has sent every file, so the sending itself is recorded here,
// in this browser's localStorage: the Upload page writes a record when it starts, updates it while bytes go out and
// removes it once the server has the dataset. The Queue page (in any tab of this browser) reads the records. A record
// that stops being updated (the Upload page was closed or reloaded mid-send) shows as interrupted.
// Pure functions, no DOM; `storage` is localStorage or anything with getItem/setItem: tests/import-format.test.mjs.

import { tr } from "./i18n.js";

export const SENDING_KEY = "vg-sending-uploads";
export const STALE_MS = 30 * 1000;               // a sending record not touched for this long is interrupted
export const KEEP_FAILED_MS = 7 * 24 * 3600 * 1000;   // like a failed import on the server: a week

const KIND_LABELS = { volume: tr("Volume"), mesh: tr("Mesh"), pointcloud: tr("Point cloud") };
const VIEWERS = { volume: "/viewers/volume.html", mesh: "/viewers/mesh.html", pointcloud: "/viewers/pointcloud.html" };

export function kindLabel(kind) {
  return KIND_LABELS[kind] || kind;
}

function load(storage) {
  try {
    const list = JSON.parse(storage.getItem(SENDING_KEY) || "[]");
    return Array.isArray(list) ? list.filter((r) => r && typeof r === "object" && r.id) : [];
  } catch (_) {
    return [];
  }
}

function save(storage, list) {
  try {
    if (list.length) storage.setItem(SENDING_KEY, JSON.stringify(list));
    else storage.removeItem(SENDING_KEY);
  } catch (_) { /* storage full or switched off: the Queue just does not show the sending */ }
}

/** Records an upload the Upload page starts sending; returns its id. */
export function startSending(storage, { kind, title, total = 0, user = "", projectId = null }, now = Date.now()) {
  const id = `${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const list = load(storage);
  list.push({ id, kind, title: title || "", user, projectId, total, loaded: 0, state: "sending", startedAt: now, updatedAt: now });
  save(storage, list);
  return id;
}

function change(storage, id, fields, now) {
  const list = load(storage);
  const rec = list.find((r) => r.id === id);
  if (!rec) return;
  Object.assign(rec, fields, { updatedAt: now });
  save(storage, list);
}

/** How far the sending has got (bytes). Also the heartbeat: call it now and then even when nothing moved. */
export function updateSending(storage, id, loaded, now = Date.now()) {
  const list = load(storage);
  const rec = list.find((r) => r.id === id);
  if (!rec) return;
  if (loaded != null) rec.loaded = Math.max(0, Math.min(rec.total || loaded, loaded));
  rec.updatedAt = now;
  save(storage, list);
}

/** The server has the dataset: the Queue lists it from the server from now on. */
export function finishSending(storage, id) {
  save(storage, load(storage).filter((r) => r.id !== id));
}

/** Sending (or creating the dataset) failed with `message`. */
export function failSending(storage, id, message, now = Date.now()) {
  change(storage, id, { state: "failed", message: String(message || tr("Upload failed")) }, now);
}

export const forgetSending = finishSending;

/** The records of `user` to show, oldest dropped: a record still "sending" that has not been touched for STALE_MS
 *  is "interrupted"; failed and interrupted ones go after KEEP_FAILED_MS. Prunes storage of what has gone. */
export function readSending(storage, user, now = Date.now()) {
  const all = load(storage);
  const kept = [];
  const shown = [];
  for (const rec of all) {
    const age = now - (rec.updatedAt || 0);
    const state = rec.state === "sending" && age > STALE_MS ? "interrupted" : rec.state;
    if (state !== "sending" && age > KEEP_FAILED_MS) continue;
    kept.push(rec);
    if ((rec.user || "") === (user || "")) shown.push({ ...rec, state });
  }
  if (kept.length !== all.length) save(storage, kept);
  return shown.sort((a, b) => b.startedAt - a.startedAt);
}

/** 0..100 of a sending record, or null when its size is unknown. */
export function sendingPercent(rec) {
  if (!rec || !(rec.total > 0)) return null;
  return Math.max(0, Math.min(100, Math.floor((100 * rec.loaded) / rec.total)));
}

/** The last line of an import's log without its time ("10:00:05  Packed 3/40 bricks" -> "Packed 3/40 bricks"). */
export function lastLogLine(item) {
  const lines = item?.status_log || [];
  const line = lines.length ? String(lines[lines.length - 1]) : "";
  return line.replace(/^\d{1,2}:\d{2}:\d{2}\s+/, "").trim();
}

/** 0..100 when the converter's last line counts something ("Packed 3/40 bricks"), else null. */
export function importPercent(item) {
  if (!item || item.status !== "processing") return null;
  const m = /(\d+)\s*\/\s*(\d+)/.exec(lastLogLine(item));
  if (!m || !(Number(m[2]) > 0)) return null;
  return Math.max(0, Math.min(100, Math.floor((100 * Number(m[1])) / Number(m[2]))));
}

/** Where an import's line leads: its viewer once it is ready (a mesh uploaded with a volume: that volume's), else its
 *  project, where its status and log are shown. */
export function importLink(item) {
  if (item.status === "ready") {
    if (item.kind === "mesh" && item.volume_id) return `${VIEWERS.volume}?id=${item.volume_id}`;
    return `${VIEWERS[item.kind] || VIEWERS.volume}?id=${item.id}`;
  }
  return item.project_id ? `/project.html?id=${item.project_id}` : "/index.html";
}

/** "waiting", "converting", "ready", "failed" for an import's status. */
export function importState(item) {
  return { uploaded: "waiting", processing: "converting", ready: "ready", failed: "failed" }[item.status] || item.status;
}

export function isActiveImport(item) {
  return item.status === "uploaded" || item.status === "processing";
}
