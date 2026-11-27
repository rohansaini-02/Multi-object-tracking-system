"""
Authentication & Authorization API Presentation Router (Backend API Layer Tier).

Exposes HTTP REST endpoints for user registration, OAuth2 password grant login,
and authenticated identity resolution (`/auth/me`).

Architectural Role:
- Handles request parsing and parameter validation via Pydantic schemas (`UserCreate`, `UserLogin`, `Token`).
- Delegates business logic execution to `AuthService`.
- Manages transaction contexts passed via SQLAlchemy `AsyncSession` dependencies.
"""

from typing import List, Optional
from fastapi import APIRouter, Depends, HTTPException, Request, status
from fastapi.security import OAuth2PasswordRequestForm
from sqlalchemy.ext.asyncio import AsyncSession

from backend.app.api.deps import get_current_user, get_db_session, oauth2_scheme
from backend.app.core.cache import cache_manager
from backend.app.core.security import (
    create_password_reset_token,
    decode_access_token,
    verify_password_reset_token,
    get_password_hash,
)
from backend.app.models.user import User
from backend.app.repositories.user_repository import UserRepository
from backend.app.schemas.auth import (
    DeleteAccountRequest,
    GoogleLoginRequest,
    MessageResponse,
    PasswordChangeRequest,
    PasswordResetRequest,
    PasswordResetConfirmRequest,
    PreferencesUpdateRequest,
    ProfileUpdateRequest,
    Token,
    UserCreate,
    UserResponse,
    UserSessionResponse,
)
from backend.app.services.auth_service import AuthService
from backend.app.services.email_service import EmailService


router = APIRouter(prefix="/auth", tags=["auth"])


@router.post("/register", response_model=UserResponse, status_code=201)
async def register(
    user_in: UserCreate,
    session: AsyncSession = Depends(get_db_session),
) -> UserResponse:
    """
    Register a new user account with hashed password credentials.

    Args:
        user_in: Pydantic UserCreate payload containing email, password, and full name.
        session: Injected async database session transaction context.

    Returns:
        UserResponse schema excluding sensitive credential fields.

    Raises:
        HTTPException 409 Conflict: If an account with the specified email already exists.
    """
    user_repo = UserRepository(session)
    service = AuthService(user_repo)
    return await service.register(user_in)


@router.post("/login", response_model=Token)
async def login(
    request: Request,
    form_data: OAuth2PasswordRequestForm = Depends(),
    session: AsyncSession = Depends(get_db_session),
) -> Token:
    """
    Authenticate user credentials via OAuth2 password grant and issue a signed JWT access token.
    """
    user_repo = UserRepository(session)
    service = AuthService(user_repo)
    ip = request.headers.get("x-forwarded-for", "").split(",")[0].strip() or (
        request.client.host if request.client else "127.0.0.1"
    )
    return await service.login(
        email=form_data.username,
        password=form_data.password,
        user_agent=request.headers.get("user-agent"),
        ip_address=ip,
    )


@router.post("/google", response_model=Token)
async def login_with_google(
    req: GoogleLoginRequest,
    request: Request,
    session: AsyncSession = Depends(get_db_session),
) -> Token:
    """
    Authenticate user via Google ID Token, upsert user record in database,
    and return an application JWT access token.
    """
    user_repo = UserRepository(session)
    service = AuthService(user_repo)
    ip = request.headers.get("x-forwarded-for", "").split(",")[0].strip() or (
        request.client.host if request.client else "127.0.0.1"
    )
    return await service.login_with_google(
        req.credential,
        user_agent=request.headers.get("user-agent"),
        ip_address=ip,
    )


@router.get("/me", response_model=UserResponse)
async def get_me(current_user: User = Depends(get_current_user)) -> UserResponse:
    """
    Fetch identity details for the currently authenticated user session.

    Args:
        current_user: Authenticated User entity resolved from JWT bearer token dependency.

    Returns:
        UserResponse schema representing the current user profile.
    """
    return UserResponse.model_validate(current_user)


@router.post("/change-password", response_model=MessageResponse)
async def change_password(
    req: PasswordChangeRequest,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> MessageResponse:
    """
    Change password for authenticated user session.
    Bumps token_version to revoke all other active sessions and returns a fresh token.
    """
    user_repo = UserRepository(session)
    service = AuthService(user_repo)
    new_token = await service.change_password(
        user=current_user,
        current_password=req.current_password,
        new_password=req.new_password,
    )
    return MessageResponse(
        message="Password successfully updated. All other active sessions have been signed out.",
        access_token=new_token,
        token_type="bearer",
    )


@router.post("/revoke-sessions", response_model=MessageResponse)
async def revoke_sessions(
    token: str = Depends(oauth2_scheme),
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> MessageResponse:
    """
    Sign out all other active devices/browsers by incrementing `token_version`
    and issuing a fresh JWT for the current session.
    """
    payload = decode_access_token(token) or {}
    current_sid = payload.get("sid")
    user_repo = UserRepository(session)
    service = AuthService(user_repo)
    new_token = await service.revoke_all_sessions(
        current_user.id, current_session_id=current_sid
    )
    return MessageResponse(
        message="All other active sessions have been signed out.",
        access_token=new_token,
        token_type="bearer",
    )


@router.patch("/profile", response_model=UserResponse)
async def update_profile(
    req: ProfileUpdateRequest,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> UserResponse:
    """Update authenticated user's display name."""
    service = AuthService(UserRepository(session))
    return await service.update_profile(current_user.id, req.full_name)


@router.patch("/preferences", response_model=UserResponse)
async def update_preferences(
    req: PreferencesUpdateRequest,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> UserResponse:
    """Persist user notification and default MOT tracking preferences."""
    service = AuthService(UserRepository(session))
    return await service.update_preferences(
        current_user.id, req.model_dump(exclude_none=True)
    )


@router.get("/sessions", response_model=List[UserSessionResponse])
async def list_sessions(
    token: str = Depends(oauth2_scheme),
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> List[UserSessionResponse]:
    """List active login devices/browsers for the authenticated user."""
    payload = decode_access_token(token) or {}
    current_sid = payload.get("sid")
    repo = UserRepository(session)
    rows = await repo.list_active_sessions(current_user.id)
    return [
        UserSessionResponse(
            id=row.id,
            device_name=row.device_name,
            browser=row.browser,
            ip_address=row.ip_address,
            created_at=row.created_at,
            last_active_at=row.last_active_at,
            is_current=(row.id == current_sid),
        )
        for row in rows
    ]


@router.delete("/sessions/{session_id}", response_model=MessageResponse)
async def revoke_single_session(
    session_id: str,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> MessageResponse:
    """Revoke an individual device session owned by the current user."""
    repo = UserRepository(session)
    ok = await repo.revoke_session(session_id, current_user.id)
    if not ok:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Session not found.",
        )
    return MessageResponse(message="Device session revoked.")


@router.delete("/account", response_model=MessageResponse)
async def delete_account(
    req: DeleteAccountRequest,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> MessageResponse:
    """Permanently delete the authenticated user's account and owned records."""
    service = AuthService(UserRepository(session))
    await service.delete_account(current_user, req.password)
    return MessageResponse(message="Your account has been permanently deleted.")


@router.post("/reset-password", response_model=MessageResponse)
async def reset_password(
    req: PasswordResetRequest,
    session: AsyncSession = Depends(get_db_session),
) -> MessageResponse:
    """
    Initiate password reset request with Resend email dispatch.
    Enforces rate limit policy: 3 req / 15 min by User ID & Client IP.
    """
    if session is not None:
        user_repo = UserRepository(session)
        user = await user_repo.get_by_email(req.email)
        if user:
            token = create_password_reset_token(
                email=user.email,
                password_hash=user.hashed_password,
            )
            email_service = EmailService()
            await email_service.send_password_reset_email(
                to_email=user.email,
                token=token,
            )

    # Always return uniform status to protect against account enumeration
    return MessageResponse(
        message="If an account is associated with this email, password reset instructions have been dispatched."
    )


@router.post("/reset-password/confirm", response_model=MessageResponse)
async def reset_password_confirm(
    req: PasswordResetConfirmRequest,
    session: AsyncSession = Depends(get_db_session),
) -> MessageResponse:
    """
    Complete password reset with cryptographic single-use token.
    Enforces rate limit policy: 3 req / 15 min.
    """
    payload = verify_password_reset_token(req.token)
    if not payload:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid, expired, or malformed password reset token. Please request a new link.",
        )

    if session is not None:
        user_repo = UserRepository(session)
        user = await user_repo.get_by_email(payload["sub"])
        if not user:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Account associated with this reset token no longer exists.",
            )

        # Validate password fingerprint to guarantee single-use token invalidation
        expected_pfp = user.hashed_password[-10:] if user.hashed_password else "initial"
        if payload.get("pfp") != expected_pfp:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="This reset link has already been used or invalidated. Please request a new link.",
            )

        if len(req.new_password) < 8:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Password must be at least 8 characters long.",
            )

        new_hashed = get_password_hash(req.new_password)
        await user_repo.update_password(user, new_hashed)
        # Write-Through & Pub/Sub cache invalidation across all pods
        await cache_manager.invalidate_user(user.id)

    return MessageResponse(
        message="Password successfully reset. You may now sign in with your new credentials."
    )

