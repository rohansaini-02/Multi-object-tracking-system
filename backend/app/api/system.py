"""
System Configuration & Rate Limiting Management Router (Backend API Tier).

Exposes endpoints for querying rate limiting configurations, monitoring active thresholds,
and dynamically toggling or reconfiguring rate limits per endpoint group without server restarts.
"""

from typing import Any, Dict, List, Optional
from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, Field

from backend.app.api.deps import get_current_user
from backend.app.core.cache import cache_manager
from backend.app.core.rate_limit import rate_limiter
from backend.app.models.user import User
from backend.app.services.storage_monitor_service import get_storage_usage_report

router = APIRouter(prefix="/system", tags=["System & Rate Limiting"])


@router.get("/storage-usage")
async def get_storage_usage(
    refresh: bool = Query(False, description="Bypass 5-minute cache and recount bucket objects"),
    current_user: User = Depends(get_current_user),
) -> Dict[str, Any]:
    """
    Return active cloud/local storage consumption and 9 GB free-tier warning status.
    """
    return await get_storage_usage_report(force_refresh=refresh)


class RateLimitRuleUpdate(BaseModel):
    rule_id: str = Field(..., description="Target rule identifier, e.g. 'auth_signin', 'password_management'")
    enabled: Optional[bool] = Field(None, description="Toggle whether rate limiting is active for this rule")
    limit: Optional[int] = Field(None, ge=1, description="Custom maximum request limit")
    window_seconds: Optional[int] = Field(None, ge=0, description="Custom sliding window duration in seconds")


@router.get("/rate-limits")
async def get_rate_limits(
    current_user: User = Depends(get_current_user),
) -> Dict[str, Any]:
    """
    Retrieve all defined rate limit rules, current toggle states, thresholds, and descriptions.
    Cached in L1 process memory (TTL: 30s) for rapid health and dashboard polling.
    """
    cached = cache_manager.get_system_l1("rate_limits")
    if cached is not None:
        return cached

    payload = {
        "status": "ok",
        "rules": rate_limiter.get_rules(),
    }
    cache_manager.set_system_l1("rate_limits", payload)
    return payload


@router.post("/rate-limits/toggle")
async def toggle_rate_limit(
    payload: RateLimitRuleUpdate,
    current_user: User = Depends(get_current_user),
) -> Dict[str, Any]:
    """
    Attempt to reconfigure a rate limiting rule. Rate limiting is mandatory and cannot be disabled.
    """
    if payload.enabled is False:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Rate limiting is a mandatory enterprise security policy and cannot be disabled.",
        )
    rule = rate_limiter.update_rule(
        rule_name=payload.rule_id,
        enabled=True,
        limit=payload.limit,
        window_seconds=payload.window_seconds,
    )
    if not rule:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Rate limiting rule '{payload.rule_id}' not found.",
        )
    # Invalidate system configuration cache
    cache_manager.set_system_l1("rate_limits", None)
    return {
        "status": "ok",
        "message": f"Rate limit rule '{payload.rule_id}' updated successfully.",
        "rule": {
            "id": rule.name,
            "name": rule.display_name or rule.name,
            "enabled": True,
            "limit": rule.limit,
            "window_seconds": rule.window_seconds,
            "unit": rule.unit,
            "scope": rule.scope,
            "description": rule.description,
        },
    }


@router.post("/rate-limits/reset")
async def reset_rate_limits(
    current_user: User = Depends(get_current_user),
) -> Dict[str, Any]:
    """
    Reset all rate limiting rules and thresholds back to default enterprise standards.
    """
    rate_limiter.reset_defaults()
    cache_manager.set_system_l1("rate_limits", None)
    return {
        "status": "ok",
        "message": "All rate limits reset to factory defaults.",
        "rules": rate_limiter.get_rules(),
    }
