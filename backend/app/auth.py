"""Passwords, sessions and the "who is calling?" dependencies used by every route."""
import hashlib
import hmac
import secrets
from datetime import datetime, timedelta, timezone

from fastapi import Cookie, Depends, HTTPException
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.config import settings
from app.db import get_session
from app.models import User, UserSession

SESSION_COOKIE = "session"
PASSWORD_ITERATIONS = 200_000  # slow on purpose: makes guessing stolen hashes expensive

# Demo accounts created on first start (password: settings.demo_password):
# (username, name, role, username of their manager)
DEMO_USERS = [
    ("admin", "Help Desk Admin", "admin", None),
    ("manager", "Omar Malik", "manager", None),
    ("employee", "Sara Khan", "employee", "manager"),
    ("employee2", "Ali Raza", "employee", "manager"),
]


def hash_password(password: str, salt: str | None = None) -> str:
    salt = salt or secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode(), bytes.fromhex(salt), PASSWORD_ITERATIONS)
    return f"{salt}${digest.hex()}"


def verify_password(password: str, stored: str) -> bool:
    salt = stored.split("$", 1)[0]
    # compare_digest takes the same time whether the first or last character differs
    return hmac.compare_digest(hash_password(password, salt), stored)


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def create_session(session: Session, user: User) -> str:
    """Store a new session and return the random token for the cookie."""
    token = secrets.token_urlsafe(32)
    expires_at = datetime.now(timezone.utc) + timedelta(days=settings.session_days)
    session.add(UserSession(token_hash=token_hash(token), user_id=user.id, expires_at=expires_at))
    session.commit()
    return token


def user_for_token(session: Session, token: str | None) -> User | None:
    """The active user a session token belongs to, or None (missing, expired, deactivated)."""
    if not token:
        return None
    return session.scalar(
        select(User)
        .join(UserSession, UserSession.user_id == User.id)
        .where(UserSession.token_hash == token_hash(token), UserSession.expires_at > func.now(), User.is_active)
    )


def current_user(
    session: Session = Depends(get_session),
    token: str | None = Cookie(default=None, alias=SESSION_COOKIE),
) -> User:
    """FastAPI dependency: the logged-in user, or 401."""
    user = user_for_token(session, token)
    if user is None:
        raise HTTPException(401, "Please log in.")
    return user


def require_role(*roles: str):
    """Dependency factory: allow only users with one of `roles`, e.g. Depends(require_role("admin"))."""

    def check(user: User = Depends(current_user)) -> User:
        if user.role not in roles:
            raise HTTPException(403, "You don't have permission to do this.")
        return user

    return check


def visible_to(user: User) -> list[str]:
    """Document visibilities this user may read. Every query that returns document
    text or chunks filters on this, so hidden content never leaves the database."""
    return ["everyone", "managers"] if user.role in ("manager", "admin") else ["everyone"]


def ensure_demo_users(session: Session) -> None:
    for username, display_name, role, manager_username in DEMO_USERS:
        if session.scalar(select(User).where(User.username == username)) is None:
            manager = session.scalar(select(User).where(User.username == manager_username)) if manager_username else None
            session.add(User(username=username, display_name=display_name, role=role,
                             manager_id=manager.id if manager else None,
                             password_hash=hash_password(settings.demo_password)))
            session.flush()  # so the next demo user can find this one as their manager
    session.commit()
