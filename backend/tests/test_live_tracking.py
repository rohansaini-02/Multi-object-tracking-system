"""
Unit and Integration Tests for Real-Time Live Tracking Service & WebSocket API.
"""

import asyncio
import struct
import time
import pytest
import numpy as np
import cv2
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from backend.app.api.deps import get_current_user
from backend.app.core.security import create_access_token
from backend.app.main import app
from backend.app.models.user import User
from backend.app.services.live_tracking_service import (
    LatestFrameBuffer,
    LiveSessionManager,
    LiveModelManager,
    HEADER_STRUCT_FORMAT,
    HEADER_SIZE_BYTES,
    JPEG_START_OF_IMAGE,
)


@pytest.mark.asyncio
async def test_latest_frame_buffer_single_frame():
    """Verify single frame push and retrieval."""
    buffer = LatestFrameBuffer()
    dummy_jpeg = b"\xff\xd8\xff\xe0dummy_jpeg_data"

    buffer.push(frame_id=1, client_timestamp_ms=1000, jpeg_bytes=dummy_jpeg)
    assert buffer.total_received == 1
    assert buffer.dropped_frames == 0

    packet = await buffer.get_latest(timeout=0.1)
    assert packet is not None
    assert packet.frame_id == 1
    assert packet.client_timestamp_ms == 1000
    assert packet.jpeg_bytes == dummy_jpeg
    assert buffer.total_processed == 1

    # Buffer should now be empty
    empty_packet = await buffer.get_latest(timeout=0.05)
    assert empty_packet is None


@pytest.mark.asyncio
async def test_latest_frame_buffer_latest_wins_drop_behavior():
    """
    Verify that when multiple frames arrive while processor is busy,
    all intermediate frames are dropped and only the newest frame is retrieved.
    """
    buffer = LatestFrameBuffer()

    # Simulate fast incoming frames (e.g. 5 frames) before processor consumes
    for i in range(1, 6):
        buffer.push(
            frame_id=i,
            client_timestamp_ms=1000 + i * 33,
            jpeg_bytes=f"frame_{i}".encode("utf-8"),
        )

    assert buffer.total_received == 5
    assert buffer.dropped_frames == 4  # Frames 1, 2, 3, 4 dropped

    # Consumer retrieves the latest
    latest_packet = await buffer.get_latest(timeout=0.1)
    assert latest_packet is not None
    assert latest_packet.frame_id == 5
    assert latest_packet.jpeg_bytes == b"frame_5"
    assert buffer.total_processed == 1


def test_binary_header_protocol_packing_and_validation():
    """Verify big-endian 16-byte header packing and unpacking."""
    frame_id = 1042
    client_timestamp_ms = 1732057200123
    dummy_payload = b"\xff\xd8\xff\xe0" + b"X" * 100
    payload_len = len(dummy_payload)

    # Pack with big-endian "!IQI"
    header = struct.pack(HEADER_STRUCT_FORMAT, frame_id, client_timestamp_ms, payload_len)
    assert len(header) == HEADER_SIZE_BYTES  # Exactly 16 bytes

    full_message = header + dummy_payload

    # Unpack header
    unpacked_fid, unpacked_ts, unpacked_len = struct.unpack(
        HEADER_STRUCT_FORMAT, full_message[:HEADER_SIZE_BYTES]
    )
    assert unpacked_fid == frame_id
    assert unpacked_ts == client_timestamp_ms
    assert unpacked_len == payload_len
    assert full_message[HEADER_SIZE_BYTES : HEADER_SIZE_BYTES + 2] == JPEG_START_OF_IMAGE


@pytest.mark.asyncio
async def test_session_manager_concurrency_limit():
    """Verify maximum concurrent live session enforcement."""
    mgr = LiveSessionManager(max_concurrent_sessions=2)
    s1 = await mgr.create_session("sess_1")
    s2 = await mgr.create_session("sess_2")
    assert mgr.active_count == 2

    # Attempting to exceed max sessions should raise ConnectionRefusedError
    with pytest.raises(ConnectionRefusedError):
        await mgr.create_session("sess_3")

    # Removing a session allows new connection
    await mgr.remove_session("sess_1")
    assert mgr.active_count == 1
    s3 = await mgr.create_session("sess_3")
    assert mgr.active_count == 2

    await mgr.remove_session("sess_2")
    await mgr.remove_session("sess_3")
    assert mgr.active_count == 0


def test_live_endpoints_require_authentication():
    """Verify GET /live/status and WS /live/ws reject unauthenticated clients."""
    client = TestClient(app)
    assert client.get("/api/v1/live/status").status_code == 401

    with pytest.raises(WebSocketDisconnect) as exc_info:
        with client.websocket_connect("/api/v1/live/ws"):
            pass
    assert exc_info.value.code == 1008


def test_live_status_rest_endpoint():
    """Verify GET /api/v1/live/status returns 200 and device info when authenticated."""
    app.dependency_overrides[get_current_user] = lambda: User(
        id="test-live-user", email="live@example.com", is_active=True
    )
    try:
        client = TestClient(app)
        response = client.get("/api/v1/live/status")
        assert response.status_code == 200
        data = response.json()
        assert data["status"] == "online"
        assert "active_sessions" in data
        assert "device" in data
        assert data["max_concurrent_sessions"] >= 1
    finally:
        app.dependency_overrides.pop(get_current_user, None)


def test_live_websocket_connection_and_tracking_roundtrip():
    """Verify live tracking WebSocket binary send and JSON track receive with JWT token."""
    # Create a small valid test JPEG frame (64x64 solid image)
    img = np.zeros((64, 64, 3), dtype=np.uint8)
    _, encoded = cv2.imencode(".jpg", img)
    jpeg_bytes = encoded.tobytes()

    frame_id = 1
    timestamp_ms = int(time.time() * 1000)
    header = struct.pack(HEADER_STRUCT_FORMAT, frame_id, timestamp_ms, len(jpeg_bytes))
    binary_payload = header + jpeg_bytes

    token = create_access_token("test-live-ws-user")
    client = TestClient(app)
    with client.websocket_connect(f"/api/v1/live/ws?token={token}") as ws:
        # Send binary frame
        ws.send_bytes(binary_payload)

        # Receive tracking response JSON
        resp = ws.receive_json()
        assert resp["frame_id"] == frame_id
        assert resp["client_timestamp_ms"] == timestamp_ms
        assert "inference_ms" in resp
        assert "dropped_frames" in resp
        assert "tracks" in resp
        assert isinstance(resp["tracks"], list)
