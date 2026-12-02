"""Saved views (bookmarks) of a volume. Every bookmark is a row in the database and belongs to the user who made it.

* Anybody with an account (admin, editor, reader) who can see the volume may make bookmarks.
* A bookmark is private (only its owner opens it) until its owner makes it public; a public one can be opened by
  everybody who can see the volume, share-link guests included.
* Its plain link, /viewers/volume.html?id=<volume>&bookmark=<id>, therefore works for whoever may read it.
  Editors can also make a short link (/s/<code>) to a bookmark (POST /api/shares with view_query "bookmark=<id>",
  see shares.py); a guest who came in through such a link may read that one bookmark even while it is private.
* The owner changes or deletes a bookmark; an administrator may also change or delete public ones (moderation).
  Deleting a bookmark disables the short links that open it (saved_views.revoke_links).
* Each user may keep VG_MAX_BOOKMARKS_PER_USER bookmarks per volume.
"""
import json
from typing import List, Optional

from fastapi import APIRouter, Depends, HTTPException, Request
from sqlmodel import Session, select

from .. import access, saved_views
from ..config import settings
from ..database import get_session
from ..deps import get_current_user, require_roles
from ..models import Role, ViewBookmark, User, Volume
from ..schemas import BookmarkPatch, BookmarkRead, BookmarkWrite, BookmarkSpec
from ..utils import get_utc_now
from .volumes import _can_see_volume

router = APIRouter(prefix="/api/volumes/{volume_id}/bookmarks", tags=["bookmarks"])

MAX_NAME_LENGTH = 80

# Whoever has an account may make bookmarks; share-link guests may not.
require_account = require_roles(Role.admin, Role.editor, Role.reader)


def _volume_for(session: Session, user: User, volume_id: int) -> Volume:
    volume = session.get(Volume, volume_id)
    if not volume or not _can_see_volume(user, volume, session):
        raise HTTPException(status_code=404, detail="Volume not found")
    return volume


def _clean_name(name: str) -> str:
    cleaned = " ".join((name or "").split())
    if not cleaned:
        raise HTTPException(status_code=400, detail="A bookmark needs a name")
    if len(cleaned) > MAX_NAME_LENGTH:
        raise HTTPException(status_code=400, detail=f"The name can have at most {MAX_NAME_LENGTH} characters")
    return cleaned


def _is_owner(user: User, row: ViewBookmark) -> bool:
    return user.role != Role.guest and row.created_by is not None and row.created_by == user.id


def _can_read(user: User, row: ViewBookmark) -> bool:
    if row.is_public or _is_owner(user, row):
        return True
    scope = access.share_scope(user)  # a guest opened a link that names this very bookmark
    return scope is not None and scope.get("asset_type") == "volume" and saved_views.linked_id(scope.get("view_query"), saved_views.BOOKMARK_PARAM) == row.id


def _can_edit(user: User, row: ViewBookmark) -> bool:
    if user.role == Role.guest:
        return False
    if _is_owner(user, row):
        return True
    if row.created_by is None:  # made before bookmarks had owners: staff look after it
        return access.is_staff(user)
    return user.role == Role.admin and row.is_public


def _read(session: Session, user: User, row: ViewBookmark, links: Optional[dict] = None) -> BookmarkRead:
    """`links`: saved_views.active_links() of the volume (looked up here when it is not given). Those who may change
    the item, and editors and admins (who make short links), learn how many short links open it and which one works."""
    author = session.get(User, row.created_by) if row.created_by else None
    can_edit = _can_edit(user, row)
    staff = access.is_staff(user)
    if (can_edit or staff) and links is None:
        links = saved_views.active_links(session, row.volume_id, saved_views.BOOKMARK_PARAM)
    mine_links = (links or {}).get(row.id, []) if (can_edit or staff) else []
    return BookmarkRead(
        id=row.id, name=row.name, spec=BookmarkSpec(**json.loads(row.spec)), is_public=bool(row.is_public),
        mine=_is_owner(user, row), can_edit=can_edit, short_links=len(mine_links),
        short_link=saved_views.short_link_info(mine_links[0]) if staff and mine_links else None,
        created_at=row.created_at.isoformat(), updated_at=row.updated_at.isoformat(),
        created_by_name=author.username if author else None,
    )


def _readable(session: Session, user: User, volume_id: int, bookmark_id: int) -> ViewBookmark:
    """The bookmark, or 404 when it is not of this volume or the caller may not read it (a private one does not exist
    for anybody else)."""
    row = session.get(ViewBookmark, bookmark_id)
    if not row or row.volume_id != volume_id or not _can_read(user, row):
        raise HTTPException(status_code=404, detail="Bookmark not found")
    return row


def _editable(session: Session, user: User, volume_id: int, bookmark_id: int) -> ViewBookmark:
    row = _readable(session, user, volume_id, bookmark_id)
    if not _can_edit(user, row):
        raise HTTPException(status_code=403, detail="Only the owner can change this bookmark")
    return row


@router.get("", response_model=List[BookmarkRead])
def list_bookmarks(volume_id: int, session: Session = Depends(get_session), user: User = Depends(get_current_user)):
    """The caller's own bookmarks of the volume and the public ones (and, for a guest, the one their link names)."""
    _volume_for(session, user, volume_id)
    rows = session.exec(select(ViewBookmark).where(ViewBookmark.volume_id == volume_id)).all()
    rows = [r for r in rows if _can_read(user, r)]
    links = saved_views.active_links(session, volume_id, saved_views.BOOKMARK_PARAM)
    return [_read(session, user, r, links) for r in sorted(rows, key=lambda r: (r.name.lower(), r.id))]


@router.get("/{bookmark_id}", response_model=BookmarkRead)
def get_bookmark(volume_id: int, bookmark_id: int, session: Session = Depends(get_session), user: User = Depends(get_current_user)):
    _volume_for(session, user, volume_id)
    return _read(session, user, _readable(session, user, volume_id, bookmark_id))


@router.post("", response_model=BookmarkRead)
def create_bookmark(
    volume_id: int, payload: BookmarkWrite,
    session: Session = Depends(get_session), user: User = Depends(require_account),
):
    _volume_for(session, user, volume_id)
    mine = session.exec(
        select(ViewBookmark).where(ViewBookmark.volume_id == volume_id, ViewBookmark.created_by == user.id)
    ).all()
    limit = settings.MAX_BOOKMARKS_PER_USER
    if limit and len(mine) >= limit:
        raise HTTPException(status_code=400, detail=f"You can have at most {limit} bookmarks of a volume: delete one first")
    row = ViewBookmark(
        volume_id=volume_id, name=_clean_name(payload.name), spec=payload.spec.model_dump_json(),
        is_public=bool(payload.is_public), created_by=user.id,
    )
    session.add(row)
    session.commit()
    session.refresh(row)
    return _read(session, user, row)


@router.put("/{bookmark_id}", response_model=BookmarkRead)
def update_bookmark(
    volume_id: int, bookmark_id: int, payload: BookmarkWrite,
    session: Session = Depends(get_session), user: User = Depends(require_account),
):
    _volume_for(session, user, volume_id)
    row = _editable(session, user, volume_id, bookmark_id)
    row.name = _clean_name(payload.name)
    row.spec = payload.spec.model_dump_json()
    if payload.is_public is not None:
        row.is_public = payload.is_public
    row.updated_at = get_utc_now()
    session.add(row)
    session.commit()
    session.refresh(row)
    return _read(session, user, row)


@router.patch("/{bookmark_id}", response_model=BookmarkRead)
def patch_bookmark(
    volume_id: int, bookmark_id: int, payload: BookmarkPatch,
    session: Session = Depends(get_session), user: User = Depends(require_account),
):
    """Rename a bookmark or make it public / private again."""
    _volume_for(session, user, volume_id)
    row = _editable(session, user, volume_id, bookmark_id)
    if payload.name is not None:
        row.name = _clean_name(payload.name)
    if payload.is_public is not None:
        row.is_public = payload.is_public
    row.updated_at = get_utc_now()
    session.add(row)
    session.commit()
    session.refresh(row)
    return _read(session, user, row)


@router.delete("/{bookmark_id}")
def delete_bookmark(
    volume_id: int, bookmark_id: int, request: Request,
    session: Session = Depends(get_session), user: User = Depends(require_account),
):
    """Deletes the bookmark and disables the short links that open it. Resolves with how many were disabled."""
    _volume_for(session, user, volume_id)
    row = _editable(session, user, volume_id, bookmark_id)
    revoked = saved_views.revoke_links(session, request, user, volume_id, saved_views.BOOKMARK_PARAM, row.id, "bookmark")
    session.delete(row)
    session.commit()
    return {"ok": True, "revoked_links": revoked}
