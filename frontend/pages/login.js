// The page script of login.html (it was an inline <script type="module"> there). Bundled by webpack.config.js.
import { tr } from "../js/i18n.js";
import { api, loadSession, postLoginUrl, getBranding, getCachedBranding, brandLogoHtml, contactItems, linkItems, escapeHtml } from "../js/api.js";

// Already signed in (the session cookie is good in every tab): nothing to do here.
loadSession().then((me) => { if (me) window.location.href = postLoginUrl(); }).catch(() => { /* server unreachable: show the form */ });

// The desktop edition has no password to type: the launcher signs the browser in with a token of its launch. Landing
// here means the session ended (or the window outlived the launch), so say how to get back instead of showing a form.
api.authMode().then(({ desktop }) => {
  if (desktop !== true) return;
  document.getElementById("login-form").hidden = true;
  document.getElementById("login-subtitle").hidden = true;
  document.getElementById("desktop-note").hidden = false;
}).catch(() => { /* server unreachable: keep the form */ });

// Name, logo, copyright and contact details come from the server's branding.toml.
// Drawn from the cached copy at once (no flash of the defaults), then refreshed from the
// server; the page is only touched again if something actually changed. On the very first
// visit the brand and footer stay invisible until the branding arrives.
let paintedSig = null;
function paintBranding(b) {
  const html = {
    logos: brandLogoHtml(b, "login-logo"),
    footer: [
      b.copyright ? `<div>${escapeHtml(b.copyright)}</div>` : "",
      contactItems(b).length ? `<div class="login-contact">${contactItems(b).join("")}</div>` : "",
      linkItems(b).length ? `<div class="login-contact">${linkItems(b).join("")}</div>` : "",
    ].join(""),
  };
  const sig = JSON.stringify([b.app_name, b.tagline, html]);
  if (sig !== paintedSig) {
    paintedSig = sig;
    document.title = tr("Sign in — {app_name}", { app_name: b.app_name });
    document.getElementById("app-name").textContent = b.app_name;
    document.querySelectorAll(".desktop-app-name").forEach((el) => { el.textContent = b.app_name; });
    document.getElementById("tagline").textContent = b.tagline;
    document.getElementById("brand-logos").innerHTML = html.logos;
    document.getElementById("login-footer").innerHTML = html.footer;
  }
  document.querySelectorAll("[data-pending]").forEach((el) => el.removeAttribute("data-pending"));
}
const cachedBranding = getCachedBranding();
if (cachedBranding) paintBranding(cachedBranding);
getBranding().then(paintBranding);

const form = document.getElementById("login-form");
const errorBox = document.getElementById("error");

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  errorBox.style.display = "none";
  const username = document.getElementById("username").value.trim();
  const password = document.getElementById("password").value;
  try {
    await api.login(username, password, document.getElementById("remember").checked); // sets the session cookie
    window.location.href = postLoginUrl();
  } catch (err) {
    errorBox.textContent = err.message;
    errorBox.style.display = "block";
  }
});
