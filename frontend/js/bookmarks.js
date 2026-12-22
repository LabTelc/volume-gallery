// The Bookmarks panel of the volume viewer: save the view you have (camera, render settings, slice position,
// with a small picture) and come back to it later. Not modal. Bookmarks can also be used as the views of a
// camera path (see the Animate panel).
//
// Every bookmark is kept in the database and belongs to the user who made it. It is private until its owner makes it
// public; a public one can be opened by everybody who can see the volume. "Link" copies a plain link to it (it opens
// for whoever may read the bookmark); editors can also make a short /s/ link that works without an account.

import { tn, tr } from "./i18n.js";
import { openFloatingPanel } from "./floating-panel.js";
import { deleteQuestion, deletedMessage, openShortLinkDialog } from "./saved-sharing.js";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/**
 * @param {object} o
 * @param {Element} o.anchor
 * @param {object} o.store   the bookmark store (saved-paths.js)
 * @param {() => Promise<object>} o.capture   the current view as a BookmarkSpec
 * @param {(entry: object) => Promise<void>} o.restore
 * @param {() => void} [o.onChange]  called after the list changed (the animate panel shows the same bookmarks)
 */
export function openBookmarksPanel({ anchor, store, capture, restore, onChange, onClose }) {
  const root = document.createElement("div");
  root.className = "export-form bookmarks";
  root.innerHTML = `
    <div id="bm-import" class="field" hidden>
      <p class="hint" id="bm-import-text"></p>
      <div class="actions"><button type="button" id="bm-import-btn">${tr("Move them to my saved views")}</button></div>
    </div>
    <div id="bm-list" class="bm-list"></div>
    <div class="field" id="bm-new" style="margin-top:0.8em"><label for="bm-name">${tr("Save the view you have now")}</label>
      <input id="bm-name" maxlength="80" placeholder="${tr("Name")}" />
      ${store.local ? "" : `<label class="bm-check"><input type="checkbox" id="bm-public" /> ${tr("Public: everybody who can see this volume can open it")}</label>`}
      <div class="actions" style="margin-top:0.4em;flex-wrap:wrap"><button type="button" class="primary" id="bm-save">${tr("Save view")}</button></div>
      <p class="hint" id="bm-hint"></p></div>
    <div class="actions"><span class="status" id="bm-status" role="status"></span></div>`;
  const $ = (id) => root.querySelector(`#${id}`);
  const setStatus = (t, error = false) => { $("bm-status").textContent = t; $("bm-status").classList.toggle("error", error); };
  let entries = [];
  let dialog = null; // the short-link dialog, while it is open

  $("bm-new").hidden = !store.canSave;
  $("bm-hint").textContent = store.local
    ? tr("Saved views are kept on the disk with the volume. Click one to go back to it.")
    : store.canShortLink
    ? tr("A saved view is private to you until you make it public. Its link opens it for anybody who can see this volume (a private one only for you); a short link also works without an account.")
    : tr("A saved view is private to you until you make it public. Its link opens it for anybody who can see this volume (a private one only for you).");

  function updateImportNotice() {
    const n = store.canSave ? store.localCount() : 0;
    $("bm-import").hidden = !n;
    if (n) $("bm-import-text").textContent = tn(n, "{n} saved view is still saved in this browser only. Saved views now live in your account, private to you until you make them public.", "{n} saved views are still saved in this browser only. Saved views now live in your account, private to you until you make them public.");
  }

  async function refresh() {
    entries = await store.list();
    // A card: the picture, then the name with public / private at the right on one line and the buttons under it.
    const card = (e) => {
      const who = !e.mine && e.author ? ` \u00b7 <span class="bm-author">${esc(e.author)}</span>` : "";
      const short = e.shortLink
        ? `<button type="button" data-act="short" class="on" title="${tr("Short link /s/{code}: show, copy or delete it", { code: esc(e.shortLink.code) })}">/s/ ✓</button>`
        : `<button type="button" data-act="short" title="${tr("Make a short /s/ link that opens this view without signing in")}">/s/</button>`;
      return `
      <div class="bm-card" data-key="${e.id}" tabindex="0" role="button" title="${tr("Go to this view")}">
        <div class="bm-thumb">${e.spec.thumb ? `<img src="${esc(e.spec.thumb)}" alt="" />` : `<span>${tr("no picture")}</span>`}</div>
        <div class="bm-meta">
          <div class="bm-top">
            <span class="bm-name" title="${esc(e.name)}">${esc(e.name)}</span>
            ${store.local ? "" : `<span class="bm-vis${e.isPublic ? " public" : ""}" title="${e.isPublic ? tr("Everybody who can see this volume can open it") : tr("Only you can open it")}${e.mine ? "" : (e.author ? tr(" (by {author})", { author: esc(e.author) }) : "")}">${e.isPublic ? tr("Public") : tr("Private")}${who}</span>`}
          </div>
          <div class="bm-actions">
            ${store.local ? "" : `<button type="button" data-act="link" title="${e.isPublic ? tr("Copy a link that opens this view") : tr("Copy a link; while the view is private it opens only for you")}">${tr("Link")}</button>`}
            ${store.canShortLinkTo(e) ? short : ""}
            ${e.canEdit && !store.local ? `<button type="button" data-act="visibility" title="${e.isPublic ? tr("Make it private again") : tr("Let everybody who can see this volume open it")}">${e.isPublic ? tr("Make private") : tr("Make public")}</button>` : ""}
            ${e.canEdit ? `<button type="button" data-act="delete" class="bm-del" title="${tr("Delete")}" aria-label="${tr("Delete")}">×</button>` : ""}
          </div>
        </div>
      </div>`;
    };
    $("bm-list").innerHTML = entries.length ? entries.map(card).join("") : `<p class="hint">${tr("No saved views yet.")}</p>`;
    updateImportNotice();
  }

  const find = (el) => entries.find((e) => String(e.id) === el.closest(".bm-card")?.dataset.key);
  const changed = async () => { await refresh(); onChange?.(); };

  $("bm-list").addEventListener("click", async (ev) => {
    const entry = find(ev.target);
    if (!entry) return;
    const act = ev.target.closest("[data-act]")?.dataset.act;
    try {
      if (act === "delete") {
        // the list is some time old: ask the server how many short links work now
        const fresh = (await store.list()).find((e) => e.id === entry.id) || entry;
        if (!confirm(deleteQuestion("saved view", fresh))) return;
        const revoked = await store.remove(entry);
        dialog?.close();
        await changed();
        setStatus(deletedMessage("saved view", entry, revoked));
      } else if (act === "visibility") {
        const updated = await store.setPublic(entry, !entry.isPublic);
        await changed();
        setStatus(updated.isPublic ? tr("“{name}” is public now.", { name: updated.name }) : tr("“{name}” is private now.", { name: updated.name }));
      } else if (act === "link") {
        const url = store.link(entry);
        let copied = true;
        try { await navigator.clipboard.writeText(url); } catch (_) { copied = false; window.prompt(tr("Copy this link"), url); }
        setStatus((copied ? tr("Link copied.") : "") + (entry.isPublic ? "" : tr(" It opens only for you while the view is private: make it public to share it.")) );
      } else if (act === "short") {
        dialog = openShortLinkDialog({ store, entry, what: "saved view", onChange: () => changed().catch(() => {}) });
      } else {
        setStatus(tr("Going to “{name}”…", { name: entry.name }));
        await restore(entry);
        setStatus("");
      }
    } catch (err) {
      console.error("[bookmarks]", err);
      setStatus(err.message || String(err), true);
    }
  });
  $("bm-list").addEventListener("keydown", (ev) => {
    if ((ev.key === "Enter" || ev.key === " ") && ev.target.classList?.contains("bm-card")) { ev.preventDefault(); ev.target.click(); }
  });

  $("bm-import-btn").addEventListener("click", async (ev) => {
    ev.target.disabled = true;
    try {
      const { moved, left } = await store.importLocal();
      await changed();
      setStatus(`${tn(moved, "Moved {n} saved view.", "Moved {n} saved views.")}${left ? tr(" {left} could not be saved and stay in this browser.", { left }) : ""}`, !!left);
    } catch (err) {
      console.error("[bookmarks]", err);
      setStatus(err.message || String(err), true);
    } finally {
      ev.target.disabled = false;
    }
  });

  $("bm-save").addEventListener("click", async (ev) => {
    ev.target.disabled = true;
    try {
      const name = $("bm-name").value.trim() || tr("View {x}", { x: entries.filter((e) => e.mine).length + 1 });
      const entry = await store.save(name, await capture(), { isPublic: $("bm-public")?.checked || false });
      $("bm-name").value = "";
      await changed();
      setStatus(store.local ? tr("Saved \u201c{name}\u201d.", { name: entry.name }) : entry.isPublic ? tr("Saved \u201c{name}\u201d (public).", { name: entry.name }) : tr("Saved \u201c{name}\u201d (private).", { name: entry.name }));
    } catch (err) {
      console.error("[bookmarks]", err);
      setStatus(err.message || String(err), true);
    } finally {
      ev.target.disabled = false;
    }
  });

  const panel = openFloatingPanel({
    id: "bookmarks", title: tr("Saved views"), content: root, anchor, align: "right", width: 380,
    onClose: () => { dialog?.close(); onClose?.(); },
  });
  if (panel) refresh().catch((err) => setStatus(err.message || String(err), true));
  return panel;
}
