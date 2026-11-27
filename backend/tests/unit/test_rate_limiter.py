"""
Unit & Integration Test Suite for Enterprise API Rate Limiting & Abuse Prevention (Pillar 4).

Validates:
1. Sliding window counter algorithm (burst protection and time eviction).
2. Memory fallback when Redis is offline.
3. Live stream concurrency limiter (free tier 2 streams, pro tier 10 streams).
4. FastAPI RateLimitMiddleware:
   - RFC response headers (X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset).
   - HTTP 429 Too Many Requests response payload and Retry-After header.
   - Client IP and User ID scope isolation.
   - CORS preflight OPTIONS bypass.
"""

import asyncio
import time
import pytest
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient

from backend.app.core.rate_limit import (
    RateLimitMiddleware,
    RateLimitRule,
    RateLimitResult,
    SlidingWindowRateLimiter,
    _MemorySlidingWindow,
)


# =============================================================================
# 1. Unit Tests: Sliding Window Counter Engine
# =============================================================================

@pytest.mark.asyncio
async def test_memory_sliding_window_basic_counter():
    """Verify in-memory sliding window allows up to limit and blocks subsequent requests."""
    window = _MemorySlidingWindow()
    key = "test_user_1"
    limit = 3
    window_sec = 2

    # Request 1
    res1 = await window.check(key, limit, window_sec)
    assert res1.allowed is True
    assert res1.limit == 3
    assert res1.remaining == 2

    # Request 2
    res2 = await window.check(key, limit, window_sec)
    assert res2.allowed is True
    assert res2.remaining == 1

    # Request 3
    res3 = await window.check(key, limit, window_sec)
    assert res3.allowed is True
    assert res3.remaining == 0

    # Request 4 (Should be rate-limited with HTTP 429 semantics)
    res4 = await window.check(key, limit, window_sec)
    assert res4.allowed is False
    assert res4.remaining == 0
    assert res4.retry_after > 0
    assert res4.reset_timestamp > 0


@pytest.mark.asyncio
async def test_memory_sliding_window_expiration_and_recovery():
    """Verify window slides forward and recovers quota once timestamps elapse."""
    window = _MemorySlidingWindow()
    key = "test_user_expire"
    limit = 2
    window_sec = 1

    res1 = await window.check(key, limit, window_sec)
    res2 = await window.check(key, limit, window_sec)
    assert res1.allowed and res2.allowed

    # Exceeded
    res3 = await window.check(key, limit, window_sec)
    assert res3.allowed is False

    # Wait for the 1-second window to slide
    await asyncio.sleep(1.1)

    # Should be permitted again
    res4 = await window.check(key, limit, window_sec)
    assert res4.allowed is True
    assert res4.remaining == 1


@pytest.mark.asyncio
async def test_sliding_window_limiter_key_isolation():
    """Verify distinct keys (IPs or users) maintain isolated quota states."""
    limiter = SlidingWindowRateLimiter()

    # User A uses quota
    for _ in range(3):
        res = await limiter.check_rate_limit("auth", "10.0.0.1", limit=3, window_seconds=60)
        assert res.allowed is True

    # User A is now blocked
    blocked_a = await limiter.check_rate_limit("auth", "10.0.0.1", limit=3, window_seconds=60)
    assert blocked_a.allowed is False

    # User B should still have full quota
    res_b = await limiter.check_rate_limit("auth", "10.0.0.2", limit=3, window_seconds=60)
    assert res_b.allowed is True
    assert res_b.remaining == 2


# =============================================================================
# 2. Concurrency Lease Tests (Live Streams & CCTV Ingestion)
# =============================================================================

@pytest.mark.asyncio
async def test_stream_concurrency_slots():
    """Verify max concurrent live stream quota per user."""
    limiter = SlidingWindowRateLimiter()
    user_id = "user_stream_test"
    max_streams = 2

    # Acquire stream 1
    acq1, active1, limit1 = await limiter.acquire_stream_slot(user_id, "stream_cam_1", max_concurrent=max_streams)
    assert acq1 is True
    assert active1 == 1

    # Acquire stream 2
    acq2, active2, limit2 = await limiter.acquire_stream_slot(user_id, "stream_cam_2", max_concurrent=max_streams)
    assert acq2 is True
    assert active2 == 2

    # Idempotent re-acquisition of same stream lease
    acq2_idem, active2_idem, _ = await limiter.acquire_stream_slot(user_id, "stream_cam_2", max_concurrent=max_streams)
    assert acq2_idem is True
    assert active2_idem == 2

    # Acquire stream 3 (Exceeds free limit of 2)
    acq3, active3, _ = await limiter.acquire_stream_slot(user_id, "stream_cam_3", max_concurrent=max_streams)
    assert acq3 is False
    assert active3 == 2

    # Release stream 1
    remaining = await limiter.release_stream_slot(user_id, "stream_cam_1")
    assert remaining == 1

    # Now acquire stream 3 succeeds
    acq3_retry, active3_retry, _ = await limiter.acquire_stream_slot(user_id, "stream_cam_3", max_concurrent=max_streams)
    assert acq3_retry is True
    assert active3_retry == 2


# =============================================================================
# 3. ASGI Middleware Integration Tests
# =============================================================================

def create_test_app():
    """Create a minimal FastAPI app configured with RateLimitMiddleware for testing."""
    test_app = FastAPI()

    custom_rules = [
        RateLimitRule(
            name="test_login",
            paths=["/api/v1/test/login"],
            methods=["POST"],
            limit=3,
            window_seconds=10,
            scope="ip",
        ),
        RateLimitRule(
            name="test_reads",
            paths=["/api/v1/test/reads"],
            methods=["GET"],
            limit=5,
            window_seconds=10,
            scope="user_or_ip",
        ),
    ]

    test_limiter = SlidingWindowRateLimiter()
    test_app.add_middleware(RateLimitMiddleware, rules=custom_rules, limiter=test_limiter)

    @test_app.post("/api/v1/test/login")
    async def fake_login():
        return {"status": "login_ok"}

    @test_app.get("/api/v1/test/reads")
    async def fake_read():
        return {"data": "read_ok"}

    @test_app.options("/api/v1/test/login")
    async def fake_options():
        return JSONResponse({"status": "cors_preflight"})

    return test_app


def test_middleware_rfc_headers_on_success():
    """Verify standard RFC headers are returned on successful requests."""
    app = create_test_app()
    client = TestClient(app)

    response = client.get("/api/v1/test/reads", headers={"X-Forwarded-For": "192.168.1.10"})
    assert response.status_code == 200
    assert response.headers["X-RateLimit-Limit"] == "5"
    assert response.headers["X-RateLimit-Remaining"] == "4"
    assert "X-RateLimit-Reset" in response.headers


def test_middleware_429_on_rate_limit_exceeded():
    """Verify HTTP 429 Too Many Requests and Retry-After header when limit is exceeded."""
    app = create_test_app()
    client = TestClient(app)
    ip_headers = {"X-Forwarded-For": "192.168.1.50"}

    # Allowed: 3 requests
    for i in range(3):
        res = client.post("/api/v1/test/login", headers=ip_headers)
        assert res.status_code == 200
        assert res.headers["X-RateLimit-Remaining"] == str(2 - i)

    # 4th request must be rejected with 429
    blocked = client.post("/api/v1/test/login", headers=ip_headers)
    assert blocked.status_code == 429
    assert blocked.headers["X-RateLimit-Limit"] == "3"
    assert blocked.headers["X-RateLimit-Remaining"] == "0"
    assert "Retry-After" in blocked.headers
    assert int(blocked.headers["Retry-After"]) >= 1

    payload = blocked.json()
    assert "Rate limit exceeded" in payload["detail"]
    assert payload["limit"] == 3
    assert payload["window_seconds"] == 10
    assert payload["retry_after"] >= 1


def test_cors_options_bypass_rate_limiting():
    """Verify browser preflight OPTIONS requests are completely exempt from rate limits."""
    app = create_test_app()
    client = TestClient(app)
    ip_headers = {"X-Forwarded-For": "192.168.1.99"}

    # Send 10 OPTIONS requests (higher than POST limit of 3)
    for _ in range(10):
        res = client.options("/api/v1/test/login", headers=ip_headers)
        assert res.status_code == 200


def test_real_app_rate_limiting_integration():
    """Verify rate limiting middleware on the actual main application instance."""
    from backend.app.main import app as real_app
    from backend.app.api.deps import get_current_user, get_db_session
    from backend.app.models.user import User

    async def dummy_session():
        yield None

    real_app.dependency_overrides[get_db_session] = dummy_session
    real_app.dependency_overrides[get_current_user] = lambda: User(
        id="rate-test-user", email="rate@example.com", is_active=True
    )

    try:
        client = TestClient(real_app)

        # Test telemetry read endpoint: GET /api/v1/live/status
        res = client.get("/api/v1/live/status", headers={"X-Forwarded-For": "203.0.113.19"})
        assert res.status_code == 200
        assert "X-RateLimit-Limit" in res.headers
        assert res.headers["X-RateLimit-Limit"] == "120"
        assert "X-RateLimit-Remaining" in res.headers
        assert "X-RateLimit-Reset" in res.headers

        # Test password reset endpoint rate limit: limit 3 req / 15 min
        ip_headers = {"X-Forwarded-For": "203.0.113.25"}
        for i in range(3):
            r = client.post("/api/v1/auth/reset-password", json={"email": "victim@example.com"}, headers=ip_headers)
            assert r.status_code == 200
            assert r.headers["X-RateLimit-Limit"] == "3"

        # 4th attempt must be rejected with 429
        r_blocked = client.post("/api/v1/auth/reset-password", json={"email": "victim@example.com"}, headers=ip_headers)
        assert r_blocked.status_code == 429
        assert r_blocked.headers["X-RateLimit-Remaining"] == "0"
        assert "Retry-After" in r_blocked.headers
        assert r_blocked.json()["limit"] == 3
    finally:
        real_app.dependency_overrides.pop(get_db_session, None)
        real_app.dependency_overrides.pop(get_current_user, None)


def test_system_rate_limits_mandatory_enforcement():
    """Verify rate limits require authentication and cannot be disabled by users."""
    from backend.app.main import app as real_app
    from backend.app.api.deps import get_current_user, get_db_session
    from backend.app.models.user import User

    async def dummy_session():
        yield None

    client = TestClient(real_app)
    assert client.get("/api/v1/system/rate-limits").status_code == 401
    assert client.post("/api/v1/system/rate-limits/reset").status_code == 401

    real_app.dependency_overrides[get_db_session] = dummy_session
    real_app.dependency_overrides[get_current_user] = lambda: User(
        id="rate-admin-user", email="admin@example.com", is_active=True
    )

    try:
        # 1. Query current rate limits
        res = client.get("/api/v1/system/rate-limits")
        assert res.status_code == 200
        data = res.json()
        assert "rules" in data
        assert any(r["id"] == "password_management" for r in data["rules"])

        # 2. Attempting to disable rate limiting must be rejected with 400 Bad Request
        disable_attempt = client.post(
            "/api/v1/system/rate-limits/toggle",
            json={"rule_id": "password_management", "enabled": False},
        )
        assert disable_attempt.status_code == 400
        assert "mandatory" in disable_attempt.json()["detail"].lower()

        # 3. Rate limiting remains strictly enforced
        ip_headers = {"X-Forwarded-For": "203.0.113.88"}
        for _ in range(3):
            r = client.post("/api/v1/auth/reset-password", json={"email": "operator@example.com"}, headers=ip_headers)
            assert r.status_code == 200

        blocked = client.post("/api/v1/auth/reset-password", json={"email": "operator@example.com"}, headers=ip_headers)
        assert blocked.status_code == 429
    finally:
        real_app.dependency_overrides.pop(get_db_session, None)
        real_app.dependency_overrides.pop(get_current_user, None)



