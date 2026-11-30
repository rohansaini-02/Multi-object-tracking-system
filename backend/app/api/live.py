"""
FastAPI WebSocket Router for Real-Time Live Multi-Object Tracking.
Endpoint: /api/v1/live/ws
"""

import asyncio
import logging
import struct
import uuid
from fastapi import APIRouter, Depends, WebSocket, WebSocketDisconnect, status

from backend.app.api.deps import get_current_user
from backend.app.core.rate_limit import rate_limiter
from backend.app.core.security import decode_access_token
from backend.app.models.user import User
from backend.app.services.live_tracking_service import (
    HEADER_STRUCT_FORMAT,
    HEADER_SIZE_BYTES,
    MAX_FRAME_PAYLOAD_SIZE,
    JPEG_START_OF_IMAGE,
    live_session_manager,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/live", tags=["Live Tracking"])


@router.get("/status")
async def get_live_status(current_user: User = Depends(get_current_user)):
    """Returns current live tracking session status and capacity."""
    mgr = live_session_manager
    model_mgr = mgr.get_model_manager()
    return {
        "status": "online",
        "active_sessions": mgr.active_count,
        "max_concurrent_sessions": mgr.max_concurrent_sessions,
        "device": model_mgr.device,
    }


@router.websocket("/ws")
async def live_tracking_websocket(websocket: WebSocket):
    """
    WebSocket endpoint for live webcam multi-object tracking.
    Requires a valid JWT bearer token via `?token=...` query parameter or Authorization header.
    Enforces concurrency lease limits (Max 2 for Free tier, Max 10 for Pro).
    """
    session_id = str(uuid.uuid4())

    # Resolve and enforce JWT authentication
    token = websocket.query_params.get("token")
    if not token:
        auth_header = websocket.headers.get("authorization", "")
        if auth_header.lower().startswith("bearer "):
            token = auth_header[7:].strip()

    payload = decode_access_token(token) if token else None
    if not payload or not payload.get("sub"):
        logger.warning("[LiveWS] Rejected unauthenticated WebSocket connection.")
        await websocket.accept()
        await websocket.close(
            code=status.WS_1008_POLICY_VIOLATION,
            reason="Authentication required. Please sign in again.",
        )
        return

    user_id = str(payload["sub"])

    # Enforce concurrent active stream limit per user
    acquired, active, max_c = await rate_limiter.acquire_stream_slot(
        user_id=user_id,
        stream_id=session_id,
        max_concurrent=2,
    )
    if not acquired:
        logger.warning(f"[LiveWS] Rejected connection: concurrent stream limit exceeded ({active}/{max_c})")
        await websocket.accept()
        await websocket.close(
            code=status.WS_1008_POLICY_VIOLATION,
            reason=f"Concurrent stream limit exceeded ({active}/{max_c} active).",
        )
        return

    await websocket.accept()

    try:
        session = await live_session_manager.create_session(session_id)
    except ConnectionRefusedError as err:
        logger.warning(f"[LiveWS] Rejected connection: {err}")
        await rate_limiter.release_stream_slot(user_id, session_id)
        await websocket.close(code=status.WS_1013_TRY_AGAIN_LATER, reason=str(err))
        return

    logger.info(f"[LiveWS] Accepted live tracking session: {session_id}")

    async def frame_receiver_loop():
        """Reads incoming binary frames and pushes them to the session's latest-frame buffer."""
        try:
            while session.is_active:
                data = await websocket.receive_bytes()
                
                # 1. Validate payload length
                total_len = len(data)
                if total_len < HEADER_SIZE_BYTES:
                    logger.warning("[LiveWS] Discarded undersized frame (< 16 bytes)")
                    continue

                # 2. Unpack header
                frame_id, client_timestamp_ms, payload_len = struct.unpack(
                    HEADER_STRUCT_FORMAT, data[:HEADER_SIZE_BYTES]
                )

                # 3. Validate payload bounds
                if payload_len > MAX_FRAME_PAYLOAD_SIZE:
                    logger.warning(f"[LiveWS] Frame {frame_id} exceeds max payload limit ({payload_len} bytes)")
                    continue

                jpeg_bytes = data[HEADER_SIZE_BYTES : HEADER_SIZE_BYTES + payload_len]
                if len(jpeg_bytes) < 2 or jpeg_bytes[:2] != JPEG_START_OF_IMAGE:
                    logger.warning(f"[LiveWS] Frame {frame_id} invalid JPEG signature")
                    continue

                # 4. Push to latest-frame-wins buffer (drops stale unconsumed frame)
                session.buffer.push(frame_id, client_timestamp_ms, jpeg_bytes)

        except (WebSocketDisconnect, asyncio.CancelledError):
            pass
        except Exception as exc:
            logger.error(f"[LiveWS] Frame receiver error: {exc}")

    async def inference_sender_loop():
        """Pulls latest available frame, performs tracking, and sends JSON response."""
        try:
            while session.is_active:
                result = await session.process_latest_frame()
                if result is not None:
                    await websocket.send_json(result)
                else:
                    # Brief yield if no frame arrived within timeout
                    await asyncio.sleep(0.005)
        except (WebSocketDisconnect, asyncio.CancelledError):
            pass
        except Exception as exc:
            logger.error(f"[LiveWS] Inference sender error: {exc}")

    # Run receiver and sender concurrently
    receiver_task = asyncio.create_task(frame_receiver_loop())
    sender_task = asyncio.create_task(inference_sender_loop())

    try:
        # Wait until either the connection drops or an error occurs
        done, pending = await asyncio.wait(
            [receiver_task, sender_task],
            return_when=asyncio.FIRST_COMPLETED,
        )
        for task in pending:
            task.cancel()
    finally:
        session.close()
        receiver_task.cancel()
        sender_task.cancel()
        await rate_limiter.release_stream_slot(user_id, session_id)
        await live_session_manager.remove_session(session_id)
        logger.info(f"[LiveWS] Cleaned up session: {session_id}")