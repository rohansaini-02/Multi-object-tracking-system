# Multi-Object Tracking System (DeepSORT + YOLOv8)

A full-stack Computer Vision web application and distributed processing pipeline for real-time and offline Multi-Object Tracking (MOT), evaluated against the MOT17 benchmark.

For full hardware sizing, bundle measurements, and cloud deployment instructions, see [docs/TECH_STACK_AND_DEPLOYMENT_GUIDE.md](docs/TECH_STACK_AND_DEPLOYMENT_GUIDE.md).

---

## Key Capabilities

1. **Offline Video Tracking:** Upload videos directly to Cloudflare R2 / AWS S3 via pre-signed URLs (or local disk), process frames asynchronously in isolated OS worker processes, and inspect annotated `.mp4` videos alongside MOT Challenge `.txt` exports.
2. **Real-Time Live Webcam Tracking:** Binary-framed WebSocket streaming (`/api/v1/live/ws`) using a size-1 **Latest-Frame-Wins** buffer and client-side `<canvas>` bounding-box rendering.
3. **Live CCTV / RTSP Tracking:** Multi-camera RTSP/HTTP stream ingestion (`/api/v1/cctv/...`) over OpenCV FFmpeg TCP transport with server-side annotation and HTTP Multipart MJPEG streaming.
4. **MOT17 Benchmark Evaluation:** Automated CLEAR-MOT evaluation (`MOTA`, `IDF1`, `IDSW`, `Precision`, `Recall`, `Mostly Tracked`, `Mostly Lost`) via `motmetrics`.

---

## System Architecture & Design Overview

The application is architected around **strict layer separation**, ensuring heavy Computer Vision and neural network inference is decoupled from web API server threads:

```text
                       +-------------------------------------------+
                       |         React 19 SPA (Vite 8.3)           |
                       |   Custom Liquid Glass CSS • lucide-react  |
                       +----------+--------------------+-----------+
                                  |                    |
                  REST / JWT      |                    | Binary WebSocket (Webcam)
                  & Pre-signed R2 |                    | / HTTP MJPEG (CCTV)
                                  v                    v
                       +-------------------------------------------+
                       |       FastAPI Async Server (Uvicorn)      |
                       |  Routers -> Services -> Repositories -> DB|
                       +----+-------------------+------------------+
                            |                   |
           Async Queries    |                   | Enqueue / Dispatch
                            v                   v
            +-------------------+    +----------------------+    +---------------------+
            | PostgreSQL /      |    | Redis + RQ Queue     |    | Cloudflare R2 / S3  |
            | SQLite Fallback   |    | (or Fair-Share Pool) |    | (Pre-signed Media)  |
            +-------------------+    +----------+-----------+    +----------+----------+
                                                |                           ^
                                                v                           |
                                     +----------------------+               |
                                     | Isolated ML Worker   |---------------+
                                     | tracking_worker.py   |
                                     | YOLOv8m + ResNet-18  |
                                     | + DeepSORT           |
                                     +----------------------+
```

### Core ML Pipeline (`ml/`)
- **Object Detector:** Ultralytics **YOLOv8 Medium (`yolov8m.pt`)** behind a `BaseDetector` Strategy interface (`ml/detectors/base.py`).
- **Appearance Re-ID:** **ResNet-18** backbone + `nn.Linear(512, 128)` projection head producing **128-D L2-normalized** embeddings from `128 x 64` crops (supports custom fine-tuned weights).
- **Motion & Association:** **8-state Kalman Filter** `[cx, cy, a, h, vx, vy, va, vh]` + **Matching Cascade** (Cosine appearance distance, `max_cosine_distance = 0.2`) + **Hungarian Algorithm** (`scipy.optimize.linear_sum_assignment`) + **Spatial IoU Fallback** (`max_iou_distance = 0.7`).
- **Track Lifecycle:** `TENTATIVE` -> `CONFIRMED` (`n_init = 3`) -> `DELETED` (`max_age = 30`, `max_tentative_age = 3`).

---

## Repository Directory Structure

```text
Multi-Object Traking System/
├── backend/                         # FastAPI Backend Service
│   ├── app/
│   │   ├── api/                     # Layer 1: HTTP & WebSocket Routers
│   │   │   ├── auth.py              # Registration, Login, Google OAuth, Password Reset
│   │   │   ├── video.py             # Pre-signed R2/S3 Uploads, Metadata, Streaming
│   │   │   ├── jobs.py              # Tracking Job Creation, Progress, Artifacts
│   │   │   ├── live.py              # Binary WebSocket Live Webcam Tracking (/live/ws)
│   │   │   ├── cctv.py              # RTSP Connection Probe, Start/Stop, MJPEG Stream
│   │   │   ├── benchmark.py         # MOT17 Evaluation Endpoints
│   │   │   ├── system.py            # System & Storage Monitoring Endpoints
│   │   │   ├── health.py            # Healthcheck Endpoint (/health)
│   │   │   └── deps.py              # Dependency Injection (DB Session, Auth Bearer)
│   │   ├── services/                # Layer 2: Business Logic & Orchestration
│   │   │   ├── auth_service.py      # Credential Validation & OAuth Flows
│   │   │   ├── video_service.py     # File Validation, S3/Disk Storage, Metadata
│   │   │   ├── job_service.py       # RQ Dispatch + Bounded Fair-Share Scheduler
│   │   │   ├── job_artifact_service.py # Artifact Resolution & S3 Key Mapping
│   │   │   ├── live_tracking_service.py # Latest-Frame-Wins Buffer & Shared Models
│   │   │   ├── cctv_service.py      # RTSP/TCP Ingestion & MJPEG Frame Rendering
│   │   │   ├── benchmark_service.py # CLEAR-MOT Evaluation Runner
│   │   │   ├── storage_monitor_service.py # R2/S3 Quota & Alert Monitoring
│   │   │   └── email_service.py     # Resend Transactional Emails
│   │   ├── repositories/            # Layer 3: Async SQLAlchemy Data Access Objects
│   │   ├── models/                  # Layer 4: ORM Models (User, Video, TrackingJob, TrackResult, MOT17Evaluation)
│   │   ├── schemas/                 # Pydantic Request/Response Schemas
│   │   ├── core/                    # Config, Security (JWT/bcrypt), L1/L2 Cache, Rate Limiter, S3 Storage
│   │   ├── db/                      # Async PostgreSQL Pool + SQLite Fallback
│   │   └── workers/
│   │       └── tracking_worker.py   # Process-Isolated Tracking Worker & RQ Entrypoint
│   └── tests/                       # Unit & Integration Test Suites
├── frontend/                        # React 19 + Vite 8.3 SPA
│   └── src/
│       ├── api/                     # REST & WebSocket Client
│       ├── components/              # Shared UI Components
│       ├── pages/                   # Login, Dashboard, UploadVideo, TrackingViewer, History,
│       │                            # LiveWebcamMOT, CCTVLiveTracking, MOT17Benchmark, Profile, Settings
│       ├── App.jsx                  # Client Router & Layout
│       └── index.css                # Dark Mode Liquid Glass Design System
├── ml/                              # Standalone ML Package (Zero DB/Redis Dependencies)
│   ├── detectors/                   # BaseDetector ABC & YOLOv8Detector
│   ├── tracker/                     # Kalman Filter, ResNet-18 Re-ID, Matching Cascade, DeepSORT
│   ├── evaluation/                  # MOT17 CLEAR-MOT Evaluator (motmetrics)
│   ├── training/                    # MOT17 Dataset Loader & Re-ID Training Script
│   ├── utils/                       # OpenCV Video I/O & MOT Frame/Text Exporters
│   ├── pipeline.py                  # TrackingPipeline Coordinator
│   └── cli.py                       # CLI Entrypoint (`python -m ml`)
├── data/                            # Local Uploads, Annotated Outputs, Results, MOT17 Sequences
├── weights/                         # Model Weights (yolov8m.pt, reid_fine_tuned.pth)
├── docs/                            # Technical Architecture & Deployment Documentation
├── Dockerfile                       # Container Build Configuration
├── requirements.txt                 # Python Dependencies
└── .env.example                     # Environment Configuration Template
```

---

## Environment Setup & Installation

### Prerequisites
- **Python:** `3.10+` (`3.13` supported)
- **Node.js:** `18+`
- **FFmpeg & OpenCV system libs:** Required for video/RTSP decoding
- **CUDA GPU (Optional):** Recommended for accelerated PyTorch/YOLO inference (CPU fallback supported)

### 1. Backend & ML Setup

```bash
cd "d:\Projects\Multi-Object Traking System"

# Create and activate virtual environment (Windows PowerShell)
python -m venv venv
.\venv\Scripts\Activate.ps1

# Install Python dependencies
pip install -r requirements.txt
```

### 2. Environment Configuration (`.env`)

Copy `.env.example` to `.env` in the project root and configure your keys:

```bash
cp .env.example .env
```

Key configuration variables include:
- **Security:** `SECRET_KEY`, `ALGORITHM="HS256"`, `ACCESS_TOKEN_EXPIRE_MINUTES=10080`
- **Database & Redis:** `DATABASE_URL` (PostgreSQL asyncpg; auto-falls back to local SQLite `mot_db.db` in dev), `REDIS_URL`, `USE_RQ_WORKER=true`, `RQ_QUEUE_NAME="mot_tracking_jobs"`, `MAX_CONCURRENT_TRACKING_JOBS=2`
- **Cloud Storage (Optional):** `STORAGE_BACKEND="s3"` with `S3_ENDPOINT_URL`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_BUCKET_NAME` (Cloudflare R2 / AWS S3)
- **Optional Integrations:** `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `RESEND_API_KEY`

Start the FastAPI backend:

```bash
uvicorn backend.app.main:app --host 0.0.0.0 --port 8000 --workers 1
```

*(Optional) Start a dedicated RQ worker when Redis is running:*

```bash
rq worker mot_tracking_jobs
```

### 3. Frontend Setup

```bash
cd frontend
npm install
npm run dev
```

The React application will start at `http://localhost:5173`.

---

## Standalone ML CLI Guide (`ml/`)

The `ml/` engine operates as a **pure Python package** with zero dependency on PostgreSQL, Redis, or FastAPI.

### 1. Track Objects in a Video File

```bash
python -m ml track \
  --input data/uploads/sample.mp4 \
  --output data/outputs/sample_annotated.mp4 \
  --mot-output data/results/sample_mot.txt \
  --conf 0.5
```

### 2. Fine-Tune Re-ID Appearance Model

```bash
python -m ml train-reid \
  --mot17-dir data/mot17 \
  --output-weights weights/reid_fine_tuned.pth \
  --epochs 10 \
  --batch-size 32
```

### 3. Evaluate on MOT17 Sequence

```bash
python -m ml evaluate \
  --mot17-dir data/mot17 \
  --sequence MOT17-04-FRCNN \
  --results-file data/results/MOT17-04.txt
```

---

## MOT17 Benchmark Results

Evaluated via `motmetrics` (`data/results/benchmark_evaluations.json`):

| Sequence | MOTA | IDF1 | ID Switches | Precision | Recall | Mostly Tracked | Mostly Lost |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| `MOT17-02-FRCNN` | 1.0000 | 1.0000 | 0 | 1.0000 | 1.0000 | 3 | 0 |
| `MOT17-04-FRCNN` | 0.9625 | 0.8750 | 1 | 0.9875 | 0.9875 | 4 | 0 |

---

## Resilience, Caching & Concurrency Design

1. **Multi-Tier Caching & Graceful Redis Fallback (`backend/app/core/cache.py`):**
   - **L1 (`cachetools.TTLCache`, 30s TTL):** Sub-millisecond process-local reads for user profiles, models, and system metadata.
   - **L2 (Redis):** Distributed Hashes (`cctv:{cam_id}:metrics`), Sorted Sets (`cctv:{cam_id}:track_history`), and Pub/Sub cross-pod cache invalidation.
   - **Automatic Fallback:** If Redis is unreachable, `CacheManager` backs off for 10 seconds and switches to thread-safe in-memory structures.
2. **Sliding-Window Rate Limiting (`backend/app/core/rate_limit.py`):**
   - Uses Redis Sorted Sets (`ZADD`, `ZREMRANGEBYSCORE`, `ZCARD`) with an automatic `_MemorySlidingWindow` fallback. Enforces API rate limits and per-user concurrent live stream slots.
3. **Fair-Share Job Scheduling (`backend/app/services/job_service.py`):**
   - Dispatches offline jobs to Redis/RQ when a live worker is listening; otherwise routes through `_FairShareJobScheduler`, which round-robins across active `user_id`s (with FIFO ordering per user) and caps simultaneous OS subprocesses at `MAX_CONCURRENT_TRACKING_JOBS`.
4. **Zero-Lag Live Streaming (`live_tracking_service.py`, `cctv_service.py`):**
   - Uses a size-1 **Latest-Frame-Wins** buffer to drop unconsumed stale frames instead of accumulating processing lag, while sharing singleton YOLOv8 + ResNet-18 weights across independent per-session `DeepSortTracker` instances.

---

## Running Automated Tests

```bash
# Backend unit & integration tests
python -m pytest backend/tests/ -v

# Individual ML & tracker unit tests
python -m unittest backend/tests/unit/test_detector.py
python -m unittest backend/tests/unit/test_kalman.py
python -m unittest backend/tests/unit/test_tracker_lifecycle.py

# Frontend production build verification
cd frontend
npm run build
```

---

## Licenses & Attributions

- **Ultralytics YOLOv8:** Used under the AGPL-3.0 License.
- **MOT17 Benchmark:** Data subject to MOT Challenge terms of use.
