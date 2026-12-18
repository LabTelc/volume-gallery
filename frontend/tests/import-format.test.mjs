// The imports on the Queue page: the browser's record of uploads being sent, and how the server's imports are described.
import test from "node:test";
import assert from "node:assert/strict";
import {
  SENDING_KEY, STALE_MS, KEEP_FAILED_MS, startSending, updateSending, finishSending, failSending, forgetSending, readSending,
  sendingPercent, lastLogLine, importPercent, importLink, importState, isActiveImport, kindLabel,
} from "../js/import-format.js";

function memoryStorage() {
  const data = new Map();
  return {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => data.set(k, String(v)),
    removeItem: (k) => data.delete(k),
    raw: data,
  };
}

test("a send is recorded, updated and removed when the server has the dataset", () => {
  const s = memoryStorage();
  const id = startSending(s, { kind: "volume", title: "CT scan", total: 1000, user: "ed" }, 1000);
  let [rec] = readSending(s, "ed", 1000);
  assert.equal(rec.state, "sending");
  assert.equal(sendingPercent(rec), 0);

  updateSending(s, id, 250, 2000);
  [rec] = readSending(s, "ed", 2000);
  assert.equal(rec.loaded, 250);
  assert.equal(sendingPercent(rec), 25);

  updateSending(s, id, 5000, 2500);   // never more than the total
  assert.equal(readSending(s, "ed", 2500)[0].loaded, 1000);

  finishSending(s, id);
  assert.deepEqual(readSending(s, "ed", 3000), []);
  assert.equal(s.raw.has(SENDING_KEY), false);
});

test("only the records of the signed-in person are shown", () => {
  const s = memoryStorage();
  startSending(s, { kind: "mesh", title: "A", total: 10, user: "ed" }, 1000);
  startSending(s, { kind: "mesh", title: "B", total: 10, user: "other" }, 1000);
  assert.deepEqual(readSending(s, "ed", 1000).map((r) => r.title), ["A"]);
});

test("a send nobody updates any more is interrupted, and goes after a week", () => {
  const s = memoryStorage();
  startSending(s, { kind: "pointcloud", title: "Cloud", total: 10, user: "ed" }, 0);
  assert.equal(readSending(s, "ed", STALE_MS - 1)[0].state, "sending");
  assert.equal(readSending(s, "ed", STALE_MS + 1)[0].state, "interrupted");
  assert.deepEqual(readSending(s, "ed", KEEP_FAILED_MS + 1), []);
  assert.equal(s.raw.has(SENDING_KEY), false, "pruned from storage");
});

test("a failed send keeps its message until removed", () => {
  const s = memoryStorage();
  const id = startSending(s, { kind: "volume", title: "V", total: 10, user: "ed" }, 0);
  failSending(s, id, "Network error during upload", 100);
  const [rec] = readSending(s, "ed", 10 * STALE_MS);
  assert.equal(rec.state, "failed");
  assert.equal(rec.message, "Network error during upload");
  forgetSending(s, id);
  assert.deepEqual(readSending(s, "ed", 10 * STALE_MS), []);
});

test("broken or missing storage contents read as nothing", () => {
  const s = memoryStorage();
  s.setItem(SENDING_KEY, "{not json");
  assert.deepEqual(readSending(s, "ed"), []);
  s.setItem(SENDING_KEY, JSON.stringify({ a: 1 }));
  assert.deepEqual(readSending(s, "ed"), []);
  assert.equal(sendingPercent({ total: 0, loaded: 0 }), null);
});

test("the last log line loses its time; a count in it is the progress", () => {
  const item = { status: "processing", status_log: ["10:00:00  Upload received", "10:00:05  Packed 3/40 bricks"] };
  assert.equal(lastLogLine(item), "Packed 3/40 bricks");
  assert.equal(importPercent(item), 7);
  assert.equal(importPercent({ status: "processing", status_log: ["10:00:00  Extracting TIFF archive"] }), null);
  assert.equal(importPercent({ status: "failed", status_log: ["10:00:00  Packed 3/40 bricks"] }), null);
  assert.equal(lastLogLine({ status_log: [] }), "");
});

test("an import leads to its viewer when ready, else to its project", () => {
  assert.equal(importLink({ kind: "volume", id: 4, status: "ready", project_id: 2 }), "/viewers/volume.html?id=4");
  assert.equal(importLink({ kind: "pointcloud", id: 5, status: "ready" }), "/viewers/pointcloud.html?id=5");
  assert.equal(importLink({ kind: "mesh", id: 6, status: "ready", volume_id: 4 }), "/viewers/volume.html?id=4");
  assert.equal(importLink({ kind: "mesh", id: 6, status: "processing", project_id: 2 }), "/project.html?id=2");
  assert.equal(importLink({ kind: "mesh", id: 6, status: "failed" }), "/index.html");
});

test("states and kinds read as words", () => {
  assert.equal(importState({ status: "uploaded" }), "waiting");
  assert.equal(importState({ status: "processing" }), "converting");
  assert.equal(isActiveImport({ status: "processing" }), true);
  assert.equal(isActiveImport({ status: "ready" }), false);
  assert.equal(kindLabel("pointcloud"), "Point cloud");
});
