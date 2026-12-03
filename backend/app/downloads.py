"""Answering a download of a file from the data folder (an attachment, the result of a processing task).

Behind nginx the app only authorizes the request and names the file (X-Accel-Redirect): nginx sends it, with
Range support and without holding a worker of the app for the length of a multi-gigabyte transfer. Without it
(VG_SHARD_ACCEL_REDIRECT off, or a bare uvicorn) the app sends the file itself. Either way the file is offered as a
download of unknown type (never shown by the browser, so an uploaded HTML or SVG file cannot run as part of the app).
The one exception is file_preview: a short list of harmless types (images other than SVG, PDF, plain text, audio, video)
shown by the browser under a type the server picks from the extension (never the one the uploader claimed).
"""
import re
from pathlib import Path
from typing import Optional, Tuple
from urllib.parse import quote

from fastapi import HTTPException
from fastapi.responses import FileResponse, Response

from .config import settings

_ACCEL_PART_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]*$")


def content_disposition(filename: str) -> str:
    """A Content-Disposition header value for a download under `filename` (any characters)."""
    clean = (filename or "download").replace("\r", " ").replace("\n", " ").replace("\\", "_").replace('"', "'")
    ascii_name = clean.encode("ascii", "replace").decode("ascii").replace("?", "_")
    if ascii_name == clean:
        return f'attachment; filename="{ascii_name}"'
    return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(clean, safe='')}"


def file_download(path: Path, accel_parts: tuple, filename: str, prefix: Optional[str] = None) -> Response:
    """Sends `path` as a download named `filename`. `accel_parts` is where the file is below the volumes folder
    (slug, folder, file name): the path nginx serves it from, below `prefix` (the volumes' internal location by default;
    a project's files pass settings.PROJECT_ACCEL_PREFIX)."""
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Not found")
    headers = {
        "Content-Disposition": content_disposition(filename),
        "Content-Type": "application/octet-stream",
        "Cache-Control": "private, no-cache",
        "X-Content-Type-Options": "nosniff",
    }
    if settings.SHARD_ACCEL_REDIRECT and all(_ACCEL_PART_RE.fullmatch(p) for p in accel_parts):
        prefix = (prefix or settings.SHARD_ACCEL_PREFIX).rstrip("/")
        return Response(status_code=200, headers={**headers, "X-Accel-Redirect": f"{prefix}/{'/'.join(accel_parts)}"})
    return FileResponse(path, media_type="application/octet-stream", headers=headers)


# What may be shown in the browser: extension -> (kind, the type it is sent as). Nothing that can carry script
# (HTML, SVG, XML, JS ...) is in it; text is always sent as text/plain.
_PREVIEW_TYPES = {
    **{e: ("image", m) for e, m in {
        "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg", "gif": "image/gif",
        "webp": "image/webp", "avif": "image/avif", "bmp": "image/bmp"}.items()},
    "pdf": ("pdf", "application/pdf"),
    **{e: ("audio", m) for e, m in {
        "mp3": "audio/mpeg", "wav": "audio/wav", "ogg": "audio/ogg", "m4a": "audio/mp4", "flac": "audio/flac"}.items()},
    **{e: ("video", m) for e, m in {"mp4": "video/mp4", "webm": "video/webm", "mov": "video/quicktime"}.items()},
    **{e: ("text", "text/plain; charset=utf-8") for e in (
        "txt", "md", "csv", "tsv", "log", "json", "yaml", "yml", "ini", "toml", "py", "js", "ts", "sh", "tex", "xml")},
}


def preview_type(filename: str) -> Optional[Tuple[str, str]]:
    """(kind, content type) if a file of this name may be previewed, else None. kind: image, pdf, audio, video, text."""
    ext = (filename or "").rsplit(".", 1)[-1].lower() if "." in (filename or "") else ""
    return _PREVIEW_TYPES.get(ext)


def file_preview(path: Path, accel_parts: tuple, filename: str, prefix: Optional[str] = None) -> Response:
    """Like file_download, but shown by the browser (Content-Disposition: inline) when the type is one of _PREVIEW_TYPES."""
    kind = preview_type(filename)
    if kind is None:
        raise HTTPException(status_code=415, detail="This kind of file cannot be previewed")
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Not found")
    headers = {
        "Content-Disposition": content_disposition(filename).replace("attachment;", "inline;", 1),
        "Content-Type": kind[1],
        "Cache-Control": "private, no-cache",
        "X-Content-Type-Options": "nosniff",
    }
    if kind[0] != "pdf":   # (the PDF viewer of the browsers does not work inside a sandbox)
        headers["Content-Security-Policy"] = "default-src 'none'; sandbox"
    if settings.SHARD_ACCEL_REDIRECT and all(_ACCEL_PART_RE.fullmatch(p) for p in accel_parts):
        prefix = (prefix or settings.SHARD_ACCEL_PREFIX).rstrip("/")
        return Response(status_code=200, headers={**headers, "X-Accel-Redirect": f"{prefix}/{'/'.join(accel_parts)}"})
    return FileResponse(path, media_type=kind[1], headers=headers)
