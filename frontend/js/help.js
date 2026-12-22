// The gallery's help. One source of truth, used in three places:
//   * the Help page (/help.html, "Help" in the side menu): every topic that applies to the user's role;
//   * short notes at the top of the other pages, each describing its part in a sentence or two and
//     linking to the matching topic on the Help page (pageHint);
//   * a floating, non-modal panel in the viewers (toggleHelpPanel): it shows the viewer's topic, can
//     be moved and resized, and does not block the viewer.
// The content depends on the signed-in user's role: readers get the viewing basics, editors also see
// uploading and managing, admins also see user management. Rendering-engine credits are shown to everyone.
// The desktop edition (one local admin, this computer only) leaves out users, sharing, share links and the account.

import { currentLanguage, tm, tr } from "./i18n.js";

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

const ext = (url, label) => `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`;

// Add or change an engine here; what it is for is in locales/help/ (ENGINE_TEXTS). `refs` are links, `papers` are plain citations.
const ENGINES = [
  {
    id: "kiln",
    name: "kiln-render",
    refs: [
      ["https://github.com/MPanknin/kiln-render", "kiln-render on GitHub (M. Panknin)"],
      ["https://dev.to/mpanknin/kiln-webgpu-native-out-of-core-volume-rendering-for-multi-gb-datasets-2alb", "Kiln: WebGPU-Native Out-of-Core Volume Rendering for Multi-GB Datasets"],
      ["https://github.com/MPanknin/kiln-render", "kiln-render sharded binary format"],
    ],
    papers: [],
  },
  {
    id: "3dhop",
    name: "3DHOP and Nexus",
    refs: [
      ["https://github.com/cnr-isti-vclab/3DHOP", "3DHOP on GitHub (Visual Computing Lab, CNR-ISTI)"],
      ["https://github.com/cnr-isti-vclab/nexus", "Nexus on GitHub (Visual Computing Lab, CNR-ISTI)"],
    ],
    papers: [
      "Potenziani, M., Callieri, M., Dellepiane, M., Corsini, M., Ponchio, F., Scopigno, R. (2015). 3DHOP: 3D Heritage Online Presenter. Computers & Graphics 52, 129\u2013141.",
      "Ponchio, F., Dellepiane, M. (2016). Multiresolution and fast decompression for optimal web-based rendering. Graphical Models 88.",
    ],
  },
  {
    id: "potree",
    name: "Potree and PotreeConverter",
    refs: [
      ["https://github.com/potree/potree", "Potree on GitHub"],
      ["https://github.com/potree/PotreeConverter", "PotreeConverter on GitHub"],
    ],
    papers: [
      "Sch\u00fctz, M. (2016). Potree: Rendering Large Point Clouds in Web Browsers. Master\u2019s thesis, TU Wien.",
      "Sch\u00fctz, M., Ohrhallinger, S., Wimmer, M. (2020). Fast Out-of-Core Octree Generation for Massive Point Clouds. Computer Graphics Forum 39(7).",
    ],
  },
];

// The topics themselves are in locales/help/, one file per language, loaded when help is opened.
const TEXTS = {
  en: () => import(/* webpackChunkName: "help-en" */ "../locales/help/en.js"),
  cs: () => import(/* webpackChunkName: "help-cs" */ "../locales/help/cs.js"),
  de: () => import(/* webpackChunkName: "help-de" */ "../locales/help/de.js"),
};

/** The help texts in the language of the interface, or in English when there are none in it. */
export async function helpTexts(code = currentLanguage()) {
  try {
    return await (TEXTS[code] ?? TEXTS.en)();
  } catch (err) {
    if (code === "en") throw err;
    console.warn("[help] the texts could not be loaded, showing them in English:", err);
    return TEXTS.en();
  }
}

/** What the texts need to know: the user, the edition and the parts that are the same in every language. */
function textContext(ctx, texts) {
  const { role, branding, desktop } = ctx;
  return {
    role, desktop,
    roleName: esc(tm(role)),
    about: (branding.about || "").split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean).map((p) => `<p>${esc(p)}</p>`).join(""),
    who: esc(branding.organization || branding.app_name),
    contacts: ctx.contactItems.join(""),
    engineList: ENGINES.map((e) => `
    <div class="help-engine">
      <h4>${esc(e.name)} <span class="used-for">\u2013 ${esc(texts.ENGINE_TEXTS[e.id].usedFor)}</span></h4>
      <p>${esc(texts.ENGINE_TEXTS[e.id].text)}</p>
      <ul class="help-refs">${e.refs.map(([url, label]) => `<li>${ext(url, label)}</li>`).join("")}</ul>
      ${e.papers.length ? `<p class="used-for">${texts.REFERENCES}</p><ul class="help-refs">${e.papers.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>` : ""}
    </div>`).join(""),
  };
}

const bodyOf = (topic, ctx, texts) => texts[topic.text ?? topic.id](textContext(ctx, texts));

// ------------------------------------------------------------------------------------------ topics

const isEditor = (role) => role === "editor" || role === "admin";

// id = the anchor on the Help page (/help.html#id) and the function of locales/help/<language>.js that writes the topic (or
// `text`). `when` decides who sees the topic.
const TOPICS = [
  { id: "overview", title: tr("How the gallery works") },
  { id: "volume", title: tr("Viewing a CT volume") },
  { id: "mesh", title: tr("Viewing a mesh") },
  { id: "pointcloud", title: tr("Viewing a point cloud") },
  { id: "reports", title: tr("Reports and attachments") },
  { id: "processing", title: tr("Queue: background work") },
  { id: "uploading", title: tr("Uploading items"), when: isEditor },
  { id: "organising", title: tr("Organising the gallery"), when: isEditor },
  { id: "managing", title: tr("Managing items and access"), when: (role, c) => isEditor(role) && !c.desktop },
  { id: "managing", title: tr("Managing items"), when: (role, c) => isEditor(role) && c.desktop },
  { id: "users", title: tr("Managing users"), when: (role, c) => role === "admin" && !c.desktop },
  { id: "account", title: tr("Your account"), when: (role, c) => !c.desktop },
  { id: "account", title: tr("The side menu"), text: "sideMenu", when: (role, c) => c.desktop },
  { id: "requirements", title: tr("Browser requirements and troubleshooting") },
  { id: "engines", title: tr("Rendering engines and references") },
  { id: "contact", title: tr("Contact"), when: (role, c) => c.contactItems.length > 0 },
];

function topicsFor(ctx) {
  return TOPICS.filter((t) => !t.when || t.when(ctx.role, ctx));
}

function ctxOf({ role, branding, contactItems, desktop }) {
  return { role, branding: branding || {}, contactItems: contactItems || [], desktop: desktop === true };
}

export const helpUrl = (topic) => `/help.html${topic ? `#${topic}` : ""}`;

/** The whole Help page: a contents list, then every topic that applies to the user. */
export async function helpPageHtml(opts) {
  const texts = await helpTexts();
  const ctx = ctxOf(opts);
  const topics = topicsFor(ctx);
  const toc = topics.map((t) => `<a href="#${t.id}">${esc(t.title)}</a>`).join("");
  const sections = topics.map((t) => `
    <section class="help-topic" id="${t.id}">
      <h2>${esc(t.title)}</h2>
      <div class="help-body">${bodyOf(t, ctx, texts)}</div>
    </section>`).join("");
  return `<nav class="help-toc" aria-label="${tr("Help contents")}">${toc}</nav>${sections}`;
}

/** Makes the Help page follow its #topic links: scrolls to the topic and marks it. */
export function wireHelpPage(root) {
  let current = null;
  const show = () => {
    const id = decodeURIComponent(window.location.hash.slice(1));
    const el = id ? root.querySelector(`.help-topic[id="${CSS.escape(id)}"]`) : null;
    current?.classList.remove("is-target");
    current = el;
    if (!el) return;
    el.classList.add("is-target");
    el.scrollIntoView({ block: "start" });
  };
  window.addEventListener("hashchange", show);
  show();
  root.querySelector("[data-show-hints]")?.addEventListener("click", (e) => {
    showAllPageHints();
    e.target.textContent = tr("Page notes will be shown again");
    e.target.disabled = true;
  });
}

// ------------------------------------------------------------------------------- notes on the pages

// What each page says about itself, in a sentence or two, and which Help topic it links to.
const PAGE_HINTS = {
  gallery: {
    topic: "overview",
    text: (role, { desktop } = {}) => desktop && role === "reader"
      ? tr("Every project on this disk, with its report, attachments and datasets (volumes, meshes, point clouds). Search, sort and filter by tag; sort them into your own folders; click a title to open one; the arrow (or, in the squares, the button at the bottom of a card) shows a project\u2019s datasets.")
      : desktop
      ? tr("Every project on this disk. A project holds a report, attachments and datasets (volumes, meshes, point clouds). Search, sort and filter by tag; organise them in folders; click a title to open one, Manage to rename it, change its description, tags or folder, or to set its thumbnail or delete it. Items still processing update by themselves.")
      : role === "reader"
      ? tr("The projects shared with you, and datasets shared with you on their own. Search, sort or filter by tag; click a title or Open to view one; the arrow (or, in the squares, the button at the bottom of a card) shows a project\u2019s datasets. Drag an item onto a folder to put it into one of your own folders (only you see them).")
      : tr("Every project. A project holds a report, attachments and datasets (volumes, meshes, point clouds). Search, sort and filter by tag; organise them in your own folders (only you see them); click a title to open one, Manage to rename it, change its description, tags or folder, or to set its thumbnail, sharing and deletion. Items still processing update by themselves."),
  },
  upload: {
    topic: "uploading",
    text: () => tr("Choose the project (or start a new one), what you are adding (a TIFF stack, a mesh or a point cloud), give it a slug and a title, and upload. It is processed in the background, so you can leave the page and watch the progress in the gallery."),
  },
  manage: {
    topic: "managing",
    text: (role, { desktop } = {}) => desktop
      ? tr("Edit the item\u2019s details, replace the thumbnail or the attached mesh, or delete the item for good.")
      : role === "admin"
      ? tr("Edit the item\u2019s details, replace the thumbnail or the attached mesh, share the item with readers (or revoke access), create share links, or delete the item for good.")
      : tr("Edit the item\u2019s details, replace the thumbnail or the attached mesh, manage who can see the item, create share links, or delete it for good. Choosing new readers needs an administrator."),
  },
  admin: {
    topic: "users",
    text: () => tr("Create accounts and choose reader, editor or admin: you get a one-time link for the new user to set their password. You can also disable an account, make a reset link for a forgotten password or delete it."),
  },
  processing: {
    topic: "processing",
    text: () => tr("Uploads being sent and converted, and work the server does on volumes in the background, such as making a TIFF stack. A finished result can be downloaded until its retention time is over."),
  },
  report: {
    topic: "reports",
    text: (role, { desktop } = {}) => role === "reader"
      ? tr("The datasets of this project, what the editors wrote about it, and the files attached to it.")
      : desktop
      ? tr("Edit report writes the text (markdown, images, LaTeX formulas); Manage, next to it, opens the project's details and thumbnail; Download TIFF stack beside a volume asks for its slices as TIFF files; Attach files adds any files to the project; Add dataset puts a volume, mesh or point cloud into it.")
      : tr("Edit report writes the text (markdown, images, LaTeX formulas); Manage, next to it, opens the project's thumbnail, access and share links; Download TIFF stack beside a volume asks for its slices as TIFF files; Attach files adds any files to the project; Add dataset puts a volume, mesh or point cloud into it."),
  },
  account: {
    topic: "account",
    text: () => tr("Change your password here (your other sessions are signed out). The theme switch and Sign out are at the bottom of the side menu."),
  },
};

const HINT_PREFIX = "vg_hint_hidden_";
const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* private mode: the note simply comes back */ } },
  del: (k) => { try { localStorage.removeItem(k); } catch { /* ditto */ } },
};

/** HTML of the short note for a page (empty if the user hid it). Put it near the top of <main>.
 *  `opts.desktop` picks the desktop edition's wording where it differs (no sharing there). */
export function pageHint(page, role, opts = {}) {
  const hint = PAGE_HINTS[page];
  if (!hint || store.get(HINT_PREFIX + page)) return "";
  return `<aside class="page-hint" data-hint="${page}">
    <p>${esc(hint.text(role, opts))} <a href="${helpUrl(hint.topic)}">${tr("More in Help")}</a></p>
    <button type="button" class="page-hint-close" aria-label="${tr("Hide this note")}" title="${tr("Hide this note")}">\u00d7</button>
  </aside>`;
}

function showAllPageHints() {
  for (const page of Object.keys(PAGE_HINTS)) store.del(HINT_PREFIX + page);
}

// One delegated handler serves every page that shows a note.
document.addEventListener("click", (e) => {
  const btn = e.target.closest?.(".page-hint-close");
  if (!btn) return;
  const note = btn.closest(".page-hint");
  store.set(HINT_PREFIX + note.dataset.hint, "1");
  note.remove();
});

// --------------------------------------------------------------------------- the viewers' help panel

let panel = null;
let panelTopic = null;
let panelPos = null; // remembered between openings: { left, top, width, height }

/**
 * Shows or hides a floating help panel with one topic ("volume", "mesh" or "pointcloud"). It is not
 * modal: no backdrop, no focus trap, the viewer stays usable underneath. Drag the title to move it,
 * drag its lower-right corner to resize it; the link opens the complete Help page in a new tab so the
 * viewer keeps its state. Returns true when the panel is open afterwards.
 */
export function toggleHelpPanel({ topic, role, branding, desktop, onClose = () => {} }) {
  if (panel) {
    const same = panelTopic === topic;
    closeHelpPanel();
    if (same) return false;
  }
  const ctx = ctxOf({ role, branding, desktop });
  const t = topicsFor(ctx).find((x) => x.id === topic);
  if (!t) return false;
  panelTopic = topic;
  panel = document.createElement("aside");
  panel.className = "help-panel";
  panel.setAttribute("role", "complementary");
  panel.setAttribute("aria-label", tr("Help: {title}", { title: t.title }));
  panel.tabIndex = -1;
  panel.innerHTML = `
    <div class="help-panel-head" title="${tr("Drag to move")}">
      <h2>${esc(t.title)}</h2>
      <button type="button" class="help-close" aria-label="${tr("Close help")}">\u00d7</button>
    </div>
    <div class="help-panel-body help-body"><p class="dim">${tr("Loading\u2026")}</p></div>
    <div class="help-panel-foot">
      <a href="${helpUrl(topic)}" target="_blank" rel="noopener">${tr("Complete help")}</a>
      <a href="${helpUrl("requirements")}" target="_blank" rel="noopener">${tr("Troubleshooting")}</a>
    </div>`;
  document.body.appendChild(panel);
  const body = panel.querySelector(".help-panel-body"); // (still this panel's when it was closed in the meantime)
  helpTexts().then(
    (texts) => { body.innerHTML = bodyOf(t, ctx, texts); },
    () => { body.innerHTML = `<p class="dim">${tr("Could not load.")}</p>`; },
  );
  if (panelPos) {
    Object.assign(panel.style, { left: `${panelPos.left}px`, top: `${panelPos.top}px`, right: "auto", width: `${panelPos.width}px`, height: `${panelPos.height}px` });
  }
  const closeAndNotify = () => { closeHelpPanel(); onClose(); };
  panel.querySelector(".help-close").addEventListener("click", closeAndNotify);
  panel.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); closeAndNotify(); } });
  dragByHead(panel);
  return true;
}

export function closeHelpPanel() {
  if (!panel) return;
  const r = panel.getBoundingClientRect();
  panelPos = { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) };
  panel.remove();
  panel = null;
  panelTopic = null;
}

function dragByHead(el) {
  const head = el.querySelector(".help-panel-head");
  head.addEventListener("pointerdown", (e) => {
    if (e.target.closest("button") || e.button !== 0) return;
    const r = el.getBoundingClientRect();
    const dx = e.clientX - r.left, dy = e.clientY - r.top;
    head.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const left = Math.min(Math.max(0, ev.clientX - dx), window.innerWidth - 80);
      const top = Math.min(Math.max(0, ev.clientY - dy), window.innerHeight - 40);
      Object.assign(el.style, { left: `${left}px`, top: `${top}px`, right: "auto" });
    };
    const up = () => { head.removeEventListener("pointermove", move); head.removeEventListener("pointerup", up); };
    head.addEventListener("pointermove", move);
    head.addEventListener("pointerup", up);
  });
}
