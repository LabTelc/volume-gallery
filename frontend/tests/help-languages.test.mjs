// The help texts in the other languages (locales/help/) have the parts of the English ones: the same topics and, for every
// role and edition, the same paragraphs, lists, marked words and <code>. After a change in en.js this names the topics to look at.
import test from "node:test";
import assert from "node:assert/strict";
import { LANGUAGES } from "../js/i18n.js";

globalThis.document = { addEventListener() {} };
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
const { helpTexts } = await import("../js/help.js");

const en = await helpTexts("en");
const topics = Object.keys(en).filter((k) => typeof en[k] === "function");
const count = (list) => Object.fromEntries([...new Set(list)].sort().map((x) => [x, list.filter((y) => y === x).length]));
const parts = (html) => ({ tags: count(html.match(/<[^>]+>/g) ?? []), code: count(html.match(/<code>.*?<\/code>/g) ?? []) });

for (const code of Object.keys(LANGUAGES).filter((c) => c !== "en")) {
  const texts = await helpTexts(code);

  test(`${code}: the help has every topic and engine`, () => {
    assert.notEqual(texts, en, `locales/help/${code}.js is missing, or not in TEXTS of js/help.js`);
    assert.deepEqual(Object.keys(texts).sort(), Object.keys(en).sort());
    assert.deepEqual(Object.keys(texts.ENGINE_TEXTS), Object.keys(en.ENGINE_TEXTS));
  });

  for (const topic of topics) {
    test(`${code}: "${topic}" has the parts of the English text`, () => {
      for (const role of ["reader", "editor", "admin"]) for (const desktop of [false, true]) {
        const ctx = { role, desktop, roleName: "ROLE", about: "<p>ABOUT</p>", who: "WHO", contacts: "CONTACTS", engineList: "ENGINES" };
        const [a, b] = [en[topic](ctx), texts[topic](ctx)];
        assert.deepEqual(parts(b), parts(a), `${role}, desktop: ${desktop}`);
        for (const value of ["ROLE", "ABOUT", "WHO", "CONTACTS", "ENGINES"]) assert.equal(b.includes(value), a.includes(value), value);
        assert.notEqual(b, a, "not translated");
        assert.doesNotMatch(b, /undefined|\[object/);
      }
    });
  }
}
