"""
FastAPI Main Application Entry Point (with Google OAuth 2.0 & MOT Pipeline).
"""

import os
import logging
from contextlib import asynccontextmanager
from pathlib import Path
from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import text

from backend.app.api.auth import router as auth_router
from backend.app.api.benchmark import router as benchmark_router
from backend.app.api.cctv import router as cctv_router
from backend.app.api.demo import router as demo_router
from backend.app.api.health import router as health_router
from backend.app.api.jobs import router as jobs_router
from backend.app.api.live import router as live_router
from backend.app.api.system import router as system_router
from backend.app.api.video import router as video_router
from backend.app.core.cache import cache_manager
from backend.app.core.config import settings
from backend.app.core.rate_limit import RateLimitMiddleware, rate_limiter
from backend.app.db import database
from backend.app.db.database import Base
from backend.app.services.demo_seed import ensure_demo_records_seeded
from backend.app.services.job_service import recover_orphaned_jobs
import backend.app.models as _models  # noqa: F401

logger = logging.getLogger("uvicorn")


async def _ensure_user_schema_columns(conn) -> None:
    """Safely add `token_version` and `preferences` columns to existing `users` table if missing."""
    url_str = str(conn.engine.url)
    if "sqlite" in url_str:
        res = await conn.execute(text("PRAGMA table_info(users)"))
        cols = {row[1] for row in res.fetchall()}
        if "token_version" not in cols:
            await conn.execute(
                text("ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1")
            )
        if "preferences" not in cols:
            await conn.execute(
                text("ALTER TABLE users ADD COLUMN preferences JSON")
            )
    else:
        await conn.execute(
            text(
                "ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 1"
            )
        )
        await conn.execute(
            text(
                "ALTER TABLE users ADD COLUMN IF NOT EXISTS preferences JSON"
            )
        )


@asynccontextmanager
async def lifespan(app: FastAPI):
    try:
        async with database.engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
            await _ensure_user_schema_columns(conn)
    except Exception as exc:
        url_str = str(database.engine.url)
        if "postgresql" in url_str or "asyncpg" in url_str:
            logger.warning(
                f"[DB WARNING] Could not connect to PostgreSQL ({exc}). "
                "Falling back to local SQLite database (sqlite+aiosqlite:///./mot_db.db)..."
            )
            fallback_url = "sqlite+aiosqlite:///./mot_db.db"
            database.engine, database.AsyncSessionLocal = database.get_engine_and_sessionmaker(fallback_url)
            async with database.engine.begin() as conn:
                await conn.run_sync(Base.metadata.create_all)
                await _ensure_user_schema_columns(conn)
        else:
            raise exc

    # Tracking jobs run in a worker process that does not survive a restart, so
    # anything still marked as queued or processing can never finish. Fail it
    # explicitly instead of leaving the operator with a frozen progress bar.
    try:
        orphaned = await recover_orphaned_jobs()
        if orphaned:
            logger.warning(
                "[JOB RECOVERY] Marked %s orphaned job(s) as FAILED after startup.",
                orphaned,
            )
    except Exception as exc:
        logger.warning("[JOB RECOVERY] Could not reconcile orphaned jobs: %s", exc)

    try:
        async with database.AsyncSessionLocal() as seed_session:
            await ensure_demo_records_seeded(seed_session)
    except Exception as exc:
        logger.warning("[DEMO SEED] Could not seed public demo records: %s", exc)

    # Start Redis Pub/Sub cache invalidation listener for cross-pod synchronization
    try:
        await cache_manager.start_pubsub_listener()
    except Exception as exc:
        logger.debug("[CACHE LIFESPAN] Could not start pubsub listener: %s", exc)

    yield

    # Clean shutdown of cache background listeners
    try:
        await cache_manager.stop_pubsub_listener()
    except Exception:
        pass


app = FastAPI(
    title=settings.PROJECT_NAME,
    openapi_url=f"{settings.API_V1_STR}/openapi.json",
    docs_url=f"{settings.API_V1_STR}/docs",
    redoc_url=f"{settings.API_V1_STR}/redoc",
    lifespan=lifespan,
)

# Set up Enterprise Rate Limiting & Abuse Prevention Middleware
app.add_middleware(RateLimitMiddleware, limiter=rate_limiter)

_DEFAULT_CORS_ORIGINS = [
    "http://localhost:5173",
    "http://127.0.0.1:5173",
    "http://localhost:3000",
    "http://127.0.0.1:3000",
]
_configured_cors_origins = list(
    dict.fromkeys([*_DEFAULT_CORS_ORIGINS, *(settings.BACKEND_CORS_ORIGINS or [])])
)

# Set up CORS middleware (outermost wrapper)
app.add_middleware(
    CORSMiddleware,
    allow_origins=_configured_cors_origins,
    allow_origin_regex=r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Ensure local upload directory exists; all video streaming goes through authenticated API routes
os.makedirs(settings.UPLOAD_DIR, exist_ok=True)

# Include Routers
app.include_router(health_router, prefix=settings.API_V1_STR)
app.include_router(auth_router, prefix=settings.API_V1_STR)
app.include_router(demo_router, prefix=settings.API_V1_STR)
app.include_router(video_router, prefix=settings.API_V1_STR)
app.include_router(jobs_router, prefix=settings.API_V1_STR)
app.include_router(benchmark_router, prefix=settings.API_V1_STR)
app.include_router(live_router, prefix=settings.API_V1_STR)
app.include_router(cctv_router, prefix=settings.API_V1_STR)
app.include_router(system_router, prefix=settings.API_V1_STR)



_FRONTEND_DIST_DIR = Path(__file__).resolve().parents[2] / "frontend" / "dist"
_FRONTEND_INDEX_FILE = _FRONTEND_DIST_DIR / "index.html"

if _FRONTEND_DIST_DIR.is_dir() and _FRONTEND_INDEX_FILE.is_file():
    _frontend_assets_dir = _FRONTEND_DIST_DIR / "assets"
    if _frontend_assets_dir.is_dir():
        app.mount(
            "/assets",
            StaticFiles(directory=str(_frontend_assets_dir)),
            name="frontend-assets",
        )

    @app.get("/")
    async def root():
        return FileResponse(str(_FRONTEND_INDEX_FILE))

    @app.get("/{full_path:path}", include_in_schema=False)
    async def spa_fallback(full_path: str):
        if full_path.startswith("api/") or full_path == "api" or full_path.startswith("uploads/"):
            raise HTTPException(status_code=404, detail="Not Found")

        dist_root = _FRONTEND_DIST_DIR.resolve()
        candidate = (dist_root / full_path).resolve()
        if candidate != dist_root and dist_root in candidate.parents and candidate.is_file():
            return FileResponse(str(candidate))

        return FileResponse(str(_FRONTEND_INDEX_FILE))
else:
    @app.get("/")
    async def root():
        return {
            "message": "Multi-Object Tracking System API",
            "docs": f"{settings.API_V1_STR}/docs",
            "health": f"{settings.API_V1_STR}/health",
        }
