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

## API

`/api/projects` (list, create, get, patch, delete – `?delete_datasets=true` when datasets remain – thumbnail, access),
`/api/projects/{id}/report`, `/report/images`, `/attachments`; datasets are created with a required `project_id` form
field; `/api/folders` and `/api/folders/items` are the personal folders.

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
