"""
Live WebSocket Benchmark Script.
Simulates real webcam video frames (640x480 JPEG) streaming to the live tracking WebSocket.
Measures:
- Server inference latency (mean, median, p95)
- Round trip latency (ms)
- Processed vs dropped frames under realistic arrival rates
"""

import asyncio
import struct
import time
import numpy as np
import cv2
from starlette.testclient import TestClient

from backend.app.main import app
from backend.app.services.live_tracking_service import (
    HEADER_STRUCT_FORMAT,
    HEADER_SIZE_BYTES,
)


def run_benchmark():
    # Generate realistic test frame with synthetic rectangles
    img = np.zeros((480, 640, 3), dtype=np.uint8)
    # Add shapes to trigger real processing
    cv2.rectangle(img, (100, 100), (250, 350), (255, 255, 255), -1)
    cv2.rectangle(img, (350, 150), (450, 400), (180, 180, 180), -1)
    _, encoded = cv2.imencode(".jpg", img, [cv2.IMWRITE_JPEG_QUALITY, 75])
    jpeg_bytes = encoded.tobytes()

    client = TestClient(app)
    
    inference_times = []
    rtt_times = []
    dropped_frames_recorded = 0
    total_frames = 25

    print(f"\n[BENCHMARK] Connecting to /api/v1/live/ws ...")
    start_total = time.perf_counter()

    with client.websocket_connect("/api/v1/live/ws") as ws:
        # Warmup frame
        h_warm = struct.pack(HEADER_STRUCT_FORMAT, 0, int(time.time() * 1000), len(jpeg_bytes))
        ws.send_bytes(h_warm + jpeg_bytes)
        _ = ws.receive_json()

        for fid in range(1, total_frames + 1):
            t_client_send = time.perf_counter()
            client_ts_ms = int(time.time() * 1000)
            header = struct.pack(HEADER_STRUCT_FORMAT, fid, client_ts_ms, len(jpeg_bytes))
            ws.send_bytes(header + jpeg_bytes)

            resp = ws.receive_json()
            t_client_recv = time.perf_counter()

            rtt_ms = (t_client_recv - t_client_send) * 1000.0
            inf_ms = resp.get("inference_ms", 0.0)
            dropped = resp.get("dropped_frames", 0)

            inference_times.append(inf_ms)
            rtt_times.append(rtt_ms)
            dropped_frames_recorded = dropped
            print(f"  Frame {fid:02d} -> Server Inf: {inf_ms:5.1f}ms | RTT: {rtt_ms:5.1f}ms | Dropped: {dropped}")

    total_duration = time.perf_counter() - start_total
    effective_fps = len(inference_times) / total_duration

    print("\n================ BENCHMARK RESULTS ================")
    print(f"Total Frames Streamed : {total_frames}")
    print(f"Mean Server Inference : {np.mean(inference_times):.2f} ms")
    print(f"Median Server Inference: {np.median(inference_times):.2f} ms")
    print(f"P95 Server Inference  : {np.percentile(inference_times, 95):.2f} ms")
    print(f"Mean Round-Trip Time  : {np.mean(rtt_times):.2f} ms")
    print(f"Effective Throughput  : {effective_fps:.2f} FPS")
    print(f"Stale Frames Dropped  : {dropped_frames_recorded}")
    print("===================================================\n")


if __name__ == "__main__":
    run_benchmark()
