// Every text the interface can show in another language: the first argument of tr(), the last form of tn(), the
// elements marked data-i18n and the titles of the pages, and the server's messages (locales/server-messages.js).
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { SERVER_MESSAGES } from "../locales/server-messages.js";

const require = createRequire(import.meta.url);
const acorn = require("acorn"); // (webpack brings it)
export const ROOT = path.resolve(import.meta.dirname, "..");

const list = (dir, ext) => fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? (dir === "." ? [] : list(`${dir}/${e.name}`, ext)) : e.name.endsWith(ext) ? [`${dir}/${e.name}`] : []);

const I18N = ["tr", "tn", "tm", "lowerLabel", "locale", "currentLanguage", "languageSwitchHtml"];

/** Map of key -> { plural, files }, and the calls whose text is not a plain string (`problems`). */
export function collectKeys() {
  const keys = new Map(), problems = [];
  const add = (key, plural, file, one) => {
    const k = keys.get(key) ?? { plural, one, files: new Set() };
    if (k.plural !== plural) problems.push(`${file}: "${key}" is used by both tr() and tn()`);
    k.files.add(file);
    keys.set(key, k);
  };
  for (const file of [...list("js", ".js"), ...list("pages", ".js")]) {
    if (file === "js/i18n.js") { add("Language", false, file); add("Automatic ({language})", false, file); continue; }
    const walk = (n) => {
      if (Array.isArray(n)) { n.forEach(walk); return; }
      if (!n || typeof n.type !== "string") return;
      if (n.type === "CallExpression" && I18N.includes(n.callee.name) && !imported.includes(n.callee.name)) problems.push(`${file}: ${n.callee.name}() is not imported from i18n.js`);
      if (n.type === "CallExpression" && n.callee.type === "Identifier" && (n.callee.name === "tr" || n.callee.name === "tn")) {
        const plural = n.callee.name === "tn";
        const text = n.arguments[plural ? 2 : 0];
        if (text?.type === "Literal" && typeof text.value === "string") add(text.value, plural, file, plural ? n.arguments[1].value : undefined);
        else problems.push(`${file}: ${n.callee.name}() needs its text as a plain string`);
      }
      for (const k in n) if (n[k] && typeof n[k] === "object") walk(n[k]);
    };
    const source = fs.readFileSync(path.join(ROOT, file), "utf8");
    const imported = /import \{([^}]*)\} from "[^"]*\bi18n\.js"/.exec(source)?.[1].split(",").map((s) => s.trim()) ?? [];
    walk(acorn.parse(source, { ecmaVersion: "latest", sourceType: "module" }));
  }
  for (const file of [...list(".", ".html"), ...list("viewers", ".html")]) {
    const html = fs.readFileSync(path.join(ROOT, file), "utf8");
    add(/<title>(.*?)(?: \u2014 .*)?<\/title>/.exec(html)[1], false, file);
    for (const m of html.matchAll(/<(\w+)[^>]*\sdata-i18n>([\s\S]*?)<\/\1>/g)) add(m[2].replace(/\s+/g, " ").trim(), false, file);
  }
  for (const text of SERVER_MESSAGES) add(text, false, "locales/server-messages.js");
  return { keys, problems: [...new Set(problems)] };
}
