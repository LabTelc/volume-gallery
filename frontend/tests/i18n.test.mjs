// The languages: js/i18n.js itself, and that every catalogue in locales/ is complete and safe to put into the page.
// "missing" below lists what to add to a catalogue after a text was added or changed in the source.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { LANGUAGES, lowerLabel, matchLanguage, tm, tn, tr, useCatalogue } from "../js/i18n.js";
import { collectKeys, ROOT } from "./i18n-keys.mjs";

const { keys, problems } = collectKeys();
const codes = Object.keys(LANGUAGES).filter((c) => c !== "en");
const catalogues = Object.fromEntries(await Promise.all(codes.map(async (c) => [c, (await import(`../locales/${c}.js`)).default])));
const placeholders = (s) => [...new Set(s.match(/\{\w+\}/g) ?? [])].sort();
const markup = (s) => (s.match(/<[^>]+>|&(?:lt|gt|hellip|#x[0-9a-f]+);/g) ?? []).sort();

afterEach(() => useCatalogue("en", {}));

test("every text is given to tr() and tn() as a plain string, and to only one of them", () => assert.deepEqual(problems, []));

for (const code of codes) {
  const catalogue = catalogues[code];
  const forms = (k) => (typeof catalogue[k] === "object" ? Object.values(catalogue[k]) : [catalogue[k]]);

  test(`${code}: every text is translated, and nothing else is in the catalogue`, () => {
    assert.deepEqual([...keys.keys()].filter((k) => !Object.hasOwn(catalogue, k)), [], "missing");
    assert.deepEqual(Object.keys(catalogue).filter((k) => !keys.has(k)), [], "no longer used");
  });

  test(`${code}: counted texts have every plural form a whole number can take`, () => {
    const rules = new Intl.PluralRules(code);
    const needed = new Set(["other", ...Array.from({ length: 200 }, (_, n) => rules.select(n))]);
    for (const [key, { plural }] of keys) {
      if (plural) for (const form of needed) assert.equal(typeof catalogue[key]?.[form], "string", `${form} of "${key}"`);
      else assert.equal(typeof catalogue[key], "string", key);
    }
  });

  test(`${code}: placeholders, markup and outer spaces are those of the English text`, () => {
    const wrong = [];
    for (const [key, { plural }] of keys) {
      // ("Its short link stops working": the form for one thing may leave the number out)
      const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
      const spaces = (s) => [/^\s*/.exec(s)[0], /\s*$/.exec(s)[0]];
      for (const text of forms(key)) {
        const one = plural && text === catalogue[key].one;
        const names = (s) => placeholders(s).filter((p) => !(one && p === "{n}"));
        if (!text.trim() || !same(names(text), names(key)) || !same(markup(text), markup(key)) || !same(spaces(text), spaces(key))) wrong.push([key, text]);
      }
    }
    assert.deepEqual(wrong, []);
  });

  test(`${code}: no straight double quote outside a tag (texts go into HTML attributes)`, () => {
    for (const key of keys.keys()) for (const text of forms(key)) assert.ok(!text.replace(/<[^>]+>/g, "").includes('"'), key);
  });
}

test("the browser's preferred languages: the first one there is, whatever its region", () => {
  assert.equal(matchLanguage(["de-AT", "en"]), "de");
  assert.equal(matchLanguage(["fr-FR", "cs"]), "cs");
  assert.equal(matchLanguage(["en-GB", "de"]), "en");
  assert.equal(matchLanguage(["fr"]), "en");
  assert.equal(matchLanguage([]), "en");
  assert.equal(matchLanguage(["constructor"]), "en");
});

test("tr: values, and the English text when there is no translation", () => {
  useCatalogue("de", { "Hi {name}": "Hallo {name}" });
  assert.equal(tr("Hi {name}", { name: "$& {x}" }), "Hallo $& {x}");
  assert.equal(tr("Not there {n}", { n: 0 }), "Not there 0");
  assert.equal(tr("constructor"), "constructor");
  assert.equal(tr("To##audit log"), "To"); // (the note on the meaning is never shown)
});

test("tn: the plural forms of the language", () => {
  assert.equal(tn(1, "{n} file", "{n} files"), "1 file");
  assert.equal(tn(0, "{n} file", "{n} files"), "0 files");
  useCatalogue("cs", catalogues.cs);
  assert.deepEqual([1, 2, 5].map((n) => tn(n, "{n} file", "{n} files")), ["1 soubor", "2 soubory", "5 souborů"]);
});

test("tm: the server's messages, with their values; others stay as they are", () => {
  useCatalogue("cs", catalogues.cs);
  assert.equal(tm("Invalid credentials"), "Neplatné přihlašovací údaje");
  assert.equal(tm("Folders can be nested at most 8 levels deep"), "Složky lze vnořit nejvýše do 8 úrovní");
  assert.equal(tm("femur scan 01"), "femur scan 01");
  assert.equal(tm(undefined), undefined);
});

test("German nouns keep their capitals in the middle of a line", () => {
  assert.equal(lowerLabel("Surface"), "surface");
  useCatalogue("de", {});
  assert.equal(lowerLabel("Oberfläche"), "Oberfläche");
});

test("the slice worker does not import i18n.js (a top-level await there would lose its first messages)", () => {
  const seen = new Set();
  const visit = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const m of fs.readFileSync(file, "utf8").matchAll(/^\s*(?:import|export)\b[^;]*?from\s+"(\.[^"]+)"/gm)) visit(path.resolve(path.dirname(file), m[1]));
  };
  visit(path.join(ROOT, "js/slice/slice-worker.js"));
  assert.ok(seen.size > 1);
  assert.ok(![...seen].some((f) => path.basename(f) === "i18n.js"));
});

test("in a page: the browser's language is detected, the page's own texts are translated and the switch is there", async (t) => {
  const el = (innerHTML) => ({ innerHTML });
  const heading = el("Sign in"), slot = el(""), classes = new Set(["i18n-pending"]);
  const globals = {
    document: {
      title: "Sign in \u2014 Volume Gallery",
      documentElement: { classList: { remove: (c) => classes.delete(c) } },
      querySelectorAll: (s) => ({ "[data-i18n]": [heading], "[data-lang-slot]": [slot] })[s],
      addEventListener() {},
    },
    navigator: { languages: ["fr", "cs-CZ", "en"] },
    localStorage: { getItem: () => null },
  };
  const before = Object.fromEntries(Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  t.after(() => { for (const k in before) if (before[k]) Object.defineProperty(globalThis, k, before[k]); else delete globalThis[k]; });
  for (const k in globals) Object.defineProperty(globalThis, k, { value: globals[k], configurable: true, writable: true });
  const page = await import("../js/i18n.js?page"); // (a second copy of the module, which starts as in a page)
  assert.equal(page.currentLanguage(), "cs");
  assert.equal(page.locale(), "cs-CZ");
  assert.equal(document.documentElement.lang, "cs");
  assert.equal(heading.innerHTML, "P\u0159ihl\u00e1sit se");
  assert.match(document.title, / \u2014 Volume Gallery$/);
  assert.match(slot.innerHTML, /value="auto" selected>Automaticky \(\u010ce\u0161tina\)/);
  assert.equal(classes.size, 0);
});
