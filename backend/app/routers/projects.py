"""Projects: the base unit of the gallery. A project has one report (see reports.py, attachments.py) and any number of
datasets (volumes, meshes, point clouds; they keep their own folders on disk and their own API).

GET    /api/projects                     the projects the caller may see, with their datasets
POST   /api/projects                     create one (editor)
GET    /api/projects/{id}                one project with its datasets
PATCH  /api/projects/{id}                title, description, tags (editor)
DELETE /api/projects/{id}                delete it (editor); refused while it has datasets unless ?delete_datasets=true
GET    /api/projects/{id}/thumbnail      its own thumbnail, else the first dataset's
POST   /api/projects/{id}/thumbnail      set / replace its own (editor); DELETE removes it
GET    /api/projects/{id}/access         who was granted the project (editor)
POST   /api/projects/{id}/access         grant (editor); DELETE /api/projects/{id}/access/{user_id} revokes
PATCH  /api/projects/{id}/access/{user_id}  allow or forbid filtered copies of the project's volumes (editor)

Who sees what is decided in access.py: a project grant shows the project and ALL its datasets; a grant on one dataset
shows that dataset only, never the project.
"""
import shutil
from pathlib import Path
from typing import Dict, List

from fastapi import APIRouter, Depends, File, HTTPException, Query, Request, UploadFile
from sqlmodel import Session, select

from .. import access, audit
from ..config import settings
from ..database import get_session
from ..deps import get_current_user, require_editor
from ..helpers import remove_thumbnail, store_thumbnail, thumbnail_response
from ..migrate_projects import free_slug, slugify
from ..models import (
    Mesh, PointCloud, ProcessingTask, Project, ProjectAccess, ProjectAttachment, ProjectImage, ProjectReport, User,
    Volume,
)
from ..organize import apply_asset_update, forget_item, split_tags
from ..schemas import AccessGrant, AssetUpdate, ProcessGrant, ProjectCreate, ProjectDatasetRead, ProjectGrantRead, ProjectRead, UserRead
from ..utils import SLUG_RE

router = APIRouter(prefix="/api/projects", tags=["projects"])


def project_dir(slug: str) -> Path:
    return settings.PROJECTS_DIR / slug


def visible_project(session: Session, user: User, project_id: int) -> Project:
    """The project, or 404 (the same answer for "no such project" and "not yours")."""
    project = session.get(Project, project_id)
    if project is None or not access.can_see_project(user, project, session):
        raise HTTPException(status_code=404, detail="Project not found")
    return project


def _top_level_datasets(session: Session, project_ids) -> Dict[int, List[ProjectDatasetRead]]:
    """The datasets of the given projects, by project. A mesh made together with a volume is part of that volume and
    is not listed on its own."""
    out: Dict[int, List[ProjectDatasetRead]] = {pid: [] for pid in project_ids}
    if not out:
        return out
    for kind, model in (("volume", Volume), ("mesh", Mesh), ("pointcloud", PointCloud)):
        stmt = select(model).where(model.project_id.in_(set(out)))
        if kind == "mesh":
            stmt = stmt.where(model.volume_id.is_(None))
        for d in session.exec(stmt).all():
            out[d.project_id].append(ProjectDatasetRead(
                type=kind, id=d.id, slug=d.slug, title=d.title, description=d.description, status=d.status,
                has_thumbnail=bool(d.thumbnail_path), tags=split_tags(d.tags), created_at=d.created_at.isoformat(),
                derived_from_id=getattr(d, "derived_from_id", None),
            ))
    for rows in out.values():
        rows.sort(key=lambda r: (r.created_at, r.id))
    return out


def _read(project: Project, datasets: List[ProjectDatasetRead], has_report: bool) -> ProjectRead:
    return ProjectRead(
        id=project.id, slug=project.slug, title=project.title, description=project.description,
        tags=split_tags(project.tags), created_at=project.created_at.isoformat(),
        has_thumbnail=bool(project.thumbnail_path) or any(d.has_thumbnail for d in datasets),
        has_report=has_report, dataset_count=len(datasets), datasets=datasets,
    )


def _reads(session: Session, projects: List[Project]) -> List[ProjectRead]:
    ids = [p.id for p in projects]
    datasets = _top_level_datasets(session, ids)
    with_report = {r.project_id for r in session.exec(select(ProjectReport).where(ProjectReport.project_id.in_(ids))).all()} if ids else set()
    return [_read(p, datasets[p.id], p.id in with_report) for p in projects]


# ----------------------------------------------------------------------------------------------- list / get

@router.get("", response_model=List[ProjectRead])
def list_projects(session: Session = Depends(get_session), user: User = Depends(get_current_user)):
    projects = session.exec(select(Project)).all()
    visible = [p for p in projects if access.can_see_project(user, p, session)]
    return _reads(session, visible)


@router.get("/{project_id}", response_model=ProjectRead)
def get_project(project_id: int, session: Session = Depends(get_session), user: User = Depends(get_current_user)):
    return _reads(session, [visible_project(session, user, project_id)])[0]


# ----------------------------------------------------------------------------------------- create / edit

@router.post("", response_model=ProjectRead)
def create_project(
    payload: ProjectCreate, request: Request,
    session: Session = Depends(get_session), editor: User = Depends(require_editor),
):
    title = (payload.title or "").strip()
    if not title:
        raise HTTPException(status_code=400, detail="The title cannot be empty")
    if payload.slug:
        slug = payload.slug
        if not SLUG_RE.fullmatch(slug):
            raise HTTPException(status_code=400, detail="Slug must be lowercase alphanumeric/-/_ (2-63 chars)")
        if session.exec(select(Project).where(Project.slug == slug)).first() or project_dir(slug).exists():
            raise HTTPException(status_code=409, detail="A project with this slug already exists")
    else:
        slug = free_slug(session, slugify(title))
    project = Project(slug=slug, title="", created_by=editor.id)
    apply_asset_update(session, project, AssetUpdate(title=title, description=payload.description, tags=payload.tags))
    try:
        project_dir(slug).mkdir(parents=True, exist_ok=False)
    except FileExistsError:
        session.rollback()
        raise HTTPException(status_code=409, detail="A project with this slug already exists")
    session.flush()
    audit.record(session, request, editor, "project.create", "project", project.id, project.slug, title=project.title)
    session.commit()
    session.refresh(project)
    return _reads(session, [project])[0]


@router.patch("/{project_id}", response_model=ProjectRead)
def update_project(
    project_id: int, payload: AssetUpdate, request: Request,
    session: Session = Depends(get_session), editor: User = Depends(require_editor),
):
    """Edit the title, description and tags. (The slug names the project's folder on disk and stays.)"""
    project = session.get(Project, project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="Project not found")
    apply_asset_update(session, project, payload)
    audit.record(session, request, editor, "project.update", "project", project.id, project.slug, title=project.title)
    session.commit()
    session.refresh(project)
    return _reads(session, [project])[0]


@router.delete("/{project_id}")
def delete_project(
    project_id: int, request: Request,
    delete_datasets: bool = Query(False, description="Also delete every dataset in the project"),
    session: Session = Depends(get_session), editor: User = Depends(require_editor),
):
    from . import meshes, pointclouds, volumes  # (these import this module's helpers: imported late)

    project = session.get(Project, project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="Project not found")
    datasets = _top_level_datasets(session, [project_id])[project_id]
    if datasets and not delete_datasets:
        raise HTTPException(
            status_code=409,
            detail=f"The project still has {len(datasets)} dataset(s). Delete them first, or pass delete_datasets=true.",
        )
    for d in datasets:  # (each deletes its files, grants, saved views and share links' targets, and commits)
        if d.type == "volume":
            volumes.delete_volume(d.id, request, session, editor)
        elif d.type == "mesh":
            meshes.delete_mesh(d.id, request, session, editor)
        else:
            pointclouds.delete_pointcloud(d.id, request, session, editor)
    project = session.get(Project, project_id)
    shutil.rmtree(project_dir(project.slug), ignore_errors=True)
    for model in (ProjectAccess, ProjectAttachment, ProjectImage, ProjectReport):
        for row in session.exec(select(model).where(model.project_id == project_id)).all():
            session.delete(row)
    for row in session.exec(select(ProcessingTask).where(ProcessingTask.project_id == project_id)).all():
        session.delete(row)   # (their files went with the folder; a task that still runs notices and stops)
    forget_item(session, "project", project_id)
    audit.record(session, request, editor, "project.delete", "project", project.id, project.slug, title=project.title,
                 datasets=len(datasets))
    session.delete(project)
    session.commit()
    return {"ok": True}


# ------------------------------------------------------------------------------------------- thumbnail

def _cover(session: Session, project: Project):
    """(folder, file name) of the thumbnail to show: the project's own, else the first dataset that has one."""
    if project.thumbnail_path:
        return project_dir(project.slug), project.thumbnail_path
    from . import meshes, pointclouds, volumes
    for model, folder in ((Volume, volumes._volume_dir), (Mesh, meshes._mesh_dir), (PointCloud, pointclouds._pointcloud_dir)):
        stmt = select(model).where(model.project_id == project.id, model.thumbnail_path.is_not(None)).order_by(model.id)
        if model is Mesh:
            stmt = stmt.where(Mesh.volume_id.is_(None))
        found = session.exec(stmt).first()
        if found is not None:
            return folder(found.slug), found.thumbnail_path
    return None, None


@router.get("/{project_id}/thumbnail")
def get_thumbnail(
    project_id: int, request: Request,
    session: Session = Depends(get_session), user: User = Depends(get_current_user),
):
    project = visible_project(session, user, project_id)
    folder, name = _cover(session, project)
    return thumbnail_response(folder or project_dir(project.slug), name, request)


@router.post("/{project_id}/thumbnail", response_model=ProjectRead)
def set_thumbnail(
    project_id: int, thumbnail_file: UploadFile = File(...),
    session: Session = Depends(get_session), _editor: User = Depends(require_editor),
):
    project = session.get(Project, project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="Project not found")
    project.thumbnail_path = store_thumbnail(thumbnail_file, project_dir(project.slug))
    session.add(project)
    session.commit()
    session.refresh(project)
    return _reads(session, [project])[0]


@router.delete("/{project_id}/thumbnail", response_model=ProjectRead)
def delete_thumbnail(project_id: int, session: Session = Depends(get_session), _editor: User = Depends(require_editor)):
    project = session.get(Project, project_id)
    if project is None:
        raise HTTPException(status_code=404, detail="Project not found")
    remove_thumbnail(project_dir(project.slug))
    project.thumbnail_path = None
    session.add(project)
    session.commit()
    session.refresh(project)
    return _reads(session, [project])[0]


# --------------------------------------------------------------------------------------------- access

@router.get("/{project_id}/access", response_model=List[ProjectGrantRead])
def list_access(project_id: int, session: Session = Depends(get_session), _editor: User = Depends(require_editor)):
    out = []
    for grant in session.exec(select(ProjectAccess).where(ProjectAccess.project_id == project_id)).all():
        user = session.get(User, grant.user_id)
        if user:
            row = ProjectGrantRead.model_validate(user, from_attributes=True)
            row.can_process = grant.can_process
            out.append(row)
    return out


@router.post("/{project_id}/access")
def grant_access(
    project_id: int, payload: AccessGrant, request: Request,
    session: Session = Depends(get_session), editor: User = Depends(require_editor),
):
    project = session.get(Project, project_id)
    target = session.get(User, payload.user_id)
    if not project or not target:
        raise HTTPException(status_code=404, detail="Project or user not found")
    existing = session.exec(select(ProjectAccess).where(ProjectAccess.project_id == project_id, ProjectAccess.user_id == target.id)).first()
    if existing is not None:   # granted already: only the permission to filter may change
        if existing.can_process != payload.can_process:
            existing.can_process = payload.can_process
            session.add(existing)
            audit.record(session, request, editor, "access.process", "project", project.id, project.slug,
                         user=target.username, user_id=target.id, allowed=payload.can_process)
            session.commit()
        return {"ok": True}
    session.add(ProjectAccess(project_id=project_id, user_id=target.id, granted_by=editor.id, can_process=payload.can_process))
    audit.record(session, request, editor, "access.grant", "project", project.id, project.slug,
                 user=target.username, user_id=target.id, can_process=payload.can_process)
    session.commit()
    return {"ok": True}


@router.patch("/{project_id}/access/{user_id}")
def set_process_access(
    project_id: int, user_id: int, payload: ProcessGrant, request: Request,
    session: Session = Depends(get_session), editor: User = Depends(require_editor),
):
    """Allows or forbids a person with access to the project to make filtered copies of its volumes (the Filter
    layout's "Create dataset"). Editors and administrators always may."""
    grant = session.exec(select(ProjectAccess).where(ProjectAccess.project_id == project_id, ProjectAccess.user_id == user_id)).first()
    if grant is None:
        raise HTTPException(status_code=404, detail="This person has no access to the project")
    if grant.can_process != payload.can_process:
        grant.can_process = payload.can_process
        project, target = session.get(Project, project_id), session.get(User, user_id)
        session.add(grant)
        audit.record(session, request, editor, "access.process", "project", project_id, project.slug if project else "",
                     user=target.username if target else "", user_id=user_id, allowed=payload.can_process)
        session.commit()
    return {"ok": True, "can_process": grant.can_process}


@router.delete("/{project_id}/access/{user_id}")
def revoke_access(
    project_id: int, user_id: int, request: Request,
    session: Session = Depends(get_session), editor: User = Depends(require_editor),
):
    grant = session.exec(
        select(ProjectAccess).where(ProjectAccess.project_id == project_id, ProjectAccess.user_id == user_id)
    ).first()
    if grant:
        project, target = session.get(Project, project_id), session.get(User, user_id)
        audit.record(session, request, editor, "access.revoke", "project", project_id, project.slug if project else "",
                     user=target.username if target else "", user_id=user_id)
        session.delete(grant)
        session.commit()
    return {"ok": True}
