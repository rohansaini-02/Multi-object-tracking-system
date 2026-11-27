"""
Unit and Integration Tests for CCTV & IP Camera Live Tracking Service.
"""

import time
import pytest
from starlette.testclient import TestClient

from backend.app.api.deps import get_current_user
from backend.app.main import app
from backend.app.models.user import User
from backend.app.services.cctv_service import (
    sanitize_stream_url,
    cctv_session_manager,
)


def _mock_user() -> User:
    return User(id="test-cctv-user", email="cctv@example.com", is_active=True)


def test_sanitize_stream_url_safety():
    """Verify SSRF protection, credential masking, and protocol validation."""
    # 1. Valid RTSP with credentials: password must be masked for display
    raw_url = "rtsp://admin:supersecret123@192.168.1.100:554/h264"
    clean_url, masked_url = sanitize_stream_url(raw_url)
    assert clean_url == raw_url
    assert "supersecret123" not in masked_url
    assert "admin:***@192.168.1.100" in masked_url

    # 2. Sample mode
    clean_sample, masked_sample = sanitize_stream_url("sample")
    assert clean_sample == "sample"
    assert "Sample" in masked_sample or "Simulation" in masked_sample

    # 3. Disallowed scheme
    with pytest.raises(ValueError, match="Unsupported stream protocol"):
        sanitize_stream_url("ftp://192.168.1.50/stream")

    # 4. Prohibited cloud metadata IP (SSRF guard)
    with pytest.raises(ValueError, match="Target host is prohibited"):
        sanitize_stream_url("http://169.254.169.254/latest/meta-data")


def test_cctv_endpoints_require_authentication():
    """Verify CCTV REST and MJPEG stream endpoints reject unauthenticated callers."""
    client = TestClient(app)
    assert client.post("/api/v1/cctv/test-connection", json={"stream_url": "sample"}).status_code == 401
    assert client.post(
        "/api/v1/cctv/start",
        json={"camera_id": "unauth_cam", "name": "Cam", "stream_url": "sample"},
    ).status_code == 401
    assert client.get("/api/v1/cctv/status").status_code == 401
    assert client.get("/api/v1/cctv/stream/sample").status_code == 401


def test_cctv_test_connection_endpoint():
    """Verify POST /api/v1/cctv/test-connection probes sample stream when authenticated."""
    app.dependency_overrides[get_current_user] = _mock_user
    try:
        client = TestClient(app)
        resp = client.post("/api/v1/cctv/test-connection", json={"stream_url": "sample"})
        assert resp.status_code == 200
        data = resp.json()
        assert data["reachable"] is True
        assert data["width"] > 0
        assert data["height"] > 0
        assert data["fps"] > 0
    finally:
        app.dependency_overrides.pop(get_current_user, None)


def test_cctv_worker_start_stream_and_stop_lifecycle():
    """Verify starting, reading frames, and stopping a CCTV tracking worker."""
    app.dependency_overrides[get_current_user] = _mock_user
    cam_id = "test_cam_eval"
    try:
        client = TestClient(app)

        # Start camera worker
        start_resp = client.post(
            "/api/v1/cctv/start",
            json={
                "camera_id": cam_id,
                "name": "Evaluation Camera",
                "stream_url": "sample",
                "confidence_threshold": 0.40,
            },
        )
        assert start_resp.status_code == 200
        assert start_resp.json()["status"] == "started"

        # Allow worker to initialize and process at least 1 frame (handles cold-start CPU load)
        worker = cctv_session_manager.get_worker(cam_id)
        assert worker is not None

        jpeg = None
        deadline = time.time() + 12.0
        while time.time() < deadline:
            jpeg = worker.get_latest_jpeg(timeout=0.5)
            if jpeg is not None:
                break
        assert jpeg is not None
        assert len(jpeg) > 100
        assert jpeg[:2] == b"\xff\xd8"  # Valid JPEG signature

        # Check status endpoint
        status_resp = client.get(f"/api/v1/cctv/status/{cam_id}")
        assert status_resp.status_code == 200
        stat_data = status_resp.json()
        assert stat_data["camera_id"] == cam_id
        assert stat_data["status"] == "ONLINE"
        assert "active_tracks_count" in stat_data
        assert "total_unique_tracked" in stat_data

        # Stop camera worker
        stop_resp = client.post(f"/api/v1/cctv/stop/{cam_id}")
        assert stop_resp.status_code == 200
    finally:
        cctv_session_manager.stop_camera(cam_id)
        app.dependency_overrides.pop(get_current_user, None)
    assert stop_resp.json()["stopped"] is True
    assert cctv_session_manager.get_worker(cam_id) is None
