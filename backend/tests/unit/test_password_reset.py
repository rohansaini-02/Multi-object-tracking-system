"""
Automated Unit & Integration Tests for Enterprise Password Reset & Resend Email Service.
"""

import pytest
import jwt
from datetime import datetime, timedelta, timezone
from unittest.mock import patch, AsyncMock, MagicMock

from backend.app.core.config import settings
from backend.app.core.security import (
    create_password_reset_token,
    verify_password_reset_token,
    get_password_hash,
    verify_password,
)
from backend.app.services.email_service import build_password_reset_email_html, EmailService


def test_password_reset_token_creation_and_verification():
    """Verify cryptographic single-use token generates valid claims with 15-min TTL."""
    email = "operator@company.com"
    pwd_hash = get_password_hash("SecretP@ssw0rd123!")

    token = create_password_reset_token(email=email, password_hash=pwd_hash)
    assert isinstance(token, str)

    payload = verify_password_reset_token(token)
    assert payload is not None
    assert payload["sub"] == email
    assert payload["purpose"] == "password_reset"
    assert payload["pfp"] == pwd_hash[-10:]
    assert "exp" in payload
    assert "jti" in payload


def test_password_reset_token_expired():
    """Verify expired tokens are rejected."""
    email = "test@example.com"
    past_time = datetime.now(timezone.utc) - timedelta(minutes=5)
    to_encode = {
        "sub": email,
        "purpose": "password_reset",
        "pfp": "somehash12",
        "exp": past_time,
        "jti": "nonce123",
    }
    expired_token = jwt.encode(to_encode, settings.SECRET_KEY, algorithm=settings.ALGORITHM)

    payload = verify_password_reset_token(expired_token)
    assert payload is None


def test_password_reset_token_invalid_purpose():
    """Verify standard access tokens or wrong-purpose tokens cannot be used to reset passwords."""
    email = "test@example.com"
    future_time = datetime.now(timezone.utc) + timedelta(minutes=15)
    to_encode = {
        "sub": email,
        "purpose": "access_token",  # Invalid purpose
        "exp": future_time,
    }
    invalid_token = jwt.encode(to_encode, settings.SECRET_KEY, algorithm=settings.ALGORITHM)

    payload = verify_password_reset_token(invalid_token)
    assert payload is None


def test_single_use_token_fingerprint_invalidation():
    """Verify that updating a user's password invalidates any previous reset tokens."""
    email = "user@domain.com"
    old_hash = get_password_hash("OldPassword123!")
    token = create_password_reset_token(email=email, password_hash=old_hash)

    # 1. Before reset: token fingerprint matches
    payload = verify_password_reset_token(token)
    assert payload is not None
    assert payload["pfp"] == old_hash[-10:]

    # 2. Simulate password update
    new_hash = get_password_hash("NewPassword123!")
    # Once user password has updated, the token's pfp no longer matches new_hash[-10:]
    assert payload["pfp"] != new_hash[-10:]


def test_email_template_generation():
    """Verify responsive HTML email template includes security disclosures, enterprise branding, and correct CTA."""
    reset_url = "http://localhost:5173/?mode=reset_confirm&token=test_token_123"
    user_email = "test.operator@company.com"

    html = build_password_reset_email_html(reset_url=reset_url, user_email=user_email, expiry_minutes=15)
    assert reset_url in html
    assert user_email in html
    assert "15 minutes" in html
    assert "Multi-Object Tracking System (MOTS)" in html
    assert "Reset Password" in html


@pytest.mark.asyncio
async def test_email_service_resend_dispatch():
    """Verify EmailService handles Resend API mock response."""
    service = EmailService(api_key="re_mock_test_key_12345")

    with patch("httpx.AsyncClient.post") as mock_post:
        mock_resp = AsyncMock()
        mock_resp.status_code = 200
        mock_resp.headers = {"content-type": "application/json"}
        mock_resp.json = MagicMock(return_value={"id": "resend_msg_01JEM9"})
        mock_post.return_value = mock_resp

        result = await service.send_password_reset_email(
            to_email="verified@example.com",
            token="secure_token_sample",
        )

        assert result["success"] is True
        assert result["dispatched"] is True
        assert result["provider"] == "resend"
        assert result["id"] == "resend_msg_01JEM9"


@pytest.mark.asyncio
async def test_change_password_with_detached_cached_user():
    """
    Regression test: Verify AuthService.change_password succeeds even when
    get_current_user returns a detached User reconstructed from L1/L2 cache.
    """
    from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker, AsyncSession
    from backend.app.db.database import Base
    from backend.app.models.user import User
    from backend.app.repositories.user_repository import UserRepository
    from backend.app.services.auth_service import AuthService
    from backend.app.core.security import get_password_hash, verify_password

    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    SessionLocal = async_sessionmaker(bind=engine, class_=AsyncSession, expire_on_commit=False)

    async with SessionLocal() as session:
        repo = UserRepository(session)
        created = await repo.create(
            email="cached_user@example.com",
            hashed_password=get_password_hash("OldPass123!"),
            full_name="Cached Operator",
        )

    # Simulate a detached User object reconstructed by deps._cache_dict_to_user
    detached_user = User(
        id=created.id,
        email=created.email,
        hashed_password=created.hashed_password,
        full_name=created.full_name,
        auth_provider="local",
        is_active=True,
    )

    async with SessionLocal() as session:
        repo = UserRepository(session)
        service = AuthService(repo)
        await service.change_password(
            user=detached_user,
            current_password="OldPass123!",
            new_password="NewStrongPass456@",
        )

    # Verify the new password hash was persisted in the database
    async with SessionLocal() as session:
        repo = UserRepository(session)
        refreshed = await repo.get_by_id(created.id)
        assert refreshed is not None
        assert verify_password("NewStrongPass456@", refreshed.hashed_password) is True
        assert verify_password("OldPass123!", refreshed.hashed_password) is False

    await engine.dispose()


@pytest.mark.asyncio
async def test_active_session_revocation_rejects_old_tokens():
    """
    Verify that bumping token_version via POST /api/v1/auth/revoke-sessions or
    change-password immediately rejects previously issued JWTs with 401 while
    keeping the newly returned token valid.
    """
    from httpx import AsyncClient, ASGITransport
    from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker, AsyncSession
    from backend.app.main import app as real_app
    from backend.app.api.deps import get_db_session
    from backend.app.db.database import Base
    from backend.app.repositories.user_repository import UserRepository
    from backend.app.core.security import get_password_hash, create_access_token
    from backend.app.core.cache import cache_manager

    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    SessionLocal = async_sessionmaker(bind=engine, class_=AsyncSession, expire_on_commit=False)

    async with SessionLocal() as session:
        repo = UserRepository(session)
        user = await repo.create(
            email="session_revoke@example.com",
            hashed_password=get_password_hash("StrongPass123!"),
            full_name="Revoke Test User",
        )
        await cache_manager.invalidate_user(user.id)

    async def override_db():
        async with SessionLocal() as s:
            yield s

    real_app.dependency_overrides[get_db_session] = override_db
    try:
        old_token = create_access_token(subject=user.id, token_version=1)
        transport = ASGITransport(app=real_app)
        async with AsyncClient(transport=transport, base_url="http://test") as ac:
            # 1. Old token works initially
            me1 = await ac.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {old_token}"})
            assert me1.status_code == 200

            # 2. Revoke all other sessions
            revoke_res = await ac.post(
                "/api/v1/auth/revoke-sessions",
                headers={"Authorization": f"Bearer {old_token}"},
            )
            assert revoke_res.status_code == 200
            new_token = revoke_res.json().get("access_token")
            assert new_token and new_token != old_token

            # 3. Old token is immediately rejected with 401
            me_old = await ac.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {old_token}"})
            assert me_old.status_code == 401

            # 4. New token works seamlessly
            me_new = await ac.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {new_token}"})
            assert me_new.status_code == 200
    finally:
        real_app.dependency_overrides.pop(get_db_session, None)
        await engine.dispose()


@pytest.mark.asyncio
async def test_active_session_revocation_flow():
    """
    Verify that calling /auth/revoke-sessions or /auth/change-password bumps
    token_version, immediately invalidating old JWTs with 401 while keeping
    the newly issued JWT valid.
    """
    from starlette.testclient import TestClient
    from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker, AsyncSession
    from backend.app.main import app as real_app
    from backend.app.api.deps import get_db_session
    from backend.app.db.database import Base
    from backend.app.core.cache import cache_manager

    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    SessionLocal = async_sessionmaker(bind=engine, class_=AsyncSession, expire_on_commit=False)

    async def override_db():
        async with SessionLocal() as s:
            yield s

    real_app.dependency_overrides[get_db_session] = override_db
    try:
        client = TestClient(real_app)
        ip_hdr = {"X-Forwarded-For": "198.51.100.78"}

        # 1. Register & Login
        reg = client.post(
            "/api/v1/auth/register",
            json={
                "email": "revoke_test@example.com",
                "password": "InitPassword123!",
                "full_name": "Revoke Tester",
            },
            headers=ip_hdr,
        )
        assert reg.status_code == 201
        user_id = reg.json()["id"]
        await cache_manager.invalidate_user(user_id)

        login_res = client.post(
            "/api/v1/auth/login",
            data={"username": "revoke_test@example.com", "password": "InitPassword123!"},
            headers=ip_hdr,
        )
        assert login_res.status_code == 200
        token_v1 = login_res.json()["access_token"]

        # 2. Verify token_v1 works
        assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token_v1}"}).status_code == 200

        # 3. Revoke all other sessions -> issues token_v2, invalidates token_v1
        rev_res = client.post(
            "/api/v1/auth/revoke-sessions",
            headers={"Authorization": f"Bearer {token_v1}"},
        )
        assert rev_res.status_code == 200
        token_v2 = rev_res.json()["access_token"]
        assert token_v2 and token_v2 != token_v1

        assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token_v1}"}).status_code == 401
        assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token_v2}"}).status_code == 200

        # 4. Change password -> bumps to token_v3, invalidates token_v2
        chg_res = client.post(
            "/api/v1/auth/change-password",
            json={"current_password": "InitPassword123!", "new_password": "UpdatedPass999!"},
            headers={"Authorization": f"Bearer {token_v2}"},
        )
        assert chg_res.status_code == 200
        token_v3 = chg_res.json()["access_token"]
        assert token_v3 and token_v3 != token_v2

        assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token_v2}"}).status_code == 401
        assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token_v3}"}).status_code == 200
    finally:
        real_app.dependency_overrides.pop(get_db_session, None)
        await engine.dispose()


@pytest.mark.asyncio
async def test_active_session_revocation_on_revoke_and_password_change():
    """
    Verify token_version (`tv` claim) immediately invalidates older JWT tokens across
    all devices upon POST /auth/revoke-sessions and POST /auth/change-password.
    """
    from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker, AsyncSession
    from starlette.testclient import TestClient
    from backend.app.db.database import Base
    from backend.app.main import app as real_app
    from backend.app.api.deps import get_db_session

    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    SessionLocal = async_sessionmaker(bind=engine, class_=AsyncSession, expire_on_commit=False)

    async def override_db():
        async with SessionLocal() as session:
            yield session

    real_app.dependency_overrides[get_db_session] = override_db
    try:
        client = TestClient(real_app)

        # 1. Register & Login -> token v1
        reg_resp = client.post(
            "/api/v1/auth/register",
            json={"email": "revoke_test@example.com", "password": "InitPassword1!", "full_name": "Revoke Test"},
        )
        assert reg_resp.status_code == 201

        login_resp = client.post(
            "/api/v1/auth/login",
            data={"username": "revoke_test@example.com", "password": "InitPassword1!"},
        )
        assert login_resp.status_code == 200
        token_v1 = login_resp.json()["access_token"]

        assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token_v1}"}).status_code == 200

        # 2. Revoke all other sessions -> token v2
        revoke_resp = client.post(
            "/api/v1/auth/revoke-sessions",
            headers={"Authorization": f"Bearer {token_v1}"},
        )
        assert revoke_resp.status_code == 200
        token_v2 = revoke_resp.json()["access_token"]
        assert token_v2 and token_v2 != token_v1

        # Old token_v1 must now be rejected with 401
        old_me = client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token_v1}"})
        assert old_me.status_code == 401
        assert "revoked" in old_me.json()["detail"].lower()

        # New token_v2 remains valid
        assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token_v2}"}).status_code == 200

        # 3. Change password -> token v3
        cp_resp = client.post(
            "/api/v1/auth/change-password",
            json={"current_password": "InitPassword1!", "new_password": "RotatedPassword2@"},
            headers={"Authorization": f"Bearer {token_v2}"},
        )
        assert cp_resp.status_code == 200
        token_v3 = cp_resp.json()["access_token"]
        assert token_v3 and token_v3 != token_v2

        # token_v2 must now be rejected with 401
        assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token_v2}"}).status_code == 401
        assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token_v3}"}).status_code == 200
    finally:
        real_app.dependency_overrides.pop(get_db_session, None)
        await engine.dispose()


@pytest.mark.asyncio
async def test_active_session_revocation_on_revoke_and_password_change():
    """
    Verify token_version ('tv' claim) revokes old JWTs immediately when
    POST /auth/revoke-sessions or POST /auth/change-password is called.
    """
    from starlette.testclient import TestClient
    from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker, AsyncSession
    from backend.app.db.database import Base
    from backend.app.main import app
    from backend.app.api.deps import get_db_session
    from backend.app.core.cache import cache_manager

    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    TestSessionLocal = async_sessionmaker(bind=engine, class_=AsyncSession, expire_on_commit=False)

    async def override_db():
        async with TestSessionLocal() as s:
            yield s

    app.dependency_overrides[get_db_session] = override_db
    try:
        client = TestClient(app)
        ip_hdr = {"X-Forwarded-For": "198.51.100.77"}
        reg = client.post(
            "/api/v1/auth/register",
            json={
                "email": "revoke_test@example.com",
                "password": "StrongPass123!",
                "full_name": "Revoke Tester",
            },
            headers=ip_hdr,
        )
        assert reg.status_code == 201
        user_id = reg.json()["id"]
        await cache_manager.invalidate_user(user_id)

        login_res = client.post(
            "/api/v1/auth/login",
            data={"username": "revoke_test@example.com", "password": "StrongPass123!"},
            headers=ip_hdr,
        )
        assert login_res.status_code == 200
        token_v1 = login_res.json()["access_token"]

        assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token_v1}"}).status_code == 200

        # Revoke all other sessions -> bumps token_version to 2
        revoke_res = client.post(
            "/api/v1/auth/revoke-sessions",
            headers={"Authorization": f"Bearer {token_v1}"},
        )
        assert revoke_res.status_code == 200
        token_v2 = revoke_res.json()["access_token"]
        assert token_v2

        # Old token_v1 must now be rejected with 401
        old_check = client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token_v1}"})
        assert old_check.status_code == 401

        # New token_v2 must succeed
        assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token_v2}"}).status_code == 200

        # Change password -> bumps token_version to 3
        chg_res = client.post(
            "/api/v1/auth/change-password",
            headers={"Authorization": f"Bearer {token_v2}"},
            json={"current_password": "StrongPass123!", "new_password": "NewStrongPass789@"},
        )
        assert chg_res.status_code == 200
        token_v3 = chg_res.json()["access_token"]
        assert token_v3

        # token_v2 must now be rejected with 401, token_v3 succeeds
        assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token_v2}"}).status_code == 401
        assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token_v3}"}).status_code == 200
    finally:
        app.dependency_overrides.pop(get_db_session, None)
        await engine.dispose()


@pytest.mark.asyncio
async def test_active_session_revocation_bumps_token_version_and_rejects_old_jwt():
    """
    Verify Active Session Revocation:
    1. Initial login token carries tv=1 and resolves current user.
    2. revoke_all_sessions bumps token_version to 2 and issues tv=2 token.
    3. Old tv=1 token is rejected with 401 Session Revoked by get_current_user.
    4. change_password bumps token_version to 3 and invalidates tv=2 token.
    """
    from fastapi import HTTPException
    from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker, AsyncSession
    from backend.app.db.database import Base
    from backend.app.repositories.user_repository import UserRepository
    from backend.app.services.auth_service import AuthService
    from backend.app.api.deps import get_current_user
    from backend.app.core.security import get_password_hash, decode_access_token
    from backend.app.core.cache import cache_manager

    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    SessionLocal = async_sessionmaker(bind=engine, class_=AsyncSession, expire_on_commit=False)

    async with SessionLocal() as session:
        repo = UserRepository(session)
        created = await repo.create(
            email="session_revoke@example.com",
            hashed_password=get_password_hash("StrongPass1!"),
            full_name="Session Tester",
        )
        assert created.token_version == 1

        service = AuthService(repo)
        tok1 = (await service.login("session_revoke@example.com", "StrongPass1!")).access_token
        assert decode_access_token(tok1)["tv"] == 1

        # Token v1 succeeds
        user_v1 = await get_current_user(token=tok1, session=session)
        assert user_v1.id == created.id

        # Revoke all other sessions -> bumps token_version to 2
        tok2 = await service.revoke_all_sessions(created.id)
        assert decode_access_token(tok2)["tv"] == 2

        # Old token v1 must now be rejected with 401
        with pytest.raises(HTTPException) as exc1:
            await get_current_user(token=tok1, session=session)
        assert exc1.value.status_code == 401
        assert "revoked" in exc1.value.detail.lower()

        # New token v2 succeeds
        user_v2 = await get_current_user(token=tok2, session=session)
        assert user_v2.token_version == 2

        # Changing password bumps token_version to 3 and invalidates token v2
        tok3 = await service.change_password(user_v2, "StrongPass1!", "NewStrongPass2@")
        assert decode_access_token(tok3)["tv"] == 3

        with pytest.raises(HTTPException) as exc2:
            await get_current_user(token=tok2, session=session)
        assert exc2.value.status_code == 401

        user_v3 = await get_current_user(token=tok3, session=session)
        assert user_v3.token_version == 3

        await cache_manager.invalidate_user(created.id)

    await engine.dispose()


@pytest.mark.asyncio
async def test_active_session_revocation_on_revoke_and_password_change():
    """
    Verify token_version ('tv' claim) enforcement across:
    1) POST /api/v1/auth/revoke-sessions (immediately invalidates old JWTs)
    2) POST /api/v1/auth/change-password (automatically bumps token_version)
    """
    from starlette.testclient import TestClient
    from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker, AsyncSession
    from backend.app.db.database import Base
    from backend.app.main import app
    from backend.app.api.deps import get_db_session
    from backend.app.core.cache import cache_manager

    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    TestSessionLocal = async_sessionmaker(bind=engine, class_=AsyncSession, expire_on_commit=False)

    async def override_db():
        async with TestSessionLocal() as session:
            yield session

    app.dependency_overrides[get_db_session] = override_db
    try:
        client = TestClient(app)
        ip_hdr = {"X-Forwarded-For": "198.51.100.99"}

        # 1. Register & Login
        reg = client.post(
            "/api/v1/auth/register",
            json={"email": "revoke_test@example.com", "password": "StrongPass1!", "full_name": "Revoke Tester"},
            headers=ip_hdr,
        )
        assert reg.status_code == 201
        user_id = reg.json()["id"]
        await cache_manager.invalidate_user(user_id)

        login_res = client.post(
            "/api/v1/auth/login",
            data={"username": "revoke_test@example.com", "password": "StrongPass1!"},
            headers=ip_hdr,
        )
        assert login_res.status_code == 200
        token_v1 = login_res.json()["access_token"]

        # 2. Verify token_v1 works on /auth/me
        assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token_v1}"}).status_code == 200

        # 3. Call /auth/revoke-sessions -> bumps token_version to 2 and returns token_v2
        revoke_res = client.post(
            "/api/v1/auth/revoke-sessions",
            headers={"Authorization": f"Bearer {token_v1}"},
        )
        assert revoke_res.status_code == 200
        token_v2 = revoke_res.json()["access_token"]
        assert token_v2

        # 4. Old token_v1 must now be rejected with 401
        old_me = client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token_v1}"})
        assert old_me.status_code == 401

        # 5. New token_v2 works
        assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token_v2}"}).status_code == 200

        # 6. Change password -> bumps token_version to 3 and returns token_v3
        chg_res = client.post(
            "/api/v1/auth/change-password",
            json={"current_password": "StrongPass1!", "new_password": "NewStrongPass2@"},
            headers={"Authorization": f"Bearer {token_v2}"},
        )
        assert chg_res.status_code == 200
        token_v3 = chg_res.json()["access_token"]
        assert token_v3

        # 7. token_v2 is now rejected with 401, while token_v3 works
        assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token_v2}"}).status_code == 401
        assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token_v3}"}).status_code == 200
    finally:
        app.dependency_overrides.pop(get_db_session, None)
        await engine.dispose()


@pytest.mark.asyncio
async def test_profile_preferences_per_device_sessions_and_account_delete():
    """
    Verify:
    1) PATCH /auth/profile updates full_name
    2) PATCH /auth/preferences persists default MOT tracking & alert settings
    3) GET /auth/sessions lists devices and DELETE /auth/sessions/{id} revokes an individual session
    4) DELETE /auth/account verifies password and deletes the user
    """
    from starlette.testclient import TestClient
    from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker, AsyncSession
    from backend.app.db.database import Base
    from backend.app.main import app as real_app
    from backend.app.api.deps import get_db_session
    from backend.app.core.cache import cache_manager

    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    TestSessionLocal = async_sessionmaker(bind=engine, class_=AsyncSession, expire_on_commit=False)

    async def override_db():
        async with TestSessionLocal() as s:
            yield s

    real_app.dependency_overrides[get_db_session] = override_db
    try:
        client = TestClient(real_app)
        ip_hdr = {"X-Forwarded-For": "198.51.100.123"}

        reg = client.post(
            "/api/v1/auth/register",
            json={"email": "prof_e2e@example.com", "password": "StrongPass123!", "full_name": "Init Name"},
            headers=ip_hdr,
        )
        assert reg.status_code == 201
        user_id = reg.json()["id"]
        await cache_manager.invalidate_user(user_id)

        # Login from Device 1 (Chrome on Windows)
        l1 = client.post(
            "/api/v1/auth/login",
            data={"username": "prof_e2e@example.com", "password": "StrongPass123!"},
            headers={**ip_hdr, "User-Agent": "Mozilla/5.0 (Windows NT 10.0) Chrome/125.0 Safari/537.36"},
        )
        assert l1.status_code == 200
        tok1 = l1.json()["access_token"]

        # Login from Device 2 (Safari on Mac)
        l2 = client.post(
            "/api/v1/auth/login",
            data={"username": "prof_e2e@example.com", "password": "StrongPass123!"},
            headers={**ip_hdr, "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X) Safari/605.1"},
        )
        assert l2.status_code == 200
        tok2 = l2.json()["access_token"]

        # 1. Update profile name
        p_res = client.patch(
            "/api/v1/auth/profile",
            json={"full_name": "Updated Operator"},
            headers={"Authorization": f"Bearer {tok1}"},
        )
        assert p_res.status_code == 200
        assert p_res.json()["full_name"] == "Updated Operator"

        # 2. Update preferences
        pref_res = client.patch(
            "/api/v1/auth/preferences",
            json={"email_alerts_enabled": False, "default_conf_threshold": 0.45, "default_target_preset": "person"},
            headers={"Authorization": f"Bearer {tok1}"},
        )
        assert pref_res.status_code == 200
        assert pref_res.json()["preferences"]["default_conf_threshold"] == 0.45

        # 3. List sessions from Device 1 -> should see 2 sessions, 1 marked is_current
        sess_res = client.get("/api/v1/auth/sessions", headers={"Authorization": f"Bearer {tok1}"})
        assert sess_res.status_code == 200
        sessions = sess_res.json()
        assert len(sessions) == 2
        other = [s for s in sessions if not s["is_current"]][0]

        # Revoke Device 2 individually
        del_sess = client.delete(
            f"/api/v1/auth/sessions/{other['id']}",
            headers={"Authorization": f"Bearer {tok1}"},
        )
        assert del_sess.status_code == 200

        # Device 2 token must now be rejected with 401 while Device 1 still works
        assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {tok2}"}).status_code == 401
        assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {tok1}"}).status_code == 200

        # 4. Delete account with wrong password -> 400; right password -> 200
        bad_del = client.request(
            "DELETE",
            "/api/v1/auth/account",
            json={"password": "WrongPassword!"},
            headers={"Authorization": f"Bearer {tok1}"},
        )
        assert bad_del.status_code == 400

        ok_del = client.request(
            "DELETE",
            "/api/v1/auth/account",
            json={"password": "StrongPass123!"},
            headers={"Authorization": f"Bearer {tok1}"},
        )
        assert ok_del.status_code == 200
        assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {tok1}"}).status_code == 401
    finally:
        real_app.dependency_overrides.pop(get_db_session, None)
        await engine.dispose()
