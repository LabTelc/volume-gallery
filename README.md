# Volume Gallery

A small self-hosted gallery for CT volumes, viewed in-browser with [kiln-render](https://github.com/MPanknin/kiln-render) (WebGPU, kiln sharded binary).

## Features and Roles

Projects (a report, attachments and datasets: volumes, meshes and point clouds) are managed through a web UI; every user can also organise them in personal folders. See [docs/projects.md](docs/projects.md). The gallery can be searched, filtered, sorted, and laid out by folder, flat, or by type. Share links last from 1 hour up to 1 year, or never expire.

Three user roles manage the system:
*   **Admin:** Add/remove/disable users, change roles, make password links for new users and resets.
*   **Editor:** Upload/delete volumes, grant or revoke reader access to them. (Editors can also manage metadata, folders, and thumbnails).
*   **Reader:** View the volumes they've been given access to, download meshes.

## Quickstart (Docker Compose)

```bash
cp .env.example .env
# edit .env: set VG_SECRET_KEY and VG_ADMIN_PASSWORD
./nginx/generate-self-signed-cert.sh <your-host-ip-or-name>
docker compose up -d --build
```
*Note: The app is then available at `https://<host>:8443/`. HTTPS is strictly required for the WebGPU viewer.*

## Quickstart (Local Development)

```bash
cd backend
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
pip install -r requirements-pores.txt   # optional: splitting pores, pore networks, local thickness (PoreSpy)
export VG_DATA_DIR=../data
export VG_SECRET_KEY=$(python -c "import secrets; print(secrets.token_hex(32))")
export VG_ADMIN_PASSWORD='pick-a-password'  # only used to create the first admin
export VG_COOKIE_SECURE=0                   # plain http only: see below
uvicorn app.main:app --reload --port 8000
```
The frontend is bundled with webpack, and the backend serves the result (`frontend/dist`), so build it once first
(Node 20+; `KILN_RENDER_LIB` is the patched `kiln-render.js` that the Docker build makes in its `kiln` stage, with the
`blosc-*.js`/`lz4-*.js`/`zstd-*.js` files next to it):
```bash
cd frontend
npm ci
KILN_RENDER_LIB=/path/to/kiln-render/lib/kiln-render.js npm run build   # or `npm run watch` while editing
```
Then open `http://localhost:8000`, sign in as `admin` with the password you set. Sign-in is an HttpOnly session cookie that is
`Secure` (and named `__Host-vg_session`) by default, which browsers only accept over https: `VG_COOKIE_SECURE=0` (set above)
turns that off for local development over plain http, and only there (see [docs/auth.md](docs/auth.md)). If you open the
app through a differently named address than the one the browser shows (a tunnel, another proxy), list that origin in
`VG_ALLOWED_ORIGINS`. (The Potree and 3DHOP viewers load their
libraries from `frontend/dist/vendor`, which only the Docker image fills: the point cloud and mesh viewers need it.)

## Documentation

Detailed documentation has been split into the following guides:

*   **[Usage & UI Guide](docs/usage_ui_guide.md)**: Uploading volumes, UI features (bookmarks, animations, slice sweeps), branding, and histograms.
*   **[Configuration](docs/configuration.md)**: Every setting of `.env` / `docker-compose.yml` in one table, with defaults.
*   **[Authentication](docs/auth.md)**: The session cookie, CSRF checks, security headers, sign-in lockout, share-link guests, and what a reverse proxy must pass through.
*   **[Deployment Guide](docs/deployment_guide.md)**: TrueNAS SCALE deployment, HTTPS/TLS requirements, Docker Hub publishing, and backups.
*   **[Architecture & Internals](docs/architecture_internals.md)**: Backend/frontend design, job queues (Redis), background processing, and permissions.
*   **[Desktop Edition](docs/desktop.md)**: The portable Windows build (double-click from an external disk), building the frontend without Docker, and its release workflow.
*   **[Languages](docs/translations.md)**: The interface in English, Czech and German: how the language is chosen, and how to add another one.
*   **[Kiln Volume Format](docs/kiln_volume_format.md)**: Deep dive into the sharded volume format specification.
## License

Copyright (C) 2026 ITAM CAS CZ, Antonín Zajíček <zajicek@itam.cas.cz>

This program is free software: you can redistribute it and/or modify it under the terms of the
GNU General Public License as published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version. It is distributed in the hope that it will be
useful, but WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or FITNESS
FOR A PARTICULAR PURPOSE. See the [LICENSE](LICENSE) file for details.

Third-party components keep their own licenses: kiln-render (Apache-2.0), Nexus and VCGlib (GPL-3.0).

## Contact

Questions, bug reports and licensing enquiries: zajicek@itam.cas.cz or GitHub issues in this repository