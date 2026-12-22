# Architecture & Internals

## Stack Overview
*   **Backend:** FastAPI app (SQLite for users/volumes/access, JWT auth).
*   **Frontend:** HTML/CSS/JS gallery UI bundled with webpack (see below) + the `kiln-render` library.
*   **nginx:** Reverse proxy config + self-signed cert generator.
*   **Workers:** Redis & RQ based job queues for background processing.

## Frontend build

`frontend/` is built with webpack (`frontend/webpack.config.js`; `npm run build` makes `frontend/dist`, which is what the
backend serves; the Dockerfile does it in its `frontend` stage).

*   Each page (`*.html`, `viewers/*.html`) is a template whose script is `pages/<name>.js` (an entry); the template puts
    in the stylesheet and the small `theme-init` script. Modules import each other with relative paths.
*   Every output file carries a hash of its content (`js/volume.3fa9c0d1b2e4.js`), so there is **no `?v=` cache busting**
    to maintain: a changed file has a new name, an unchanged one keeps its name and stays in the browser's cache. The
    server sends hashed files with `Cache-Control: immutable` and the HTML pages with `no-cache`
    (`FrontendFiles` in `backend/app/main.py`).
*   `kiln-render` is bundled into the volume page. The lazy chunks it loads (Zarr codecs) become files of their own.
*   Not hashed: `js/sw.js` (the service worker keeps its URL), `favicon.ico` and `css/style.css` (asked for by their plain
    names: by the browser on its own, and by the page the server writes for a dead share link; `STATIC_FILES` in the
    webpack config lists such files), and `/vendor` (the prebuilt Potree and 3DHOP libraries the viewer pages load as
    classic scripts; the Docker image adds them).
*   The slice workers (`js/slice/slice-worker.js`) are found by webpack through `new Worker(new URL(...))` in
    `worker-plane-client.js` and built as scripts of their own.
*   Tests: `npm test` (Node's test runner, no browser) in `frontend/`.

## Background Processing & Processing Directory

Uploads are received, unpacked, and converted in a scratch directory (`/processing` in the containers), and only the finished result is written to `/data`.

**Every upload byte is written to disk once.** Nginx authenticates the request before reading the body, writes it directly to the scratch folder, and passes just the filename to the app.

| Asset | Upload | Temp Files / Extraction | Result |
| :--- | :--- | :--- | :--- |
| **Volume** | scratch (`.uploads` → slug) | scratch | written to `/data` |
| **Mesh** | `/data` (`.uploads` → slug) | scratch (`.ply`, `.nxs`) | compressed into `/data` |
| **Point Cloud** | scratch | — | octree exported to `/data` |
| **Attachment** | `/data` (`.uploads` → `<slug>/attachments/`) | — | renamed into the volume's folder |

*Note: Clean-up happens automatically. Incomplete uploads expire after 24 hours (`VG_UPLOAD_STAGING_MAX_AGE_HOURS`).*


## Processing tasks

A processing task (`backend/app/processing.py`, table `processingtask`) is work on a volume whose result is a file: today a ZIP of TIFF slices of one resolution level (`helpers/tiff_export.py`, which reads the bricks with the same reader as the slice views and holds about 64 slices in RAM at a time). A request creates the row and queues the job like an upload conversion (the Redis worker, or a background task of the web process without a queue). The row carries the status (queued, running, ready, failed, expired) and the progress, which the Processing page polls. A finished result is deleted `VG_EXPORT_RETENTION_HOURS` after it was made, by a cleanup thread of the web process (every 10 minutes, and whenever tasks are listed); results and half-written files that no task owns are swept too. Deleting a task or its volume while it runs stops it. The result lives in the volume's folder so that it is served by nginx with `X-Accel-Redirect` from the mount that already exists, and goes with the volume. A filtered copy (`filter_volume`) and a mesh made from a volume (`volume_mesh`, `helpers/volume_mesh.py`: marching cubes per brick layer with the seams matched, pieces filtered with `scipy.sparse.csgraph`, then MeshLab's Taubin smoothing and quadric simplification in the same crash-isolated process as the mesh upload's reader, then the usual Nexus conversion) have no file: their result is a new dataset of the project, and the task row only records how it was made. A new kind of task is a function registered in `RUNNERS` and an endpoint that creates the row.

## Regions

Words: a *measurement* is a distance, angle or path (no voxel statistics); a *region* is a set of voxels with statistics, either a *slice region* (rectangle, ellipse, polygon on one slice with a thickness: `frontend/js/slice/roi.js`, per viewer, in the link) or a region in 3D (below, on the server). Both use the fields `name`, `kind`, `plane`, and their CSVs share column names and order.

Named regions of a volume (`backend/app/routers/regions.py`, table `volumeregion`) are axis-aligned shapes (box, ellipsoid, cylinder along X, Y or Z) in voxel coordinates of level 0, with a name, colour, description and default visibility. Everybody who can see the volume sees them (share-link guests too, read only); every account that sees the volume adds them; their author changes and deletes them, editors and admins all of them. `POST .../regions/{id}/stats` computes the statistics of the stored values inside the shape at a chosen level (`helpers/region_stats.py`: only the bricks of the shape's bounding box are read, one brick layer at a time, and a voxel is in when its centre is; flat faces include their lower side only, so boxes that share a face share no voxel). Statistics come from one catalogue (`helpers/stats.py`: key, label, kind, scope) and one accumulator fed slab by slab and mergeable (count, sums about the first value, min, max, a regular subsample for the median, exact up to 2 M values); every kind of region stores the same result object `{values, exact, keys, level, voxel_size, unit, computed_at, seconds}` (older rows are read through `stats.normalize`). A statistic has a `group`: `basic` ones are the default, the others (`helpers/stats_more.py`) are computed when their group or key is asked for and add `curves` and `settings` to the result. They go through the region in slabs with a margin of neighbours, at most twice, so memory does not grow with the region; results do not depend on the slabs. Only the frequencies are sampled, from up to 8 cubes of 192³ voxels (`exact` is then false). The texture definitions are pyradiomics' (checked against version 3.0.1), written in NumPy because pyradiomics has no build for Python 3.12. `GET /api/stats/catalogue` lists the statistics, `POST /api/volumes/{id}/stats` computes them for a saved region or a shape given inline (`routers/stats.py`); the viewer shows them with `frontend/js/slice/stats-catalogue.js` (table, summary, CSV columns), which also turns a slice region's browser-measured statistics into the same keys. A new statistic is a `Stat` and a few lines in the accumulator. A small region is computed in the request, a larger one (`VG_REGION_SYNC_VOXELS`) by a `region_stats` task, whose result goes in the region's row; a new shape clears the statistics and deletes a task that was computing them, and a task whose region changed meanwhile fails without storing anything. Deleting the volume deletes its regions. In the viewer (`frontend/js/slice/regions-ui.js`) the shown regions live in `SliceState.regions` and are drawn by `region-svg.js` in the panes and by `overlay-3d.js` as wireframes; while the panel is open `SliceState.regionEdit` holds its hooks, and the panes' capture-phase pointer handler (`bindRegionInput` in `slice-views.js`) takes presses on a region's handles or, with a drawing tool chosen, anywhere. A grown region (kind `grown`) is stored as its recipe `{seed, plane, lo, hi, connectivity, bbox}`; `region_stats.grow_plane` grows it on its slice (scipy `ndimage.label`) whenever it is saved, measured or drawn (`GET .../mask` sends run lengths); the browser's preview (`region-grow.js`) runs the same fill on the slice image. A region grown through the volume (`"mode": "3d"`) is grown by a `region_grow` task (`processing._run_region_grow`, `helpers/region_grow.py`): two passes over chunks of slices along Z (`CHUNK_VOXELS`), labelling each chunk with `ndimage.label`, joining the pieces across chunk boundaries with `scipy.sparse.csgraph.connected_components`, then writing the seed's component as bits; the mask lives at `<volume>/regions/<id>.npz` and `region_grow.open_mask` keeps a few in memory for `GET .../mask?plane=&index=`. Shapes may be turned (`spec.rotation`, a quaternion, physical: see plan step 5). `helpers/region_voxels.py` gives any region as voxels (`ShapeVoxels`, `MaskVoxels`, `voxels_of`), used by statistics of masks and turned shapes, by *Create mesh* inside a region (`within` in `volume_mesh.surface_layers`), by the exports (`helpers/region_export.py`: NRRD streamed, TIFF slices in a deflated ZIP via a temp file, OME-Zarr labels as a ZIP or served virtually chunk by chunk for kiln) and by imports (`helpers/region_import.py`, the `region_import` task, regions of kind `mask` whose `spec` is `{level, bbox, label, source}`; `open_parts` places each label array in its level, so the exports read back in: an NRRD of a region's box by its `VolumeGallery_*` fields or its space origin, and the OME-Zarr ZIP one label image at a time; a VG object, `helpers/region_object.py`, is JSON with the shape in physical lengths from the volume's corner, placed without checks by `processing._import_objects`). The viewer shows regions in 3D as kiln label layers (`frontend/js/slice/region-labels-3d.js`; the sharded provider gets `labelLocation = (s) => s`, so a layer's source is the label image's URL). Export and label-image URLs carry a file token (`region-export`, `region-labels`) so share-link guests can open them without a header.

## Pores

A pore analysis (*Tools > Pores*, `backend/app/routers/pores.py`) is a `volumeregion` row of kind `pores`: one row for all its pores, not counted by `VG_MAX_REGIONS_PER_VOLUME`. The `pores` task (`helpers/pores.py`) streams the chosen level in slabs of at most 16 slices (about 32 M voxels), so its memory depends on the size of a slice (some 2.7 GB for slices of 2000 × 2300) and hardly on their number. Pass 1 smooths, thresholds and labels each slab (`scipy.ndimage.label`), drops pieces that are too small and touch no neighbouring slab, and joins the others across the slabs (`region_grow.seam_pairs`, `connected_components`). Voids that reach the edge are the outside (unless kept); the rest are numbered from the largest. Pass 2 labels again, measures the pores and writes their numbers. A full-resolution run of 3.8 billion voxels takes about 5 minutes on a workstation.

The result is a folder beside the volume's files, `regions/<id>.pores/`, written under a temporary name and renamed when it is complete: `labels<L>.bin` / `.npy` (the numbers at the analysed level and every coarser one, zlib chunks of 16 × 64 × 64 `uint32`, empty chunks left out), `table.npy` (one row per pore) and `info.json` (settings, summary, histogram, Z profile). `PoreVoxels` gives it the interface of the other regions (`helpers/region_voxels.py`), so slice masks, the OME-Zarr label image of the 3D view, exports, statistics and meshes work on it unchanged. The region an analysis is kept inside is compared with its shape at the start: a task whose region changed or was deleted meanwhile fails.

The further measurements run over the finished label image in overlapping blocks (`helpers/pore_blocks.py`), so they too work at full size. The overlap is as wide as the widest void, at most 64 voxels in radius; wider voids are refused with a request for a coarser level. Splitting is SNOW with PoreSpy's filters: the pore centres are found first and numbered for the whole volume, so the blocks' watersheds need no matching. Local thickness, the two-point correlation and the porosity by sample size are PoreSpy's (the last two on a box without the outside, thinned to at most 32 M voxels). The throats and the surface (Cauchy-Crofton, 26 directions) are the app's own, because they must add up over blocks. PoreSpy is optional (`backend/requirements-pores.txt`): `GET .../pores/methods` says whether it is there. `throats.npy` holds the network.

## Job Queue

Conversions (volumes, meshes, point clouds) run in a separate worker container (`volume-gallery-worker`) fed through Redis.
*   Restarting the web app no longer kills a running conversion. 
*   Scale workers with: `docker compose up -d --scale volume-gallery-worker=2`.

## Fast Chunk Delivery

In the Docker Compose setup, `VG_SHARD_ACCEL_REDIRECT=true` is set. The Python backend validates signed URLs and returns an `X-Accel-Redirect` header. NGINX intercepts this and serves the binary chunk files directly using `sendfile` for maximum performance.

## Running as a Non-Root User

The app and worker containers run as `1000:1000` by default, never as root unless `VG_UID=0` is set: the converters (MeshLab, Nexus, PotreeConverter) parse uploaded files, and a bug in one of them must not run with root rights. To run as another user (e.g., TrueNAS SCALE `apps` user 568:568), set `VG_UID` and `VG_GID` in `.env`.
*   The app and NGINX worker processes will run as this user.
*   The init container automatically `chown`s your data directories to match these IDs, so an existing install that ran as root is handed over on its first start with the new default.
*   The converters run without `VG_SECRET_KEY`, `VG_ADMIN_PASSWORD` and `VG_REDIS_URL` in their environment.

*For data formats, see the [Kiln Volume Format Specification](kiln_volume_format.md).*