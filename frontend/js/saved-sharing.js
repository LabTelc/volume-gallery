// The two pieces of interface that bookmarks and saved paths share: the dialog for the short /s/ link of one (each has
// one at most), and the question asked before one is deleted (which says how many short links stop working).

const EXPIRY = [[60, "1 hour"], [1440, "24 hours"], [10080, "7 days"], [43200, "30 days"], [262800, "6 months"], [525600, "1 year"], [0, "Never"]];

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** The question before deleting `entry` (a bookmark or path entry of saved-paths.js). `what`: "bookmark" or "path". */
export function deleteQuestion(what, entry) {
  const parts = [`Delete the ${what} “${entry.name}”${!entry.mine && entry.author ? ` of ${entry.author}` : ""}?`];
  if (entry.isPublic) parts.push(`It disappears for everybody who can see this volume.`);
  if (entry.shortLinks) {
    parts.push(`${entry.shortLinks === 1 ? "Its short link (/s/ code) stops" : `Its ${entry.shortLinks} short links (/s/ codes) stop`} working: whoever has ${entry.shortLinks === 1 ? "it" : "them"} can no longer open this ${what}.`);
  }
  return parts.join("\n\n");
}

/** What to say once it is deleted. */
export function deletedMessage(what, entry, revoked) {
  return `Deleted “${entry.name}”.${revoked ? ` ${revoked} short link${revoked === 1 ? " was" : "s were"} disabled.` : ""}`;
}

/** "Expires 3 Dec 2026, 14:00" / "Never expires", for a short link of an entry (entry.shortLink). */
export function expiryText(link, locale) {
  if (!link) return "";
  if (link.never_expires) return "Never expires";
  const d = new Date(link.expires_at);
  if (Number.isNaN(d.getTime())) return "";
  return `Expires ${d.toLocaleString(locale, { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" })}`;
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
      <div class="share-modal-head"><h2 id="sl-title"></h2><button type="button" class="sl-x" data-role="close" title="Close" aria-label="Close">✕</button></div>
      <div data-role="body"></div>
      <p class="sl-msg" data-role="msg" role="status"></p>
      <div class="modal-actions" data-role="actions"></div>
    </div>`;
  const dlg = backdrop.firstElementChild;
  const $ = (role) => dlg.querySelector(`[data-role="${role}"]`);
  dlg.querySelector("#sl-title").textContent = `Short link to “${entry.name}”`;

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
      <div class="share-code-row"><input data-role="url" class="mono" readonly value="${esc(url)}" aria-label="Short link" /><button type="button" data-role="copy">Copy</button></div>
      <p class="sl-info">${esc(expiryText(link))} · opened ${link.views_count || 0} time${link.views_count === 1 ? "" : "s"}</p>
      <p class="hint">A ${what} has one short link. It opens the ${what} for anybody who has it, without signing in${current.isPublic ? "" : ", even while the " + what + " is private"}. To change its code or expiry, delete it and make a new one.${older ? ` (${older} older link${older === 1 ? " also opens" : "s also open"} it; ${older === 1 ? "it is" : "they are"} listed under Shares.)` : ""}</p>`;
    $("actions").innerHTML = `<button type="button" class="danger" data-role="delete">Delete link</button><span class="grow"></span><button type="button" class="primary" data-role="done">Close</button>`;
    msg(note);
    $("url").addEventListener("focus", (e) => e.target.select());
    $("copy").addEventListener("click", async () => {
      if (await copyText(url)) msg("Link copied.");
      else { $("url").focus(); msg("Copy the selected link (Ctrl+C / ⌘C)."); }
    });
    $("done").addEventListener("click", close);
    $("delete").addEventListener("click", async (ev) => {
      if (busy || !confirm(`Delete the short link /s/${link.code}? Whoever has it can no longer open this ${what}.`)) return;
      busy = true; ev.target.disabled = true;
      try {
        await store.deleteShortLink(link);
        current = await store.get(current.id);
        onChange?.();
        if (current.shortLink) renderExisting("Deleted. An older link still opens it."); else await renderCreate("The short link was deleted.");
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
      <label class="sl-label" for="sl-code">Code</label>
      <div class="share-code-row"><span class="share-code-prefix">/s/</span><input id="sl-code" data-role="code" class="mono" autocomplete="off" placeholder="chosen by the server" /></div>
      <label class="sl-label" for="sl-exp">Expires after</label>
      <select id="sl-exp" data-role="exp">${EXPIRY.map(([m, t]) => `<option value="${m}"${m === 1440 ? " selected" : ""}>${t}</option>`).join("")}</select>
      <p class="hint">Opens this ${what} for anybody with the link, without signing in${current.isPublic ? "" : ", even while the " + what + " is private"}, until it expires, you delete the link, or you delete the ${what}.</p>`;
    $("actions").innerHTML = `<button type="button" data-role="cancel">Cancel</button><button type="button" class="primary" data-role="make">Create &amp; copy link</button>`;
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
        if (current.shortLink) renderExisting(copied ? "Link created and copied." : "Link created: copy it from the field above.");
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
