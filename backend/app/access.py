"""Who can see what. The one place that decides it; the routers only call these functions.

The rules (admins and editors see everything):

* A **project** is visible to a reader who was granted it (ProjectAccess). That also shows the project's report,
  attachments and every dataset in it.
* A **dataset** (volume, mesh, point cloud) is visible to a reader who was granted the dataset itself (the
  per-dataset *Access tables) or the project it belongs to.
* A grant on a dataset does NOT show its project: without a project grant a user never sees the project, its report,
  its other datasets, nor even its id (see project_titles, which every dataset read names its project from).
* A share-link guest sees what the link's scope names: one dataset, or a project and all its datasets.

A mesh made together with a volume (Mesh.volume_id) is reached only through that volume; the mesh router handles that.
"""
from typing import Dict, Iterable, Optional, Set

from sqlmodel import Session, select

from .models import (
    Mesh, MeshAccess, PointCloud, PointCloudAccess, Project, ProjectAccess, Role, User, Volume, VolumeAccess,
)

DATASET_MODELS = {"volume": Volume, "mesh": Mesh, "pointcloud": PointCloud}
_GRANTS = {
    "volume": (VolumeAccess, "volume_id"),
    "mesh": (MeshAccess, "mesh_id"),
    "pointcloud": (PointCloudAccess, "pointcloud_id"),
}

# What a signed file token ("kind" claim) was issued for: a dataset kind, or "project". The token's "vol" claim is
# the id of that dataset / project.
TOKEN_SUBJECT = {
    "sharded": "volume",
    "slice": "volume",
    "volume-mesh-download": "volume",
    "volume-mesh-view": "volume",
    "task-result": "volume",
    "region-labels": "volume",
    "region-export": "volume",
    "mesh": "mesh",
    "mesh-download": "mesh",
    "pc-octree": "pointcloud",
    "pc-download": "pointcloud",
    "project-attachment": "project",
    "project-task-result": "project",
}


def is_staff(user: User) -> bool:
    return user.role in (Role.admin, Role.editor)


def can_filter_process(session: Session, user: User, volume) -> bool:
    """May `user` make filtered copies of `volume` (the Filter layout's "Create dataset")? Admins and editors may. A
    reader may when an editor allowed it for the volume's project (ProjectAccess.can_process); the grant also has to
    still show the project. Guests of a share link never may."""
    if is_staff(user):
        return True
    if user.role != Role.reader or share_scope(user) is not None or volume.project_id is None:
        return False
    return session.exec(select(ProjectAccess.id).where(
        ProjectAccess.user_id == user.id, ProjectAccess.project_id == volume.project_id, ProjectAccess.can_process == True,  # noqa: E712
    )).first() is not None


def share_scope(user: User) -> Optional[dict]:
    return getattr(user, "_share_scope", None)


# ----------------------------------------------------------------------------------------------- grants

def has_project_grant(session: Session, user_id: int, project_id: int) -> bool:
    return session.exec(
        select(ProjectAccess.id).where(ProjectAccess.user_id == user_id, ProjectAccess.project_id == project_id)
    ).first() is not None


def has_dataset_grant(session: Session, user_id: int, kind: str, dataset_id: int) -> bool:
    model, column = _GRANTS[kind]
    return session.exec(
        select(model.id).where(model.user_id == user_id, getattr(model, column) == dataset_id)
    ).first() is not None


def granted_project_ids(session: Session, user: User) -> Set[int]:
    return {pid for pid in session.exec(select(ProjectAccess.project_id).where(ProjectAccess.user_id == user.id)).all()}


# ------------------------------------------------------------------------------------------- visibility

def can_see_project(user: User, project: Project, session: Session) -> bool:
    if is_staff(user):
        return True
    scope = share_scope(user)
    if scope is not None:
        return scope["asset_type"] == "project" and scope["asset_id"] == project.id
    return has_project_grant(session, user.id, project.id)


def can_see_dataset(user: User, kind: str, dataset, session: Session) -> bool:
    """`kind` is "volume" | "mesh" | "pointcloud"; `dataset` its row."""
    if is_staff(user):
        return True
    scope = share_scope(user)
    if scope is not None:
        if scope["asset_type"] == "project":
            return dataset.project_id is not None and scope["asset_id"] == dataset.project_id
        return scope["asset_type"] == kind and scope["asset_id"] == dataset.id
    if dataset.project_id is not None and has_project_grant(session, user.id, dataset.project_id):
        return True
    return has_dataset_grant(session, user.id, kind, dataset.id)


# ---------------------------------------------------------------------------------- file-token revocation

def file_token_grant_holds(session: Session, user: User, kind: Optional[str], asset_id: Optional[int]) -> bool:
    """For a reader's file token: does the grant it relied on still exist (the dataset's own, or its project's)?
    Tokens of an unknown kind, or without an asset, are not judged here (True)."""
    subject = TOKEN_SUBJECT.get(kind)
    if subject is None or asset_id is None:
        return True
    asset_id = int(asset_id)
    if subject == "project":
        return has_project_grant(session, user.id, asset_id)
    dataset = session.get(DATASET_MODELS[subject], asset_id)
    if dataset is None:
        return False
    if has_dataset_grant(session, user.id, subject, asset_id):
        return True
    return dataset.project_id is not None and has_project_grant(session, user.id, dataset.project_id)


def project_titles(user: User, session: Session, project_ids: Iterable[Optional[int]]) -> Dict[int, str]:
    """{id: title} of those of the given projects that `user` may see. Dataset reads name their project only from
    this, so a dataset-only user gets no project id or title."""
    ids = {i for i in project_ids if i is not None}
    if not ids:
        return {}
    if is_staff(user):
        return {p.id: p.title for p in session.exec(select(Project).where(Project.id.in_(ids))).all()}
    scope = share_scope(user)
    if scope is not None:
        wanted = scope["asset_id"] if scope["asset_type"] == "project" else None
        ids = {i for i in ids if i == wanted}
    else:
        ids &= granted_project_ids(session, user)
    if not ids:
        return {}
    return {p.id: p.title for p in session.exec(select(Project).where(Project.id.in_(ids))).all()}
