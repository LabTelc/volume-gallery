# Projects, datasets, access and personal folders

## Model

* **Project** – the base unit of the gallery. It has one report; the report, its images and the attachments live in
  `/data/projects/<slug>/` (`report/report.md`, `report/images/`, `attachments/`, `thumbnail`).
* **Dataset** – a volume, mesh or point cloud. It belongs to exactly one project (`project_id`) and keeps its own folder
  (`/data/volumes/<slug>/`, `/data/meshes/...`, `/data/pointclouds/...`).
* **Personal folders** – every signed-in user can create folders. They are visible only to their owner, hold projects and
  datasets (`FolderItem`), and never grant access to anything.

## Access

| Grant | The person sees |
| --- | --- |
| project | the project, its report and attachments, **all** its datasets |
| dataset only | that dataset; the project is not shown (the API leaves out `project_id` / `project_title`) |

Admins and editors see everything. Share links exist for `project`, `volume`, `mesh` and `pointcloud`; a project link
shows the project and all its datasets, a dataset link only that dataset. All of it is decided in `backend/app/access.py`.

## Filtered datasets (who may make them)

A new volume made from another by the Filter layout's chain (*Filter > New dataset*) lands in the **same project**.

* **Seeing the Filter layout:** every signed-in role (administrator, editor, reader); not guests of a share link. This is a view rule: the filters only change what the browser draws, and guests can read the same slices in the other layouts. A link, saved view or bookmark that opens the Filter layout opens the quad layout for a guest.
* **Making a dataset:** editors and administrators in any project; a **reader** only where an editor ticked *may create datasets* for them on the project's *Manage* page (`ProjectAccess.can_process`; `PATCH /api/projects/{id}/access/{user_id}` body `{can_process}`; `POST .../access` takes `can_process` too). Taking the project away takes the permission away. Guests never.
* **Deleting:** editors delete any volume; a reader deletes only the filtered datasets they made, and only while they may still make them (that is how a reader frees budget). A reader can stop their own running copy on the Processing page.
* **Time and expiry:** a reader's copy is also refused when a sample slice says it would take longer than `VG_FILTER_MAX_MINUTES` on this server, and `VG_FILTER_TTL_DAYS` can delete readers' copies after a while unless an editor pins them. Editors see every copy, its size, who made it and when it expires, with totals per person and per project and Pin / Delete buttons, on the **Storage** page (`GET /api/processing/filter-usage`, `PATCH /api/processing/filter-copies/{id}`).
* **Disk:** see `VG_FILTER_*` in [configuration.md](configuration.md). In order: an estimate before anything starts, a floor of free space for everybody, a per-reader and per-project budget measured on disk, a cap on one copy for readers, a cap on copies at once, a reservation stored with each queued copy (so two simultaneous requests cannot count on the same space), a guard that stops a copy growing far beyond its estimate, and no second copy of the same level, chain and window.

Meshes made from a volume (*Tools > Create mesh* in the volume viewer) are allowed to the same people as filtered datasets
and become mesh datasets of the project (`Mesh.derived_from_id` names the volume). A reader may stop their own unfinished
mesh on the Processing page; deleting a finished mesh is an editor's. Deleting the source volume removes a mesh that is still
being made and keeps the finished ones.

## API

`/api/projects` (list, create, get, patch, delete – `?delete_datasets=true` when datasets remain – thumbnail, access),
`/api/projects/{id}/report`, `/report/images`, `/attachments` (and `/attachments-zip-url`: a link to all the files in one ZIP, which is
made while it is sent, without compression, so nothing is kept on disk; a share link needs `can_download`); datasets are created with a required `project_id` form
field; `/api/folders` and `/api/folders/items` are the personal folders.

The report as a PDF is a processing task: `POST /api/processing/report-pdf/{project_id}` (anyone who can see the project)
queues it, the Processing page's task list (`/api/processing/tasks`) follows it and
`/api/processing/tasks/{id}/download-url` hands out the link to the result, which is kept in
`/data/projects/<slug>/exports/` for `VG_EXPORT_RETENTION_HOURS` like a TIFF stack. The PDF holds the title, description and
tags, the report text (formulas as readable text, images, tables, code, the `doc-*` shortcodes as plain text) and the list of
attachments, but not the attached files themselves. The font is chosen on the page (a picker next to the button, remembered in the browser) and sent as the optional body
`{"font": "<id>"}`; `GET /api/processing/report-pdf-fonts` lists the families installed on the server: DejaVu Sans (the
default), DejaVu Serif, DejaVu Sans Condensed, Liberation Sans / Serif and Noto Sans / Serif. A character the chosen family
lacks (math symbols, mostly) is printed in DejaVu Sans, and code is always set in DejaVu Sans Mono. A PDF in the same font
that is still waiting or being made is returned instead of a second one; a finished one is never reused, since the report
may have changed.

## Upgrading

On the first start `backend/app/migrate_projects.py` converts an existing installation. It is idempotent, copies the
database to `gallery.db.pre-projects-<timestamp>` first and commits project by project.

* every old folder that directly held datasets becomes a project (title = the folder path, e.g. `A / B`); every dataset
  outside a folder gets a project of its own (slug, description and tags are kept); a mesh made with a volume follows it;
* the reports of several volumes of one project are merged under `## <volume title>` headings; image and attachment ids
  are kept and the files are moved to `/data/projects/<slug>/`;
* a user holding a grant on **every** dataset of a project gets a project grant; otherwise the dataset grants stay, so
  nobody gains access. A person who keeps only some datasets of a project no longer sees its report;
* the old shared folders are removed; personal folders start empty;
* the legacy tables `volumereport`, `reportimage` and `volumeattachment` are left in place.

Create `/data/projects` (the compose and TrueNAS init steps do) and use the new nginx config: it has an internal
`/_internal_projects/` location for attachment downloads.
