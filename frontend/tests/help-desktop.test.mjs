// The Help page in the desktop edition (one local admin, this computer only): no users, sharing, share links or
// account; a server keeps all of it.
import test from "node:test";
import assert from "node:assert/strict";

globalThis.document = { addEventListener() {} };
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
const { helpPageHtml, pageHint } = await import("../js/help.js");

const topicIds = (html) => [...html.matchAll(/<section class="help-topic" id="([^"]+)"/g)].map((m) => m[1]);
const desk = await helpPageHtml({ role: "admin", branding: {}, desktop: true });
const server = await helpPageHtml({ role: "admin", branding: {} });

test("desktop: no user management, the side menu instead of the account", () => {
  assert.ok(!topicIds(desk).includes("users"));
  assert.match(desk, /<h2>The side menu<\/h2>/);
  assert.match(desk, /<h2>Managing items<\/h2>/);
  assert.doesNotMatch(desk, /Your account|Managing items and access/);
});

test("desktop: nothing about sharing, share links, readers, signing out or roles", () => {
  for (const phrase of [/share link/i, /Give access/, /Sign out/, /Audit log/, /Make public/, /Copy link/, /help-role/, /<em>Public<\/em>/]) {
    assert.doesNotMatch(desk, phrase, String(phrase));
  }
  assert.match(desk, /desktop edition/);
});

test("server admin: unchanged", () => {
  assert.deepEqual(topicIds(server).filter((id) => ["users", "managing", "account"].includes(id)), ["managing", "users", "account"]);
  for (const phrase of [/share links/, /Give access/, /Sign out/, /Audit log/, /Copy link/, /help-role/]) {
    assert.match(server, phrase, String(phrase));
  }
});

test("page notes: desktop wording for the gallery, the project and Manage", () => {
  for (const page of ["gallery", "report", "manage"]) {
    assert.doesNotMatch(pageHint(page, "admin", { desktop: true }), /shar|access/i, page);
    assert.match(pageHint(page, "admin"), /shar|access/i, page);
  }
});

test("read-only viewer: the viewer's introduction and no editing topics", async () => {
  const viewer = await helpPageHtml({ role: "reader", branding: {}, desktop: true });
  assert.match(viewer, /<strong>viewer<\/strong> of the desktop edition/);
  for (const id of ["uploading", "organising", "managing", "users"]) assert.ok(!topicIds(viewer).includes(id), id);
  assert.doesNotMatch(viewer, /nothing has been shared with you|ask an editor|signed in as a/i);
  assert.doesNotMatch(pageHint("gallery", "reader", { desktop: true }), /Manage|shared with you/);
});
