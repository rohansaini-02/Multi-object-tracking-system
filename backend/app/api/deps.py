"""
FastAPI Dependency Injection Providers (Backend API Infrastructure Tier).

Provides reusable dependencies for request-scoped database sessions (`get_db_session`)
and authenticated user identity resolution (`get_current_user`).

Architectural Role:
- Intercepts incoming HTTP requests, decodes OAuth2 bearer tokens, and validates user sessions.
- Ensures database sessions are isolated per request thread and cleanly disposed.
"""

from datetime import datetime, timezone
from typing import Any, AsyncGenerator, Dict, Optional
from fastapi import Depends, HTTPException, status
from fastapi.security import OAuth2PasswordBearer
from sqlalchemy.ext.asyncio import AsyncSession

from backend.app.core.cache import cache_manager
from backend.app.core.config import settings
from backend.app.core.security import decode_access_token
from backend.app.db import database
from backend.app.models.user import User
from backend.app.repositories.user_repository import UserRepository

oauth2_scheme = OAuth2PasswordBearer(
    tokenUrl=f"{settings.API_V1_STR}/auth/login"
)


def _user_to_cache_dict(user: User) -> Dict[str, Any]:
    """Serialize User ORM attributes into a cache-friendly dictionary."""
    return {
        "id": user.id,
        "email": user.email,
        "hashed_password": user.hashed_password,
        "full_name": user.full_name,
        "auth_provider": user.auth_provider,
        "google_id": user.google_id,
        "avatar_url": user.avatar_url,
        "is_active": user.is_active,
        "token_version": int(getattr(user, "token_version", 1) or 1),
        "preferences": getattr(user, "preferences", None) or {},
        "created_at": user.created_at.isoformat() if user.created_at else None,
    }


def _cache_dict_to_user(data: Dict[str, Any]) -> User:
    """Reconstruct a detached User ORM model from a cached dictionary."""
    created_at = None
    if data.get("created_at"):
        try:
            created_at = datetime.fromisoformat(data["created_at"])
        except Exception:
            created_at = datetime.now(timezone.utc)
    return User(
        id=data["id"],
        email=data["email"],
        hashed_password=data.get("hashed_password"),
        full_name=data.get("full_name"),
        auth_provider=data.get("auth_provider", "local"),
        google_id=data.get("google_id"),
        avatar_url=data.get("avatar_url"),
        is_active=data.get("is_active", True),
        token_version=int(data.get("token_version", 1) or 1),
        preferences=data.get("preferences") or {},
        created_at=created_at or datetime.now(timezone.utc),
    )


async def get_db_session() -> AsyncGenerator[AsyncSession, None]:
    """
    FastAPI dependency injecting an async SQLAlchemy database session.

    Yields:
        AsyncSession connected to database pool.

    Notes:
        Ensures strict cleanup via `finally` block to return session to pool.
    """
    async with database.AsyncSessionLocal() as session:
        try:
            yield session
        finally:
            await session.close()


async def get_current_user(
    token: str = Depends(oauth2_scheme),
    session: AsyncSession = Depends(get_db_session),
) -> User:
    """
    FastAPI dependency resolving current authenticated User entity from JWT bearer token.

    Args:
        token: Raw JWT string automatically extracted from Authorization header.
        session: Injected request database session context.

    Returns:
        User entity corresponding to the decoded token subject.

    Raises:
        HTTPException 401 Unauthorized: If token is missing, invalid, expired, or user is inactive.
    """
    credentials_exception = HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Could not validate credentials",
        headers={"WWW-Authenticate": "Bearer"},
    )

    payload = decode_access_token(token)
    if payload is None:
        raise credentials_exception

    user_id: str = payload.get("sub")
    if user_id is None:
        raise credentials_exception

    token_tv = int(payload.get("tv", 1) or 1)
    token_sid = payload.get("sid")

    if token_sid:
        sess_repo = UserRepository(session)
        sess_row = await sess_repo.get_session_by_id(str(token_sid))
        if sess_row is not None and sess_row.is_revoked:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="This device session has been revoked. Please sign in again.",
                headers={"WWW-Authenticate": "Bearer"},
            )

    # L1 In-Memory & L2 Distributed Cache Check (Sub-millisecond lookup)
    cached_data = await cache_manager.get_user(user_id)
    if cached_data is not None:
        cached_user = _cache_dict_to_user(cached_data)
        if not cached_user.is_active:
            raise credentials_exception
        if int(getattr(cached_user, "token_version", 1) or 1) != token_tv:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Session has been revoked. Please sign in again.",
                headers={"WWW-Authenticate": "Bearer"},
            )
        return cached_user

    # Cache miss: query primary PostgreSQL database
    user_repo = UserRepository(session)
    user = await user_repo.get_by_id(user_id)
    if user is None or not user.is_active:
        raise credentials_exception

    if int(getattr(user, "token_version", 1) or 1) != token_tv:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Session has been revoked. Please sign in again.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    # Populate L1 & L2 caches (Write-Around / Read-Through)
    await cache_manager.set_user(user_id, _user_to_cache_dict(user), ttl=120)
    return user
