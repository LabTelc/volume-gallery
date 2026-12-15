"""Sign-in for the desktop edition (app/desktop.py): one person, one machine, no password.

The launcher starts the server on 127.0.0.1 with VG_DESKTOP=1 and a random VG_DESKTOP_TOKEN, and opens the browser at
GET /api/auth/desktop?token=<that token>, which signs the browser in as the local admin (routers/auth.py). What keeps
other people out:
 - the server listens on loopback only, and that endpoint also checks that the client is a loopback address;
 - the token is random per launch and only the launcher (and whoever can read <data>/.desktop/instance.json, i.e. who
   already holds the disk with the database on it) knows it;
 - every request must name a loopback Host (`host_allowed`, enforced in web_security.py): a web page whose domain
   resolves to 127.0.0.1 (DNS rebinding) cannot talk to the app, because its requests carry that domain as Host.

Nothing here is active unless VG_DESKTOP is on.
"""
import ipaddress
import secrets
from typing import Optional
from urllib.parse import urlsplit

from sqlmodel import Session, select

from .config import settings
from .models import Role, User
from .security import hash_password

LOCAL_ADMIN_NAME = "local"
_LOOPBACK_NAMES = {"localhost"}


def _is_loopback(name: str) -> bool:
    name = (name or "").strip().lower().rstrip(".")
    if name in _LOOPBACK_NAMES or name.endswith(".localhost"):
        return True
    try:
        return ipaddress.ip_address(name.strip("[]")).is_loopback
    except ValueError:
        return False


def host_allowed(host: Optional[str]) -> bool:
    """Whether a request's Host header names this machine (localhost, 127.x.x.x, ::1), with any port."""
    if not host:
        return False
    try:
        name = urlsplit(f"//{host}").hostname
    except ValueError:
        return False
    return bool(name) and _is_loopback(name)


def client_allowed(client_host: Optional[str]) -> bool:
    """Whether the TCP peer is on this machine."""
    return bool(client_host) and _is_loopback(client_host)


def token_matches(token: Optional[str]) -> bool:
    expected = settings.DESKTOP_TOKEN
    return bool(settings.DESKTOP_MODE and expected and token) and secrets.compare_digest(token, expected)


def local_admin(session: Session) -> User:
    """The account the desktop edition signs in as: the first enabled admin that has a password (a disk prepared from
    a server keeps its accounts), else a new admin "local" with a random password nobody knows (it is never typed:
    sign-in goes through the token). Commits when it creates one."""
    for user in session.exec(select(User).where(User.role == Role.admin).order_by(User.id)).all():
        if not user.disabled and user.password_hash:
            return user
    name = LOCAL_ADMIN_NAME
    taken = {u.username for u in session.exec(select(User)).all()}
    n = 1
    while name in taken:
        n += 1
        name = f"{LOCAL_ADMIN_NAME}{n}"
    user = User(username=name, password_hash=hash_password(secrets.token_urlsafe(32)), role=Role.admin)
    session.add(user)
    session.commit()
    session.refresh(user)
    print(f"[volume-gallery] Desktop edition: created the local admin account '{name}'.")
    return user
