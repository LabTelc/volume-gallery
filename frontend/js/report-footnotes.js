// Footnotes for the report markdown (js/report-markdown.js): the text [^note] in a paragraph refers to a definition
// written anywhere in the report on a line of its own,
//
//     [^note]: The text of the note. It may go on in lines indented by four spaces
//         (and in further indented paragraphs).
//
// Notes are numbered in the order they are first referred to and listed at the end of the report with a back-link
// (↩) to every place that refers to them. A definition nothing refers to is not shown; a reference without a
// definition stays plain text. Inline notes, ^[like this], are supported too.
// (Same dialect as markdown-it-footnote, written out here so the report needs no further dependency.)

import { tr } from "./i18n.js";

function footnoteDef(state, startLine, endLine, silent) {
  const src = state.src;
  const start = state.bMarks[startLine] + state.tShift[startLine];
  const max = state.eMarks[startLine];
  if (state.sCount[startLine] - state.blkIndent >= 4) return false;
  if (start + 4 > max || src.charCodeAt(start) !== 0x5b /* [ */ || src.charCodeAt(start + 1) !== 0x5e /* ^ */) return false;
  let pos = start + 2;
  for (; pos < max; pos++) {
    const ch = src.charCodeAt(pos);
    if (ch === 0x20 || ch === 0x09 || ch === 0x5b) return false;
    if (ch === 0x5d /* ] */) break;
  }
  if (pos === start + 2 || pos + 1 >= max || src.charCodeAt(pos + 1) !== 0x3a /* : */) return false;
  if (silent) return true;
  const label = src.slice(start + 2, pos);
  pos += 2; // after "]:"

  const env = state.env;
  env.footnotes = env.footnotes || {};
  env.footnotes.refs = env.footnotes.refs || {};
  if (!(":" + label in env.footnotes.refs)) env.footnotes.refs[":" + label] = -1; // the first definition wins

  const open = state.push("footnote_reference_open", "", 1);
  open.meta = { label };
  open.map = [startLine, startLine + 1];

  const oldBMark = state.bMarks[startLine];
  const oldTShift = state.tShift[startLine];
  const oldSCount = state.sCount[startLine];
  const oldParentType = state.parentType;
  const afterColon = pos;
  const initial = state.sCount[startLine] + pos - (state.bMarks[startLine] + state.tShift[startLine]);
  let offset = initial;
  while (pos < max) {
    const ch = src.charCodeAt(pos);
    if (ch === 0x09) offset += 4 - (offset % 4);
    else if (ch === 0x20) offset++;
    else break;
    pos++;
  }
  state.tShift[startLine] = pos - afterColon;
  state.sCount[startLine] = offset - initial;
  state.bMarks[startLine] = afterColon;
  state.blkIndent += 4;
  state.parentType = "footnote";
  if (state.sCount[startLine] < state.blkIndent) state.sCount[startLine] += state.blkIndent;
  state.md.block.tokenize(state, startLine, endLine, true);
  state.parentType = oldParentType;
  state.blkIndent -= 4;
  state.tShift[startLine] = oldTShift;
  state.sCount[startLine] = oldSCount;
  state.bMarks[startLine] = oldBMark;

  const close = state.push("footnote_reference_close", "", -1);
  close.meta = { label };
  return true;
}

function noteId(env, label) {
  const list = env.footnotes.list || (env.footnotes.list = []);
  const key = label;
  let id = list.findIndex((n) => n.label === key);
  if (id === -1) { list.push({ label: key, count: 0 }); id = list.length - 1; }
  return id;
}

// [^label]
function footnoteRef(state, silent) {
  const src = state.src;
  const start = state.pos;
  const max = state.posMax;
  if (start + 3 > max || src.charCodeAt(start) !== 0x5b || src.charCodeAt(start + 1) !== 0x5e) return false;
  if (!state.env.footnotes || !state.env.footnotes.refs) return false;
  let pos = start + 2;
  while (pos < max) {
    const ch = src.charCodeAt(pos);
    if (ch === 0x20 || ch === 0x0a || ch === 0x09 || ch === 0x5b) return false;
    if (ch === 0x5d) break;
    pos++;
  }
  if (pos === start + 2 || pos >= max) return false;
  const label = src.slice(start + 2, pos);
  if (!((":" + label) in state.env.footnotes.refs)) return false;
  if (!silent) {
    const id = noteId(state.env, label);
    const note = state.env.footnotes.list[id];
    const token = state.push("footnote_ref", "", 0);
    token.meta = { id, subId: note.count++, label };
  }
  state.pos = pos + 1;
  return true;
}

// ^[text of the note]
function footnoteInline(state, silent) {
  const src = state.src;
  const start = state.pos;
  const max = state.posMax;
  if (start + 2 >= max || src.charCodeAt(start) !== 0x5e || src.charCodeAt(start + 1) !== 0x5b) return false;
  const labelStart = start + 2;
  const labelEnd = state.md.helpers.parseLinkLabel(state, start + 1);
  if (labelEnd < 0) return false;
  if (!silent) {
    const env = state.env;
    env.footnotes = env.footnotes || {};
    const list = env.footnotes.list || (env.footnotes.list = []);
    const id = list.length;
    const tokens = [];
    state.md.inline.parse(src.slice(labelStart, labelEnd), state.md, env, tokens);
    list.push({ tokens, count: 1 });
    const token = state.push("footnote_ref", "", 0);
    token.meta = { id, subId: 0 };
  }
  state.pos = labelEnd + 1;
  return true;
}

// After the text is parsed: take the definitions out of the flow of the text and put the list of the notes at its end.
function footnoteTail(state) {
  // md.renderInline() (the caption of a [doc-img] or [doc-img-grid]) shares the text's env: the list belongs at the
  // end of the text, not under every caption
  if (state.inlineMode) return;
  const env = state.env;
  if (!env.footnotes || !env.footnotes.list || !env.footnotes.list.length) {
    // definitions nothing refers to are not shown
    if (state.tokens.some((t) => t.type === "footnote_reference_open")) state.tokens = dropDefinitions(state.tokens).rest;
    return;
  }
  const { rest, defs } = dropDefinitions(state.tokens);
  const list = env.footnotes.list;
  const T = state.Token;
  const out = rest;
  out.push(Object.assign(new T("footnote_block_open", "", 1), { block: true }));
  for (let i = 0; i < list.length; i++) {
    const note = list[i];
    const open = new T("footnote_open", "", 1);
    open.meta = { id: i, label: note.label };
    open.block = true;
    out.push(open);
    let body;
    if (note.tokens) {
      const p = new T("paragraph_open", "p", 1); p.block = true;
      const inline = new T("inline", "", 0); inline.children = note.tokens; inline.content = ""; inline.block = true;
      const pc = new T("paragraph_close", "p", -1); pc.block = true;
      body = [p, inline, pc];
    } else {
      body = defs[":" + note.label] || [];
    }
    let last = null;
    if (body.length && body[body.length - 1].type === "paragraph_close") { last = body[body.length - 1]; body = body.slice(0, -1); }
    for (const t of body) out.push(t);
    for (let k = 0; k < note.count; k++) {
      const a = new T("footnote_anchor", "", 0);
      a.meta = { id: i, subId: k, label: note.label };
      out.push(a);
    }
    if (last) out.push(last);
    const close = new T("footnote_close", "", -1);
    close.block = true;
    out.push(close);
  }
  out.push(Object.assign(new T("footnote_block_close", "", -1), { block: true }));
  state.tokens = out;
}

function dropDefinitions(tokens) {
  const rest = [];
  const defs = {};
  let current = null;
  for (const t of tokens) {
    if (t.type === "footnote_reference_open") { current = []; defs[":" + t.meta.label] = defs[":" + t.meta.label] || current; continue; }
    if (t.type === "footnote_reference_close") { current = null; continue; }
    (current || rest).push(t);
  }
  return { rest, defs };
}

const anchorId = (env, prefix, id, sub) => `${(env && env.footnoteIdPrefix) || ""}${prefix}${id + 1}${sub > 0 ? ":" + sub : ""}`;

export function footnotePlugin(md) {
  md.block.ruler.before("reference", "footnote_def", footnoteDef, { alt: ["paragraph", "reference"] });
  md.inline.ruler.after("image", "footnote_inline", footnoteInline);
  md.inline.ruler.after("footnote_inline", "footnote_ref", footnoteRef);
  md.core.ruler.after("inline", "footnote_tail", footnoteTail);

  const r = md.renderer.rules;
  r.footnote_ref = (tokens, i, options, env) => {
    const { id, subId } = tokens[i].meta;
    return `<sup class="footnote-ref"><a href="#${anchorId(env, "fn", id, 0)}" id="${anchorId(env, "fnref", id, subId)}">[${id + 1}]</a></sup>`;
  };
  r.footnote_block_open = () => '<hr class="footnotes-sep">\n<section class="footnotes">\n<ol class="footnotes-list">\n';
  r.footnote_block_close = () => "</ol>\n</section>\n";
  r.footnote_open = (tokens, i, options, env) => `<li id="${anchorId(env, "fn", tokens[i].meta.id, 0)}" class="footnote-item">`;
  r.footnote_close = () => "</li>\n";
  r.footnote_anchor = (tokens, i, options, env) => {
    const { id, subId } = tokens[i].meta;
    return ` <a href="#${anchorId(env, "fnref", id, subId)}" class="footnote-backref" aria-label="${tr("Back to the text")}">↩︎</a>`;
  };
}
