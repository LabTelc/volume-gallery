// Thin fetch wrapper around the backend API.
//
// Signing in is a session cookie (__Host-vg_session: HttpOnly, Secure, SameSite=Lax), set by the server. Scripts
// cannot read it, so there is no token here: who is signed in is asked of GET /api/auth/me (see loadSession), and
// the answer is only kept in memory. The one credential kept in sessionStorage is the scoped, read-only token of a
// guest share link (vg_share_token); it is sent as a bearer header only while nobody is really signed in.
// docs/auth.md describes the whole design.

import { languageSwitchHtml, tm, tn, tr } from "./i18n.js";

const SHARE_TOKEN_KEY = "vg_share_token";
const SHARE_CODE_KEY = "vg_share_code";
const RAIL_COLLAPSED_KEY = "vg_rail_collapsed";

// Header every state-changing request carries (the server refuses those without it: CSRF defence in depth).
export const CSRF_HEADER = "X-Requested-With";
export const CSRF_VALUE = "vg";

// Who is signed in ({username, role}), from /api/auth/me. Null until loadSession() has answered, or when nobody is.
let currentUser = null;
// Whether the server is the desktop edition (one local user, see backend/app/desktop.py): from the same answer.
let desktopEdition = false;
let readOnly = false;

// Consume #vg_st=<token>&vg_sc=<code> from /s/<code> redirect immediately on module load
(function _consumeShareHash() {
  if (typeof window === "undefined" || !window.location.hash.startsWith("#vg_st=")) return;
  try {
    const params = new URLSearchParams(window.location.hash.slice(1));
    const st = params.get("vg_st");
    const sc = params.get("vg_sc");
    // Both values come from the URL fragment, so only the shapes the backend produces are kept:
    // a JWT (base64url parts separated by dots) and a share code (letters, digits, '-' and '_').
    if (st && /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+){0,2}$/.test(st)) sessionStorage.setItem(SHARE_TOKEN_KEY, st);
    if (sc && /^[A-Za-z0-9_-]{1,64}$/.test(sc)) sessionStorage.setItem(SHARE_CODE_KEY, sc);
    history.replaceState(null, "", window.location.pathname + window.location.search);
  } catch (_) {}
})();

export function getShareToken() {
    try { return sessionStorage.getItem(SHARE_TOKEN_KEY); } catch (_) { return null; }
}

// A guest of a share link: a share token and nobody really signed in. (A real sign-in replaces a guest session.)
export function isGuestSession() {
    return Boolean(getShareToken()) && !currentUser;
}

export function clearShareSession() {
    sessionStorage.removeItem(SHARE_TOKEN_KEY);
    sessionStorage.removeItem(SHARE_CODE_KEY);
}

// The Authorization header of a request: only a guest share session has one. A signed-in browser sends its cookie.
function _authHeaders() {
    return isGuestSession() ? {Authorization: `Bearer ${getShareToken()}`} : {};
}

export function getRole() {
    if (currentUser) return currentUser.role;
    return getShareToken() ? "guest" : null;
}

export function getUsername() {
    if (currentUser) return currentUser.username;
    const shareCode = sessionStorage.getItem(SHARE_CODE_KEY);
    if (shareCode) return `shared:${shareCode}`;
    return "guest";
}

// Asks the server who is signed in (the cookie is sent by the browser; no Authorization header on purpose: a share
// token must not hide a real session). Resolves with {username, role}, or null when nobody is signed in.
export async function loadSession() {
    const res = await fetch("/api/auth/me", {credentials: "same-origin", cache: "no-store"});
    if (res.status === 401) {
        currentUser = null;
        desktopEdition = false;
        readOnly = false;
        return null;
    }
    if (!res.ok) throw new Error(tr("Could not check the sign-in ({status})", { status: res.status }));
    const me = await res.json();
    readOnly = me.read_only === true;
    // The read-only viewer (VG_READ_ONLY, the desktop edition shipped with its data): the server shows everything but
    // refuses changes, and the pages offer what a reader is offered (view, export, saved views and paths, own folders).
    currentUser = {username: me.username, role: readOnly ? "reader" : me.role};
    desktopEdition = me.desktop === true;
    return currentUser;
}

// Whether this is the desktop edition: then the pages leave out what only a shared server needs (user accounts,
// share links and copied links, the audit log, signing out). Known once loadSession() has answered.
export function isDesktop() {
    return desktopEdition;
}

// Whether nothing may be changed (the desktop edition's viewer). getRole() is then "reader".
export function isReadOnly() {
    return readOnly;
}

// Forgets everything about the sign-in in this page and the caches that belong to whoever was signed in. (The cookie
// itself is expired by the server: see signOut().)
export function clearSession() {
    currentUser = null;
    clearShareSession();
    // The volume bricks the service worker (js/sw.js) cached belong to whoever was signed in.
    try { navigator.serviceWorker?.controller?.postMessage({ type: "CLEAR_BRICK_CACHE" }); } catch (_) { /* no worker */ }
}

// Signs out: the server ends the session and expires the cookie, then the caches are cleared.
export async function signOut() {
    try {
        await fetch("/api/auth/logout", {method: "POST", credentials: "same-origin", headers: {[CSRF_HEADER]: CSRF_VALUE}});
    } catch (_) { /* offline: the cookie stays; nothing more to do from here */ }
    clearSession();
}

// ---- branding (branding/branding.toml on the server; see the README) ----

const DEFAULT_BRANDING = {
    app_name: "Volume Gallery", tagline: "", about: "", organization: "", copyright: "",
    logo_url: null, logo_dark_url: null, contact: {}, links: [],
};

const NAV_ICONS = {
  gallery: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/></svg>`,
  upload: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>`,
  admin: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>`,
  audit: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/></svg>`,
  help: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3M12 17h.01"/></svg>`,
  shares: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>`,
  storage: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v6c0 1.66 3.58 3 8 3s8-1.34 8-3V5"/><path d="M4 11v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6"/></svg>`,
  processing: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y=\"4\" width=\"16\" height=\"16\" rx=\"2\"/><rect x=\"9\" y=\"9\" width=\"6\" height=\"6\"/><path d=\"M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 14h3M1 9h3M1 14h3\"/></svg>`,
  account: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>`,
};

let brandingPromise = null;

// Resolves with the branding (never rejects: falls back to the defaults). Cached per page.
// The last branding the server sent is kept in sessionStorage, so the next page load can draw the
// right name and logo straight away instead of the defaults followed by a visible swap.
const BRANDING_CACHE_KEY = "vg_branding";

function normalizeBranding(b) {
    return {...DEFAULT_BRANDING, ...b, contact: (b && b.contact) || {}, links: (b && b.links) || []};
}

// Synchronous: the cached branding, or null on the very first visit (or if storage is unavailable).
export function getCachedBranding() {
    try {
        const raw = sessionStorage.getItem(BRANDING_CACHE_KEY);
        return raw ? normalizeBranding(JSON.parse(raw)) : null;
    } catch (_) {
        return null;
    }
}

export function getBranding() {
    if (!brandingPromise) {
        brandingPromise = fetch("/api/branding", {cache: "no-cache"})
            .then((res) => (res.ok ? res.json() : null))
            .catch(() => null)
            .then((b) => {
                if (b) {
                    try { sessionStorage.setItem(BRANDING_CACHE_KEY, JSON.stringify(b)); } catch (_) { /* full or blocked */ }
                    return normalizeBranding(b);
                }
                return getCachedBranding() || normalizeBranding({}); // server unreachable: keep what we had
            });
    }
    return brandingPromise;
}

// "1.5 MB": a size in bytes for people (binary units, as file managers show them).
export function formatBytes(n) {
    if (n == null || !Number.isFinite(n)) return "\u2014";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let i = 0, v = n;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return `${i === 0 ? v : v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)} ${units[i]}`;
}

// Escapes text for use in HTML, including inside attribute values.
export function escapeHtml(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;"
    }[c]));
}

// A URL that is safe to put into href / location: only http(s) (and mailto when allowed) survive;
// anything else (javascript:, data:, ...) gives "". Relative URLs are resolved against the page.
export function safeUrl(url, { mailto = false } = {}) {
    try {
        const u = new URL(String(url ?? ""), window.location.href);
        if (u.protocol === "http:" || u.protocol === "https:" || (mailto && u.protocol === "mailto:")) return u.href;
    } catch (_) { /* not a URL */ }
    return "";
}

// <img> tags for the logo: one, or a light and a dark one (shown according to the theme).
export function brandLogoHtml(b, cls = "brand-logo") {
    if (!b.logo_url) return "";
    if (!b.logo_dark_url) return `<img class="${cls}" src="${escapeHtml(b.logo_url)}" alt="" />`;
    return `<img class="${cls} logo-light" src="${escapeHtml(b.logo_url)}" alt="" />` +
        `<img class="${cls} logo-dark" src="${escapeHtml(b.logo_dark_url)}" alt="" />`;
}

// Contact details as links/spans, one per item (the caller decides how to lay them out).
export function contactItems(b) {
    const c = b.contact || {};
    const items = [];
    if (c.email) items.push(`<a href="mailto:${escapeHtml(c.email)}">${tr("Contact")}</a>`);
    if (c.phone) items.push(`<a href="tel:${escapeHtml(c.phone.replace(/[^+\d]/g, ""))}">${tr("Phone")}</a>`);
    if (c.website) {
        items.push(`<a href="${escapeHtml(safeUrl(c.website))}" target="_blank" rel="noopener noreferrer">${tr("Web")}</a>`);
    }
    if (c.address) items.push(`<span>${escapeHtml(c.address)}</span>`);
    return items;
}

export function linkItems(b) {
    return (b.links || []).map((l) =>
        `<a href="${escapeHtml(safeUrl(l.url))}" target="_blank" rel="noopener noreferrer">${escapeHtml(l.label)}</a>`);
}

// Puts the configured name and logo into the side rail and the page title.
// Inner HTML of the rail's brand block, and a signature that says when it needs redrawing.
function railBrandHtml(b) {
  const logos = brandLogoHtml(b);
  const monogram = !logos
    ? `<span class="brand-monogram">${escapeHtml((b.app_name || "V").slice(0, 1).toUpperCase())}</span>`
    : "";
  return `<div class="brand-logos${logos ? " has-logo" : ""}">${logos}${monogram}</div><span class="brand-text">${escapeHtml(b.app_name)}</span>`;
}
const brandSignature = (b) => JSON.stringify([b.app_name, b.logo_url, b.logo_dark_url]);

// "<page> \u2014 <name>": swaps the name part of the tab title, whatever name it showed before.
let titleName = "Volume Gallery";
function setTitleName(name) {
  const suffix = ` \u2014 ${titleName}`;
  if (document.title.endsWith(suffix)) document.title = document.title.slice(0, -suffix.length) + ` \u2014 ${name}`;
  titleName = name;
}

export async function applyBranding() {
  const b = await getBranding();
  const brand = document.querySelector(".rail .brand");
  if (brand) {
    // Already drawn from the cache and unchanged: leave the DOM alone (nothing to flicker).
    if (brand.dataset.sig !== brandSignature(b)) {
      brand.innerHTML = railBrandHtml(b);
      brand.dataset.sig = brandSignature(b);
    }
    brand.removeAttribute("data-pending");
  }
  setTitleName(b.app_name);
  return b;
}

// Login page URL that remembers the page the user was trying to reach (shared links!).
export function loginUrl() {
    const {pathname, search, hash} = window.location;
    if (pathname.endsWith("/login.html")) return "/login.html";
    return `/login.html?next=${encodeURIComponent(pathname + search + hash)}`;
}

// Where to go after signing in: the login URL's `next` parameter, but only if it points
// into this app (otherwise a crafted link could send people to another site).
export function postLoginUrl() {
    const raw = new URLSearchParams(window.location.search).get("next");
    if (!raw) return "/index.html";
    try {
        const url = new URL(raw, window.location.origin);
        if (url.origin !== window.location.origin || url.pathname.endsWith("/login.html")) return "/index.html";
        return url.pathname + url.search + url.hash;
    } catch (_) {
        return "/index.html";
    }
}

// Call (and await) at the top of every page that needs a sign-in, before anything is drawn, so there is no flash of
// content for somebody who is not signed in: it asks the server who is asking (/api/auth/me), and on 401 goes to the
// login page, which remembers where to come back to. A guest of a share link passes without a session.
export async function requireLogin() {
    const me = await loadSession();
    if (me) {
        clearShareSession(); // a real sign-in replaces any guest share session
        return me;
    }
    if (getShareToken()) return null;
    window.location.href = loginUrl();
    // Stop the page's own script here: it would otherwise carry on and, for pages that
    // check the role next, replace this redirect with one to the gallery (losing the link).
    throw new Error(tr("Not signed in: redirecting to the login page"));
}

function _sessionEnded() {
    clearSession();
    window.location.href = loginUrl();
}

// An error the server answered with: the message is in the user's language, `detail` is the server's own text (for code
// that looks at which error it is).
function serverError(detail) {
    return Object.assign(new Error(tm(detail)), {detail});
}

async function request(path, options = {}) {
    const method = (options.method || "GET").toUpperCase();
    const headers = {...(options.headers || {}), ..._authHeaders()};
    if (method !== "GET" && method !== "HEAD") headers[CSRF_HEADER] = CSRF_VALUE;
    const res = await fetch(path, {...options, headers, credentials: "same-origin"});
    if (res.status === 401) {
        _sessionEnded();
        throw new Error(tr("Not authenticated"));
    }
    if (!res.ok) {
        let detail = res.statusText;
        try {
            detail = (await res.json()).detail || detail;
        } catch (_) {
        }
        throw serverError(detail);
    }
    const ct = res.headers.get("content-type") || "";
    return ct.includes("application/json") ? res.json() : res;
}

// XHR-based (not fetch) specifically to get real upload-progress events —
// fetch has no stable cross-browser API for tracking request-body upload
// progress, only response-download progress. onProgress(loaded, total) in
// bytes fires as bytes actually leave the browser; it does NOT track
// server-side processing (that's what /status polling is for, since
// processing happens in a background task after the request already
// returned). Shared by volumes/meshes/point clouds — same upload shape for
// all three.
function _xhrWithProgress(method, path, body, onProgress, headers = {}) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open(method, path);
        for (const [name, value] of Object.entries({..._authHeaders(), [CSRF_HEADER]: CSRF_VALUE, ...headers})) xhr.setRequestHeader(name, value);
        xhr.upload.addEventListener("progress", (evt) => {
            if (evt.lengthComputable && onProgress) onProgress(evt.loaded, evt.total);
        });
        xhr.addEventListener("load", () => {
            if (xhr.status === 401) {
                _sessionEnded();
                reject(new Error(tr("Not authenticated")));
                return;
            }
            let data = null;
            try {
                data = JSON.parse(xhr.responseText);
            } catch (_) {
            }
            if (xhr.status >= 200 && xhr.status < 300) {
                resolve(data);
            } else {
                reject(serverError((data && data.detail) || xhr.statusText || tr("Upload failed")));
            }
        });
        xhr.addEventListener("error", () => reject(new Error(tr("Network error during upload"))));
        xhr.addEventListener("abort", () => reject(new Error(tr("Upload cancelled"))));
        xhr.send(body);
    });
}

// Each big file goes to the server as the raw body of its own request, PUT /api/uploads/<kind>:
// nginx writes such a body to disk exactly once, in the processing directory (the data directory for
// meshes), and the server just renames that file into place. The multipart form is then only
// sent with the small fields and the ids of the staged files (see backend/app/routers/uploads.py).
// A multipart form carrying the files would have to be parsed and spooled to a temp file and copied
// from there. The thumbnail is small and stays in the form.
//   form field -> [upload kind, id field of the create request, ids go out as JSON chunks]
// A stack of slices has one id per file, and a multipart form may carry at most 1000 fields
// (Starlette: "Too many fields"), so those ids are sent as a few fields holding JSON arrays.
const _STAGED_FIELDS = {
    tiff_zip: ["volume", "tiff_upload_id"],
    tiff_files: ["volume", "tiff_upload_manifest", true],
    mesh_file: ["mesh", "mesh_upload_id"],
    pointcloud_file: ["pointcloud", "pointcloud_upload_id"],
    attachment_file: ["attachment", "attachment_upload_id"],
};
const _IDS_PER_FIELD = 500;  // ~35 KB a field, far below Starlette's 1 MB limit on a form field
const _STAGE_CONCURRENCY = 6;  // only matters for stacks of many small slice files (6 = a browser's connections per host over HTTP/1.1)

// File -> upload id of the copy already staged on the server. When the create request is
// refused (slug taken, ...) the form is shown again, and sending it once more must not upload
// a 20 GB file a second time. Forgotten once the server has consumed the upload, or when it says
// it no longer has it (staged uploads that are never claimed expire after a day).
const _stagedIds = new WeakMap();

function _forgetStaged(formData) {
    for (const [key, value] of formData.entries()) {
        if (key in _STAGED_FIELDS && value instanceof File) _stagedIds.delete(value);
    }
}

async function _createWithStaged(formData, send, onProgress) {
    const staged = await _stageFiles(formData, onProgress);
    try {
        const result = await send(staged);
        _forgetStaged(formData);
        return result;
    } catch (err) {
        if (/Unknown or expired upload/.test(err.detail ?? err.message)) _forgetStaged(formData);
        throw err;
    }
}

async function _stageFiles(formData, onProgress) {
    const jobs = [];
    const staged = new FormData();
    for (const [key, value] of formData.entries()) {
        if (key in _STAGED_FIELDS && value instanceof File) {
            jobs.push({file: value, field: key, id: null, loaded: 0});
        } else {
            staged.append(key, value);
        }
    }
    if (jobs.length === 0) return formData;

    const total = jobs.reduce((sum, job) => sum + job.file.size, 0) || 1;
    const report = () => onProgress && onProgress(jobs.reduce((sum, job) => sum + job.loaded, 0) / total);
    let next = 0;
    let failed = false;
    const worker = async () => {
        while (!failed && next < jobs.length) {
            const job = jobs[next++];
            const [kind] = _STAGED_FIELDS[job.field];
            if (_stagedIds.has(job.file)) {  // already on the server from an earlier attempt
                job.id = _stagedIds.get(job.file);
                job.loaded = job.file.size;
                report();
                continue;
            }
            let res;
            try {
                res = await _xhrWithProgress(
                    "PUT", `/api/uploads/${kind}?name=${encodeURIComponent(job.file.name)}`, job.file,
                    (loaded) => { job.loaded = loaded; report(); },
                    {"Content-Type": "application/octet-stream"},
                );
            } catch (err) {
                failed = true;  // the other workers take no further files
                throw err;
            }
            job.id = res.upload_id;
            _stagedIds.set(job.file, job.id);
            job.loaded = job.file.size;
            report();
        }
    };
    await Promise.all(Array.from({length: Math.min(_STAGE_CONCURRENCY, jobs.length)}, worker));
    const manifests = new Map();
    for (const job of jobs) {  // keeps the files' order
        const [, idField, chunked] = _STAGED_FIELDS[job.field];
        if (!chunked) {
            staged.append(idField, job.id);
        } else if (manifests.has(idField)) {
            manifests.get(idField).push(job.id);
        } else {
            manifests.set(idField, [job.id]);
        }
    }
    for (const [idField, ids] of manifests) {
        for (let i = 0; i < ids.length; i += _IDS_PER_FIELD) {
            staged.append(idField, JSON.stringify(ids.slice(i, i + _IDS_PER_FIELD)));
        }
    }
    return staged;
}

function _uploadWithProgress(path, formData, onProgress) {
    return _createWithStaged(formData, (staged) => _xhrWithProgress("POST", path, staged, null), onProgress);
}

// URL segment of each asset kind's API (used by the kind-agnostic thumbnail calls)
const ASSET_API = {project: "projects", volume: "volumes", mesh: "meshes", pointcloud: "pointclouds"};

export const api = {
    // Signs in: the server answers with the session cookie (and {username, role}); nothing to store here.
    // `remember` = "keep me signed in" (the cookie then outlives the browser session).
    async login(username, password, remember = false) {
        const body = new URLSearchParams({username, password});
        if (remember) body.set("remember", "true");
        const res = await fetch("/api/auth/login", {method: "POST", body, credentials: "same-origin", headers: {[CSRF_HEADER]: CSRF_VALUE}});
        if (!res.ok) {
            let detail = tr("Login failed");
            try {
                detail = (await res.json()).detail || detail;
            } catch (_) {
            }
            throw serverError(detail);
        }
        return res.json();
    },

    // Before signing in: {desktop: true} in the desktop edition, where the launcher signs the browser in (no password).
    async authMode() {
        const res = await fetch("/api/auth/mode", {credentials: "same-origin"});
        return res.ok ? res.json() : {desktop: false};
    },

    me() {
        return request("/api/users/me");
    },
    // Changes the signed-in user's own password. The server ends all the user's sessions and gives this browser a new
    // cookie, so it stays signed in; other browsers have to sign in again.
    changePassword(currentPassword, newPassword) {
        return request("/api/users/me/password", {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({current_password: currentPassword, new_password: newPassword}),
        });
    },

    // thumbnails — kind is "project" | "volume" | "mesh" | "pointcloud"
    uploadThumbnail(kind, id, file) {
        const fd = new FormData();
        fd.append("thumbnail_file", file);
        return request(`/api/${ASSET_API[kind]}/${encodeURIComponent(id)}/thumbnail`, {method: "POST", body: fd});
    },
    deleteThumbnail(kind, id) {
        return request(`/api/${ASSET_API[kind]}/${encodeURIComponent(id)}/thumbnail`, {method: "DELETE"});
    },
    // The URL of a thumbnail for an <img>: the browser sends the session cookie itself. Only a guest (bearer header,
    // which an <img> cannot send) gets the image fetched and handed out as a blob: URL; null when it cannot be read.
    async thumbnailUrl(kind, id) {
        if (!isGuestSession()) return `/api/${ASSET_API[kind]}/${encodeURIComponent(id)}/thumbnail`;
        try {
            const res = await request(`/api/${ASSET_API[kind]}/${encodeURIComponent(id)}/thumbnail`);
            return URL.createObjectURL(await res.blob());
        } catch (_) {
            return null;
        }
    },

    // item details (title, description, tags) — editor / admin. `payload` holds only the fields to change.
    // (Where an item sits in the person's own folders is api.moveItem.)
    updateAsset(kind, id, payload) {
        return request(`/api/${ASSET_API[kind]}/${id}`, {
            method: "PATCH",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify(payload),
        });
    },

    // saved ways of showing a volume (camera paths, turntables, slice sweeps): all in the database, with the same rules
    // as the bookmarks below. Private to the maker unless public (is_public); every read returns
    // {id, name, spec, is_public, mine, can_edit, short_links, created_by_name, ...}. The list holds the caller's own
    // paths and the public ones. Saving needs an account (not a share-link guest).
    listVolumePaths(volumeId) {
        return request(`/api/volumes/${volumeId}/paths`);
    },
    getVolumePath(volumeId, pathId) {
        return request(`/api/volumes/${volumeId}/paths/${pathId}`);
    },
    createVolumePath(volumeId, {name, spec, is_public = false}) {
        return request(`/api/volumes/${volumeId}/paths`, {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({name, spec, is_public}),
        });
    },
    // is_public left out (undefined) = the visibility stays as it is
    updateVolumePath(volumeId, pathId, {name, spec, is_public}) {
        return request(`/api/volumes/${volumeId}/paths/${pathId}`, {
            method: "PUT",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({name, spec, is_public}),
        });
    },
    // rename and/or make public / private, without sending the path again
    patchVolumePath(volumeId, pathId, {name, is_public}) {
        return request(`/api/volumes/${volumeId}/paths/${pathId}`, {
            method: "PATCH",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({name, is_public}),
        });
    },
    // resolves with {ok, revoked_links}: the short links that opened it are disabled
    deleteVolumePath(volumeId, pathId) {
        return request(`/api/volumes/${volumeId}/paths/${pathId}`, {method: "DELETE"});
    },

    // bookmarks: saved views of a volume, all in the database. A bookmark is private to its maker unless it is public
    // (is_public); every read returns {id, name, spec, is_public, mine, can_edit, created_by_name, ...}. The list holds
    // the caller's own bookmarks and the public ones. Making one needs an account (not a share-link guest).
    listVolumeBookmarks(volumeId) {
        return request(`/api/volumes/${volumeId}/bookmarks`);
    },
    getVolumeBookmark(volumeId, id) {
        return request(`/api/volumes/${volumeId}/bookmarks/${id}`);
    },
    createVolumeBookmark(volumeId, {name, spec, is_public = false}) {
        return request(`/api/volumes/${volumeId}/bookmarks`, {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({name, spec, is_public}),
        });
    },
    // is_public left out (undefined) = the visibility stays as it is
    updateVolumeBookmark(volumeId, id, {name, spec, is_public}) {
        return request(`/api/volumes/${volumeId}/bookmarks/${id}`, {
            method: "PUT",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({name, spec, is_public}),
        });
    },
    // rename and/or make public / private, without sending the view again
    patchVolumeBookmark(volumeId, id, {name, is_public}) {
        return request(`/api/volumes/${volumeId}/bookmarks/${id}`, {
            method: "PATCH",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({name, is_public}),
        });
    },
    // resolves with {ok, revoked_links}: the short links that opened it are disabled
    deleteVolumeBookmark(volumeId, id) {
        return request(`/api/volumes/${volumeId}/bookmarks/${id}`, {method: "DELETE"});
    },

    // projects: the base unit of the gallery (a report, attachments and datasets). Reading: whoever was given the
    // project; writing: editor / admin. A project is {id, slug, title, description, tags, has_thumbnail, has_report,
    // dataset_count, datasets: [{type, id, title, status, has_thumbnail, ...}]}.
    listProjects() {
        return request("/api/projects");
    },
    getProject(id) {
        return request(`/api/projects/${id}`);
    },
    createProject({title, description = "", tags = [], slug = null}) {
        return request("/api/projects", {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({title, description, tags, slug}),
        });
    },
    updateProject(id, payload) {
        return request(`/api/projects/${id}`, {
            method: "PATCH",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify(payload),
        });
    },
    // A project that still has datasets is only deleted with deleteDatasets = true (and then they go with it).
    deleteProject(id, deleteDatasets = false) {
        return request(`/api/projects/${id}${deleteDatasets ? "?delete_datasets=true" : ""}`, {method: "DELETE"});
    },
    listProjectAccess(id) {
        return request(`/api/projects/${id}/access`);
    },
    // canProcess: the person may also make filtered copies of the project's volumes (a reader needs it; editors always may)
    grantProjectAccess(id, userId, canProcess = false) {
        return request(`/api/projects/${id}/access`, {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({user_id: userId, can_process: canProcess}),
        });
    },
    setProjectProcessAccess(id, userId, canProcess) {
        return request(`/api/projects/${id}/access/${userId}`, {
            method: "PATCH",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({can_process: canProcess}),
        });
    },
    revokeProjectAccess(id, userId) {
        return request(`/api/projects/${id}/access/${userId}`, {method: "DELETE"});
    },

    // The person's OWN folders: only they see them, they never give anybody access to anything. A folder is
    // {id, name, parent_id}; an item (project / volume / mesh / pointcloud) sits in at most one of them.
    listFolders() {
        return request("/api/folders");
    },
    createFolder(name, parentId = null) {
        return request("/api/folders", {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({name, parent_id: parentId}),
        });
    },
    updateFolder(id, payload) { // {name?, parent_id?}; parent_id: null = top level
        return request(`/api/folders/${id}`, {
            method: "PATCH",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify(payload),
        });
    },
    deleteFolder(id) {
        return request(`/api/folders/${id}`, {method: "DELETE"});
    },
    // [{item_type, item_id, folder_id}] of everything the person has filed
    listFolderItems() {
        return request("/api/folders/items");
    },
    // Files an item (itemType: "project" | "volume" | "mesh" | "pointcloud") in one of the person's folders;
    // folderId null takes it out again (back to the top level).
    moveItem(itemType, itemId, folderId) {
        return request("/api/folders/items", {
            method: "PUT",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({item_type: itemType, item_id: itemId, folder_id: folderId}),
        });
    },

    // share links (editor / admin)
    suggestShareCode() {
        return request("/api/shares/suggest");
    },
    listShares(assetType, assetId) {
        const q = new URLSearchParams();
        if (assetType) q.set("asset_type", assetType);
        if (assetId != null) q.set("asset_id", String(assetId));
        return request(`/api/shares?${q.toString()}`);
    },
    createShare(payload) {
        return request("/api/shares", {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify(payload),
        });
    },
    deleteShare(shareId) {
        return request(`/api/shares/${shareId}`, {method: "DELETE"});
    },

    // administration: every share link with its statistics (admin), and disk usage
    adminShares() {
        return request("/api/admin/shares");
    },
    // the audit log, newest first: filters { action, actor, target, ip }, before = the previous page's next_before
    adminAudit({limit = 100, before = null, action = "", actor = "", target = "", ip = ""} = {}) {
        const q = new URLSearchParams({limit});
        if (before) q.set("before", before);
        for (const [k, v] of Object.entries({action, actor, target, ip})) if (v && v.trim()) q.set(k, v.trim());
        return request(`/api/admin/audit?${q}`);
    },
    adminStorage(refresh = false) {
        return request(`/api/admin/storage${refresh ? "?refresh=true" : ""}`);
    },
    // what one asset takes on disk (editor / admin); assetType is volume | mesh | pointcloud
    assetStorage(assetType, assetId, refresh = false) {
        return request(`/api/storage/${encodeURIComponent(assetType)}/${encodeURIComponent(assetId)}${refresh ? "?refresh=true" : ""}`);
    },


    // volumes
    listVolumes() {
        return request("/api/volumes");
    },
    getVolume(id) {
        return request(`/api/volumes/${id}`);
    },
    // XHR-based (not fetch) specifically to get real upload-progress events —
    // see _uploadWithProgress above for why.
    createVolumeWithProgress(formData, onProgress) {
        return _uploadWithProgress("/api/volumes", formData, onProgress);
    },
    deleteVolume(id) {
        return request(`/api/volumes/${id}`, {method: "DELETE"});
    },
    uploadMesh(id, formData) {
        return _createWithStaged(
            formData, (staged) => request(`/api/volumes/${id}/mesh`, {method: "POST", body: staged}),
        );
    },
    // The volume's intensity histogram (JSON), or null when it has none yet.
    async volumeHistogram(id) {
        try {
            return await (await request(`/api/volumes/${id}/histogram`));
        } catch (err) {
            console.debug("No histogram for this volume:", err.message);
        }
    },
    volumeDataAccessUrl(id, minLevel) {
        const qs = minLevel != null ? `?min_level=${encodeURIComponent(minLevel)}` : "";
        return request(`/api/volumes/${id}/volume-data-access-url${qs}`);
    },
    // Signed base URL for the slice views: one finished plane per request (backend/app/helpers/slices.py)
    sliceAccessUrl(id) {
        return request(`/api/volumes/${id}/slice-access-url`);
    },
    // What the viewer starts with (isoValue, ramp: fractions of the histogram's range) and the volume's shape,
    // from the slice endpoint; null when it cannot be had (the viewer then keeps its own defaults).
    async sliceInfo(id) {
        try {
            const { url } = await api.sliceAccessUrl(id);
            const res = await fetch(`${url}info`);
            return res.ok ? await res.json() : null;
        } catch (err) {
            console.debug("No slice info for this volume:", err.message);
            return null;
        }
    },
    meshAccessUrl(id) {
        return request(`/api/volumes/${id}/mesh-access-url`);
    },
    volumeMeshViewUrl(id) {
        return request(`/api/volumes/${id}/mesh-view-url`);
    },
    listAccess(id) {
        return request(`/api/volumes/${id}/access`);
    },
    grantAccess(id, userId, canDownload) {
        return request(`/api/volumes/${id}/access`, {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({user_id: userId, can_download: !!canDownload}),
        });
    },
    revokeAccess(id, userId) {
        return request(`/api/volumes/${id}/access/${userId}`, {method: "DELETE"});
    },

    // meshes
    listMeshes() {
        return request("/api/meshes");
    },
    getMesh(id) {
        return request(`/api/meshes/${id}`);
    },
    createMeshWithProgress(formData, onProgress) {
        return _uploadWithProgress("/api/meshes", formData, onProgress);
    },
    deleteMesh(id) {
        return request(`/api/meshes/${id}`, {method: "DELETE"});
    },
    meshNxzAccessUrl(id) {
        return request(`/api/meshes/${id}/mesh-access-url`);
    },
    meshDownloadAccessUrl(id) {
        return request(`/api/meshes/${id}/download-access-url`);
    },
    listMeshAccess(id) {
        return request(`/api/meshes/${id}/access`);
    },
    grantMeshAccess(id, userId, canDownload) {
        return request(`/api/meshes/${id}/access`, {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({user_id: userId, can_download: !!canDownload}),
        });
    },
    revokeMeshAccess(id, userId) {
        return request(`/api/meshes/${id}/access/${userId}`, {method: "DELETE"});
    },

    // point clouds
    listPointClouds() {
        return request("/api/pointclouds");
    },
    getPointCloud(id) {
        return request(`/api/pointclouds/${id}`);
    },
    createPointCloudWithProgress(formData, onProgress) {
        return _uploadWithProgress("/api/pointclouds", formData, onProgress);
    },
    deletePointCloud(id) {
        return request(`/api/pointclouds/${id}`, {method: "DELETE"});
    },
    pointCloudOctreeAccessUrl(id) {
        return request(`/api/pointclouds/${id}/octree-access-url`);
    },
    pointCloudDownloadAccessUrl(id) {
        return request(`/api/pointclouds/${id}/download-access-url`);
    },
    listPointCloudAccess(id) {
        return request(`/api/pointclouds/${id}/access`);
    },
    grantPointCloudAccess(id, userId, canDownload) {
        return request(`/api/pointclouds/${id}/access`, {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({user_id: userId, can_download: !!canDownload}),
        });
    },
    revokePointCloudAccess(id, userId) {
        return request(`/api/pointclouds/${id}/access/${userId}`, {method: "DELETE"});
    },

    // the report page of a project. Reading: anybody who can see the project; writing: editor / admin.
    // getReport resolves with {markdown, updated_at, updated_by_name, attachments, can_download}.
    getReport(projectId) {
        return request(`/api/projects/${projectId}/report`);
    },
    saveReport(projectId, markdown) {
        return request(`/api/projects/${projectId}/report`, {
            method: "PUT",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({markdown}),
        });
    },
    listReportImages(projectId) {
        return request(`/api/projects/${projectId}/report/images`);
    },
    uploadReportImage(projectId, file) {
        const fd = new FormData();
        fd.append("file", file);
        return request(`/api/projects/${projectId}/report/images`, {method: "POST", body: fd});
    },
    deleteReportImage(projectId, imageId) {
        return request(`/api/projects/${projectId}/report/images/${imageId}`, {method: "DELETE"});
    },
    // A report's image, for an <img>: the plain URL (the cookie goes along), or for a guest of a share link (bearer
    // header, which an <img> cannot send) a blob: URL. Null when it cannot be read.
    async reportImageUrl(projectId, imageId) {
        if (!isGuestSession()) return `/api/projects/${projectId}/report/images/${imageId}`;
        try {
            const res = await request(`/api/projects/${projectId}/report/images/${imageId}`);
            return URL.createObjectURL(await res.blob());
        } catch (_) {
            return null;
        }
    },

    // files attached to a project. One file per call; `onProgress` gets the share (0..1) sent so far.
    listAttachments(projectId) {
        return request(`/api/projects/${projectId}/attachments`);
    },
    uploadAttachment(projectId, file, description, onProgress) {
        const fd = new FormData();
        fd.append("attachment_file", file);
        fd.append("description", description || "");
        return _uploadWithProgress(`/api/projects/${projectId}/attachments`, fd, onProgress);
    },
    updateAttachment(projectId, attachmentId, payload) {
        return request(`/api/projects/${projectId}/attachments/${attachmentId}`, {
            method: "PATCH",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify(payload),
        });
    },
    deleteAttachment(projectId, attachmentId) {
        return request(`/api/projects/${projectId}/attachments/${attachmentId}`, {method: "DELETE"});
    },
    attachmentAccessUrl(projectId, attachmentId) {
        return request(`/api/projects/${projectId}/attachments/${attachmentId}/download-url`);
    },
    // All the files of a project in one ZIP (made while it downloads): resolves with {url} for startDownload()
    // A short-lived link to show the file in the browser (only when the attachment's `preview` is not empty).
    attachmentPreviewUrl(projectId, attachmentId) {
        return request(`/api/projects/${projectId}/attachments/${attachmentId}/preview-url`);
    },
    attachmentsZipAccessUrl(projectId) {
        return request(`/api/projects/${projectId}/attachments-zip-url`);
    },

    // processing tasks (the Processing page). A task is {id, kind, volume_id, volume_title, params, status
    // (queued | running | ready | failed | expired), progress_done, progress_total, result_bytes, expires_at, ...}.
    listTasks() {
        return request("/api/processing/tasks");
    },
    // Uploaded datasets converting now or finished recently (the uploader's own; editors see all)
    listImports() {
        return request("/api/processing/imports");
    },
    // Dual dataset comparison (routers/comparisons.py): two volumes of a project and how B is aligned to A
    listComparisons({projectId = null, volumeId = null} = {}) {
        const q = new URLSearchParams();
        if (projectId != null) q.set("project_id", String(projectId));
        if (volumeId != null) q.set("volume_id", String(volumeId));
        const qs = q.toString();
        return request(`/api/comparisons${qs ? `?${qs}` : ""}`);
    },
    getComparison(id) {
        return request(`/api/comparisons/${encodeURIComponent(id)}`);
    },
    createComparison({volumeAId, volumeBId, title = null}) {
        return request("/api/comparisons", {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({volume_a_id: volumeAId, volume_b_id: volumeBId, title}),
        });
    },
    updateComparison(id, payload) {
        return request(`/api/comparisons/${encodeURIComponent(id)}`, {
            method: "PATCH",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify(payload),
        });
    },
    deleteComparison(id) {
        return request(`/api/comparisons/${encodeURIComponent(id)}`, {method: "DELETE"});
    },
    // Automatic registration (a processing task): {start?, mode?, metric: "ncc"|"mi", quality: "fast"|"fine"};
    // resolves with the task (while one of the comparison runs, that one)
    registerComparison(id, body) {
        return request(`/api/comparisons/${encodeURIComponent(id)}/register`, {
            method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body),
        });
    },
    listRegistrations(id) {
        return request(`/api/comparisons/${encodeURIComponent(id)}/registrations`);
    },
    getTask(id) {
        return request(`/api/processing/tasks/${id}`);
    },
    deleteTask(id) {
        return request(`/api/processing/tasks/${id}`, {method: "DELETE"});
    },
    taskAccessUrl(id) {
        return request(`/api/processing/tasks/${id}/download-url`);
    },
    // TIFF stacks: the levels a volume can be exported at, and asking for one (resolves with the task; when the
    // same stack is already being made or kept, that task)
    tiffExportOptions(volumeId) {
        return request(`/api/processing/tiff-export/${volumeId}`);
    },
    requestTiffExport(volumeId, level) {
        return request(`/api/processing/tiff-export/${volumeId}`, {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({level}),
        });
    },

    // Filtered copies: a new volume in the same project made by applying the Filter layout's chain to every slice.
    // filterVolumeOptions: {can_process, default_level, levels: [{level, dimensions, estimated_bytes, allowed, reason}], quota};
    // createFilterVolume resolves with the task (task.volume_id is the new volume; follow it with getTask(id)).
    filterVolumeOptions(volumeId) {
        return request(`/api/processing/filter-volume/${volumeId}`);
    },
    // How long a copy would take (a sample slice is filtered on the server) and how big it would be: {seconds, estimated_bytes, allowed, reason}
    estimateFilterVolume(volumeId, body) {
        return request(`/api/processing/filter-volume/${volumeId}/estimate`, {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify(body),
        });
    },
    // Editors: every filtered copy with its size, owner and expiry, and the totals per person and per project
    filterUsage() {
        return request("/api/processing/filter-usage");
    },
    pinFilterCopy(volumeId, pinned) {
        return request(`/api/processing/filter-copies/${volumeId}`, {
            method: "PATCH",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({pinned}),
        });
    },
    createFilterVolume(volumeId, body) {
        return request(`/api/processing/filter-volume/${volumeId}`, {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify(body),
        });
    },

    // Meshes made from a volume: the surface of a threshold range, found by the server (a new mesh in the same project).
    // volumeMeshOptions: {can_process, data_type, data_min, data_max, unit, default_level, levels: [{level, dimensions,
    // voxel_size, voxels}], max_faces, max_target_faces, limit_seconds}; estimateVolumeMesh: {fraction, faces, pieces,
    // seconds, inside_volume, allowed, reason}; createVolumeMesh resolves with the task (task.params.mesh_id is the new mesh).
    volumeMeshOptions(volumeId) {
        return request(`/api/processing/volume-mesh/${volumeId}`);
    },
    estimateVolumeMesh(volumeId, body) {
        return request(`/api/processing/volume-mesh/${volumeId}/estimate`, {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify(body),
        });
    },
    createVolumeMesh(volumeId, body) {
        return request(`/api/processing/volume-mesh/${volumeId}`, {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify(body),
        });
    },

    // Named regions of interest of a volume (Tools > Regions): {id, volume_id, name, kind: "box" | "ellipsoid" | "cylinder",
    // spec: {center, half, axis}, color, description, visible, stats: {count, mean, volume, level, voxel_size, unit,
    // computed_at} | null, stats_state: "none" | "ready" | "queued" | "running" | "failed", stats_error, task_id, progress,
    // mine, can_edit, created_by_name, created_at, updated_at}. The shape is in voxel coordinates of level 0.
    // computeRegionStats resolves with the region: computed (a small one) or with a task on its way (a large one).
    listRegions(volumeId) {
        return request(`/api/volumes/${volumeId}/regions`);
    },
    getRegion(volumeId, regionId) {
        return request(`/api/volumes/${volumeId}/regions/${regionId}`);
    },
    // A grown region's voxels on its slice: {plane, index, level, scale, u0, v0, width, height, runs}.
    // A region grown through the volume: its voxels on one slice ({plane: "xy" | "xz" | "yz", index: a voxel of level 0}).
    // Statistics (backend/app/routers/stats.py): the catalogue of what there is, and the statistics of a saved region
    // ({selection: {region_id}, level, keys}) or of a shape given here ({selection: {kind, spec}, level, keys}).
    statsCatalogue() {
      return request("/api/stats/catalogue");
    },
    volumeStats(volumeId, body) {
      return request(`/api/volumes/${volumeId}/stats`, { method: "POST", body: JSON.stringify(body) });
    },
    getRegionMask(volumeId, regionId, level = 0, slice = null) {
        const q = slice ? `plane=${slice.plane}&index=${slice.index}` : `level=${level}`;
        return request(`/api/volumes/${volumeId}/regions/${regionId}/mask?${q}`);
    },
    createRegion(volumeId, body) {
        return request(`/api/volumes/${volumeId}/regions`, {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify(body),
        });
    },
    updateRegion(volumeId, regionId, patch) {
        return request(`/api/volumes/${volumeId}/regions/${regionId}`, {
            method: "PATCH",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify(patch),
        });
    },
    deleteRegion(volumeId, regionId) {
        return request(`/api/volumes/${volumeId}/regions/${regionId}`, {method: "DELETE"});
    },
    // (`groups`: which statistics besides the basic ones, js/slice/stats-catalogue.js GROUPS; `referenceId`: the region that
    // SNR and CNR compare with)
    computeRegionStats(volumeId, regionId, level = 0, {groups = [], referenceId = null} = {}) {
        return request(`/api/volumes/${volumeId}/regions/${regionId}/stats`, {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({level, groups, reference_id: referenceId}),
        });
    },
    // Pores (Tools > Pores): an analysis is a region of kind "pores" (listRegions, deleteRegion, ...). startPores resolves with
    // it, queued; getPores with {region_id, summary, histogram, profile, thickness, spatial}; poreRows with a page of the table
    // {total, offset, rows: [{id, voxels, volume, diameter, center, mean, axes, edge, ...}]}, with `table` "throats" of the pore
    // network's {id, a, b, area, inscribed, length, center}; poresCsv with {url} of a whole table; poresMethods with {porespy}.
    startPores(volumeId, body) {
        return request(`/api/volumes/${volumeId}/pores`, {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify(body),
        });
    },
    getPores(volumeId, regionId) {
        return request(`/api/volumes/${volumeId}/pores/${regionId}`);
    },
    poresMethods(volumeId) {
        return request(`/api/volumes/${volumeId}/pores/methods`);
    },
    poreRows(volumeId, regionId, {table = "pores", sort = "id", descending = false, offset = 0, limit = 50} = {}) {
        return request(`/api/volumes/${volumeId}/pores/${regionId}/${table === "throats" ? "throats" : "rows"}?sort=${sort}&descending=${descending}&offset=${offset}&limit=${limit}`);
    },
    poresCsv(volumeId, regionId, table = "pores") {
        return request(`/api/volumes/${volumeId}/pores/${regionId}/csv?table=${table}`, {method: "POST"});
    },
    // Where the regions' label images are (OME-Zarr, for the 3D view): {labels: a URL with a token in it, expires_in_minutes}.
    regionFiles(volumeId) {
        return request(`/api/volumes/${volumeId}/regions/files`);
    },
    // A region as a file ({format: "nrrd" | "tiff" (a ZIP of TIFF slices) | "object" (its shape, .vgobj), level}), or with no region every region as OME-Zarr labels in a
    // ZIP ("zarr") or every shape in one .vgobj ("object"): resolves with {url, voxels, left_out}; the URL (with a token in it) downloads the file.
    exportRegion(volumeId, regionId, body) {
        return request(`/api/volumes/${volumeId}/regions/${regionId == null ? "" : `${regionId}/`}export`, {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify(body),
        });
    },
    // A label volume (TIFF, a ZIP of TIFF slices, NRRD / Slicer .seg.nrrd, NIfTI) whose labels become regions, or a VG object
    // (.vgobj) whose shapes do: resolves with the task.
    importRegions(volumeId, file, onProgress) {
        const fd = new FormData();
        fd.append("file", file);
        return _uploadWithProgress(`/api/volumes/${volumeId}/regions/import`, fd, onProgress);
    },

    // The report of a project as a PDF: resolves with the task (a PDF in the same font that is already waiting or being
    // made is returned instead of a second one). `font` is an id from reportPdfFonts() (omitted: the server's default).
    // Follow the task with getTask(id) and fetch the file with taskAccessUrl(id).
    reportPdfFonts() {
        return request("/api/processing/report-pdf-fonts");   // {default, fonts: [{id, label}]}
    },
    requestReportPdf(projectId, font) {
        return request(`/api/processing/report-pdf/${projectId}`, font ? {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify({font}),
        } : {method: "POST"});
    },

    // users (admin)
    listUsers() {
        return request("/api/users");
    },
    // Creates an account without a password: resolves with { user, token, purpose, expires_at }; the user
    // sets the password with the link passwordLinkUrl(token) (one use).
    createUser(payload) {
        return request("/api/users", {
            method: "POST",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify(payload),
        });
    },
    updateUser(id, payload) {
        return request(`/api/users/${id}`, {
            method: "PATCH",
            headers: {"Content-Type": "application/json"},
            body: JSON.stringify(payload),
        });
    },
    // A new one-time link to set the password of a user (a new account that has none, or a reset); the
    // earlier links of the user stop working. Resolves like createUser.
    createPasswordLink(id) {
        return request(`/api/users/${id}/password-link`, {method: "POST"});
    },
    deleteUser(id) {
        return request(`/api/users/${id}`, {method: "DELETE"});
    },

    // setting a password from a link (no sign-in: the link is the credential)
    checkPasswordLink(token) {
        return publicPost("/api/auth/set-password/check", {token});
    },
    // Sets the password, uses the link up and resolves with a session like login() does.
    setPasswordWithLink(token, password) {
        return publicPost("/api/auth/set-password", {token, password});
    },
};

// Starts the download behind an access URL the server handed out (api.attachmentAccessUrl, api.taskAccessUrl, ...).
// The browser saves the file under the name the server gives it; the page stays where it is.
export function startDownload(access) {
    const target = safeUrl(access && access.url);
    if (!target) throw new Error(tr("The server returned an invalid download link."));
    window.location.href = target;
}

// The link to hand to a user (the token is in the fragment: it is not sent to the server by the browser,
// so it stays out of access logs and referrers).
export function passwordLinkUrl(token) {
    return `${window.location.origin}/set-password.html#token=${encodeURIComponent(token)}`;
}

async function publicPost(path, body) {
    const res = await fetch(path, {
        method: "POST", credentials: "same-origin",
        headers: {"Content-Type": "application/json", [CSRF_HEADER]: CSRF_VALUE}, body: JSON.stringify(body),
    });
    if (!res.ok) {
        let detail = tr("Request failed ({status})", { status: res.status });
        try {
            const d = (await res.json()).detail;
            detail = typeof d === "string" ? d : Array.isArray(d) ? d.map((e) => e.msg).join("; ") : detail;
        } catch (_) {
        }
        throw serverError(detail);
    }
    return res.json();
}

// Theme preference: "light" | "dark" | absent (= follow the OS setting). Kept in localStorage, so it holds on every
// page and in every tab of this browser, and across visits.
// Keep THEME_KEY in sync with js/theme-init.js, which applies it before first paint.
const THEME_KEY = "vg_theme";
const isThemeChoice = (v) => v === "light" || v === "dark";

function readStoredTheme() {
    try {
        const v = localStorage.getItem(THEME_KEY);
        if (isThemeChoice(v)) return v;
        // Older versions kept the choice in sessionStorage by mistake (it then held for one page only): take it over.
        const old = sessionStorage.getItem(THEME_KEY);
        if (isThemeChoice(old)) {
            localStorage.setItem(THEME_KEY, old);
            sessionStorage.removeItem(THEME_KEY);
            return old;
        }
    } catch (_) { /* storage unavailable: follow the OS */ }
    return null;
}

function applyTheme(pref) {
    if (isThemeChoice(pref)) document.documentElement.dataset.theme = pref;
    else delete document.documentElement.dataset.theme;
}

export function getThemePref() {
    return readStoredTheme() || "system";
}

export function setThemePref(pref) {
    try {
        if (isThemeChoice(pref)) localStorage.setItem(THEME_KEY, pref); else localStorage.removeItem(THEME_KEY);
    } catch (_) { /* cannot be remembered: it still applies to this page */ }
    applyTheme(pref);
}

const THEME_ORDER = ["light", "system", "dark"]; // switch positions, left to right

export function wireTheme() {
    const sw = document.querySelector(".theme-switch");
    if (!sw) return;
    const buttons = [...sw.querySelectorAll("button[data-theme-pref]")];
    const sync = () => {
        const cur = getThemePref();
        sw.dataset.pos = String(THEME_ORDER.indexOf(cur));
        buttons.forEach((b) => {
            const on = b.dataset.themePref === cur;
            b.setAttribute("aria-checked", String(on));
            b.tabIndex = on ? 0 : -1;
        });
    };
    const choose = (pref) => {
        setThemePref(pref);
        sync();
    };
    buttons.forEach((b) => b.addEventListener("click", () => choose(b.dataset.themePref)));
    // Another tab changed it: follow along here too.
    window.addEventListener("storage", (e) => {
        if (e.key !== THEME_KEY && e.key !== null) return;
        applyTheme(getThemePref());
        sync();
    });
    sw.addEventListener("keydown", (e) => {
        const step = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1
            : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
        if (!step) return;
        e.preventDefault();
        const i = (THEME_ORDER.indexOf(getThemePref()) + step + THEME_ORDER.length) % THEME_ORDER.length;
        choose(THEME_ORDER[i]);
        buttons[i].focus();
    });
    applyTheme(getThemePref()); // (a choice taken over from sessionStorage above was not seen by theme-init.js)
    sync();
}

export function renderShell(activePage, role, username) {
    // Brand from the cache if there is one; on the very first visit it stays invisible until the
    // server's branding arrives (applyBranding), so the default name never flashes.
    const cachedBrand = getCachedBranding();
    const brandInner = railBrandHtml(cachedBrand || DEFAULT_BRANDING);
    const brandAttrs = cachedBrand ? ` data-sig='${brandSignature(cachedBrand).replace(/'/g, "&#39;")}'` : " data-pending";
    if (cachedBrand) setTitleName(cachedBrand.app_name);
    if (role !== "guest") {
        const navItems = [{href: "/index.html", label: tr("Gallery"), key: "gallery"}];
        if (role === "editor" || role === "admin") {
            navItems.push({href: "/upload.html", label: tr("Upload"), key: "upload"});
        }
        navItems.push({href: "/processing.html", label: tr("Queue"), key: "processing", badge: true});
        // Editors manage the filtered datasets here; for admins it is under Admin, with the disks. The desktop
        // edition has one local admin and no Admin section: Users, Shares and the Audit log are for a shared server.
        if (role === "editor" || (role === "admin" && isDesktop())) {
            navItems.push({href: "/storage.html", label: tr("Storage"), key: "storage"});
        } else if (role === "admin") {
            // Admin-only pages sit under a divider of their own, apart from everyday work.
            navItems.push({divider: tr("Admin")});
            navItems.push({href: "/admin.html", label: tr("Users"), key: "admin"});
            navItems.push({href: "/shares.html", label: tr("Shares"), key: "shares"});
            navItems.push({href: "/storage.html", label: tr("Storage"), key: "storage"});
            navItems.push({href: "/audit.html", label: tr("Audit log"), key: "audit"});
            navItems.push({divider: ""});
        }
        // In a viewer the full Help opens in a new tab, so the viewer keeps its state (the viewer's own
        // Help button shows a small panel next to the view).
        navItems.push({href: "/help.html", label: tr("Help"), key: "help", newTab: window.location.pathname.startsWith("/viewers/")});
        // The desktop edition's local admin has no password to change (the launcher signs it in).
        if (!isDesktop()) navItems.push({href: "/account.html", label: tr("Account"), key: "account"});

        const nav = navItems
            .map(
                (item) =>
                    item.divider !== undefined
                        ? `<div class="nav-divider" role="separator"${item.divider ? "" : " data-plain"}><span class="nav-label">${item.divider}</span></div>`
                        : `<a href="${item.href}" class="${activePage === item.key ? "active" : ""}" title="${item.label}"${item.newTab ? ' target="_blank" rel="noopener"' : ""}>
          <span class="nav-icon">${NAV_ICONS[item.key] || ""}</span>
          <span class="nav-label">${item.label}</span>${item.badge ? `<span class="nav-badge" data-nav-badge="${item.key}" hidden></span>` : ""}
        </a>`
            )
            .join("");
        const isCollapsed = sessionStorage.getItem(RAIL_COLLAPSED_KEY) === "1";

  return `
    <div class="rail${isCollapsed ? " collapsed" : ""}">
      <div class="rail-top">
        <div class="rail-id">
          <div class="brand"${brandAttrs}>${brandInner}</div>
          ${isDesktop() ? "" : `<div class="role-tag">${escapeHtml(tm(role))}</div>`}
        </div>
        <button type="button" class="rail-collapse-btn" id="rail-collapse-btn" title="${isCollapsed ? tr("Expand sidebar") : tr("Minimize sidebar")}" aria-label="${tr("Toggle sidebar")}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="15 18 9 12 15 6"/>
          </svg>
        </button>
        <button type="button" class="rail-toggle" aria-label="${tr("Menu")}" aria-expanded="false" aria-controls="rail-menu">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg>
        </button>
      </div>
      <div class="rail-menu" id="rail-menu">
        <nav>${nav}</nav>
        <div class="spacer"></div>
        ${languageSwitchHtml()}
        <div class="theme-switch" role="radiogroup" aria-label="${tr("Theme")}" data-pos="1">
            <button type="button" role="radio" data-theme-pref="light" aria-label="${tr("Light theme")}" title="${tr("Light")}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>
            </button>
            <button type="button" role="radio" data-theme-pref="system" aria-label="${tr("Follow system theme")}" title="${tr("System (follow PC setting)")}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>
            </button>
            <button type="button" role="radio" data-theme-pref="dark" aria-label="${tr("Dark theme")}" title="${tr("Dark")}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>
            </button>
        </div>
        ${isDesktop() ? "" /* one local account: who is signed in says nothing */ : `<div class="signed-in-as">${tr("Signed in as <strong>{username}</strong>", { username: escapeHtml(username) })}</div>`}
        ${isDesktop() ? "" /* one local user, signed in by the launcher: signing out would only strand them */ : `<button id="logout-btn" title="${tr("Sign out")}" aria-label="${tr("Sign out")}">
          <svg class="logout-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/>
            <polyline points="16 17 21 12 16 7"/>
            <line x1="21" y1="12" x2="9" y2="12"/>
          </svg>
          <span class="logout-label">${tr("Sign out")}</span>
        </button>`}
      </div>
    </div>
  `;
    } else {
     return `
    <div class="rail collapsed">
      <div class="rail-top">
        <div class="rail-id">
          <div class="brand"${brandAttrs}>${brandInner}</div>
        </div>
      </div>
      <div class="rail-menu" id="rail-menu">
        <div class="spacer"></div>
        ${languageSwitchHtml()}
        <div class="theme-switch" role="radiogroup" aria-label="${tr("Theme")}" data-pos="1">
            <button type="button" role="radio" data-theme-pref="light" aria-label="${tr("Light theme")}" title="${tr("Light")}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>
            </button>
            <button type="button" role="radio" data-theme-pref="system" aria-label="${tr("Follow system theme")}" title="${tr("System (follow PC setting)")}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>
            </button>
            <button type="button" role="radio" data-theme-pref="dark" aria-label="${tr("Dark theme")}" title="${tr("Dark")}">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>
            </button>
        </div>
      </div>
    </div>
  `;
    }
}

// Shows how many processing tasks and imports are waiting, running or converting as a badge on the Queue entry of the
// rail. Best effort: a failed request just leaves the badge hidden (or counts only what did answer).
async function updateQueueBadge() {
  const badge = document.querySelector("[data-nav-badge='processing']");
  if (!badge) return;
  const [tasks, imports] = await Promise.all([
    api.listTasks().catch(() => []), api.listImports().catch(() => []),
  ]);
  const active = (Array.isArray(tasks) ? tasks : tasks?.tasks || []).filter((t) => t.status === "queued" || t.status === "running").length
    + (Array.isArray(imports) ? imports : []).filter((i) => i.status === "uploaded" || i.status === "processing").length;
  badge.textContent = String(active);
  badge.hidden = active === 0;
  badge.title = tn(active, "{n} item waiting, running or converting", "{n} items waiting, running or converting");
}

export function wireLogout() {
  wireTheme(); // every page that renders the shell already calls this
  applyBranding();
  updateQueueBadge();
  const rail = document.querySelector(".rail");
  const toggle = document.querySelector(".rail-toggle");
  if (rail && toggle) {
    toggle.addEventListener("click", () => {
      toggle.setAttribute("aria-expanded", String(rail.classList.toggle("open")));
    });
  }
  const collapseBtn = document.getElementById("rail-collapse-btn");
  if (rail && collapseBtn) {
    collapseBtn.addEventListener("click", () => {
      const collapsed = rail.classList.toggle("collapsed");
      sessionStorage.setItem(RAIL_COLLAPSED_KEY, collapsed ? "1" : "0");
      collapseBtn.title = collapsed ? tr("Expand sidebar") : tr("Minimize sidebar");
      // Notify 3D viewers (kiln-render, 3DHOP, Potree) after the width transition
      setTimeout(() => window.dispatchEvent(new Event("resize")), 220);
    });
  }
  const btn = document.getElementById("logout-btn");
  if (btn) {
    btn.addEventListener("click", async () => {
      await signOut();
      window.location.href = "/login.html";
    });
  }
}
