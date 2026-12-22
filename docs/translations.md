# Languages of the interface

The interface is in English, Czech and German. It follows the browser's list of preferred languages (the first one that
exists here, whatever its region: `de-AT` gives German; English when there is none). The language switch at the bottom of the
side menu and on the sign-in page overrides that; the choice is kept in the browser (`localStorage`, `vg_lang`), not in the account.
Changing it reloads the page.

Not translated: what users wrote (titles, descriptions, reports), the
texts of `branding.toml`, processing logs, the column names of CSV files (so that scripts keep working), and exported PDFs.
A server error without a translation is shown in English.

## How it works

`frontend/js/i18n.js` has everything. The English text in the source is the key:

```js
tr("Save view")                                  // a text
tr("Saved “{name}”.", { name })                  // values go into {placeholders}
tn(files.length, "{n} file", "{n} files")        // counted things: each language has its own plural forms
tm(err.message)                                  // a text that is only known at run time (what the server sent)
tr("To##audit log")                              // one English word with two meanings: the note after ## is never shown
```

- The text has to be a plain string in the call, not a variable or a template literal. Write whole sentences, not pieces to
  be joined: word order differs between languages.
- Texts in the HTML pages: mark the element with `data-i18n`; its content is the key.
- Texts the server sends are listed in `frontend/locales/server-messages.js`.
- Dates: `toLocaleString(locale())`.
- Do not use a translated text as a value the code compares, stores or puts in a `data-` attribute.
- The modules of the slice worker (`js/slice/slice-worker.js` and what it imports) must not import `i18n.js`. Their texts go
  through `tm()` where they are shown.

## The help

The topics of the Help page (and of the help panel in the viewers) are whole texts, not keys: one file per language in
`frontend/locales/help/`, loaded when help is opened. Each file has the same functions as `en.js`, one per topic. After a
change in `en.js`, change the others too. `npm test` compares their structure for every role and edition (paragraphs,
lists, `<strong>`, `<em>`, `<code>`) and names the topics that differ; it cannot notice a sentence that was only reworded. Buttons
and settings are named in the help as in the catalogue of the language.

## After changing a text

Add the new text to every catalogue in `frontend/locales/` (and remove the old one). `npm test` lists what is missing or no
longer used, and checks placeholders, HTML tags and plural forms. In the values use typographic quotes, never a straight `"`:
many texts end up in HTML attributes.

## Adding a language

1. `frontend/js/i18n.js`: a line in `LANGUAGES` (its code and its own name for itself) and one in `CATALOGUES`.
2. `frontend/locales/<code>.js`: copy `de.js` and translate the values. A counted text needs one form per plural category of
   the language: `one` and `other` in German, `one`, `few` and `other` in Czech (see `Intl.PluralRules`).
3. `frontend/locales/help/<code>.js`: copy `en.js`, translate it, and add a line to `TEXTS` in `frontend/js/help.js`. Without
   it the help is in English, but the tests ask for it.
4. `cd frontend && npm test`, then build.

The switch, the detection and the tests pick the language up from there.
