"""
Real-time Live Multi-Object Tracking Service.

Manages:
1. Shared singleton YOLOv8Detector and ReidFeatureExtractor models.
2. Thread-safe Latest-Frame-Wins buffer (size=1) per active WebSocket session.
3. Independent DeepSortTracker instances per session.
4. Concurrency lock to prevent GPU memory/thread contention across streams.
"""

from dataclasses import dataclass
import asyncio
import logging
import struct
import threading
import time
from typing import Dict, List, Optional, Tuple
import cv2
import numpy as np
import torch

from ml.detectors.yolo_detector import YOLOv8Detector
from ml.tracker.deep_sort import DeepSortTracker
from ml.tracker.reid_feature_extractor import ReidFeatureExtractor

logger = logging.getLogger(__name__)

# Protocol Constants
# 16-byte fixed header:
#   [uint32 frame_id (4B)][uint64 client_timestamp_ms (8B)][uint32 payload_len (4B)]
# Byte order: Big-Endian ('!IQI')
HEADER_STRUCT_FORMAT = "!IQI"
HEADER_SIZE_BYTES = struct.calcsize(HEADER_STRUCT_FORMAT)  # 16 bytes
MAX_FRAME_PAYLOAD_SIZE = 5 * 1024 * 1024  # 5 MB limit per frame
JPEG_START_OF_IMAGE = b"\xff\xd8"


# Large outdoor/appliance classes that often trigger low-confidence false positives on webcams
SPURIOUS_WEBCAM_CLASSES = {
    "refrigerator", "airplane", "boat", "train", "bus", "truck",
    "traffic light", "fire hydrant", "parking meter", "toilet"
}


@dataclass
class FramePacket:
    frame_id: int
    client_timestamp_ms: int
    jpeg_bytes: bytes
    server_received_at_ms: float


class LatestFrameBuffer:
    """
    Thread-safe / asyncio single-frame slot buffer (Latest-Frame-Wins).
    
    If inference is busy when a new frame arrives, the existing unconsumed frame
    is discarded and replaced by the newest frame. This guarantees zero accumulation
    of processing delay.
    """

    def __init__(self):
        self._latest_packet: Optional[FramePacket] = None
        self._new_frame_event = asyncio.Event()
        self._dropped_frames: int = 0
        self._total_received: int = 0
        self._total_processed: int = 0

    def push(self, frame_id: int, client_timestamp_ms: int, jpeg_bytes: bytes) -> None:
        """Pushes a new frame. Discards any unconsumed previous frame."""
        now_ms = time.time() * 1000.0
        self._total_received += 1
        if self._latest_packet is not None:
            # Previous frame was not consumed in time; drop it
            self._dropped_frames += 1

        self._latest_packet = FramePacket(
            frame_id=frame_id,
            client_timestamp_ms=client_timestamp_ms,
            jpeg_bytes=jpeg_bytes,
            server_received_at_ms=now_ms,
        )
        self._new_frame_event.set()

    async def get_latest(self, timeout: float = 1.0) -> Optional[FramePacket]:
        """
        Retrieves the newest frame packet. Waits up to `timeout` seconds if empty.
        Clears the event upon consumption.
        """
        try:
            await asyncio.wait_for(self._new_frame_event.wait(), timeout=timeout)
        except asyncio.TimeoutError:
            return None

        self._new_frame_event.clear()
        packet = self._latest_packet
        self._latest_packet = None
        if packet is not None:
            self._total_processed += 1
        return packet

    @property
    def dropped_frames(self) -> int:
        return self._dropped_frames

    @property
    def total_received(self) -> int:
        return self._total_received

    @property
    def total_processed(self) -> int:
        return self._total_processed


class LiveModelManager:
    """
    Singleton manager holding shared YOLOv8Detector and ReidFeatureExtractor.
    Inference is guarded by an asyncio Lock to serialize model access across sessions.
    """

    _instance: Optional["LiveModelManager"] = None

    def __init__(self):
        self.device = "cuda" if torch.cuda.is_available() else "cpu"
        logger.info(f"[LiveModelManager] Initializing shared models on device: {self.device}")
        self.detector = YOLOv8Detector(
            model_path="yolov8m.pt",
            conf_threshold=0.45,
            device=self.device,
            imgsz=640,
        )
        self.detector.warmup()
        self.reid_extractor = ReidFeatureExtractor(device=self.device)
        self.inference_lock = asyncio.Lock()
        self.thread_lock = threading.Lock()

    @classmethod
    def get_instance(cls) -> "LiveModelManager":
        if cls._instance is None:
            cls._instance = LiveModelManager()
        return cls._instance


class LiveTrackingSession:
    """
    Per-WebSocket tracking session.
    Maintains its own DeepSORT tracker, Kalman states, and LatestFrameBuffer.
    """

    def __init__(self, session_id: str, model_manager: LiveModelManager):
        self.session_id = session_id
        self.model_manager = model_manager
        self.buffer = LatestFrameBuffer()
        # n_init=1 gives instantaneous track confirmation for live webcam users
        # max_age=90 allows up to ~3.5-4s of continuous occlusion recovery
        # max_cosine_distance=0.35 enables robust appearance Re-ID across angle & lighting shifts
        self.tracker = DeepSortTracker(
            reid_extractor=self.model_manager.reid_extractor,
            device=self.model_manager.device,
            max_age=90,
            n_init=1,
            max_cosine_distance=0.35,
        )
        self.is_active = True
        self.cumulative_unique_ids = set()
        self.track_registry: Dict[int, dict] = {}
        self.session_start_time = time.time()

    def process_frame_sync(
        self, jpeg_bytes: bytes, frame_id: int
    ) -> Tuple[List[dict], Dict[str, int], float]:
        """
        Blocking decode, YOLO detection, and DeepSORT tracking execution.
        Must be called via asyncio.to_thread to prevent blocking the event loop.
        """
        start_time = time.perf_counter()
        
        # Decode JPEG bytes to BGR numpy array
        np_arr = np.frombuffer(jpeg_bytes, dtype=np.uint8)
        frame = cv2.imdecode(np_arr, cv2.IMREAD_COLOR)
        if frame is None:
            raise ValueError("Failed to decode JPEG frame.")

        # Run detection and tracking inside thread lock to guarantee zero thread contention on shared PyTorch models
        with self.model_manager.thread_lock:
            raw_detections = self.model_manager.detector.detect(frame)

            # Filter out implausible low-confidence webcam hallucinations (e.g. notebook detected as refrigerator)
            coco_names = getattr(self.model_manager.detector.model, "names", {})
            detections = []
            for det in raw_detections:
                cname = coco_names.get(det.class_id, "")
                if cname in SPURIOUS_WEBCAM_CLASSES and det.confidence < 0.75:
                    continue
                detections.append(det)

            # Run DeepSORT tracking update
            tracks = self.tracker.update(detections, frame)

        inference_time_ms = (time.perf_counter() - start_time) * 1000.0

        # COCO class name resolver helper
        coco_names = getattr(self.model_manager.detector.model, "names", {})

        serialized_tracks: List[dict] = []
        active_ids_this_frame = set()
        class_breakdown: Dict[str, int] = {}

        now_str = time.strftime("%H:%M:%S")

        for t in tracks:
            tid = int(t.track_id)
            active_ids_this_frame.add(tid)
            self.cumulative_unique_ids.add(tid)

            class_name = coco_names.get(t.class_id, f"class_{t.class_id}")
            class_breakdown[class_name] = class_breakdown.get(class_name, 0) + 1

            bbox_coords = [
                round(float(t.bbox.x1), 1),
                round(float(t.bbox.y1), 1),
                round(float(t.bbox.x2), 1),
                round(float(t.bbox.y2), 1),
            ]

            serialized_tracks.append({
                "track_id": tid,
                "class_id": int(t.class_id),
                "class_name": class_name,
                "confidence": round(float(t.confidence), 3),
                "bbox": bbox_coords,
                "status": "ACTIVE",
            })

            # Update track registry
            if tid not in self.track_registry:
                self.track_registry[tid] = {
                    "track_id": tid,
                    "class_name": class_name,
                    "first_seen_frame": frame_id,
                    "last_seen_frame": frame_id,
                    "first_seen_time": now_str,
                    "total_hits": 1,
                    "status": "ACTIVE",
                    "confidence": round(float(t.confidence), 3),
                    "bbox": bbox_coords,
                }
            else:
                entry = self.track_registry[tid]
                entry["last_seen_frame"] = frame_id
                entry["total_hits"] += 1
                entry["status"] = "ACTIVE"
                entry["confidence"] = round(float(t.confidence), 3)
                entry["bbox"] = bbox_coords

        # Mark any previously seen tracks not present in this frame as LOST
        for tid, entry in self.track_registry.items():
            if tid not in active_ids_this_frame:
                entry["status"] = "LOST"

        return serialized_tracks, class_breakdown, inference_time_ms

    async def process_latest_frame(self) -> Optional[dict]:
        """
        Pulls the latest unconsumed frame from buffer and runs inference under lock.
        """
        packet = await self.buffer.get_latest(timeout=0.5)
        if packet is None:
            return None

        # Guard inference with model lock to prevent GPU/thread concurrency race
        async with self.model_manager.inference_lock:
            tracks, class_counts, inference_ms = await asyncio.to_thread(
                self.process_frame_sync, packet.jpeg_bytes, packet.frame_id
            )

        # Get recent registry list (sorted by track_id descending)
        registry_list = sorted(
            list(self.track_registry.values()),
            key=lambda x: x["track_id"],
            reverse=True,
        )

        return {
            "frame_id": packet.frame_id,
            "client_timestamp_ms": packet.client_timestamp_ms,
            "server_received_at_ms": packet.server_received_at_ms,
            "inference_ms": round(inference_ms, 2),
            "dropped_frames": self.buffer.dropped_frames,
            "active_tracks_count": len(tracks),
            "total_unique_tracked": len(self.cumulative_unique_ids),
            "class_breakdown": class_counts,
            "tracks": tracks,
            "track_registry": registry_list[:25],
        }

    def close(self) -> None:
        self.is_active = False
        self.tracker.tracks.clear()
        self.cumulative_unique_ids.clear()
        self.track_registry.clear()


class LiveSessionManager:
    """Manages active live tracking sessions with concurrency limits."""

    def __init__(self, max_concurrent_sessions: int = 4):
        self.max_concurrent_sessions = max_concurrent_sessions
        self._sessions: Dict[str, LiveTrackingSession] = {}
        self._model_manager: Optional[LiveModelManager] = None
        self._lock = asyncio.Lock()

    def get_model_manager(self) -> LiveModelManager:
        if self._model_manager is None:
            self._model_manager = LiveModelManager.get_instance()
        return self._model_manager

    async def create_session(self, session_id: str) -> LiveTrackingSession:
        async with self._lock:
            if len(self._sessions) >= self.max_concurrent_sessions:
                raise ConnectionRefusedError(
                    f"Maximum concurrent live sessions reached ({self.max_concurrent_sessions})."
                )
            model_mgr = self.get_model_manager()
            session = LiveTrackingSession(session_id, model_mgr)
            self._sessions[session_id] = session
            logger.info(f"[LiveSessionManager] Created session {session_id}. Active: {len(self._sessions)}")
            return session

    async def remove_session(self, session_id: str) -> None:
        async with self._lock:
            session = self._sessions.pop(session_id, None)
            if session:
                session.close()
                logger.info(f"[LiveSessionManager] Removed session {session_id}. Active: {len(self._sessions)}")

    def get_session(self, session_id: str) -> Optional[LiveTrackingSession]:
        return self._sessions.get(session_id)

    @property
    def active_count(self) -> int:
        return len(self._sessions)


# Global singleton instance of LiveSessionManager
live_session_manager = LiveSessionManager()
