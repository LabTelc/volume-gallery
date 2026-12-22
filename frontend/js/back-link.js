// The "back" button of the viewers: to the project the dataset belongs to (when the person can see the project: the
// API only sends project_id then), otherwise to the gallery. Folders are the person's own and not a property of the
// dataset, so they play no part here.

import { tr } from "./i18n.js";

const ARROW_LEFT = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 12H5m0 0 6-6m-6 6 6 6"/></svg>`;

/** Where the gallery shows `folderId` (null / undefined: the top level). */
export function folderHref(folderId) {
  return folderId == null ? "/index.html" : `/index.html?folder=${encodeURIComponent(folderId)}`;
}

/** The button for the top bar of a viewer; `asset` is what the API returned for the item (it may have a project_id). */
export function backToFolderButton(asset) {
  const inProject = asset?.project_id != null;
  const label = inProject ? tr("Back to project") : tr("Back to gallery");
  const title = inProject ? tr("Back to the project this dataset belongs to") : tr("Back to the gallery");
  // (a link around the button, as the other buttons of the viewers that navigate: it opens in a new tab too)
  return `<a class="viewer-back" href="${inProject ? `/project.html?id=${encodeURIComponent(asset.project_id)}` : "/index.html"}" title="${title}"><button type="button" class="icon-btn">${ARROW_LEFT}<span class="icon-btn-label">${label}</span></button></a>`;
}
