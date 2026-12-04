// Writes the files the backend's filter engine is built from and checked against (see filter-fixtures.mjs):
//   node tests/gen-filter-fixtures.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { buildGolden, buildRegistry } from "./filter-fixtures.mjs";

export const REGISTRY_PATH = new URL("../../backend/app/helpers/filter_registry.json", import.meta.url);
export const GOLDEN_PATH = new URL("../../backend/tests/fixtures/filter_golden.json", import.meta.url);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const [path, data] of [[REGISTRY_PATH, buildRegistry()], [GOLDEN_PATH, buildGolden()]]) {
    mkdirSync(dirname(fileURLToPath(path)), { recursive: true });
    writeFileSync(path, JSON.stringify(data) + "\n");
    console.log("wrote", fileURLToPath(path));
  }
}
