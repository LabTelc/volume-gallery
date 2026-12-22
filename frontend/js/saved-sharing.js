// The two pieces of interface that bookmarks and saved paths share: the dialog for the short /s/ link of one (each has
// one at most), and the question asked before one is deleted (which says how many short links stop working).

import { locale, tn, tr } from "./i18n.js";

const EXPIRY = [[60, tr("1 hour")], [1440, tr("24 hours")], [10080, tr("7 days")], [43200, tr("30 days")], [262800, tr("6 months")], [525600, tr("1 year")], [0, tr("Never")]];

// (whole sentences for each: other languages inflect the words around them)
const isPath = (what) => what === "path";

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** The question before deleting `entry` (a bookmark or path entry of saved-paths.js). `what`: "bookmark" or "path". */
export function deleteQuestion(what, entry) {
  const parts = [!entry.mine && entry.author
    ? (isPath(what) ? tr("Delete the path “{name}” of {author}?", entry) : tr("Delete the saved view “{name}” of {author}?", entry))
    : (isPath(what) ? tr("Delete the path “{name}”?", entry) : tr("Delete the saved view “{name}”?", entry))];
  if (entry.isPublic) parts.push(tr("It disappears for everybody who can see this volume."));
  if (entry.shortLinks) {
    parts.push(isPath(what)
      ? tn(entry.shortLinks, "Its short link (/s/ code) stops working: whoever has it can no longer open this path.", "Its {n} short links (/s/ codes) stop working: whoever has them can no longer open this path.")
      : tn(entry.shortLinks, "Its short link (/s/ code) stops working: whoever has it can no longer open this saved view.", "Its {n} short links (/s/ codes) stop working: whoever has them can no longer open this saved view."));
  }
  return parts.join("\n\n");
}

/** What to say once it is deleted. */
export function deletedMessage(what, entry, revoked) {
  return `${tr("Deleted “{name}”.", entry)}${revoked ? ` ${tn(revoked, "{n} short link was disabled.", "{n} short links were disabled.")}` : ""}`;
}

/** "Expires 3 Dec 2026, 14:00" / "Never expires", for a short link of an entry (entry.shortLink). */
export function expiryText(link, loc = locale()) {
  if (!link) return "";
  if (link.never_expires) return tr("Never expires");
  const d = new Date(link.expires_at);
  if (Number.isNaN(d.getTime())) return "";
  return tr("Expires {toLocaleString2}", { toLocaleString2: d.toLocaleString(loc, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) });
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch (_) { return false; }
}

/**
 * Opens the dialog for the short link (/s/<code>) of one bookmark or saved path. An item has one short link at most:
 * when it has one, the dialog shows it (copy it, or delete it); otherwise it makes one (code, expiry). Modal: it sits
 * above the floating panels and the timeline; Esc or a click beside it closes it.
 * @param {{store: object, entry: object, what: string, onChange?: () => void}} o
 *   store: the store of saved-paths.js; entry: one of its entries; what: "bookmark" or "path";
 *   onChange: called after a link was made or deleted (to refresh the list).
 * @returns {{close: () => void}}
 */
export function openShortLinkDialog({ store, entry, what, onChange }) {
  document.querySelector(".saved-link-backdrop")?.remove(); // (one at a time)
  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop saved-link-backdrop";
  backdrop.innerHTML = `
    <div class="modal share-modal saved-link-modal" role="dialog" aria-modal="true" aria-labelledby="sl-title">
      <div class="share-modal-head"><h2 id="sl-title"></h2><button type="button" class="sl-x" data-role="close" title="${tr("Close")}" aria-label="${tr("Close")}">✕</button></div>
      <div data-role="body"></div>
      <p class="sl-msg" data-role="msg" role="status"></p>
      <div class="modal-actions" data-role="actions"></div>
    </div>`;
  const dlg = backdrop.firstElementChild;
  const $ = (role) => dlg.querySelector(`[data-role="${role}"]`);
  dlg.querySelector("#sl-title").textContent = tr("Short link to “{name}”", { name: entry.name });

  let current = entry;
  let busy = false;
  const msg = (text, error = false) => { $("msg").textContent = text; $("msg").classList.toggle("error", error); };
  const close = () => { backdrop.remove(); document.removeEventListener("keydown", onKey, true); };
  const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } };
  document.addEventListener("keydown", onKey, true);
  backdrop.addEventListener("mousedown", (e) => { if (e.target === backdrop) close(); });
  $("close").addEventListener("click", close);

  function renderExisting(note = "") {
    const link = current.shortLink;
    const url = store.shortUrl(link);
    const older = (current.shortLinks || 1) - 1;
    $("body").innerHTML = `
      <div class="share-code-row"><input data-role="url" class="mono" readonly value="${esc(url)}" aria-label="${tr("Short link")}" /><button type="button" data-role="copy">${tr("Copy")}</button></div>
      <p class="sl-info">${esc(expiryText(link))} · ${tn(link.views_count || 0, "opened {n} time", "opened {n} times")}</p>
      <p class="hint">${isPath(what)
        ? (current.isPublic ? tr("A path has one short link. It opens the path for anybody who has it, without signing in.") : tr("A path has one short link. It opens the path for anybody who has it, without signing in, even while the path is private."))
        : (current.isPublic ? tr("A saved view has one short link. It opens the view for anybody who has it, without signing in.") : tr("A saved view has one short link. It opens the view for anybody who has it, without signing in, even while the view is private."))}
        ${tr("To change its code or expiry, delete it and make a new one.")}${older ? ` ${tn(older, "({n} older link also opens it; it is listed under Shares.)", "({n} older links also open it; they are listed under Shares.)")}` : ""}</p>`;
    $("actions").innerHTML = `<button type="button" class="danger" data-role="delete">${tr("Delete link")}</button><span class="grow"></span><button type="button" class="primary" data-role="done">${tr("Close")}</button>`;
    msg(note);
    $("url").addEventListener("focus", (e) => e.target.select());
    $("copy").addEventListener("click", async () => {
      if (await copyText(url)) msg(tr("Link copied."));
      else { $("url").focus(); msg(tr("Copy the selected link (Ctrl+C / ⌘C).")); }
    });
    $("done").addEventListener("click", close);
    $("delete").addEventListener("click", async (ev) => {
      if (busy || !confirm(isPath(what)
        ? tr("Delete the short link /s/{code}? Whoever has it can no longer open this path.", link)
        : tr("Delete the short link /s/{code}? Whoever has it can no longer open this saved view.", link))) return;
      busy = true; ev.target.disabled = true;
      try {
        await store.deleteShortLink(link);
        current = await store.get(current.id);
        onChange?.();
        if (current.shortLink) renderExisting(tr("Deleted. An older link still opens it.")); else await renderCreate(tr("The short link was deleted."));
      } catch (err) {
        console.error("[short link]", err);
        msg(err.message || String(err), true);
        ev.target.disabled = false;
      } finally { busy = false; }
    });
    $("done").focus();
  }

  async function renderCreate(note = "") {
    $("body").innerHTML = `
      <label class="sl-label" for="sl-code">${tr("Code")}</label>
      <div class="share-code-row"><span class="share-code-prefix">/s/</span><input id="sl-code" data-role="code" class="mono" autocomplete="off" placeholder="${tr("chosen by the server")}" /></div>
      <label class="sl-label" for="sl-exp">${tr("Expires after")}</label>
      <select id="sl-exp" data-role="exp">${EXPIRY.map(([m, t]) => `<option value="${m}"${m === 1440 ? " selected" : ""}>${t}</option>`).join("")}</select>
      <p class="hint">${isPath(what)
        ? (current.isPublic ? tr("Opens this path for anybody with the link, without signing in, until it expires, you delete the link, or you delete the path.") : tr("Opens this path for anybody with the link, without signing in, even while the path is private, until it expires, you delete the link, or you delete the path."))
        : (current.isPublic ? tr("Opens this saved view for anybody with the link, without signing in, until it expires, you delete the link, or you delete the view.") : tr("Opens this saved view for anybody with the link, without signing in, even while the view is private, until it expires, you delete the link, or you delete the view."))}</p>`;
    $("actions").innerHTML = `<button type="button" data-role="cancel">${tr("Cancel")}</button><button type="button" class="primary" data-role="make">${tr("Create &amp; copy link")}</button>`;
    msg(note);
    $("cancel").addEventListener("click", close);
    $("code").addEventListener("keydown", (e) => { if (e.key === "Enter") $("make").click(); });
    $("make").addEventListener("click", async (ev) => {
      if (busy) return;
      busy = true; ev.target.disabled = true; msg("");
      try {
        const url = await store.shortLink(current, { code: $("code").value.trim(), expiresInMinutes: parseInt($("exp").value, 10) });
        const copied = await copyText(url);
        current = await store.get(current.id);
        onChange?.();
        if (current.shortLink) renderExisting(copied ? tr("Link created and copied.") : tr("Link created: copy it from the field above."));
        else close();
      } catch (err) {
        console.error("[short link]", err);
        msg(err.message || String(err), true);
        ev.target.disabled = false;
      } finally { busy = false; }
    });
    $("code").focus();
    try {
      const suggested = (await store.suggestShortCode()).suggested_code || "";
      if (!$("code")?.value) $("code").value = suggested;
    } catch (_) { /* the server picks one */ }
  }

  document.body.append(backdrop);
  (async () => {
    try {
      current = await store.get(entry.id); // the list may be some time old
    } catch (_) { /* go with what the list said */ }
    if (current.shortLink) renderExisting(); else await renderCreate();
  })().catch((err) => msg(err.message || String(err), true));
  return { close };
}
