// The page script of upload.html (it was an inline <script type="module"> there). Bundled by webpack.config.js.
import { locale, tn, tr } from "../js/i18n.js";
import {api, requireLogin, getRole, getUsername, renderShell, wireLogout} from "../js/api.js";
import { pageHint } from "../js/help.js";
import { startSending, updateSending, finishSending, failSending, forgetSending } from "../js/import-format.js";

let failedSendId = null;  // the Queue's record of a send that failed here: replaced when the form is sent again

await requireLogin();
const role = getRole();
if (role !== "editor" && role !== "admin") {
    window.location.href = "/index.html";
}

// Deliberately NOT using the JS RegExp "v" (unicodeSets) flag or an HTML
// pattern="..." attribute here — browsers increasingly compile <input
// pattern> with the "v" flag, whose character-class grammar is stricter
// (and inconsistent across engines) than a plain RegExp literal like
// this one. Keep this in sync with SLUG_RE in backend/app/routers/assets.py.
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,62}$/;

function escapeHtml(str) {
    return str.replace(/[&<>"']/g, m => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[m]));
}

// A dataset always belongs to a project: pick one of the existing projects (upload.html?project=<id> preselects it),
// or start a new one together with the dataset.
let projects = [];
try {
    projects = await api.listProjects();
} catch (_) {
}
projects.sort((a, b) => a.title.localeCompare(b.title, locale(), {numeric: true, sensitivity: "base"}));
const preselected = Number(new URLSearchParams(window.location.search).get("project")) || null;
let createdProjectId = null; // a project made by a failed attempt: the retry puts the dataset into it

function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1048576).toFixed(1)} MB`;
}

document.getElementById("shell").innerHTML = `
  ${renderShell("upload", role, getUsername())}
  <main>
    <h1>${tr("Upload")}</h1>
    <p class="subtitle">
      ${tr("Add a dataset to a project: a CT volume (a TIFF stack as one .zip or as individual .tif files), a mesh or a point cloud. A mesh can also be attached to a CT volume.")}
    </p>
    ${pageHint("upload", role)}
    <div id="error" style="display:none" class="error-box"></div>


    <form id="form" class="manage-grid">
    <div class="manage-col">
    <section class="manage-card">
      <h2>${tr("Item")}</h2>
      <div class="field">
        <label for="project">${tr("Project")}</label>
        <select id="project">
          <option value="new"${preselected && projects.some((p) => p.id === preselected) ? "" : " selected"}>${tr("New project…")}</option>
          ${projects.map((p) => `<option value="${p.id}"${p.id === preselected ? " selected" : ""}>${escapeHtml(p.title)}</option>`).join("")}
        </select>
        <div class="field-hint">${tr("The project holds the report and its attachments; the dataset is one of its volumes, meshes or point clouds.")}</div>
      </div>
      <div class="field" id="new-project-field">
        <label for="project_title">${tr("New project title")}</label>
        <input id="project_title" maxlength="200" placeholder="${tr("Leave empty to use the dataset’s title")}" />
      </div>
      <div class="field">
        <label for="title">${tr("Title")}</label>
        <input id="title" required placeholder="${tr("Femur scan #01")}" />
      </div>
      <div class="field">
        <label for="description">${tr("Description")}</label>
        <input id="description" placeholder="${tr("Optional")}" />
      </div>
      <details class="field" id="slug-details">
        <summary>${tr("Advanced: URL name")}</summary>
        <label for="slug" style="margin-top:0.6em">${tr("URL name (slug: lowercase, no spaces)")}</label>
        <input id="slug" placeholder="${tr("generated from the title")}" />
        <div class="field-hint">${tr("Made from the title as you type. Change it only if you need a specific name in the item’s address.")}</div>
      </details>
      <div class="field">
        <label for="thumbnail_file">${tr("Thumbnail")}</label>
        <input id="thumbnail_file" type="file" accept="image/png,image/jpeg,image/webp" />
        <div class="field-hint">${tr("Optional. PNG, JPEG or WebP image shown in the gallery. It can be changed later under Manage.")}</div>
      </div>

    </section>
    </div>
    <div class="manage-col">
    <section class="manage-card">
      <h2>${tr("Data")}</h2>
    <div class="source-toggle">
      <button type="button" id="src-tiff" class="active">${tr("CT volume (TIFF stack)")}</button>
      <button type="button" id="src-mesh">${tr("Mesh")}</button>
      <button type="button" id="src-pointcloud">${tr("Point cloud")}</button>
    </div>

      <div id="tiff-section">
        <div class="field" id="tiff-stack-field">
          <label for="tiff_files">${tr("TIFF files")}</label>
          <input id="tiff_files" type="file" accept=".zip,.tif,.tiff,image/tiff" multiple />
          <div class="field-hint">
            ${tr("Choose either one .zip of single-slice .tif/.tiff files, or the .tif/.tiff files themselves (one per Z position). Filenames are sorted alphabetically to determine slice order, so name them to match acquisition order (e.g. slice_0001.tif, slice_0002.tif, …).")}
          </div>
          <div id="tiff-file-list" style="display:none; margin-top:0.75rem; max-height:220px; overflow-y:auto; border:1px solid rgba(128,128,128,0.3); border-radius:6px; padding:0.5rem 0.75rem; font-size:0.875rem;"></div>
        </div>

        <div class="field" id="tiff-spacing-field">
          <div class="spacing-head">
            <label for="spacing_x">${tr("Voxel size")}</label>
            <label class="switch" title="${tr("On: one voxel size for X, Y and Z. Off: a size for each axis (e.g. a different slice thickness)")}">
              <input type="checkbox" id="spacing_same" role="switch" checked>
              <span class="switch-track" aria-hidden="true"></span>
              <span>${tr("Isotropic")}</span>
            </label>
          </div>
          <div id="spacing-grid" class="spacing-grid">
            <div class="spacing-axis">
              <span class="spacing-axis-name" id="spacing_x_label" aria-hidden="true"></span>
              <input id="spacing_x" type="number" step="any" min="0.0001" value="1.0" required placeholder="1.0" aria-describedby="spacing-hint" />
              <span class="spacing-unit">${tr("µm")}</span>
            </div>
            <div class="spacing-axis" id="spacing_y_wrap" hidden>
              <span class="spacing-axis-name">Y</span>
              <input id="spacing_y" type="number" step="any" min="0.0001" value="1.0" required placeholder="1.0" aria-label="${tr("Voxel size Y")}" />
              <span class="spacing-unit">${tr("µm")}</span>
            </div>
            <div class="spacing-axis" id="spacing_z_wrap" hidden>
              <span class="spacing-axis-name">Z</span>
              <input id="spacing_z" type="number" step="any" min="0.0001" value="1.0" required placeholder="1.0" aria-label="${tr("Voxel size Z")}" />
              <span class="spacing-unit">${tr("µm")}</span>
            </div>
          </div>
          <div class="field-hint" id="spacing-hint"></div>
        </div>
      </div>

      <div class="field" id="mesh-field">
        <label for="mesh_file">${tr("Mesh file (.stl, .obj, .ply, …)")}</label>
        <input id="mesh_file" type="file" accept=".stl,.3mf,.ply,.obj,.glb,.gltf" />
      </div>

      <div class="field" id="texture-field" style="display:none">
        <label for="texture_files">${tr("Texture files (optional)")}</label>
        <input id="texture_files" type="file" multiple accept=".png,.jpg,.jpeg,.bmp,.tga,.tif,.tiff,.webp,.mtl,.bin" />
        <div class="field-hint" id="texture-hint"></div>
      </div>

      <div class="field" id="pointcloud-field" style="display:none">
        <label for="pointcloud_file">${tr("Point cloud file (.laz, .las, .ply, …)")}</label>
        <input id="pointcloud_file" type="file" accept=".las,.laz,.ply,.xyz,.ptx,.pts,.e57" />
      </div>

      <button type="submit" class="primary">${tr("Upload")}</button>
    </section>
    </div>
    </form>

    <div class="upload-progress" id="upload-progress" style="display:none">
      <div class="stage-label">
        <div class="spinner" id="progress-spinner"></div>
        <svg class="checkmark" id="progress-check" style="display:none" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5"/></svg>
        <span id="progress-label">${tr("Uploading…")}</span>
      </div>
      <div class="bar-track" id="progress-track">
        <div class="bar-fill" id="progress-fill"></div>
      </div>
      <div class="bar-percent" id="progress-percent">0%</div>
      <div id="file-progress-list" style="display:none; margin-top:1rem; max-height:260px; overflow-y:auto; border:1px solid rgba(128,128,128,0.25); border-radius:6px; padding:0.5rem 0.75rem; font-size:0.85rem;"></div>
    </div>
  </main>
`;
wireLogout();

const projectSelect = document.getElementById("project");
const syncProjectField = () => {
    document.getElementById("new-project-field").style.display = projectSelect.value === "new" ? "" : "none";
};
projectSelect.addEventListener("change", syncProjectField);
syncProjectField();

let source = "tiff";
let tiffMode = "zip"; // "zip" | "stack": worked out from the files that were chosen

const srcTiffBtn = document.getElementById("src-tiff");
const srcMeshBtn = document.getElementById("src-mesh");
const srcPointCloudBtn = document.getElementById("src-pointcloud");
const tiffSection = document.getElementById("tiff-section");
const meshField = document.getElementById("mesh-field");
const pointCloudField = document.getElementById("pointcloud-field");

const tiffFilesInput = document.getElementById("tiff_files");
const tiffFileList = document.getElementById("tiff-file-list");

const spacingInputs = [
    document.getElementById("spacing_x"),
    document.getElementById("spacing_y"),
    document.getElementById("spacing_z"),
];

function setSource(next) {
    source = next;
    srcTiffBtn.classList.toggle("active", source === "tiff");
    srcMeshBtn.classList.toggle("active", source === "mesh");
    srcPointCloudBtn.classList.toggle("active", source === "pointcloud");

    tiffSection.style.display = source === "tiff" ? "" : "none";
    meshField.style.display = source === "mesh" || source === "tiff" ? "" : "none";
    updateTextureField();
    pointCloudField.style.display = source === "pointcloud" ? "" : "none";

    spacingInputs.forEach(input => {
        input.required = source === "tiff";
    });
}

// One file chooser serves both ways of giving a TIFF stack: a single .zip, or the individual .tif files.
const isZip = (f) => /\.zip$/i.test(f.name);
function currentTiffMode() {
    const files = Array.from(tiffFilesInput.files);
    return files.length === 1 && isZip(files[0]) ? "zip" : "stack";
}

srcTiffBtn.addEventListener("click", () => setSource("tiff"));
srcMeshBtn.addEventListener("click", () => setSource("mesh"));

// --- texture files: for the mesh formats whose textures are separate files (OBJ, PLY, glTF) --------------------
const TEXTURE_HINTS = {
  obj: tr("An OBJ names its material (.mtl) and its texture images; choose them here too (all at once). With only the image, choose just the image: it is used as the texture."),
  ply: tr("Choose the texture image the PLY refers to."),
  gltf: tr("A glTF refers to a .bin file and to texture images; choose them here too (all at once)."),
};
function meshExtension() {
  const f = document.getElementById("mesh_file").files[0];
  return f ? f.name.split(".").pop().toLowerCase() : "";
}
function updateTextureField() {
  const field = document.getElementById("texture-field");
  const ext = meshExtension();
  const shown = (source === "mesh" || source === "tiff") && ext in TEXTURE_HINTS;
  field.style.display = shown ? "" : "none";
  document.getElementById("texture-hint").textContent = shown ? TEXTURE_HINTS[ext] : "";
  if (!shown) document.getElementById("texture_files").value = ""; // (a GLB or 3MF holds its texture inside; STL has none)
}
document.getElementById("mesh_file").addEventListener("change", updateTextureField);
srcPointCloudBtn.addEventListener("click", () => setSource("pointcloud"));


function getSortedStackFiles() {
    return Array.from(tiffFilesInput.files).sort((a, b) => a.name.localeCompare(b.name));
}

tiffFilesInput.addEventListener("change", () => {
    const files = getSortedStackFiles();
    if (files.length === 0) {
        tiffFileList.style.display = "none";
        tiffFileList.innerHTML = "";
        return;
    }
    const totalBytes = files.reduce((acc, f) => acc + f.size, 0);
    tiffFileList.style.display = "block";
    tiffFileList.textContent = "";

    const summary = document.createElement("div");
    summary.style.fontWeight = "600";
    summary.style.marginBottom = "0.4rem";
    summary.textContent = tn(files.length, "Selected {n} slice ({size} total, sorted by filename):", "Selected {n} slices ({size} total, sorted by filename):", { size: formatBytes(totalBytes) });

    const list = document.createElement("ol");
    list.style.margin = "0";
    list.style.paddingLeft = "1.5rem";

    files.forEach(f => {
        const item = document.createElement("li");
        item.style.padding = "0.15rem 0";
        item.style.display = "flex";
        item.style.justifyContent = "space-between";
        item.style.gap = "1rem";

        const nameSpan = document.createElement("span");
        nameSpan.style.wordBreak = "break-all";
        nameSpan.textContent = f.name;

        const sizeSpan = document.createElement("span");
        sizeSpan.style.opacity = "0.65";
        sizeSpan.style.whiteSpace = "nowrap";
        sizeSpan.textContent = formatBytes(f.size);

        item.appendChild(nameSpan);
        item.appendChild(sizeSpan);
        list.appendChild(item);
    });

    tiffFileList.appendChild(summary);
    tiffFileList.appendChild(list);
});

const form = document.getElementById("form");
const errorBox = document.getElementById("error");
const progressBox = document.getElementById("upload-progress");
const progressTrack = document.getElementById("progress-track");
const progressFill = document.getElementById("progress-fill");
const progressPercent = document.getElementById("progress-percent");
const progressLabel = document.getElementById("progress-label");
const progressSpinner = document.getElementById("progress-spinner");
const progressCheck = document.getElementById("progress-check");
const fileProgressList = document.getElementById("file-progress-list");

let activeUploadFiles = [];
let activeUploadTotal = 1;
// A row per file is thousands of DOM nodes for a TIFF stack, all rewritten on every progress
// event of every file in flight, which slows the page down (and so the upload). Past this many
// files only the overall bar is shown.
const FILE_LIST_MAX = 50;

function initFileProgressList(files) {
    activeUploadFiles = files || [];
    activeUploadTotal = activeUploadFiles.reduce((acc, f) => acc + (f.size || 1), 0) || 1;
    if (!files || files.length === 0 || files.length > FILE_LIST_MAX) {
        fileProgressList.style.display = "none";
        fileProgressList.innerHTML = "";
        return;
    }
    fileProgressList.style.display = "block";
    fileProgressList.innerHTML = files.map((f, i) => `
        <div id="fprog-row-${i}" style="padding:0.35rem 0; border-bottom:1px solid rgba(128,128,128,0.15);">
            <div style="display:flex; justify-content:space-between; gap:0.5rem; margin-bottom:0.2rem;">
                <span style="word-break:break-all;">${escapeHtml(f.name)}</span>
                <span id="fprog-pct-${i}" style="opacity:0.75; white-space:nowrap;">0%</span>
            </div>
            <div class="bar-track" style="height:4px;">
                <div class="bar-fill" id="fprog-bar-${i}" style="width:0%;"></div>
            </div>
        </div>
    `).join("");
}

function updateFileProgressList(fraction) {
    if (!activeUploadFiles || activeUploadFiles.length === 0) return;
    if (activeUploadFiles.length > FILE_LIST_MAX) {
        if (fraction < 1) progressLabel.textContent = tr("Uploading {length} files…", { length: activeUploadFiles.length });
        return;
    }
    const totalSize = activeUploadTotal;
    const uploadedBytes = fraction * totalSize;
    let cumulative = 0;
    let currentIdx = 0;

    activeUploadFiles.forEach((f, i) => {
        const fSize = f.size || 1;
        const fileUploaded = Math.max(0, Math.min(fSize, uploadedBytes - cumulative));
        const filePct = Math.round((fileUploaded / fSize) * 100);
        cumulative += fSize;

        if (filePct > 0 && filePct < 100) currentIdx = i;
        else if (filePct === 100) currentIdx = i + 1;

        const bar = document.getElementById(`fprog-bar-${i}`);
        const pctEl = document.getElementById(`fprog-pct-${i}`);
        if (bar) bar.style.width = `${filePct}%`;
        if (pctEl) pctEl.textContent = filePct === 100 ? "\u2713 100%" : `${filePct}%`;
    });

    const clampedIdx = Math.min(currentIdx + 1, activeUploadFiles.length);
    if (fraction < 1 && activeUploadFiles.length > 1) {
        progressLabel.textContent = tr("Uploading file {clampedIdx} of {length}…", { clampedIdx, length: activeUploadFiles.length });
    }
}

function setIndeterminate(label) {
    progressTrack.classList.add("indeterminate");
    progressPercent.textContent = "";
    progressLabel.textContent = label;
}

function setProgress(fraction) {
    progressTrack.classList.remove("indeterminate");
    const pct = Math.round(fraction * 100);
    progressFill.style.width = `${pct}%`;
    progressPercent.textContent = `${pct}%`;
    progressLabel.textContent = pct < 100 ? tr("Uploading…") : tr("Finishing up…");
    updateFileProgressList(fraction);
    if (pct >= 100) setIndeterminate(tr("Finishing up…"));
}


// ---- URL name (slug): made from the title until the person types one of their own
const titleInput = document.getElementById("title");
const slugInput = document.getElementById("slug");
const slugDetails = document.getElementById("slug-details");
function slugify(text) {
    return String(text || "")
        .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
        .toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
        .slice(0, 63).replace(/-+$/, "");
}
let slugEdited = false;
slugInput.addEventListener("input", () => { slugEdited = slugInput.value.trim() !== ""; });
titleInput.addEventListener("input", () => { if (!slugEdited) slugInput.value = slugify(titleInput.value); });

// ---- voxel size: isotropic (one value for all three axes) unless the switch is turned off
const spacingSame = document.getElementById("spacing_same");
function syncSpacing() {
    const iso = spacingSame.checked;
    document.getElementById("spacing_y_wrap").hidden = iso;
    document.getElementById("spacing_z_wrap").hidden = iso;
    document.getElementById("spacing-grid").classList.toggle("per-axis", !iso);
    document.getElementById("spacing_x_label").textContent = iso ? "" : "X";
    spacingInputs[0].setAttribute("aria-label", iso ? tr("Voxel size (X, Y and Z)") : tr("Voxel size X"));
    document.getElementById("spacing-hint").textContent = iso
        ? tr("Physical size of one voxel, the same along X, Y and Z. Turn off “Isotropic” when they differ, e.g. for the slice thickness (Z).")
        : tr("Physical size of one voxel along each axis.");
    if (iso) { spacingInputs[1].value = spacingInputs[0].value; spacingInputs[2].value = spacingInputs[0].value; }
}
spacingSame.addEventListener("change", syncSpacing);
spacingInputs[0].addEventListener("input", () => { if (spacingSame.checked) syncSpacing(); });
syncSpacing();

form.addEventListener("submit", async (e) => {
    e.preventDefault();
    errorBox.style.display = "none";

    let slug = slugInput.value.trim();
    if (!slug) slug = slugify(titleInput.value); // the usual case: the URL name comes from the title
    if (!SLUG_RE.test(slug)) {
        slugDetails.open = true; // the URL name is tucked away: show it, since it needs a look
        errorBox.textContent = slugInput.value.trim()
            ? tr("The URL name must start with a lowercase letter or digit, and contain only lowercase letters, digits, hyphens, and underscores (2–63 characters).")
            : tr("Could not make a URL name from the title: give the item a title with letters or digits, or type a URL name under Advanced.");
        errorBox.style.display = "block";
        return;
    }

    let sourceFile;
    let tiffFiles = [];
    let errorMessage;
    let spacingX, spacingY, spacingZ;

    switch (source) {
        case "tiff":
            spacingX = parseFloat(document.getElementById("spacing_x").value);
            spacingY = parseFloat(document.getElementById("spacing_y").value);
            spacingZ = parseFloat(document.getElementById("spacing_z").value);
            if (!(spacingX > 0 && spacingY > 0 && spacingZ > 0)) {
                errorBox.textContent = tr("Provide a positive voxel size in µm.");
                errorBox.style.display = "block";
                return;
            }
            tiffMode = currentTiffMode();
            if (Array.from(tiffFilesInput.files).some(isZip) && tiffMode !== "zip") {
                errorBox.textContent = tr("Choose either a single .zip file or .tif/.tiff files, not both.");
                errorBox.style.display = "block";
                return;
            }
            if (tiffMode === "zip") {
                sourceFile = tiffFilesInput.files[0];
                tiffFiles = [sourceFile];
            } else {
                tiffFiles = getSortedStackFiles();
                sourceFile = tiffFiles[0];
            }
            errorMessage = tr("Choose a .zip of TIFF slices, or one or more .tif/.tiff files.");
            break;
        case "mesh":
            sourceFile = document.getElementById("mesh_file").files[0];
            errorMessage = tr("Choose a mesh file (.stl, .obj, .ply, etc.).");
            break;
        case "pointcloud":
            sourceFile = document.getElementById("pointcloud_file").files[0];
            errorMessage = tr("Choose a point cloud file (.laz, .las, .ply, .xyz, .ptx, .pts or .e57).");
            break;
    }

    if (!sourceFile) {
        errorBox.textContent = errorMessage;
        errorBox.style.display = "block";
        return;
    }

    const fd = new FormData();
    fd.append("slug", slug);
    fd.append("project_id", "0"); // replaced below, once the project exists
    fd.append("title", document.getElementById("title").value.trim());
    fd.append("description", document.getElementById("description").value.trim());

    const filesToTrack = [];
    switch (source) {
        case "tiff":
            for (const spacing of [String(spacingX), String(spacingY), String(spacingZ)]){
                fd.append("spacing", spacing);
            }
            if (tiffMode === "zip") {
                fd.append("tiff_zip", sourceFile);
            } else {
                for (const file of tiffFiles) {
                    fd.append("tiff_files", file);
                }
            }
            filesToTrack.push(...tiffFiles);
            break;
        case "mesh":
            fd.append("mesh_file", sourceFile);
            filesToTrack.push(sourceFile);
            break;
        case "pointcloud":
            fd.append("pointcloud_file", sourceFile);
            filesToTrack.push(sourceFile);
            break;
    }
    const meshFile = document.getElementById("mesh_file").files[0];
    if (meshFile && source !== "mesh") {
        fd.append("mesh_file", meshFile);
        filesToTrack.push(meshFile);
    }
    if (meshFile && (source === "mesh" || source === "tiff")) {
        // the texture files that come with the mesh (the API calls the field differently for a volume's mesh)
        for (const tex of document.getElementById("texture_files").files) {
            fd.append(source === "mesh" ? "texture_files" : "mesh_texture_files", tex);
            filesToTrack.push(tex);
        }
    }
    const thumbnailFile = document.getElementById("thumbnail_file").files[0];
    if (thumbnailFile) {
        fd.append("thumbnail_file", thumbnailFile);
        filesToTrack.push(thumbnailFile);
    }

    form.style.display = "none";
    progressBox.style.display = "block";
    progressSpinner.style.display = "block";
    progressCheck.style.display = "none";
    initFileProgressList(filesToTrack);
    setProgress(0);

    // The Queue page shows this upload while it is being sent (js/import-format.js): a record in this browser,
    // touched as bytes go out and every few seconds, removed once the server has the dataset
    const sendTotal = filesToTrack.reduce((sum, f) => sum + (f.size || 0), 0);
    const sendKind = source === "tiff" ? "volume" : source;
    if (failedSendId) forgetSending(localStorage, failedSendId);
    const sendId = startSending(localStorage, { kind: sendKind, title: document.getElementById("title").value.trim() || sourceFile.name, total: sendTotal, user: getUsername() });
    let sentFraction = 0;
    let sentAt = 0;
    const heartbeat = setInterval(() => updateSending(localStorage, sendId, sentFraction * sendTotal), 5000);
    const trackProgress = (fraction) => {
        setProgress(fraction);
        sentFraction = fraction;
        if (Date.now() - sentAt > 500 || fraction >= 1) {
            sentAt = Date.now();
            updateSending(localStorage, sendId, fraction * sendTotal);
        }
    };

    try {
        let projectId = createdProjectId;
        if (projectId == null) {
            const chosen = document.getElementById("project").value;
            if (chosen === "new") {
                const title = document.getElementById("project_title").value.trim() || document.getElementById("title").value.trim();
                projectId = createdProjectId = (await api.createProject({title, description: document.getElementById("description").value.trim()})).id;
            } else {
                projectId = Number(chosen);
            }
        }
        fd.set("project_id", String(projectId));
        let asset;
        if (source === "tiff") {
            asset = await api.createVolumeWithProgress(fd, trackProgress);
        } else if (source === "mesh") {
            asset = await api.createMeshWithProgress(fd, trackProgress);
        } else if (source === "pointcloud") {
            asset = await api.createPointCloudWithProgress(fd, trackProgress);
        }
        clearInterval(heartbeat);
        finishSending(localStorage, sendId);
        updateFileProgressList(1);
        progressSpinner.style.display = "none";
        progressCheck.style.display = "block";
        progressTrack.classList.remove("indeterminate");
        progressFill.style.width = "100%";
        progressPercent.textContent = "";
        progressLabel.textContent = tr("Uploaded — processing in the background");
        console.log(asset);
        console.log(asset.id);
        setTimeout(() => {
            window.location.href = `/project.html?id=${projectId}`;
        }, 500);
    } catch (err) {
        clearInterval(heartbeat);
        failSending(localStorage, sendId, err.message);
        failedSendId = sendId;
        form.style.display = "";
        progressBox.style.display = "none";
        errorBox.textContent = err.message;
        errorBox.style.display = "block";
    }
});
