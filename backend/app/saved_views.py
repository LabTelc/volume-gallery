"""What bookmarks (ViewBookmark) and camera paths (AnimationPath) have in common: both are saved by a user for a
volume, private until made public, and shared with a plain link or, by editors, a short /s/<code> link.

A short link names the thing it opens in its view query: "bookmark=<id>" or "play=<id>". An item has at most one
short link that works (shares.py refuses a second one). These helpers find the links that name a given item, report
the working one (and count them, to warn before a delete) and disable them when the item is deleted.
"""
from datetime import timezone
from typing import Dict, List, Optional
from urllib.parse import parse_qs

from fastapi import Request
from sqlmodel import Session, select

from . import audit
from .models import ShareLink, User
from .utils import NEVER_EXPIRES_THRESHOLD, get_utc_now

BOOKMARK_PARAM = "bookmark"
PATH_PARAM = "play"


def linked_id(view_query: str, param: str) -> Optional[int]:
    """The item a link's view query names (e.g. "...&bookmark=12" -> 12), if any."""
    values = parse_qs(view_query or "").get(param)
    try:
        return int(values[0]) if values else None
    except ValueError:
        return None


def _volume_links(session: Session, volume_id: int) -> List[ShareLink]:
    return session.exec(
        select(ShareLink).where(ShareLink.asset_type == "volume", ShareLink.asset_id == volume_id, ShareLink.revoked == False)  # noqa: E712
    ).all()


def _expired(link: ShareLink) -> bool:
    exp = link.expires_at
    if exp.tzinfo is None:
        exp = exp.replace(tzinfo=timezone.utc)
    return exp <= get_utc_now()


def active_links(session: Session, volume_id: int, param: str) -> Dict[int, List[ShareLink]]:
    """{item id: the short links that open it and still work, newest first} for the items of one volume. (Normally one
    at most; links made before that rule may be more.)"""
    found: Dict[int, List[ShareLink]] = {}
    for link in _volume_links(session, volume_id):
        item = linked_id(link.view_query, param)
        if item is not None and not _expired(link):
            found.setdefault(item, []).append(link)
    for links in found.values():
        links.sort(key=lambda link: (link.created_at, link.id), reverse=True)
    return found


def active_link_counts(session: Session, volume_id: int, param: str) -> Dict[int, int]:
    """{item id: number of short links that open it and still work} for the items of one volume."""
    return {item: len(links) for item, links in active_links(session, volume_id, param).items()}


def short_link_info(link: Optional[ShareLink]) -> Optional[dict]:
    """What the viewer shows of an item's short link (SavedShortLink)."""
    if link is None:
        return None
    exp = link.expires_at if link.expires_at.tzinfo else link.expires_at.replace(tzinfo=timezone.utc)
    return {
        "id": link.id, "code": link.code, "expires_at": exp.isoformat(),
        "never_expires": exp >= NEVER_EXPIRES_THRESHOLD, "views_count": int(link.views_count or 0),
    }


def working_link_of(session: Session, volume_id: int, param: str, item_id: int) -> Optional[ShareLink]:
    """The newest short link that opens the item and still works, if any."""
    links = active_links(session, volume_id, param).get(item_id) or []
    return links[0] if links else None


def revoke_links(
    session: Session, request: Optional[Request], actor: User, volume_id: int, param: str, item_id: int, what: str,
) -> int:
    """Disables every short link that opens the item (they stop working at once; the rows stay, marked revoked, in the
    Shares list and the audit log). Added to the session: the caller commits it together with the deletion.
    Returns how many links were disabled."""
    n = 0
    for link in _volume_links(session, volume_id):
        if linked_id(link.view_query, param) != item_id:
            continue
        link.revoked = True
        session.add(link)
        audit.record(session, request, actor, "share.revoke", "share", link.id, link.code,
                     asset_type="volume", asset_id=volume_id, reason=f"{what} deleted")
        n += 1
    return n
