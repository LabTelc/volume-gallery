"""Personal folders: a way for each signed-in user to order what they can see. Nobody else sees them, and they never
grant access: a project or dataset in a folder is shown only while its owner can still see it.

GET    /api/folders                the caller's folders
POST   /api/folders                create one (name, optional parent)
PATCH  /api/folders/{id}           rename / move
DELETE /api/folders/{id}           delete the folder only: what it held moves up into its parent folder
GET    /api/folders/items          where the caller filed each item (no row = top level)
PUT    /api/folders/items          file an item in one of the caller's folders (folder_id null = take it out)

Available to every role except share-link guests. A folder of someone else is a 404, like a missing one.
"""
from typing import List

from fastapi import APIRouter, Depends, HTTPException
from sqlmodel import Session, select

from .. import access
from ..database import get_session
from ..deps import require_roles
from ..models import Folder, FolderItem, Mesh, PointCloud, Project, Role, User, Volume
from ..organize import (
    MAX_FOLDER_DEPTH, clean_folder_name, folder_depth, folder_height, is_inside,
)
from ..schemas import FolderCreate, FolderItemMove, FolderItemRead, FolderRead, FolderUpdate
from .meshes import _can_see_mesh
from .pointclouds import _can_see_pointcloud
from .volumes import _can_see_volume

router = APIRouter(prefix="/api/folders", tags=["folders"])

member = require_roles(Role.admin, Role.editor, Role.reader)

_DATASET_ITEMS = {
    "volume": (Volume, _can_see_volume),
    "mesh": (Mesh, _can_see_mesh),
    "pointcloud": (PointCloud, _can_see_pointcloud),
}


def _read(f: Folder) -> FolderRead:
    return FolderRead(id=f.id, name=f.name, parent_id=f.parent_id)


def _own_folders(session: Session, user: User):
    return {f.id: f for f in session.exec(select(Folder).where(Folder.owner_id == user.id)).all()}


def _check_sibling_name(folders, name: str, parent_id, ignore_id=None) -> None:
    for f in folders.values():
        if f.id != ignore_id and f.parent_id == parent_id and f.name.lower() == name.lower():
            raise HTTPException(status_code=409, detail="A folder with this name already exists here")


@router.get("", response_model=List[FolderRead])
def list_folders(session: Session = Depends(get_session), user: User = Depends(member)):
    folders = _own_folders(session, user)
    return [_read(f) for f in sorted(folders.values(), key=lambda f: (f.name.lower(), f.id))]


@router.post("", response_model=FolderRead)
def create_folder(payload: FolderCreate, session: Session = Depends(get_session), user: User = Depends(member)):
    name = clean_folder_name(payload.name)
    folders = _own_folders(session, user)
    if payload.parent_id is not None and payload.parent_id not in folders:
        raise HTTPException(status_code=404, detail="Parent folder not found")
    if folder_depth(folders, payload.parent_id) + 1 > MAX_FOLDER_DEPTH:
        raise HTTPException(status_code=400, detail=f"Folders can be nested at most {MAX_FOLDER_DEPTH} levels deep")
    _check_sibling_name(folders, name, payload.parent_id)
    folder = Folder(name=name, parent_id=payload.parent_id, owner_id=user.id, created_by=user.id)
    session.add(folder)
    session.commit()
    session.refresh(folder)
    return _read(folder)


@router.patch("/{folder_id}", response_model=FolderRead)
def update_folder(
    folder_id: int, payload: FolderUpdate, session: Session = Depends(get_session), user: User = Depends(member),
):
    folders = _own_folders(session, user)
    folder = folders.get(folder_id)
    if folder is None:
        raise HTTPException(status_code=404, detail="Folder not found")
    sent = payload.model_fields_set
    name = clean_folder_name(payload.name) if "name" in sent else folder.name
    parent_id = payload.parent_id if "parent_id" in sent else folder.parent_id
    if parent_id is not None:
        if parent_id not in folders:
            raise HTTPException(status_code=404, detail="Parent folder not found")
        if is_inside(folders, parent_id, folder_id):
            raise HTTPException(status_code=400, detail="A folder cannot be moved into itself or one of its subfolders")
    if folder_depth(folders, parent_id) + folder_height(folders, folder_id) > MAX_FOLDER_DEPTH:
        raise HTTPException(status_code=400, detail=f"Folders can be nested at most {MAX_FOLDER_DEPTH} levels deep")
    _check_sibling_name(folders, name, parent_id, ignore_id=folder_id)
    folder.name, folder.parent_id = name, parent_id
    session.add(folder)
    session.commit()
    session.refresh(folder)
    return _read(folder)


@router.delete("/{folder_id}")
def delete_folder(folder_id: int, session: Session = Depends(get_session), user: User = Depends(member)):
    """Deletes the folder only: what it held (items and subfolders) moves up into its parent folder."""
    folder = _own_folders(session, user).get(folder_id)
    if folder is None:
        raise HTTPException(status_code=404, detail="Folder not found")
    for child in session.exec(select(Folder).where(Folder.parent_id == folder_id)).all():
        child.parent_id = folder.parent_id
        session.add(child)
    for row in session.exec(select(FolderItem).where(FolderItem.folder_id == folder_id)).all():
        if folder.parent_id is None:
            session.delete(row)  # back to the top level
        else:
            row.folder_id = folder.parent_id
            session.add(row)
    session.delete(folder)
    session.commit()
    return {"ok": True}


# ----------------------------------------------------------------------------------------------- items

@router.get("/items", response_model=List[FolderItemRead])
def list_items(session: Session = Depends(get_session), user: User = Depends(member)):
    rows = session.exec(select(FolderItem).where(FolderItem.owner_id == user.id)).all()
    return [FolderItemRead(item_type=r.item_type, item_id=r.item_id, folder_id=r.folder_id) for r in rows]


def _require_visible(session: Session, user: User, item_type: str, item_id: int) -> None:
    """404 unless the caller can see the item: one cannot probe for ids by filing them."""
    if item_type == "project":
        project = session.get(Project, item_id)
        ok = project is not None and access.can_see_project(user, project, session)
    else:
        model, can_see = _DATASET_ITEMS[item_type]
        row = session.get(model, item_id)
        ok = row is not None and can_see(user, row, session)
    if not ok:
        raise HTTPException(status_code=404, detail="Item not found")


@router.put("/items", response_model=FolderItemRead)
def move_item(body: FolderItemMove, session: Session = Depends(get_session), user: User = Depends(member)):
    _require_visible(session, user, body.item_type, body.item_id)
    if body.folder_id is not None and body.folder_id not in _own_folders(session, user):
        raise HTTPException(status_code=404, detail="Folder not found")
    row = session.exec(select(FolderItem).where(
        FolderItem.owner_id == user.id, FolderItem.item_type == body.item_type, FolderItem.item_id == body.item_id
    )).first()
    if body.folder_id is None:
        if row is not None:
            session.delete(row)
            session.commit()
        return FolderItemRead(item_type=body.item_type, item_id=body.item_id, folder_id=0)
    if row is None:
        row = FolderItem(owner_id=user.id, item_type=body.item_type, item_id=body.item_id, folder_id=body.folder_id)
    row.folder_id = body.folder_id
    session.add(row)
    session.commit()
    return FolderItemRead(item_type=row.item_type, item_id=row.item_id, folder_id=row.folder_id)
