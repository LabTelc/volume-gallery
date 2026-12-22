// The stores of bookmarks and saved paths (js/saved-paths.js): all in the database, private until made public;
// and the delete warning (js/saved-sharing.js).
import test from "node:test";
import assert from "node:assert/strict";

import { createBookmarkStore, createPathStore } from "../js/saved-paths.js";
import { deleteQuestion, deletedMessage, expiryText } from "../js/saved-sharing.js";

globalThis.window = { location: { origin: "https://gallery.example" } };
const memory = new Map();
globalThis.localStorage = {
  getItem: (k) => (memory.has(k) ? memory.get(k) : null),
  setItem: (k, v) => memory.set(k, String(v)),
  removeItem: (k) => memory.delete(k),
};

const SPEC = { options: { mode: "dvr" } };

/** A fake of the bookmark and path calls of api.js (both kinds on the same rows), with the server's rows in `rows`. */
function fakeApi(rows = [], { failNames = [] } = {}) {
  const calls = [];
  let next = rows.reduce((m, r) => Math.max(m, r.id), 0) + 1;
  const api = {
    rows, calls,
    async list() { return rows.map((r) => ({ ...r })); },
    async get(_v, id) {
      const r = rows.find((x) => x.id === Number(id));
      if (!r) throw new Error("Not found");
      return { ...r };
    },
    async create(_v, body) {
      calls.push(["create", body]);
      if (failNames.includes(body.name)) throw new Error("refused");
      const r = { id: next++, name: body.name, spec: body.spec, is_public: !!body.is_public, mine: true, can_edit: true, created_by_name: "me" };
      rows.push(r);
      return { ...r };
    },
    async update(_v, id, body) {
      calls.push(["update", id, body]);
      const r = rows.find((x) => x.id === id);
      Object.assign(r, { name: body.name, spec: body.spec });
      if (body.is_public !== undefined) r.is_public = body.is_public;
      return { ...r };
    },
    async patch(_v, id, body) {
      calls.push(["patch", id, body]);
      const r = rows.find((x) => x.id === id);
      if (body.is_public !== undefined) r.is_public = body.is_public;
      return { ...r };
    },
    async remove(_v, id) {
      calls.push(["delete", id]);
      const [r] = rows.splice(rows.findIndex((x) => x.id === id), 1);
      return { ok: true, revoked_links: r.short_links || 0 };
    },
    async createShare(body) { calls.push(["share", body]); return { url: `https://gallery.example/s/${body.code || "auto"}` }; },
    async deleteShare(id) { calls.push(["deleteShare", id]); },
    async suggestShareCode() { return { suggested_code: "abc123", min_length: 4, max_length: 16 }; },
  };
  // the same rows behind the bookmark calls and the path calls of api.js
  for (const name of ["Bookmark", "Path"]) {
    api[`listVolume${name}s`] = api.list; api[`getVolume${name}`] = api.get; api[`createVolume${name}`] = api.create;
    api[`updateVolume${name}`] = api.update; api[`patchVolume${name}`] = api.patch; api[`deleteVolume${name}`] = api.remove;
  }
  return api;
}

const store = (api, opts = {}) => createBookmarkStore({ api, volumeId: 7, canSave: true, canShortLink: false, ...opts });
const pathStore = (api, opts = {}) => createPathStore({ api, volumeId: 7, canSave: true, canShortLink: false, ...opts });

test("a new bookmark is private unless it is made public", async () => {
  const api = fakeApi();
  const s = store(api);
  assert.equal((await s.save("  Front ", SPEC)).scope, "private");
  assert.equal((await s.save("Side", SPEC, { isPublic: true })).scope, "public");
  assert.deepEqual((await s.list()).map((e) => [e.name, e.scope, e.mine]), [["Front", "private", true], ["Side", "public", true]]);
});

test("saving under the name of one of your own replaces it and keeps the visibility unless told", async () => {
  const api = fakeApi([{ id: 1, name: "Front", spec: SPEC, is_public: true, mine: true, can_edit: true }]);
  const s = store(api);
  const saved = await s.save("front", { options: { mode: "mip" } });
  assert.equal(saved.id, 1);
  assert.equal(saved.isPublic, true);
  assert.deepEqual(api.calls[0].slice(0, 2), ["update", 1]);
  assert.equal(api.calls[0][2].is_public, undefined);
});

test("a bookmark of somebody else with the same name is not replaced", async () => {
  const api = fakeApi([{ id: 1, name: "Front", spec: SPEC, is_public: true, mine: false, can_edit: false, created_by_name: "erin" }]);
  await store(api).save("Front", SPEC);
  assert.equal(api.calls[0][0], "create");
});

test("a guest cannot save, and a bookmark needs a name", async () => {
  await assert.rejects(store(fakeApi(), { canSave: false }).save("x", SPEC), /Sign in/);
  await assert.rejects(store(fakeApi()).save("  ", SPEC), /name/);
});

test("making public / private does not resend the view", async () => {
  const api = fakeApi([{ id: 3, name: "A", spec: SPEC, is_public: false, mine: true, can_edit: true }]);
  const s = store(api);
  const [entry] = await s.list();
  assert.equal((await s.setPublic(entry, true)).scope, "public");
  assert.deepEqual(api.calls[0], ["patch", 3, { is_public: true }]);
});

test("the plain link names the volume and the bookmark", () => {
  const url = new URL(store(fakeApi()).link({ id: 12 }));
  assert.equal(url.origin + url.pathname, "https://gallery.example/viewers/volume.html");
  assert.equal(url.searchParams.get("id"), "7");
  assert.equal(url.searchParams.get("bookmark"), "12");
});

test("a short link is for editors and names the bookmark in its view query", async () => {
  await assert.rejects(store(fakeApi()).shortLink({ id: 5 }), /editors/);
  const api = fakeApi();
  const url = await store(api, { canShortLink: true }).shortLink({ id: 5 }, { code: "front", expiresInMinutes: 60 });
  assert.equal(url, "https://gallery.example/s/front");
  assert.deepEqual(api.calls[0][1], {
    code: "front", asset_type: "volume", asset_id: 7, expires_in_minutes: 60, view_query: "bookmark=5",
  });
});

test("bookmarks kept in the browser by older versions move into the account as private ones", async () => {
  memory.set("vg_bookmarks_v1_7", JSON.stringify([{ id: "a", name: "old one", spec: SPEC }, { id: "b", name: "bad", spec: SPEC }]));
  const api = fakeApi([], { failNames: ["bad"] });
  const s = store(api);
  assert.equal(s.localCount(), 2);
  assert.deepEqual(await s.importLocal(), { moved: 1, left: 1 });
  assert.deepEqual(api.rows.map((r) => [r.name, r.is_public]), [["old one", false]]);
  assert.equal(s.localCount(), 1); // the one the server refused stays
  memory.delete("vg_bookmarks_v1_7");
});

test("deleting resolves with the number of short links that were disabled and the entry knew how many", async () => {
  const api = fakeApi([{ id: 4, name: "A", spec: SPEC, is_public: true, mine: true, can_edit: true, short_links: 2 }]);
  const s = store(api);
  const [entry] = await s.list();
  assert.equal(entry.shortLinks, 2);
  assert.equal(await s.remove(entry), 2);
  assert.deepEqual(api.calls[0], ["delete", 4]);
  assert.equal((await s.list()).length, 0);
});

// ------------------------------------------------------------------------------------------------ paths

test("a saved path is private unless made public, replaces one of yours with the same name, and links with ?play=", async () => {
  const api = fakeApi();
  const s = pathStore(api);
  const spec = { kind: "turntable" };
  const first = await s.save(" Orbit ", spec);
  assert.equal(first.scope, "private");
  const again = await s.save("orbit", { kind: "path", keys: [] }, { isPublic: true });
  assert.equal(again.id, first.id);
  assert.equal(again.scope, "public");
  assert.equal(new URL(s.link(again)).searchParams.get("play"), String(again.id));
  assert.equal(new URL(s.link(again)).searchParams.get("bookmark"), null);
});

test("a short link to a path names it as play=<id>; a guest cannot save", async () => {
  const api = fakeApi();
  await pathStore(api, { canShortLink: true }).shortLink({ id: 9 }, { code: "orbit" });
  assert.equal(api.calls[0][1].view_query, "play=9");
  await assert.rejects(pathStore(fakeApi(), { canSave: false }).save("x", {}), /Sign in to save paths/);
  await assert.rejects(pathStore(fakeApi()).shortLink({ id: 1 }), /editors/);
});

test("paths kept in the browser by older versions move into the account as private ones", async () => {
  memory.set("vg_paths_v1_7", JSON.stringify([{ id: "a", name: "old path", spec: { kind: "turntable" } }]));
  const api = fakeApi();
  const s = pathStore(api);
  assert.equal(s.localCount(), 1);
  assert.deepEqual(await s.importLocal(), { moved: 1, left: 0 });
  assert.deepEqual(api.rows.map((r) => [r.name, r.is_public]), [["old path", false]]);
  assert.equal(s.localCount(), 0);
});

// ------------------------------------------------------------------------------------ the delete warning

test("the delete question warns about public visibility and about short links", () => {
  const plain = { name: "Front", isPublic: false, mine: true, shortLinks: 0 };
  assert.equal(deleteQuestion("saved view", plain), "Delete the saved view \u201cFront\u201d?");
  const q = deleteQuestion("path", { name: "Orbit", isPublic: true, mine: true, shortLinks: 2 });
  assert.match(q, /everybody who can see this volume/);
  assert.match(q, /2 short links \(\/s\/ codes\) stop working/);
  assert.match(deleteQuestion("path", { name: "Orbit", isPublic: false, mine: true, shortLinks: 1 }), /Its short link \(\/s\/ code\) stops working/);
  assert.match(deleteQuestion("saved view", { name: "x", isPublic: true, mine: false, author: "erin", shortLinks: 0 }), /saved view \u201cx\u201d of erin\?/);
});

test("the message after a delete says how many links were disabled", () => {
  assert.equal(deletedMessage("path", { name: "A" }, 0), "Deleted \u201cA\u201d.");
  assert.equal(deletedMessage("path", { name: "A" }, 1), "Deleted \u201cA\u201d. 1 short link was disabled.");
  assert.equal(deletedMessage("path", { name: "A" }, 3), "Deleted \u201cA\u201d. 3 short links were disabled.");
});

// ------------------------------------------------------------------------------------ the short link of an entry

test("an entry carries its short link; its address, deleting it and who may make one", async () => {
  const link = { id: 31, code: "front-view", expires_at: "2027-01-01T10:00:00+00:00", never_expires: false, views_count: 4 };
  const api = fakeApi([{ id: 2, name: "A", spec: SPEC, is_public: false, mine: true, can_edit: true, short_links: 1, short_link: link }]);
  const editor = store(api, { canShortLink: true });
  const [entry] = await editor.list();
  assert.deepEqual(entry.shortLink, link);
  assert.equal(editor.shortUrl(entry.shortLink), "https://gallery.example/s/front-view");
  await editor.deleteShortLink(entry.shortLink);
  assert.deepEqual(api.calls.at(-1), ["deleteShare", 31]);
  await assert.rejects(store(api).deleteShortLink(link), /editors/);

  assert.equal(editor.canShortLinkTo({ mine: true, isPublic: false }), true);
  assert.equal(editor.canShortLinkTo({ mine: false, isPublic: true }), true);
  assert.equal(editor.canShortLinkTo({ mine: false, isPublic: false }), false);
  assert.equal(editor.canShortLinkTo({ mine: false, isPublic: false, shortLink: link }), true); // (to see or delete it)
  assert.equal(store(api).canShortLinkTo({ mine: true, isPublic: true }), false);
  assert.equal((await store(fakeApi([{ id: 1, name: "B", spec: SPEC }])).list())[0].shortLink, null);
});

test("the expiry of a short link reads as text", () => {
  assert.equal(expiryText({ never_expires: true }), "Never expires");
  assert.match(expiryText({ never_expires: false, expires_at: "2027-01-01T10:00:00+00:00" }, "en-GB"), /^Expires .*2027/);
  assert.equal(expiryText(null), "");
});

test("the desktop edition's stores say so (the panels then leave out links and public/private)", () => {
  const api = fakeApi();
  assert.equal(createBookmarkStore({ api, volumeId: 1, canSave: true, canShortLink: false, local: true }).local, true);
  assert.equal(createPathStore({ api, volumeId: 1, canSave: true, canShortLink: false, local: true }).local, true);
  assert.equal(createBookmarkStore({ api, volumeId: 1, canSave: true, canShortLink: true }).local, false);
});
