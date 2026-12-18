"""Read-only mode (VG_READ_ONLY): the desktop edition's viewer, shipped on a disk together with its data.

The signed-in user still sees everything (the local admin), but nothing on the disk may change: no uploads, no
editing, no deleting, no access or share changes. What a reader may do on a server stays possible, because it is
personal to the user and leaves the datasets alone: saved views and paths, their own folders, TIFF stack and PDF
exports (which expire by themselves), reading slices, and signing out.

The check is a middleware (web_security.SecurityMiddleware) on the request's method and path, so an endpoint added
later is refused until it is listed here: the safe default for a disk sent to a client.
"""
import re

SAFE_METHODS = frozenset(("GET", "HEAD", "OPTIONS"))

# (method, path) pairs that are allowed although they write. Paths are matched in full.
_ALLOWED = [
    (("POST",), r"/api/auth/logout"),
    # the slice viewer asks for slices with a POST (a plan, then blocks): reading only
    (("POST",), r"/api/volumes/\d+/slices/[^/]+/(plan|blocks)"),
    # saved views and saved paths: personal to the user
    (("POST",), r"/api/volumes/\d+/(bookmarks|paths)"),
    (("PUT", "PATCH", "DELETE"), r"/api/volumes/\d+/(bookmarks|paths)/\d+"),
    # personal folders (only their owner sees them) and what is filed in them
    (("POST",), r"/api/folders"),
    (("PATCH", "DELETE"), r"/api/folders/\d+"),
    (("PUT",), r"/api/folders/items"),
    # exports: a TIFF stack of a volume, the PDF of a project's report (deleting a task is not here: it can also
    # discard a filtered dataset, and exports expire by themselves)
    (("POST",), r"/api/processing/(tiff-export|report-pdf)/\d+"),
]
_ALLOWED = [(frozenset(methods), re.compile(pattern)) for methods, pattern in _ALLOWED]

MESSAGE = "This is the read-only viewer: it shows the data on this disk but cannot change it."


def allowed(method: str, path: str) -> bool:
    """Whether a request may go through in read-only mode."""
    method = (method or "").upper()
    if method in SAFE_METHODS:
        return True
    path = (path or "").rstrip("/") or "/"
    return any(method in methods and rx.fullmatch(path) for methods, rx in _ALLOWED)
