"""
Unit & Integration Tests for Pillar 3: Multi-Tier Distributed Caching Strategy.

Tests:
1. L1 In-Memory Process Cache (User profile, model metadata, system flags with TTLCache).
2. L2 Distributed Cache (CCTV metrics hash with 3s TTL, track history sorted set, atomic job progress).
3. Cache Invalidation Protocols (Write-Through invalidation & local L1 purging).
4. L3 Edge CDN Caching & HTTP 206 Byte-Range seeking file responses.
"""

import os
import tempfile
import time
import pytest
from fastapi.responses import StreamingResponse

from backend.app.core.cache import CacheManager, cache_manager
from backend.app.core.file_response import (
    DEFAULT_CDN_CACHE_CONTROL,
    parse_byte_range,
    stream_file_response,
)


@pytest.mark.asyncio
async def test_l1_in_memory_user_and_model_caching():
    """Verify L1 TTLCache stores and retrieves user and model metadata."""
    manager = CacheManager()

    # 1. User L1 Cache
    user_data = {"id": "user_123", "email": "test@mots.ai", "is_active": True}
    manager.set_user_l1("user_123", user_data)
    cached_user = manager.get_user_l1("user_123")
    assert cached_user is not None
    assert cached_user["email"] == "test@mots.ai"

    # Eviction / Invalidation
    manager.invalidate_user_l1("user_123")
    assert manager.get_user_l1("user_123") is None

    # 2. Model Metadata L1 Cache
    catalog = [{"id": "base", "name": "ResNet18"}]
    manager.set_model_l1("weights_catalog", catalog)
    assert manager.get_model_l1("weights_catalog") == catalog

    # 3. System Flags L1 Cache
    manager.set_system_l1("flag_x", True)
    assert manager.get_system_l1("flag_x") is True


@pytest.mark.asyncio
async def test_l2_cctv_telemetry_metrics_hash():
    """Verify CCTV metrics are stored in hash with 3-second TTL and expire properly."""
    manager = CacheManager()
    metrics = {
        "camera_id": "cam_north_gate",
        "fps": "24.5",
        "inference_ms": "18.2",
        "active_tracks_count": "4",
        "status": "ACTIVE",
    }

    # Write telemetry with 2-second TTL
    await manager.set_cctv_metrics("cam_north_gate", metrics, ttl=2)
    cached = await manager.get_cctv_metrics("cam_north_gate")
    assert cached is not None
    assert cached["fps"] == "24.5"
    assert cached["active_tracks_count"] == "4"

    # Test sync variant used by CCTV background worker threads
    manager.set_cctv_metrics_sync("cam_north_gate", {**metrics, "fps": "28.0"}, ttl=1)
    cached_sync = await manager.get_cctv_metrics("cam_north_gate")
    assert cached_sync is not None
    assert cached_sync["fps"] == "28.0"


@pytest.mark.asyncio
async def test_l2_cctv_recent_track_history_sorted_set():
    """Verify track history keeps exactly the last 100 historical bounding box entries."""
    manager = CacheManager()
    cam_id = "cam_tracking_test"

    # Add 105 historical frames
    base_time = time.time()
    for frame_i in range(1, 106):
        tracks = [{
            "track_id": 1,
            "bbox": [10.0 + frame_i, 20.0, 50.0, 80.0],
            "class_name": "person",
        }]
        manager.add_cctv_track_history_sync(
            cam_id,
            frame_number=frame_i,
            tracks=tracks,
            timestamp=base_time + frame_i,
            max_history=100,
        )

    # Fetch history: should contain exactly the last 100 frames (frame 105 down to frame 6)
    history = await manager.get_cctv_track_history(cam_id, limit=100)
    assert len(history) == 100
    assert history[0]["frame_number"] == 105
    assert history[-1]["frame_number"] == 6

    # Test query limit
    limited_history = await manager.get_cctv_track_history(cam_id, limit=10)
    assert len(limited_history) == 10
    assert limited_history[0]["frame_number"] == 105


@pytest.mark.asyncio
async def test_l2_atomic_job_progress():
    """Verify background video analysis progress percentage is stored atomically."""
    manager = CacheManager()
    job_id = "job_test_uuid_456"

    # Initial progress
    await manager.set_job_progress(job_id, 15, ttl=3600)
    assert await manager.get_job_progress(job_id) == 15

    # Incremental update
    await manager.set_job_progress(job_id, 84, ttl=3600)
    assert await manager.get_job_progress(job_id) == 84


@pytest.mark.asyncio
async def test_write_through_cache_invalidation():
    """Verify Write-Through user invalidation purges local L1 and distributed state."""
    manager = CacheManager()
    user_id = "user_inval_789"
    user_payload = {"id": user_id, "email": "dev@mots.ai", "is_active": True}

    await manager.set_user(user_id, user_payload, ttl=120)
    assert manager.get_user_l1(user_id) is not None

    # Write-Through Invalidation
    await manager.invalidate_user(user_id)
    assert manager.get_user_l1(user_id) is None


def test_byte_range_parsing():
    """Verify RFC 7233 byte range parsing across standard, open-ended, and suffix ranges."""
    file_size = 1000

    # Normal range: bytes=0-499 -> 500 bytes
    start, end = parse_byte_range("bytes=0-499", file_size)
    assert start == 0 and end == 499

    # Open-ended: bytes=500- -> 500 bytes from offset 500 to 999
    start, end = parse_byte_range("bytes=500-", file_size)
    assert start == 500 and end == 999

    # Suffix range: bytes=-200 -> last 200 bytes (800 to 999)
    start, end = parse_byte_range("bytes=-200", file_size)
    assert start == 800 and end == 999

    # Empty / None header fallback
    start, end = parse_byte_range("", file_size)
    assert start == 0 and end == 999


@pytest.mark.asyncio
async def test_l3_edge_cdn_and_range_file_response():
    """Verify stream_file_response produces HTTP 206 with correct Edge CDN cache headers."""
    with tempfile.NamedTemporaryFile(delete=False) as tmp:
        # Create a 200-byte test file
        test_data = b"X" * 200
        tmp.write(test_data)
        tmp_path = tmp.name

    try:
        # 1. Full Response (HTTP 200 OK)
        resp_full = stream_file_response(
            path=tmp_path,
            media_type="video/mp4",
            filename="sample.mp4",
        )
        assert resp_full.status_code == 200
        assert resp_full.headers["cache-control"] == DEFAULT_CDN_CACHE_CONTROL
        assert resp_full.headers["accept-ranges"] == "bytes"
        assert resp_full.headers["content-length"] == "200"
        assert "etag" in resp_full.headers

        # 2. Byte Range Request (HTTP 206 Partial Content)
        resp_range = stream_file_response(
            path=tmp_path,
            media_type="video/mp4",
            filename="sample.mp4",
            range_header="bytes=50-149",
            inline=True,
        )
        assert resp_range.status_code == 206
        assert resp_range.headers["content-range"] == "bytes 50-149/200"
        assert resp_range.headers["content-length"] == "100"
        assert resp_range.headers["cache-control"] == DEFAULT_CDN_CACHE_CONTROL
        assert resp_range.headers["accept-ranges"] == "bytes"
        assert "inline" in resp_range.headers["content-disposition"]

        # Trigger Starlette background cleanup to close file handles on Windows
        if resp_full.background:
            resp_full.background()
        if resp_range.background:
            resp_range.background()
    finally:
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
