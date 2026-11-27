"""
Authentication Service (Backend Application Business Logic Tier).

Coordinates user account registration and login authentication workflows.
Coordinates between `UserRepository` for data persistence and `security.py` for
bcrypt password hashing and signed JWT token issuance.

Architectural Role:
- Enforces user email uniqueness during registration.
- Verifies plain-text credentials against stored bcrypt password hashes.
- Generates stateless OAuth2 compatible JWT bearer tokens upon authentication.
"""

from typing import Any, Dict, List, Optional, Tuple
from fastapi import HTTPException, status
from backend.app.core.cache import cache_manager
from backend.app.core.security import get_password_hash, verify_password, create_access_token
from backend.app.repositories.user_repository import UserRepository
from backend.app.schemas.auth import UserCreate, Token, UserResponse


def parse_user_agent(ua: Optional[str]) -> Tuple[str, str]:
    """Parse raw User-Agent string into human-readable `(device_name, browser)`."""
    raw = (ua or "").lower()
    if "windows" in raw:
        device = "Windows PC"
    elif "mac os" in raw or "macintosh" in raw:
        device = "Mac"
    elif "iphone" in raw or "ipad" in raw:
        device = "iOS Device"
    elif "android" in raw:
        device = "Android Device"
    elif "linux" in raw:
        device = "Linux Workstation"
    else:
        device = "Desktop / API Client"

    if "edg/" in raw or "edge/" in raw:
        browser = "Microsoft Edge"
    elif "chrome/" in raw and "safari/" in raw:
        browser = "Google Chrome"
    elif "firefox/" in raw:
        browser = "Mozilla Firefox"
    elif "safari/" in raw:
        browser = "Safari"
    elif "httpx" in raw or "python" in raw or "testclient" in raw:
        browser = "API / Test Client"
    else:
        browser = "Web Browser"

    return device, browser



class AuthService:
    """
    Business service executing user registration and login credential verification.
    """

    def __init__(self, user_repo: UserRepository):
        """
        Args:
            user_repo: Injected UserRepository instance for database query operations.
        """
        self.user_repo = user_repo

    async def register(self, user_in: UserCreate) -> UserResponse:
        """
        Register a new user after validating email uniqueness and computing bcrypt password hash.

        Args:
            user_in: User registration data DTO containing email, password, and optional full name.

        Returns:
            UserResponse DTO representing the newly created user profile.

        Raises:
            HTTPException 409 Conflict: If an account with the specified email address already exists.
        """
        existing = await self.user_repo.get_by_email(user_in.email)
        if existing:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="A user with this email address already exists.",
            )

        hashed_pwd = get_password_hash(user_in.password)
        user = await self.user_repo.create(
            email=user_in.email,
            hashed_password=hashed_pwd,
            full_name=user_in.full_name,
        )
        return UserResponse.model_validate(user)

    async def login(
        self,
        email: str,
        password: str,
        user_agent: Optional[str] = None,
        ip_address: str = "127.0.0.1",
    ) -> Token:
        """
        Authenticate candidate credentials, record a UserSession, and issue a signed JWT.
        """
        user = await self.user_repo.get_by_email(email)
        if not user or not user.hashed_password or not verify_password(password, user.hashed_password):
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Incorrect email or password",
                headers={"WWW-Authenticate": "Bearer"},
            )

        device_name, browser = parse_user_agent(user_agent)
        sess = await self.user_repo.create_session(
            user_id=user.id,
            device_name=device_name,
            browser=browser,
            ip_address=ip_address,
        )

        token_str = create_access_token(
            subject=user.id,
            token_version=int(getattr(user, "token_version", 1) or 1),
            session_id=sess.id,
        )
        return Token(access_token=token_str, token_type="bearer")

    async def login_with_google(
        self,
        credential: str,
        user_agent: Optional[str] = None,
        ip_address: str = "127.0.0.1",
    ) -> Token:
        """
        Verify Google ID token, upsert user account, and issue application JWT access token.
        """
        from modules.google_auth.verifier import (
            GoogleTokenVerifier,
            InvalidTokenError,
            ExpiredTokenError,
            InvalidAudienceError,
            EmailNotVerifiedError,
        )
        from backend.app.core.config import settings

        verifier = GoogleTokenVerifier(client_id=settings.GOOGLE_CLIENT_ID)
        try:
            profile = verifier.verify_token(credential)
        except ExpiredTokenError as err:
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=str(err))
        except (InvalidAudienceError, InvalidTokenError) as err:
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=str(err))
        except EmailNotVerifiedError as err:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail=str(err))
        except Exception as err:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=f"Google authentication error: {err}")

        # Look up existing user by email
        user = await self.user_repo.get_by_email(profile.email)
        if user:
            # Link Google account if not linked yet
            user = await self.user_repo.link_google_account(
                user=user,
                google_id=profile.sub,
                avatar_url=profile.picture,
            )
        else:
            # Auto-create new user
            user = await self.user_repo.create_oauth_user(
                email=profile.email,
                google_id=profile.sub,
                full_name=profile.name,
                avatar_url=profile.picture,
                auth_provider="google",
            )

        device_name, browser = parse_user_agent(user_agent)
        sess = await self.user_repo.create_session(
            user_id=user.id,
            device_name=device_name,
            browser=browser,
            ip_address=ip_address,
        )

        token_str = create_access_token(
            subject=user.id,
            token_version=int(getattr(user, "token_version", 1) or 1),
            session_id=sess.id,
        )
        return Token(access_token=token_str, token_type="bearer")

    async def change_password(self, user: Any, current_password: str, new_password: str) -> str:
        """
        Verify current password, update hashed password credentials, bump token_version
        to revoke all other sessions, and return a fresh JWT for the current session.
        """
        db_user = await self.user_repo.get_by_id(user.id)
        target_user = db_user if db_user is not None else user

        if not target_user.hashed_password:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="This account uses Google OAuth2 sign-in and does not have a local password.",
            )
        if not verify_password(current_password, target_user.hashed_password):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Incorrect current password.",
            )
        if current_password == new_password:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="New password must be different from your current password.",
            )

        new_hashed = get_password_hash(new_password)
        updated_user = await self.user_repo.update_password(target_user, new_hashed)
        # Write-Through & Pub/Sub cache invalidation across all pods
        await cache_manager.invalidate_user(target_user.id)
        return create_access_token(
            subject=target_user.id,
            token_version=int(getattr(updated_user, "token_version", 1) or 1),
        )

    async def revoke_all_sessions(
        self,
        user_id: str,
        current_session_id: Optional[str] = None,
    ) -> str:
        """
        Bump `token_version` to instantly invalidate all existing JWT sessions across
        every device, mark older UserSession records revoked, and return a fresh JWT.
        """
        new_tv = await self.user_repo.increment_token_version(user_id)
        await self.user_repo.revoke_all_other_sessions(user_id, keep_session_id=current_session_id)
        await cache_manager.invalidate_user(user_id)
        return create_access_token(
            subject=user_id,
            token_version=new_tv,
            session_id=current_session_id,
        )

    async def update_profile(self, user_id: str, full_name: Optional[str]) -> UserResponse:
        updated = await self.user_repo.update_profile(user_id, full_name)
        if not updated:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="User not found.")
        await cache_manager.invalidate_user(user_id)
        return UserResponse.model_validate(updated)

    async def update_preferences(self, user_id: str, prefs: Dict[str, Any]) -> UserResponse:
        updated = await self.user_repo.update_preferences(user_id, prefs)
        if not updated:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="User not found.")
        await cache_manager.invalidate_user(user_id)
        return UserResponse.model_validate(updated)

    async def delete_account(self, user: Any, password: Optional[str] = None) -> None:
        db_user = await self.user_repo.get_by_id(user.id)
        target_user = db_user if db_user is not None else user
        if target_user.hashed_password:
            if not password or not verify_password(password, target_user.hashed_password):
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Incorrect password confirmation.",
                )
        await self.user_repo.delete_user(target_user.id)
        await cache_manager.invalidate_user(target_user.id)

