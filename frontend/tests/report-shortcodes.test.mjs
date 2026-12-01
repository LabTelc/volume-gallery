import test from "node:test";
import assert from "node:assert/strict";
import { renderMarkdown, imageIdsIn } from "../js/report-markdown.js";

const count = (html, re) => (html.match(re) || []).length;

test("tabs: the nav is built from the tabs, the first is active, the others hidden", () => {
  const html = renderMarkdown('[doc-tabs]\n[doc-tab title="Win"]\nwindows **text**\n[/doc-tab]\n[doc-tab title="Linux"]\nlinux text\n[/doc-tab]\n[/doc-tabs]\n');
  assert.equal(count(html, /class="doc-tab-button/g), 2);
  assert.match(html, /class="doc-tab-button active"[^>]*>Win</);
  assert.match(html, /<strong>text<\/strong>/);
  assert.equal(count(html, /class="doc-tab-panel active"/g), 1);
  assert.equal(count(html, / hidden>/g), 1);
  assert.match(html, /aria-controls="(sc-\d+-p)"[^>]*id="sc-\d+-t">Win/);
});

test("tabs: active picks the tab, tab groups get different ids", () => {
  const one = '[doc-tabs active=1]\n[doc-tab title="A"]\na\n[/doc-tab]\n[doc-tab title="B"]\nb\n[/doc-tab]\n[/doc-tabs]\n';
  const html = renderMarkdown(`${one}\n${one}`);
  assert.equal(count(html, /doc-tab-button active"[^>]*>B</g), 2);
  const ids = [...html.matchAll(/ id="(sc-\d+-[tp])"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length);
});

test("a child shortcode outside its parent, and an unclosed shortcode, stay plain text", () => {
  const html = renderMarkdown('[doc-tab title="x"]\nhi\n[/doc-tab]\n\n[doc-details title="open"]\nnever closed\n');
  assert.doesNotMatch(html, /<details|doc-tab-panel/);
  assert.match(html, /\[doc-tab title=&quot;x&quot;\]/);
  assert.match(html, /never closed/);
});

test("an unknown shortcode is not touched", () => {
  const html = renderMarkdown("[nothing here] and [doc-unknown x=1]");
  assert.equal(html, "<p>[nothing here] and [doc-unknown x=1]</p>\n");
});

test("accordion: open=all, open index, single by default", () => {
  const body = '[doc-accordion-item title="One"]\na\n[/doc-accordion-item]\n[doc-accordion-item title="Two"]\nb\n[/doc-accordion-item]\n';
  const none = renderMarkdown(`[doc-accordion]\n${body}[/doc-accordion]\n`);
  assert.equal(count(none, /doc-accordion-item open/g), 0);
  assert.match(none, /<div class="doc-accordion" data-sc-single>/);
  assert.match(none, /aria-expanded="false"/);
  const second = renderMarkdown(`[doc-accordion open=1 independent]\n${body}[/doc-accordion]\n`);
  assert.equal(count(second, /doc-accordion-item open/g), 1);
  assert.doesNotMatch(second, /data-sc-single/);
  assert.match(second, /doc-accordion-item open"><button[^>]*aria-expanded="true"[^>]*><span class="doc-accordion-title">Two</);
  assert.equal(count(renderMarkdown(`[doc-accordion open="all"]\n${body}[/doc-accordion]\n`), /doc-accordion-item open/g), 2);
});

test("nesting: the same shortcode inside itself closes at the right line", () => {
  const html = renderMarkdown('[doc-details title="outer" open]\nbefore\n[doc-details title="inner"]\ndeep\n[/doc-details]\nafter\n[/doc-details]\n\ntail');
  assert.equal(count(html, /<details/g), 2);
  assert.equal(count(html, /<\/details>/g), 2);
  assert.match(html, /<details class="doc-details" open>/);
  assert.match(html, /<p>tail<\/p>/);
});

test("steps are numbered", () => {
  const html = renderMarkdown("[doc-steps]\n[doc-step]\nfirst\n[/doc-step]\n[doc-step]\nsecond\n[/doc-step]\n[/doc-steps]\n");
  assert.match(html, /<ol class="doc-steps">/);
  assert.match(html, /doc-step-number">1</);
  assert.match(html, /doc-step-number">2</);
});

test("badge, kbd, copy and tooltip inside a line of text", () => {
  const html = renderMarkdown("Is [doc-badge label=\"Beta\" color=green size=sm icon=check] on, press [doc-kbd key=\"Ctrl + Shift+P\"], run [doc-copy text='pip install x'] or [doc-tooltip tip=\"Computed tomography\" style=dotted]CT[/doc-tooltip].");
  assert.match(html, /class="doc-badge doc-badge-green doc-badge-sm"><svg class="doc-badge-icon"/);
  assert.equal(count(html, /<kbd class="doc-kbd">/g), 3);
  assert.match(html, /<kbd class="doc-kbd">Shift<\/kbd>/);
  assert.match(html, /data-sc-copy="pip install x"/);
  assert.match(html, /class="doc-tooltip doc-tooltip-dotted" tabindex="0" aria-describedby="(sc-\d+)">CT<span class="doc-tooltip-popup" role="tooltip" id="\1">Computed tomography</);
  assert.equal(count(html, /<p>/g), 1);
});

test("an unclosed tooltip is plain text, a tooltip may hold markdown", () => {
  assert.doesNotMatch(renderMarkdown('[doc-tooltip tip="x"]no end'), /<span class="doc-tooltip/);
  assert.match(renderMarkdown('[doc-tooltip tip="x"]**bold**[/doc-tooltip]'), /<strong>bold<\/strong><span class="doc-tooltip-popup"/);
});

const TAG_WITH_HANDLER = /<[^>]*\son[a-z]+\s*=/i;

test("values are escaped and cannot break out of an attribute", () => {
  const html = renderMarkdown(`[doc-badge label="<img src=x onerror=alert(1)>" color='red" onclick="x']\n\n[doc-copy text='"><script>alert(1)</script>']\n\n[doc-tooltip tip='"><script>1</script>']t[/doc-tooltip]\n\n[copy-link path='C:\\data\\"x"' label='<b>']`);
  assert.doesNotMatch(html, /<(?:script|img|b)\b/i);
  assert.doesNotMatch(html, TAG_WITH_HANDLER);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /class="doc-badge">/); // a colour that is not a plain word is dropped
});

test("class, id, width and style values are checked", () => {
  const html = renderMarkdown(`[doc-img src="img:3" id='fig 1" onload=x' classes='ok bad"x zoom' width='50%;background:url(//evil)' shadow]\n\n[doc-img src=4 id=fig-2 width=300px classes="wide"]\n\n[doc-badge label=a classes='x" onclick=y']`);
  assert.doesNotMatch(html, TAG_WITH_HANDLER);
  assert.doesNotMatch(html, /url\(|evil/);
  assert.match(html, /<figure class="doc-image ok zoom">/); // the bad id is dropped, the bad class names are dropped
  assert.match(html, /<figure id="sc-fig-2" class="doc-image wide">/);
  assert.match(html, /style="max-width: 300px"/);
  assert.doesNotMatch(html, / id="fig/); // an id is always prefixed
});

test("doc-img: only uploaded images, hydrated by the page, with a caption in markdown", () => {
  const html = renderMarkdown('[doc-img src="img:12" caption="Fig. *1* & more" lightbox border shadow width=60%]');
  assert.match(html, /<img data-report-image="12" alt="Fig\. \*1\* &amp; more" class="doc-image-img doc-image-border doc-image-shadow" style="max-width: 60%" loading="lazy">/);
  assert.doesNotMatch(html, / src=/);
  assert.match(html, /data-sc-lightbox/);
  assert.match(html, /<figcaption class="doc-caption">Fig\. <em>1<\/em> &amp; more<\/figcaption>/);
  assert.match(renderMarkdown("[doc-image src=7]"), /data-report-image="7"/);
});

test("doc-img: an image from elsewhere is not loaded", () => {
  for (const src of ["https://evil.example/p.png", "data:image/png;base64,AAAA", "javascript:alert(1)", "/api/secret.png", "photo.png"]) {
    const html = renderMarkdown(`[doc-img src="${src}" alt="tracker"]`);
    assert.doesNotMatch(html, /<img/, src);
    assert.match(html, /\[image: tracker\]/, src);
  }
});

test("doc-img-grid: images in a row with a caption and a height", () => {
  const html = renderMarkdown('[doc-img-grid height=30% caption="Both *views*" id=views]\n![a](img:1)\n![b](img:2)\n[doc-img src="img:3"]\n[/doc-img-grid]\n');
  assert.match(html, /<figure class="doc-img-grid" id="sc-views" style="--sc-h: 30cqw">/);
  assert.equal(count(html, /<img data-report-image=/g), 3);
  assert.match(html, /<figcaption class="doc-caption">Both <em>views<\/em><\/figcaption>/);
  assert.match(renderMarkdown('[doc-img-grid height=120]\n[/doc-img-grid]\n'), /--sc-h: 120px/);
  assert.match(renderMarkdown('[doc-img-grid height="1;color:red"]\n[/doc-img-grid]\n'), /--sc-h: 25cqw"/);
});

test("images used by shortcodes are listed with the others", () => {
  assert.deepEqual(imageIdsIn('![a](img:3) [doc-img src="img:1" caption="x"] [doc-image src=3] [doc-img src=9]'), [3, 1, 9]);
});

test("copy-link shows the path and a button that copies it", () => {
  const html = renderMarkdown("Data: [copy-link path='D:\\scans\\bolt_01' label=\"Copy\"]");
  assert.match(html, /doc-copylink-path">D:\\scans\\bolt_01</);
  assert.match(html, /data-sc-copy="D:\\scans\\bolt_01" data-sc-label="Copy">Copy</);
  assert.doesNotMatch(renderMarkdown("[copy-link]"), /doc-copylink/);
  assert.match(renderMarkdown("[copy-link path=/x]"), /data-sc-label="Copy path">Copy path</);
});

test("file tree from an indented list", () => {
  const html = renderMarkdown("[doc-file-tree]\n- data/\n  - scan_01.raw  # 4 GB\n  - **meta.json**\n- ...\n- README.md\n[/doc-file-tree]\n");
  assert.match(html, /role="tree"/);
  assert.match(html, /doc-file-tree-item directory"[^>]*>.*?doc-file-tree-name">data\/</s);
  assert.match(html, /doc-file-tree-name">scan_01\.raw<\/span><span class="doc-file-tree-comment">4 GB</);
  assert.match(html, /doc-file-tree-item file highlight/);
  assert.match(html, /doc-file-tree-item file placeholder/);
  assert.equal(count(html, /role="group"/g), 1);
  assert.doesNotMatch(renderMarkdown("[doc-file-tree]\n- <img src=x onerror=1>\n[/doc-file-tree]\n"), /<img/);
});

test("shortcodes are not run inside code", () => {
  assert.doesNotMatch(renderMarkdown("`[doc-badge label=x]`"), /<span class="doc-badge/);
  assert.doesNotMatch(renderMarkdown("```\n[doc-tabs]\n[/doc-tabs]\n```"), /<div class="doc-tabs/);
  assert.doesNotMatch(renderMarkdown("    [doc-details title=x]\n    y\n    [/doc-details]"), /<details/);
});

test("a shortcode line in the middle of a paragraph starts the block", () => {
  const html = renderMarkdown('text before\n[doc-details title="D"]\ninside\n[/doc-details]\ntext after');
  assert.match(html, /<p>text before<\/p>\s*<details/);
  assert.match(html, /<\/details>\s*<p>text after<\/p>/);
});

test("markdown, formulas and uploaded images work inside shortcodes", () => {
  const html = renderMarkdown('[doc-details title="T"]\n# Head\n\n- a\n- b\n\nEnergy $E = mc^2$\n\n![p](img:5)\n\n<script>alert(1)</script>\n[/doc-details]\n');
  assert.match(html, /<h1>Head<\/h1>/);
  assert.match(html, /<li>b<\/li>/);
  assert.match(html, /class="katex"/);
  assert.match(html, /data-report-image="5"/);
  assert.doesNotMatch(html, /<script/);
});

test("the editor's source lines are kept on shortcode blocks", () => {
  const html = renderMarkdown('para\n\n[doc-details title="D"]\ninside\n[/doc-details]\n\n[doc-img src="img:1"]\n', { sourceLines: true });
  assert.match(html, /<details class="doc-details" data-line="2">/);
  assert.match(html, /<p data-line="3">inside<\/p>/);
  assert.match(html, /<figure class="doc-image" data-line="6">/);
  assert.doesNotMatch(renderMarkdown('[doc-details title="D"]\nx\n[/doc-details]'), /data-line/);
});

test("a shortcode with content on one line (as the Grav pages wrote it)", () => {
  const html = renderMarkdown('[doc-img-grid columns=2 caption="**Obr. 1:** Vzorky."] ![a](img:1) ![b](img:2) [/doc-img-grid]', { sourceLines: true });
  assert.match(html, /^<figure class="doc-img-grid" style="--sc-cols: 2" data-line="0"><div class="doc-flex-container doc-grid-cols">/);
  assert.match(html, /<p data-line="0"><img data-report-image="1" alt="a" loading="lazy"> <img data-report-image="2"/);
  assert.match(html, /<figcaption class="doc-caption"><strong>Obr. 1:<\/strong> Vzorky.<\/figcaption><\/figure>/);
  assert.match(renderMarkdown('[doc-details title="D"] **x** [/doc-details]'), /<details class="doc-details">.*<p><strong>x<\/strong><\/p>\n<\/div><\/details>/s);
  assert.equal((renderMarkdown('[doc-img-grid] [doc-img-grid] ![a](img:1) [/doc-img-grid] [/doc-img-grid]').match(/<figure class="doc-img-grid"/g) || []).length, 2);
  // not closed at the end of the line: plain text
  for (const text of ['[doc-details] a [/doc-details] b', '[doc-details] a [/doc-details] [doc-details] b [/doc-details]', '[doc-details] a']) {
    assert.doesNotMatch(renderMarkdown(text), /<details/, text);
  }
  assert.match(renderMarkdown('[doc-img-grid height=30%] ![a](img:1) [/doc-img-grid]'), /style="--sc-h: 30cqw"/);
  assert.match(renderMarkdown('[doc-img-grid columns=3 height=100]\n![a](img:1)\n[/doc-img-grid]'), /style="--sc-cols: 3; --sc-h: 100px; --sc-w: auto"/);
});

test("the notes are listed once, at the end, not under the captions of images", () => {
  const html = renderMarkdown('Text[^1].\n\n[doc-img-grid caption="Grid[^1]"] ![a](img:1) [/doc-img-grid]\n\n[doc-img src="img:2" caption="Fig"]\n\nLine [doc-img src="img:3" caption="in line"] end.\n\n[^1]: one\n');
  assert.equal((html.match(/<section class="footnotes">/g) || []).length, 1);
  assert.match(html, /<figcaption class="doc-caption">Grid<sup class="footnote-ref"><a href="#fn1"[^>]*>\[1\]<\/a><\/sup><\/figcaption><\/figure>/);
  assert.match(html, /<section class="footnotes">[\s\S]*<li id="fn1" class="footnote-item"><p>one /);
  assert.match(html, /<\/section>\n$/);
});

test("figure references: @id links to the figure, read as its caption's label or its number", () => {
  const html = renderMarkdown('See @fig-1, @two, @none, a@fig-1, `@fig-1`, [@fig-1](https://x.cz).\n\n[doc-img-grid id=fig-1 caption="**Obr. 1:** Grid"] ![a](img:1) [/doc-img-grid]\n\n[doc-img src=2 id=two]\n\n[doc-img src=3 id=three caption="**Fig. 3.**"]\n\nBack to @fig-1 and @three.');
  assert.match(html, /^<p>See <a href="#sc-fig-1" class="fig-ref" data-target="sc-fig-1">Obr. 1<\/a>, <a href="#sc-two" class="fig-ref" data-target="sc-two">2<\/a>, @none, a@fig-1, <code>@fig-1<\/code>, <a href="https:\/\/x.cz"[^>]*>@fig-1<\/a>.<\/p>/);
  assert.match(html, /Back to <a href="#sc-fig-1"[^>]*>Obr. 1<\/a> and <a href="#sc-three"[^>]*>Fig. 3<\/a>/);
  assert.match(html, /<figure class="doc-img-grid" id="sc-fig-1"/);
  assert.equal(renderMarkdown("@fig-1 alone"), "<p>@fig-1 alone</p>\n");
});

test("an uploaded image may be given by its file name", () => {
  const images = [{ id: 4, filename: "kaptorga_vzorek.jpg" }, { id: 5, filename: "Řetízek.JPG" }, { id: 9, filename: "KAPTORGA_vzorek.jpg" }];
  const html = renderMarkdown('![k](kaptorga_vzorek.jpg) ![r](/user/pages/03.v3/řetízek.jpg) ![n](nothing.png) ![x](https://e.example/Řetízek.JPG)\n\n[doc-image src="./řetízek.jpg"]\n', { images });
  assert.match(html, /<img data-report-image="9" alt="k"/); // the newest upload of a name
  assert.match(html, /<img data-report-image="5" alt="r"/);
  assert.match(html, /\[image: n\]/);
  assert.match(html, /<a href="https:\/\/e\.example[^>]*>\[image: x\]/);
  assert.match(html, /<figure class="doc-image"><img data-report-image="5"/);
  // without the list of images (or for a link) a file name is nothing
  assert.match(renderMarkdown("![k](kaptorga_vzorek.jpg)"), /\[image: k\]/);
  assert.equal(renderMarkdown("[k](kaptorga_vzorek.jpg)", { images }), "<p><a>k</a></p>\n");
});

test("doc-img in a line of text is an inline picture", () => {
  const html = renderMarkdown('Text [doc-image src="img:3" caption="*c*" lightbox] and [doc-img src="x.png"] more');
  assert.match(html, /^<p>Text <span class="doc-image doc-image-inline"><span class="doc-image-lightbox"[^>]*><img data-report-image="3" alt="\*c\*" class="doc-image-img" loading="lazy"><\/span><span class="doc-caption"><em>c<\/em><\/span><\/span> and /);
  assert.match(html, /<span class="doc-image doc-image-inline"><span class="doc-image-missing"[^>]*>\[image: x.png\]<\/span><\/span> more<\/p>/);
});

test("a tag over several lines, and values with a ] in them", () => {
  const html = renderMarkdown('[doc-details\n  title="A [b] c"\n  open]\nbody\n[/doc-details]\n');
  assert.match(html, /<span>A \[b\] c<\/span>/);
  assert.match(html, /<p[^>]*>body<\/p>/);
});

test("an unknown icon name gives no icon", () => {
  assert.doesNotMatch(renderMarkdown('[doc-badge label="a" icon="../../x"]'), /<svg/);
  assert.doesNotMatch(renderMarkdown('[doc-badge label="a" icon="constructor"]'), /<svg/);
});

test("the shortcodes left out are plain text", () => {
  for (const code of ['[doc-button label="x" link="/a"]', '[doc-video src="https://x/y.mp4"]', '[doc-link-card href="/a" title="t"]', '[doc-card title="t"]\nx\n[/doc-card]']) {
    assert.doesNotMatch(renderMarkdown(code), /<a |<button|<iframe|<video|doc-card"/, code);
  }
});
