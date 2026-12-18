// The desktop edition (backend/app/desktop.py) has one local admin: the navigation leaves out the Admin section
// (Users, Shares, Audit log), Account, Sign out, the role tag and "Signed in as", and keeps Storage. A server
// keeps all of it.
import test from "node:test";
import assert from "node:assert/strict";

const store = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };

// A fresh api.js whose /api/auth/me answers `me`, signed in.
async function load(me) {
  globalThis.localStorage = store();
  globalThis.sessionStorage = store();
  globalThis.history = { replaceState() {} };
  Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true, writable: true });
  globalThis.window = { location: { hash: "", pathname: "/index.html", search: "", href: "http://127.0.0.1:8765/index.html" } };
  globalThis.fetch = async () => ({
    status: 200, ok: true, statusText: "200",
    headers: { get: () => "application/json" }, json: async () => me, blob: async () => ({}),
  });
  const mod = await import(`../js/api.js?${Math.random()}`);
  await mod.loadSession();
  return mod;
}

const links = (html) => [...html.matchAll(/<a href="([^"]+)"/g)].map((m) => m[1]);

test("server admin: the Admin section with Users, Shares, Storage and Audit log", async () => {
  const { renderShell, isDesktop } = await load({ username: "boss", role: "admin" });
  assert.equal(isDesktop(), false);
  const html = renderShell("gallery", "admin", "boss");
  assert.deepEqual(links(html), ["/index.html", "/upload.html", "/processing.html", "/admin.html", "/shares.html",
    "/storage.html", "/audit.html", "/help.html", "/account.html"]);
  assert.match(html, /<span class="nav-label">Admin<\/span>/);
});

test("desktop admin: no Admin section and no Account; Storage stays", async () => {
  const { renderShell, isDesktop } = await load({ username: "local", role: "admin", desktop: true });
  assert.equal(isDesktop(), true);
  const html = renderShell("gallery", "admin", "local");
  assert.deepEqual(links(html), ["/index.html", "/upload.html", "/processing.html", "/storage.html", "/help.html"]);
  assert.doesNotMatch(html, /<span class="nav-label">Admin<\/span>/);
});

test("server editor: unchanged (Storage, no Admin section)", async () => {
  const { renderShell } = await load({ username: "erin", role: "editor" });
  assert.deepEqual(links(renderShell("gallery", "editor", "erin")),
    ["/index.html", "/upload.html", "/processing.html", "/storage.html", "/help.html", "/account.html"]);
});

test("only a literal true turns desktop mode on", async () => {
  const { isDesktop } = await load({ username: "boss", role: "admin", desktop: "yes" });
  assert.equal(isDesktop(), false);
});

test("desktop: no Sign out button (one local user, signed in by the launcher); a server keeps it", async () => {
  const desk = await load({ username: "local", role: "admin", desktop: true });
  assert.doesNotMatch(desk.renderShell("gallery", "admin", "local"), /id="logout-btn"/);
  const server = await load({ username: "boss", role: "admin" });
  assert.match(server.renderShell("gallery", "admin", "boss"), /id="logout-btn"/);
});

test("desktop: no role tag and no \"Signed in as\"; a server keeps both", async () => {
  const desk = (await load({ username: "local", role: "admin", desktop: true })).renderShell("gallery", "admin", "local");
  assert.doesNotMatch(desk, /class="role-tag"/);
  assert.doesNotMatch(desk, /Signed in as/);
  const server = (await load({ username: "boss", role: "admin" })).renderShell("gallery", "admin", "boss");
  assert.match(server, /<div class="role-tag">admin<\/div>/);
  assert.match(server, /Signed in as <strong>boss<\/strong>/);
});

test("read-only viewer: treated as a reader (Gallery, Queue, Help), whatever the server-side role", async () => {
  const mod = await load({ username: "local", role: "admin", desktop: true, read_only: true });
  assert.equal(mod.isReadOnly(), true);
  assert.equal(mod.getRole(), "reader");
  assert.deepEqual(links(mod.renderShell("gallery", mod.getRole(), "local")), ["/index.html", "/processing.html", "/help.html"]);
  const full = await load({ username: "local", role: "admin", desktop: true });
  assert.equal(full.isReadOnly(), false);
  assert.equal(full.getRole(), "admin");
});
