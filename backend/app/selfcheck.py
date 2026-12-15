"""Checks that a build has what the conversions need, and prints the result as JSON:

    python -m app.selfcheck              (from source, in backend/)
    VolumeGallery.exe -m app.selfcheck   (the desktop build; also what its release workflow runs)

Imports every heavy library and runs each external converter once. Exits 1 when anything is missing. It does not
import app.config (which would create the data folders), so it is safe to run anywhere.
"""
import importlib
import json
import os
import subprocess
import sys

MODULES = ("numpy", "scipy", "dask.array", "tifffile", "zstandard", "isal", "pymeshlab", "PIL", "reportlab",
           "markdown_it", "sqlmodel", "fastapi", "uvicorn", "argon2", "jwt")
TOOLS = (("VG_POTREE_CONVERTER_BIN", "PotreeConverter", ["--help"]),
         ("VG_NXSBUILD_BIN", "nxsbuild", ["--help"]),
         ("VG_NXSCOMPRESS_BIN", "nxscompress", ["--help"]))


def check() -> dict:
    out = {"python": sys.version.split()[0], "frozen": bool(getattr(sys, "frozen", False)), "modules": {}, "tools": {}}
    for name in MODULES:
        try:
            importlib.import_module(name)
            out["modules"][name] = "ok"
        except Exception as exc:  # noqa: BLE001 (report anything)
            out["modules"][name] = f"ERROR: {type(exc).__name__}: {exc}"
    for var, default, args in TOOLS:
        exe = os.environ.get(var, default)
        try:
            proc = subprocess.run([exe, *args], capture_output=True, timeout=60)
            out["tools"][default] = {"path": exe, "ran": True, "exit": proc.returncode}
        except (OSError, subprocess.SubprocessError) as exc:
            out["tools"][default] = {"path": exe, "ran": False, "error": str(exc)}
    out["ok"] = (not any(str(v).startswith("ERROR") for v in out["modules"].values())
                 and all(t["ran"] for t in out["tools"].values()))
    return out


def main() -> int:
    if os.environ.get("VG_DESKTOP_LAYOUT") != "0":
        # Frozen: point the tool variables at the programs next to the exe, as the launcher does.
        try:
            from .desktop import configure_tools, resolve_layout
            configure_tools(resolve_layout(None))
        except Exception:  # noqa: BLE001
            pass
    result = check()
    print(json.dumps(result, indent=2))
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
