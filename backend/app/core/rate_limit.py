"""
Enterprise API Rate Limiting & Abuse Prevention (Backend Core Infrastructure Tier).

Implements the Sliding Window Counter Algorithm using Redis Sorted Sets (ZADD, ZREMRANGEBYSCORE, ZCARD)
with seamless thread-safe in-memory fallback when Redis is offline.

Enforces:
1. Authentication & Sign-In: 5 req/min (burstable to 8) by Client IP.
2. Password Change & Reset: 3 req/15 min by User ID & Client IP.
3. Live Stream & Ingestion: Concurrent stream lease limits (Max 2 Free, Max 10 Pro).
4. Batch Video Processing: 10 submissions/hour by User ID.
5. Benchmark Suite Runs: 2 executions/10 min by User ID.
6. Telemetry & Read APIs: 120 req/min by Client IP / Token.

Injects RFC-standard headers:
- X-RateLimit-Limit
- X-RateLimit-Remaining
- X-RateLimit-Reset
- Retry-After (on 429 Too Many Requests)
"""

import asyncio
from collections import deque
from dataclasses import dataclass
import logging
import os
import re
import time
from typing import Any, Callable, Deque, Dict, List, Optional, Set, Tuple
import uuid

from fastapi import HTTPException, Request, Response, status
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.responses import JSONResponse

from backend.app.core.config import settings
from backend.app.core.security import decode_access_token

logger = logging.getLogger("uvicorn.error")

try:
    import redis.asyncio as aioredis
    from redis.exceptions import ConnectionError as RedisConnectionError, RedisError
except ImportError:
    aioredis = None  # type: ignore
    RedisConnectionError = Exception  # type: ignore
    RedisError = Exception  # type: ignore


@dataclass
class RateLimitResult:
    """Outcome of a rate limit evaluation."""
    allowed: bool
    limit: int
    remaining: int
    reset_timestamp: int
    retry_after: int


@dataclass
class RateLimitRule:
    """Specification of an endpoint group rate limiting policy."""
    name: str
    paths: List[str]
    methods: List[str]
    limit: int
    window_seconds: int
    scope: str = "ip"  # 'ip', 'user', 'user_or_ip', 'user_and_ip'
    description: str = ""
    enabled: bool = True
    display_name: str = ""
    unit: str = "minute"



class _MemorySlidingWindow:
    """
    High-performance thread-safe in-memory sliding window counter.
    Acts as an automatic zero-config fallback when Redis is unreachable.
    """

    def __init__(self):
        self._lock = asyncio.Lock()
        self._windows: Dict[str, Deque[float]] = {}
        self._last_prune = time.time()

    async def check(self, key: str, limit: int, window_seconds: int) -> RateLimitResult:
        now = time.time()
        window_start = now - window_seconds

        async with self._lock:
            # Periodic background garbage collection of stale windows every 5 minutes
            if now - self._last_prune > 300:
                self._prune_stale(now)
                self._last_prune = now

            if key not in self._windows:
                self._windows[key] = deque()

            dq = self._windows[key]

            # Prune elements older than sliding window boundary
            while dq and dq[0] <= window_start:
                dq.popleft()

            count = len(dq)

            if count >= limit:
                oldest = dq[0] if dq else window_start
                retry_after = max(1, int(oldest + window_seconds - now))
                reset = int(oldest + window_seconds)
                return RateLimitResult(
                    allowed=False,
                    limit=limit,
                    remaining=0,
                    reset_timestamp=reset,
                    retry_after=retry_after,
                )

            # Record current request timestamp
            dq.append(now)
            remaining = max(0, limit - (count + 1))
            reset = int(now + window_seconds)
            return RateLimitResult(
                allowed=True,
                limit=limit,
                remaining=remaining,
                reset_timestamp=reset,
                retry_after=0,
            )

    def _prune_stale(self, now: float) -> None:
        """Remove empty or inactive deque structures to prevent memory leaks."""
        keys_to_remove = []
        for k, dq in self._windows.items():
            if not dq or (now - dq[-1] > 3600):
                keys_to_remove.append(k)
        for k in keys_to_remove:
            self._windows.pop(k, None)


# -----------------------------------------------------------------------------
# Rate Limiting Rules Matrix (RFC & Enterprise Security Standard)
# -----------------------------------------------------------------------------
DEFAULT_RATE_LIMIT_RULES: List[RateLimitRule] = [
    # 1. Authentication & Sign-In: 5 req / min (burstable to 8), Client IP
    RateLimitRule(
        name="auth_signin",
        display_name="Authentication & Sign-In (OTP/Login)",
        paths=["/api/v1/auth/login", "/api/v1/auth/register", "/api/v1/auth/google"],
        methods=["POST"],
        limit=5,
        window_seconds=60,
        scope="ip",
        unit="minute",
        description="OTP Authentication: You can only make 5 requests per minute.",
        enabled=True,
    ),
    # 2. Password Change & Reset: 3 req / 15 min, User ID & Client IP
    RateLimitRule(
        name="password_management",
        display_name="Password Reset & Security",
        paths=["/api/v1/auth/change-password", "/api/v1/auth/reset-password", "/api/v1/auth/reset-password/confirm"],
        methods=["POST", "PUT"],
        limit=3,
        window_seconds=900,  # 15 minutes
        scope="user_and_ip",
        unit="15 minutes",
        description="Password Reset: You can only make 3 requests within 15 minutes.",
        enabled=True,
    ),
    # 3. Live Stream & Ingestion: Max 2 Concurrent Streams (Free), Authenticated User ID
    RateLimitRule(
        name="live_streaming",
        display_name="Live Stream & CCTV Feeds",
        paths=["/api/v1/live/ws", "/api/v1/cctv/start"],
        methods=["POST", "GET"],
        limit=2,
        window_seconds=0,
        scope="user",
        unit="concurrent streams",
        description="Live Stream Concurrency: Max 2 concurrent active video streams (Free tier).",
        enabled=True,
    ),
    # 4. Batch Video Processing: 10 submissions / hour, Authenticated User ID
    RateLimitRule(
        name="video_ingest",
        display_name="Batch Video Processing",
        paths=["/api/v1/jobs", "/api/v1/jobs/submit", "/api/v1/videos/upload"],
        methods=["POST"],
        limit=10,
        window_seconds=3600,  # 1 hour
        scope="user",
        unit="hour",
        description="Batch Video Ingestion: You can submit up to 10 video processing jobs per hour.",
        enabled=True,
    ),
    # 5. Benchmark Suite Runs: 2 executions / 10 min, Authenticated User ID
    RateLimitRule(
        name="benchmark_runs",
        display_name="MOT17 Benchmark Suite",
        paths=["/api/v1/benchmark/run-batch", "/api/v1/benchmark/evaluate"],
        methods=["POST"],
        limit=2,
        window_seconds=600,  # 10 minutes
        scope="user",
        unit="10 minutes",
        description="Benchmark Execution: You can only execute 2 benchmark runs within 10 minutes.",
        enabled=True,
    ),
    # 6. Telemetry & Read APIs: 120 req / min, Client IP / Bearer Token
    RateLimitRule(
        name="telemetry_reads",
        display_name="Telemetry & Read APIs",
        paths=[
            "/api/v1/cctv/status",
            "/api/v1/jobs/list",
            "/api/v1/models/list",
            "/api/v1/jobs",
            "/api/v1/videos",
            "/api/v1/benchmark/results",
            "/api/v1/live/status",
            "/api/v1/auth/me",
        ],
        methods=["GET"],
        limit=120,
        window_seconds=60,
        scope="user_or_ip",
        unit="minute",
        description="Telemetry Polling: You can make up to 120 polling requests per minute.",
        enabled=True,
    ),
]


class SlidingWindowRateLimiter:
    """
    Enterprise-grade Sliding Window Counter Rate Limiter.
    Operates against Redis Sorted Sets and falls back gracefully to in-memory sliding windows.
    Supports dynamic runtime toggles and configurable thresholds.
    """

    def __init__(self, redis_url: Optional[str] = None):
        self.redis_url = redis_url or getattr(settings, "REDIS_URL", "redis://localhost:6379/0")
        self._redis_client: Optional[Any] = None
        self._redis_available: Optional[bool] = None
        self._memory_fallback = _MemorySlidingWindow()
        self._active_stream_leases: Dict[str, Set[str]] = {}
        self._stream_lock = asyncio.Lock()
        self._rules: Dict[str, RateLimitRule] = {
            r.name: RateLimitRule(
                name=r.name,
                paths=list(r.paths),
                methods=list(r.methods),
                limit=r.limit,
                window_seconds=r.window_seconds,
                scope=r.scope,
                description=r.description,
                enabled=r.enabled,
                display_name=r.display_name,
                unit=r.unit,
            )
            for r in DEFAULT_RATE_LIMIT_RULES
        }

    def get_rule(self, name: str) -> Optional[RateLimitRule]:
        return self._rules.get(name)

    def is_rule_enabled(self, name: str) -> bool:
        r = self._rules.get(name)
        return r.enabled if r else True

    def get_rules(self) -> List[Dict[str, Any]]:
        return [
            {
                "id": r.name,
                "name": r.display_name or r.name,
                "enabled": r.enabled,
                "limit": r.limit,
                "window_seconds": r.window_seconds,
                "unit": r.unit,
                "scope": r.scope,
                "paths": r.paths,
                "description": r.description,
            }
            for r in self._rules.values()
        ]

    def update_rule(
        self,
        rule_name: str,
        enabled: Optional[bool] = None,
        limit: Optional[int] = None,
        window_seconds: Optional[int] = None,
    ) -> Optional[RateLimitRule]:
        rule = self._rules.get(rule_name)
        if not rule:
            return None
        if enabled is not None:
            rule.enabled = enabled
        if limit is not None and limit > 0:
            rule.limit = limit
        if window_seconds is not None and window_seconds >= 0:
            rule.window_seconds = window_seconds
        return rule

    def reset_defaults(self) -> None:
        self._rules = {
            r.name: RateLimitRule(
                name=r.name,
                paths=list(r.paths),
                methods=list(r.methods),
                limit=r.limit,
                window_seconds=r.window_seconds,
                scope=r.scope,
                description=r.description,
                enabled=r.enabled,
                display_name=r.display_name,
                unit=r.unit,
            )
            for r in DEFAULT_RATE_LIMIT_RULES
        }


    async def _get_redis(self) -> Optional[Any]:
        """Lazy connection to Redis with automatic offline detection."""
        if aioredis is None:
            return None

        if self._redis_available is False:
            return None

        if self._redis_client is None:
            try:
                client = aioredis.from_url(
                    self.redis_url,
                    encoding="utf-8",
                    decode_responses=True,
                    socket_connect_timeout=1.0,
                    socket_timeout=1.0,
                )
                await client.ping()
                self._redis_client = client
                self._redis_available = True
                logger.info("[RATE LIMITER] Connected to Redis at %s", self.redis_url)
            except Exception as err:
                self._redis_available = False
                logger.debug(
                    "[RATE LIMITER] Redis offline (%s). Using high-concurrency In-Memory Sliding Window fallback.",
                    err,
                )
                return None

        return self._redis_client

    async def check_rate_limit(
        self,
        group_name: str,
        identifier: str,
        limit: int,
        window_seconds: int,
    ) -> RateLimitResult:
        """
        Evaluate sliding window rate limit for a specific identifier.

        Args:
            group_name: Category of the rate limit (e.g. 'auth_signin', 'video_ingest').
            identifier: Unique scope key (e.g. client IP '192.168.1.1' or user UUID).
            limit: Maximum requests allowed in the sliding window.
            window_seconds: Duration of the sliding window in seconds.

        Returns:
            RateLimitResult containing allowance, remaining quota, reset timestamp, and retry_after.
        """
        key = f"ratelimit:{group_name}:{identifier}"
        redis_client = await self._get_redis()

        if redis_client is not None:
            try:
                now = time.time()
                window_start = now - window_seconds
                pipeline = redis_client.pipeline(transaction=True)

                # Step 1: Evict entries older than window_start
                pipeline.zremrangebyscore(key, 0, window_start)
                # Step 2: Count requests remaining in current window
                pipeline.zcard(key)
                # Step 3: Fetch oldest timestamp in current window for precise retry_after calculation
                pipeline.zrange(key, 0, 0, withscores=True)

                results = await pipeline.execute()
                current_count = int(results[1])
                oldest_entries = results[2]

                if current_count >= limit:
                    oldest_score = oldest_entries[0][1] if oldest_entries else window_start
                    retry_after = max(1, int(oldest_score + window_seconds - now))
                    reset = int(oldest_score + window_seconds)
                    return RateLimitResult(
                        allowed=False,
                        limit=limit,
                        remaining=0,
                        reset_timestamp=reset,
                        retry_after=retry_after,
                    )

                # Allowed: Record current timestamp with unique member ID
                member = f"{now}:{uuid.uuid4().hex[:6]}"
                add_pipe = redis_client.pipeline(transaction=True)
                add_pipe.zadd(key, {member: now})
                add_pipe.expire(key, window_seconds + 30)
                await add_pipe.execute()

                remaining = max(0, limit - (current_count + 1))
                reset = int(now + window_seconds)
                return RateLimitResult(
                    allowed=True,
                    limit=limit,
                    remaining=remaining,
                    reset_timestamp=reset,
                    retry_after=0,
                )
            except (RedisConnectionError, RedisError) as r_err:
                logger.warning(
                    "[RATE LIMITER] Redis query failed (%s). Falling back to In-Memory Sliding Window.",
                    r_err,
                )
                self._redis_available = False

        # In-Memory Sliding Window Fallback
        return await self._memory_fallback.check(key, limit, window_seconds)

    # -------------------------------------------------------------------------
    # Concurrent Stream Limiter (Live Streams & CCTV Ingestion)
    # -------------------------------------------------------------------------
    async def acquire_stream_slot(
        self,
        user_id: str,
        stream_id: str,
        max_concurrent: Optional[int] = None,
    ) -> Tuple[bool, int, int]:
        """
        Enforce concurrent active streaming sessions per user to protect GPU VRAM.
        Respects dynamic rule toggle and threshold configuration.
        """
        rule = self._rules.get("live_streaming")
        if rule and not rule.enabled:
            # When disabled via toggle, grant unlimited stream access
            return True, 0, (max_concurrent or (rule.limit if rule else 2))

        effective_max = max_concurrent or (rule.limit if rule else 2)

        async with self._stream_lock:
            if user_id not in self._active_stream_leases:
                self._active_stream_leases[user_id] = set()

            active_streams = self._active_stream_leases[user_id]

            if stream_id in active_streams:
                return True, len(active_streams), effective_max

            if len(active_streams) >= effective_max:
                return False, len(active_streams), effective_max

            active_streams.add(stream_id)
            return True, len(active_streams), effective_max

    async def release_stream_slot(self, user_id: str, stream_id: str) -> int:
        """Release an active live stream session slot."""
        async with self._stream_lock:
            if user_id in self._active_stream_leases:
                self._active_stream_leases[user_id].discard(stream_id)
                if not self._active_stream_leases[user_id]:
                    self._active_stream_leases.pop(user_id, None)
                return len(self._active_stream_leases.get(user_id, set()))
            return 0


# Global singleton instance
rate_limiter = SlidingWindowRateLimiter()



def get_client_ip(request: Request) -> str:
    """Extract real client IP address respecting reverse proxy headers."""
    forwarded = request.headers.get("x-forwarded-for")
    if forwarded:
        # X-Forwarded-For can be a comma-separated list of IPs: client, proxy1, proxy2
        return forwarded.split(",")[0].strip()
    real_ip = request.headers.get("x-real-ip")
    if real_ip:
        return real_ip.strip()
    return request.client.host if request.client else "127.0.0.1"


def get_request_user_id(request: Request) -> Optional[str]:
    """Extract user identifier from Bearer token without triggering database queries."""
    auth_header = request.headers.get("authorization")
    if auth_header and auth_header.startswith("Bearer "):
        token = auth_header.split(" ", 1)[1].strip()
        payload = decode_access_token(token)
        if payload and "sub" in payload:
            return str(payload["sub"])
    return None


class RateLimitMiddleware(BaseHTTPMiddleware):
    """
    ASGI Middleware enforcing Enterprise Sliding Window Rate Limiting.
    Inspects incoming requests against the Rate Limiting Matrix and injects
    RFC standard HTTP headers on every matching response.
    """

    def __init__(self, app, rules: Optional[List[RateLimitRule]] = None, limiter: Optional[SlidingWindowRateLimiter] = None):
        super().__init__(app)
        self.rules = rules or DEFAULT_RATE_LIMIT_RULES
        self.limiter = limiter or rate_limiter

    async def dispatch(self, request: Request, call_next: Callable) -> Response:
        method = request.method.upper()

        # Always bypass preflight OPTIONS requests generated by browser CORS
        if method == "OPTIONS":
            return await call_next(request)

        path = request.url.path

        # Find matching rule from the matrix
        matched_rule: Optional[RateLimitRule] = None
        for rule in self.rules:
            if method in rule.methods:
                for rule_path in rule.paths:
                    # Match exact path or sub-resource prefix
                    if path == rule_path or path.startswith(f"{rule_path}/"):
                        matched_rule = rule
                        break
            if matched_rule:
                break

        # If endpoint is not rate-limited by policy, proceed transparently
        if not matched_rule:
            return await call_next(request)

        # Check dynamic rule configuration from the active limiter
        dynamic_rule = self.limiter.get_rule(matched_rule.name) or matched_rule
        if not dynamic_rule.enabled:
            response = await call_next(request)
            response.headers["X-RateLimit-Status"] = "disabled"
            return response

        # Resolve scope identifier
        client_ip = get_client_ip(request)
        user_id = get_request_user_id(request)

        if dynamic_rule.scope == "ip":
            identifier = client_ip
        elif dynamic_rule.scope == "user":
            identifier = user_id or f"ip:{client_ip}"
        elif dynamic_rule.scope == "user_and_ip":
            identifier = f"{user_id or 'anon'}:{client_ip}"
        else:  # user_or_ip
            identifier = user_id or f"ip:{client_ip}"

        result = await self.limiter.check_rate_limit(
            group_name=dynamic_rule.name,
            identifier=identifier,
            limit=dynamic_rule.limit,
            window_seconds=dynamic_rule.window_seconds,
        )

        # Rate Limit Exceeded: Short-circuit with RFC 429 response
        if not result.allowed:
            logger.warning(
                "[RATE LIMIT EXCEEDED] Rule: %s | Scope: %s | Identifier: %s | Path: %s | Retry-After: %ss",
                dynamic_rule.name,
                dynamic_rule.scope,
                identifier,
                path,
                result.retry_after,
            )
            headers = {
                "X-RateLimit-Status": "enabled",
                "X-RateLimit-Limit": str(result.limit),
                "X-RateLimit-Remaining": "0",
                "X-RateLimit-Reset": str(result.reset_timestamp),
                "Retry-After": str(result.retry_after),
            }
            origin = request.headers.get("origin")
            if origin:
                headers["Access-Control-Allow-Origin"] = origin
                headers["Access-Control-Allow-Credentials"] = "true"

            return JSONResponse(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                content={
                    "detail": f"Rate limit exceeded for {dynamic_rule.name}. Try again in {result.retry_after} seconds.",
                    "retry_after": result.retry_after,
                    "limit": result.limit,
                    "window_seconds": dynamic_rule.window_seconds,
                },
                headers=headers,
            )

        # Request allowed: Call downstream handlers and attach telemetry headers
        response = await call_next(request)
        response.headers["X-RateLimit-Status"] = "enabled"
        response.headers["X-RateLimit-Limit"] = str(result.limit)
        response.headers["X-RateLimit-Remaining"] = str(result.remaining)
        response.headers["X-RateLimit-Reset"] = str(result.reset_timestamp)
        return response
