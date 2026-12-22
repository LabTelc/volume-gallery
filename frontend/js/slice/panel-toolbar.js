// The tool bar of the Measure and Regions panels (measure-panel.js, regions-panel.js): one segmented switch per group, the
// chosen tool raised. A tool stays chosen until Esc or its button again.

import { tr } from "../i18n.js";

export const esc = (t) => String(t ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * @param {[string|null, [string, string][]][]} groups  [label (null: none shown), [[key, label], ...]]
 * @param {(key: string) => string} titleOf  what a tool's clicks do (its tooltip)
 */
export function toolbarHtml(groups, titleOf) {
  return `<div class="mr-toolbar" role="toolbar" aria-label="${tr("Tools")}">
    ${groups.map(([group, list]) => `<div class="mr-group" role="group"${group ? ` aria-label="${esc(group)}"` : ""}>
      ${group ? `<span class="mr-group-label">${esc(group)}</span>` : ""}
      <span class="mr-seg">${list.map(([key, label]) => `<button type="button" data-key="${key}" aria-pressed="false" title="${esc(`${label}: ${titleOf(key)}`)}">${label}</button>`).join("")}</span>
    </div>`).join("")}
  </div>`;
}

/** Marks the button of `key` (null: none) as the chosen one. */
export function markTool(host, key) {
  for (const b of host.querySelectorAll("[data-key]")) b.setAttribute("aria-pressed", String(b.dataset.key === key));
}
