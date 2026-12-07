import test from "node:test";
import assert from "node:assert/strict";
import { addFilter, createChain, setParam } from "../js/slice/filter-chain.js";
import { SliceState } from "../js/slice/cursor.js";
import {
  blockedLayoutsFor, budgetText, canUseFilter, chainHasWork, chainNames, defaultDatasetName, heavyFilterIds, levelOptionText, pickLevel,
  progressText, requestBody,
} from "../js/slice/filter-dataset.js";
import { isDatasetTask, taskTitle } from "../js/task-format.js";

const withFilters = (...ids) => ids.reduce((c, id) => addFilter(c, id), createChain());

test("the Filter layout is for everybody with an account, not for guests", () => {
  for (const role of ["admin", "editor", "reader"]) assert.equal(canUseFilter(role), true, role);
  for (const role of ["guest", null, undefined, ""]) assert.equal(canUseFilter(role), false, String(role));
  assert.deepEqual(blockedLayoutsFor("reader"), []);
  assert.deepEqual(blockedLayoutsFor("guest"), ["filter"]);
});

test("a blocked layout cannot be entered, however it is asked for", () => {
  const make = (blocked, layout) => new SliceState({ dims: { x: 64, y: 64, z: 64 }, spacing: [1, 1, 1], dtype: "uint16", layout, blockedLayouts: blocked });
  const guest = make(["filter"], "filter"); // a link that opens the Filter layout
  assert.equal(guest.layout, "3d");
  guest.setLayout("filter");
  assert.equal(guest.layout, "3d");
  guest.applyParams(new URLSearchParams("layout=filter"));
  assert.notEqual(guest.layout, "filter");
  guest.setLayout("xy");
  assert.equal(guest.layout, "xy");
  const reader = make([], "3d");
  reader.setLayout("filter");
  assert.equal(reader.layout, "filter");
});

test("the dataset is named after the volume and the filters, as the server names it", () => {
  const chain = withFilters("median", "gaussian");
  assert.deepEqual(chainNames(chain), ["median", "gaussian"]);
  assert.equal(defaultDatasetName("Scan A", chain), "Scan A_(median, gaussian)");
  const off = { ...chain, items: chain.items.map((it, i) => (i === 0 ? { ...it, enabled: false } : it)) };
  assert.equal(defaultDatasetName("Scan A", off), "Scan A_(gaussian)");
  const slab = { ...chain, source: { ...chain.source, thickness: 5 } };
  assert.equal(defaultDatasetName("Scan A", slab), "Scan A_(slab, median, gaussian)");
  assert.equal(defaultDatasetName("x".repeat(200), chain).length, 120);
});

test("an empty chain has no work to do", () => {
  assert.equal(chainHasWork(createChain()), false);
  assert.equal(chainHasWork(withFilters("median")), true);
  const slab = createChain();
  assert.equal(chainHasWork({ ...slab, source: { ...slab.source, thickness: 3 } }), true);
});

test("the request carries the chain, the level, the name and the window", () => {
  const chain = setParam(withFilters("gaussian"), withFilters("gaussian").items[0].uid, "sigma", 2.5);
  const body = requestBody(chain, 2, "  My copy ", { center: 1000, width: 400 });
  assert.equal(body.level, 2);
  assert.equal(body.title, "My copy");
  assert.deepEqual(body.window, { center: 1000, width: 400 });
  assert.equal(body.chain.items[0].id, "gaussian");
  assert.equal(body.chain.items[0].params.sigma, 2.5);
  assert.equal("title" in requestBody(chain, 0, "  ", null), false);
  assert.equal("window" in requestBody(chain, 0, "", { center: 1, width: 0 }), false);
});

test("slow filters are named so that a whole volume of them can be confirmed", () => {
  const heavy = new Set(["nlm", "tv"]);
  assert.deepEqual(heavyFilterIds(withFilters("median", "nlm"), heavy), ["nlm"]);
  assert.deepEqual(heavyFilterIds(withFilters("median"), heavy), []);
});

test("budget and level texts", () => {
  const G = 1024 ** 3;
  assert.equal(budgetText({ user_limit: 20 * G, user_used: 5 * G, project_limit: null }), "You have 15 GB of 20 GB left for your copies.");
  assert.equal(budgetText({ user_limit: null, project_limit: 100 * G, project_used: 99.5 * G }), "This project has 512 MB of 100 GB left for copies.");
  assert.equal(budgetText({ user_limit: null, project_limit: null }), "");
  assert.equal(levelOptionText({ level: 1, dimensions: [10, 20, 30], estimated_bytes: 1.5 * G, allowed: true }), "1/2 resolution \u00b7 10 \u00d7 20 \u00d7 30 \u00b7 about 1.5 GB");
  assert.match(levelOptionText({ level: 0, dimensions: [1, 2, 3], estimated_bytes: 2 * 1024 ** 2, allowed: false }), /Full resolution .* 2 MB \(not now\)$/);
});

test("the level to start from is the server's default when allowed, else the finest allowed", () => {
  const levels = [{ level: 0, allowed: false }, { level: 1, allowed: true }, { level: 2, allowed: true }];
  assert.equal(pickLevel({ default_level: 2, levels }), 2);
  assert.equal(pickLevel({ default_level: 0, levels }), 1);
  assert.equal(pickLevel({ default_level: 0, levels: [{ level: 0, allowed: false }] }), null);
  assert.equal(pickLevel(null), null);
});

test("progress and the Processing page's view of the task", () => {
  assert.equal(progressText({ status: "queued" }), "Waiting for its turn\u2026");
  assert.equal(progressText({ status: "running", progress_done: 50, progress_total: 200 }), "Working\u2026 25 %");
  assert.equal(progressText({ status: "ready" }), "Ready");
  const task = { kind: "filter_volume", params: { filters: ["median"], level: 0 } };
  assert.equal(isDatasetTask(task), true);
  assert.equal(isDatasetTask({ kind: "tiff_export" }), false);
  assert.equal(taskTitle(task), "Filtered dataset \u00b7 median \u00b7 full resolution");
});
