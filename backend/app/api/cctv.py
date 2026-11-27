"""
FastAPI Router for Real-Time CCTV & IP Camera Live Tracking.
Endpoints:
- POST /api/v1/cctv/test-connection
- POST /api/v1/cctv/start
- GET  /api/v1/cctv/stream/{camera_id}
- GET  /api/v1/cctv/status
- GET  /api/v1/cctv/status/{camera_id}
- POST /api/v1/cctv/stop/{camera_id}
"""

import asyncio
import logging
import os
from typing import Optional
from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from backend.app.api.deps import get_current_user
from backend.app.core.cache import cache_manager
from backend.app.core.rate_limit import rate_limiter
from backend.app.core.security import decode_access_token
from backend.app.models.user import User
from backend.app.services.cctv_service import (
    cctv_session_manager,
    sanitize_stream_url,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/cctv", tags=["CCTV Live Tracking"])


class CCTVStartRequest(BaseModel):
    camera_id: str = Field(..., description="Unique camera identifier, e.g. cam_1")
    name: str = Field(default="CCTV Camera 1", description="Display name for the camera feed")
    stream_url: str = Field(..., description="RTSP URL (rtsp://...), HTTP stream, or 'sample'")
    confidence_threshold: float = Field(default=0.45, ge=0.20, le=0.95)


class CCTVTestConnectionRequest(BaseModel):
    stream_url: str = Field(..., description="RTSP URL or 'sample' to probe")


@router.post("/test-connection")
async def test_camera_connection(
    req: CCTVTestConnectionRequest,
    current_user: User = Depends(get_current_user),
):
    """
    Probes an RTSP stream to verify reachability and extract stream resolution & FPS.
    """
    try:
        clean_url, masked_url = sanitize_stream_url(req.stream_url)
    except ValueError as err:
        return {"reachable": False, "error": str(err)}

    def probe():
        import cv2
        if clean_url == "sample":
            sample_path = os.path.abspath("data/test_subclip_input.mp4")
            cap = cv2.VideoCapture(sample_path)
        elif clean_url.startswith("rtsp://") or clean_url.startswith("rtsps://"):
            os.environ["OPENCV_FFMPEG_CAPTURE_OPTIONS"] = "rtsp_transport;tcp"
            cap = cv2.VideoCapture(clean_url, cv2.CAP_FFMPEG)
        else:
            cap = cv2.VideoCapture(clean_url)

        if not cap.isOpened():
            return {"reachable": False, "error": "Could not open camera stream. Verify IP/port/credentials."}

        ret, frame = cap.read()
        if not ret or frame is None:
            cap.release()
            return {"reachable": False, "error": "Stream opened, but failed to decode first video frame."}

        h, w, _ = frame.shape
        fps = cap.get(cv2.CAP_PROP_FPS) or 25.0
        cap.release()
        return {
            "reachable": True,
            "width": w,
            "height": h,
            "fps": round(fps, 1),
            "stream_url": masked_url,
        }

    result = await asyncio.to_thread(probe)
    return result


@router.post("/start")
async def start_cctv_stream(
    req: CCTVStartRequest,
    current_user: User = Depends(get_current_user),
):
    """
    Initializes and starts background DeepSORT tracking for a CCTV camera.
    Enforces concurrent stream limits (Max 2 for Free tier, Max 10 for Pro).
    """
    user_id = current_user.id
    acquired, active, max_c = await rate_limiter.acquire_stream_slot(
        user_id=user_id,
        stream_id=req.camera_id,
        max_concurrent=2,
    )
    if not acquired:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail=f"Concurrent stream limit exceeded ({active}/{max_c} active streams). Stop an active stream before starting a new one.",
        )

    try:
        worker = cctv_session_manager.start_camera(
            camera_id=req.camera_id,
            name=req.name,
            stream_url=req.stream_url,
            confidence_threshold=req.confidence_threshold,
        )
        return {
            "status": "started",
            "camera_id": req.camera_id,
            "name": req.name,
            "stream_path": f"/api/v1/cctv/stream/{req.camera_id}",
        }
    except ConnectionRefusedError as err:
        await rate_limiter.release_stream_slot(user_id, req.camera_id)
        raise HTTPException(status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail=str(err))
    except Exception as exc:
        await rate_limiter.release_stream_slot(user_id, req.camera_id)
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=str(exc))


@router.get("/stream/{camera_id}")
async def stream_cctv_mjpeg(
    camera_id: str,
    request: Request,
    token: Optional[str] = Query(None, description="JWT access token for <img> tag authentication"),
):
    """
    Streams low-latency annotated video as standard HTTP Multipart MJPEG.
    Requires a valid JWT token via `?token=...` query param or Bearer Authorization header.
    """
    raw_token = token
    if not raw_token:
        auth_header = request.headers.get("authorization", "")
        if auth_header.lower().startswith("bearer "):
            raw_token = auth_header[7:].strip()

    payload = decode_access_token(raw_token) if raw_token else None
    if not payload or not payload.get("sub"):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication required to view CCTV stream.",
        )

    worker = cctv_session_manager.get_worker(camera_id)
    if worker is None:
        # If camera not started yet, try auto-starting if camera_id is 'sample'
        if camera_id == "sample":
            worker = cctv_session_manager.start_camera("sample", "Sample CCTV Feed", "sample")
        else:
            raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail=f"Camera '{camera_id}' not found.")

    async def mjpeg_generator():
        try:
            while worker.is_running:
                # Retrieve newest annotated frame from worker
                jpeg_bytes = await asyncio.to_thread(worker.get_latest_jpeg, 0.5)
                if jpeg_bytes is not None:
                    yield (
                        b"--frame\r\n"
                        b"Content-Type: image/jpeg\r\n"
                        b"Content-Length: " + str(len(jpeg_bytes)).encode("ascii") + b"\r\n\r\n"
                        + jpeg_bytes + b"\r\n"
                    )
                else:
                    await asyncio.sleep(0.02)
        except (asyncio.CancelledError, GeneratorExit):
            pass

    return StreamingResponse(
        mjpeg_generator(),
        media_type="multipart/x-mixed-replace; boundary=frame",
        headers={
            "Cache-Control": "no-cache, no-store, must-revalidate",
            "Pragma": "no-cache",
            "Expires": "0",
        },
    )


@router.get("/status")
async def get_all_cctv_status(current_user: User = Depends(get_current_user)):
    """Returns status and metrics for all managed CCTV cameras."""
    cameras = cctv_session_manager.list_cameras()
    return {
        "status": "online",
        "active_cameras_count": len(cameras),
        "max_concurrent_cameras": cctv_session_manager.max_concurrent_cameras,
        "cameras": cameras,
    }


@router.get("/status/{camera_id}")
async def get_single_cctv_status(
    camera_id: str,
    current_user: User = Depends(get_current_user),
):
    """
    Returns live telemetry and object registry for a single camera.
    Reads from L2 Redis hash (cctv:{cam_id}:metrics) if available across pods.
    """
    # 1. Check Redis L2 telemetry hash (3s TTL)
    cached_metrics = await cache_manager.get_cctv_metrics(camera_id)

    worker = cctv_session_manager.get_worker(camera_id)
    if worker is None:
        if cached_metrics:
            return {
                "camera_id": camera_id,
                "name": cached_metrics.get("name", camera_id),
                "status": cached_metrics.get("status", "ACTIVE"),
                "fps": float(cached_metrics.get("fps", 0.0)),
                "inference_ms": float(cached_metrics.get("inference_ms", 0.0)),
                "active_tracks_count": int(cached_metrics.get("active_tracks_count", 0)),
                "total_unique_tracked": int(cached_metrics.get("unique_ids_count", 0)),
                "class_breakdown": {},
                "tracks": [],
                "track_registry": [],
                "last_error": None,
            }
        return {
            "camera_id": camera_id,
            "name": camera_id,
            "status": "STOPPED",
            "fps": 0.0,
            "inference_ms": 0.0,
            "active_tracks_count": 0,
            "total_unique_tracked": 0,
            "class_breakdown": {},
            "tracks": [],
            "track_registry": [],
            "last_error": None,
        }

    registry_list = sorted(
        list(worker.track_registry.values()),
        key=lambda x: x["track_id"],
        reverse=True,
    )

    return {
        "camera_id": camera_id,
        "name": worker.name,
        "status": worker.status,
        "fps": round(worker.current_fps, 1),
        "inference_ms": round(worker.inference_ms, 1),
        "active_tracks_count": len(worker.active_tracks),
        "total_unique_tracked": len(worker.cumulative_unique_ids),
        "class_breakdown": worker.class_breakdown,
        "tracks": worker.active_tracks,
        "track_registry": registry_list[:25],
        "last_error": worker.last_error,
    }


@router.get("/history/{camera_id}")
async def get_cctv_track_history(
    camera_id: str,
    limit: int = Query(default=100, ge=1, le=100, description="Number of recent historical track frames to fetch"),
    current_user: User = Depends(get_current_user),
):
    """
    Returns the last 100 historical bounding box coordinates and track states
    from Redis Sorted Set (ZREVRANGE cctv:{cam_id}:track_history) for instant replay scrubbing.
    """
    history = await cache_manager.get_cctv_track_history(camera_id, limit=limit)
    return {
        "camera_id": camera_id,
        "count": len(history),
        "history": history,
    }


@router.post("/stop/{camera_id}")
async def stop_cctv_stream(
    camera_id: str,
    current_user: User = Depends(get_current_user),
):
    """Stops an active CCTV camera tracking session and releases concurrency lease."""
    await rate_limiter.release_stream_slot(current_user.id, camera_id)
    await cache_manager.invalidate_cctv(camera_id)
    stopped = cctv_session_manager.stop_camera(camera_id)
    return {"camera_id": camera_id, "stopped": stopped}
