// The page script of help.html (it was an inline <script type="module"> there). Bundled by webpack.config.js.
import { tm, tr } from "../js/i18n.js";
import { requireLogin, getRole, getUsername, renderShell, wireLogout, getBranding, contactItems, isDesktop } from "../js/api.js";
import { helpPageHtml, wireHelpPage } from "../js/help.js";

await requireLogin();
const role = getRole();

document.getElementById("shell").innerHTML = `
  ${renderShell("help", role, getUsername())}
  <main class="help-page">
    <h1>${tr("Help")}</h1>
    <p class="subtitle">${isDesktop() ? tr("How to use the gallery.") : `${tr("How to use the gallery. What you see depends on your role (<strong>{role}</strong>).", { role: tm(role) })}`}</p>
    <div id="help-root"><p class="dim">${tr("Loading…")}</p></div>
    <p class="help-footnote">${tr("Short notes at the top of the pages link here. Hidden one?")}
      <button type="button" class="link-btn" data-show-hints>${tr("Show the page notes again")}</button></p>
  </main>
`;
wireLogout();

const branding = await getBranding();
const root = document.getElementById("help-root");
root.innerHTML = await helpPageHtml({ role, branding, contactItems: contactItems(branding), desktop: isDesktop() });
wireHelpPage(document.querySelector("main"));
