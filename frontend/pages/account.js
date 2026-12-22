// The page script of account.html (it was an inline <script type="module"> there). Bundled by webpack.config.js.
import { tr } from "../js/i18n.js";
import { api, requireLogin, getRole, getUsername, renderShell, wireLogout, escapeHtml } from "../js/api.js";
import { pageHint } from "../js/help.js";

await requireLogin();
const role = getRole();

document.getElementById("shell").innerHTML = `
  ${renderShell("account", role, getUsername())}
  <main>
    <h1>${tr("Account")}</h1>
    <p class="subtitle">${tr("Signed in as <strong>{getUsername}</strong>.", { getUsername: escapeHtml(getUsername()) })}</p>
    ${pageHint("account", role)}
    <h2>${tr("Change password")}</h2>
    <div id="error" style="display:none" class="error-box"></div>
    <div id="success" style="display:none;color:var(--ok);margin-bottom:1em"></div>
    <form id="pw-form" style="max-width:360px">
      <input type="text" autocomplete="username" value="${escapeHtml(getUsername())}" hidden />
      <div class="field">
        <label for="current-password">${tr("Current password")}</label>
        <input id="current-password" type="password" autocomplete="current-password" required />
      </div>
      <div class="field">
        <label for="new-password">${tr("New password")}</label>
        <input id="new-password" type="password" autocomplete="new-password" required />
      </div>
      <div class="field">
        <label for="confirm-password">${tr("Repeat new password")}</label>
        <input id="confirm-password" type="password" autocomplete="new-password" required />
      </div>
      <button type="submit" class="primary">${tr("Change password")}</button>
    </form>
  </main>
`;
wireLogout();

const form = document.getElementById("pw-form");
const errorBox = document.getElementById("error");
const successBox = document.getElementById("success");

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  errorBox.style.display = "none";
  successBox.style.display = "none";
  const current = document.getElementById("current-password").value;
  const next = document.getElementById("new-password").value;
  if (next !== document.getElementById("confirm-password").value) {
    errorBox.textContent = tr("The new passwords do not match.");
    errorBox.style.display = "block";
    return;
  }
  try {
    await api.changePassword(current, next); // the server gave this browser a new session cookie; the others are out
    form.reset();
    successBox.textContent = tr("Password changed. Your other sessions have been signed out.");
    successBox.style.display = "block";
  } catch (err) {
    errorBox.textContent = err.message;
    errorBox.style.display = "block";
  }
});
