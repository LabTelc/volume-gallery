"""Files attached to a project (shown on its report page).

GET    /api/projects/{id}/attachments                      the list (anyone who can see the project)
POST   /api/projects/{id}/attachments                      attach a file (editor): `file`, or `attachment_upload_id`
                                                           from PUT /api/uploads/attachment; one file per request
PATCH  /api/projects/{id}/attachments/{aid}                rename it or change its description (editor)
DELETE /api/projects/{id}/attachments/{aid}                remove it (editor)
GET    /api/projects/{id}/attachments/{aid}/download-url   a short-lived link; the file itself is at
GET    /api/projects/{id}/attachment-file/{token}/{aid}
GET    /api/projects/{id}/attachments/{aid}/preview-url    the same for showing the file in the browser (only for the types
GET    /api/projects/{id}/attachment-preview/{token}/{aid} that AttachmentRead.preview names; 415 for the others)
GET    /api/projects/{id}/attachments-zip-url              a short-lived link to all the files in one ZIP; the ZIP itself is at
GET    /api/projects/{id}/attachments-zip/{token}          (made while it is sent: nothing is kept, the download starts at once)

The files are kept in <projects>/<slug>/attachments/<id>__<name>: they go with the project when it is deleted and
count in its disk usage. Downloads follow the project's rules (like a mesh): whoever can see the project may take
them, a share link only when it allows downloads. They are sent as a download, never opened by the browser, except for the preview of a few harmless types
(images, PDF, text, audio, video): see downloads.file_preview.
"""
import re
import time
import zipfile
from pathlib import Path
from typing import Iterator, List, Optional, Tuple

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import StreamingResponse
from sqlmodel import Session, select

from .. import audit, workdir
from ..config import settings
from ..database import get_session
from ..deps import get_current_user, require_editor
from ..downloads import content_disposition, file_download, file_preview, preview_type
from ..models import Project, ProjectAttachment, User
from ..schemas import AttachmentRead, AttachmentUpdate, FileAccessUrl
from ..security import create_file_token
from .projects import project_dir, visible_project
from .volumes import _check_file_token, _require_download

router = APIRouter(prefix="/api/projects", tags=["attachments"])

ATTACHMENTS_DIR = "attachments"
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")


def attachments_dir(slug: str) -> Path:
    return project_dir(slug) / ATTACHMENTS_DIR


def _display_name(name: str) -> str:
    """The name of an attachment as shown and as saved by the browser: no folders, no control characters."""
    name = _CONTROL_RE.sub("", (name or "").replace("\\", "/").split("/")[-1]).strip()
    return name[-255:] or "file"


def _read(att: ProjectAttachment, names: dict) -> AttachmentRead:
    created = att.created_at
    return AttachmentRead(
        id=att.id, filename=att.filename, size=att.size, content_type=att.content_type or "",
        description=att.description or "", created_at=created.isoformat() if created else "",
        created_by_name=names.get(att.created_by),
        preview=(preview_type(att.filename) or ("",))[0],
    )


def list_attachments(session: Session, project_id: int) -> List[AttachmentRead]:
    rows = session.exec(select(ProjectAttachment).where(ProjectAttachment.project_id == project_id)
                        .order_by(ProjectAttachment.id)).all()
    ids = {r.created_by for r in rows if r.created_by}
    names = {u.id: u.username for u in session.exec(select(User).where(User.id.in_(ids))).all()} if ids else {}
    return [_read(r, names) for r in rows]


def _get(session: Session, project_id: int, attachment_id: int) -> ProjectAttachment:
    att = session.get(ProjectAttachment, attachment_id)
    if att is None or att.project_id != project_id:
        raise HTTPException(status_code=404, detail="Attachment not found")
    return att


@router.get("/{project_id}/attachments", response_model=List[AttachmentRead])
def get_attachments(project_id: int, session: Session = Depends(get_session), user: User = Depends(get_current_user)):
    visible_project(session, user, project_id)
    return list_attachments(session, project_id)


@router.post("/{project_id}/attachments", response_model=AttachmentRead)
def add_attachment(
    project_id: int,
    request: Request,
    file: Optional[UploadFile] = File(None, description="The file"),
    attachment_upload_id: Optional[str] = Form(None, description="Instead of file: an id from PUT /api/uploads/attachment"),
    description: str = Form("", max_length=2000),
    session: Session = Depends(get_session),
    editor: User = Depends(require_editor),
):
    project = session.get(Project, project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="Project not found")
    if (file is None) == (not attachment_upload_id):
        raise HTTPException(status_code=400, detail="Provide exactly one of file or attachment_upload_id")
    staged = workdir.claim_upload(attachment_upload_id, "attachment", editor.id) if attachment_upload_id else None
    shown = _display_name(staged.filename if staged else file.filename)

    att = ProjectAttachment(
        project_id=project_id, filename=shown, stored_name="", description=description.strip(),
        content_type=(getattr(file, "content_type", None) or "")[:200] if file else "", created_by=editor.id,
    )
    session.add(att)
    session.flush()  # the id is part of the name on disk
    att.stored_name = f"{att.id}__{workdir.safe_filename(shown)}"
    dest = attachments_dir(project.slug) / att.stored_name
    try:
        dest.parent.mkdir(parents=True, exist_ok=True)
        workdir.accept_upload(file, staged, dest, save_now=True)
        att.size = dest.stat().st_size
    except Exception as exc:  # noqa: BLE001
        session.rollback()
        dest.unlink(missing_ok=True)
        raise HTTPException(status_code=400, detail=f"Could not save the file: {exc}")
    audit.record(session, request, editor, "attachment.add", "project", project.id, project.slug,
                 filename=shown, size=att.size)
    session.add(att)
    session.commit()
    session.refresh(att)
    return _read(att, {editor.id: editor.username})


@router.patch("/{project_id}/attachments/{attachment_id}", response_model=AttachmentRead)
def update_attachment(
    project_id: int, attachment_id: int, body: AttachmentUpdate, request: Request,
    session: Session = Depends(get_session), editor: User = Depends(require_editor),
):
    att = _get(session, project_id, attachment_id)
    if body.filename is not None:
        att.filename = _display_name(body.filename)  # only the name shown: the file on disk keeps its name
    if body.description is not None:
        att.description = body.description.strip()
    session.add(att)
    session.commit()
    session.refresh(att)
    return _read(att, {})


@router.delete("/{project_id}/attachments/{attachment_id}")
def delete_attachment(
    project_id: int, attachment_id: int, request: Request,
    session: Session = Depends(get_session), editor: User = Depends(require_editor),
):
    att = _get(session, project_id, attachment_id)
    project = session.get(Project, project_id)
    if project is not None and att.stored_name:
        (attachments_dir(project.slug) / att.stored_name).unlink(missing_ok=True)
    audit.record(session, request, editor, "attachment.delete", "project", project_id,
                 project.slug if project else "", filename=att.filename)
    session.delete(att)
    session.commit()
    return {"ok": True}


@router.get("/{project_id}/attachments/{attachment_id}/download-url", response_model=FileAccessUrl)
def attachment_download_url(
    project_id: int, attachment_id: int,
    session: Session = Depends(get_session), user: User = Depends(get_current_user),
):
    visible_project(session, user, project_id)
    _get(session, project_id, attachment_id)
    _require_download(user)
    token = create_file_token(subject=user.username, user=user, asset_id=project_id, kind="project-attachment")
    return FileAccessUrl(
        url=f"/api/projects/{project_id}/attachment-file/{token}/{attachment_id}",
        expires_in_minutes=settings.FILE_TOKEN_EXPIRE_MINUTES,
    )


@router.get("/{project_id}/attachment-file/{token}/{attachment_id}")
def attachment_file(project_id: int, token: str, attachment_id: int, session: Session = Depends(get_session)):
    _check_file_token(token, project_id, "project-attachment")
    att = _get(session, project_id, attachment_id)
    project = session.get(Project, project_id)
    if project is None or not att.stored_name:
        raise HTTPException(status_code=404, detail="Not found")
    return file_download(attachments_dir(project.slug) / att.stored_name,
                         (project.slug, ATTACHMENTS_DIR, att.stored_name), att.filename,
                         prefix=settings.PROJECT_ACCEL_PREFIX)


_PREVIEW_KIND = "project-attachment-preview"   # a token for a download does not open the preview, nor the other way round


@router.get("/{project_id}/attachments/{attachment_id}/preview-url", response_model=FileAccessUrl)
def attachment_preview_url(
    project_id: int, attachment_id: int,
    session: Session = Depends(get_session), user: User = Depends(get_current_user),
):
    visible_project(session, user, project_id)
    att = _get(session, project_id, attachment_id)
    _require_download(user)   # seeing the content is as good as taking it
    if preview_type(att.filename) is None:
        raise HTTPException(status_code=415, detail="This kind of file cannot be previewed")
    token = create_file_token(subject=user.username, user=user, asset_id=project_id, kind=_PREVIEW_KIND)
    return FileAccessUrl(
        url=f"/api/projects/{project_id}/attachment-preview/{token}/{attachment_id}",
        expires_in_minutes=settings.FILE_TOKEN_EXPIRE_MINUTES,
    )


@router.get("/{project_id}/attachment-preview/{token}/{attachment_id}")
def attachment_preview(project_id: int, token: str, attachment_id: int, session: Session = Depends(get_session)):
    _check_file_token(token, project_id, _PREVIEW_KIND)
    att = _get(session, project_id, attachment_id)
    project = session.get(Project, project_id)
    if project is None or not att.stored_name:
        raise HTTPException(status_code=404, detail="Not found")
    return file_preview(attachments_dir(project.slug) / att.stored_name,
                        (project.slug, ATTACHMENTS_DIR, att.stored_name), att.filename,
                        prefix=settings.PROJECT_ACCEL_PREFIX)


# ---------------------------------------------------------------------------------------------- all files as a ZIP

_ZIP_CHUNK = 1024 * 1024
_ZIP_KIND = "project-attachments-zip"   # a token for one file does not open the ZIP, nor the other way round


class _Sink:
    """What a ZipFile writes to: it only collects the bytes, which the generator hands to the response after every chunk.
    (No tell / seek: the ZIP is then written as a stream, each file followed by its size, so nothing is kept on disk.)"""

    def __init__(self) -> None:
        self._chunks: List[bytes] = []

    def write(self, data: bytes) -> int:
        self._chunks.append(bytes(data))
        return len(data)

    def flush(self) -> None:
        pass

    def take(self) -> bytes:
        data, self._chunks = b"".join(self._chunks), []
        return data


def _unique_names(names: List[str]) -> List[str]:
    """The names for the entries of the ZIP: the same name twice (allowed for attachments) becomes "name (2).ext"."""
    seen, out = set(), []
    for name in names:
        name = name if name not in ("", ".", "..") else "file"
        candidate, n = name, 1
        while candidate.lower() in seen:
            n += 1
            stem, dot, ext = name.rpartition(".")
            candidate = f"{stem} ({n}).{ext}" if dot and stem else f"{name} ({n})"
        seen.add(candidate.lower())
        out.append(candidate)
    return out


def zip_stream(entries: List[Tuple[str, Path]]) -> Iterator[bytes]:
    """The bytes of a ZIP of the files `entries` ((name in the ZIP, file)), without compression (the files are mostly
    compressed data already, and storing is what lets the download start at once). A file that has gone is left out."""
    sink = _Sink()
    with zipfile.ZipFile(sink, "w", zipfile.ZIP_STORED, allowZip64=True) as z:
        for name, path in entries:
            try:
                src = path.open("rb")
            except OSError:
                continue
            with src:
                info = zipfile.ZipInfo(name, time.localtime(path.stat().st_mtime)[:6])
                info.compress_type = zipfile.ZIP_STORED
                info.external_attr = 0o644 << 16
                info.flag_bits |= 0x800   # the name is UTF-8
                with z.open(info, "w", force_zip64=True) as dest:
                    while True:
                        chunk = src.read(_ZIP_CHUNK)
                        if not chunk:
                            break
                        dest.write(chunk)
                        yield sink.take()
    yield sink.take()


@router.get("/{project_id}/attachments-zip-url", response_model=FileAccessUrl)
def attachments_zip_url(
    project_id: int,
    session: Session = Depends(get_session), user: User = Depends(get_current_user),
):
    visible_project(session, user, project_id)
    _require_download(user)
    if session.exec(select(ProjectAttachment.id).where(ProjectAttachment.project_id == project_id)).first() is None:
        raise HTTPException(status_code=404, detail="This project has no attachments")
    token = create_file_token(subject=user.username, user=user, asset_id=project_id, kind=_ZIP_KIND)
    return FileAccessUrl(
        url=f"/api/projects/{project_id}/attachments-zip/{token}", expires_in_minutes=settings.FILE_TOKEN_EXPIRE_MINUTES,
    )


@router.get("/{project_id}/attachments-zip/{token}")
def attachments_zip(project_id: int, token: str, session: Session = Depends(get_session)):
    _check_file_token(token, project_id, _ZIP_KIND)
    project = session.get(Project, project_id)
    rows = session.exec(select(ProjectAttachment).where(ProjectAttachment.project_id == project_id)
                        .order_by(ProjectAttachment.id)).all()
    if project is None or not rows:
        raise HTTPException(status_code=404, detail="Not found")
    folder = attachments_dir(project.slug)
    names = _unique_names([a.filename for a in rows])
    entries = [(n, folder / a.stored_name) for n, a in zip(names, rows) if a.stored_name and (folder / a.stored_name).is_file()]
    if not entries:
        raise HTTPException(status_code=404, detail="Not found")
    headers = {
        "Content-Disposition": content_disposition(f"{project.slug}_attachments.zip"),
        "Cache-Control": "private, no-cache",
        "X-Content-Type-Options": "nosniff",
        "X-Accel-Buffering": "no",   # nginx must pass the ZIP on as it is made, not collect it first
    }
    return StreamingResponse(zip_stream(entries), media_type="application/zip", headers=headers)
