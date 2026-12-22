// The page of a project (project.html?id=<project id>): its datasets (volumes, meshes, point clouds), the report its
// editors wrote (markdown with images and formulas, js/report-markdown.js) and the files attached to the project.
// Everybody who can see the PROJECT reads it (somebody who was given just one dataset never gets here); editors and
// administrators edit the text, manage the attachments and add datasets.
import { locale, tn, tr } from "../js/i18n.js";
import {
  api, requireLogin, getRole, getUsername, renderShell, wireLogout, escapeHtml, formatBytes, startDownload, safeUrl, isDesktop,
} from "../js/api.js";
import { pageHint } from "../js/help.js";
import { renderMarkdown } from "../js/report-markdown.js";
import { wireShortcodes } from "../js/report-shortcodes-ui.js";
import { wrapSelection, prefixLines, insertText, insertDisplayMath, imageMarkdown } from "../js/markdown-edit.js";
import { buildAnchors, mapScroll } from "../js/scroll-sync.js";
import { openTiffExportDialog } from "../js/tiff-export.js";
import { comparisonRows, openComparePicker, wireComparisonRows } from "../js/compare/compare-ui.js";

await requireLogin();
const role = getRole();
const isEditor = role === "editor" || role === "admin";
const isGuest = role === "guest";
const projectId = Number(new URLSearchParams(window.location.search).get("id"));
if (!projectId) window.location.href = "/index.html";

document.getElementById("shell").innerHTML = `
  ${renderShell("gallery", role, getUsername())}
  <main class="report-page">
    <div class="report-layout">
      <div class="report-col">
        <nav class="crumbs" aria-label="${tr("Back")}"><a id="back-link" href="/index.html">${tr("← Back to gallery")}</a></nav>
        <div class="toolbar report-head">
          <div>
            <h1 id="title">${tr("Project")}</h1>
            <p class="subtitle report-author" id="subtitle"></p>
          </div>
          <div class="report-actions" id="top-actions"></div>
        </div>
        ${pageHint("report", role, { desktop: isDesktop() })}
        <div id="error" style="display:none" class="error-box"></div>
        <section id="datasets-section" class="report-section project-datasets"></section>
        <section id="comparisons-section" class="report-section project-comparisons" hidden></section>
        <section class="report-section report-sheet">
          <h2 class="sheet-title">${tr("Report")}</h2>
          <div id="report-section"></div>
          <section class="attachments-block" id="attachments-section"></section>
        </section>
      </div>
      <aside class="report-nav" id="report-nav" aria-label="${tr("Report navigation")}" hidden></aside>
    </div>
  </main>
`;
wireLogout();

const $ = (id) => document.getElementById(id);
const errorEl = $("error");
const showError = (message) => { errorEl.textContent = message; errorEl.style.display = message ? "block" : "none"; };

const state = { project: null, report: null, images: [], dirty: false };

wireShortcodes($("report-section")); // tabs, accordions and copy buttons of the report's shortcodes (the editor wires its preview)

// ------------------------------------------------------------------------------------ images in the text

const imageUrls = new Map(); // image id -> Promise of its blob: URL (fetched once; the server wants the sign-in)

function imageUrl(id) {
  if (!imageUrls.has(id)) imageUrls.set(id, api.reportImageUrl(projectId, id));
  return imageUrls.get(id);
}

function hydrateImages(root) {
  for (const img of root.querySelectorAll("img[data-report-image]")) {
    if (img.getAttribute("src")) continue;
    imageUrl(Number(img.dataset.reportImage)).then((url) => {
      if (url) {
        img.src = url;
      } else {
        const gone = document.createElement("span");
        gone.className = "dim";
        gone.textContent = tr("[image not available: {name}]", { name: img.alt || img.dataset.reportImage });
        img.replaceWith(gone);
      }
    });
  }
}

// -------------------------------------------------------------------------------------------- the top

const fmtTime = (iso) => { const d = iso ? new Date(iso) : null; return d && !isNaN(d) ? d.toLocaleString(locale()) : ""; };

function renderTop() {
  const p = state.project;
  $("title").textContent = p.title;
  document.title = `${p.title} \u2014 ${tr("Project")}`;
  $("subtitle").textContent = p.description || "";
  const buttons = [];
  if (isEditor && !isGuest) buttons.push(`<a href="/upload.html?project=${p.id}"><button type="button">${tr("Add dataset")}</button></a>`);
  if (isEditor && !state.editing) {
    buttons.push(`<a href="/manage.html?id=${p.id}&kind=project"><button type="button" title="${isDesktop() ? tr("Details, thumbnail and deletion of this project") : tr("Thumbnail, access and share links of this project")}">${tr("Manage")}</button></a>`);
    buttons.push(`<button type="button" class="primary" id="edit-btn">${tr("Edit report")}</button>`);
  }
  $("top-actions").innerHTML = buttons.join("");
  $("edit-btn")?.addEventListener("click", startEditing);
}

// Back to the gallery, to the folder of the person's own that holds this project when there is one.
async function setBackLink() {
  if (isGuest) return;
  try {
    const items = await api.listFolderItems();
    const mine = items.find((i) => i.item_type === "project" && i.item_id === projectId);
    if (mine) {
      const folders = await api.listFolders();
      const f = folders.find((x) => x.id === mine.folder_id);
      $("back-link").href = `/index.html?folder=${mine.folder_id}`;
      $("back-link").textContent = f ? tr("← Back to {name}", { name: f.name }) : tr("← Back to gallery");
    }
  } catch (_) {
    /* the plain link to the gallery stays */
  }
}

// ------------------------------------------------------------------------------------------- the datasets

const VIEWERS = { volume: "/viewers/volume.html", mesh: "/viewers/mesh.html", pointcloud: "/viewers/pointcloud.html" };
const KIND_LABEL = { volume: tr("Volume"), mesh: tr("Mesh"), pointcloud: tr("Point cloud") };
const viewerUrl = (d) => `${VIEWERS[d.type]}?id=${d.id}`;

const SWATCH = { volume: "CT", mesh: "MSH", pointcloud: "PTS" };

// "processing" (with a spinner), "failed" or "incomplete upload" for a dataset that is not ready yet, like the gallery's list.
function datasetBadge(d) {
  if (d.status === "processing") return `<span class="status-badge processing"><span class="mini-spinner"></span>${tr("processing")}</span>`;
  if (d.status === "failed") return `<span class="status-badge failed">${tr("failed")}</span>`;
  if (d.status !== "ready") return `<span class="status-badge" title="${tr("The upload was not completed")}">${tr("incomplete upload")}</span>`;
  return "";
}

let datasetPollTimer = null;

// While a dataset is processing the list is refreshed, so that the badge goes away when it is done.
function pollDatasets() {
  clearTimeout(datasetPollTimer);
  if (!(state.project?.datasets || []).some((d) => d.status === "processing")) return;
  datasetPollTimer = setTimeout(async () => {
    try {
      state.project = await api.getProject(projectId);
      renderDatasets();
    } catch (_) {
      // (try again on the next round)
    }
    pollDatasets();
  }, 3000);
}

function renderDatasets() {
  const list = state.project.datasets || [];
  $("datasets-section").innerHTML = `<h2>${tr("Datasets")}${list.length ? ` <span class="dim">(${list.length})</span>` : ""}</h2>` + (list.length
    ? `<div class="dataset-list">${list.map((d) => {
        const ready = d.status === "ready";
        // A volume can be downloaded as a TIFF stack (signed-in people only: a share-link guest has no Processing page).
        const tiff = ready && d.type === "volume" && !isGuest
          ? `<button type="button" class="dataset-action" data-tiff="${d.id}" title="${tr("Download all slices as TIFF files in a ZIP (choose the resolution)")}">${tr("Download TIFF stack")}</button>` : "";
        return `<div class="dataset-row${ready ? "" : " not-ready"}">
          <${ready ? "a" : "div"} class="dataset-link"${ready ? ` href="${viewerUrl(d)}"` : ""}>
            <span class="dataset-thumb">${d.has_thumbnail ? `<img alt="" data-thumb="${d.type}-${d.id}" />` : SWATCH[d.type]}</span>
            <span class="dataset-info">
              <strong>${escapeHtml(d.title)}</strong>
              ${d.description ? `<span class="dim dataset-desc">${escapeHtml(d.description)}</span>` : ""}
            </span>
            <span class="dim dataset-kind">${KIND_LABEL[d.type]}${d.derived_from_id ? " \u00b7 filtered copy" : ""}${ready ? "" : ` \u00b7 ${escapeHtml(d.status)}`}</span>
          </${ready ? "a" : "div"}>
          ${tiff}
        </div>`;
      }).join("")}</div>`
    : `<p class="dim">${isEditor ? tr("This project has no datasets yet. Use <strong>Add dataset</strong>.") : tr("This project has no datasets.")}</p>`);
  hydrateThumbnails();
  pollDatasets();
  $("datasets-section").querySelectorAll("[data-tiff]").forEach((btn) => btn.addEventListener("click", () => {
    const d = list.find((x) => x.type === "volume" && x.id === Number(btn.dataset.tiff));
    if (d) openTiffExportDialog(d);
  }));
}

// ------------------------------------------------------------------------- comparisons of two of its volumes

// Two volumes of the project side by side, B aligned to A (viewers/compare.html). Shown when there are some, and to
// editors (who make them) once the project has two ready volumes.
async function renderComparisons() {
  const box = $("comparisons-section");
  const volumes = (state.project.datasets || []).filter((d) => d.type === "volume");
  let list = [];
  try {
    list = await api.listComparisons({ projectId });
  } catch (_) {
    list = [];
  }
  const canMake = isEditor && !isGuest && volumes.filter((v) => v.status === "ready").length >= 2;
  box.hidden = !list.length && !canMake;
  if (box.hidden) return;
  box.innerHTML = `<h2>${tr("Comparisons")}${list.length ? ` <span class="dim">(${list.length})</span>` : ""}</h2>
    <p class="dim">${tr("Two volumes side by side, B aligned to A, with the cursor and the planes linked.")}</p>
    ${list.length ? `<div class="comparison-list">${comparisonRows(list, { canEdit: isEditor })}</div>` : ""}
    ${canMake ? `<p><button type="button" id="compare-btn">${tr("Compare two datasets…")}</button></p>` : ""}`;
  wireComparisonRows(box, list, renderComparisons);
  box.querySelector("#compare-btn")?.addEventListener("click", () => openComparePicker({ volumes }));
}

// A thumbnail is fetched with the sign-in (an <img> cannot send the guest token), like a report image.
async function hydrateThumbnails() {
  for (const img of document.querySelectorAll("#datasets-section img[data-thumb]")) {
    const [type, id] = img.dataset.thumb.split("-");
    api.thumbnailUrl(type, Number(id)).then((url) => { if (url) img.src = url; else img.remove(); });
  }
}

// --------------------------------------------------------------------------------------- reading the text

function renderReading() {
  const text = state.report.markdown;
  $("report-section").innerHTML = text.trim()
    ? `<div class="report-body" id="report-body">${renderMarkdown(text, { images: state.report.images })}</div>`
    : `<p class="dim">${isEditor ? `${tr("There is no report for this project yet. Press <strong>Edit report</strong> to write one: text, images and formulas.")}` : tr("There is no report for this project.")}</p>`;
  const body = $("report-body");
  if (body) { hydrateImages(body); giveHeadingsIds(body); }
  renderNav();
}

// ------------------------------------------------------------------------ navigation column (right)

// The headings of the text get ids, so the navigation can link to them.
function giveHeadingsIds(root) {
  const used = new Set();
  root.querySelectorAll("h1, h2, h3, h4").forEach((h, i) => {
    let base = h.textContent.trim().toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || `section-${i + 1}`;
    let id = `ch-${base}`;
    for (let n = 2; used.has(id); n++) id = `ch-${base}-${n}`;
    used.add(id);
    h.id = id;
  });
}

const PRINT_ICON = `<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 9V2h12v7"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>`;
const INFO_ICON = `<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/></svg>`;
let spy = null;

// The sections in the order the page shows them: Datasets, the chapters (the headings of the text, indented by
// level), Attachments. The entry of the section being read is highlighted while the page scrolls (the same order).
function renderNav() {
  const nav = $("report-nav");
  if (!nav) return;
  spy?.disconnect();
  const heads = [...document.querySelectorAll("#report-body h1, #report-body h2, #report-body h3, #report-body h4")];
  const top = heads.length ? Math.min(...heads.map((h) => Number(h.tagName[1]))) : 1;
  const links = heads.map((h) =>
    `<a href="#${h.id}" data-target="${h.id}" class="lvl-${Math.min(3, Number(h.tagName[1]) - top)}">${escapeHtml(h.textContent.trim())}</a>`);
  const n = state.report?.attachments?.length ?? 0;
  const nd = state.project?.datasets?.length ?? 0;
  const datasetsLink = `<a href="#datasets-section" data-target="datasets-section" class="lvl-0 nav-extra">${tr("Datasets")}${nd ? ` <span class="dim">(${nd})</span>` : ""}</a>`;
  const attachmentsLink = `<a href="#attachments-section" data-target="attachments-section" class="lvl-0 nav-extra">${tr("Attachments")}${n ? ` <span class="dim">(${n})</span>` : ""}</a>`;
  const v = state.project || {};
  const created = fmtTime(v.created_at);
  const modified = fmtTime(state.report?.updated_at);
  const modifiedBy = isEditor && state.report?.updated_by_name ? ` \u00b7 ${escapeHtml(state.report.updated_by_name)}` : "";
  nav.hidden = false;
  nav.innerHTML = `
    <div class="nav-title">${tr("On this page")}</div>
    <div class="nav-group">${datasetsLink}${links.join("")}${attachmentsLink}</div>
    ${isGuest ? "" : `<div class="nav-export">
      <button type="button" class="primary" id="export-pdf-btn"${pdfBusy ? " disabled" : ""}>${PRINT_ICON}<span>${pdfBusy ? tr("Preparing PDF…") : tr("Export to PDF")}</span></button>
      <span class="nav-info" title="${tr("Makes a PDF of the saved report (text, images and the list of attachments) and downloads it")}" aria-label="${tr("Makes a PDF of the saved report and downloads it")}">${INFO_ICON}</span>
      ${hasAttachmentsToTake() ? `<label class="nav-check"><input type="checkbox" id="export-pdf-zip"${pdfZip ? " checked" : ""}${pdfBusy ? " disabled" : ""}><span>${tr("Also download the attachments (ZIP)")}</span></label>` : ""}
      ${pdfFonts.length > 1 ? `<label class="nav-font"><span>${tr("PDF font")}</span>
        <select id="export-pdf-font"${pdfBusy ? " disabled" : ""}>${pdfFonts.map((f) => `<option value="${escapeHtml(f.id)}"${f.id === pdfFont ? " selected" : ""}>${escapeHtml(f.label)}</option>`).join("")}</select>
      </label>` : ""}
    </div>`}
    <div class="nav-title">${tr("Page info")}</div>
    <dl class="page-info">
      ${created ? `<dt>${tr("Created")}</dt><dd>${escapeHtml(created)}</dd>` : ""}
      ${modified ? `<dt>${tr("Last modified")}</dt><dd>${escapeHtml(modified)}${modifiedBy}</dd>` : ""}
    </dl>`;

  const targets = [$("datasets-section"), ...heads, $("attachments-section")].filter(Boolean);
  const visible = new Set();
  const mark = () => {
    // the first target that is on screen (or, when none is, the last one above the top of the screen)
    let current = targets.find((t) => visible.has(t));
    if (!current) current = [...targets].reverse().find((t) => t.getBoundingClientRect().top < 0) || targets[0];
    nav.querySelectorAll("a").forEach((a) => a.classList.toggle("active", a.dataset.target === current?.id));
  };
  spy = new IntersectionObserver((entries) => {
    for (const e of entries) e.isIntersecting ? visible.add(e.target) : visible.delete(e.target);
    mark();
  }, { rootMargin: "0px 0px -65% 0px" });
  targets.forEach((t) => spy.observe(t));
  mark();
}

// -------------------------------------------------------------------------------------- the PDF of the report

// Export to PDF: the server makes the PDF as a processing task, so ask for it, wait until it is ready (polling the
// task) and start the download. The PDF holds the saved report, not unsaved edits.
let pdfBusy = false;
let pdfFonts = [];     // [{id, label}] the server can print in (the picker shows when there is a choice)
let pdfFont = "";      // the id chosen; remembered in this browser
const PDF_FONT_KEY = "vg_pdf_font";
const PDF_ZIP_KEY = "vg_pdf_zip";
let pdfZip = false;    // also download the attachments as a ZIP when exporting; remembered in this browser
try { pdfZip = localStorage.getItem(PDF_ZIP_KEY) === "1"; } catch (_) { /* storage blocked: no memory */ }

// The option is offered when there is something to take and this person may take it (a share link may not).
function hasAttachmentsToTake() {
  return !!(state.report && state.report.can_download && state.report.attachments?.length);
}

async function loadPdfFonts() {
  if (isGuest) return;
  try {
    const { default: fallback, fonts } = await api.reportPdfFonts();
    let saved = "";
    try { saved = localStorage.getItem(PDF_FONT_KEY) || ""; } catch (_) { /* storage blocked: no memory */ }
    pdfFonts = fonts;
    pdfFont = fonts.some((f) => f.id === saved) ? saved : fallback;
    renderNav();
  } catch (_) { /* no picker: the PDF is made in the default font */ }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function exportPdf() {
  if (pdfBusy) return;
  if (state.dirty && !window.confirm(tr("You have unsaved changes to the report. The PDF will contain the saved version only. Continue?"))) return;
  pdfBusy = true;
  showError("");
  renderNav();
  try {
    let task = await api.requestReportPdf(projectId, pdfFont || undefined);
    while (task.status === "queued" || task.status === "running") {
      await sleep(1000);
      task = await api.getTask(task.id);
    }
    if (task.status !== "ready") {
      const why = task.status === "failed" ? (task.status_log?.[task.status_log.length - 1] || tr("the server could not make it")) : tr("the result has expired");
      throw new Error(tr("The PDF could not be made: {why}.", { why }));
    }
    startDownload(await api.taskAccessUrl(task.id));
    if (pdfZip && hasAttachmentsToTake()) {
      await sleep(1500);   // (a second download started at once would cancel the first one)
      startDownload(await api.attachmentsZipAccessUrl(projectId));
    }
  } catch (err) {
    showError(err.message);
  } finally {
    pdfBusy = false;
    renderNav();
  }
}

document.addEventListener("change", (e) => {
  if (e.target.id === "export-pdf-zip") {
    pdfZip = e.target.checked;
    try { localStorage.setItem(PDF_ZIP_KEY, pdfZip ? "1" : "0"); } catch (_) { /* storage blocked: only for this page view */ }
    return;
  }
  if (e.target.id !== "export-pdf-font") return;
  pdfFont = e.target.value;
  try { localStorage.setItem(PDF_FONT_KEY, pdfFont); } catch (_) { /* storage blocked: only for this page view */ }
});

document.addEventListener("click", (e) => {
  if (e.target.closest("#export-pdf-btn")) { exportPdf(); return; }
  const a = e.target.closest("#report-nav a[data-target], .report-body a.fig-ref[data-target]");
  if (!a) return;
  e.preventDefault();
  const el = document.getElementById(a.dataset.target);
  if (!el) return;
  el.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  history.replaceState(null, "", `#${a.dataset.target}`);
});

// -------------------------------------------------------------------------------------- editing the text

function confirmLeave() {
  return !state.dirty || window.confirm(tr("You have unsaved changes to the report. Leave without saving?"));
}
window.addEventListener("beforeunload", (e) => {
  if (state.dirty) { e.preventDefault(); e.returnValue = ""; }
});

const TOOLS = [
  ["bold", "B", tr("Bold"), (v, s, e) => wrapSelection(v, s, e, "**")],
  ["italic", "I", tr("Italic"), (v, s, e) => wrapSelection(v, s, e, "*")],
  ["heading", "H", tr("Heading"), (v, s, e) => prefixLines(v, s, e, "## ")],
  ["bullets", tr("• List"), tr("Bulleted list"), (v, s, e) => prefixLines(v, s, e, "- ")],
  ["numbers", "1. List", tr("Numbered list"), (v, s, e) => prefixLines(v, s, e, (i) => `${i + 1}. `)],
  ["quote", tr("“ Quote"), tr("Quote"), (v, s, e) => prefixLines(v, s, e, "> ")],
  ["code", "</>", tr("Code"), (v, s, e) => wrapSelection(v, s, e, "`")],
  ["link", tr("Link"), tr("Link"), (v, s, e) => wrapSelection(v, s, e, "[", "](https://)", "text")],
  ["math", "$x$", tr("Formula in a line (LaTeX between dollar signs)"), (v, s, e) => wrapSelection(v, s, e, "$", "$", "x^2")],
  ["display", "$$", tr("Formula on its own lines"), (v, s, e) => insertDisplayMath(v, s, e)],
];

// The editor fills the whole screen (an overlay above the page, so the rail is out of the way too): a bar with Save
// and Cancel, the formatting toolbar, and below it the text and its preview side by side, two panes of the same
// size that each scroll on their own and follow each other (js/scroll-sync.js). Images of the report and a short
// markdown help open in a drawer under the toolbar.
const HELP_HTML = `<p class="dim report-help">${tr("Markdown: <code># heading</code>, <code>**bold**</code>, <code>*italic*</code>, lists, <code>&gt; quote</code>, tables, <code>[text](https://…)</code>. Formulas are LaTeX: <code>$a^2+b^2=c^2$</code> in a line, <code>$$ … $$</code> on lines of their own. Images: <code>![caption](img:12)</code> (the Image… button adds one). A link to a saved view of one of the project's volumes: the Bookmark… button. Raw HTML is not shown. Ctrl+S saves.")}</p>`;

async function startEditing() {
  state.editing = true;
  try {
    state.images = await api.listReportImages(projectId);
  } catch (err) {
    state.images = [];
    showError(err.message);
  }
  renderTop();

  const overlay = document.createElement("div");
  overlay.className = "report-editor";
  overlay.id = "report-editor";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-label", tr("Edit report"));
  overlay.innerHTML = `
    <header class="re-head">
      <div class="re-title">${tr("Editing the report of <strong>{title}</strong>", { title: escapeHtml(state.project.title) })}</div>
      <span class="dim re-note" id="save-note"></span>
      <div class="re-actions">
        <button type="button" class="primary" id="save-btn">${tr("Save report")}</button>
        <button type="button" id="cancel-btn">${tr("Cancel")}</button>
      </div>
    </header>
    <div class="md-toolbar" role="toolbar" aria-label="${tr("Formatting")}">
      ${TOOLS.map(([id, label, title]) => `<button type="button" data-tool="${id}" title="${escapeHtml(title)}">${escapeHtml(label)}</button>`).join("")}
      <button type="button" id="image-btn" title="${tr("Add an image to the text")}">${tr("Image…")}</button>
      <input type="file" id="image-input" accept="image/png,image/jpeg,image/gif,image/webp" hidden />
      <span class="grow"></span>
      <button type="button" id="bookmark-btn" data-drawer="bookmarks" aria-expanded="false" title="${tr("Add a link to a saved view of one of the project’s volumes")}">${tr("Saved view…")}</button>
      <button type="button" data-drawer="images" aria-expanded="false">${tr("Images (")}<span id="image-count"></span>)</button>
      <button type="button" data-drawer="help" aria-expanded="false">${tr("Help")}</button>
    </div>
    <div class="re-drawer" id="re-drawer" hidden></div>
    <div class="re-panes">
      <label for="md-text" class="sr-only">${tr("Report text (markdown)")}</label>
      <textarea id="md-text" spellcheck="true" placeholder="${tr("Write the report in markdown. Formulas go between dollar signs: $E = mc^2$. Drop or paste an image here to add it.")}"></textarea>
      <div class="report-body report-preview" id="md-preview" aria-label="${tr("Preview")}"></div>
    </div>`;
  document.body.appendChild(overlay);
  document.body.classList.add("report-editing");

  const area = $("md-text");
  const pane = $("md-preview");
  wireShortcodes(pane);
  area.value = state.report.markdown;
  state.dirty = false;

  // ---- text and preview follow each other
  let anchors = null;
  let lineTops = null;
  let mirror = null;
  let setting = null; // the scroll position we just set on a pane: its scroll event is ours, not the person's
  const invalidate = () => { anchors = null; lineTops = null; };

  // The y of the top of every line of the text, measured in a hidden copy of the textarea that wraps the same way.
  function measureLines() {
    const lines = area.value.split("\n");
    if (lines.length > 20000) return null; // too long to measure on every change: the panes follow each other by ratio
    const cs = getComputedStyle(area);
    if (!mirror) {
      mirror = document.createElement("div");
      mirror.className = "re-mirror";
      mirror.setAttribute("aria-hidden", "true");
      overlay.appendChild(mirror);
    }
    for (const prop of ["fontFamily", "fontSize", "fontWeight", "lineHeight", "letterSpacing", "tabSize", "paddingTop", "paddingLeft", "paddingRight"]) {
      mirror.style[prop] = cs[prop];
    }
    mirror.style.width = `${area.clientWidth}px`;
    const frag = document.createDocumentFragment();
    for (const line of lines) {
      const row = document.createElement("div");
      row.textContent = line === "" ? "\u200b" : line;
      frag.appendChild(row);
    }
    mirror.replaceChildren(frag);
    const pad = parseFloat(cs.paddingTop) || 0;
    return Array.from(mirror.children, (row) => row.offsetTop + pad);
  }

  function computeAnchors() {
    if (!lineTops) lineTops = measureLines();
    const textMax = area.scrollHeight - area.clientHeight;
    const previewMax = pane.scrollHeight - pane.clientHeight;
    const pairs = [];
    if (lineTops) {
      const paneTop = pane.getBoundingClientRect().top;
      for (const el of pane.querySelectorAll("[data-line]")) {
        const y = lineTops[Number(el.dataset.line)];
        if (y !== undefined) pairs.push([y, el.getBoundingClientRect().top - paneTop + pane.scrollTop]);
      }
    }
    anchors = buildAnchors(pairs, textMax, previewMax);
  }

  function follow(source) {
    if (!anchors) computeAnchors();
    const [from, src, dst] = source === "text" ? [0, area, pane] : [1, pane, area];
    const dstMax = dst.scrollHeight - dst.clientHeight;
    const atEnd = src.scrollTop >= src.scrollHeight - src.clientHeight - 1;
    const top = Math.max(0, Math.min(dstMax, atEnd ? dstMax : mapScroll(anchors, src.scrollTop, from)));
    if (Math.abs(dst.scrollTop - top) < 1) return;
    setting = { el: dst, top };
    dst.scrollTop = top;
  }
  const onScroll = (source, el) => () => {
    if (setting && setting.el === el && Math.abs(el.scrollTop - setting.top) < 2) { setting = null; return; }
    follow(source);
  };
  area.addEventListener("scroll", onScroll("text", area));
  pane.addEventListener("scroll", onScroll("preview", pane));
  pane.addEventListener("load", () => { invalidate(); follow("text"); }, true); // an image got its height
  const resizeWatch = new ResizeObserver(() => invalidate());
  resizeWatch.observe(area);
  resizeWatch.observe(pane);

  const preview = () => {
    pane.innerHTML = renderMarkdown(area.value, { sourceLines: true, images: state.images });
    hydrateImages(pane);
    invalidate();
    follow("text");
  };
  let timer = null;
  area.addEventListener("input", () => {
    state.dirty = area.value !== state.report.markdown;
    lineTops = null;
    clearTimeout(timer);
    timer = setTimeout(preview, 150);
  });
  preview();

  // ---- toolbar
  const apply = (edit) => {
    area.value = edit.value;
    area.focus();
    area.setSelectionRange(edit.selStart, edit.selEnd);
    area.dispatchEvent(new Event("input"));
  };
  overlay.querySelector(".md-toolbar").addEventListener("click", (e) => {
    const tool = TOOLS.find(([id]) => id === e.target.closest("[data-tool]")?.dataset.tool);
    if (tool) apply(tool[3](area.value, area.selectionStart, area.selectionEnd));
  });

  // ---- drawer: the images of this report, and the help
  let drawer = null;
  const drawerEl = $("re-drawer");
  const showDrawer = (which) => {
    drawer = which === drawer ? null : which;
    drawerEl.hidden = drawer === null;
    overlay.querySelectorAll("[data-drawer]").forEach((b) => b.setAttribute("aria-expanded", String(b.dataset.drawer === drawer)));
    if (drawer === "help") drawerEl.innerHTML = HELP_HTML;
    if (drawer === "images") renderImageList();
    if (drawer === "bookmarks") renderBookmarkList();
  };
  overlay.querySelectorAll("[data-drawer]").forEach((b) => b.addEventListener("click", () => showDrawer(b.dataset.drawer)));
  state.refreshImages = () => { $("image-count").textContent = String(state.images.length); if (drawer === "images") renderImageList(); };
  state.refreshImages();

  const addImage = async (file) => {
    if (!file) return;
    $("save-note").textContent = tr("Uploading {name}…", { name: file.name });
    try {
      const image = await api.uploadReportImage(projectId, file);
      state.images.push(image);
      state.refreshImages();
      apply(insertText(area.value, area.selectionStart, area.selectionEnd, imageMarkdown(image.id, image.filename)));
      $("save-note").textContent = "";
    } catch (err) {
      $("save-note").textContent = "";
      showError(err.message);
    }
  };
  $("image-btn").addEventListener("click", () => $("image-input").click());
  $("image-input").addEventListener("change", async (e) => {
    for (const file of [...e.target.files]) await addImage(file);
    e.target.value = "";
  });
  area.addEventListener("paste", (e) => {
    const file = [...(e.clipboardData?.files || [])].find((f) => f.type.startsWith("image/"));
    if (file) { e.preventDefault(); addImage(file); }
  });
  area.addEventListener("dragover", (e) => { if ([...(e.dataTransfer?.types || [])].includes("Files")) e.preventDefault(); });
  area.addEventListener("drop", async (e) => {
    const files = [...(e.dataTransfer?.files || [])].filter((f) => f.type.startsWith("image/"));
    if (!files.length) return;
    e.preventDefault();
    for (const file of files) await addImage(file);
  });

  // ---- save, cancel
  $("save-btn").addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    showError("");
    try {
      state.report = await api.saveReport(projectId, area.value);
      state.dirty = false;
      stopEditing();
    } catch (err) {
      showError(err.message);
      $("save-note").textContent = err.message;
      btn.disabled = false;
    }
  });
  $("cancel-btn").addEventListener("click", () => { if (confirmLeave()) { state.dirty = false; stopEditing(); } });
  overlay.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); $("save-btn").click(); }
  });

  state.closeEditor = () => {
    clearTimeout(timer);
    resizeWatch.disconnect();
    overlay.remove();
    document.body.classList.remove("report-editing");
    state.closeEditor = null;
    state.refreshImages = null;
  };
  area.focus();
}

// A public bookmark of a volume has a link that opens the viewer on that view for everybody who can see the volume;
// the drawer lists the public ones of every volume of the project and puts such a link into the text. (A private
// bookmark opens only for its owner, so it is not offered.)
async function renderBookmarkList() {
  const box = $("re-drawer");
  if (!box) return;
  const volumes = (state.project.datasets || []).filter((d) => d.type === "volume");
  if (!volumes.length) {
    box.innerHTML = `<p class="dim">${tr("The project has no volume yet: saved views are made in the viewer of a volume.")}</p>`;
    return;
  }
  box.innerHTML = `<p class="dim">${tr("Loading saved views…")}</p>`;
  state.bookmarks = [];
  let html = "";
  for (const vol of volumes) {
    let list = [];
    try {
      list = (await api.listVolumeBookmarks(vol.id)).filter((b) => b.is_public);
    } catch (err) {
      html += `<p class="dim">${tr("Could not load the saved views of {title}: {message}", { title: escapeHtml(vol.title), message: escapeHtml(err.message) })}</p>`;
      continue;
    }
    state.bookmarks.push(...list.map((b) => ({ ...b, volumeId: vol.id })));
    html += (volumes.length > 1 ? `<div class="nav-title">${escapeHtml(vol.title)}</div>` : "") + (list.length ? list.map((b) => `
      <div class="image-row" data-bookmark="${vol.id}-${b.id}">
        <span class="bm-thumb">${b.spec?.thumb ? `<img src="${escapeHtml(b.spec.thumb)}" alt="" />` : `<span>${tr("no picture")}</span>`}</span>
        <span class="grow">${escapeHtml(b.name)}${b.created_by_name ? ` <span class="dim">\u00b7 ${escapeHtml(b.created_by_name)}</span>` : ""}</span>
        <button type="button" data-insert-bookmark="${vol.id}-${b.id}" title="${tr("Insert a link to this view at the cursor")}">${tr("Insert link")}</button>
      </div>`).join("")
      : `<p class="dim">${tr("{title} has no public saved views yet.", { title: escapeHtml(vol.title) })}</p>`);
  }
  box.innerHTML = html +
    `<p class="dim report-help">${tr("Saved views are made in the viewer of a volume: <strong>Saved views → tick Public and save</strong> (or <strong>Make public</strong> on an existing one). Reload this list with the Saved view button.")}</p>`;
}

function renderImageList() {
  const box = $("re-drawer");
  if (!box) return;
  box.innerHTML = state.images.length
    ? state.images.map((im) => `
        <div class="image-row" data-image="${im.id}">
          <span class="mono">img:${im.id}</span>
          <span class="grow">${escapeHtml(im.filename)} <span class="dim">· ${formatBytes(im.size)}</span></span>
          <button type="button" data-insert="${im.id}">${tr("Insert")}</button>
          <button type="button" data-remove="${im.id}">${tr("Delete")}</button>
        </div>`).join("")
    : `<p class="dim">${tr("No images yet. Use <strong>Image…</strong>, or drop or paste one into the text.")}</p>`;
}

document.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-insert-bookmark]");
  const area = $("md-text");
  if (!btn || !area) return;
  const [volumeId, bookmarkId] = btn.dataset.insertBookmark.split("-").map(Number);
  const b = (state.bookmarks || []).find((x) => x.volumeId === volumeId && x.id === bookmarkId);
  if (!b) return;
  const label = b.name.replace(/[\[\]\\]/g, "");
  const link = `[${label}](/viewers/volume.html?id=${volumeId}&bookmark=${b.id})`;
  const sel = area.value.slice(area.selectionStart, area.selectionEnd);
  const edit = insertText(area.value, area.selectionStart, area.selectionEnd, sel ? link.replace(`[${label}]`, `[${sel}]`) : link);
  area.value = edit.value;
  area.focus();
  area.setSelectionRange(edit.selStart, edit.selEnd);
  area.dispatchEvent(new Event("input"));
});

document.addEventListener("click", async (e) => {
  const insert = e.target.closest("[data-insert]");
  const remove = e.target.closest("[data-remove]");
  const area = $("md-text");
  if (insert && area) {
    const im = state.images.find((i) => i.id === Number(insert.dataset.insert));
    const edit = insertText(area.value, area.selectionStart, area.selectionEnd, imageMarkdown(im.id, im.filename));
    area.value = edit.value;
    area.focus();
    area.setSelectionRange(edit.selStart, edit.selEnd);
    area.dispatchEvent(new Event("input"));
  } else if (remove && area) {
    const id = Number(remove.dataset.remove);
    if (!window.confirm(tr("Delete this image? Where the text uses it, it will show as missing."))) return;
    try {
      await api.deleteReportImage(projectId, id);
      state.images = state.images.filter((i) => i.id !== id);
      imageUrls.delete(id);
      state.refreshImages?.();
      area.dispatchEvent(new Event("input"));
    } catch (err) {
      showError(err.message);
    }
  }
});

function stopEditing() {
  state.editing = false;
  state.closeEditor?.();
  renderTop();
  renderReading();
}

// ---------------------------------------------------------------------------------------- attachments

function renderAttachments() {
  const items = state.report.attachments;
  const canTake = state.report.can_download;
  const rows = items.map((a) => `
    <div class="attach-row" data-att="${a.id}">
      <div class="attach-main">
        <div class="attach-name">${escapeHtml(a.filename)}</div>
        <div class="dim">${formatBytes(a.size)} · ${escapeHtml(new Date(a.created_at).toLocaleDateString(locale()))}${a.description ? ` \u00b7 ${escapeHtml(a.description)}` : ""}</div>
      </div>
      <div class="actions">
        ${a.preview ? `<button type="button" data-preview="${a.id}" ${canTake ? "" : `disabled title="${tr("This share link does not allow downloads")}"`}>${tr("Preview")}</button>` : ""}
        <button type="button" data-get="${a.id}" ${canTake ? "" : `disabled title="${tr("This share link does not allow downloads")}"`}>${tr("Download")}</button>
        ${isEditor ? `<button type="button" data-describe="${a.id}">${tr("Edit details")}</button><button type="button" data-drop="${a.id}">${tr("Delete")}</button>` : ""}
      </div>
    </div>`).join("");
  $("attachments-section").innerHTML = `
    <h2>${tr("Attachments")}</h2>
    ${rows || `<p class="dim">${isEditor ? tr("No files are attached to this project.") : tr("No files are attached.")}</p>`}
    ${items.length ? `<div class="attach-all">
      <button type="button" id="attach-zip-btn" ${canTake ? "" : `disabled title="${tr("This share link does not allow downloads")}"`}>${tr("Download all (ZIP)")}</button>
      <span class="dim">${tn(items.length, "{n} file", "{n} files")}, ${formatBytes(items.reduce((sum, a) => sum + (a.size || 0), 0))}</span>
    </div>` : ""}
    ${isEditor ? `
      <div class="attach-add">
        <button type="button" id="attach-btn">${tr("Attach files…")}</button>
        <input type="file" id="attach-input" multiple hidden />
        <span class="dim" id="attach-note"></span>
      </div>` : ""}`;
  renderNav();
  $("attach-btn")?.addEventListener("click", () => $("attach-input").click());
  $("attach-input")?.addEventListener("change", async (e) => {
    const files = [...e.target.files];
    e.target.value = "";
    const note = $("attach-note");
    let failed = 0;
    for (const [i, file] of files.entries()) {
      try {
        await api.uploadAttachment(projectId, file, "", (share) => {
          note.textContent = tr("Uploading {x} of {length}: {name} ({x2}%)", { x: i + 1, length: files.length, name: file.name, x2: Math.round(share * 100) });
        });
      } catch (err) {
        failed++;
        showError(`${file.name}: ${err.message}`);
      }
    }
    note.textContent = failed ? tr("{x} of {length} files attached", { x: files.length - failed, length: files.length }) : "";
    await reloadAttachments();
  });
}

$("attachments-section").addEventListener("click", async (e) => {
  const zip = e.target.closest("#attach-zip-btn");
  if (zip) {
    zip.disabled = true;
    try {
      startDownload(await api.attachmentsZipAccessUrl(projectId));
    } catch (err) {
      showError(err.message);
    }
    setTimeout(() => { zip.disabled = !state.report.can_download; }, 3000);
    return;
  }
  const preview = e.target.closest("[data-preview]");
  if (preview) {
    preview.disabled = true;
    try {
      await openPreview(state.report.attachments.find((a) => a.id === Number(preview.dataset.preview)));
    } catch (err) {
      showError(err.message);
    }
    preview.disabled = !state.report.can_download;
    return;
  }
  const get = e.target.closest("[data-get]");
  const describe = e.target.closest("[data-describe]");
  const drop = e.target.closest("[data-drop]");
  try {
    if (get) {
      get.disabled = true;
      startDownload(await api.attachmentAccessUrl(projectId, Number(get.dataset.get)));
      setTimeout(() => { get.disabled = false; }, 3000);
    } else if (describe) {
      const att = state.report.attachments.find((a) => a.id === Number(describe.dataset.describe));
      const name = window.prompt(tr("File name (as shown and as saved by the browser):"), att.filename);
      if (name === null) return;
      const description = window.prompt(tr("Description (optional):"), att.description || "");
      if (description === null) return;
      await api.updateAttachment(projectId, att.id, { filename: name || att.filename, description });
      await reloadAttachments();
    } else if (drop) {
      const att = state.report.attachments.find((a) => a.id === Number(drop.dataset.drop));
      if (!window.confirm(tr("Delete {filename}? The file is removed from the server.", { filename: att.filename }))) return;
      await api.deleteAttachment(projectId, att.id);
      await reloadAttachments();
    }
  } catch (err) {
    showError(err.message);
    if (get) get.disabled = false;
  }
});

// Shows an attachment without downloading it: images, audio, video and text in a dialog, a PDF in a new tab
// (the page may not be framed, so the browser's own PDF viewer gets a tab of its own).
const PREVIEW_TEXT_LIMIT = 256 * 1024;

async function openPreview(att) {
  if (!att || !att.preview) return;
  const access = await api.attachmentPreviewUrl(projectId, att.id);
  const url = safeUrl(access && access.url);
  if (!url) throw new Error(tr("The server returned an invalid preview link."));
  if (att.preview === "pdf") {
    window.open(url, "_blank", "noopener");
    return;
  }
  let body;
  if (att.preview === "image") {
    body = Object.assign(document.createElement("img"), {src: url, alt: att.filename});
  } else if (att.preview === "audio" || att.preview === "video") {
    body = Object.assign(document.createElement(att.preview), {src: url, controls: true});
  } else {
    const res = await fetch(url, {credentials: "same-origin", headers: {Range: `bytes=0-${PREVIEW_TEXT_LIMIT - 1}`}});
    if (!res.ok) throw new Error(tr("Could not load the file ({status})", { status: res.status }));
    const text = await res.text();
    body = document.createElement("pre");
    body.textContent = text.slice(0, PREVIEW_TEXT_LIMIT) + (res.status === 206 || text.length > PREVIEW_TEXT_LIMIT ? tr("\n\n… (only the start of the file is shown)") : "");
  }
  body.classList.add("preview-body");

  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";
  backdrop.innerHTML = `<div class="modal preview-modal" role="dialog" aria-modal="true" aria-label="${tr("Preview")}">
    <div class="preview-head"><strong class="preview-title"></strong><button type="button" class="preview-close">${tr("Close")}</button></div>
    <div class="preview-stage"></div></div>`;
  backdrop.querySelector(".preview-title").textContent = att.filename;
  backdrop.querySelector(".preview-stage").append(body);
  const close = () => {
    document.removeEventListener("keydown", onKey);
    backdrop.remove();   // (also stops audio and video)
  };
  const onKey = (e) => { if (e.key === "Escape") close(); };
  backdrop.addEventListener("click", (e) => { if (e.target === backdrop) close(); });
  backdrop.querySelector(".preview-close").addEventListener("click", close);
  document.addEventListener("keydown", onKey);
  document.body.append(backdrop);
  backdrop.querySelector(".preview-close").focus();
}

async function reloadAttachments() {
  state.report.attachments = await api.listAttachments(projectId);
  renderAttachments();
}

// ------------------------------------------------------------------------------------------------ start

(async () => {
  try {
    [state.project, state.report] = await Promise.all([api.getProject(projectId), api.getReport(projectId)]);
  } catch (err) {
    showError(/not found/i.test(err.detail ?? err.message) ? tr("This project does not exist, or you do not have access to it.") : err.message);
    return;
  }
  renderTop();
  setBackLink();
  renderDatasets();
  renderComparisons();   // (its own request: the page does not wait for it)
  renderReading();
  renderAttachments();
  loadPdfFonts();   // (afterwards: the page does not wait for the list of fonts)
})();
