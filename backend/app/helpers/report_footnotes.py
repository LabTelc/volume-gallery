"""Footnotes for the report markdown, the same dialect as frontend/js/report-footnotes.js:

    Text[^note] and inline^[a note].

    [^note]: The text of the note; indented lines (four spaces) belong to it.

Notes are numbered in the order they are first referred to and come out as a list at the end of the text. A reference
without a definition stays text; a definition nobody refers to is dropped. The tokens are footnote_ref (inline),
footnote_block_open/close and footnote_open/close (block); the back-links are footnote_anchor tokens at the end of the
last paragraph's inline children (so a consumer that walks paragraphs needs no special case for them).
"""
from markdown_it import MarkdownIt
from markdown_it.rules_block import StateBlock
from markdown_it.rules_core import StateCore
from markdown_it.rules_inline import StateInline
from markdown_it.token import Token


def _footnote_def(state: StateBlock, start_line: int, end_line: int, silent: bool) -> bool:
    src = state.src
    start = state.bMarks[start_line] + state.tShift[start_line]
    mx = state.eMarks[start_line]
    if state.sCount[start_line] - state.blkIndent >= 4:
        return False
    if start + 4 > mx or src[start] != "[" or src[start + 1] != "^":
        return False
    pos = start + 2
    while pos < mx:
        ch = src[pos]
        if ch in " \t[":
            return False
        if ch == "]":
            break
        pos += 1
    if pos == start + 2 or pos + 1 >= mx or src[pos + 1] != ":":
        return False
    if silent:
        return True
    label = src[start + 2:pos]
    pos += 2

    refs = state.env.setdefault("footnotes", {}).setdefault("refs", {})
    refs.setdefault(":" + label, -1)

    open_tok = state.push("footnote_reference_open", "", 1)
    open_tok.meta = {"label": label}
    open_tok.map = [start_line, start_line + 1]

    old_b, old_t, old_s, old_parent = state.bMarks[start_line], state.tShift[start_line], state.sCount[start_line], state.parentType
    after_colon = pos
    initial = offset = state.sCount[start_line] + pos - (state.bMarks[start_line] + state.tShift[start_line])
    while pos < mx:
        ch = src[pos]
        if ch == "\t":
            offset += 4 - offset % 4
        elif ch == " ":
            offset += 1
        else:
            break
        pos += 1
    state.tShift[start_line] = pos - after_colon
    state.sCount[start_line] = offset - initial
    state.bMarks[start_line] = after_colon
    state.blkIndent += 4
    state.parentType = "footnote"
    if state.sCount[start_line] < state.blkIndent:
        state.sCount[start_line] += state.blkIndent
    state.md.block.tokenize(state, start_line, end_line)
    state.parentType = old_parent
    state.blkIndent -= 4
    state.tShift[start_line], state.sCount[start_line], state.bMarks[start_line] = old_t, old_s, old_b

    close = state.push("footnote_reference_close", "", -1)
    close.meta = {"label": label}
    return True


def _note_id(env: dict, label: str) -> int:
    lst = env["footnotes"].setdefault("list", [])
    for i, n in enumerate(lst):
        if n.get("label") == label:
            return i
    lst.append({"label": label, "count": 0})
    return len(lst) - 1


def _footnote_ref(state: StateInline, silent: bool) -> bool:
    src, start, mx = state.src, state.pos, state.posMax
    if start + 3 > mx or src[start] != "[" or src[start + 1] != "^":
        return False
    refs = state.env.get("footnotes", {}).get("refs")
    if not refs:
        return False
    pos = start + 2
    while pos < mx:
        ch = src[pos]
        if ch in " \n\t[":
            return False
        if ch == "]":
            break
        pos += 1
    if pos == start + 2 or pos >= mx:
        return False
    label = src[start + 2:pos]
    if ":" + label not in refs:
        return False
    if not silent:
        i = _note_id(state.env, label)
        note = state.env["footnotes"]["list"][i]
        tok = state.push("footnote_ref", "", 0)
        tok.meta = {"id": i, "subId": note["count"], "label": label}
        note["count"] += 1
    state.pos = pos + 1
    return True


def _footnote_inline(state: StateInline, silent: bool) -> bool:
    src, start, mx = state.src, state.pos, state.posMax
    if start + 2 >= mx or src[start] != "^" or src[start + 1] != "[":
        return False
    label_end = state.md.helpers.parseLinkLabel(state, start + 1)
    if label_end < 0:
        return False
    if not silent:
        lst = state.env.setdefault("footnotes", {}).setdefault("list", [])
        i = len(lst)
        tokens: list = []
        state.md.inline.parse(src[start + 2:label_end], state.md, state.env, tokens)
        lst.append({"tokens": tokens, "count": 1})
        tok = state.push("footnote_ref", "", 0)
        tok.meta = {"id": i, "subId": 0}
    state.pos = label_end + 1
    return True


def _split(tokens):
    rest, defs, current = [], {}, None
    for t in tokens:
        if t.type == "footnote_reference_open":
            current = defs.setdefault(":" + t.meta["label"], [])
            continue
        if t.type == "footnote_reference_close":
            current = None
            continue
        (rest if current is None else current).append(t)
    return rest, defs


def _footnote_tail(state: StateCore) -> None:
    rest, defs = _split(state.tokens)
    lst = state.env.get("footnotes", {}).get("list") or []
    if not lst:
        state.tokens = rest
        return
    rest.append(_tok("footnote_block_open", 1))
    for i, note in enumerate(lst):
        o = _tok("footnote_open", 1)
        o.meta = {"id": i, "label": note.get("label")}
        rest.append(o)
        if "tokens" in note:
            p, inl, pc = _tok("paragraph_open", 1, "p"), _tok("inline", 0), _tok("paragraph_close", -1, "p")
            inl.children, inl.content = note["tokens"], ""
            body = [p, inl, pc]
        else:
            body = list(defs.get(":" + note["label"], []))
        anchors = []
        for k in range(note["count"]):
            a = Token("footnote_anchor", "", 0)
            a.meta = {"id": i, "subId": k, "label": note.get("label")}
            anchors.append(a)
        if body and body[-1].type == "paragraph_close" and len(body) >= 2 and body[-2].type == "inline":
            body[-2].children = list(body[-2].children or []) + anchors
        elif anchors:
            p, inl, pc = _tok("paragraph_open", 1, "p"), _tok("inline", 0), _tok("paragraph_close", -1, "p")
            inl.children = anchors
            body += [p, inl, pc]
        rest += body
        rest.append(_tok("footnote_close", -1))
    rest.append(_tok("footnote_block_close", -1))
    state.tokens = rest


def _tok(kind: str, nesting: int, tag: str = "") -> Token:
    t = Token(kind, tag, nesting)
    t.block = True
    return t


def footnote_plugin(md: MarkdownIt) -> None:
    md.block.ruler.before("reference", "footnote_def", _footnote_def, {"alt": ["paragraph", "reference"]})
    md.inline.ruler.after("image", "footnote_inline", _footnote_inline)
    md.inline.ruler.after("footnote_inline", "footnote_ref", _footnote_ref)
    md.core.ruler.after("inline", "footnote_tail", _footnote_tail)
