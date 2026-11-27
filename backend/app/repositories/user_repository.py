"""
User Repository Data Access Layer (Backend Persistence Tier).

Encapsulates direct SQLAlchemy ORM queries and database CRUD operations for User entities.

Architectural Role:
- Isolates SQL execution logic from high-level application services.
- Executes parameterized queries via AsyncSession.
"""

from datetime import datetime, timezone
from typing import Any, Dict, List, Optional
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from backend.app.models.user import User
from backend.app.models.user_session import UserSession


class UserRepository:
    """
    Data access repository managing database operations for User records.
    """

    def __init__(self, session: AsyncSession):
        """
        Args:
            session: Active request-scoped AsyncSession instance.
        """
        self.session = session

    async def get_by_id(self, user_id: str) -> Optional[User]:
        """
        Query a User record by primary key UUID.

        Args:
            user_id: Unique UUID string of the target user.

        Returns:
            User entity instance or None if not found.
        """
        return await self.session.get(User, user_id)

    async def get_by_email(self, email: str) -> Optional[User]:
        """
        Query a User record by lowercased unique email address.

        Args:
            email: Raw or lowercased email string.

        Returns:
            User entity instance or None if not found.
        """
        stmt = select(User).where(User.email == email.lower())
        result = await self.session.execute(stmt)
        return result.scalars().first()

    async def create(self, email: str, hashed_password: str, full_name: Optional[str] = None) -> User:
        """
        Persist a new User record into the database.

        Args:
            email: Lowercased email address.
            hashed_password: Encoded bcrypt password digest string.
            full_name: Optional user display name.

        Returns:
            Newly created and refreshed User ORM instance.
        """
        user = User(
            email=email.lower(),
            hashed_password=hashed_password,
            full_name=full_name,
        )
        self.session.add(user)
        await self.session.commit()
        await self.session.refresh(user)
        return user

    async def create_oauth_user(
        self,
        email: str,
        google_id: str,
        full_name: Optional[str] = None,
        avatar_url: Optional[str] = None,
        auth_provider: str = "google",
    ) -> User:
        """
        Persist a new OAuth-authenticated User without requiring a password hash.
        """
        user = User(
            email=email.lower(),
            hashed_password=None,
            full_name=full_name,
            google_id=google_id,
            avatar_url=avatar_url,
            auth_provider=auth_provider,
        )
        self.session.add(user)
        await self.session.commit()
        await self.session.refresh(user)
        return user

    async def link_google_account(
        self,
        user: User,
        google_id: str,
        avatar_url: Optional[str] = None,
    ) -> User:
        """
        Link an existing user account with Google OAuth credentials.
        """
        if not user.google_id:
            user.google_id = google_id
        if avatar_url and not user.avatar_url:
            user.avatar_url = avatar_url
        await self.session.commit()
        await self.session.refresh(user)
        return user

    async def update_password(self, user: User, hashed_password: str) -> User:
        """
        Update the hashed password for a user record and bump `token_version`
        so all existing JWT sessions on other devices are immediately revoked.
        """
        db_user = await self.get_by_id(user.id)
        target = db_user if db_user is not None else user
        target.hashed_password = hashed_password
        target.token_version = int(getattr(target, "token_version", 1) or 1) + 1
        await self.session.commit()
        await self.session.refresh(target)
        return target

    async def increment_token_version(self, user_id: str) -> int:
        """
        Increment `token_version` for a user to invalidate all previously issued JWTs.
        """
        db_user = await self.get_by_id(user_id)
        if not db_user:
            return 1
        db_user.token_version = int(getattr(db_user, "token_version", 1) or 1) + 1
        await self.session.commit()
        await self.session.refresh(db_user)
        return db_user.token_version

    async def update_profile(self, user_id: str, full_name: Optional[str]) -> Optional[User]:
        """Update display name for a user."""
        db_user = await self.get_by_id(user_id)
        if not db_user:
            return None
        db_user.full_name = full_name.strip() if full_name else None
        await self.session.commit()
        await self.session.refresh(db_user)
        return db_user

    async def update_preferences(self, user_id: str, updates: Dict[str, Any]) -> Optional[User]:
        """Merge and persist user preferences JSON."""
        db_user = await self.get_by_id(user_id)
        if not db_user:
            return None
        current = dict(getattr(db_user, "preferences", None) or {})
        for k, v in updates.items():
            if v is not None:
                current[k] = v
        db_user.preferences = current
        await self.session.commit()
        await self.session.refresh(db_user)
        return db_user

    async def delete_user(self, user_id: str) -> bool:
        """Delete user account and cascade delete owned records."""
        db_user = await self.get_by_id(user_id)
        if not db_user:
            return False
        await self.session.delete(db_user)
        await self.session.commit()
        return True

    async def create_session(
        self,
        user_id: str,
        device_name: str,
        browser: str,
        ip_address: str,
    ) -> UserSession:
        """Record a newly authenticated login session."""
        sess = UserSession(
            user_id=user_id,
            device_name=device_name[:120],
            browser=browser[:120],
            ip_address=ip_address[:64],
        )
        self.session.add(sess)
        await self.session.commit()
        await self.session.refresh(sess)
        return sess

    async def get_session_by_id(self, session_id: str) -> Optional[UserSession]:
        """Fetch a UserSession by UUID."""
        return await self.session.get(UserSession, session_id)

    async def list_active_sessions(self, user_id: str) -> List[UserSession]:
        """List non-revoked login sessions for a user ordered newest first."""
        stmt = (
            select(UserSession)
            .where(UserSession.user_id == user_id, UserSession.is_revoked.is_(False))
            .order_by(UserSession.last_active_at.desc())
        )
        result = await self.session.execute(stmt)
        return list(result.scalars().all())

    async def revoke_session(self, session_id: str, user_id: str) -> bool:
        """Revoke an individual session only if owned by `user_id`."""
        sess = await self.get_session_by_id(session_id)
        if not sess or sess.user_id != user_id:
            return False
        sess.is_revoked = True
        await self.session.commit()
        return True

    async def revoke_all_other_sessions(
        self, user_id: str, keep_session_id: Optional[str] = None
    ) -> None:
        """Mark all sessions for `user_id` as revoked except `keep_session_id`."""
        stmt = update(UserSession).where(
            UserSession.user_id == user_id,
            UserSession.is_revoked.is_(False),
        )
        if keep_session_id:
            stmt = stmt.where(UserSession.id != keep_session_id)
        stmt = stmt.values(is_revoked=True)
        await self.session.execute(stmt)
        await self.session.commit()

