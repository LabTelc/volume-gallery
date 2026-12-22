// What a user saves for a volume: bookmarks (saved views, see BookmarkSpec in the backend) and paths (camera paths,
// turntables, slice sweeps; a "spec", see PlaybackSpec). Both work the same way and are kept in the database only:
//
//   * each belongs to the user who made it (any account that can see the volume; share-link guests cannot save) and
//     is private to them until they make it public, then everybody who can see the volume can open it;
//   * the plain link opens it for whoever may read it (a private one only for its owner);
//   * editors and administrators can also make a short /s/<code> link to it, which works without an account;
//   * deleting it disables its short links; `shortLinks` of an entry says how many work now, to warn before a delete;
//   * a user may keep a limited number per volume (the server refuses more: VG_MAX_BOOKMARKS_PER_USER / VG_MAX_PATHS_PER_USER).
//
//   * each has one short link at most (the server refuses a second one while the first works).
//
// An entry is {scope: "private" | "public", id, name, spec, author, isPublic, mine, canEdit, shortLinks, shortLink}.
// Self-contained: the `api` object is handed in by the page.

import { tr } from "./i18n.js";

const sameName = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * @param {object} o
 * @param {object} o.api
 * @param {number|string} o.volumeId
 * @param {boolean} o.canSave          has an account (not a share-link guest)
 * @param {boolean} o.canShortLink     an editor or administrator
 * @param {boolean} [o.local]          the desktop edition: one local account on this computer, so links and
 *                                     public/private mean nothing and the panels leave them out
 * @param {string} o.linkParam         the query parameter of a link that opens one: "bookmark" or "play"
 * @param {string} o.legacyKey         where this browser kept them before they moved to the database
 * @param {string} o.what              "bookmark" or "path", for messages
 * @param {{list, get, create, update, patch, remove}} o.calls   the api calls
 */
function createDbStore({ api, volumeId, canSave, canShortLink, local = false, linkParam, legacyKey, what, calls }) {
  const toEntry = (b) => ({
    scope: b.is_public ? "public" : "private", id: b.id, name: b.name, spec: b.spec, author: b.created_by_name,
    isPublic: !!b.is_public, mine: !!b.mine, canEdit: !!b.can_edit, shortLinks: b.short_links || 0,
    shortLink: b.short_link || null, // {id, code, expires_at, never_expires, views_count}: editors and admins only
  });
  const readLegacy = () => {
    try { const v = JSON.parse(localStorage.getItem(legacyKey) || "[]"); return Array.isArray(v) ? v : []; } catch (_) { return []; }
  };

  return {
    canSave,
    canShortLink,
    local,

    /** The caller's own entries and the public ones. */
    async list() {
      return (await calls.list(volumeId)).map(toEntry);
    },

    /** One entry by id (what a link opens). */
    async get(id) {
      return toEntry(await calls.get(volumeId, id));
    },

    /** Saves; one of your own with the same name is replaced (it keeps its visibility unless `isPublic` is given). */
    async save(name, spec, { isPublic } = {}) {
      name = name.trim();
      if (!name) throw new Error(what === "path" ? tr("Give the path a name") : tr("Give the saved view a name"));
      if (!canSave) throw new Error(what === "path" ? tr("Sign in to save paths") : tr("Sign in to save views"));
      const existing = (await calls.list(volumeId)).find((b) => b.mine && sameName(b.name, name));
      const saved = existing
        ? await calls.update(volumeId, existing.id, { name, spec, is_public: isPublic })
        : await calls.create(volumeId, { name, spec, is_public: !!isPublic });
      return toEntry(saved);
    },

    async setPublic(entry, isPublic) {
      return toEntry(await calls.patch(volumeId, entry.id, { is_public: isPublic }));
    },

    /** Deletes it; its short links are disabled. Resolves with how many were. */
    async remove(entry) {
      const res = await calls.remove(volumeId, entry.id);
      return res?.revoked_links || 0;
    },

    /** The plain link that opens the viewer on it. It works for whoever may read it. */
    link(entry) {
      const url = new URL("/viewers/volume.html", window.location.origin);
      url.searchParams.set("id", String(volumeId));
      url.searchParams.set(linkParam, String(entry.id));
      return url.toString();
    },

    /** May the caller make a short link to it (or see / delete the one it has)? */
    canShortLinkTo(entry) {
      return !!canShortLink && (entry.mine || entry.isPublic || !!entry.shortLink);
    },

    /** The address of a short link ({code}). */
    shortUrl(link) {
      return new URL(`/s/${encodeURIComponent(link.code)}`, window.location.origin).toString();
    },

    /** Deletes the short link of an entry (entry.shortLink); the entry itself stays. */
    async deleteShortLink(link) {
      if (!canShortLink) throw new Error(tr("Only editors can delete a short link"));
      await api.deleteShare(link.id);
    },

    /** A suggested code for a short link. */
    suggestShortCode() {
      return api.suggestShareCode();
    },

    /** Makes the /s/<code> link to it (editors and administrators; one per entry). Resolves with the link's URL. */
    async shortLink(entry, { code = "", expiresInMinutes = 1440 } = {}) {
      if (!canShortLink) throw new Error(tr("Only editors can make a short link"));
      const share = await api.createShare({
        code, asset_type: "volume", asset_id: Number(volumeId), expires_in_minutes: expiresInMinutes,
        view_query: `${linkParam}=${entry.id}`,
      });
      return share.url;
    },

    /** How many are still kept in this browser by older versions (see importLocal). */
    localCount() {
      return readLegacy().length;
    },

    /** Moves those kept in this browser into the database, as private ones. Those the server refuses (or the limit
     * stops) stay in the browser. Resolves with {moved, left}. */
    async importLocal() {
      const left = [];
      let moved = 0;
      for (const e of readLegacy()) {
        try {
          await this.save(String(e.name ?? "").slice(0, 80) || (what === "path" ? tr("Path") : tr("Saved view")), e.spec, { isPublic: false });
          moved++;
        } catch (err) {
          console.warn(`[saved ${what}s] could not move`, e?.name, err);
          left.push(e);
        }
      }
      try {
        if (left.length) localStorage.setItem(legacyKey, JSON.stringify(left)); else localStorage.removeItem(legacyKey);
      } catch (_) { /* nothing to do */ }
      return { moved, left: left.length };
    },
  };
}

/** The saved paths of a volume. Opened by a link as ?play=<id>. */
export function createPathStore({ api, volumeId, canSave, canShortLink, local }) {
  return createDbStore({
    api, volumeId, canSave, canShortLink, local, linkParam: "play", legacyKey: `vg_paths_v1_${volumeId}`, what: "path",
    calls: {
      list: (v) => api.listVolumePaths(v),
      get: (v, id) => api.getVolumePath(v, id),
      create: (v, body) => api.createVolumePath(v, body),
      update: (v, id, body) => api.updateVolumePath(v, id, body),
      patch: (v, id, body) => api.patchVolumePath(v, id, body),
      remove: (v, id) => api.deleteVolumePath(v, id),
    },
  });
}

/** The bookmarks of a volume. Opened by a link as ?bookmark=<id>. */
export function createBookmarkStore({ api, volumeId, canSave, canShortLink, local }) {
  return createDbStore({
    api, volumeId, canSave, canShortLink, local, linkParam: "bookmark", legacyKey: `vg_bookmarks_v1_${volumeId}`, what: "bookmark",
    calls: {
      list: (v) => api.listVolumeBookmarks(v),
      get: (v, id) => api.getVolumeBookmark(v, id),
      create: (v, body) => api.createVolumeBookmark(v, body),
      update: (v, id, body) => api.updateVolumeBookmark(v, id, body),
      patch: (v, id, body) => api.patchVolumeBookmark(v, id, body),
      remove: (v, id) => api.deleteVolumeBookmark(v, id),
    },
  });
}
