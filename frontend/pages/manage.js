// The page script of manage.html (it was an inline <script type="module"> there). Bundled by webpack.config.js.
import { locale, tn, tr } from "../js/i18n.js";
import { api, requireLogin, getRole, getUsername, renderShell, wireLogout, formatBytes, isDesktop } from "../js/api.js";
import { pageHint } from "../js/help.js";
import { folderIndex, detailsFormHtml, saveDetailsForm } from "../js/organize.js";

await requireLogin();
const role = getRole();
if (role !== "editor" && role !== "admin") window.location.href = "/index.html";

const params = new URLSearchParams(window.location.search);
const kind = params.get("kind") || "volume"; // "project" | "volume" | "mesh" | "pointcloud"
const itemId = params.get("id");
// An item id is a number: anything else in ?id= is a bad (or crafted) link, and goes no further than this
if (!/^[1-9][0-9]{0,15}$/.test(itemId ?? "")) window.location.replace("/index.html");

// Dispatch table so the rest of this page can stay kind-agnostic.
const KIND = {
  project: {
    label: tr("Project"),
    get: (id) => api.getProject(id),
    listAccess: (id) => api.listProjectAccess(id),
    // (the third argument is whether the person may also make filtered copies of the project's volumes)
    grantAccess: (id, userId, canProcess) => api.grantProjectAccess(id, userId, canProcess),
    revokeAccess: (id, userId) => api.revokeProjectAccess(id, userId),
    // A project that still has datasets is deleted together with them (the page asks first).
    del: (id, item) => api.deleteProject(id, (item?.dataset_count ?? 0) > 0),
  },
  volume: {
    label: tr("Volume"),
    get: (id) => api.getVolume(id),
    listAccess: (id) => api.listAccess(id),
    grantAccess: (id, userId, canDownload) => api.grantAccess(id, userId, canDownload),
    revokeAccess: (id, userId) => api.revokeAccess(id, userId),
    del: (id) => api.deleteVolume(id),
  },
  mesh: {
    label: tr("Mesh"),
    get: (id) => api.getMesh(id),
    listAccess: (id) => api.listMeshAccess(id),
    grantAccess: (id, userId, canDownload) => api.grantMeshAccess(id, userId, canDownload),
    revokeAccess: (id, userId) => api.revokeMeshAccess(id, userId),
    del: (id) => api.deleteMesh(id),
  },
  pointcloud: {
    label: tr("Point Cloud"),
    get: (id) => api.getPointCloud(id),
    listAccess: (id) => api.listPointCloudAccess(id),
    grantAccess: (id, userId, canDownload) => api.grantPointCloudAccess(id, userId, canDownload),
    revokeAccess: (id, userId) => api.revokePointCloudAccess(id, userId),
    del: (id) => api.deletePointCloud(id),
  },
}[kind];

document.getElementById("shell").innerHTML = `
  ${renderShell("gallery", role, getUsername())}
  <main><div id="content"></div></main>
`;
wireLogout();

const content = document.getElementById("content");

// What this item takes on disk, by kind of file. Measured on the server (the first time can take a
// moment for a big dataset), so it fills in after the rest of the page is there.
async function loadStorageBox(refresh = false) {
  const box = document.getElementById("storage-box");
  if (!box) return;
  let s;
  try {
    s = await api.assetStorage(kind, itemId, refresh);
  } catch (err) {
    box.textContent = tr("Disk usage is not available: {message}", { message: err.message });
    return;
  }
  const biggest = Math.max(1, ...s.entries.map((e) => e.bytes));
  const rows = s.entries
    .map(
      (e) => `<tr>
        <td>${escapeHtml(e.label)}</td>
        <td class="mono" style="text-align:right">${e.files}</td>
        <td class="mono" style="text-align:right" title="${tr("{formatBytes} of file contents", { formatBytes: escapeHtml(formatBytes(e.apparent_bytes)) })}">${formatBytes(e.bytes)}</td>
        <td style="width:30%"><div style="height:8px;background:var(--panel-raised);border:1px solid var(--line);border-radius:2px;overflow:hidden"><i style="display:block;height:100%;width:${Math.max(1, Math.round((e.bytes / biggest) * 100))}%;background:var(--accent)"></i></div></td>
      </tr>`
    )
    .join("");
  const notes = [];
  if (s.raw_bytes && s.ratio) {
    notes.push(tr("The full-resolution voxels would take {size} uncompressed; the stored bricks are {ratio}\u00d7 smaller.", { size: formatBytes(s.raw_bytes), ratio: s.ratio }));
  }
  if (s.disk) {
    const share = s.data_bytes ? Math.round((s.bytes / s.data_bytes) * 100) : null;
    notes.push(
      tr("{x}The data disk has {formatBytes} free of {formatBytes2}.", { x: share != null ? `${tr("This is {share}% of the {total} taken by everything of this kind.", { share, total: formatBytes(s.data_bytes) })} ` : "", formatBytes: formatBytes(s.disk.free), formatBytes2: formatBytes(s.disk.total) })
    );
  }
  box.className = "";
  box.innerHTML = `
    <table style="max-width:640px">
      <thead><tr><th>${tr("Kind of file")}</th><th style="text-align:right">${tr("Files")}</th><th style="text-align:right">${tr("On disk")}</th><th></th></tr></thead>
      <tbody>${rows || `<tr><td colspan="4" class="dim">${tr("No files yet.")}</td></tr>`}</tbody>
      <tfoot><tr><td><strong>${tr("Total")}</strong></td><td class="mono" style="text-align:right">${s.files}</td><td class="mono" style="text-align:right"><strong>${formatBytes(s.bytes)}</strong></td><td></td></tr></tfoot>
    </table>
    ${notes.map((n) => `<p class="dim" style="font-size:0.9em;margin:0.5em 0 0">${escapeHtml(n)}</p>`).join("")}
    <p style="margin-top:0.6em"><button type="button" id="storage-refresh" title="${tr("Measure the disk usage again")}">${tr("Recalculate")}</button></p>`;
  document.getElementById("storage-refresh").addEventListener("click", (e) => {
    e.target.disabled = true;
    loadStorageBox(true);
  });
}

async function load() {
  const [item, granted, allUsers, shares, shareCfg, folders] = await Promise.all([
    KIND.get(itemId),
    KIND.listAccess(itemId),
    api.listUsers().catch(() => []), // editors may not have list-users; fall back gracefully
    api.listShares(kind, itemId).catch(() => []),
    api.suggestShareCode().catch(() => ({ min_length: 8, max_length: 24, suggested_code: "" })),
    api.listFolders().catch(() => []),
  ]);

  const hasDownload = kind !== "pointcloud"; // a share link of a project, volume or mesh can allow downloads
  const grantedIds = new Set(granted.map((u) => u.id));
  const readerCandidates = allUsers.filter((u) => u.role === "reader" && !grantedIds.has(u.id));

  content.innerHTML = `
    <h1>${escapeHtml(item.title)}</h1>
    <p class="subtitle mono">${KIND.label} · ${escapeHtml(item.slug)}${item.project_id ? ` · ${tr("part of")} <a href="/manage.html?id=${item.project_id}&kind=project">${escapeHtml(item.project_title || tr("project"))}</a>` : ""}</p>
    ${pageHint("manage", role, { desktop: isDesktop() })}
    <div class="manage-grid">
    <div class="manage-col" id="col-main">
    <section class="manage-card">
    <h2>${tr("Details")}</h2>
    <div class="details-form">
      ${detailsFormHtml(item, folderIndex(folders), "details")}
      <p class="dim" style="font-size:0.85em;margin-top:-0.4em">${tr("The slug (<code>{slug}</code>) names the item’s folder on the server and cannot be changed.", { slug: escapeHtml(item.slug) })}</p>
      <button type="button" id="details-save" class="primary">${tr("Save details")}</button>
    </div>
    </section>
    ${kind !== "project" && item.status !== "ready"
        ? `<div class="${item.status === "failed" ? "error-box" : "dim"}" style="margin-bottom:1.2em">
            <strong>${item.status === "failed" ? tr("Processing failed") : tr("Still processing")}</strong>
            ${item.status_log && item.status_log.length
              ? `<div class="mono" style="margin-top:0.4em;font-size:0.85em;white-space:pre-wrap">${escapeHtml(item.status_log.join("\n"))}</div>`
              : ""}
          </div>`
        : ""}

    ${kind === "project" ? `<section class="manage-card">
    <h2>${tr("Datasets")} <span class="dim">(${(item.datasets || []).length})</span></h2>
    <table>
      <tbody>${(item.datasets || []).map((d) => `<tr>
        <td>${escapeHtml(d.title)}</td><td class="dim">${escapeHtml(d.type)}${d.status !== "ready" ? ` \u00b7 ${escapeHtml(d.status)}` : ""}</td>
        <td><a href="/manage.html?id=${d.id}&kind=${d.type}"><button type="button">${tr("Manage")}</button></a></td>
      </tr>`).join("") || `<tr><td class="dim">${tr("No datasets yet.")}</td></tr>`}</tbody>
    </table>
    <p><a href="/upload.html?project=${item.id}"><button type="button">${tr("Add dataset")}</button></a></p>
    </section>` : ""}

    </div>
    <div class="manage-col">
    ${isDesktop() ? "" /* the desktop edition has one local account and serves this computer only: no one to share with */ : `
    <section class="manage-card">
    <h2>${tr("Sharing")}</h2>
    <h3>${tr("People with access")}</h3>
    <p class="dim" style="font-size:0.9em;margin-top:-0.4em">${tr("{x} Admins and editors see everything.", { x: kind === "project"
      ? tr("Somebody with access to the project sees the project, its report and attachments, and all its datasets.")
      : tr("Access to this dataset only. The project (its report and its other datasets) stays hidden unless the person was given the project too.") })}</p>
    <table>
      <thead>
        <tr>
          <th>${tr("User")}</th>
          ${kind === "mesh" ? `<th>${tr("Can download")}</th>` : kind === "project" ? `<th title="${tr("Filtered copies: the Filter layout's Create dataset makes a new volume in this project. Editors always may.")}">${tr("Can create filtered datasets")}</th>` : ""}
          <th></th>
        </tr>
      </thead>
      <tbody id="granted-body">
        ${granted
          .map(
            (u) => `<tr>
              <td>${escapeHtml(u.username)}</td>${kind === "project" ? `
              <td>
                <label class="cd-toggle">
                  <input type="checkbox" data-cd-toggle="${u.id}" ${u.can_process ? "checked" : ""}>
                  ${tr("may create datasets")}
                </label>
              </td>` : kind === "mesh" ? `
              <td>
                <label class="cd-toggle">
                  <input type="checkbox" data-cd-toggle="${u.id}" ${u.can_download ? "checked" : ""}>
                  ${tr("download")}
                </label>
              </td>` : ""}
              <td><button class="danger" data-revoke="${u.id}">${tr("Remove access")}</button></td>
            </tr>`
          )
          .join("") || `<tr><td colspan="${kind === "mesh" || kind === "project" ? 3 : 2}" class="dim">${tr("Nobody has been given access yet.")}</td></tr>`}
      </tbody>
    </table>

    ${readerCandidates.length
        ? `<div class="field" style="margin-top:1em;max-width:360px">
            <label for="grant-select">${tr("Give access to")}</label>
            <div style="display:flex;gap:0.5em;align-items:center">
              <select id="grant-select">
                ${readerCandidates.map((u) => `<option value="${u.id}">${escapeHtml(u.username)}</option>`).join("")}
              </select>
              ${kind === "mesh" ? `<label class="cd-toggle"><input type="checkbox" id="grant-cd"> ${tr("download")}</label>` : kind === "project" ? `<label class="cd-toggle" title="${tr("Lets the person make filtered copies of the project's volumes")}"><input type="checkbox" id="grant-cd"> ${tr("may create datasets")}</label>` : ""}
              <button id="grant-btn" class="primary">${tr("Give access")}</button>
            </div>
          </div>`
        : `<p class="dim" style="margin-top:1em">${allUsers.length ? tr("All readers already have access.") : tr("Sign in as admin to see the full user list here.")}</p>`}

    <h3 style="margin-top:2em">${tr("Share links (no account needed)")}</h3>
    <p class="dim" style="font-size:0.9em">${tr("Create a short link (<code>/s/&lt;code&gt;</code>) that grants temporary read-only access without a user account.{x}", { x: kind === "project" ? tr(" A project link shows the project and all its datasets.") : "" })}</p>
    <div id="share-error" class="error-box" style="display:none;max-width:560px"></div>
    <div style="display:flex;flex-wrap:wrap;gap:0.6em;align-items:flex-end;max-width:680px;margin-bottom:1em">
      <div class="field" style="margin:0;flex:1 1 220px">
        <label for="share-code">${tr("Code / custom name ({min_length}–{max_length} chars)", { min_length: shareCfg.min_length, max_length: shareCfg.max_length })}</label>
        <div style="display:flex;gap:0.4em;flex-wrap:nowrap">
          <input id="share-code" class="mono" style="min-width:0;flex:1 1 auto" value="${escapeHtml(shareCfg.suggested_code)}" minlength="${shareCfg.min_length}" maxlength="${shareCfg.max_length}" required />
          <button type="button" id="share-regen-btn" style="flex:none;white-space:nowrap" title="${tr("Generate a new random code")}" aria-label="${tr("Generate a new random code")}">${tr("New code")}</button>
        </div>
      </div>
      <div class="field" style="margin:0;width:160px">
        <label for="share-exp">${tr("Expires in")}</label>
        <select id="share-exp">
          <option value="60">${tr("1 hour")}</option>
          <option value="1440" selected>${tr("24 hours")}</option>
          <option value="10080">${tr("7 days")}</option>
          <option value="43200">${tr("30 days")}</option>
          <option value="262800">${tr("6 months")}</option>
          <option value="525600">${tr("1 year")}</option>
          <option value="0">${tr("Never")}</option>
        </select>
      </div>
      ${hasDownload ? `<label class="cd-toggle" style="margin-bottom:0.6em;white-space:nowrap" title="${kind === "volume" || kind === "project" ? tr("Allow download of the attachments") : tr("Allow download")}"><input type="checkbox" id="share-cd"> ${tr("Allow download")}</label>` : ""}
      <button type="button" id="share-create-btn" class="primary">${tr("Create link")}</button>
    </div>
    <table class="responsive">
      <thead>
        <tr>
          <th>${tr("Short link")}</th>
          <th>${tr("Expires")}</th>
          <th>${tr("Views")}</th>
          ${hasDownload ? `<th>${tr("Download")}</th>` : ""}
          <th></th>
        </tr>
      </thead>
      <tbody>
        ${shares
          .map((s) => {
            const rawExp = s.expires_at ?? s.expiresAt ?? s.exp;
            const expDate = rawExp
              ? new Date(typeof rawExp === "number" && rawExp < 1e12 ? rawExp * 1000 : rawExp)
              : null;
            const expValid = expDate && !Number.isNaN(expDate.getTime());
            const isExpired = s.expired ?? (expValid && expDate.getTime() <= Date.now());
            const expLabel = s.never_expires
              ? tr("Never")
              : isExpired
              ? `<span class="dim">${tr("expired")}</span>`
              : expValid
                ? escapeHtml(expDate.toLocaleString(locale()))
                : '<span class="dim">—</span>';
            const views = s.views_count ?? s.views ?? 0;

            return `<tr>
              <td class="mono"><a href="${escapeHtml(s.url || `/s/${s.code}`)}" target="_blank" rel="noopener">${escapeHtml(s.code)}</a></td>
              <td>${expLabel}</td>
              <td>${Number(views)}</td>
              ${hasDownload ? `<td>${s.can_download ? tr("yes") : tr("no")}</td>` : ""}
              <td class="row-actions">
                <button type="button" data-copy-share="${escapeHtml(s.url || `${window.location.origin}/s/${s.code}`)}">${tr("Copy URL")}</button>
                <button type="button" class="danger" data-del-share="${s.id}" title="${tr("The link stops working at once")}">${tr("Revoke link")}</button>
              </td>
            </tr>`;
          })
          .join("") || `<tr><td colspan="${hasDownload ? 5 : 4}" class="dim">${tr("No active share links.")}</td></tr>`}
      </tbody>
    </table>

    </section>
    `}
    <section class="manage-card">
    <h2>${tr("Disk usage")}</h2>
    <div id="storage-box" class="dim">${tr("Measuring…")}</div>

    </section>
    <section class="manage-card danger-card">
    <h2 id="danger-heading">${tr("Danger zone")}</h2>
    <button class="danger" id="delete-btn">${{ project: tr("Delete this project"), volume: tr("Delete this volume"), mesh: tr("Delete this mesh"), pointcloud: tr("Delete this point cloud") }[kind] ?? tr("Delete")}</button>
    </section>
    </div>
    </div>
  `;
  loadStorageBox();

  document.getElementById("details-save").addEventListener("click", async (e) => {
    e.target.disabled = true;
    try {
      await saveDetailsForm(api, kind, item, "details");
      load();
    } catch (err) {
      const box = document.getElementById("details-error");
      box.textContent = err.message;
      box.style.display = "block";
      e.target.disabled = false;
    }
  });

  document.getElementById("share-regen-btn")?.addEventListener("click", async () => {
    const next = await api.suggestShareCode();
    document.getElementById("share-code").value = next.suggested_code;
  });

  document.getElementById("share-create-btn")?.addEventListener("click", async () => {
    const errBox = document.getElementById("share-error");
    errBox.style.display = "none";
    const code = document.getElementById("share-code").value.trim();
    const expires_in_minutes = parseInt(document.getElementById("share-exp").value, 10);
    const can_download = document.getElementById("share-cd")?.checked || false;
    try {
      const created = await api.createShare({
        code,
        asset_type: kind,
        asset_id: Number(itemId),
        expires_in_minutes,
        can_download,
      });
      if (navigator.clipboard) {
        navigator.clipboard.writeText(created.url).catch(() => {});
      }
      load();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.style.display = "block";
    }
  });

  content.querySelectorAll("[data-copy-share]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(btn.dataset.copyShare);
        btn.textContent = tr("Copied!");
        setTimeout(() => { btn.textContent = tr("Copy URL"); }, 1200);
      } catch (_) {}
    });
  });

  content.querySelectorAll("[data-del-share]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await api.deleteShare(btn.dataset.delShare);
      load();
    });
  });

  const thumbSectionHtml = `<section class="manage-card">
    <h2>${tr("Thumbnail")}</h2>
    <div class="thumb-row">
    <div class="thumb-preview" id="thumb-preview">${item.has_thumbnail ? "" : `<span class="dim">${tr("No thumbnail")}</span>`}</div>
    <div class="thumb-controls">
    <input type="file" id="thumb-file" accept="image/png,image/jpeg,image/webp" style="max-width:320px" />
    <div style="display:flex;gap:0.5em;margin-top:0.6em;flex-wrap:wrap">
      <button id="thumb-upload-btn">${item.has_thumbnail ? tr("Replace thumbnail") : tr("Upload thumbnail")}</button>
      ${item.has_thumbnail ? `<button class="danger" id="thumb-delete-btn">${tr("Remove thumbnail")}</button>` : ""}
    </div>
    <p class="dim" style="font-size:0.85em">${tr("PNG, JPEG or WebP.")}</p>
    </div>
    </div>
    </section>`;
  document.getElementById("col-main").insertAdjacentHTML("beforeend", thumbSectionHtml);

  if (item.has_thumbnail) {
    api.thumbnailUrl(kind, itemId).then((url) => {
      if (!url) return;
      const img = document.createElement("img"); // (DOM, not HTML: the URL holds the item's id from the address bar)
      img.src = url;
      img.alt = "";
      document.getElementById("thumb-preview").replaceChildren(img);
    });
  }
  document.getElementById("thumb-upload-btn").addEventListener("click", async () => {
    const file = document.getElementById("thumb-file").files[0];
    if (!file) return;
    try {
      await api.uploadThumbnail(kind, itemId, file);
    } catch (err) {
      alert(err.message);
      return;
    }
    load();
  });
  const thumbDeleteBtn = document.getElementById("thumb-delete-btn");
  if (thumbDeleteBtn) {
    thumbDeleteBtn.addEventListener("click", async () => {
      await api.deleteThumbnail(kind, itemId);
      load();
    });
  }

  if (kind === "volume") {
    const meshSectionHtml = `<section class="manage-card">
      <h2>${tr("Attached mesh")}</h2>
      <p class="dim" style="font-size:0.9em">${tr("Processed like any other mesh, but not listed separately: access follows this volume, and it is viewed and downloaded from the volume's viewer.")}</p>
      <p class="dim" style="font-size:0.9em">${item.has_mesh
          ? (item.mesh_status && item.mesh_status !== "ready"
              ? ` \u2014 ${escapeHtml(item.mesh_status)}${
                  item.mesh_status === "failed" && item.mesh_status_log.length
                    ? `: ${escapeHtml(item.mesh_status_log[item.mesh_status_log.length - 1])}`
                    : ""
                }`
              : "")
          : tr("No mesh uploaded.")}</p>
      <input type="file" id="mesh-file" style="max-width:320px" />
      <button id="mesh-upload-btn" style="margin-top:0.6em">${item.has_mesh ? tr("Replace mesh") : tr("Upload mesh")}</button>
    </section>`;
    document.getElementById("col-main").insertAdjacentHTML("beforeend", meshSectionHtml);

    document.getElementById("mesh-upload-btn").addEventListener("click", async () => {
      const file = document.getElementById("mesh-file").files[0];
      if (!file) return;
      const fd = new FormData();
      fd.append("mesh_file", file);
      await api.uploadMesh(itemId, fd);
      load();
    });
  }

  content.querySelectorAll("[data-revoke]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      await KIND.revokeAccess(itemId, btn.dataset.revoke);
      load();
    });
  });

  content.querySelectorAll("[data-cd-toggle]").forEach((cb) => {
    cb.addEventListener("change", async () => {
      await KIND.grantAccess(itemId, cb.dataset.cdToggle, cb.checked);
      load();
    });
  });

  const grantBtn = document.getElementById("grant-btn");
  if (grantBtn) {
    grantBtn.addEventListener("click", async () => {
      const userId = document.getElementById("grant-select").value;
      // Safely check for the grant-cd checkbox since it won't exist for non-mesh types
      const canDownload = document.getElementById("grant-cd")?.checked || false;
      await KIND.grantAccess(itemId, userId, canDownload);
      load();
    });
  }

  document.getElementById("delete-btn").addEventListener("click", async () => {
    const n = kind === "project" ? (item.dataset_count ?? 0) : 0;
    if (!confirm(n
      ? tn(n, "Delete \u201c{title}\u201d together with its {n} dataset? This removes the report, the attachments and all the datasets\u2019 files permanently.",
        "Delete \u201c{title}\u201d together with its {n} datasets? This removes the report, the attachments and all the datasets\u2019 files permanently.", { title: item.title })
      : tr("Delete \"{title}\"? This removes its files permanently.", { title: item.title }))) return;
    try {
      await KIND.del(itemId, item);
    } catch (err) {
      alert(err.message);
      return;
    }
    window.location.href = "/index.html";
  });
}

// Escapes text for HTML, including inside attribute values (textContent -> innerHTML leaves quotes alone).
function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

load();
