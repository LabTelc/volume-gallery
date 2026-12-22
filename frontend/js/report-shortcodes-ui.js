// The behaviour of the report shortcodes (js/report-shortcodes.js): tabs, accordion, copy buttons, enlarged images.
// The markup only carries data-* hooks; this listens once on the element that holds the rendered report (the reading
// view, the editor's preview) and keeps working when that element's content is replaced.

import { tr } from "./i18n.js";

const wired = new WeakSet();

export function wireShortcodes(root) {
  if (!root || wired.has(root)) return;
  wired.add(root);
  root.addEventListener("click", (e) => onClick(e, root));
  root.addEventListener("keydown", (e) => onKeydown(e, root));
}

// ----------------------------------------------------------------------------------------------- tabs

function activateTab(button) {
  const tabs = button.closest(".doc-tabs");
  if (!tabs) return;
  for (const b of tabs.querySelectorAll(":scope > .doc-tabs-nav > .doc-tab-button")) {
    const on = b === button;
    b.classList.toggle("active", on);
    b.setAttribute("aria-selected", on ? "true" : "false");
    b.tabIndex = on ? 0 : -1;
    const panel = tabs.querySelector(`:scope > .doc-tabs-content > [id="${b.getAttribute("aria-controls")}"]`);
    if (panel) {
      panel.classList.toggle("active", on);
      panel.hidden = !on;
    }
  }
}

function pickTab(button, root) {
  activateTab(button);
  const tabs = button.closest(".doc-tabs");
  if (!tabs || !tabs.hasAttribute("data-sc-sync")) return;
  // tab groups that opted in follow each other by the label of the tab
  const label = button.dataset.tabLabel;
  for (const other of root.querySelectorAll(".doc-tabs[data-sc-sync]")) {
    if (other === tabs) continue;
    const match = [...other.querySelectorAll(":scope > .doc-tabs-nav > .doc-tab-button")].find((b) => b.dataset.tabLabel === label);
    if (match) activateTab(match);
  }
}

// ------------------------------------------------------------------------------------------- accordion

function toggleAccordion(trigger) {
  const item = trigger.closest(".doc-accordion-item");
  const accordion = item && item.closest(".doc-accordion");
  if (!item || !accordion) return;
  const willOpen = !item.classList.contains("open");
  if (willOpen && accordion.hasAttribute("data-sc-single")) {
    for (const other of accordion.querySelectorAll(":scope > .doc-accordion-item.open")) {
      other.classList.remove("open");
      other.querySelector(":scope > .doc-accordion-trigger")?.setAttribute("aria-expanded", "false");
    }
  }
  item.classList.toggle("open", willOpen);
  trigger.setAttribute("aria-expanded", willOpen ? "true" : "false");
}

// -------------------------------------------------------------------------------------------- copying

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (_) {
    // no clipboard API (a page that is not https): the old way
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.cssText = "position:fixed;top:0;left:0;opacity:0";
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch (_) { /* stays false */ }
    area.remove();
    return ok;
  }
}

async function onCopy(button) {
  if (button.dataset.copying) return;
  if (!(await copyText(button.dataset.scCopy || ""))) return;
  button.dataset.copying = "1";
  const done = () => { delete button.dataset.copying; };
  if (button.classList.contains("doc-copy-btn")) {
    const [copy, check] = [button.querySelector(".doc-copy-icon"), button.querySelector(".doc-copy-check")];
    copy?.classList.add("hidden");
    check?.classList.remove("hidden");
    setTimeout(() => { copy?.classList.remove("hidden"); check?.classList.add("hidden"); done(); }, 1500);
  } else {
    button.textContent = tr("Copied!");
    button.classList.add("copied");
    setTimeout(() => { button.textContent = button.dataset.scLabel || tr("Copy path"); button.classList.remove("copied"); done(); }, 2000);
  }
}

// ------------------------------------------------------------------------------------ enlarged images

function enlarge(holder) {
  const img = holder.querySelector("img");
  if (!img || !img.getAttribute("src")) return; // not fetched yet (or not available)
  const overlay = document.createElement("div");
  overlay.className = "doc-lightbox";
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-modal", "true");
  overlay.tabIndex = -1;
  const big = document.createElement("img");
  big.src = img.src;
  big.alt = img.alt;
  overlay.appendChild(big);
  const close = () => { overlay.remove(); document.removeEventListener("keydown", onKey, true); holder.focus?.(); };
  const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
  overlay.addEventListener("click", close);
  document.addEventListener("keydown", onKey, true);
  document.body.appendChild(overlay);
  overlay.focus();
}

// ---------------------------------------------------------------------------------------------- events

function onClick(e, root) {
  const target = e.target instanceof Element ? e.target : null;
  if (!target) return;
  const tab = target.closest(".doc-tab-button");
  if (tab && root.contains(tab)) { pickTab(tab, root); return; }
  const trigger = target.closest(".doc-accordion-trigger");
  if (trigger && root.contains(trigger)) { toggleAccordion(trigger); return; }
  const copy = target.closest("[data-sc-copy]");
  if (copy && root.contains(copy)) { onCopy(copy); return; }
  const holder = target.closest("[data-sc-lightbox]");
  if (holder && root.contains(holder)) enlarge(holder);
}

function onKeydown(e, root) {
  const target = e.target instanceof Element ? e.target : null;
  if (!target) return;
  const holder = target.closest("[data-sc-lightbox]");
  if (holder && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); enlarge(holder); return; }
  const tab = target.closest(".doc-tab-button");
  if (tab && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
    const all = [...tab.parentElement.querySelectorAll(".doc-tab-button")];
    const next = all[(all.indexOf(tab) + (e.key === "ArrowRight" ? 1 : all.length - 1)) % all.length];
    e.preventDefault();
    pickTab(next, root);
    next.focus();
  }
}
