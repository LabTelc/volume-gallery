# Configuration

All settings are environment variables. With Docker Compose you set them in `.env` (copy
`.env.example`, which lists every one of them); `docker-compose.yml` passes them on to the
containers. Defaults below are the ones used when a variable is unset or empty.

"Used by" names the container that reads the variable: **compose** = read by Docker Compose
itself (mounts, ports, user, image), **init** = the one-shot folder helper, **app** = the web
application, **worker** = the conversion worker, **nginx** = the reverse proxy.

| Variable | Default | Used by | Description |
|---|---|---|---|
| `VG_SECRET_KEY` | none (required) | app, worker | Signs login and download tokens; at least 32 characters. The app refuses to start without it; changing it signs everyone out. |
| `VG_ADMIN_USER` | `admin` | app | User name of the first-run admin, created only when there are no users. |
| `VG_ADMIN_PASSWORD` | none | app | Password of that first admin. Needed only while there are no users; the app refuses to start when it would create the admin with a password shorter than `VG_MIN_PASSWORD_LENGTH`, an example value (`changeme`, `your-password`, ...) or the user name. |
| `VG_HOST_DATA_DIR` | `./data` (`.env.example`: `/mnt/tank/apps/volume-gallery/data`) | compose, init, nginx | Host folder mounted as `/data`: database, volumes, meshes, point clouds. |
| `VG_HOST_PROCESSING_DIR` | `./processing` | compose, init, nginx | Host scratch folder mounted as `/processing` for uploads and conversions; allow 2–3 times the largest upload. |
| `VG_PROCESSING_DIR` | empty (= `/processing`) | app, worker | Processing path inside the containers; normally left empty. |
| `VG_HOST_BRANDING_DIR` | `./branding` | compose | Host folder with `branding.toml` and logos, mounted read-only at `/branding`. |
| `VG_CERT_DIR` | `./nginx/certs` | compose, nginx | Host folder with `fullchain.pem` and `privkey.pem`. |
| `VG_IMAGE` | `volume-gallery:latest` | compose | Image of the app and the worker (e.g. a Docker Hub image). |
| `VG_UID` | `1000` | compose, init, nginx | Numeric user the app, worker and nginx workers run as (TrueNAS apps user: 568; `0` = root, not recommended). |
| `VG_GID` | `1000` | compose, init, nginx | Numeric group they run as. |
| `VG_HTTP_PORT` | `8080` | compose | Host port for HTTP (redirects to HTTPS). |
| `VG_HTTPS_PORT` | `8443` | compose, nginx | Host port for HTTPS; also used in redirects and forwarded headers. |
| `VG_NGINX_REQUEST_BUFFERING` | `off` | nginx | `off` streams uploads straight to disk; `on` buffers them in nginx. |
| `VG_SHARD_ACCEL_REDIRECT` | `true` | app | Let nginx serve volume data files (X-Accel-Redirect). Use `false` without nginx. |
| `VG_REDIS_URL` | `redis://redis:6379/0` | app, worker | Redis job queue. Without it the web process converts uploads itself. |
| `VG_QUEUE_NAME` | `volume-gallery` | app, worker | Name of the queue; must be the same for both. |
| `VG_JOB_TIMEOUT_HOURS` | `72` | app | Longest a queued conversion may run (0 = no limit). |
| `VG_CONVERTER_TIMEOUT_HOURS` | `24` | app, worker | Longest a mesh or point-cloud converter may run on one upload (0 = no limit). |
| `VG_MESH_MAX_TEXTURE_SIZE` | `8192` | app, worker | Mesh textures larger than this (longest side, px) are scaled down while converting; 0 keeps them. |
| `VG_MESH_EXTRA_MAX_MB` | `256` | app | Largest texture or `.mtl` file uploaded together with a mesh, in MB. |
| `VG_UPLOAD_STAGING_MAX_AGE_HOURS` | `24` | app | Unclaimed staged uploads older than this are deleted. |
| `VG_ACCESS_TOKEN_MINUTES` | `480` | app | Lifetime of the bearer access token (API / CLI clients; see `VG_ALLOW_BEARER_AUTH`). |
| `VG_COOKIE_SECURE` | `1` | app | `0` only for local development over plain http: the session cookie then has no `Secure` flag and is called `vg_session` instead of `__Host-vg_session`. |
| `VG_SESSION_IDLE_MINUTES` | `480` | app | A browser session ends after this long without a request. |
| `VG_SESSION_ABSOLUTE_HOURS` | `24` | app | ... and in any case this long after sign-in. |
| `VG_REMEMBER_DAYS` | `30` | app | "Keep me signed in": cookie `Max-Age` and absolute limit, in days. |
| `VG_REMEMBER_IDLE_DAYS` | `7` | app | Idle limit of a "keep me signed in" session, in days. |
| `VG_ALLOW_BEARER_AUTH` | `0` | app | `1`: the login also returns a bearer access token and `Authorization: Bearer` works for API / CLI clients. `0`: browser cookie only (default). Share-link tokens are always accepted. See [auth.md](auth.md). |
| `VG_LOGIN_WINDOW_MINUTES` | `15` | app | Window in which failed sign-ins are counted for the lockout. |
| `VG_LOGIN_MAX_FAILURES` | `5` | app | Failures for one name from one address before it is locked out for the rest of the window. |
| `VG_LOGIN_MAX_FAILURES_PER_IP` | `30` | app | Failures from one address (any names). |
| `VG_LOGIN_MAX_FAILURES_PER_USER` | `50` | app | Failures for one name (any address). Does not lock out addresses the account signed in from within `VG_LOGIN_TRUSTED_DAYS`. |
| `VG_LOGIN_TRUSTED_DAYS` | `30` | app | Days a successful sign-in keeps its address exempt from the per-name limit above (`0` = no exemption). |
| `VG_ALLOWED_ORIGINS` | empty | app | Extra origins (comma separated, e.g. `https://gallery.example.org`) that may send state-changing requests besides the one the request was made to. |
| `VG_CSP` | `enforce` | app | `enforce`, `report-only` (violations only show in the browser console) or `off`. |
| `VG_HSTS_MAX_AGE` | `0` | app | `Strict-Transport-Security` max-age in seconds on https requests; 0 = not sent. Leave at 0 with a self-signed certificate. |
| `VG_FILE_TOKEN_MINUTES` | `30` | app | Lifetime of the token that authorizes a data or mesh download. |
| `VG_MIN_PASSWORD_LENGTH` | `8` | app | Shortest password accepted. |
| `VG_PASSWORD_LINK_HOURS` | `72` | app | How long a set-password / reset link works. |
| `VG_AUDIT_RETENTION_DAYS` | `0` | app | Days the audit log is kept (0 = for ever). |
| `VG_SHARE_CODE_MIN_LENGTH` | `8` | app | Shortest share-link code (at least 4 is enforced). |
| `VG_SHARE_CODE_MAX_LENGTH` | `24` | app | Longest share-link code (at least 8 is enforced). |
| `VG_THUMBNAIL_MAX_MB` | `5` | app | Largest accepted thumbnail upload, in MB. |
| `VG_FILE_META_CACHE_TTL_SECONDS` | `60` | app | How long a scan of a volume's files is cached. |
| `VG_SLICE_CACHE_MB` | `2048` | app | RAM for decoded slice slabs shared by all viewers (0 = no cache, much slower). |
| `VG_SLICE_BUILD_THREADS` | `2` | app | Slabs decoded in parallel. |
| `VG_SLICE_ZSTD_LEVEL` | `1` | app | zstd level for planes sent to the browser (1 = fastest). |
| `VG_HISTOGRAM_THREADS` | empty (= smaller of 4 and the CPU count) | app, worker | Threads used to compute histograms. |
| `VG_HISTOGRAM_BACKFILL` | `1` | app | Compute missing histograms of existing volumes in the background at start-up (`0` turns it off). |
| `VG_LEVEL_BACKFILL` | `1` | app | Add the coarser levels the 3D viewer needs to existing volumes packed without them (flat or long volumes, which failed with *"The coarsest level needs N pinned bricks"*), in the background at start-up (`0` turns it off). |
| `VG_EXPORT_RETENTION_HOURS` | `24` | app, worker | How long a finished TIFF stack (a ZIP) is kept for download before it is deleted, in hours (fractions are fine). The Processing page shows the time left. |
| `VG_EXPORT_MAX_GB` | `0` (no limit) | app | Largest TIFF stack that may be requested, in GB of voxel data. Levels over it are shown as unavailable; the coarser ones stay. |
| `VG_EXPORT_MIN_FREE_GB` | `10` | app | A TIFF stack is refused (HTTP 507) while it, together with the stacks still queued or being made, would leave less than this many GB free on the data disk. `0` = no check. |
| `VG_EXPORT_THREADS` | empty (= smaller of 4 and the CPU count) | app, worker | Threads that decode bricks while a TIFF stack is made. A stack holds about 64 slices in RAM at a time (64 x width x height x bytes per voxel; 0.5 GB for a 2000 x 2000 x 16-bit level). |
| `VG_FILTER_MIN_FREE_GB` | `20` | app | A filtered dataset is refused (HTTP 507) while it, with the filtered datasets and TIFF stacks still queued or being made, would leave less than this many GB free on the data disk; the same floor applies to the processing disk (one pool when both are on the same disk). Editors and administrators are held to it too. A running copy is also stopped when free space falls below half of it. `0` = no check. |
| `VG_FILTER_USER_QUOTA_GB` | `20` | app | What one reader may keep in filtered datasets they made, in all projects (measured on disk, plus what queued copies reserved). A reader frees room by deleting their copies (Processing page > *Delete dataset*). Editors and administrators have no per-person budget. `0` = no limit. |
| `VG_FILTER_PROJECT_QUOTA_GB` | `0` (no limit) | app | What filtered datasets may take in one project, whoever made them (editors included). |
| `VG_FILTER_MAX_GB` | `10` | app | The largest single filtered dataset a reader may ask for (the estimated size on disk). Levels over it are shown as not allowed; the coarser ones stay. Editors are not limited. `0` = no limit. |
| `VG_FILTER_MAX_ACTIVE` | `4` | app | Filtered datasets waiting or running at once on the whole server (they use a lot of CPU). `0` = no limit. |
| `VG_FILTER_SIZE_FACTOR` | `1.5` | app | How much larger than the source level (compressed) a filtered dataset is assumed to be when its size is estimated before it is made. Filters that sharpen make noise that compresses badly; denoising makes the copy smaller. The estimate never exceeds the raw voxels. |
| `VG_FILTER_MAX_MINUTES` | `120` | app | The longest one filtered dataset made by a reader may take on this server. Before a request is queued, one sample slice is filtered on the server and the time scaled to the region; a copy over the limit is refused (HTTP 413) with the estimate. Editors and administrators are not limited. `0` = no limit. |
| `VG_FILTER_TTL_DAYS` | `0` (never) | app | Filtered datasets made by readers are deleted this many days after they were made, unless an editor pinned them (the **Storage** page > *Filtered datasets*). Copies made by editors are never deleted. Each deletion is on the audit trail (`volume.expire`). The check runs with the task cleanup (at start-up, every few minutes while the server runs, and when the Processing page asks). |
| `VG_FILTER_THREADS` | empty (= smaller of 4 and the CPU count) | app, worker | Slices filtered at the same time. Each thread holds a few float32 images of one slice (about 0.25 GB for a 4000 x 4000 slice), and a brick layer of the source (64 slices) is read at a time, two with a slab. |
| `VG_VOLUME_MESH_MAX_FACES` | `30000000` | app, worker | The most triangles a *Mesh from volume* run may find before it is cleaned up and simplified (about 60 bytes each in memory while the pieces are sorted out); a run that would make more is refused before it is queued (from the estimate) or stopped. `0` = no limit. Who may make meshes, and a reader's time limit (`VG_FILTER_MAX_MINUTES`), follow the filtered datasets. |
| `VG_VOLUME_MESH_MAX_TARGET_FACES` | `10000000` | app | The most triangles a person may ask the simplified mesh to keep. |
| `VG_TASK_MAX_ACTIVE_PER_USER` | `1` | app | Tasks one reader may have waiting or running at once (editors and administrators are not limited; `0` = no limit). |
| `VG_TASK_MAX_PER_DAY` | `5` | app | Tasks one reader may start in any 24 hours (editors and administrators are not limited; `0` = no limit). Asking again for a task that already exists does not count. |
| `VG_PDF_FONT_DIR` | empty (= the usual system font folders) | app, worker | Folder with the DejaVu Sans fonts (`DejaVuSans.ttf`, `-Bold`, `-Oblique`, `-BoldOblique`, `DejaVuSansMono.ttf`) used for the PDF of a project's report. The Docker image installs `fonts-dejavu-core` and `fonts-dejavu-extra` (the italic faces; when they are missing italic text is printed upright), and `fonts-liberation2` and `fonts-noto-core` for the other families a person can choose when exporting (a family is offered only when its files are found, here or in this folder; drop the two packages from `backend/Dockerfile` to offer only DejaVu); without the fonts the PDF falls back to Helvetica and letters outside Western European text become `?`. |
| `VG_REPORT_IMAGE_MAX_MB` | `20` | app | Largest image that may be added to a report, in MB. |
| `VG_MAX_REGIONS_PER_VOLUME` | `200` | app | Named regions of interest a volume may have (`0` = no limit). Pore analyses (*Tools > Pores*) do not count. |
| `VG_REGION_GROW_VOXELS` | `0` (no limit) | app | *Grow in 3D* (Tools › Regions) grows a region at a level of the volume with at most this many voxels (by default the finest such level): the time and the scratch space (one bit per voxel) grow with it. Also the largest region export (at the level chosen). |
| `VG_REGION_IMPORT_VOXELS` | `VG_REGION_GROW_VOXELS` if set, else `512000000` (`docker-compose.yml`: `5120000000`) | app, worker | The largest label volume an import accepts. Unlike the other region work, an import holds the whole file in memory (up to 4 bytes per voxel), so size it to the server's memory. |
| `VG_REGION_SYNC_VOXELS` | `32000000` | app | A region whose bounding box holds at most this many voxels (at the level asked for) gets its statistics during the request; a larger one becomes a *Region statistics* task on the Queue page (the limits on readers' tasks apply). |
| `VG_MAX_BOOKMARKS_PER_USER` | `10` | app | Bookmarks one user may keep per volume (`0` = no limit). The limit is each user's own and each volume's own; a bookmark carries a picture of up to 60 kB. |
| `VG_MAX_PATHS_PER_USER` | `5` | app | Saved camera paths, turntables and slice sweeps one user may keep per volume (`0` = no limit). |

## Fixed inside the image

These are set by the image or are tied to other files, so they are not meant to be changed from
`.env`: `VG_DATA_DIR` (`/data`), `VG_FRONTEND_DIR`, `VG_BRANDING_DIR` (use `VG_HOST_BRANDING_DIR`),
`VG_NXSBUILD_BIN`, `VG_NXSCOMPRESS_BIN`, `VG_POTREE_CONVERTER_BIN` (converter paths) and
`VG_SHARD_ACCEL_PREFIX` (must match the internal location in `nginx/nginx.conf.template`).
