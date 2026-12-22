import test from "node:test";
import assert from "node:assert/strict";
import { levelLabel, formatVoxelSize, describeVoxelSize, pickDefaultLevel, timeLeft, taskPercent, taskTitle, lastLogMessage, isRegistrationTask, isRegionStatsTask, registrationSummary } from "../js/task-format.js";

test("level labels", () => {
  assert.equal(levelLabel(0), "Full resolution");
  assert.equal(levelLabel(1), "1/2 resolution");
  assert.equal(levelLabel(3), "1/8 resolution");
});

test("voxel size", () => {
  assert.equal(formatVoxelSize([10, 10, 10], "um"), "10 \u00b5m");
  assert.equal(formatVoxelSize([10, 10, 20], "um"), "10 \u00d7 10 \u00d7 20 \u00b5m");
  assert.equal(formatVoxelSize([0.0123456, 0.0123456, 0.0123456], "mm"), "0.01235 mm");
  assert.equal(formatVoxelSize([1, 1, 1], ""), "1");
  assert.equal(formatVoxelSize([2, 2, 2], "furlong"), "2 furlong");
  assert.equal(formatVoxelSize(null, "mm"), "");
});

test("the default level is the finest one of at most a gigabyte", () => {
  const G = 1024 ** 3;
  const levels = [{ level: 0, bytes: 40 * G }, { level: 1, bytes: 5 * G }, { level: 2, bytes: 0.6 * G }, { level: 3, bytes: 0.1 * G }];
  assert.equal(pickDefaultLevel(levels), 2);
  assert.equal(pickDefaultLevel([{ level: 0, bytes: 0.2 * G }, { level: 1, bytes: 0.02 * G }]), 0);
  assert.equal(pickDefaultLevel([{ level: 0, bytes: 9 * G }, { level: 1, bytes: 3 * G }]), 1); // none fits: the coarsest
  assert.equal(pickDefaultLevel([{ level: 0, bytes: 9 * G, allowed: false }, { level: 1, bytes: 0.5 * G }]), 1);
  assert.equal(pickDefaultLevel([{ level: 0, bytes: 9 * G, allowed: false }]), null);
});

test("time left", () => {
  const now = Date.parse("2026-11-25T12:00:00Z");
  const at = (ms) => new Date(now + ms).toISOString();
  assert.equal(timeLeft(at(23 * 3600e3 + 10 * 60e3), now), "23 h 10 min left");
  assert.equal(timeLeft(at(45 * 60e3), now), "45 min left");
  assert.equal(timeLeft(at(20e3), now), "less than a minute left");
  assert.equal(timeLeft(at(50 * 3600e3), now), "2 d 2 h left");
  assert.equal(timeLeft(at(-1000), now), "expired");
  assert.equal(timeLeft(null, now), "");
});

test("progress", () => {
  assert.equal(taskPercent({ progress_done: 35, progress_total: 70 }), 50);
  assert.equal(taskPercent({ progress_done: 70, progress_total: 70 }), 100);
  assert.equal(taskPercent({ progress_done: 0, progress_total: 0 }), null);
  assert.equal(taskPercent(null), null);
});

test("titles and failure reasons", () => {
  assert.equal(taskTitle({ kind: "tiff_export", params: { level: 2 } }), "TIFF stack \u00b7 1/4 resolution");
  assert.equal(taskTitle({ kind: "tiff_export", params: {} }), "TIFF stack \u00b7 full resolution");
  assert.equal(taskTitle({ kind: "something_new", params: {} }), "something_new");
  assert.equal(lastLogMessage({ status_log: ["12:00:01  Queued", "12:00:09  Failed: no space"] }), "Failed: no space");
  assert.equal(lastLogMessage({ status_log: [] }), "");
});

test("describeVoxelSize says whether the voxel is isotropic", () => {
  assert.equal(describeVoxelSize([10, 10, 10], "um"), "isotropic voxel size 10 \u00b5m");
  assert.equal(describeVoxelSize([10, 10, 20], "um"), "voxel size 10 \u00d7 10 \u00d7 20 \u00b5m");
  assert.equal(describeVoxelSize(null, "um"), "");
});

test("a registration is named after its comparison and summed up in a sentence", () => {
  const task = { kind: "register_volumes", params: { comparison_title: "A \u2194 B" } };
  assert.equal(taskTitle(task), "Registration \u00b7 A \u2194 B");
  assert.ok(isRegistrationTask(task) && !isRegistrationTask({ kind: "tiff_export" }));
  assert.equal(registrationSummary({ improved: true, metric: "ncc", before: 0.25617, after: 0.93825, turn_deg: 6.712, shift_um: 55.21, scale_change: 1 }),
    "Similarity 0.256 \u2192 0.938 (correlation): B turned 6.71\u00b0 and moved 55.2 \u00b5m.");
  assert.match(registrationSummary({ improved: true, metric: "mi", before: 1.06, after: 1.24, turn_deg: 1, shift_um: 12500, scale_change: 1.0123 }),
    /mutual information.*12\.5 mm, scaled \u00d71\.0123\.$/);
  assert.match(registrationSummary({ improved: false, metric: "ncc", before: 0.3 }), /could not be improved \(similarity 0\.300, correlation\)/);
  assert.equal(registrationSummary(null), "");
});

test("a mesh made from a volume is a dataset task with its own title", async () => {
  const { taskTitle, isDatasetTask, isMeshTask } = await import("../js/task-format.js");
  const t = { kind: "volume_mesh", params: { mesh_title: "Bone", level: 1 } };
  assert.equal(taskTitle(t), "Mesh from volume \u00b7 Bone \u00b7 1/2 resolution");
  assert.ok(isDatasetTask(t) && isMeshTask(t));
  assert.ok(!isMeshTask({ kind: "filter_volume" }));
});

test("the statistics of a region are a task named after the region, with no file and no dataset", async () => {
  const { taskTitle, isDatasetTask, isMeshTask } = await import("../js/task-format.js");
  const t = { kind: "region_stats", params: { region_name: "Pore 1", level: 0 } };
  assert.equal(taskTitle(t), "Region statistics \u00b7 Pore 1 \u00b7 full resolution");
  assert.equal(taskTitle({ kind: "region_grow", params: { region_name: "Blob", level: 1 } }), "Region growing \u00b7 Blob \u00b7 1/2 resolution");
  assert.ok(isRegionStatsTask({ kind: "region_grow" }));
  assert.ok(isRegionStatsTask({ kind: "region_import" }));
  assert.equal(taskTitle({ kind: "region_import", params: { filename: "seg.nrrd" } }), "Region import \u00b7 seg.nrrd");
  assert.ok(!isDatasetTask(t) && !isMeshTask(t));
});
