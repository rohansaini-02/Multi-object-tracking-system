"""
CCTV & IP Camera Ingestion and Real-Time Multi-Object Tracking Service.

Capabilities:
1. Secure stream ingestion (RTSP over TCP, HTTP, and simulated CCTV loop mode).
2. SSRF prevention and credential scrubbing.
3. Thread-safe Latest-Frame-Wins buffer to ensure zero processing lag on CCTV feeds.
4. Independent DeepSORT tracking instance per CCTV camera stream.
5. In-process annotation rendering for low-latency HTTP Multipart MJPEG streaming.
6. Auto-reconnection watchdog for network-drop resilience.
"""

from dataclasses import dataclass
import asyncio
import logging
import os
import re
import threading
import time
from typing import Dict, List, Optional, Tuple
from urllib.parse import urlparse
import cv2
import numpy as np

from ml.tracker.deep_sort import DeepSortTracker
from backend.app.core.cache import cache_manager
from backend.app.services.live_tracking_service import (
    LiveModelManager,
    SPURIOUS_WEBCAM_CLASSES,
)

logger = logging.getLogger(__name__)

# Distinct high-contrast BGR colors for persistent track IDs (OpenCV format: B, G, R)
CCTV_TRACK_COLORS_BGR = [
    (255, 229, 0),    # Cyan
    (129, 185, 16),   # Emerald
    (247, 85, 168),   # Purple
    (11, 158, 245),   # Amber
    (153, 72, 236),   # Pink
    (246, 130, 59),   # Blue
    (166, 184, 20),   # Teal
    (22, 115, 249),   # Orange
    (241, 102, 99),   # Indigo
    (22, 204, 132),   # Lime
]

# Blocked IP ranges and hostnames for SSRF protection
BLOCKED_HOSTS = {
    "169.254.169.254",      # AWS/GCP/Azure link-local metadata
    "metadata.google.internal",
    "instance-data",
}


def sanitize_stream_url(url: str) -> Tuple[str, str]:
    """
    Validates stream URL safety and returns (safe_url, masked_display_url).
    
    Disallows metadata endpoints and unsupported protocols.
    Masks embedded credentials for safe logging and client-facing responses.
    """
    clean_url = url.strip()
    if clean_url.lower() == "sample":
        return "sample", "Local CCTV Simulation (data/test_subclip_input.mp4)"

    parsed = urlparse(clean_url)
    scheme = parsed.scheme.lower()

    if scheme not in ("rtsp", "rtsps", "http", "https"):
        raise ValueError(
            f"Unsupported stream protocol '{scheme}'. Must be rtsp://, rtsps://, http://, or 'sample'."
        )

    # Auto-complete IP Webcam endpoints:
    # Android IP Webcam app exposes an HTML web dashboard at http://<ip>:8080/
    # The actual live video feed endpoint is at http://<ip>:8080/video
    if scheme in ("http", "https") and (not parsed.path or parsed.path == "/"):
        clean_url = clean_url.rstrip("/") + "/video"
        parsed = urlparse(clean_url)

    hostname = (parsed.hostname or "").lower()
    if hostname in BLOCKED_HOSTS:
        raise ValueError("Target host is prohibited for security reasons.")

    # Create masked URL for logs and UI display (e.g. rtsp://***:***@192.168.1.100/stream)
    if parsed.password:
        masked_netloc = re.sub(r":([^@]+)@", ":***@", parsed.netloc)
        masked_url = parsed._replace(netloc=masked_netloc).geturl()
    else:
        masked_url = clean_url

    return clean_url, masked_url


class CCTVStreamWorker:
    """
    Background worker ingesting an RTSP / IP camera feed and running live DeepSORT tracking.
    """

    def __init__(
        self,
        camera_id: str,
        name: str,
        stream_url: str,
        model_manager: LiveModelManager,
        confidence_threshold: float = 0.45,
        target_fps: int = 20,
    ):
        self.camera_id = camera_id
        self.name = name
        self.stream_url = stream_url
        self.model_manager = model_manager
        self.confidence_threshold = confidence_threshold
        self.target_fps = target_fps

        # Independent DeepSORT tracker for this specific camera
        self.tracker = DeepSortTracker(
            reid_extractor=self.model_manager.reid_extractor,
            device=self.model_manager.device,
            max_age=90,
            n_init=1,
            max_cosine_distance=0.35,
        )

        # Worker control & status
        self.is_running = False
        self.status = "CONNECTING"
        self.last_error = None
        self._thread: Optional[threading.Thread] = None
        self._new_frame_event = threading.Event()

        # Telemetry & Output
        self.last_annotated_jpeg: Optional[bytes] = None
        self.active_tracks: List[dict] = []
        self.cumulative_unique_ids = set()
        self.track_registry: Dict[int, dict] = {}
        self.class_breakdown: Dict[str, int] = {}
        self.trail_history: Dict[int, List[Tuple[int, int]]] = {}

        self.frames_processed = 0
        self.frames_dropped = 0
        self.current_fps = 0.0
        self.inference_ms = 0.0

    def start(self) -> None:
        """Starts background ingestion and tracking thread."""
        if self.is_running:
            return
        self.is_running = True
        self.status = "CONNECTING"
        self._thread = threading.Thread(
            target=self._run_loop, name=f"cctv_{self.camera_id}", daemon=True
        )
        self._thread.start()
        logger.info(f"[CCTVWorker] Started worker for camera '{self.name}' ({self.camera_id})")

    def stop(self) -> None:
        """Signals worker to stop and releases resources."""
        self.is_running = False
        self.status = "STOPPED"
        self._new_frame_event.set()
        if self._thread and self._thread.is_alive():
            self._thread.join(timeout=2.0)
        self.tracker.tracks.clear()
        logger.info(f"[CCTVWorker] Stopped worker for camera '{self.name}' ({self.camera_id})")

    def _open_capture(self) -> Optional[cv2.VideoCapture]:
        """Opens video capture with TCP transport or sample file fallback."""
        if self.stream_url == "sample":
            sample_path = os.path.abspath("data/test_subclip_input.mp4")
            if not os.path.exists(sample_path):
                # Search for any fallback .mp4 in data/uploads
                uploads_dir = os.path.abspath("data/uploads")
                if os.path.exists(uploads_dir):
                    mp4s = [f for f in os.listdir(uploads_dir) if f.endswith(".mp4")]
                    if mp4s:
                        sample_path = os.path.join(uploads_dir, mp4s[0])
            cap = cv2.VideoCapture(sample_path)
            return cap

        if self.stream_url.startswith("rtsp://") or self.stream_url.startswith("rtsps://"):
            # Force TCP transport for RTSP to prevent packet drop artifacts
            os.environ["OPENCV_FFMPEG_CAPTURE_OPTIONS"] = "rtsp_transport;tcp"
            cap = cv2.VideoCapture(self.stream_url, cv2.CAP_FFMPEG)
        else:
            # For HTTP / MJPEG phone IP webcam streams (e.g. http://192.168.1.37:8080/video)
            cap = cv2.VideoCapture(self.stream_url)

        if cap and cap.isOpened():
            cap.set(cv2.CAP_PROP_BUFFERSIZE, 1)
        return cap

    def _annotate_frame(
        self, frame: np.ndarray, tracks: List[any], coco_names: dict
    ) -> np.ndarray:
        """Draws bounding boxes, trajectory trails, and security HUD directly onto the frame."""
        h, w, _ = frame.shape
        now_str = time.strftime("%Y-%m-%d %H:%M:%S")

        # 1. Trajectory Trails
        for t in tracks:
            tid = int(t.track_id)
            color = CCTV_TRACK_COLORS_BGR[tid % len(CCTV_TRACK_COLORS_BGR)]
            pts = self.trail_history.get(tid, [])
            if len(pts) > 1:
                for i in range(1, len(pts)):
                    cv2.line(frame, pts[i - 1], pts[i], color, 2, cv2.LINE_AA)

        # 2. Bounding Boxes and Identity Labels
        for t in tracks:
            tid = int(t.track_id)
            color = CCTV_TRACK_COLORS_BGR[tid % len(CCTV_TRACK_COLORS_BGR)]
            x1, y1, x2, y2 = [int(v) for v in t.bbox.to_xyxy()]
            x1, y1 = max(0, x1), max(0, y1)
            x2, y2 = min(w - 1, x2), min(h - 1, y2)

            box_w = x2 - x1
            box_h = y2 - y1

            # Bounding box
            cv2.rectangle(frame, (x1, y1), (x2, y2), color, 2, cv2.LINE_AA)

            # High-tech corner reticles
            c_len = min(14, max(4, box_w // 4), max(4, box_h // 4))
            # Top-Left
            cv2.line(frame, (x1, y1), (x1 + c_len, y1), color, 3, cv2.LINE_AA)
            cv2.line(frame, (x1, y1), (x1, y1 + c_len), color, 3, cv2.LINE_AA)
            # Top-Right
            cv2.line(frame, (x2, y1), (x2 - c_len, y1), color, 3, cv2.LINE_AA)
            cv2.line(frame, (x2, y1), (x2, y1 + c_len), color, 3, cv2.LINE_AA)
            # Bottom-Left
            cv2.line(frame, (x1, y2), (x1 + c_len, y2), color, 3, cv2.LINE_AA)
            cv2.line(frame, (x1, y2), (x1, y2 - c_len), color, 3, cv2.LINE_AA)
            # Bottom-Right
            cv2.line(frame, (x2, y2), (x2 - c_len, y2), color, 3, cv2.LINE_AA)
            cv2.line(frame, (x2, y2), (x2, y2 - c_len), color, 3, cv2.LINE_AA)

            # Center target dot
            cx = x1 + box_w // 2
            cy = y1 + box_h // 2
            cv2.circle(frame, (cx, cy), 3, color, -1, cv2.LINE_AA)

            # Label text
            cname = coco_names.get(t.class_id, "object").upper()
            label = f"#{tid} {cname} {int(t.confidence * 100)}%"
            (tw, th), baseline = cv2.getTextSize(label, cv2.FONT_HERSHEY_SIMPLEX, 0.45, 1)

            # Badge background
            badge_y1 = max(0, y1 - th - 6)
            cv2.rectangle(frame, (x1, badge_y1), (x1 + tw + 10, y1), (10, 10, 15), -1)
            cv2.rectangle(frame, (x1, badge_y1), (x1 + tw + 10, y1), color, 1)
            cv2.circle(frame, (x1 + 6, badge_y1 + th // 2 + 2), 3, color, -1)
            cv2.putText(
                frame,
                label,
                (x1 + 12, y1 - 4),
                cv2.FONT_HERSHEY_SIMPLEX,
                0.42,
                (255, 255, 255),
                1,
                cv2.LINE_AA,
            )

        # 3. Top CCTV HUD Watermark Bar
        cv2.rectangle(frame, (0, 0), (w, 30), (0, 0, 0), -1)
        hud_text = (
            f"CAM: {self.name.upper()} | {now_str} | "
            f"FPS: {self.current_fps:.1f} | IN VIEW: {len(tracks)} | TOTAL: {len(self.cumulative_unique_ids)}"
        )
        cv2.putText(
            frame,
            hud_text,
            (12, 20),
            cv2.FONT_HERSHEY_SIMPLEX,
            0.45,
            (0, 229, 255),
            1,
            cv2.LINE_AA,
        )

        # Status recording dot
        cv2.circle(frame, (w - 20, 15), 5, (16, 185, 129), -1)

        return frame

    def _run_loop(self) -> None:
        """Main threaded loop handling video capture, YOLO + DeepSORT inference, and frame encoding."""
        reconnect_delay = 2.0
        fps_timer = time.perf_counter()
        fps_frame_count = 0

        while self.is_running:
            cap = self._open_capture()
            if cap is None or not cap.isOpened():
                self.status = "RECONNECTING"
                self.last_error = "Failed to connect to camera stream."
                logger.warning(
                    f"[CCTVWorker] Camera '{self.name}' connection failed. Retrying in {reconnect_delay}s..."
                )
                time.sleep(reconnect_delay)
                continue

            self.status = "ONLINE"
            self.last_error = None
            logger.info(f"[CCTVWorker] Camera '{self.name}' stream established.")

            try:
                while self.is_running:
                    t_frame_start = time.perf_counter()

                    if self.stream_url == "sample":
                        ret, frame = cap.read()
                    else:
                        # For live RTSP: drain any buffered frames to guarantee zero lag (Latest-Frame-Wins)
                        for _ in range(2):
                            if not cap.grab():
                                break
                        ret, frame = cap.retrieve()

                    if not ret or frame is None:
                        # If sample loop, seek to beginning
                        if self.stream_url == "sample":
                            cap.set(cv2.CAP_PROP_POS_FRAMES, 0)
                            continue
                        else:
                            # Lost stream connection
                            self.status = "RECONNECTING"
                            logger.warning(f"[CCTVWorker] Camera '{self.name}' stream ended or dropped.")
                            break

                    self.frames_processed += 1
                    fps_frame_count += 1

                    # Update FPS measurement
                    if time.perf_counter() - fps_timer >= 1.0:
                        self.current_fps = fps_frame_count / (time.perf_counter() - fps_timer)
                        fps_frame_count = 0
                        fps_timer = time.perf_counter()

                    # Run YOLOv8 detection and DeepSORT tracking inside thread lock
                    t_inf_start = time.perf_counter()
                    with self.model_manager.thread_lock:
                        raw_detections = self.model_manager.detector.detect(frame)

                        # Filter out spurious webcam/indoor hallucinations
                        coco_names = getattr(self.model_manager.detector.model, "names", {})
                        detections = []
                        for det in raw_detections:
                            cname = coco_names.get(det.class_id, "")
                            if cname in SPURIOUS_WEBCAM_CLASSES and det.confidence < 0.75:
                                continue
                            if det.confidence >= self.confidence_threshold:
                                detections.append(det)

                        # Run DeepSORT tracking update
                        tracks = self.tracker.update(detections, frame)

                    self.inference_ms = (time.perf_counter() - t_inf_start) * 1000.0

                    # Update track statistics & history
                    now_str = time.strftime("%H:%M:%S")
                    active_ids = set()
                    class_counts: Dict[str, int] = {}
                    serialized_tracks = []

                    for t in tracks:
                        tid = int(t.track_id)
                        active_ids.add(tid)
                        self.cumulative_unique_ids.add(tid)
                        cname = coco_names.get(t.class_id, "object")
                        class_counts[cname] = class_counts.get(cname, 0) + 1

                        # Update trail points
                        cx = int((t.bbox.x1 + t.bbox.x2) / 2)
                        cy = int((t.bbox.y1 + t.bbox.y2) / 2)
                        if tid not in self.trail_history:
                            self.trail_history[tid] = []
                        self.trail_history[tid].append((cx, cy))
                        if len(self.trail_history[tid]) > 25:
                            self.trail_history[tid].pop(0)

                        serialized_tracks.append({
                            "track_id": tid,
                            "class_id": int(t.class_id),
                            "class_name": cname,
                            "confidence": round(float(t.confidence), 3),
                            "bbox": [
                                round(float(t.bbox.x1), 1),
                                round(float(t.bbox.y1), 1),
                                round(float(t.bbox.x2), 1),
                                round(float(t.bbox.y2), 1),
                            ],
                            "status": "ACTIVE",
                        })

                        # Update registry
                        if tid not in self.track_registry:
                            self.track_registry[tid] = {
                                "track_id": tid,
                                "class_name": cname,
                                "first_seen_time": now_str,
                                "total_hits": 1,
                                "status": "ACTIVE",
                                "confidence": round(float(t.confidence), 3),
                            }
                        else:
                            entry = self.track_registry[tid]
                            entry["total_hits"] += 1
                            entry["status"] = "ACTIVE"
                            entry["confidence"] = round(float(t.confidence), 3)

                    # Mark lost tracks
                    for tid, entry in self.track_registry.items():
                        if tid not in active_ids:
                            entry["status"] = "LOST"

                    self.active_tracks = serialized_tracks
                    self.class_breakdown = class_counts

                    # L2 Distributed Cache Telemetry: Real-time CCTV metrics in Redis Hash (TTL 3s)
                    cache_manager.set_cctv_metrics_sync(
                        self.camera_id,
                        {
                            "camera_id": self.camera_id,
                            "name": self.name,
                            "status": self.status,
                            "fps": round(self.current_fps, 1),
                            "inference_ms": round(self.inference_ms, 1),
                            "active_tracks_count": len(serialized_tracks),
                            "frames_processed": self.frames_processed,
                            "frames_dropped": self.frames_dropped,
                            "unique_ids_count": len(self.cumulative_unique_ids),
                        },
                        ttl=3,
                    )

                    # L2 Distributed Cache: Last 100 historical bounding box coordinates (Sorted Set)
                    if serialized_tracks:
                        cache_manager.add_cctv_track_history_sync(
                            self.camera_id,
                            self.frames_processed,
                            serialized_tracks,
                            timestamp=time.time(),
                            max_history=100,
                        )

                    # Annotate frame
                    annotated_bgr = self._annotate_frame(frame, tracks, coco_names)

                    # Encode to JPEG
                    ret_enc, jpeg_buf = cv2.imencode(
                        ".jpg", annotated_bgr, [cv2.IMWRITE_JPEG_QUALITY, 80]
                    )
                    if ret_enc:
                        self.last_annotated_jpeg = jpeg_buf.tobytes()
                        self._new_frame_event.set()

                    # Regulate loop speed for file/sample playback
                    elapsed = time.perf_counter() - t_frame_start
                    delay = max(0.001, (1.0 / self.target_fps) - elapsed)
                    time.sleep(delay)

            except Exception as exc:
                self.last_error = str(exc)
                logger.error(f"[CCTVWorker] Ingestion error on camera '{self.name}': {exc}")
            finally:
                cap.release()

            if self.is_running:
                time.sleep(reconnect_delay)

    def get_latest_jpeg(self, timeout: float = 0.5) -> Optional[bytes]:
        """Waits for next annotated frame and returns raw JPEG bytes."""
        if self._new_frame_event.wait(timeout=timeout):
            self._new_frame_event.clear()
            return self.last_annotated_jpeg
        return self.last_annotated_jpeg


class CCTVSessionManager:
    """Manages configured CCTV cameras and active worker processes."""

    def __init__(self, max_concurrent_cameras: int = 4):
        self.max_concurrent_cameras = max_concurrent_cameras
        self._workers: Dict[str, CCTVStreamWorker] = {}
        self._model_manager: Optional[LiveModelManager] = None
        self._lock = threading.Lock()

    def get_model_manager(self) -> LiveModelManager:
        if self._model_manager is None:
            self._model_manager = LiveModelManager.get_instance()
        return self._model_manager

    def start_camera(
        self,
        camera_id: str,
        name: str,
        stream_url: str,
        confidence_threshold: float = 0.45,
    ) -> CCTVStreamWorker:
        """Starts a CCTV camera tracking worker."""
        with self._lock:
            if camera_id in self._workers:
                worker = self._workers[camera_id]
                if not worker.is_running:
                    worker.start()
                return worker

            if len(self._workers) >= self.max_concurrent_cameras:
                raise ConnectionRefusedError(
                    f"Maximum active CCTV camera feeds reached ({self.max_concurrent_cameras})."
                )

            clean_url, _ = sanitize_stream_url(stream_url)
            model_mgr = self.get_model_manager()

            worker = CCTVStreamWorker(
                camera_id=camera_id,
                name=name,
                stream_url=clean_url,
                model_manager=model_mgr,
                confidence_threshold=confidence_threshold,
            )
            worker.start()
            self._workers[camera_id] = worker
            return worker

    def stop_camera(self, camera_id: str) -> bool:
        """Stops an active camera worker."""
        with self._lock:
            worker = self._workers.pop(camera_id, None)
            if worker:
                worker.stop()
                return True
            return False

    def get_worker(self, camera_id: str) -> Optional[CCTVStreamWorker]:
        return self._workers.get(camera_id)

    def list_cameras(self) -> List[dict]:
        """Returns diagnostic list of all managed cameras."""
        out = []
        for cid, w in self._workers.items():
            _, masked_url = sanitize_stream_url(w.stream_url)
            out.append({
                "camera_id": cid,
                "name": w.name,
                "stream_url": masked_url,
                "status": w.status,
                "fps": round(w.current_fps, 1),
                "inference_ms": round(w.inference_ms, 1),
                "active_tracks": len(w.active_tracks),
                "total_unique_tracked": len(w.cumulative_unique_ids),
                "class_breakdown": w.class_breakdown,
                "last_error": w.last_error,
            })
        return out


# Global singleton instance of CCTVSessionManager
cctv_session_manager = CCTVSessionManager()
