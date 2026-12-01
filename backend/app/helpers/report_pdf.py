"""Renders the report of a project (markdown text, its images, the list of attachments) as a PDF.

This is the work of the processing task "report_pdf" (processing.py); it knows nothing about the database or the web
app: the caller hands over a `ReportDocument` (what to print, and a function that fetches the bytes of an uploaded image)
and a file name, and gets the size of the PDF back.

The text is read with the same dialect as the report page (frontend/js/report-markdown.js):
  - the usual markdown (headings, lists, tables, code, quotes, links); raw HTML is NOT taken, it is printed as text
  - formulas written $x^2$ and $$ ... $$. They are not typeset: the TeX is turned into readable text (Greek letters,
    operators, superscripts and subscripts, fractions as a/b). Anything it does not know is printed as written.
  - images uploaded to the report, ![caption](img:12), or by the file name one was uploaded with (![caption](name.jpg),
    as pages written for Grav refer to them); the caption is printed under the picture. An image from another
    site is never fetched (as on the report page): it is printed as "[image: ...]".
  - the doc-* shortcodes (docs/report_shortcodes.md): tabs, accordions, steps and details become a bold title above
    their text, badges and keys become plain text, a file tree is a code block, the images of an image
    grid are printed side by side. A shortcode with content may be written on one line
    ([doc-img-grid] ![a](img:1) [/doc-img-grid]). A shortcode that is not closed is left as text, like the page does.
  - figure references: @fig-1 is a link to the [doc-img] or [doc-img-grid] with id=fig-1 (see _figures).
Body text is justified. The headings are the PDF's outline, shown in the viewer's side panel when it opens. Each
attachment links to its file by name, so the links work when the PDF is kept in the folder of the attachments.
Links are kept for http(s) and mailto addresses only. Nothing in the text can make this code read a file or open a
connection: every piece of text is escaped before it goes into a paragraph, and the only files read are the images the
caller's function returns.

Text needs a Unicode font (a Czech report must come out right): DejaVu Sans is used when it is installed
(fonts-dejavu-core in the Docker image, plus fonts-dejavu-extra for the italic faces, or a folder given by VG_PDF_FONT_DIR).
The person may choose another family (see _FAMILIES); a character it lacks is then printed in DejaVu Sans. Without DejaVu the built-in Helvetica is used
and what it cannot print becomes "?".
"""
import io
import os
import re
import threading
import unicodedata
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Dict, List, Mapping, Optional, Sequence, Tuple
from urllib.parse import quote, unquote
from xml.sax.saxutils import escape as _xml_escape

from markdown_it import MarkdownIt
from PIL import Image as PILImage
from reportlab.lib import colors
from reportlab.lib.enums import TA_CENTER, TA_JUSTIFY, TA_LEFT, TA_RIGHT
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.pdfmetrics import stringWidth
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.pdfgen import canvas as rl_canvas
from reportlab.platypus import (
    BaseDocTemplate, Flowable, Frame, HRFlowable, Image, KeepTogether, ListFlowable, ListItem, PageTemplate,
    Paragraph, Preformatted, Spacer, Table, TableStyle,
)

from .report_footnotes import footnote_plugin

ImageLoader = Callable[[int], Optional[bytes]]
Progress = Callable[[int, int], None]

MAX_IMAGE_SIDE = 2400        # pixels: a bigger picture is scaled down (a 20 MB photo would make a huge PDF)
_MARGIN = 20 * mm
_PAGE_W, _PAGE_H = A4
_CONTENT_W = _PAGE_W - 2 * _MARGIN
_CONTENT_H = _PAGE_H - 2 * _MARGIN
_INK = colors.HexColor("#1f2933")
_MUTED = colors.HexColor("#616e7c")
_RULE = colors.HexColor("#cbd2d9")
_LINK = "#1a56db"
_CODE_BG = colors.HexColor("#f1f3f5")
_HEAD_BG = colors.HexColor("#e4e7eb")


@dataclass
class Attachment:
    filename: str
    size: int = 0
    description: str = ""


@dataclass
class ReportDocument:
    title: str
    markdown: str
    description: str = ""
    tags: Sequence[str] = ()
    attachments: Sequence[Attachment] = ()
    updated_at: Optional[datetime] = None
    updated_by: Optional[str] = None
    generated_at: Optional[datetime] = None
    image_loader: ImageLoader = field(default=lambda _id: None)
    # the file names of the uploaded images -> their ids: the text may give an image by its file name
    image_names: Mapping[str, int] = field(default_factory=dict)


def _name_key(name: str) -> str:
    return unicodedata.normalize("NFC", name).lower()


def _image_name_map(names: Mapping[str, int]) -> Dict[str, int]:
    """file name -> id, keyed like the page does it (js/report-shortcodes.js): the newest upload of a name wins."""
    out: Dict[str, int] = {}
    for name, image_id in sorted(names.items(), key=lambda kv: kv[1]):
        if name:
            out[_name_key(name)] = image_id
    return out


def _image_id_by_name(src: str, names: Mapping[str, int]) -> Optional[int]:
    """The id of the uploaded image a src that is a file name (or a path ending in one) refers to. An address
    (https:, data:, //host) is never a file name."""
    src = (src or "").strip()
    if not names or not src or re.match(r"^[a-z][a-z0-9+.-]*:", src, re.I) or src.startswith("//"):
        return None
    name = unquote(re.split(r"[?#]", src)[0].split("/")[-1])
    return names.get(_name_key(name)) if name else None


def download_name(slug: str) -> str:
    return f"{slug}_report.pdf"


# ------------------------------------------------------------------------------------------------------- fonts

class _Fonts:
    def __init__(self, sans: str, bold: str, mono: str, unicode_ok: bool, glyphs: Optional[set],
                 fallback: Optional[str] = None, fallback_glyphs: Optional[set] = None):
        self.sans, self.bold, self.mono = sans, bold, mono
        self.unicode = unicode_ok
        self._glyphs = glyphs
        # a second font (DejaVu Sans) for the characters the chosen one lacks, e.g. the math symbols of Liberation
        self._fallback = fallback if glyphs is not None and fallback_glyphs else None
        self._fallback_glyphs = fallback_glyphs if self._fallback else None
        self._printable = (glyphs | fallback_glyphs) if self._fallback else glyphs

    def clean(self, text: str, primary_only: bool = False) -> str:
        """The text with every character no font can print replaced, and control characters removed.
        `primary_only`: for text that is drawn without markup (the page footer), so only the chosen font counts."""
        text = _CONTROL_RE.sub("", text)
        if text.isascii():
            return text
        if self._glyphs is not None:
            ok = self._glyphs if primary_only else self._printable
            return "".join(c if (ord(c) < 128 or ord(c) in ok) else "\ufffd" for c in text)
        return text.encode("cp1252", "replace").decode("cp1252")

    def wrap(self, markup: str) -> str:
        """Paragraph markup with each run of characters that the chosen font lacks but the fallback font has put in
        a <font> of the fallback (text between < and > is left alone)."""
        if self._fallback is None or markup.isascii():
            return markup
        out: List[str] = []
        run: List[str] = []
        in_tag = False
        for c in markup:
            o = ord(c)
            if c == "<":
                in_tag = True
            elif c == ">":
                in_tag = False
            if not in_tag and o >= 128 and o not in self._glyphs and o in self._fallback_glyphs:
                run.append(c)
                continue
            if run:
                out.append(f'<font face="{self._fallback}">{"".join(run)}</font>')
                run = []
            out.append(c)
        if run:
            out.append(f'<font face="{self._fallback}">{"".join(run)}</font>')
        return "".join(out)


_CONTROL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u200b-\u200f\u2028\u2029\ufeff]")
def _user_font_dirs() -> Tuple[str, ...]:
    """The folders fonts installed for one user go to (on a development machine: Windows 10+ puts a font installed by
    double-clicking it here, not in C:/Windows/Fonts)."""
    out = []
    if os.environ.get("LOCALAPPDATA"):
        out.append(os.path.join(os.environ["LOCALAPPDATA"], "Microsoft", "Windows", "Fonts"))
    try:
        home = Path.home()
        out += [str(home / "Library" / "Fonts"), str(home / ".local" / "share" / "fonts"), str(home / ".fonts")]
    except RuntimeError:  # no home folder
        pass
    return tuple(out)


_USER_FONT_DIRS = _user_font_dirs()
_FONT_DIRS = (
    "/usr/share/fonts/truetype/dejavu", "/usr/share/fonts/dejavu", "/usr/share/fonts/TTF",
    "/usr/share/fonts/dejavu-sans-fonts", "/Library/Fonts", "C:/Windows/Fonts",
) + _USER_FONT_DIRS
_LIBERATION_DIRS = (
    "/usr/share/fonts/truetype/liberation2", "/usr/share/fonts/truetype/liberation", "/usr/share/fonts/liberation",
    "/usr/share/fonts/liberation-fonts", "/usr/share/fonts/TTF", "/Library/Fonts", "C:/Windows/Fonts",
) + _USER_FONT_DIRS
_NOTO_DIRS = (
    "/usr/share/fonts/truetype/noto", "/usr/share/fonts/noto", "/usr/share/fonts/google-noto",
    "/usr/share/fonts/google-noto-vf", "/Library/Fonts",
) + _USER_FONT_DIRS
DEFAULT_FAMILY = "dejavu-sans"
# id -> (name shown to the person, folders searched, (regular, bold, italic, bold italic)). The id is stored in the
# task, so ids are never renamed. A folder given by VG_PDF_FONT_DIR is searched first for every family.
_FAMILIES: Dict[str, Tuple[str, Tuple[str, ...], Tuple[str, str, str, str]]] = {
    "dejavu-sans": ("DejaVu Sans", _FONT_DIRS,
                    ("DejaVuSans.ttf", "DejaVuSans-Bold.ttf", "DejaVuSans-Oblique.ttf", "DejaVuSans-BoldOblique.ttf")),
    "dejavu-serif": ("DejaVu Serif", _FONT_DIRS,
                     ("DejaVuSerif.ttf", "DejaVuSerif-Bold.ttf", "DejaVuSerif-Italic.ttf", "DejaVuSerif-BoldItalic.ttf")),
    "dejavu-condensed": ("DejaVu Sans Condensed", _FONT_DIRS,
                         ("DejaVuSansCondensed.ttf", "DejaVuSansCondensed-Bold.ttf", "DejaVuSansCondensed-Oblique.ttf",
                          "DejaVuSansCondensed-BoldOblique.ttf")),
    "liberation-sans": ("Liberation Sans (like Arial)", _LIBERATION_DIRS,
                        ("LiberationSans-Regular.ttf", "LiberationSans-Bold.ttf", "LiberationSans-Italic.ttf",
                         "LiberationSans-BoldItalic.ttf")),
    "liberation-serif": ("Liberation Serif (like Times New Roman)", _LIBERATION_DIRS,
                         ("LiberationSerif-Regular.ttf", "LiberationSerif-Bold.ttf", "LiberationSerif-Italic.ttf",
                          "LiberationSerif-BoldItalic.ttf")),
    "noto-sans": ("Noto Sans", _NOTO_DIRS,
                  ("NotoSans-Regular.ttf", "NotoSans-Bold.ttf", "NotoSans-Italic.ttf", "NotoSans-BoldItalic.ttf")),
    "noto-serif": ("Noto Serif", _NOTO_DIRS,
                   ("NotoSerif-Regular.ttf", "NotoSerif-Bold.ttf", "NotoSerif-Italic.ttf", "NotoSerif-BoldItalic.ttf")),
}
_MONO_FILE = "DejaVuSansMono.ttf"   # code is always set in DejaVu Sans Mono
_fonts_cache: Dict[Tuple[str, str], _Fonts] = {}
_fonts_lock = threading.Lock()


def _folders(dirs: Tuple[str, ...], font_dir: Optional[str]) -> List[Path]:
    return ([Path(font_dir)] if font_dir else []) + [Path(p) for p in dirs]


def _find_family(family: str, font_dir: Optional[str]) -> Optional[Dict[str, Path]]:
    """The font files of a family ({"sans", "bold", "italic", "bolditalic"}), or None when it is not installed. A family
    needs its regular and bold files; a missing italic face is replaced by the upright one (Debian's fonts-dejavu-core
    has no Oblique files: they are in fonts-dejavu-extra), so the PDF does not fall back to Helvetica for it."""
    _label, dirs, names = _FAMILIES[family]
    for folder in _folders(dirs, font_dir):
        paths = dict(zip(("sans", "bold", "italic", "bolditalic"), (folder / n for n in names)))
        if not (paths["sans"].is_file() and paths["bold"].is_file()):
            continue
        if not paths["italic"].is_file():
            paths["italic"] = paths["sans"]
        if not paths["bolditalic"].is_file():
            paths["bolditalic"] = paths["bold"]
        return paths
    return None


def available_families(font_dir: Optional[str] = None) -> List[Dict[str, str]]:
    """[{"id", "label"}] of the font families this server can print a report in (DejaVu Sans first)."""
    found = [{"id": fid, "label": spec[0]} for fid, spec in _FAMILIES.items() if _find_family(fid, font_dir)]
    return found or [{"id": DEFAULT_FAMILY, "label": "Built-in font (limited characters)"}]


def _register(name: str, path: Path) -> str:
    try:
        pdfmetrics.getFont(name)
    except KeyError:
        pdfmetrics.registerFont(TTFont(name, str(path)))
    return name


def _build_fonts(family: str, font_dir: Optional[str]) -> Optional[_Fonts]:
    paths = _find_family(family, font_dir)
    if paths is None:
        return None
    try:
        names = {k: _register(f"VG-{family}-{k}", p) for k, p in paths.items()}
        pdfmetrics.registerFontFamily(names["sans"], normal=names["sans"], bold=names["bold"],
                                      italic=names["italic"], boldItalic=names["bolditalic"])
        glyphs = set(pdfmetrics.getFont(names["sans"]).face.charToGlyph)
        mono = names["sans"]   # without DejaVu Sans Mono, code is not monospaced but still printed right
        for folder in _folders(_FONT_DIRS, font_dir):
            if (folder / _MONO_FILE).is_file():
                mono = _register("VG-mono", folder / _MONO_FILE)
                break
        fallback, fallback_glyphs = None, None
        if family != DEFAULT_FAMILY:
            base = _find_family(DEFAULT_FAMILY, font_dir)
            if base is not None:
                fallback = _register(f"VG-{DEFAULT_FAMILY}-sans", base["sans"])
                fallback_glyphs = set(pdfmetrics.getFont(fallback).face.charToGlyph)
        return _Fonts(names["sans"], names["bold"], mono, True, glyphs, fallback, fallback_glyphs)
    except Exception:  # noqa: BLE001 - a broken font file: the next choice, in the end the built-in fonts
        return None


def _load_fonts(font_dir: Optional[str], family: str = DEFAULT_FAMILY) -> _Fonts:
    if family not in _FAMILIES:
        family = DEFAULT_FAMILY
    key = (family, font_dir or "")
    with _fonts_lock:
        if key in _fonts_cache:
            return _fonts_cache[key]
        fonts = _build_fonts(family, font_dir)
        if fonts is None and family != DEFAULT_FAMILY:
            fonts = _build_fonts(DEFAULT_FAMILY, font_dir)   # the chosen family is not installed here
        if fonts is None:
            fonts = _Fonts("Helvetica", "Helvetica-Bold", "Courier", False, None)
        _fonts_cache[key] = fonts
        return fonts


# ------------------------------------------------------------------------------------- shortcodes -> markdown

_ATTR = r"""[A-Za-z_][\w-]*(?:=(?:"[^"]*"|'[^']*'|[^\s\]]*))?"""
_TAG_LINE = re.compile(rf"""^[ \t]*\[(/?)([a-z][a-z0-9-]*)((?:\s+{_ATTR})*)\s*/?\][ \t]*$""")
_INLINE_TAG = re.compile(rf"""\[(doc-badge|doc-kbd|doc-copy|copy-link)((?:\s+{_ATTR})*)\s*\]""")
_TOOLTIP = re.compile(rf"""\[doc-tooltip((?:\s+{_ATTR})*)\s*\](.*?)\[/doc-tooltip\]""")
_ATTR_PAIR = re.compile(r"""([A-Za-z_][\w-]*)(?:=("[^"]*"|'[^']*'|[^\s\]]*))?""")
_FENCE = re.compile(r"^[ ]{0,3}(`{3,}|~{3,})")
_CODE_SPAN = re.compile(r"(`+[^`\n]*?`+)")
_CONTAINERS = {"doc-accordion", "doc-accordion-item", "doc-tabs", "doc-tab", "doc-steps", "doc-step", "doc-details",
               "doc-img-grid", "doc-file-tree"}
_IMG_SRC = re.compile(r"^(?:img:)?(\d+)$")
_DOC_IMG = re.compile(rf"""\[(doc-image|doc-img)((?:\s+{_ATTR})*)\s*/?\]""")
_MD_IMAGE = re.compile(r"""!\[((?:\\.|[^\]\\])*)\]\(\s*(<[^>\n]*>|[^\s)]+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)""")
_ONE_LINE = re.compile(rf"""^([ \t]*)(\[([a-z][a-z0-9-]*)(?:\s+{_ATTR})*\s*\])(.*)(\[/\3[ \t]*\])[ \t]*$""")
# marks a paragraph the builder treats specially (see _Builder.paragraph): the images of an image grid, the caption
# of a grid, the anchor a figure reference jumps to. These characters are taken out of the text first.
_GRID_MARK, _GRID_END = "\ue000", "\ue001"
_GRID_RE = re.compile(f"^{_GRID_MARK}grid:(\\d+):([0-9.]+(?:%|px))?{_GRID_END}\\s*")
_CAPTION_RE = re.compile(f"^{_GRID_MARK}caption{_GRID_END}\\s*")
_ANCHOR_RE = re.compile(f"^{_GRID_MARK}anchor:(sc-[A-Za-z0-9_-]{{1,60}}){_GRID_END}\\s*$")
_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,60}$")
_FIG_REF = re.compile(r"(?<![\w@\[])@([A-Za-z0-9_-]{1,60})")   # not in an address, not as the words of a link
_CAPTION_LABEL = re.compile(r"^\s*\*\*(.+?)\*\*")


def _attrs(raw: str) -> Dict[str, object]:
    out: Dict[str, object] = {}
    for m in _ATTR_PAIR.finditer(raw or ""):
        value = m.group(2)
        if value is None:
            out[m.group(1).lower()] = True
        else:
            out[m.group(1).lower()] = value[1:-1] if value[:1] in "\"'" and value[-1:] == value[:1] else value
    return out


def _s(value: object) -> str:
    return value if isinstance(value, str) else ""


def _alt(text: str) -> str:
    return re.sub(r"\s+", " ", text).replace("[", "\\[").replace("]", "\\]").strip()


def _code_span(text: str) -> str:
    text = re.sub(r"\s+", " ", text).strip()
    if not text:
        return ""
    ticks = "`" * (max((len(m) for m in re.findall(r"`+", text)), default=0) + 1)
    return f"{ticks} {text} {ticks}"


def _fences(lines: List[str]) -> List[bool]:
    """Which lines are inside a fenced code block (they are left alone)."""
    in_fence, fence = [], None
    for line in lines:
        m = _FENCE.match(line)
        if fence is None:
            in_fence.append(False)
            if m:
                fence = m.group(1)
        else:
            in_fence.append(True)
            if m and m.group(1)[0] == fence[0] and len(m.group(1)) >= len(fence) and line.strip() == m.group(1):
                fence = None
    return in_fence


def _balanced(text: str, name: str) -> bool:
    """`text` closes every [name ...] it opens, and closes nothing it did not open."""
    depth = 0
    for m in re.finditer(rf"\[(/?){re.escape(name)}(?=[\s\]/])", text):
        depth += -1 if m.group(1) else 1
        if depth < 0:
            return False
    return depth == 0


def _split_one_line(line: str) -> List[str]:
    """A shortcode with content written on one line, `[name ...] content [/name]`, as the three lines it stands for."""
    m = _ONE_LINE.match(line)
    if not m or m.group(3) not in _CONTAINERS or m.group(3) == "doc-file-tree" or not _balanced(m.group(4), m.group(3)):
        return [line]
    indent = m.group(1)
    return [indent + m.group(2)] + _split_one_line(indent + m.group(4).strip()) + [indent + m.group(5)]


def _image_src(src: str) -> Optional[str]:
    """A markdown image destination for the src of a [doc-img]: img:12, or a file name that is looked up later."""
    src = src.strip()
    im = _IMG_SRC.match(src)
    if im:
        return f"img:{im.group(1)}"
    if src and not re.search(r"[<>\n\\]", src):
        return f"<{src}>"
    return None


def _doc_img_markdown(raw_attrs: str) -> str:
    a = _attrs(raw_attrs)
    src = _s(a.get("src")).strip()
    alt = _s(a.get("caption")) or _s(a.get("alt"))
    dest = _image_src(src)
    return f"![{_alt(alt)}]({dest})" if dest else f"[image: {_alt(alt or src)}]"


def _figure_label(caption: str, number: int) -> str:
    """What a reference to a figure reads: the bold label its caption starts with (**Obr. 1:** -> "Obr. 1"), or its
    number. The same rule as the page (js/report-shortcodes.js)."""
    m = _CAPTION_LABEL.match(caption or "")
    label = re.sub(r"[\s:.]+$", "", m.group(1)).strip() if m else ""
    return label or str(number)


def _figures(lines: List[str], in_fence: List[bool], paired: Dict[int, int]) -> Dict[str, Tuple[str, str]]:
    """The figures a reference can point to: id -> (anchor name, label). A figure is a [doc-img] on a line of its own
    or a [doc-img-grid]; all are counted for the numbers, those with an id can be referred to."""
    out: Dict[str, Tuple[str, str]] = {}
    number = 0
    for i, line in enumerate(lines):
        m = None if in_fence[i] else _TAG_LINE.match(line)
        if not m or m.group(1) or m.group(2) not in ("doc-img", "doc-image", "doc-img-grid"):
            continue
        if m.group(2) == "doc-img-grid" and i not in paired:
            continue
        number += 1
        a = _attrs(m.group(3))
        fid = _s(a.get("id")).strip()
        if _ID_RE.match(fid) and fid not in out:
            out[fid] = (f"sc-{fid}", _figure_label(_s(a.get("caption")), number))
    return out


def _anchor_line(attrs: Dict[str, object], figures: Dict[str, Tuple[str, str]]) -> List[str]:
    fid = _s(attrs.get("id")).strip()
    return [f"{_GRID_MARK}anchor:{figures[fid][0]}{_GRID_END}", ""] if fid in figures else []


def _grid_height(value: object) -> str:
    """The height of the images of a grid, as on the page: a % of the width or pixels; "" when none is given."""
    m = re.match(r"^(\d+(?:\.\d+)?)(%|px)?$", _s(value).strip())
    return f"{m.group(1)}{m.group(2) or 'px'}" if m else ""


def _grid_lines(attrs: Dict[str, object], body: List[str], figures: Dict[str, Tuple[str, str]]) -> List[str]:
    """The images of a [doc-img-grid] as one paragraph, marked so the builder prints them side by side; any other
    text in it below them."""
    images: List[str] = []
    rest: List[str] = []
    for line in body:
        found = []
        for m in sorted(list(_MD_IMAGE.finditer(line)) + list(_DOC_IMG.finditer(line)), key=lambda m: m.start()):
            if found and m.start() < found[-1].end():
                continue
            found.append(m)
        for m in found:
            images.append(_doc_img_markdown(m.group(2)) if m.re is _DOC_IMG else m.group(0))
        left = line
        for m in reversed(found):
            left = left[:m.start()] + left[m.end():]
        rest.append(_inline_shortcodes(left, figures) if left.strip() else "")
    try:
        cols = max(0, min(12, int(_s(attrs.get("columns")).strip())))
    except ValueError:
        cols = 0
    out = [""]
    if images:
        out += [f"{_GRID_MARK}grid:{cols}:{_grid_height(attrs.get('height'))}{_GRID_END} " + " ".join(images), ""]
    if any(r.strip() for r in rest):
        out += rest + [""]
    return out


def expand_shortcodes(source: str) -> str:
    """The report text with its doc-* shortcodes turned into plain markdown (see the module docstring)."""
    return _expand(source)[0]


def _expand(source: str) -> Tuple[str, Dict[str, str]]:
    """expand_shortcodes(), and the anchors of the figures that can be referred to (name -> label)."""
    source = source.replace(_GRID_MARK, "").replace(_GRID_END, "")
    raw = source.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    lines: List[str] = []
    for line, fenced in zip(raw, _fences(raw)):
        lines += [line] if fenced else _split_one_line(line)
    in_fence = _fences(lines)

    # pair the opening and closing tags of the block shortcodes: an unmatched tag stays text
    stack: List[Tuple[str, int]] = []
    paired: Dict[int, int] = {}   # opening line -> closing line
    closers = set()
    i = 0
    while i < len(lines):
        m = None if in_fence[i] else _TAG_LINE.match(lines[i])
        if m and m.group(2) in _CONTAINERS:
            name = m.group(2)
            if m.group(1):   # a closing tag: it closes the nearest open tag of its name
                for j in range(len(stack) - 1, -1, -1):
                    if stack[j][0] == name:
                        paired[stack[j][1]] = i
                        closers.add(i)
                        del stack[j:]
                        break
            elif name == "doc-file-tree":   # its content is not markdown: nothing inside it is a shortcode
                for j in range(i + 1, len(lines)):
                    c = None if in_fence[j] else _TAG_LINE.match(lines[j])
                    if c and c.group(1) and c.group(2) == "doc-file-tree":
                        paired[i] = j
                        closers.add(j)
                        i = j
                        break
            else:
                stack.append((name, i))
        i += 1

    figures = _figures(lines, in_fence, paired)
    out: List[str] = []
    counters: List[int] = []   # per open tabs / accordion / steps: how many children so far
    owners: List[str] = []
    i = 0
    while i < len(lines):
        line = lines[i]
        if in_fence[i]:
            out.append(line)
            i += 1
            continue
        m = _TAG_LINE.match(line)
        if m and i in closers:
            name = m.group(2)
            if owners and owners[-1] == name:
                owners.pop()
                counters.pop()
            out.append("")
            i += 1
            continue
        if m and not m.group(1) and (m.group(2) in ("doc-img", "doc-image")):
            out += [""] + _anchor_line(_attrs(m.group(3)), figures) + [_doc_img_markdown(m.group(3)), ""]
            i += 1
            continue
        if m and not m.group(1) and i in paired:
            name, a = m.group(2), _attrs(m.group(3))
            end = paired[i]
            if name == "doc-file-tree":
                body = [re.sub(r"\*\*(.+?)\*\*", r"\1", re.sub(r"^(\s*)[-*+]\s+", r"\1", t)) for t in lines[i + 1:end]]
                out += ["", "```"] + body + ["```", ""]
                i = end + 1
                continue
            if name in ("doc-tabs", "doc-accordion", "doc-steps"):
                owners.append(name)
                counters.append(0)
                out.append("")
            elif name in ("doc-tab", "doc-accordion-item", "doc-step"):
                n = counters[-1] if counters else 0
                if counters:
                    counters[-1] += 1
                if name == "doc-step":
                    title = f"Step {n + 1}"
                else:
                    title = _s(a.get("title")).strip() or (f"Tab {n + 1}" if name == "doc-tab" else f"Item {n + 1}")
                out += ["", f"**{_alt(title)}**", ""]
            elif name == "doc-details":
                out += ["", f"**{_alt(_s(a.get('title')).strip() or 'Details')}**", ""]
            elif name == "doc-img-grid":
                out += [""] + _anchor_line(a, figures)
                out += _grid_lines(a, [lines[j] for j in range(i + 1, end)], figures)
                caption = re.sub(r"\s+", " ", _s(a.get("caption"))).strip()
                out += ["", f"{_GRID_MARK}caption{_GRID_END} {caption}", ""] if caption else [""]
                i = end + 1
                continue
            i += 1
            continue
        out.append(_inline_shortcodes(line, figures))
        i += 1
    return "\n".join(out), {anchor: label for anchor, label in figures.values()}


def _inline_shortcodes(line: str, figures: Optional[Dict[str, Tuple[str, str]]] = None) -> str:
    if "[" not in line and "@" not in line:
        return line
    parts = _CODE_SPAN.split(line)
    for k in range(0, len(parts), 2):   # the even parts are outside code spans
        part = parts[k]
        if "[" not in part and "@" not in part:
            continue
        part = _TOOLTIP.sub(lambda m: f"{m.group(2)} ({_alt(_s(_attrs(m.group(1)).get('tip')))})"
                            if _s(_attrs(m.group(1)).get("tip")) else m.group(2), part)

        def single(m):
            name, a = m.group(1), _attrs(m.group(2))
            if name == "doc-badge":
                label = _s(a.get("label")).strip()
                return f"**[{_alt(label)}]**" if label else ""
            if name == "doc-kbd":
                keys = [k.strip() for k in _s(a.get("key") or a.get("keys")).split("+") if k.strip()]
                return _code_span("+".join(keys))
            if name == "doc-copy":
                return _code_span(_s(a.get("text"))[:2000])
            return _code_span(_s(a.get("path"))[:2000])   # copy-link

        part = _INLINE_TAG.sub(single, part)
        part = _DOC_IMG.sub(lambda m: _doc_img_markdown(m.group(2)), part)
        if figures and "@" in part:   # @fig-1 -> a link to the figure (a name no figure has stays as it is)
            part = _FIG_REF.sub(lambda m: f"[{_alt(figures[m.group(1)][1])}](#{figures[m.group(1)][0]})"
                                if m.group(1) in figures else m.group(0), part)
        parts[k] = part
    return "".join(parts)


# ------------------------------------------------------------------------------------------- markdown rules

def _math_inline(state, silent):
    src, start = state.src, state.pos
    if src[start] != "$":
        return False
    nxt = src[start + 1] if start + 1 < len(src) else ""
    if nxt in ("$", " ", "\t", "\n", ""):
        return False
    end = start + 1
    while True:
        end = src.find("$", end)
        if end == -1:
            return False
        backslashes = 0
        while src[end - 1 - backslashes] == "\\" and end - 1 - backslashes > start:
            backslashes += 1
        if backslashes % 2 == 1:    # an escaped \$ does not close it
            end += 1
            continue
        break
    before = src[end - 1]
    after = src[end + 1] if end + 1 < len(src) else ""
    if end == start + 1 or before in (" ", "\t") or after.isdigit():
        return False
    if not silent:
        token = state.push("math_inline", "math", 0)
        token.content = src[start + 1:end]
        token.markup = "$"
    state.pos = end + 1
    return True


def _math_block(state, start_line, end_line, silent):
    pos = state.bMarks[start_line] + state.tShift[start_line]
    mx = state.eMarks[start_line]
    if state.sCount[start_line] - state.blkIndent >= 4:
        return False
    if pos + 2 > mx or state.src[pos:pos + 2] != "$$":
        return False
    if silent:
        return True
    pos += 2
    first = state.src[pos:mx]
    last = ""
    found = False
    line = start_line
    if first.strip().endswith("$$"):
        first = first.strip()[:-2]
        found = True
    while not found:
        line += 1
        if line >= end_line:
            break
        pos = state.bMarks[line] + state.tShift[line]
        mx = state.eMarks[line]
        if pos < mx and state.tShift[line] < state.blkIndent:
            break
        text = state.src[pos:mx]
        if text.strip().endswith("$$"):
            last = text.strip()[:-2]
            found = True
    if not found:
        return False    # never closed: not a formula
    state.line = line + 1
    token = state.push("math_block", "math", 0)
    token.block = True
    middle = state.getLines(start_line + 1, line, state.tShift[start_line], True)
    token.content = ((first + "\n") if first.strip() else "") \
        + (middle if (line > start_line + 1 or not first.strip()) else "") + (last if last.strip() else "")
    token.map = [start_line, state.line]
    token.markup = "$$"
    return True


def _make_parser() -> MarkdownIt:
    md = MarkdownIt("commonmark", {"html": False, "linkify": False, "typographer": False, "breaks": False})
    md.enable(["table", "strikethrough"])
    md.use(footnote_plugin)
    md.inline.ruler.after("escape", "math_inline", _math_inline)
    md.block.ruler.after("blockquote", "math_block", _math_block, {"alt": ["paragraph", "reference", "blockquote", "list"]})
    return md


_parser = None
_parser_lock = threading.Lock()


def _md() -> MarkdownIt:
    global _parser
    with _parser_lock:
        if _parser is None:
            _parser = _make_parser()
        return _parser


# ----------------------------------------------------------------------------------------------- TeX as text

_TEX_SYMBOLS = {
    "alpha": "α", "beta": "β", "gamma": "γ", "delta": "δ", "epsilon": "ε", "varepsilon": "ε", "zeta": "ζ", "eta": "η",
    "theta": "θ", "vartheta": "ϑ", "iota": "ι", "kappa": "κ", "lambda": "λ", "mu": "μ", "nu": "ν", "xi": "ξ", "pi": "π",
    "varpi": "ϖ", "rho": "ρ", "varrho": "ϱ", "sigma": "σ", "varsigma": "ς", "tau": "τ", "upsilon": "υ", "phi": "φ",
    "varphi": "ϕ", "chi": "χ", "psi": "ψ", "omega": "ω", "Gamma": "Γ", "Delta": "Δ", "Theta": "Θ", "Lambda": "Λ",
    "Xi": "Ξ", "Pi": "Π", "Sigma": "Σ", "Upsilon": "Υ", "Phi": "Φ", "Psi": "Ψ", "Omega": "Ω",
    "times": "×", "cdot": "·", "cdots": "⋯", "ldots": "…", "dots": "…", "pm": "±", "mp": "∓", "div": "÷",
    "leq": "≤", "le": "≤", "geq": "≥", "ge": "≥", "neq": "≠", "ne": "≠", "approx": "≈", "sim": "∼", "simeq": "≃",
    "equiv": "≡", "propto": "∝", "ll": "≪", "gg": "≫", "infty": "∞", "partial": "∂", "nabla": "∇", "sum": "∑",
    "prod": "∏", "int": "∫", "oint": "∮", "sqrt": "√", "to": "→", "rightarrow": "→", "leftarrow": "←",
    "Rightarrow": "⇒", "Leftarrow": "⇐", "leftrightarrow": "↔", "Leftrightarrow": "⇔", "mapsto": "↦", "in": "∈",
    "notin": "∉", "subset": "⊂", "subseteq": "⊆", "supset": "⊃", "cup": "∪", "cap": "∩", "emptyset": "∅",
    "forall": "∀", "exists": "∃", "neg": "¬", "land": "∧", "lor": "∨", "circ": "∘", "bullet": "•", "star": "⋆",
    "ast": "∗", "degree": "°", "angle": "∠", "perp": "⊥", "parallel": "∥", "hbar": "ħ", "ell": "ℓ", "Re": "ℜ",
    "Im": "ℑ", "aleph": "ℵ", "prime": "′", "langle": "⟨", "rangle": "⟩", "lfloor": "⌊", "rfloor": "⌋",
    "lceil": "⌈", "rceil": "⌉", "vert": "|", "Vert": "‖", "lbrace": "{", "rbrace": "}",
}
_TEX_SPACES = {",": " ", ";": " ", ":": " ", " ": " ", "!": "", "quad": "  ", "qquad": "    "}
_TEX_STYLES = {"mathbf": "b", "boldsymbol": "b", "bm": "b", "textbf": "b", "mathit": "i", "textit": "i"}
_TEX_PLAIN_GROUPS = {"text", "mathrm", "mathsf", "mathtt", "mathbb", "mathcal", "mathscr", "mathfrak", "operatorname",
                     "displaystyle", "textstyle", "boldsymbol", "mbox", "hat", "bar", "vec", "tilde", "dot", "ddot",
                     "overline", "underline", "widehat", "widetilde", "overrightarrow", "mathop"}
_TEX_MAX = 4000
_TEX_DEPTH = 24


class _TexError(Exception):
    pass


def _paren(markup: str) -> str:
    """A numerator or denominator, in brackets unless it is a single word or number."""
    plain = re.sub(r"<[^>]+>", "", markup)
    return markup if re.fullmatch(r"[\w.\u0370-\u03ff]+", plain) else f"({markup})"


class _Tex:
    def __init__(self, src: str):
        self.s = src
        self.i = 0

    def group(self, depth: int) -> str:
        """The markup of the next {group} (or the next single character / command)."""
        self._skip_space()
        if self.i >= len(self.s):
            return ""
        if self.s[self.i] == "{":
            self.i += 1
            return self.until_close(depth + 1)
        if self.s[self.i] == "\\":
            return self.command(depth)
        ch = self.s[self.i]
        self.i += 1
        return _xml_escape(ch)

    def until_close(self, depth: int) -> str:
        if depth > _TEX_DEPTH:
            raise _TexError("too deep")
        out: List[str] = []
        while self.i < len(self.s):
            ch = self.s[self.i]
            if ch == "}":
                self.i += 1
                return "".join(out)
            out.append(self.item(depth))
        return "".join(out)   # a missing } is not an error: the rest is the group

    def _skip_space(self):
        while self.i < len(self.s) and self.s[self.i] in " \t\n":
            self.i += 1

    def raw_group(self) -> str:
        """The text of the next {group} as written (for \\begin{name})."""
        self._skip_space()
        if self.i < len(self.s) and self.s[self.i] == "{":
            end = self.s.find("}", self.i)
            if end != -1:
                text = self.s[self.i + 1:end]
                self.i = end + 1
                return text
        return ""

    def item(self, depth: int) -> str:
        ch = self.s[self.i]
        if ch == "{":
            self.i += 1
            return self.until_close(depth + 1)
        if ch == "\\":
            return self.command(depth)
        if ch in "^_":
            self.i += 1
            tag = "super" if ch == "^" else "sub"
            inner = self.group(depth)
            return f"<{tag}>{inner}</{tag}>" if inner else ""
        self.i += 1
        if ch == "&":
            return " "
        if ch == "~":
            return " "
        if ch == "-":
            return "\u2212"
        if ch in "\n\t":
            return " "
        return _xml_escape(ch)

    def command(self, depth: int) -> str:
        self.i += 1   # the backslash
        if self.i >= len(self.s):
            return ""
        ch = self.s[self.i]
        if not ch.isalpha():
            self.i += 1
            if ch == "\\":
                return "<br/>"
            if ch in _TEX_SPACES:
                return _TEX_SPACES[ch]
            return _xml_escape(ch)   # \{ \} \% \$ \& \_ \# ...: the character itself
        j = self.i
        while j < len(self.s) and self.s[j].isalpha():
            j += 1
        name = self.s[self.i:j]
        self.i = j
        if name in ("frac", "dfrac", "tfrac"):
            a, b = self.group(depth), self.group(depth)
            return f"{_paren(a)}/{_paren(b)}"
        if name == "sqrt":
            self._skip_space()
            index = ""
            if self.i < len(self.s) and self.s[self.i] == "[":
                end = self.s.find("]", self.i)
                if end != -1:
                    index = _xml_escape(self.s[self.i + 1:end])
                    self.i = end + 1
            inner = self.group(depth)
            return (f"<super>{index}</super>" if index else "") + "√(" + inner + ")"
        if name in ("left", "right"):
            self._skip_space()
            if self.i < len(self.s):
                if self.s[self.i] == ".":
                    self.i += 1
                    return ""
                if self.s[self.i] == "\\":
                    return self.command(depth)
                ch = self.s[self.i]
                self.i += 1
                return _xml_escape(ch)
            return ""
        if name in ("begin", "end"):
            self.raw_group()
            return ""
        if name in ("label", "tag", "nonumber", "notag", "limits", "nolimits", "big", "Big", "bigg", "Bigg"):
            if name in ("label", "tag"):
                self.raw_group()
            return ""
        if name in _TEX_STYLES:
            tag = _TEX_STYLES[name]
            return f"<{tag}>{self.group(depth)}</{tag}>"
        if name in _TEX_PLAIN_GROUPS:
            return self.group(depth)
        if name in _TEX_SPACES:
            return _TEX_SPACES[name]
        if name in _TEX_SYMBOLS:
            return _xml_escape(_TEX_SYMBOLS[name])
        return _xml_escape(name)   # \sin, \log, \max, ... and anything unknown: its name

    def run(self) -> str:
        out: List[str] = []
        while self.i < len(self.s):
            out.append(self.item(0))
        return "".join(out)


def tex_to_markup(tex: str, mono: str) -> str:
    """Paragraph markup for a formula: readable text for ordinary TeX, the TeX as written when it is too long or odd."""
    tex = tex.strip()
    if len(tex) <= _TEX_MAX:
        try:
            return _Tex(tex).run()
        except (_TexError, RecursionError, IndexError, ValueError):
            pass
    return f'<font face="{mono}">{_xml_escape(tex[:_TEX_MAX])}</font>'


# ---------------------------------------------------------------------------------------------- the images

def _prepare_image(data: bytes) -> Optional[Tuple[bytes, int, int]]:
    """(bytes reportlab can embed, width px, height px), or None when `data` is not an image after all.
    JPEG and PNG pass as they are unless they are huge; GIF, WebP and the rest are converted."""
    try:
        with PILImage.open(io.BytesIO(data)) as img:
            fmt = img.format
            img.load()
            im = img
            w, h = im.size
            if w < 1 or h < 1:
                return None
            if fmt in ("JPEG", "PNG") and max(w, h) <= MAX_IMAGE_SIDE:
                return data, w, h
            if max(w, h) > MAX_IMAGE_SIDE:
                scale = MAX_IMAGE_SIDE / max(w, h)
                im = im.resize((max(1, round(w * scale)), max(1, round(h * scale))), PILImage.LANCZOS)
            has_alpha = im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info)
            buf = io.BytesIO()
            if has_alpha:
                im.convert("RGBA").save(buf, "PNG")
            else:
                im.convert("RGB").save(buf, "JPEG", quality=85)
            return buf.getvalue(), im.size[0], im.size[1]
    except Exception:  # noqa: BLE001 - whatever is wrong with it, it is not an image we can print
        return None


# ------------------------------------------------------------------------------------------------ the styles

def _styles(f: _Fonts) -> Dict[str, ParagraphStyle]:
    base = ParagraphStyle("base", fontName=f.sans, fontSize=10, leading=14.5, textColor=_INK, spaceAfter=6)
    s = {
        "body": ParagraphStyle("body", parent=base, alignment=TA_JUSTIFY),   # text in blocks, as in a printed report
        "title": ParagraphStyle("title", parent=base, fontName=f.bold, fontSize=22, leading=27, spaceAfter=4),
        "desc": ParagraphStyle("desc", parent=base, fontSize=11, leading=15.5, textColor=_MUTED, spaceAfter=4),
        "meta": ParagraphStyle("meta", parent=base, fontSize=8.5, leading=12, textColor=_MUTED, spaceAfter=2),
        "caption": ParagraphStyle("caption", parent=base, fontSize=8.5, leading=11.5, textColor=_MUTED,
                                  alignment=TA_CENTER, spaceBefore=3, spaceAfter=10),
        "code": ParagraphStyle("code", parent=base, fontName=f.mono, fontSize=8, leading=10.5, backColor=_CODE_BG,
                               borderPadding=(5, 5, 5, 5), spaceBefore=4, spaceAfter=10, leftIndent=5, rightIndent=5),
        "math": ParagraphStyle("math", parent=base, fontSize=11, leading=16, alignment=TA_CENTER, spaceBefore=4,
                               spaceAfter=8),
        "cell": ParagraphStyle("cell", parent=base, fontSize=9, leading=12, spaceAfter=0),
        "cellhead": ParagraphStyle("cellhead", parent=base, fontName=f.bold, fontSize=9, leading=12, spaceAfter=0),
        "missing": ParagraphStyle("missing", parent=base, textColor=_MUTED, alignment=TA_CENTER, fontSize=9),
        "gridcaption": ParagraphStyle("gridcaption", parent=base, fontSize=9, leading=12.5, textColor=_MUTED,
                                      alignment=TA_CENTER, spaceBefore=2, spaceAfter=10),
        "note": ParagraphStyle("note", parent=base, fontSize=8.5, leading=11.5, textColor=_MUTED, spaceAfter=2),
        "foot": ParagraphStyle("foot", parent=base, fontSize=8, textColor=_MUTED),
    }
    sizes = {1: (17, 22, 14, 5), 2: (14, 19, 12, 4), 3: (12, 16.5, 10, 3), 4: (10.5, 14.5, 8, 2),
             5: (10, 14, 8, 2), 6: (10, 14, 8, 2)}
    for n, (size, leading, before, after) in sizes.items():
        s[f"h{n}"] = ParagraphStyle(f"h{n}", parent=base, fontName=f.bold, fontSize=size, leading=leading,
                                    spaceBefore=before, spaceAfter=after, keepWithNext=1,
                                    textColor=_INK if n < 5 else _MUTED)
    return s


class _Heading(Paragraph):
    """A heading that goes into the PDF's outline (the bookmarks panel of a PDF viewer)."""
    outline_level = 0
    outline_text = ""


class _Caption(Paragraph):
    """The caption of an image grid: kept on the page of its pictures."""


class _Grid(KeepTogether):
    """The pictures of an image grid."""


class _Anchor(Flowable):
    """Where a figure reference (@fig-1) jumps to: takes no room, kept with the figure after it."""

    def __init__(self, name: str):
        super().__init__()
        self.name = name

    def wrap(self, avail_width, avail_height):
        return 0, 0

    def draw(self):
        self.canv.bookmarkHorizontal(self.name, 0, 0)


class _NumberedCanvas(rl_canvas.Canvas):
    """Draws "page n of N" in the footer: N is only known once every page has been laid out."""
    footer_title = ""
    footer_font = "Helvetica"

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._saved: List[dict] = []
        self._first_page = self._doc.pageCounter

    def showPage(self):
        self._saved.append(dict(self.__dict__))
        # the page is written only in save(), but bookmarks and links name the page they are on now ("Page<n>"):
        # count it, or they would all point to the first page
        self._doc.pageCounter += 1
        self._startPage()

    def save(self):
        total = len(self._saved)
        self._doc.pageCounter = self._first_page   # the pages get those names as they are written
        for state in self._saved:
            self.__dict__.update(state)
            self._footer(total)
            super().showPage()
        super().save()

    def _footer(self, total: int):
        self.saveState()
        self.setStrokeColor(_RULE)
        self.setLineWidth(0.5)
        self.line(_MARGIN, _MARGIN - 6 * mm, _PAGE_W - _MARGIN, _MARGIN - 6 * mm)
        self.setFont(self.footer_font, 8)
        self.setFillColor(_MUTED)
        title = self.footer_title
        room = _CONTENT_W - 30 * mm
        while title and stringWidth(title, self.footer_font, 8) > room:
            title = title[:-2]
        self.drawString(_MARGIN, _MARGIN - 10.5 * mm, title)
        self.drawRightString(_PAGE_W - _MARGIN, _MARGIN - 10.5 * mm, f"{self._pageNumber} / {total}")
        self.restoreState()


class _Doc(BaseDocTemplate):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._outline_last = -1
        self._outline_n = 0

    def beforeDocument(self):
        self.canv.showOutline()   # the viewer opens with the outline (the chapters) in its side panel

    def afterFlowable(self, flowable):
        if isinstance(flowable, _Heading) and flowable.outline_text:
            level = max(0, min(flowable.outline_level, self._outline_last + 1))
            key = f"h{self._outline_n}"
            self._outline_n += 1
            self.canv.bookmarkPage(key)
            self.canv.addOutlineEntry(flowable.outline_text[:200], key, level=level, closed=False)
            self._outline_last = level


# ------------------------------------------------------------------------------------- tokens -> flowables

_HEADING_FLOW = re.compile(r"<[^>]+>")


def _plain(children) -> str:
    out = []
    for t in children or []:
        if t.type in ("text", "code_inline", "math_inline"):
            out.append(t.content)
        elif t.type in ("softbreak", "hardbreak"):
            out.append(" ")
        elif t.type == "image":
            out.append(_plain(t.children) or "")
    return "".join(out)


class _Builder:
    def __init__(self, fonts: _Fonts, styles: Dict[str, ParagraphStyle], loader: ImageLoader,
                 names: Optional[Mapping[str, int]] = None):
        self.f = fonts
        self.st = styles
        self.loader = loader
        self.names = _image_name_map(names or {})
        self.anchors: Dict[str, str] = {}   # the figures a reference may jump to (set by render_report_pdf)
        self._images: Dict[int, Optional[Tuple[bytes, int, int]]] = {}
        self.body_style: Optional[ParagraphStyle] = None    # set while the notes at the end are converted

    # ---- text
    def esc(self, text: str) -> str:
        return _xml_escape(self.f.clean(text))

    def para(self, markup: str, style: ParagraphStyle, cls=Paragraph) -> Paragraph:
        try:
            return cls(self.f.wrap(markup), style)
        except Exception:  # noqa: BLE001 - markup reportlab does not accept: the same text without any
            return cls(_xml_escape(_xml_unescape(_HEADING_FLOW.sub("", markup))), style)

    def inline(self, children, *, images: bool = True) -> List[tuple]:
        """The inline tokens as ("text", markup) and ("image", id, alt, title) parts, in order."""
        parts: List[tuple] = []
        buf: List[str] = []
        closers: List[str] = []

        def flush():
            if buf:
                parts.append(("text", "".join(buf)))
                buf.clear()

        for t in children or []:
            kind = t.type
            if kind == "text":
                buf.append(self.esc(t.content))
            elif kind == "code_inline":
                buf.append(f'<font face="{self.f.mono}" backColor="#eceff1">{self.esc(t.content)}</font>')
            elif kind == "strong_open":
                buf.append("<b>")
            elif kind == "strong_close":
                buf.append("</b>")
            elif kind == "em_open":
                buf.append("<i>")
            elif kind == "em_close":
                buf.append("</i>")
            elif kind == "s_open":
                buf.append("<strike>")
            elif kind == "s_close":
                buf.append("</strike>")
            elif kind == "softbreak":
                buf.append(" ")
            elif kind == "hardbreak":
                buf.append("<br/>")
            elif kind == "math_inline":
                buf.append(self.f.clean(tex_to_markup(t.content, self.f.mono)))
            elif kind == "footnote_ref":
                n, sub = t.meta["id"] + 1, t.meta.get("subId", 0)
                # a superscript number that jumps to the note (and is the target of the note's back-link)
                buf.append(f'<a name="fnref{n}_{sub}"/><super><a href="#fn{n}" color="{_LINK}">{n}</a></super>')
            elif kind == "footnote_anchor":
                sub = t.meta.get("subId", 0)
                buf.append(f' <a href="#fnref{t.meta["id"] + 1}_{sub}" color="{_LINK}">{self.esc(chr(0x21a9))}</a>')
            elif kind == "link_open":
                href = (t.attrGet("href") or "").strip()
                if re.match(r"^(https?://|mailto:)", href, re.I):
                    buf.append(f'<a href="{_xml_escape(href, {chr(34): "&quot;"})}" color="{_LINK}"><u>')
                    closers.append("</u></a>")
                elif href.startswith("#") and href[1:] in self.anchors:   # a figure reference
                    buf.append(f'<a href="{href}" color="{_LINK}">')
                    closers.append("</a>")
                else:
                    closers.append("")   # a page of the app, an anchor, img:<id>: just the words
            elif kind == "link_close":
                buf.append(closers.pop() if closers else "")
            elif kind == "image":
                src = (t.attrGet("src") or "").strip()
                alt = _plain(t.children)
                m = re.match(r"^img:(\d+)$", src)
                image_id = int(m.group(1)) if m else _image_id_by_name(src, self.names)
                if image_id is not None and images:
                    flush()
                    # the caption keeps its formatting and formulas
                    caption = "".join(p[1] for p in self.inline(t.children, images=False))
                    parts.append(("image", image_id, caption, t.attrGet("title") or ""))
                elif re.match(r"^https?://", src, re.I):
                    # never fetched (a report must not make the server contact another site): shown as a link
                    buf.append(f'<a href="{_xml_escape(src, {chr(34): "&quot;"})}" color="{_LINK}">'
                               f'[image: {self.esc(alt or src)}]</a>')
                else:
                    buf.append(f"[image: {self.esc(alt or src)}]")
            elif t.content:
                buf.append(self.esc(t.content))
        flush()
        return parts

    # ---- pictures
    def _picture(self, image_id: int) -> Optional[Tuple[bytes, int, int]]:
        if image_id not in self._images:
            data = None
            try:
                data = self.loader(image_id)
            except Exception:  # noqa: BLE001 - an unreadable file is a missing picture, not a failed report
                data = None
            self._images[image_id] = _prepare_image(data) if data else None
        return self._images[image_id]

    def image(self, image_id: int, alt: str, title: str) -> Flowable:
        """`alt`: the caption as markup."""
        prepared = self._picture(image_id)
        if prepared is None:
            return self.para(f"[image not available{': ' + alt if alt.strip() else ''}]", self.st["missing"])
        data, w_px, h_px = prepared
        width, height = w_px * 0.75, h_px * 0.75          # 96 dpi
        scale = min(1.0, _CONTENT_W / width, (_CONTENT_H * 0.7) / height)
        img = Image(io.BytesIO(data), width=width * scale, height=height * scale)
        img.hAlign = "CENTER"
        caption = alt if alt.strip() else self.esc(title)
        items: List[Flowable] = [Spacer(1, 3), img]
        items.append(self.para(caption, self.st["caption"]) if caption.strip() else Spacer(1, 8))
        return KeepTogether(items)

    # ---- blocks
    def convert(self, tokens, progress: Optional[Progress] = None) -> List[Flowable]:
        story: List[Flowable] = []
        top = [i for i, t in enumerate(tokens) if t.level == 0 and t.nesting >= 0]
        total = max(1, len(top))
        done = 0
        i = 0
        while i < len(tokens):
            flows, i = self.block(tokens, i)
            story += flows
            done += 1
            if progress:
                progress(min(done, total), total + 2)
        # a grid's caption stays with its pictures, the anchor of a figure with the figure
        for k in range(len(story) - 2, -1, -1):
            if isinstance(story[k], _Grid) and isinstance(story[k + 1], _Caption):
                story[k:k + 2] = [KeepTogether([story[k], story[k + 1]])]
        for k in range(len(story) - 2, -1, -1):
            if isinstance(story[k], _Anchor):
                nxt = story[k + 1]
                if isinstance(nxt, KeepTogether):   # into it: one more level of KeepTogether splits from a heading
                    nxt._content.insert(0, story[k])
                    del story[k]
                else:
                    story[k:k + 2] = [KeepTogether([story[k], nxt])]
        # a heading must not be left at the bottom of a page with its picture on the next
        for k in range(len(story) - 2, -1, -1):
            if isinstance(story[k], _Heading) and isinstance(story[k + 1], KeepTogether):
                story[k:k + 2] = [KeepTogether([story[k], story[k + 1]])]
        return story

    @staticmethod
    def _close_of(tokens, i) -> int:
        depth = 0
        for j in range(i, len(tokens)):
            depth += tokens[j].nesting
            if depth == 0:
                return j
        return len(tokens) - 1

    def block(self, tokens, i) -> Tuple[List[Flowable], int]:
        t = tokens[i]
        kind = t.type
        if kind == "heading_open":
            level = int(t.tag[1])
            inline = tokens[i + 1]
            markup = "".join(p[1] for p in self.inline(inline.children, images=False))
            h = self.para(markup or "&nbsp;", self.st[f"h{level}"], cls=_Heading)
            h.outline_level = level - 1
            h.outline_text = self.f.clean(_plain(inline.children)).strip()
            return [h], i + 3
        if kind == "paragraph_open":
            inline = tokens[i + 1]
            return self.paragraph(inline.children, self.body_style or self.st["body"]), i + 3
        if kind == "footnote_block_open":
            end = self._close_of(tokens, i)
            return self.footnotes(tokens, i, end), end + 1
        if kind in ("bullet_list_open", "ordered_list_open"):
            end = self._close_of(tokens, i)
            return [self.list_(tokens, i, end)], end + 1
        if kind == "blockquote_open":
            end = self._close_of(tokens, i)
            inner = self.sequence(tokens, i + 1, end)
            rows = [[flow] for flow in inner] or [[Spacer(1, 1)]]
            table = Table(rows, colWidths=[_CONTENT_W - 6])
            table.setStyle(TableStyle([
                ("LINEBEFORE", (0, 0), (0, -1), 2.2, _RULE), ("LEFTPADDING", (0, 0), (-1, -1), 10),
                ("TOPPADDING", (0, 0), (-1, -1), 0), ("BOTTOMPADDING", (0, 0), (-1, -1), 0),
                ("RIGHTPADDING", (0, 0), (-1, -1), 0)]))
            table.hAlign = "LEFT"
            return [table, Spacer(1, 6)], end + 1
        if kind in ("fence", "code_block"):
            return [self.code(t.content)], i + 1
        if kind == "hr":
            return [HRFlowable(width="100%", thickness=0.6, color=_RULE, spaceBefore=6, spaceAfter=8)], i + 1
        if kind == "math_block":
            markup = self.f.clean(tex_to_markup(t.content, self.f.mono))
            return [self.para(markup, self.st["math"])], i + 1
        if kind == "table_open":
            end = self._close_of(tokens, i)
            return [self.table(tokens, i, end), Spacer(1, 8)], end + 1
        if kind == "html_block":
            return [self.para(self.esc(t.content.strip()), self.st["body"])], i + 1
        return [], i + 1

    def sequence(self, tokens, start: int, end: int) -> List[Flowable]:
        out: List[Flowable] = []
        i = start
        while i < end:
            flows, i = self.block(tokens, i)
            out += flows
        return out

    def grid(self, images: List[tuple], cols: int, height: str) -> List[Flowable]:
        """The images of an image grid side by side, like the page: `cols` to a row, each as wide as its column, or
        (cols 0) all of one height (`height`: a % of the width or pixels), as many to a row as fit."""
        gap = 6.0
        max_h = _CONTENT_H * 0.45
        cells = []   # (prepared or None, alt)
        for _kind, image_id, alt, _title in images:
            cells.append((self._picture(image_id), alt))

        def picture(prepared, alt, w, h) -> Flowable:
            if prepared is None:
                return self.para(f"[image not available{': ' + alt if alt.strip() else ''}]", self.st["missing"])
            return Image(io.BytesIO(prepared[0]), width=w, height=h)

        def to_points(h: str) -> float:   # a % of the width, or pixels at 96 dpi
            return _CONTENT_W * float(h[:-1]) / 100 if h.endswith("%") else float(h[:-2]) * 0.75

        rows: List[List[Tuple[Flowable, float]]] = []
        if cols:
            cw = (_CONTENT_W - gap * (cols - 1)) / cols
            cap_h = min(max_h, to_points(height)) if height else max_h
            for k in range(0, len(cells), cols):
                row = []
                for prepared, alt in cells[k:k + cols]:
                    if prepared is None:
                        row.append((picture(None, alt, 0, 0), cw))
                        continue
                    _data, w_px, h_px = prepared
                    scale = min(cw / w_px, cap_h / h_px)
                    row.append((picture(prepared, alt, w_px * scale, h_px * scale), cw))
                rows.append(row)
        else:
            target = max(12.0, min(to_points(height or "25%"), max_h))
            row, used = [], 0.0
            for prepared, alt in cells:
                if prepared is None:
                    w, flow = _CONTENT_W / 4, picture(None, alt, 0, 0)
                else:
                    _data, w_px, h_px = prepared
                    h = target
                    w = h * w_px / h_px
                    if w > _CONTENT_W:   # wider than the page at that height: as wide as the page
                        w, h = _CONTENT_W, _CONTENT_W * h_px / w_px
                    flow = picture(prepared, alt, w, h)
                if row and used + gap + w > _CONTENT_W:
                    rows.append(row)
                    row, used = [], 0.0
                used += (gap if row else 0) + w
                row.append((flow, w))
            if row:
                rows.append(row)

        out: List[Flowable] = [Spacer(1, 3)]
        for row in rows:
            table = Table([[f for f, _w in row]], colWidths=[w + gap for _f, w in row])
            table.setStyle(TableStyle([
                ("ALIGN", (0, 0), (-1, -1), "CENTER"), ("VALIGN", (0, 0), (-1, -1), "MIDDLE"),
                ("LEFTPADDING", (0, 0), (-1, -1), gap / 2), ("RIGHTPADDING", (0, 0), (-1, -1), gap / 2),
                ("TOPPADDING", (0, 0), (-1, -1), gap / 2), ("BOTTOMPADDING", (0, 0), (-1, -1), gap / 2),
            ]))
            table.hAlign = "CENTER"
            out.append(table)
        out.append(Spacer(1, 4))
        return [_Grid(out)]

    def paragraph(self, children, style: ParagraphStyle) -> List[Flowable]:
        out: List[Flowable] = []
        first = children[0] if children else None
        text = first.content if first is not None and first.type == "text" else ""
        if text.startswith(_GRID_MARK):
            anchor = _ANCHOR_RE.match(text)
            if anchor and len(children) == 1:
                return [_Anchor(anchor.group(1))]
            cap = _CAPTION_RE.match(text)
            if cap:   # the caption of an image grid
                first.content = text[cap.end():]
                markup = "".join(p[1] for p in self.inline(children, images=False))
                return [self.para(markup, self.st["gridcaption"], cls=_Caption)] if markup.strip() else []
        grid = _GRID_RE.match(text) if text else None
        if grid:   # the images of an image grid (expand_shortcodes)
            first.content = first.content[grid.end():]
            parts = self.inline(children)
            images = [p for p in parts if p[0] == "image"]
            if images:
                out += self.grid(images, int(grid.group(1)), grid.group(2) or "")
            out += [self.para(p[1], style) for p in parts if p[0] == "text" and p[1].strip()]
            return out
        for part in self.inline(children):
            if part[0] == "text":
                if part[1].strip():
                    out.append(self.para(part[1], style))
            else:
                out.append(self.image(part[1], part[2], part[3]))
        return out

    def footnotes(self, tokens, start: int, end: int) -> List[Flowable]:
        """The list of notes at the end of the text: a rule, then the notes in small type, numbered like their references."""
        items: List[Flowable] = []
        i = start + 1
        self.body_style = self.st["note"]
        try:
            while i < end:
                if tokens[i].type == "footnote_open":
                    close = self._close_of(tokens, i)
                    n = tokens[i].meta["id"] + 1
                    flows = self.sequence(tokens, i + 1, close) or [Spacer(1, 1)]
                    first = flows[0]
                    if isinstance(first, Paragraph):   # the target of the references' links
                        flows[0] = self.para(f'<a name="fn{n}"/>' + first.text, self.st["note"])
                    else:
                        flows.insert(0, self.para(f'<a name="fn{n}"/>&nbsp;', self.st["note"]))
                    items.append(ListItem(flows, value=n, spaceAfter=2))
                    i = close + 1
                else:
                    i += 1
        finally:
            self.body_style = None
        rule = HRFlowable(width="35%", thickness=0.6, color=_RULE, spaceBefore=10, spaceAfter=6, hAlign="LEFT")
        listing = ListFlowable(items, bulletType="1", bulletFormat="%s.", bulletFontName=self.f.sans, bulletFontSize=8.5,
                               leftIndent=16, bulletDedent=14, spaceAfter=4)
        return [rule, listing]

    def code(self, text: str) -> Flowable:
        text = self.f.clean(text.expandtabs(4)).rstrip("\n")
        width = max(20, int((_CONTENT_W - 20) / stringWidth("M", self.f.mono, self.st["code"].fontSize)))
        lines: List[str] = []
        for line in text.split("\n"):
            while len(line) > width:
                lines.append(line[:width])
                line = line[width:]
            lines.append(line)
        return Preformatted("\n".join(lines) or " ", self.st["code"])

    def list_(self, tokens, start: int, end: int) -> Flowable:
        ordered = tokens[start].type == "ordered_list_open"
        first = int(tokens[start].attrGet("start") or 1) if ordered else 1
        items: List[ListItem] = []
        i = start + 1
        while i < end:
            if tokens[i].type == "list_item_open":
                close = self._close_of(tokens, i)
                flows = self.sequence(tokens, i + 1, close) or [Spacer(1, 1)]
                items.append(ListItem(flows, spaceAfter=2))
                i = close + 1
            else:
                i += 1
        kwargs = dict(bulletType="1", start=first, bulletFormat="%s.") if ordered else dict(bulletType="bullet", start="•")
        return ListFlowable(items, bulletFontName=self.f.sans, bulletFontSize=10, leftIndent=18, bulletDedent=14,
                            spaceAfter=4, **kwargs)

    def table(self, tokens, start: int, end: int) -> Flowable:
        rows: List[List[Paragraph]] = []
        lengths: List[List[int]] = []
        header_rows = 0
        in_head = False
        i = start + 1
        while i < end:
            t = tokens[i]
            if t.type == "thead_open":
                in_head = True
            elif t.type == "thead_close":
                in_head = False
            elif t.type == "tr_open":
                rows.append([])
                lengths.append([])
                if in_head:
                    header_rows += 1
            elif t.type in ("th_open", "td_open"):
                match = re.search(r"text-align:\s*(\w+)", t.attrGet("style") or "")
                align = {"left": TA_LEFT, "center": TA_CENTER, "right": TA_RIGHT}.get(match.group(1) if match else "", TA_LEFT)
                style = ParagraphStyle("c", parent=self.st["cellhead" if (in_head or t.type == "th_open") else "cell"],
                                       alignment=align)
                inline = tokens[i + 1]
                markup = "".join(p[1] for p in self.inline(inline.children, images=False))
                rows[-1].append(self.para(markup or "&nbsp;", style))
                lengths[-1].append(len(_plain(inline.children)))
            i += 1
        cols = max((len(r) for r in rows), default=1)
        for r, lens in zip(rows, lengths):
            r += [Paragraph("", self.st["cell"])] * (cols - len(r))
            lens += [0] * (cols - len(lens))
        if not rows:
            rows, lengths = [[Paragraph("", self.st["cell"])]], [[0]]
        # column widths in proportion to the longest text in each column, so that long cells wrap
        weights = [max(4, min(40, max(lens[c] for lens in lengths))) for c in range(cols)]
        widths = [max(14 * mm, _CONTENT_W * w / sum(weights)) for w in weights]
        widths = [w * _CONTENT_W / sum(widths) for w in widths]
        table = Table(rows, colWidths=widths, repeatRows=header_rows)
        style = [("GRID", (0, 0), (-1, -1), 0.4, _RULE), ("VALIGN", (0, 0), (-1, -1), "TOP"),
                 ("LEFTPADDING", (0, 0), (-1, -1), 4), ("RIGHTPADDING", (0, 0), (-1, -1), 4),
                 ("TOPPADDING", (0, 0), (-1, -1), 3), ("BOTTOMPADDING", (0, 0), (-1, -1), 3)]
        if header_rows:
            style.append(("BACKGROUND", (0, 0), (-1, header_rows - 1), _HEAD_BG))
        table.setStyle(TableStyle(style))
        table.hAlign = "LEFT"
        return table


def _xml_unescape(text: str) -> str:
    return text.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", '"').replace("&amp;", "&")


# ----------------------------------------------------------------------------------------------- the report

def _fmt_size(n: int) -> str:
    n = float(n or 0)
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024 or unit == "GB":
            return f"{n:.0f} {unit}" if unit == "B" else f"{n:.1f} {unit}"
        n /= 1024
    return f"{n:.1f} GB"


def _stamp(dt: Optional[datetime]) -> str:
    if dt is None:
        return ""
    dt = dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt.astimezone(timezone.utc)
    return dt.strftime("%Y-%m-%d %H:%M UTC")


def render_report_pdf(
    doc: ReportDocument, out: Path, progress: Optional[Progress] = None, font_dir: Optional[str] = None,
    family: str = DEFAULT_FAMILY,
) -> int:
    """Writes the PDF of `doc` to `out` (through out + ".partial", so a reader never sees half a file) and returns its
    size in bytes. `progress(done, total)` is called now and then; if it raises (the task was deleted), nothing is
    left behind and the exception goes on."""
    fonts = _load_fonts(font_dir, family)
    styles = _styles(fonts)
    builder = _Builder(fonts, styles, doc.image_loader, doc.image_names)
    title = fonts.clean(doc.title or "Report").strip() or "Report"

    story: List[Flowable] = []
    head = builder.para(_xml_escape(title), styles["title"], cls=_Heading)
    head.outline_level, head.outline_text = 0, title
    story.append(head)
    if doc.description.strip():
        story.append(builder.para(_xml_escape(fonts.clean(doc.description.strip())).replace("\n", "<br/>"), styles["desc"]))
    meta = []
    tags = [t for t in doc.tags if t]
    if tags:
        meta.append("Tags: " + ", ".join(_xml_escape(fonts.clean(t)) for t in tags))
    if doc.updated_at or doc.updated_by:
        meta.append("Last edited" + (f" by {_xml_escape(fonts.clean(doc.updated_by))}" if doc.updated_by else "")
                    + (f" on {_stamp(doc.updated_at)}" if doc.updated_at else ""))
    meta.append(f"PDF made {_stamp(doc.generated_at or datetime.now(timezone.utc))}")
    for line in meta:
        story.append(builder.para(line, styles["meta"]))
    story.append(HRFlowable(width="100%", thickness=0.8, color=_RULE, spaceBefore=8, spaceAfter=10))

    source, builder.anchors = _expand(doc.markdown or "")
    tokens = _md().parse(source)
    if progress:
        progress(0, sum(1 for t in tokens if t.level == 0 and t.nesting >= 0) + 2)
    body = builder.convert(tokens, progress)
    story += body or [builder.para("(This report has no text yet.)", styles["missing"])]

    if doc.attachments:
        story.append(builder.para("Attachments", styles["h2"], cls=_Heading))
        story[-1].outline_level, story[-1].outline_text = 0, "Attachments"
        items = []
        for att in doc.attachments:
            # a link to the file by its name: it opens when the PDF sits in the folder of the attachments
            href = _xml_escape(quote(att.filename, safe=""), {'"': "&quot;"})
            text = (f'<a href="{href}" color="{_LINK}"><b>{_xml_escape(fonts.clean(att.filename))}</b></a>'
                    f" ({_fmt_size(att.size)})")
            if att.description:
                text += " \u2013 " + _xml_escape(fonts.clean(att.description))
            items.append(ListItem(builder.para(text, styles["body"]), spaceAfter=2))
        story.append(ListFlowable(items, bulletType="bullet", start="•", bulletFontName=fonts.sans, leftIndent=18,
                                  bulletDedent=14))

    out = Path(out)
    partial = out.with_name(out.name + ".partial")
    out.parent.mkdir(parents=True, exist_ok=True)

    footer_text = fonts.clean(doc.title or "Report", primary_only=True).strip() or "Report"   # (drawn without markup)

    class Canvas(_NumberedCanvas):
        footer_title = footer_text
        footer_font = fonts.sans

    try:
        pdf = _Doc(str(partial), pagesize=A4, leftMargin=_MARGIN, rightMargin=_MARGIN, topMargin=_MARGIN,
                   bottomMargin=_MARGIN, title=title, subject="Report", creator="Volume Gallery", author="")
        pdf.addPageTemplates([PageTemplate(id="page", frames=[Frame(_MARGIN, _MARGIN, _CONTENT_W, _CONTENT_H,
                                                                     leftPadding=0, rightPadding=0, topPadding=0,
                                                                     bottomPadding=0, id="body")])])
        pdf.build(story, canvasmaker=Canvas)
        os.replace(partial, out)
    except BaseException:
        partial.unlink(missing_ok=True)
        raise
    size = out.stat().st_size
    if progress:
        total = sum(1 for t in tokens if t.level == 0 and t.nesting >= 0) + 2
        progress(total, total)
    return size
