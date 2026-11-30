"""Where a project's report text lives: the file <projects>/<slug>/report/report.md, next to the report's images.

The database keeps only who saved the text last and when (ProjectReport); the text itself is this file, so it can be
read, backed up and diffed like any other file. The file is replaced atomically, so a reader never sees half a text,
and it goes away with the project's folder.

The images in the same folder are named <id>__<name> (see routers/reports.py), so none of them can be called report.md.
`legacy_base` is for the upgrade from the time when volumes had the reports (migrate_projects.py, database.py): then
the text was <volumes>/<slug>/report.md (or <volumes>/<slug>/report/report.md).
"""
import os
import secrets
from pathlib import Path
from typing import Optional

from .config import settings

REPORT_FILE = "report.md"


def report_path(slug: str, legacy_base: Optional[Path] = None) -> Path:
    if legacy_base is not None:
        # The old code kept the text beside the volume's files; its docs (and tests) say in a report/ folder. Take
        # whichever exists, so an installation made by either version migrates.
        flat, nested = legacy_base / slug / REPORT_FILE, legacy_base / slug / "report" / REPORT_FILE
        return nested if (not flat.exists() and nested.exists()) else flat
    return settings.PROJECTS_DIR / slug / "report" / REPORT_FILE


def read_text(slug: str, legacy_base: Optional[Path] = None) -> str:
    """The saved text; "" when none has been saved. Invalid UTF-8 (a hand-edited file) is shown with U+FFFD, not an error."""
    try:
        return report_path(slug, legacy_base).read_bytes().decode("utf-8", errors="replace")
    except FileNotFoundError:
        return ""


def write_text(slug: str, text: str, legacy_base: Optional[Path] = None) -> None:
    """Replaces the text (written as given: no newline translation). Raises OSError if it cannot be saved, and
    UnicodeEncodeError for text that is not valid Unicode (a lone surrogate)."""
    data = text.encode("utf-8")
    path = report_path(slug, legacy_base)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{REPORT_FILE}.{os.getpid()}.{secrets.token_hex(4)}.tmp")
    try:
        with open(tmp, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise
