// The page script of index.html (it was an inline <script type="module"> there). Bundled by webpack.config.js.
import { tn, tr } from "../js/i18n.js";
import { api, requireLogin, getRole, getUsername, renderShell, wireLogout, isDesktop } from "../js/api.js";
import { pageHint } from "../js/help.js";
import { makeDescriptionExpandable } from "../js/description.js";
import {
  escapeHtml, compareNames, folderIndex, openFolderDialog,
} from "../js/organize.js";
import { openTiffExportDialog } from "../js/tiff-export.js";

await requireLogin();
const role = getRole();
const isEditor = role === "admin" || role === "editor";

const params = new URLSearchParams(window.location.search);
let justUploadedId = params.get("justUploaded");
if (justUploadedId) {
  window.history.replaceState({}, "", "/index.html");
}

// ---- view settings: remembered between visits (the folder is in the address, so Back works) ----
const PREFS_KEY = "vg_gallery_prefs";
const SORTS = {
  newest: tr("Newest first"),
  oldest: tr("Oldest first"),
  "name-asc": tr("Name A–Z"),
  "name-desc": tr("Name Z–A"),
  type: tr("Type"),
  status: tr("Status (problems first)"),
};
const VIEWS = { folders: tr("By folder"), flat: tr("Flat list"), "by-type": tr("By type") };
const LAYOUTS = { list: tr("List"), squares: tr("Squares") };
// Icons for the layout switch: rows (list) and bricks (squares).
const LAYOUT_ICONS = {
  list: `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M5.5 4h8M5.5 8h8M5.5 12h8"/><circle cx="2.4" cy="4" r="0.6" fill="currentColor"/><circle cx="2.4" cy="8" r="0.6" fill="currentColor"/><circle cx="2.4" cy="12" r="0.6" fill="currentColor"/></svg>`,
  squares: `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2" width="5" height="5" rx="0.8"/><rect x="9" y="2" width="5" height="5" rx="0.8"/><rect x="2" y="9" width="5" height="5" rx="0.8"/><rect x="9" y="9" width="5" height="5" rx="0.8"/></svg>`,
};
const TYPES = { all: tr("All types"), project: tr("Projects"), volume: tr("CT volumes"), mesh: tr("Meshes"), pointcloud: tr("Point clouds") };
const TYPE_ORDER = { project: 0, volume: 1, mesh: 2, pointcloud: 3 };
const TYPE_TITLES = { project: tr("Projects"), volume: tr("CT volumes"), mesh: tr("Meshes"), pointcloud: tr("Point clouds") };
const STATUS_ORDER = { failed: 0, processing: 1, uploaded: 2, ready: 3 };

function loadPrefs() {
  const defaults = { sort: "newest", view: "folders", type: "all", layout: "list" };
  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) || "{}");
    return {
      sort: saved.sort in SORTS ? saved.sort : defaults.sort,
      view: saved.view in VIEWS ? saved.view : defaults.view,
      type: saved.type in TYPES ? saved.type : defaults.type,
      layout: saved.layout in LAYOUTS ? saved.layout : defaults.layout,
    };
  } catch (_) { return defaults; }
}
const prefs = loadPrefs();

// Projects the person has unpacked in the gallery (their datasets are listed right under them): remembered.
const OPEN_KEY = "vg_gallery_unpacked";
const unpacked = (() => {
  try { return new Set(JSON.parse(localStorage.getItem(OPEN_KEY) || "[]")); } catch (_) { return new Set(); }
})();
const saveUnpacked = () => { try { localStorage.setItem(OPEN_KEY, JSON.stringify([...unpacked])); } catch (_) {} };
const savePrefs = () => { try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (_) {} };

const state = {
  assets: [],
  folders: [],
  idx: folderIndex([]),
  search: "",
  tags: new Set(), // lower-case tags that must all be present
  folder: params.get("folder") ? Number(params.get("folder")) : null,
};

const options = (map, current) =>
  Object.entries(map).map(([k, label]) => `<option value="${k}"${k === current ? " selected" : ""}>${escapeHtml(label)}</option>`).join("");

document.getElementById("shell").innerHTML = `
  ${renderShell("gallery", role, getUsername())}
  <main id="gallery-main">
    <div class="toolbar">
      <div>
        <h1>${tr("Gallery")}</h1>
        <p class="subtitle">${isDesktop() ? tr("The projects on this disk.") : tr("Your projects, and datasets shared with you individually.")}</p>
      </div>
      <button type="button" id="new-folder-btn" title="${tr("Folders are only yours: nobody else sees them")}">${tr("New folder")}</button>
    </div>
    ${pageHint("gallery", role, { desktop: isDesktop() })}
    <div class="gallery-controls" id="controls" hidden>
      <div class="ctl grow">
        <label for="search">${tr("Search")}</label>
        <input id="search" type="search" placeholder="${tr("Title, description, slug or tag")}" autocomplete="off" />
      </div>
      <div class="ctl">
        <label for="f-type">${tr("Type")}</label>
        <select id="f-type">${options(TYPES, prefs.type)}</select>
      </div>
      <div class="ctl">
        <label for="f-sort">${tr("Sort")}</label>
        <select id="f-sort">${options(SORTS, prefs.sort)}</select>
      </div>
      <div class="ctl">
        <label for="f-view">${tr("Group by")}</label>
        <select id="f-view">${options(VIEWS, prefs.view)}</select>
      </div>
      <div class="ctl">
        <label id="layout-label">${tr("Layout")}</label>
        <div class="layout-switch" role="radiogroup" aria-labelledby="layout-label">
          ${Object.entries(LAYOUT_ICONS).map(([key, icon]) => `
          <button type="button" role="radio" data-layout="${key}" aria-checked="${key === prefs.layout}" title="${LAYOUTS[key]}" aria-label="${LAYOUTS[key]}">${icon}</button>`).join("")}
        </div>
      </div>
      <span class="gallery-count" id="count"></span>
    </div>
    <div class="tag-bar" id="tag-bar"></div>
    <div id="list"></div>
  </main>
`;
wireLogout();

// Old links ending in #help: the help is a page of its own now.
if (window.location.hash === "#help") window.location.replace("/help.html");

// ---------------------------------------------------------------- one row per asset / folder

function statusBadge(v) {
  if (v.status === "processing") {
    return `<span class="status-badge processing"><span class="mini-spinner"></span>${tr("processing")}</span>`;
  }
  if (v.status === "uploaded") {
    return `<span class="status-badge" title="${tr("The upload was not completed")}">${tr("incomplete upload")}</span>`;
  }
  if (v.status === "failed") {
    return `<span class="status-badge failed">${tr("failed")}</span>`;
  }
  if (v.derived_from_id) {
    return `<span class="status-badge" title="${escapeHtml(tr("Made from {x} with {join}", { x: v.derived_from_title ? `\u201c${v.derived_from_title}\u201d` : tr("another volume"), join: (v.derived_filters || []).join(", ") }))}">${tr("filtered copy")}</span>`;
  }
  return "";
}

function latestLogLine(v) {
  if (v.status === "ready" || !v.status_log || v.status_log.length === 0) return "";
  const last = v.status_log[v.status_log.length - 1];
  const message = last.replace(/^\d{2}:\d{2}:\d{2}\s+/, "");
  const cls = v.status === "failed" ? "failed" : "";
  return `<div class="log-line ${cls}">${escapeHtml(message)}</div>`;
}

function getSwatchText(assetType) {
  if (assetType === "project") return "PRJ";
  if (assetType === "mesh") return "MSH";
  if (assetType === "pointcloud") return "PTS";
  return "CT"; // default/volume
}

// What an item opens: a project its page, a dataset its viewer.
const isViewable = (v) => v.asset_type === "project" || v.status === "ready";
const hrefOf = (v) => (v.asset_type === "project" ? `/project.html?id=${v.id}` : `/viewers/${v.asset_type}.html?id=${v.id}`);

// blob: URLs of the thumbnails fetched so far, so the list's periodic re-render
// (while something is processing) does not fetch them all again.
const thumbCache = new Map();

const KIND_NAME = { volume: tr("CT volume"), mesh: tr("mesh"), pointcloud: tr("point cloud") };

// Unpacking a project shows its datasets: in the list as rows right under it (the chevron at the left of the row opens
// and closes them), in the squares as small squares inside the project's own card. No words: the icon says it.
const CHEVRON = `<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5"/></svg>`;
const GRID_OPEN = `<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2" width="5" height="5" rx="0.8"/><rect x="9" y="2" width="5" height="5" rx="0.8"/><rect x="2" y="9" width="5" height="5" rx="0.8"/><rect x="9" y="9" width="5" height="5" rx="0.8"/></svg>`;
const GRID_CLOSE = `<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="2.5" width="11" height="11" rx="1.2"/><path d="M6 6l4 4M10 6l-4 4"/></svg>`;

const hasDatasets = (v) => v.asset_type === "project" && (v.datasets || []).length > 0;
const isUnpacked = (v) => hasDatasets(v) && unpacked.has(v.id);
const toggleLabel = (v) => (isUnpacked(v)
  ? tn(v.datasets.length, "Hide the {n} dataset of this project", "Hide the {n} datasets of this project")
  : tn(v.datasets.length, "Show the {n} dataset of this project", "Show the {n} datasets of this project"));

/** The chevron at the left of a list row (an empty slot of the same width for everything else, so rows line up). */
function rowToggle(v) {
  if (!hasDatasets(v)) return `<span class="unpack-toggle spacer" aria-hidden="true"></span>`;
  const open = isUnpacked(v);
  return `<button type="button" class="unpack-toggle${open ? " open" : ""}" data-unpack="${v.id}" aria-expanded="${open}" title="${toggleLabel(v)}" aria-label="${toggleLabel(v)}">${CHEVRON}</button>`;
}

/** The toggle at the bottom right of a project's card. */
function cardToggle(v) {
  if (!hasDatasets(v)) return "";
  const open = isUnpacked(v);
  return `<button type="button" class="card-toggle${open ? " open" : ""}" data-unpack="${v.id}" aria-expanded="${open}" title="${toggleLabel(v)}" aria-label="${toggleLabel(v)}">${open ? GRID_CLOSE : GRID_OPEN}</button>`;
}

const datasetTip = (d) => [d.title, KIND_NAME[d.type] || d.type, d.status !== "ready" ? d.status : ""].filter(Boolean).join(" \u00b7 ");

/** The datasets of an unpacked project as rows under its list row: each a link straight to its viewer. */
function renderChildren(v) {
  if (prefs.layout === "squares" || !isUnpacked(v)) return "";
  return `<div class="project-children" data-children-of="${v.id}">${v.datasets.map((d) => {
    const ready = d.status === "ready";
    const key = `${d.type}:${d.id}`;
    const cached = thumbCache.get(key);
    return `<${ready ? "a" : "div"} class="child-row${ready ? "" : " not-ready"}"${ready ? ` href="/viewers/${d.type}.html?id=${d.id}" draggable="false"` : ""}>
      <span class="child-thumb" ${d.has_thumbnail ? `data-thumb="${key}"` : ""}>${cached ? `<img src="${cached}" alt="" />` : getSwatchText(d.type)}</span>
      <span class="child-title">${escapeHtml(d.title)}</span>
      <span class="dim child-kind">${KIND_NAME[d.type] || d.type}</span>
      ${statusBadge(d)}
    </${ready ? "a" : "div"}>`;
  }).join("")}</div>`;
}

/** The datasets of an unpacked project as small squares inside its card. */
function renderMiniSquares(v) {
  const n = v.datasets.length;
  // as few columns as let all of them fit in the card without scrolling (the area is a little wider than tall)
  const cols = n <= 2 ? 2 : n <= 6 ? 3 : n <= 12 ? 4 : n <= 15 ? 5 : 6;
  return `<div class="card-children cols-${cols}" data-children-of="${v.id}">${v.datasets.map((d) => {
    const ready = d.status === "ready";
    const key = `${d.type}:${d.id}`;
    const cached = thumbCache.get(key);
    const tag = ready ? "a" : "div";
    return `<${tag} class="mini${ready ? "" : " not-ready"}${d.has_thumbnail ? " with-thumb" : ""}"${ready ? ` href="/viewers/${d.type}.html?id=${d.id}" draggable="false"` : ""} title="${escapeHtml(datasetTip(d))}">
      <span class="mini-thumb" ${d.has_thumbnail ? `data-thumb="${key}"` : ""}>${cached ? `<img src="${cached}" alt="" />` : getSwatchText(d.type)}</span>
      <span class="mini-title">${escapeHtml(d.title)}</span>
      ${d.status === "processing" ? `<span class="mini-state"><span class="mini-spinner"></span></span>` : d.status === "failed" ? `<span class="mini-state failed">!</span>` : ""}
    </${tag}>`;
  }).join("")}</div>`;
}

// A TIFF stack is offered here only for a volume shared on its own: a volume of a project the person can see gets
// it in the project's list of datasets (project.html).
const tiffOk = (v) => v.asset_type === "volume" && v.status === "ready" && v.project_id == null;

/** The "\u22ef" menu of a row or card: the less common actions, so that the row itself keeps one button. */
function rowMenu(v) {
  const items = [];
  if (tiffOk(v)) {
    items.push(`<button type="button" role="menuitem" data-tiff="${v.id}" title="${tr("Download all slices as TIFF files in a ZIP (choose the resolution)")}">${tr("Download TIFF stack…")}</button>`);
  }
  if (!items.length) return "";
  return `<div class="row-menu">
    <button type="button" class="row-menu-btn" aria-haspopup="menu" aria-expanded="false" aria-label="${tr("More actions")}" title="${tr("More actions")}">⋯</button>
    <div class="row-menu-list" role="menu" hidden>${items.join("")}</div>
  </div>`;
}

let rowMenuWired = false;
function closeRowMenus(except = null) {
  document.querySelectorAll(".row-menu-list:not([hidden])").forEach((list) => {
    if (list === except) return;
    list.hidden = true;
    list.parentElement.querySelector(".row-menu-btn")?.setAttribute("aria-expanded", "false");
  });
}

function renderRow(v, { showPath = false } = {}) {
  const viewable = isViewable(v);
  const swatch = getSwatchText(v.asset_type);
  const extraMeta = v.asset_type === "project"
    ? ` \u00b7 ${tn(v.dataset_count, "{n} dataset", "{n} datasets")}`
    : ((v.asset_type === "volume" && v.has_mesh) ? tr(" · mesh available") : "") + tr(" · shared dataset");
  const path = showPath && v.folder_id != null ? state.idx.pathOf(v.folder_id) : "";
  const cached = thumbCache.get(`${v.asset_type}:${v.id}`);
  return `
    <div class="asset-row${viewable ? " openable" : ""}" data-asset-row="${v.id}" data-kind="${v.asset_type}" draggable="true">
      ${rowToggle(v)}
      <div class="swatch" ${v.has_thumbnail ? `data-thumb="${v.asset_type}:${v.id}"` : ""}>${
        cached ? `<img src="${cached}" alt="" />` : swatch
      }</div>
      <div class="meta">
        <div class="title">
          ${
            viewable
              ? `<a href="${hrefOf(v)}">${escapeHtml(v.title)}</a>`
              : `<span class="disabled">${escapeHtml(v.title)}</span>`
          }
          ${statusBadge(v)}
        </div>
        <div class="slug">${escapeHtml(v.slug)}${extraMeta}</div>
        ${v.description ? `<div class="desc">${escapeHtml(v.description)}</div>` : ""}
        ${path ? `<div class="where">${tr("in {path}", { path: escapeHtml(path) })}</div>` : ""}
        ${(v.tags || []).length
          ? `<div class="tags">${v.tags.map((t) => `<button type="button" class="tag-chip${state.tags.has(t.toLowerCase()) ? " active" : ""}" data-tag="${escapeHtml(t)}">${escapeHtml(t)}</button>`).join("")}</div>`
          : ""}
        ${latestLogLine(v)}
      </div>
      <div class="actions">
        ${isEditor ? `<button data-manage="${v.id}" data-kind="${v.asset_type}" title="${tr("Title, description, tags, folder, thumbnail, sharing and deletion")}">${tr("Manage")}</button>` : ""}
        ${rowMenu(v)}
      </div>
    </div>`;
}

// The squares layout: a card per item, filling the width of the page. The same data attributes as a row, so
// dragging into folders, editing and the highlight of a fresh upload work the same way.
function renderCard(v, { showPath = false } = {}) {
  const viewable = isViewable(v);
  const cached = thumbCache.get(`${v.asset_type}:${v.id}`);
  const path = showPath && v.folder_id != null ? state.idx.pathOf(v.folder_id) : "";
  const kind = { project: tr("project"), volume: tr("CT volume"), mesh: tr("mesh"), pointcloud: tr("point cloud") }[v.asset_type] || v.asset_type;
  const tip = [v.title, v.description, path ? tr("in {path}", { path }) : "", (v.tags || []).join(", ")].filter(Boolean).join("\n");
  const open = isUnpacked(v); // the card holds its datasets as small squares instead of its picture
  const cls = ["asset-card", open ? "unpacked" : v.has_thumbnail ? "with-thumb" : "", hasDatasets(v) ? "has-toggle" : ""].filter(Boolean).join(" ");
  return `
    <div class="${cls}" data-asset-row="${v.id}" data-kind="${v.asset_type}" draggable="true" title="${escapeHtml(tip)}">
      ${open ? renderMiniSquares(v) : `<div class="card-thumb" ${v.has_thumbnail ? `data-thumb="${v.asset_type}:${v.id}"` : ""}>${
        cached ? `<img src="${cached}" alt="" />` : getSwatchText(v.asset_type)
      }</div>`}
      ${statusBadge(v) && !open ? `<div class="card-badges">${statusBadge(v)}</div>` : ""}
      <div class="card-actions">
        ${isEditor ? `<button type="button" data-manage="${v.id}" data-kind="${v.asset_type}" title="${tr("Title, description, tags, folder, thumbnail, sharing and deletion")}">${tr("Manage")}</button>` : ""}
        ${rowMenu(v)}
      </div>
      <div class="card-info">
        <div class="card-title">${
          viewable
            ? `<a class="card-link" href="${hrefOf(v)}">${escapeHtml(v.title)}</a>`
            : `<span class="disabled">${escapeHtml(v.title)}</span>`
        }</div>
        <div class="card-sub">${escapeHtml(kind)}${v.asset_type === "project" ? ` \u00b7 ${v.dataset_count}` : ""}${v.asset_type === "volume" && v.has_mesh ? " \u00b7 mesh" : ""}</div>
        ${latestLogLine(v)}
      </div>
      ${cardToggle(v)}
    </div>`;
}

// A folder card shows up to four of the datasets inside it (the folder and everything below it, after the
// filters), preferring ones that have a thumbnail. `preview` = those assets.
function renderFolderCard(f, count, preview = []) {
  const cells = [0, 1, 2, 3].map((i) => {
    const v = preview[i];
    if (!v) return `<div class="ft-cell empty"></div>`;
    const cached = thumbCache.get(`${v.asset_type}:${v.id}`);
    return `<div class="ft-cell" ${v.has_thumbnail ? `data-thumb="${v.asset_type}:${v.id}"` : ""}>${
      cached ? `<img src="${cached}" alt="" />` : getSwatchText(v.asset_type)
    }</div>`;
  }).join("");
  return `
    <div class="folder-card${preview.length ? "" : " is-empty"}" data-folder-row="${f.id}" draggable="true">
      <div class="folder-body" aria-hidden="true">
        <div class="folder-tab"></div>
        <div class="folder-tiles">${cells}</div>
      </div>
      <div class="card-actions"><button type="button" data-edit-folder="${f.id}">${tr("Edit")}</button></div>
      <div class="card-info">
        <div class="card-title"><a class="card-link" href="${folderHref(f.id)}" data-open-folder="${f.id}">${escapeHtml(f.name)}</a></div>
        <div class="card-sub">${tn(count, "{n} item", "{n} items")}</div>
      </div>
    </div>`;
}

// `count` = items in the folder and below it (after the type / search filters)
function renderFolderRow(f, count) {
  return `
    <div class="folder-row" data-folder-row="${f.id}" draggable="true">
      <span class="unpack-toggle spacer" aria-hidden="true"></span>
      <div class="swatch" aria-hidden="true">📁</div>
      <div class="meta">
        <div class="title"><a href="${folderHref(f.id)}" data-open-folder="${f.id}">${escapeHtml(f.name)}</a></div>
        <div class="slug">${tn(count, "{n} item", "{n} items")}</div>
      </div>
      <div class="actions"><button data-edit-folder="${f.id}">${tr("Edit")}</button></div>
    </div>`;
}

const folderHref = (id) => (id == null ? "/index.html" : `/index.html?folder=${id}`);

// ----------------------------------------------------------------------- filter, sort, render

function sortAssets(list) {
  const byName = (a, b) => compareNames(a.title, b.title) || a.id - b.id;
  const byDate = (a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0);
  const cmp = {
    newest: (a, b) => -byDate(a, b) || byName(a, b),
    oldest: (a, b) => byDate(a, b) || byName(a, b),
    "name-asc": byName,
    "name-desc": (a, b) => -byName(a, b),
    type: (a, b) => TYPE_ORDER[a.asset_type] - TYPE_ORDER[b.asset_type] || byName(a, b),
    status: (a, b) => (STATUS_ORDER[a.status] ?? 9) - (STATUS_ORDER[b.status] ?? 9) || byName(a, b),
  }[prefs.sort];
  return [...list].sort(cmp);
}

function matchesSearch(a) {
  const q = state.search.trim().toLowerCase();
  if (!q) return true;
  const hay = [a.title, a.description, a.slug, ...(a.tags || []), ...(a.datasets || []).map((d) => d.title), state.idx.pathOf(a.folder_id)].join("\n").toLowerCase();
  return q.split(/\s+/).every((word) => hay.includes(word));
}

function matchesTags(a) {
  if (!state.tags.size) return true;
  const have = new Set((a.tags || []).map((t) => t.toLowerCase()));
  return [...state.tags].every((t) => have.has(t));
}

const typeOk = (a) => prefs.type === "all" || a.asset_type === prefs.type;

function renderTagBar() {
  const counts = new Map(); // lower-case tag -> [label, count]
  for (const a of state.assets) {
    if (!typeOk(a)) continue;
    for (const t of a.tags || []) {
      const k = t.toLowerCase();
      counts.set(k, [counts.get(k)?.[0] ?? t, (counts.get(k)?.[1] ?? 0) + 1]);
    }
  }
  for (const k of [...state.tags]) if (!counts.has(k)) state.tags.delete(k); // its last item was removed
  const bar = document.getElementById("tag-bar");
  const chips = [...counts.entries()].sort((a, b) => compareNames(a[1][0], b[1][0]));
  bar.innerHTML = chips.length
    ? `<span class="dim" style="font-size:0.8em">${tr("Tags:")}</span>` +
      chips.map(([k, [label, n]]) =>
        `<button type="button" class="tag-chip${state.tags.has(k) ? " active" : ""}" data-tag="${escapeHtml(label)}">${escapeHtml(label)} <span class="n">${n}</span></button>`).join("") +
      (state.tags.size ? `<button type="button" class="tag-chip" data-clear-tags>${tr("clear")}</button>` : "")
    : "";
}

function renderCrumbs() {
  const chain = state.idx.chain(state.folder);
  const parts = [`<a href="${folderHref(null)}" data-open-folder="" data-drop-folder="">${tr("Gallery")}</a>`];
  chain.forEach((f, i) => {
    parts.push(`<span class="sep">/</span>`);
    parts.push(i === chain.length - 1
      ? `<span class="here" data-drop-folder="${f.id}">${escapeHtml(f.name)}</span>`
      : `<a href="${folderHref(f.id)}" data-open-folder="${f.id}" data-drop-folder="${f.id}">${escapeHtml(f.name)}</a>`);
  });
  return `<nav class="crumbs" aria-label="${tr("Folder")}">${parts.join("")}</nav>`;
}

function render() {
  const listEl = document.getElementById("list");
  const controls = document.getElementById("controls");
  controls.hidden = state.assets.length === 0;
  renderTagBar();

  if (state.assets.length === 0) {
    listEl.className = "";
    document.getElementById("count").textContent = "";
    listEl.innerHTML = `<div class="empty-state">
      ${isDesktop() ? tr("No projects on this disk yet.") : tr("No projects yet.")}${role !== "reader" ? tr(" Use “Upload” to start one.") : isDesktop() ? "" : tr(" Ask an editor to grant you access.")}
    </div>`;
    return;
  }

  // A folder that no longer exists (deleted, or not visible to this user) shows the top level.
  if (state.folder != null && !state.idx.byId.has(state.folder)) state.folder = null;

  const searching = state.search.trim() !== "" || state.tags.size > 0;
  const filtered = state.assets.filter((a) => typeOk(a) && matchesSearch(a) && matchesTags(a));
  document.getElementById("count").textContent =
    tn(state.assets.length, "{shown} of {n} item", "{shown} of {n} items", { shown: filtered.length });

  const squares = prefs.layout === "squares";
  const item = squares ? renderCard : renderRow;
  const folderItem = squares ? renderFolderCard : renderFolderRow;
  listEl.className = squares ? "gallery-grid" : "";

  let html = "";
  if (prefs.view === "folders" && !searching) {
    const inFolder = (a) => (a.folder_id ?? null) === state.folder;
    const here = sortAssets(filtered.filter(inFolder));
    const subfolders = state.idx.kids.get(state.folder) || [];
    const inside = (f) => { const ids = state.idx.subtree(f.id); return filtered.filter((a) => ids.has(a.folder_id)); };
    const previewOf = (list) => {
      const sorted = sortAssets(list);
      return [...sorted.filter((a) => a.has_thumbnail), ...sorted.filter((a) => !a.has_thumbnail)].slice(0, 4);
    };
    html += renderCrumbs();
    html += subfolders.map((f) => { const list = inside(f); return folderItem(f, list.length, squares ? previewOf(list) : undefined); }).join("");
    html += here.map((a) => item(a) + renderChildren(a)).join("");
    if (!subfolders.length && !here.length) {
      html += `<div class="empty-state">${state.folder == null ? tr("Nothing here.") : tr("This folder is empty.")}${
        state.folder != null ? tr(" Drag items onto the folder in the path above (or onto a folder in the list) to put them here.") : ""}</div>`;
    }
  } else if (prefs.view === "by-type" && !searching) {
    for (const kind of Object.keys(TYPE_TITLES)) {
      const group = sortAssets(filtered.filter((a) => a.asset_type === kind));
      if (!group.length) continue;
      html += `<div class="group-head">${TYPE_TITLES[kind]} (${group.length})</div>` + group.map((a) => item(a, { showPath: true }) + renderChildren(a)).join("");
    }
  } else {
    // Flat list; this is also what a search or tag filter shows, across all folders.
    html += searching && prefs.view === "folders"
      ? `<p class="dim" style="font-size:0.85em;margin-top:0">${tr("Showing matches from every folder.")}</p>` : "";
    html += sortAssets(filtered).map((a) => item(a, { showPath: true }) + renderChildren(a)).join("");
  }
  if (!filtered.length && searching) {
    html += `<div class="empty-state">${tr("No items match.")}</div>`;
  } else if (!filtered.length && !html.includes("empty-state")) {
    html += `<div class="empty-state">${tr("Nothing to show for this filter.")}</div>`;
  }
  listEl.innerHTML = html;
  wireList(listEl);
  loadThumbnails(listEl);
  highlightJustUploaded(listEl);
}

function loadThumbnails(listEl) {
  listEl.querySelectorAll("[data-thumb]").forEach(async (el) => {
    const key = el.dataset.thumb;
    if (thumbCache.has(key) || el.querySelector("img")) return;
    const [kind, id] = key.split(":");
    const url = await api.thumbnailUrl(kind, id);
    if (!url) return;
    thumbCache.set(key, url);
    const img = document.createElement("img");
    img.src = url;
    img.alt = "";
    el.replaceChildren(img);
  });
}

function highlightJustUploaded(listEl) {
  if (!justUploadedId) return;
  const matchingRows = Array.from(listEl.querySelectorAll(`[data-asset-row="${justUploadedId}"]`));
  const row = matchingRows.find((r) => r.querySelector(".processing")) || matchingRows[0];
  if (row) {
    row.classList.add("just-uploaded");
    row.scrollIntoView({ behavior: "smooth", block: "center" });
    justUploadedId = null;
  }
}

// ------------------------------------------------------------------------------- interactions

function openFolder(id) {
  state.folder = id;
  window.history.pushState({}, "", folderHref(id));
  render();
}
window.addEventListener("popstate", () => {
  const f = new URLSearchParams(window.location.search).get("folder");
  state.folder = f ? Number(f) : null;
  render();
});

function toggleTag(label) {
  const k = label.toLowerCase();
  if (state.tags.has(k)) state.tags.delete(k); else state.tags.add(k);
  render();
}

async function moveAsset(kind, id, folderId) {
  try {
    await api.moveItem(kind, id, folderId);
  } catch (err) {
    alert(err.message);
  }
  load();
}

async function moveFolder(id, parentId) {
  if (id === parentId) return;
  try {
    await api.updateFolder(id, { parent_id: parentId });
  } catch (err) {
    alert(err.message);
  }
  load();
}

let drag = null; // { type: "asset" | "folder", kind?, id }

function wireList(listEl) {
  listEl.querySelectorAll("[data-manage]").forEach((btn) => {
    btn.addEventListener("click", () => {
      window.location.href = `/manage.html?id=${btn.dataset.manage}&kind=${btn.dataset.kind}`;
    });
  });
  listEl.querySelectorAll("[data-unpack]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = Number(btn.dataset.unpack);
      if (unpacked.has(id)) unpacked.delete(id); else unpacked.add(id);
      saveUnpacked();
      render();
    });
  });
  listEl.querySelectorAll("[data-tiff]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const item = state.assets.find((a) => a.asset_type === "volume" && a.id === Number(btn.dataset.tiff));
      if (item) openTiffExportDialog(item);
    });
  });
  listEl.querySelectorAll(".row-menu-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const list = btn.nextElementSibling;
      closeRowMenus(list);
      list.hidden = !list.hidden;
      btn.setAttribute("aria-expanded", String(!list.hidden));
    });
  });
  listEl.querySelectorAll(".row-menu-list button").forEach((btn) => btn.addEventListener("click", () => closeRowMenus()));
  if (!rowMenuWired) {
    rowMenuWired = true;
    document.addEventListener("click", () => closeRowMenus());
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeRowMenus(); });
  }
  listEl.querySelectorAll("[data-edit-folder]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const folder = state.idx.byId.get(Number(btn.dataset.editFolder));
      if (folder) openFolderDialog({ api, folder, idx: state.idx, onSaved: load });
    });
  });
  listEl.querySelectorAll("[data-open-folder]").forEach((a) => {
    a.addEventListener("click", (e) => {
      if (e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return; // let "open in new tab" work
      e.preventDefault();
      openFolder(a.dataset.openFolder === "" ? null : Number(a.dataset.openFolder));
    });
  });
  listEl.querySelectorAll("[data-tag]").forEach((chip) => chip.addEventListener("click", () => toggleTag(chip.dataset.tag)));
  listEl.querySelectorAll(".asset-row .desc").forEach((el) => {
    const row = el.closest(".asset-row");
    const item = state.assets.find((a) => a.asset_type === row.dataset.kind && a.id === Number(row.dataset.assetRow));
    if (item) makeDescriptionExpandable(el, { title: item.title, text: item.description });
  });

  // Everybody organises their own folders: drag an item (or a folder) onto a folder row, or onto a folder in the path above the list.
  listEl.querySelectorAll("[data-asset-row]").forEach((row) => {
    row.addEventListener("dragstart", (e) => {
      drag = { type: "asset", kind: row.dataset.kind, id: Number(row.dataset.assetRow) };
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", row.dataset.assetRow);
      row.classList.add("dragging");
    });
    row.addEventListener("dragend", () => { drag = null; row.classList.remove("dragging"); });
  });
  listEl.querySelectorAll("[data-folder-row]").forEach((row) => {
    row.addEventListener("dragstart", (e) => {
      drag = { type: "folder", id: Number(row.dataset.folderRow) };
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", row.dataset.folderRow);
      row.classList.add("dragging");
    });
    row.addEventListener("dragend", () => { drag = null; row.classList.remove("dragging"); });
  });
  const targets = [
    ...[...listEl.querySelectorAll("[data-folder-row]")].map((el) => [el, Number(el.dataset.folderRow)]),
    ...[...listEl.querySelectorAll("[data-drop-folder]")].map((el) => [el, el.dataset.dropFolder === "" ? null : Number(el.dataset.dropFolder)]),
  ];
  for (const [el, folderId] of targets) {
    el.addEventListener("dragover", (e) => {
      if (!drag || (drag.type === "folder" && drag.id === folderId)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      el.classList.add("drop-target");
    });
    el.addEventListener("dragleave", () => el.classList.remove("drop-target"));
    el.addEventListener("drop", (e) => {
      e.preventDefault();
      el.classList.remove("drop-target");
      if (!drag) return;
      const d = drag;
      drag = null;
      if (d.type === "asset") moveAsset(d.kind, d.id, folderId); else moveFolder(d.id, folderId);
    });
  }
}

// The list layout: a click anywhere on a row opens it (a project its page, a dataset its viewer, a folder its
// contents), as the title link would. Buttons, links, tags and the description keep their own clicks, selecting text
// opens nothing, and Ctrl / Cmd / Shift or the middle button opens it in a new tab.
function rowTarget(e) {
  if (prefs.layout !== "list") return null;
  if (e.target.closest("a, button, input, select, textarea, label, .desc-expandable, [data-tag]")) return null;
  if (window.getSelection()?.toString()) return null;
  const row = e.target.closest(".asset-row, .folder-row");
  if (!row) return null;
  if (row.dataset.folderRow) return { folder: Number(row.dataset.folderRow) };
  const item = state.assets.find((a) => a.asset_type === row.dataset.kind && a.id === Number(row.dataset.assetRow));
  return item && isViewable(item) ? { href: hrefOf(item) } : null;
}
const listRoot = document.getElementById("list");
listRoot.addEventListener("click", (e) => {
  if (e.button !== 0) return;
  const t = rowTarget(e);
  if (!t) return;
  const newTab = e.ctrlKey || e.metaKey || e.shiftKey;
  if (t.folder != null) {
    if (newTab) window.open(folderHref(t.folder), "_blank", "noopener"); else openFolder(t.folder);
  } else if (newTab) window.open(t.href, "_blank", "noopener");
  else window.location.href = t.href;
});
listRoot.addEventListener("auxclick", (e) => {
  if (e.button !== 1) return;
  const t = rowTarget(e);
  if (!t) return;
  e.preventDefault();
  window.open(t.folder != null ? folderHref(t.folder) : t.href, "_blank", "noopener");
});

document.getElementById("search").addEventListener("input", (e) => { state.search = e.target.value; render(); });
for (const [id, key] of [["f-type", "type"], ["f-sort", "sort"], ["f-view", "view"]]) {
  document.getElementById(id).addEventListener("change", (e) => { prefs[key] = e.target.value; savePrefs(); render(); });
}
document.querySelector(".layout-switch").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-layout]");
  if (!btn || btn.dataset.layout === prefs.layout) return;
  prefs.layout = btn.dataset.layout;
  savePrefs();
  document.querySelectorAll(".layout-switch [data-layout]").forEach((b) =>
    b.setAttribute("aria-checked", String(b.dataset.layout === prefs.layout)));
  render();
});
document.getElementById("tag-bar").addEventListener("click", (e) => {
  const chip = e.target.closest("[data-tag], [data-clear-tags]");
  if (!chip) return;
  if (chip.hasAttribute("data-clear-tags")) { state.tags.clear(); render(); } else toggleTag(chip.dataset.tag);
});
document.getElementById("new-folder-btn")?.addEventListener("click", () => {
  openFolderDialog({ api, parentId: prefs.view === "folders" ? state.folder : null, idx: state.idx, onSaved: load });
});

// ------------------------------------------------------------------------------------- loading

let pollTimer = null;

async function load({ isPoll = false } = {}) {
  const listEl = document.getElementById("list");
  try {
    const [projects, volumes, meshes, pointclouds, folders, filed] = await Promise.all([
      api.listProjects(),
      api.listVolumes(),
      api.listMeshes(),
      api.listPointClouds(),
      api.listFolders().catch(() => []), // the gallery still works without folders
      api.listFolderItems().catch(() => []),
    ]);

    projects.forEach((p) => {
      p.asset_type = "project";
      p.status = (p.datasets || []).some((d) => d.status === "processing") ? tr("processing") : "ready";
    });
    volumes.forEach((v) => (v.asset_type = "volume"));
    meshes.forEach((m) => (m.asset_type = "mesh"));
    pointclouds.forEach((p) => (p.asset_type = "pointcloud"));

    // A dataset of a project the person can see is shown inside that project (project_id is only sent when they can
    // see it): the gallery lists the projects, and the datasets that were shared on their own.
    const loose = [...volumes, ...meshes, ...pointclouds].filter((d) => d.project_id == null);
    state.assets = [...projects, ...loose];
    // Where the person filed each item in their own folders.
    const where = new Map(filed.map((f) => [`${f.item_type}:${f.item_id}`, f.folder_id]));
    state.assets.forEach((a) => (a.folder_id = where.get(`${a.asset_type}:${a.id}`) ?? null));
    state.folders = folders;
    state.idx = folderIndex(folders);
  } catch (err) {
    if (!isPoll) listEl.innerHTML = `<div class="error-box">${escapeHtml(err.message)}</div>`;
    return;
  }

  render();

  const stillProcessing = state.assets.some((v) => v.status === "processing");
  clearTimeout(pollTimer);
  if (stillProcessing) {
    pollTimer = setTimeout(() => load({ isPoll: true }), 1500);
  }
}

load();
