"""Builds the frontend without Docker: the same result as the Docker image's /frontend, in frontend/dist.

    python desktop/build_frontend.py [--skip-kiln-tests] [--reuse-kiln]

Needs Python 3.9+, git, Node 20+ with npm, and Bun (https://bun.sh) on PATH. Works on
Windows, Linux and macOS. The steps are the Docker build's (backend/Dockerfile), and the versions and SHA-256 sums are
read from that file, so the two stay in step:

 1. kiln-render (the volume renderer): the pinned release, our patches (backend/kiln-patches), its own tests, its
    library build -> frontend/vendor/kiln-render/lib/ (where webpack.config.js looks for it).
 2. The frontend bundle: npm ci && npm run build -> frontend/dist/.
 3. The prebuilt viewer libraries the mesh and point-cloud pages load: 3DHOP and Potree -> frontend/dist/vendor/.

Afterwards `uvicorn app.main:app` or `python -m app.desktop` (in backend/) serves frontend/dist.
"""
import argparse
import re
import shutil
import tempfile
from pathlib import Path

from _common import REPO, CACHE, DOCKERFILE, copy_tree, dockerfile_value, download, extract, log, run, single_child

FRONTEND = REPO / "frontend"
KILN_PATCHES = REPO / "backend" / "kiln-patches"
KILN_TARGET = FRONTEND / "vendor" / "kiln-render" / "lib"


def bun_cmd() -> list:
    # (Not `npx bun`: on Windows its bun.exe is a placeholder that its install script replaces, and npx does not
    # always run that script.)
    if shutil.which("bun"):
        return ["bun"]
    raise SystemExit(
        "Bun is needed to build kiln-render and is not on PATH. Install it with\n"
        '  Windows:      powershell -c "irm bun.sh/install.ps1 | iex"     (or: npm install -g bun)\n'
        "  Linux/macOS:  curl -fsSL https://bun.sh/install | bash\n"
        "then open a new terminal."
    )


def build_kiln(skip_tests: bool) -> None:
    url = dockerfile_value(r'"(https://github\.com/MPanknin/kiln-render/archive/refs/tags/[^"]+\.zip)"', "kiln-render URL")
    sha = dockerfile_value(r"ARG KILN_RENDER_SHA256=([0-9a-f]{64})", "KILN_RENDER_SHA256")
    archive = download(url, sha, name="kiln-render-" + url.rsplit("/", 1)[-1])
    src = single_child(extract(archive, CACHE / "kiln-render"))

    # The patches, with LF line ends (the Dockerfile strips CRs too), applied with git as a plain patch tool.
    with tempfile.TemporaryDirectory() as tmp:
        patches = []
        for patch in sorted(KILN_PATCHES.glob("*.patch")):
            fixed = Path(tmp) / patch.name
            fixed.write_bytes(patch.read_bytes().replace(b"\r\n", b"\n"))
            patches.append(str(fixed))
        if not patches:
            raise SystemExit(f"no patches in {KILN_PATCHES}")
        # The cache lies inside this repository, and `git apply` run in a repository silently skips paths outside
        # the current folder: the ceiling keeps git from finding the repository, so it applies the patches as given.
        run(["git", "apply", "--verbose", "--ignore-whitespace", *patches], cwd=src,
            env={"GIT_CEILING_DIRECTORIES": str(src.parent)})

    bun = bun_cmd()
    run([*bun, "install", "--frozen-lockfile"], cwd=src)
    if not skip_tests:
        run([*bun, "run", "test", "--", "--run"], cwd=src)
    run([*bun, "run", "build:lib"], cwd=src)

    lib = src / "lib" / "kiln-render.js"
    text = lib.read_text(encoding="utf-8")
    # The same checks as the Dockerfile: every patch must have made it into the built library.
    checks = re.findall(r"""grep -q (["'])(.+?)\1 lib/kiln-render\.js""", DOCKERFILE.read_text(encoding="utf-8"))
    missing = [needle for _, needle in checks if needle not in text]
    if not checks or missing:
        raise SystemExit(f"kiln-render build is missing patched code: {missing or 'no checks found in the Dockerfile'}")

    if KILN_TARGET.exists():
        shutil.rmtree(KILN_TARGET)
    KILN_TARGET.mkdir(parents=True)
    for js in (src / "lib").glob("*.js"):  # kiln-render.js and the codec chunks it loads on demand
        shutil.copy2(js, KILN_TARGET / js.name)
    log(f"kiln-render -> {KILN_TARGET}")


def build_bundle() -> None:
    run(["npm", "ci", "--no-audit", "--no-fund"], cwd=FRONTEND)
    run(["npm", "run", "build"], cwd=FRONTEND)


def add_vendor_libraries() -> None:
    vendor = FRONTEND / "dist" / "vendor"

    ref = dockerfile_value(r"ARG THREEDHOP_REF=([0-9a-f]{40})", "THREEDHOP_REF")
    sha = dockerfile_value(r"ARG THREEDHOP_SHA256=([0-9a-f]{64})", "THREEDHOP_SHA256")
    archive = download(f"https://github.com/cnr-isti-vclab/3DHOP/archive/{ref}.zip", sha, name=f"3dhop-{ref}.zip")
    src = single_child(extract(archive, CACHE / "3dhop"))
    copy_tree(src / "minimal", vendor / "3dhop")

    url = dockerfile_value(r'"(https://github\.com/potree/potree/releases/download/[^"]+\.zip)"', "Potree URL")
    sha = dockerfile_value(r"ARG POTREE_SHA256=([0-9a-f]{64})", "POTREE_SHA256")
    src = single_child(extract(download(url, sha), CACHE / "potree"))
    copy_tree(src / "build" / "potree", vendor / "potree")
    copy_tree(src / "libs", vendor / "libs")
    log(f"3DHOP, Potree -> {vendor}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--skip-kiln-tests", action="store_true", help="do not run kiln-render's own tests")
    parser.add_argument("--reuse-kiln", action="store_true",
                        help="keep frontend/vendor/kiln-render/lib when it is there already (quicker rebuilds)")
    args = parser.parse_args()

    if args.reuse_kiln and (KILN_TARGET / "kiln-render.js").exists():
        log(f"reusing {KILN_TARGET}")
    else:
        build_kiln(args.skip_kiln_tests)
    build_bundle()
    add_vendor_libraries()
    log(f"done: {FRONTEND / 'dist'}")


if __name__ == "__main__":
    main()
