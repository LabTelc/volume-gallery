# Report shortcodes

Besides markdown, formulas and uploaded images, a report may use the `doc-*` shortcodes (a port of the Grav
templates the documentation used before). The renderer is `frontend/js/report-markdown.js` with the plugin in
`frontend/js/report-shortcodes.js`; tabs, accordions, copy buttons and enlarged images are wired by
`frontend/js/report-shortcodes-ui.js`; the styles are at the end of `frontend/css/style.css`.

## Writing them

```
[name attr="value" other='value' flag]          a shortcode on a line of its own
[name attr="value"]                             a shortcode with content: markdown on the lines below,
content (markdown, formulas, images, other shortcodes)
[/name]                                         closed by a line of its own
text [doc-badge label="New"] text               inline shortcodes sit in a line of text
```

* Values are quoted with `"` or `'` (use the other kind to put one inside a value); a value without spaces may be
  written bare (`columns=3`). A bare word is a flag (`open`, `lightbox`); `open=false` switches it off.
* The opening tag may run over several lines.
* A shortcode that is not closed, has a child outside its parent or whose name is unknown stays plain text.
* Nothing is run: all values are escaped, `classes` and `id` keep only letters, digits, `-` and `_` (an `id` always
  gets the prefix `sc-`, so it can never be the id of an element of the page), and widths accept only a number with
  `px`, `%`, `rem`, `em`, `vw` or `vh`.

## Shortcodes with content

| Shortcode | Attributes | Content |
|---|---|---|
| `doc-tabs` | `active` (index of the tab shown, default 0), `sync_labels` (tab groups with this flag follow each other by tab label) | `doc-tab title="..."` children |
| `doc-accordion` | `open` (`none`, `all` or an index; default `none`), `independent` (items open on their own; by default opening one closes the others) | `doc-accordion-item title="..."` children |
| `doc-steps` | | `doc-step` children, numbered |
| `doc-details` | `title`, `open` | markdown |
| `doc-img-grid` | `height` (`25%` of the row's width, or pixels: `120`), `caption`, `id` | images: `![](img:3)`, `[doc-img ...]` |
| `doc-file-tree` | | an indented list (below) instead of markdown |

`doc-file-tree` content, one entry per line, nesting by indentation (the leading `-` is optional):

```
[doc-file-tree]
- data/
  - scan_01.raw  # 4 GB
  - **meta.json**
- ...
[/doc-file-tree]
```

A name ending in `/` (or with entries below it) is a folder, `**name**` is highlighted, `...` is a placeholder
and ` # text` is a comment.

## Shortcodes without content

| Shortcode | Attributes |
|---|---|
| `doc-img` (also `doc-image`) | `src` (`img:12` or `12`: an image uploaded to the report), `caption` (markdown), `alt`, `width`, `border`, `shadow`, `lightbox`, `classes`, `id` |
| `doc-badge` | `label`, `color` (`blue`, `green`, `red`, `yellow`, `purple`, `gray`), `style` (`outline`), `size` (`sm`), `icon`, `classes` |
| `doc-kbd` | `key="Ctrl+Shift+P"` |
| `doc-copy` | `text` (shown as code, with a copy button) |
| `copy-link` | `path`, `label` (default "Copy path") |

`[doc-tooltip tip="..." style="dotted"]words[/doc-tooltip]` is inline and wraps the words it explains.

Badge icons are built in: `info`, `warning`, `check`, `check-circle`, `x`, `help`, `star`. Any other name shows no icon.

## What differs from the Grav shortcodes

Only the shortcodes that make sense in a project report are ported. Left out: `doc-grid`, `doc-card`,
`doc-link-card`, `doc-button` (page furniture of a documentation site) and `doc-video` (an embedded video would make
the reader's browser contact another site, and uploaded videos are not served for playback). They are shown as plain text.

* **Images** are only the ones uploaded to the report (`src="img:12"`); a file name or an address shows
  `[image: ...]`, like `![](https://...)` does. The lightbox opens the already loaded image.
* `copy-link`'s default label is English.
* `doc-tooltip`'s `id` is generated.
