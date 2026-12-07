// The backend's filter registry and golden data are generated from the filters in js/slice (see filter-fixtures.mjs).
// This fails when a filter, a parameter or a reference changed without `node tests/gen-filter-fixtures.mjs` being run
// again: the backend would then validate or compute with an out-of-date copy.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildGolden, buildRegistry } from "./filter-fixtures.mjs";
import { GOLDEN_PATH, REGISTRY_PATH } from "./gen-filter-fixtures.mjs";

const same = (path, built) => assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), JSON.parse(JSON.stringify(built)));

test("backend/app/helpers/filter_registry.json is up to date", () => same(REGISTRY_PATH, buildRegistry()));
test("backend/tests/fixtures/filter_golden.json is up to date", () => same(GOLDEN_PATH, buildGolden()));
