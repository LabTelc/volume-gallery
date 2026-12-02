"""The report page of a project: a markdown text (with images and formulas) and the project's attachments.

GET    /api/projects/{id}/report               the text, its images and the attachments (anyone who can see the project)
PUT    /api/projects/{id}/report               save the text (editor)
GET    /api/projects/{id}/report/images        the images uploaded for the text (editor)
POST   /api/projects/{id}/report/images        upload an image (editor); the text refers to it as ![caption](img:<id>)
GET    /api/projects/{id}/report/images/{iid}  the image (anyone who can see the project; fetched with the
                                               Authorization header, since an <img> cannot send it)
DELETE /api/projects/{id}/report/images/{iid}  delete it (editor)

The text is kept in the file <projects>/<slug>/report/report.md (report_store.py); the database only records who saved it
last and when. It is stored as written and turned into HTML by the browser, which does not accept raw HTML in it (frontend/js/
report-markdown.js), so a report can show formatting, images and formulas but cannot run anything. Images are checked by
looking at the file itself: only PNG, JPEG, GIF and WebP are taken (not SVG, which can carry scripts), whatever the
upload says it is. They are kept in <projects>/<slug>/report/<id>__<name>.

Only someone who can see the PROJECT sees its report: a user who was given one dataset of it does not.
"""
import io
from pathlib import Path
from typing import List

from fastapi import APIRouter, Depends, File, HTTPException, Request, UploadFile
from fastapi.responses import Response
from PIL import Image
from sqlmodel import Session, select

from .. import audit, report_store, workdir
from ..config import settings
from ..database import get_session
from ..deps import get_current_user, require_editor
from ..models import Project, ProjectImage, ProjectReport, User
from ..schemas import ReportImageRead, ReportRead, ReportWrite
from ..utils import get_utc_now
from .attachments import _display_name, list_attachments
from .projects import project_dir, visible_project

router = APIRouter(prefix="/api/projects", tags=["reports"])

_IMAGE_TYPES = {"PNG": "image/png", "JPEG": "image/jpeg", "GIF": "image/gif", "WEBP": "image/webp"}


def _iso(dt) -> str:
    return dt.isoformat() if dt else ""


def _images_dir(slug: str) -> Path:
    return project_dir(slug) / "report"


@router.get("/{project_id}/report", response_model=ReportRead)
def get_report(project_id: int, session: Session = Depends(get_session), user: User = Depends(get_current_user)):
    project = visible_project(session, user, project_id)
    report = session.exec(select(ProjectReport).where(ProjectReport.project_id == project_id)).first()
    try:
        markdown = report_store.read_text(project.slug)
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"Could not read the report: {exc}")
    scope = getattr(user, "_share_scope", None)
    editor = session.get(User, report.updated_by) if report and report.updated_by else None
    return ReportRead(
        project_id=project_id,
        markdown=markdown,
        updated_at=_iso(report.updated_at) if report else None,
        updated_by_name=editor.username if editor else None,
        attachments=list_attachments(session, project_id),
        images=_list_images(session, project_id),
        can_download=scope is None or bool(scope.get("can_download")),
    )


@router.put("/{project_id}/report", response_model=ReportRead)
def put_report(
    project_id: int, body: ReportWrite, request: Request,
    session: Session = Depends(get_session), editor: User = Depends(require_editor),
):
    project = session.get(Project, project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="Project not found")
    try:
        report_store.write_text(project.slug, body.markdown)
    except UnicodeEncodeError:
        raise HTTPException(status_code=422, detail="The text is not valid Unicode")
    except OSError as exc:
        raise HTTPException(status_code=500, detail=f"Could not save the report: {exc}")
    report = session.exec(select(ProjectReport).where(ProjectReport.project_id == project_id)).first()
    if report is None:
        report = ProjectReport(project_id=project_id)
    report.updated_by = editor.id
    report.updated_at = get_utc_now()
    session.add(report)
    audit.record(session, request, editor, "report.update", "project", project.id, project.slug, characters=len(body.markdown))
    session.commit()
    return get_report(project_id, session, editor)


# ----------------------------------------------------------------------------------------------- images

def _image_read(image: ProjectImage) -> ReportImageRead:
    return ReportImageRead(id=image.id, filename=image.filename, content_type=image.content_type,
                           size=image.size, created_at=_iso(image.created_at))


def _list_images(session: Session, project_id: int) -> List[ReportImageRead]:
    rows = session.exec(select(ProjectImage).where(ProjectImage.project_id == project_id).order_by(ProjectImage.id)).all()
    return [_image_read(r) for r in rows]


@router.get("/{project_id}/report/images", response_model=List[ReportImageRead])
def list_images(project_id: int, session: Session = Depends(get_session), _editor: User = Depends(require_editor)):
    return _list_images(session, project_id)


@router.post("/{project_id}/report/images", response_model=ReportImageRead)
def upload_image(
    project_id: int, request: Request, file: UploadFile = File(...),
    session: Session = Depends(get_session), editor: User = Depends(require_editor),
):
    project = session.get(Project, project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="Project not found")
    limit = settings.REPORT_IMAGE_MAX_MB * 1024 * 1024
    data = file.file.read(limit + 1)
    if len(data) > limit:
        raise HTTPException(status_code=413, detail=f"The image is larger than {settings.REPORT_IMAGE_MAX_MB} MB")
    try:
        with Image.open(io.BytesIO(data)) as img:
            kind = _IMAGE_TYPES.get(img.format or "")
            img.verify()
    except Exception:  # noqa: BLE001 - whatever is wrong with it, it is not an image we take
        kind = None
    if kind is None:
        raise HTTPException(status_code=400, detail="Only PNG, JPEG, GIF and WebP images can be added")

    name = _display_name(file.filename)
    image = ProjectImage(project_id=project_id, filename=name, stored_name="", content_type=kind,
                         size=len(data), created_by=editor.id)
    session.add(image)
    session.flush()
    image.stored_name = f"{image.id}__{workdir.safe_filename(name)}"
    dest = _images_dir(project.slug) / image.stored_name
    try:
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(data)
    except OSError as exc:
        session.rollback()
        raise HTTPException(status_code=500, detail=f"Could not save the image: {exc}")
    audit.record(session, request, editor, "report.image.add", "project", project.id, project.slug, filename=name)
    session.add(image)
    session.commit()
    session.refresh(image)
    return _image_read(image)


def _image(session: Session, project_id: int, image_id: int) -> ProjectImage:
    image = session.get(ProjectImage, image_id)
    if image is None or image.project_id != project_id:
        raise HTTPException(status_code=404, detail="Image not found")
    return image


@router.get("/{project_id}/report/images/{image_id}")
def get_image(
    project_id: int, image_id: int,
    session: Session = Depends(get_session), user: User = Depends(get_current_user),
):
    project = visible_project(session, user, project_id)
    image = _image(session, project_id, image_id)
    path: Path = _images_dir(project.slug) / image.stored_name
    try:
        data = path.read_bytes()
    except OSError:
        raise HTTPException(status_code=404, detail="Image not found")
    return Response(content=data, media_type=image.content_type, headers={
        "Cache-Control": "private, max-age=300",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
    })


@router.delete("/{project_id}/report/images/{image_id}")
def delete_image(
    project_id: int, image_id: int, request: Request,
    session: Session = Depends(get_session), editor: User = Depends(require_editor),
):
    image = _image(session, project_id, image_id)
    project = session.get(Project, project_id)
    if project is not None:
        (_images_dir(project.slug) / image.stored_name).unlink(missing_ok=True)
    session.delete(image)
    session.commit()
    return {"ok": True}
