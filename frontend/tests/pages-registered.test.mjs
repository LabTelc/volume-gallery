// webpack.config.js builds every frontend/*.html (and viewers/*.html) from ./pages/<name>.js: a page without its script would
// break the build, a script without its page would never be served.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";

const root = new URL("../", import.meta.url);
const names = (dir) => readdirSync(new URL(dir, root)).filter((f) => f.endsWith(".html")).map((f) => f.slice(0, -5));

test("every page has a script, and the Storage page is one of them", () => {
  const pages = [...names("./"), ...names("./viewers/")];
  assert.ok(pages.includes("storage") && pages.includes("shares"));
  for (const name of pages) assert.ok(existsSync(new URL(`./pages/${name}.js`, root)), `pages/${name}.js`);
});
