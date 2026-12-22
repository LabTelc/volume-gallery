// Shortcodes for the report markdown (js/report-markdown.js): [doc-tabs], [doc-details], [doc-badge], ...
//
// They are the Grav "doc-*" shortcodes, ported to the report renderer. A shortcode is written
//
//   [name attr="value" other='value' flag]            on its own line (block shortcodes without content)
//   [name attr="value"]                               block shortcodes with content: the content is markdown,
//   ...                                               on the lines below, closed by
//   [/name]                                           a line of its own
//   text [doc-badge label="New"] text                 inline shortcodes sit inside a line of text
//   [doc-tooltip tip="..."]word[/doc-tooltip]         (the tooltip wraps the words it explains)
//
// A shortcode that is not closed, or whose name is not listed below, is left as plain text.
//
// Like the rest of the report renderer this never lets the text put markup into the page: every value is
// escaped, `class`/`id`/length values are checked, and what would make the reader's browser contact another
// site is NOT done (see the note at doc-img). The page-side behaviour (tabs, accordion, copy
// buttons, enlarging an image) is in js/report-shortcodes-ui.js; the markup here only carries data-* hooks.
//
// Block shortcodes with content (parent -> children):
//   doc-tabs -> doc-tab, doc-accordion -> doc-accordion-item, doc-steps -> doc-step,
//   doc-details, doc-img-grid, doc-file-tree (its content is an indented list, not markdown)
// A block shortcode with content may also be written on one line, as the Grav pages did:
//   [doc-img-grid caption="..."] ![a](img:1) ![b](img:2) [/doc-img-grid]
// Block shortcode without content: doc-img (= doc-image); inside a line of text it is an inline picture
// Inline: doc-badge, doc-kbd, doc-copy, copy-link, doc-tooltip
// Figure references: @fig-1 is a link to the [doc-img] / [doc-img-grid] with id=fig-1; it reads as the bold label its
// caption starts with (**Obr. 1:** -> "Obr. 1"), or else the figure's number. A name no figure has stays text.
//
// An image is one uploaded to the report: img:12 (or 12), or the file name it was uploaded with (kaptorga.jpg, also
// written as a path ending in it, as in the Grav pages), when renderMarkdown() was given the report's images.

import { tr } from "./i18n.js";

export const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const REPORT_IMAGE_ID = /^(?:img:)?(\d+)$/;

// The key an uploaded image is found by from its file name (see imageNameMap)
const nameKey = (name) => String(name).normalize("NFC").toLowerCase();

// file name -> image id, for env.reportImageNames, from the report's images ({ id, filename }); the newest upload of
// a name wins
export function imageNameMap(images) {
  const map = new Map();
  for (const im of [...(images || [])].sort((a, b) => a.id - b.id)) {
    if (im && Number.isInteger(im.id) && typeof im.filename === "string" && im.filename) map.set(nameKey(im.filename), String(im.id));
  }
  return map;
}

// The id of the uploaded image a src that is a file name (or a path ending in one) refers to, or "". An address
// (https:, data:, //host) is never a file name.
export function imageIdByName(src, env) {
  const names = env && env.reportImageNames;
  const s = str(src).trim();
  if (!names || !names.size || !s || /^[a-z][a-z0-9+.-]*:/i.test(s) || s.startsWith("//")) return "";
  let name = s.split(/[?#]/)[0].split("/").pop();
  try { name = decodeURIComponent(name); } catch { /* not percent-encoded: as written */ }
  return name ? names.get(nameKey(name)) || "" : "";
}

// img:12, 12 or the file name of an uploaded image -> its id, or ""
const reportImageId = (src, env) => {
  const m = REPORT_IMAGE_ID.exec(str(src).trim());
  return m ? m[1] : imageIdByName(src, env);
};

// ------------------------------------------------------------------------------------------------ values

const str = (v, fallback = "") => (typeof v === "string" ? v : fallback);
// a bare `open` is true; open="false" / "0" / "no" / "off" is false
const flag = (v) => v === true || (typeof v === "string" && !/^(false|0|no|off|)$/i.test(v.trim()));
const word = (v, fallback = "") => (typeof v === "string" && /^[A-Za-z0-9_-]{1,30}$/.test(v.trim()) ? v.trim() : fallback);
const classList = (v) => str(v).split(/\s+/).filter((c) => /^[A-Za-z0-9_-]{1,40}$/.test(c)).join(" ");
const anchorId = (v) => (typeof v === "string" && /^[A-Za-z0-9_-]{1,60}$/.test(v.trim()) ? `sc-${v.trim()}` : ""); // always prefixed: it can never be the id of an element of the page itself
const cssLength = (v) => {
  const m = /^(\d+(?:\.\d+)?)(px|%|rem|em|vw|vh)?$/.exec(str(v).trim());
  return m ? m[1] + (m[2] || "px") : "";
};
const intIn = (v, min, max, fallback) => {
  const n = parseInt(str(v), 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
};

// ------------------------------------------------------------------------------------------------- icons
// The names an `icon` of a badge may have (built in).
const ICONS = {
  info: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>',
  warning: '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  check: '<polyline points="20 6 9 17 4 12"/>',
  "check-circle": '<path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/>',
  x: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  star: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>',
  help: '<circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  copy: '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  chevron: '<polyline points="6 9 12 15 18 9"/>',
  "chevron-right": '<polyline points="9 18 15 12 9 6"/>',
};
ICONS.alert = ICONS.warning;

function icon(name, cls, size) {
  const body = typeof name === "string" && Object.prototype.hasOwnProperty.call(ICONS, name.trim()) ? ICONS[name.trim()] : "";
  if (!body) return "";
  const dim = size ? ` width="${size}" height="${size}"` : "";
  return `<svg class="${cls}"${dim} xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}
const FOLDER_SVG = '<svg class="doc-file-tree-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M2 4a2 2 0 0 1 2-2h4.586A2 2 0 0 1 10 2.586L11.414 4H20a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V4z"/></svg>';
const FILE_SVG = '<svg class="doc-file-tree-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';

// ---------------------------------------------------------------------------------------------- the tags

// Reads `[name a="b" c='d' e=f flag]` or `[/name]` at `pos` (not further than `limit`).
// -> { name, attrs, closing, end } (end: just after the `]`), or null when it is not a tag.
const NAME_RE = /[a-z][a-z0-9-]*/y;
const KEY_RE = /[A-Za-z_][\w-]*/y;
const BARE_RE = /[^\s\]]*/y;
function parseTag(src, pos, limit) {
  if (src.charCodeAt(pos) !== 0x5b) return null;
  let i = pos + 1;
  const closing = src[i] === "/";
  if (closing) i++;
  NAME_RE.lastIndex = i;
  const nm = NAME_RE.exec(src);
  if (!nm) return null;
  const name = nm[0];
  i += name.length;
  if (closing) {
    while (i < limit && (src[i] === " " || src[i] === "\t")) i++;
    return src[i] === "]" && i < limit ? { name, closing: true, end: i + 1 } : null;
  }
  if (i >= limit || !/[\s\]/]/.test(src[i])) return null; // [doc-tabsX is not [doc-tabs
  const attrs = Object.create(null);
  for (;;) {
    while (i < limit && /\s/.test(src[i])) i++;
    if (i >= limit) return null;
    if (src[i] === "]") return { name, attrs, closing: false, end: i + 1 };
    if (src[i] === "/" && src[i + 1] === "]") return { name, attrs, closing: false, end: i + 2 };
    KEY_RE.lastIndex = i;
    const km = KEY_RE.exec(src);
    if (!km) return null;
    const key = km[0].toLowerCase();
    i += km[0].length;
    if (src[i] === "=") {
      i++;
      const q = src[i];
      if (q === '"' || q === "'") {
        const e = src.indexOf(q, i + 1);
        if (e === -1 || e >= limit) return null;
        attrs[key] = src.slice(i + 1, e);
        i = e + 1;
      } else {
        BARE_RE.lastIndex = i;
        const vm = BARE_RE.exec(src);
        attrs[key] = vm[0];
        i += vm[0].length;
      }
    } else {
      attrs[key] = true;
    }
  }
}

const DEFS = {
  "doc-accordion": { kind: "container" },
  "doc-accordion-item": { kind: "container", parent: "doc-accordion" },
  "doc-tabs": { kind: "container" },
  "doc-tab": { kind: "container", parent: "doc-tabs" },
  "doc-steps": { kind: "container" },
  "doc-step": { kind: "container", parent: "doc-steps" },
  "doc-details": { kind: "container" },
  "doc-img-grid": { kind: "container" },
  "doc-file-tree": { kind: "raw" },
  "doc-img": { kind: "leaf", inline: true }, // alone on its line a figure, in a line of text an inline picture
  "doc-image": { kind: "leaf", inline: true },
  "doc-badge": { kind: "inline" },
  "doc-kbd": { kind: "inline" },
  "doc-copy": { kind: "inline" },
  "copy-link": { kind: "inline" },
  "doc-tooltip": { kind: "inline-container" },
};
const hasDef = (name) => Object.prototype.hasOwnProperty.call(DEFS, name);

// ------------------------------------------------------------------------------------- figure references

const CAPTION_LABEL = /^\s*\*\*(.+?)\*\*/;
const FIG_ID = /[A-Za-z0-9_-]{1,60}/y;

// What a reference to a figure reads (the same rule as the PDF, backend/app/helpers/report_pdf.py)
export function figureLabel(caption, number) {
  const m = CAPTION_LABEL.exec(str(caption));
  const label = m ? m[1].replace(/[\s:.]+$/, "").trim() : "";
  return label || String(number);
}

// After the blocks are parsed, before their text: the figures a reference can point to (env.figures: id -> label).
// A figure is a [doc-img] on a line of its own or a [doc-img-grid]; all count for the numbers.
function collectFigures(state) {
  const figures = new Map();
  let number = 0;
  for (const t of state.tokens) {
    const isFigure = (t.type === "shortcode_leaf" && (t.meta.name === "doc-img" || t.meta.name === "doc-image"))
      || (t.type === "shortcode_open" && t.meta.name === "doc-img-grid");
    if (!isFigure) continue;
    number++;
    const anchor = anchorId(t.meta.attrs.id);
    const id = anchor.slice(3);
    if (anchor && !figures.has(id)) figures.set(id, { anchor, label: figureLabel(t.meta.attrs.caption, number) });
  }
  state.env.figures = figures;
}

function figureRef(state, silent) {
  const src = state.src;
  const pos = state.pos;
  if (src.charCodeAt(pos) !== 0x40 /* @ */) return false;
  if (pos > 0 && /[\w@]/.test(src[pos - 1])) return false; // a@fig-1 (an address) is not a reference
  if (state.linkLevel > 0) return false; // the words of a link: no link inside it
  const figures = state.env && state.env.figures;
  if (!figures || !figures.size) return false;
  FIG_ID.lastIndex = pos + 1;
  const m = FIG_ID.exec(src);
  if (!m || !figures.has(m[0])) return false;
  if (!silent) state.push("figure_ref", "a", 0).meta = figures.get(m[0]);
  state.pos = pos + 1 + m[0].length;
  return true;
}

// ------------------------------------------------------------------------------------------ block rule

function shortcodeBlock(state, startLine, endLine, silent) {
  if (state.sCount[startLine] - state.blkIndent >= 4) return false;
  const pos = state.bMarks[startLine] + state.tShift[startLine];
  if (state.src.charCodeAt(pos) !== 0x5b) return false;
  const tag = parseTag(state.src, pos, state.eMarks[endLine - 1]);
  if (!tag || tag.closing || !hasDef(tag.name)) return false;
  const def = DEFS[tag.name];
  if (def.kind === "inline" || def.kind === "inline-container") return false;

  const env = state.env;
  const stack = env.__scStack || (env.__scStack = []);
  if (def.parent && stack[stack.length - 1] !== def.parent) return false;

  // the opening tag may run over several lines; nothing but spaces may follow it on its last line, unless the
  // shortcode is written on one line: [name ...] content [/name]
  let openEnd = startLine;
  while (openEnd < endLine - 1 && state.eMarks[openEnd] < tag.end) openEnd++;
  const rest = state.src.slice(tag.end, state.eMarks[openEnd]);
  if (rest.trim() !== "") {
    if (def.kind !== "container") return false;
    const content = oneLineContent(rest, tag.name);
    if (content == null) return false;
    if (silent) return true;
    const meta = { name: tag.name, attrs: tag.attrs, id: `sc-${(env.__scN = (env.__scN || 0) + 1)}` };
    const open = state.push("shortcode_open", "div", 1);
    open.block = true;
    open.map = [startLine, openEnd + 1];
    open.meta = meta;
    const openIndex = state.tokens.length - 1;
    // the content is parsed as markdown of its own, its blocks placed inside this one
    const inner = [];
    stack.push(tag.name);
    state.md.block.parse(content.trim(), state.md, env, inner);
    stack.pop();
    for (const t of inner) {
      t.level += state.level;
      if (t.map) t.map = [startLine, openEnd + 1];
    }
    state.tokens.push(...inner);
    finishContainer(state, open, openIndex, meta, tag.name);
    state.line = openEnd + 1;
    return true;
  }

  if (def.kind === "leaf") {
    if (silent) return true;
    const token = state.push("shortcode_leaf", "div", 0);
    token.block = true;
    token.map = [startLine, openEnd + 1];
    token.meta = { name: tag.name, attrs: tag.attrs, id: `sc-${(env.__scN = (env.__scN || 0) + 1)}` };
    state.line = openEnd + 1;
    return true;
  }

  // the closing line, with tags of the same name inside counted
  const openRe = new RegExp(`^\\[${tag.name}(?=[\\s\\]/])`);
  const closeRe = new RegExp(`^\\[/${tag.name}[ \\t]*\\][ \\t]*$`);
  let depth = 1;
  let closeLine = -1;
  for (let l = openEnd + 1; l < endLine; l++) {
    const p = state.bMarks[l] + state.tShift[l];
    const text = state.src.slice(p, state.eMarks[l]);
    if (closeRe.test(text)) {
      depth--;
      if (depth === 0) { closeLine = l; break; }
    } else if (openRe.test(text)) {
      depth++;
    }
  }
  if (closeLine < 0) return false; // never closed: plain text, markdown goes on as usual
  if (silent) return true;

  const meta = { name: tag.name, attrs: tag.attrs, id: `sc-${(env.__scN = (env.__scN || 0) + 1)}` };

  if (def.kind === "raw") {
    const token = state.push("shortcode_raw", "div", 0);
    token.block = true;
    token.map = [startLine, closeLine + 1];
    token.meta = meta;
    token.content = state.getLines(openEnd + 1, closeLine, state.blkIndent, false);
    state.line = closeLine + 1;
    return true;
  }

  const open = state.push("shortcode_open", "div", 1);
  open.block = true;
  open.map = [startLine, closeLine + 1];
  open.meta = meta;
  const openIndex = state.tokens.length - 1;

  const oldParent = state.parentType;
  const oldMax = state.lineMax;
  state.parentType = "container";
  state.lineMax = closeLine;
  stack.push(tag.name);
  state.md.block.tokenize(state, openEnd + 1, closeLine);
  stack.pop();
  state.parentType = oldParent;
  state.lineMax = oldMax;

  finishContainer(state, open, openIndex, meta, tag.name);
  state.line = closeLine + 1;
  return true;
}

// The children (tabs of a tab group, ...) get their place and their parent's attributes; then the closing token.
function finishContainer(state, open, openIndex, meta, name) {
  meta.kids = [];
  for (let i = openIndex + 1; i < state.tokens.length; i++) {
    const t = state.tokens[i];
    if (t.type === "shortcode_open" && t.level === open.level + 1 && DEFS[t.meta.name].parent === name) {
      t.meta.index = meta.kids.length;
      t.meta.parent = meta;
      meta.kids.push(t.meta);
    }
  }
  const close = state.push("shortcode_close", "div", -1);
  close.block = true;
  close.meta = meta;
}

// What is between `[name ...]` and its `[/name]` when the shortcode is written on one line (`rest`: the line after
// the opening tag), or null when the line does not end with the tag that closes it (tags of the same name inside
// are counted).
function oneLineContent(rest, name) {
  let depth = 1;
  for (let i = rest.indexOf("["); i !== -1; i = rest.indexOf("[", i + 1)) {
    const t = parseTag(rest, i, rest.length);
    if (!t || t.name !== name) continue;
    if (!t.closing) { depth++; i = t.end - 1; continue; }
    if (--depth === 0) return rest.slice(t.end).trim() === "" ? rest.slice(0, i) : null;
    i = t.end - 1;
  }
  return null;
}

// ----------------------------------------------------------------------------------------- inline rule

function shortcodeInline(state, silent) {
  const src = state.src;
  const pos = state.pos;
  if (src.charCodeAt(pos) !== 0x5b) return false;
  const tag = parseTag(src, pos, state.posMax);
  if (!tag || tag.closing || !hasDef(tag.name)) return false;
  const def = DEFS[tag.name];
  if (def.kind !== "inline" && def.kind !== "inline-container" && !def.inline) return false;
  const env = state.env;
  const meta = { name: tag.name, attrs: tag.attrs, id: `sc-${(env.__scN = (env.__scN || 0) + 1)}` };

  if (def.kind !== "inline-container") {
    if (!silent) state.push("shortcode_inline", "span", 0).meta = meta;
    state.pos = tag.end;
    return true;
  }
  const closer = `[/${tag.name}]`;
  const closeAt = src.indexOf(closer, tag.end);
  if (closeAt === -1 || closeAt >= state.posMax) return false;
  if (!silent) {
    const oldMax = state.posMax;
    state.pos = tag.end;
    state.posMax = closeAt;
    state.push("shortcode_inline_open", "span", 1).meta = meta;
    state.md.inline.tokenize(state);
    state.push("shortcode_inline_close", "span", -1).meta = meta;
    state.posMax = oldMax;
  }
  state.pos = closeAt + closer.length;
  return true;
}

// ---------------------------------------------------------------------------------------------- output

// the data-line of the editor's scroll sync (see build() in report-markdown.js), on the first element of a block
const lineAttr = (token) => {
  const line = token.attrGet && token.attrGet("data-line");
  return line == null ? "" : ` data-line="${escapeHtml(line)}"`;
};

// [doc-img]: a <figure> when it is a block, a <span> when it sits in a line of text (`token` is null then)
function imageHtml(attrs, md, env, token) {
  const inline = !token;
  const src = str(attrs.src).trim();
  const caption = str(attrs.caption);
  const alt = str(attrs.alt) || caption;
  const imageId = reportImageId(src, env);
  const id = anchorId(attrs.id);
  const classes = ["doc-image", inline ? "doc-image-inline" : "", classList(attrs.classes)].filter(Boolean).join(" ");
  const idAttr = id ? ` id="${id}"` : "";
  const [tagName, capTag, end] = inline ? ["span", "span", ""] : ["figure", "figcaption", "\n"];
  const open = `<${tagName}${idAttr} class="${classes}"${inline ? "" : lineAttr(token)}>`;
  if (!imageId) {
    // only the images uploaded to the report are shown: an address would make the reader's browser contact that site
    return `${open}<span class="doc-image-missing" title="${tr("Only images uploaded to the report are shown")}">${tr("[image: {alt}]", { alt: escapeHtml(alt || src) })}</span></${tagName}>${end}`;
  }
  const imgClasses = ["doc-image-img", flag(attrs.border) ? "doc-image-border" : "", flag(attrs.shadow) ? "doc-image-shadow" : ""].filter(Boolean).join(" ");
  const width = cssLength(attrs.width);
  const img = `<img data-report-image="${imageId}" alt="${escapeHtml(alt)}" class="${imgClasses}"${width ? ` style="max-width: ${width}"` : ""} loading="lazy">`;
  const body = flag(attrs.lightbox) ? `<span class="doc-image-lightbox" data-sc-lightbox role="button" tabindex="0" aria-label="${tr("Enlarge image")}">${img}</span>` : img;
  const cap = caption ? `<${capTag} class="doc-caption">${md.renderInline(caption, env)}</${capTag}>` : "";
  return `${open}${body}${cap}</${tagName}>${end}`;
}

function parseFileTree(text) {
  const root = { children: [], indent: -1 };
  const stack = [root];
  for (const raw of String(text).split("\n")) {
    if (!raw.trim()) continue;
    const m = /^([ \t]*)(?:[-*+][ \t]+)?(.*)$/.exec(raw);
    const indent = m[1].replace(/\t/g, "  ").length;
    let rest = m[2].trim();
    let comment = "";
    const c = /\s+#\s+(.*)$/.exec(rest);
    if (c) { comment = c[1].trim(); rest = rest.slice(0, c.index).trim(); }
    let highlight = false;
    const h = /^\*\*(.+)\*\*$/.exec(rest);
    if (h) { highlight = true; rest = h[1].trim(); }
    const placeholder = rest === "..." || rest === "\u2026";
    const item = { name: rest, comment, highlight, placeholder, directory: !placeholder && rest.endsWith("/"), children: [], indent };
    while (stack.length > 1 && stack[stack.length - 1].indent >= indent) stack.pop();
    stack[stack.length - 1].children.push(item);
    stack.push(item);
  }
  return root.children;
}

function fileTreeItem(item) {
  const directory = item.directory || item.children.length > 0;
  const type = item.placeholder ? "placeholder" : directory ? "directory" : "file";
  const name = directory && !item.name.endsWith("/") ? `${item.name}/` : item.name;
  const iconHtml = item.placeholder ? '<span class="doc-file-tree-dots">...</span>' : directory ? FOLDER_SVG : FILE_SVG;
  return `<li class="doc-file-tree-item ${directory ? "directory" : "file"}${item.highlight ? " highlight" : ""}${item.placeholder ? " placeholder" : ""}" role="treeitem" data-type="${type}">`
    + `<span class="doc-file-tree-entry"><span class="doc-file-tree-icon">${iconHtml}</span>`
    + (item.placeholder ? "" : `<span class="doc-file-tree-name">${escapeHtml(name)}</span>`)
    + (item.comment ? `<span class="doc-file-tree-comment">${escapeHtml(item.comment)}</span>` : "")
    + "</span>"
    + (item.children.length ? `<ul class="doc-file-tree-list" role="group">${item.children.map(fileTreeItem).join("")}</ul>` : "")
    + "</li>";
}

function inlineHtml(meta, md, env) {
  const a = meta.attrs;
  switch (meta.name) {
    case "doc-img":
    case "doc-image":
      return imageHtml(a, md, env, null);
    case "doc-badge": {
      const color = word(a.color, "default");
      const cls = ["doc-badge", str(a.style) === "outline" ? "doc-badge-outline" : "", color !== "default" ? `doc-badge-${color}` : "", str(a.size) === "sm" ? "doc-badge-sm" : "", classList(a.classes)].filter(Boolean).join(" ");
      return `<span class="${cls}">${icon(a.icon, "doc-badge-icon")}${escapeHtml(str(a.label))}</span>`;
    }
    case "doc-kbd": {
      const keys = str(a.key || a.keys).split("+").map((k) => k.trim()).filter(Boolean);
      if (!keys.length) return "";
      return `<span class="doc-kbd-group">${keys.map((k, i) => `${i ? '<span class="doc-kbd-separator">+</span>' : ""}<kbd class="doc-kbd">${escapeHtml(k)}</kbd>`).join("")}</span>`;
    }
    case "doc-copy": {
      const text = str(a.text).slice(0, 2000);
      if (!text) return "";
      return `<span class="doc-copy"><code class="doc-copy-text">${escapeHtml(text)}</code><button type="button" class="doc-copy-btn" data-sc-copy="${escapeHtml(text)}" aria-label="${tr("Copy to clipboard")}">${icon("copy", "doc-copy-icon", 14)}${icon("check", "doc-copy-check hidden", 14)}</button></span>`;
    }
    case "copy-link": {
      const path = str(a.path).slice(0, 2000);
      if (!path) return "";
      const label = str(a.label, tr("Copy path"));
      return `<span class="doc-copylink"><span class="doc-copylink-path">${escapeHtml(path)}</span><button type="button" class="doc-copylink-btn" data-sc-copy="${escapeHtml(path)}" data-sc-label="${escapeHtml(label)}">${escapeHtml(label)}</button></span>`;
    }
    default:
      return "";
  }
}

function leafHtml(token, md, env) {
  const { name, attrs: a } = token.meta;
  switch (name) {
    case "doc-img":
    case "doc-image":
      return imageHtml(a, md, env, token);
    default:
      return "";
  }
}

function openHtml(token, md, env) {
  const { name, attrs: a, id, kids, index, parent } = token.meta;
  const line = lineAttr(token);
  switch (name) {
    case "doc-accordion":
      return `<div class="doc-accordion"${flag(a.independent) ? "" : " data-sc-single"}${line}>\n`;
    case "doc-accordion-item": {
      const which = parent.attrs.open === true ? "0" : str(parent.attrs.open, "none").trim();
      const isOpen = which === "all" || (which !== "none" && String(index) === which);
      return `<div class="doc-accordion-item${isOpen ? " open" : ""}"><button type="button" class="doc-accordion-trigger" aria-expanded="${isOpen}" aria-controls="${id}-p" id="${id}-t"><span class="doc-accordion-title">${escapeHtml(str(a.title, tr("Item {x}", { x: index + 1 })))}</span>${icon("chevron", "doc-accordion-chevron", 16)}</button>`
        + `<div class="doc-accordion-content" role="region" id="${id}-p" aria-labelledby="${id}-t"><div class="doc-accordion-body doc-prose">\n`;
    }
    case "doc-tabs": {
      const active = Math.min(Math.max(0, intIn(a.active, 0, 99, 0)), Math.max(0, kids.length - 1));
      token.meta.active = active;
      const nav = kids.map((k, i) => {
        const title = escapeHtml(str(k.attrs.title, tr("Tab {x}", { x: i + 1 })));
        return `<button type="button" role="tab" class="doc-tab-button${i === active ? " active" : ""}" data-tab-index="${i}" data-tab-label="${title}" aria-selected="${i === active}" aria-controls="${k.id}-p" id="${k.id}-t">${title}</button>`;
      }).join("");
      return `<div class="doc-tabs"${flag(a.sync_labels) ? " data-sc-sync" : ""}${line}><div class="doc-tabs-nav" role="tablist">${nav}</div><div class="doc-tabs-content">\n`;
    }
    case "doc-tab": {
      const on = index === parent.active;
      return `<div role="tabpanel" class="doc-tab-panel${on ? " active" : ""}" id="${id}-p" aria-labelledby="${id}-t"${on ? "" : " hidden"}><div class="doc-prose">\n`;
    }
    case "doc-steps":
      return `<ol class="doc-steps"${line}>\n`;
    case "doc-step":
      return `<li class="doc-step"><div class="doc-step-number">${index + 1}</div><div class="doc-step-content doc-prose">\n`;
    case "doc-details":
      return `<details class="doc-details"${flag(a.open) ? " open" : ""}${line}><summary class="doc-details-summary">${icon("chevron-right", "doc-details-chevron", 16)}<span>${escapeHtml(str(a.title, tr("Details")))}</span></summary><div class="doc-details-content doc-prose">\n`;
    case "doc-img-grid": {
      const h = str(a.height, "25%").trim();
      const height = /^\d+(\.\d+)?%$/.test(h) ? `${h.slice(0, -1)}cqw` : /^\d+(\.\d+)?$/.test(h) ? `${h}px` : cssLength(h) || "25cqw";
      const gid = anchorId(a.id);
      // columns=N: N images in a row, each as wide as its column (height only when one is given)
      const cols = intIn(a.columns, 1, 12, 0);
      const style = cols ? `--sc-cols: ${cols}${a.height !== undefined ? `; --sc-h: ${height}; --sc-w: auto` : ""}` : `--sc-h: ${height}`;
      return `<figure class="doc-img-grid"${gid ? ` id="${gid}"` : ""} style="${style}"${line}><div class="doc-flex-container${cols ? " doc-grid-cols" : ""}">\n`;
    }
    default:
      return "";
  }
}

function closeHtml(token, md, env) {
  const { name, attrs: a } = token.meta;
  switch (name) {
    case "doc-accordion": return "</div>\n";
    case "doc-accordion-item": return "</div></div></div>\n";
    case "doc-tabs": return "</div></div>\n";
    case "doc-tab": return "</div></div>\n";
    case "doc-steps": return "</ol>\n";
    case "doc-step": return "</div></li>\n";
    case "doc-details": return "</div></details>\n";
    case "doc-img-grid": {
      const caption = str(a.caption);
      return `</div>${caption ? `<figcaption class="doc-caption">${md.renderInline(caption, env)}</figcaption>` : ""}</figure>\n`;
    }
    default: return "";
  }
}

export function shortcodePlugin(md) {
  md.block.ruler.before("fence", "shortcode", shortcodeBlock, { alt: ["paragraph", "reference", "blockquote", "list"] });
  md.inline.ruler.before("link", "shortcode_inline", shortcodeInline);
  md.inline.ruler.before("link", "figure_ref", figureRef);
  md.core.ruler.before("inline", "figures", collectFigures);

  const r = md.renderer.rules;
  r.shortcode_open = (tokens, i, _o, env) => openHtml(tokens[i], md, env);
  r.shortcode_close = (tokens, i, _o, env) => closeHtml(tokens[i], md, env);
  r.shortcode_leaf = (tokens, i, _o, env) => leafHtml(tokens[i], md, env);
  r.shortcode_raw = (tokens, i) => {
    const token = tokens[i];
    return `<div class="doc-file-tree"${lineAttr(token)}><ul class="doc-file-tree-list" role="tree">${parseFileTree(token.content).map(fileTreeItem).join("")}</ul></div>\n`;
  };
  r.shortcode_inline = (tokens, i, _o, env) => inlineHtml(tokens[i].meta, md, env);
  r.figure_ref = (tokens, i) => {
    const { anchor, label } = tokens[i].meta;
    return `<a href="#${anchor}" class="fig-ref" data-target="${anchor}">${escapeHtml(label)}</a>`;
  };
  r.shortcode_inline_open = (tokens, i) => {
    const { attrs: a } = tokens[i].meta;
    const cls = ["doc-tooltip", `doc-tooltip-${word(a.style, "underline")}`, classList(a.classes)].filter(Boolean).join(" ");
    return `<span class="${cls}" tabindex="0" aria-describedby="${tokens[i].meta.id}">`;
  };
  r.shortcode_inline_close = (tokens, i) => {
    const { attrs: a, id } = tokens[i].meta;
    return `<span class="doc-tooltip-popup" role="tooltip" id="${id}">${escapeHtml(str(a.tip))}</span></span>`;
  };
}
