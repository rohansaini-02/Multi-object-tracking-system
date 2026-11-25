"""
Cloud Storage Usage Monitoring & 9 GB Free-Tier Alert Service.

Queries active storage usage (Cloudflare R2 bucket or local disk fallback),
caches the summary briefly to minimize R2 Class A list operations, and
automatically dispatches an email reminder (with a 24-hour cooldown) when
usage reaches `STORAGE_WARNING_THRESHOLD_GB` (default: 9.0 GB).
"""

import asyncio
import logging
import time
from typing import Any, Dict

from backend.app.core.cache import cache_manager
from backend.app.core.config import settings
from backend.app.core.storage import get_storage_backend
from backend.app.services.email_service import EmailService

logger = logging.getLogger(__name__)

_USAGE_CACHE_KEY = "storage:usage:summary"
_USAGE_CACHE_TTL_SECONDS = 300  # 5 minutes
_ALERT_COOLDOWN_SECONDS = 60 * 60 * 24  # 24 hours
_last_alert_sent_ts: float = 0.0


def build_storage_warning_message(used_gb: float) -> str:
    """Return the exact user-facing storage limit warning message."""
    return (
        f"Your cloud storage is almost reaching its free-tier limit. "
        f"You are currently using {used_gb:.2f} GB. "
        f"Please consider managing your storage or upgrading your plan."
    )


async def get_storage_usage_report(force_refresh: bool = False) -> Dict[str, Any]:
    """
    Compute or return cached storage usage metrics for the active storage backend.
    """
    if not force_refresh:
        cached = cache_manager.get_system_l1(_USAGE_CACHE_KEY)
        if isinstance(cached, dict) and (time.time() - cached.get("_ts", 0)) < _USAGE_CACHE_TTL_SECONDS:
            return {k: v for k, v in cached.items() if k != "_ts"}

    storage = get_storage_backend()
    try:
        raw = await asyncio.to_thread(storage.get_bucket_usage)
    except Exception as exc:
        logger.warning("Failed to inspect storage usage: %s", exc)
        raw = {"used_bytes": 0, "object_count": 0}

    used_bytes = int(raw.get("used_bytes", 0))
    object_count = int(raw.get("object_count", 0))
    used_gb = round(used_bytes / (1024 ** 3), 3)
    limit_gb = float(settings.STORAGE_FREE_TIER_LIMIT_GB or 10.0)
    threshold_gb = float(settings.STORAGE_WARNING_THRESHOLD_GB or 9.0)
    percent_used = min(100.0, round((used_gb / limit_gb) * 100.0, 1)) if limit_gb > 0 else 0.0
    is_warning = used_gb >= threshold_gb

    report: Dict[str, Any] = {
        "backend": "cloudflare_r2" if storage.is_cloud else "local",
        "bucket": settings.S3_BUCKET_NAME if storage.is_cloud else settings.UPLOAD_DIR,
        "used_bytes": used_bytes,
        "used_gb": used_gb,
        "limit_gb": limit_gb,
        "warning_threshold_gb": threshold_gb,
        "percent_used": percent_used,
        "object_count": object_count,
        "is_warning": is_warning,
        "warning_message": build_storage_warning_message(used_gb) if is_warning else None,
    }

    cache_manager.set_system_l1(_USAGE_CACHE_KEY, {**report, "_ts": time.time()})
    return report


async def check_and_alert_storage_usage(force_refresh: bool = False) -> Dict[str, Any]:
    """
    Refresh storage usage and dispatch an email reminder if usage >= 9.0 GB
    and the 24-hour alert cooldown has elapsed.
    """
    global _last_alert_sent_ts

    report = await get_storage_usage_report(force_refresh=force_refresh)
    if not report.get("is_warning"):
        return report

    recipient = (settings.STORAGE_ALERT_EMAIL or "").strip()
    if not recipient:
        return report

    now = time.time()
    if (now - _last_alert_sent_ts) < _ALERT_COOLDOWN_SECONDS:
        return report

    # Also check Redis cooldown across multiple API instances if available
    redis_client = getattr(cache_manager, "redis", None)
    cooldown_key = "mots:storage:alert:cooldown"
    if redis_client is not None:
        try:
            already_sent = await redis_client.get(cooldown_key)
            if already_sent:
                return report
            await redis_client.setex(cooldown_key, _ALERT_COOLDOWN_SECONDS, "1")
        except Exception:
            pass

    _last_alert_sent_ts = now
    email_service = EmailService()
    await email_service.send_storage_limit_warning_email(
        to_email=recipient,
        used_gb=report["used_gb"],
        limit_gb=report["limit_gb"],
        object_count=report["object_count"],
    )
    return report
