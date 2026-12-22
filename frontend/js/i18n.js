// The languages of the interface.
//
// The English text in the source is the key: tr("Save view") looks "Save view" up in the catalogue of the current
// language (locales/<code>.js) and falls back to the English text itself, so a missing translation is never a blank.
//   tr("Saved \u201c{name}\u201d.", { name })                     values go into {placeholders}
//   tn(n, "{n} file", "{n} files")                      counted things: every language has its own plural forms
//   tr("To##audit log")                                 the same English word with two meanings: what follows ## is only
//                                                       part of the key, never shown
//   tm(text)                                            a text only known at run time (what the server sent)
// Values are put in as they are: escape them when the result is used as HTML, as with any template literal.
//
// Which language: the one chosen in the language switch (localStorage, this browser), else the first of the browser's
// preferred languages that there is a catalogue for, else English. It is settled, and its catalogue loaded, before any
// module importing this one runs (top-level await), so tr() also works in constants. Changing it reloads the page.
//
// To add a language: a line in LANGUAGES, a line in CATALOGUES, and locales/<code>.js; tests/i18n.test.mjs says what is
// missing. docs/translations.md has the details. The modules of the slice worker (js/slice/slice-worker.js and what it
// imports) must not import this file: a worker with a top-level await would miss its first messages.

export const LANGUAGES = { en: "English", cs: "\u010ce\u0161tina", de: "Deutsch" }; // code -> its own name for itself
const CATALOGUES = {
  cs: () => import(/* webpackChunkName: "lang-cs" */ "../locales/cs.js"),
  de: () => import(/* webpackChunkName: "lang-de" */ "../locales/de.js"),
};
const LANG_KEY = "vg_lang"; // also read by js/theme-init.js

/** The first of `wanted` (BCP 47 tags, best first: "de-AT") that the interface has, or "en". */
export function matchLanguage(wanted) {
  for (const tag of wanted || []) {
    const code = String(tag).toLowerCase().split(/[-_]/)[0];
    if (Object.hasOwn(LANGUAGES, code)) return code;
  }
  return "en";
}

/** The language chosen in the switch, or "auto" (follow the browser). */
export function getLanguagePref() {
  try {
    const v = localStorage.getItem(LANG_KEY);
    return v && Object.hasOwn(LANGUAGES, v) ? v : "auto";
  } catch (_) {
    return "auto";
  }
}

const browserLanguages = () => (navigator.languages?.length ? navigator.languages : [navigator.language || "en"]);

/** Keeps the choice ("auto" forgets it) and reloads the page in that language. */
export function setLanguage(pref) {
  try {
    if (Object.hasOwn(LANGUAGES, pref)) localStorage.setItem(LANG_KEY, pref);
    else localStorage.removeItem(LANG_KEY);
  } catch (_) { /* storage blocked: the browser's language stays */ }
  window.location.reload();
}

// Outside a page (the tests in Node) everything is English.
const inPage = typeof document !== "undefined" && typeof document.documentElement !== "undefined" && typeof navigator !== "undefined";

let lang = "en";
let catalogue = {};
let patterns = null; // the catalogue's keys with {placeholders} as regular expressions, for tm()

/** Switches tr() to a catalogue. The page does this once, at the end of this file; exported for the tests. */
export function useCatalogue(code, messages) {
  lang = code;
  catalogue = messages;
  patterns = null;
}

/** The code of the language in use ("en", "cs", "de"). */
export const currentLanguage = () => lang;

/** For Intl and toLocaleString: the browser's own regional variant of the language (de-AT) if it has one. */
export function locale() {
  if (!inPage) return undefined;
  return browserLanguages().find((l) => l.toLowerCase().split("-")[0] === lang) ?? lang;
}

const fill = (text, params) => (params ? text.replace(/\{(\w+)\}/g, (m, k) => (Object.hasOwn(params, k) ? String(params[k]) : m)) : text);

/** `text` in the current language, with `params` in its {placeholders}. */
export function tr(text, params) {
  const found = Object.hasOwn(catalogue, text) ? catalogue[text] : null;
  return fill(typeof found === "string" ? found : text.replace(/##.*$/, ""), params);
}

/** The form for `n` things ({n} is filled in). The catalogue has the forms under the `other` text: {one, few, other}. */
export function tn(n, one, other, params) {
  const forms = Object.hasOwn(catalogue, other) ? catalogue[other] : null;
  const text = forms && typeof forms === "object"
    ? forms[new Intl.PluralRules(lang).select(n)] ?? forms.other
    : n === 1 ? one : other;
  return fill(text, { n, ...params });
}

/** A text that is only known at run time, such as an error of the server: translated when the catalogue has it, also
 *  as a text with placeholders ("Folders can be nested at most {n} levels deep"); else as it is. */
export function tm(text) {
  if (typeof text !== "string" || lang === "en") return text;
  if (Object.hasOwn(catalogue, text)) return tr(text);
  patterns ??= Object.keys(catalogue).filter((k) => /\{\w+\}/.test(k) && /\w{3}.*\w{3}/.test(k.replace(/\{\w+\}/g, "")) && typeof catalogue[k] === "string").map((k) => {
    const names = [];
    const source = k.split(/\{(\w+)\}/).map((part, i) => {
      if (i % 2) { names.push(part); return "(.+?)"; }
      return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }).join("");
    return { key: k, names, re: new RegExp(`^${source}$`, "s"), fixed: k.replace(/\{\w+\}/g, "").length };
  }).sort((a, b) => b.fixed - a.fixed); // (the most specific first)
  for (const { key, names, re } of patterns) {
    const m = re.exec(text);
    if (m) return tr(key, Object.fromEntries(names.map((n, i) => [n, m[i + 1]])));
  }
  return text;
}

/** A label in the middle of a line. German keeps the capitals of its nouns. */
export const lowerLabel = (s) => (lang === "de" ? s : s.toLowerCase());

// ---- the texts that are in the HTML pages themselves

/** Translates the tab title ("Gallery \u2014 Volume Gallery": the part before the dash), every element marked data-i18n (its
 *  content is the key), and puts the language switch into [data-lang-slot]. */
function translatePage() {
  const [page, ...name] = document.title.split(" \u2014 ");
  document.title = [tr(page), ...name].join(" \u2014 ");
  for (const el of document.querySelectorAll("[data-i18n]")) {
    const key = el.innerHTML.replace(/\s+/g, " ").trim();
    const text = tr(key);
    if (text !== key) el.innerHTML = text; // (our own catalogue: no outside text gets in here)
  }
  for (const el of document.querySelectorAll("[data-lang-slot]")) el.innerHTML = languageSwitchHtml();
  document.documentElement.classList.remove("i18n-pending"); // set by js/theme-init.js
  document.addEventListener("change", (e) => {
    if (e.target.matches?.("[data-lang-select]")) setLanguage(e.target.value);
  });
}

/** The language switch; it works wherever it is put (one listener on the document). */
export function languageSwitchHtml() {
  const pref = getLanguagePref();
  const auto = inPage ? LANGUAGES[matchLanguage(browserLanguages())] : LANGUAGES.en;
  const options = [["auto", tr("Automatic ({language})", { language: auto })], ...Object.entries(LANGUAGES)];
  return `<label class="lang-switch" title="${tr("Language")}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15 15 0 0 1 0 20M12 2a15 15 0 0 0 0 20"/></svg>
          <select data-lang-select aria-label="${tr("Language")}">${options.map(([code, label]) =>
            `<option value="${code}"${code === "auto" ? "" : ` lang="${code}"`}${code === pref ? " selected" : ""}>${label}</option>`).join("")}</select>
        </label>`;
}

// ---- the start: last in the file, because it uses everything above

if (inPage) {
  const pref = getLanguagePref();
  const code = pref === "auto" ? matchLanguage(browserLanguages()) : pref;
  if (CATALOGUES[code]) {
    try {
      useCatalogue(code, (await CATALOGUES[code]()).default);
    } catch (err) {
      console.warn("[i18n] the texts could not be loaded, going on in English:", err);
    }
  }
  document.documentElement.lang = lang;
  translatePage();
}
