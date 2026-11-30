# Multi-Object Tracking System (MOTS)

A complete, production-ready Multi-Object Tracking System built with FastAPI, React 19, YOLOv8, and DeepSORT. Implements end-to-end object detection, appearance re-identification, and multi-object tracking across offline videos, live webcams, RTSP CCTV streams, and MOT17 benchmark sequences.

## Features

- **Offline Video Tracking**: Upload videos directly to Cloudflare R2 / AWS S3 via pre-signed URLs and process them asynchronously in isolated OS worker processes
- **Live Webcam Tracking**: Real-time binary-framed WebSocket streaming (`/api/v1/live/ws`) with a size-1 Latest-Frame-Wins buffer and `<canvas>` overlay
- **Live CCTV / RTSP Tracking**: Multi-camera RTSP/HTTP stream ingestion over OpenCV FFmpeg TCP transport with HTTP Multipart MJPEG streaming
- **DeepSORT + YOLOv8 Pipeline**: YOLOv8 Medium (`yolov8m.pt`) detection paired with ResNet-18 128-D L2-normalized Re-ID embeddings, 8-state Kalman Filter, Matching Cascade, and Hungarian assignment
- **Track Lifecycle State Machine**: Validated `TENTATIVE` -> `CONFIRMED` -> `DELETED` transitions with configurable `n_init`, `max_age`, and cosine/IoU gating
- **MOT17 Benchmark Evaluation**: Automated CLEAR-MOT evaluation (`MOTA`, `IDF1`, `IDSW`, `Precision`, `Recall`, `Mostly Tracked`, `Mostly Lost`) via `motmetrics`
- **Fair-Share Job Scheduling**: Redis + RQ worker queue with automatic fallback to a bounded Round-Robin/FIFO subprocess scheduler
- **Multi-Tier Caching**: L1 process-local `TTLCache` (30s TTL) + L2 Redis Hashes/Sorted Sets/Pub-Sub with automatic thread-safe in-memory fallback
- **Authentication & Security**: Bcrypt password hashing, HS256 JWT tokens, Google OAuth 2.0, single-use password reset tokens, and sliding-window rate limiting
- **Cloud Storage & Quota Monitoring**: Cloudflare R2 / AWS S3 pre-signed uploads and downloads with automated 9 GB / 10 GB storage alerts via Resend

## Technology Stack

- **Backend**: FastAPI (Async ASGI / Uvicorn) with SQLAlchemy 2.0 Async ORM
- **Frontend**: React 19 + Vite 8.3 SPA (Custom Liquid Glass CSS, `lucide-react`)
- **Machine Learning**: PyTorch, Torchvision (ResNet-18), Ultralytics (YOLOv8m), OpenCV, SciPy, `motmetrics`
- **Database**: PostgreSQL 14+ (`asyncpg`) with automatic SQLite (`mot_db.db`) fallback in development
- **Queue & Cache**: Redis 6+/7+ + RQ (`rq`) with automatic in-memory fallback
- **File Storage**: Cloudflare R2 / AWS S3 (`boto3`) with local filesystem fallback (`data/`)
- **Email Service**: Resend API (HTTPS)
- **Testing**: `pytest` & `unittest`

## Prerequisites

- Python 3.10+ (3.13 supported)
- Node.js 18+
- PostgreSQL 14+ (optional in dev; SQLite fallback is automatic)
- Redis 6+ (optional in dev; in-memory fallback is automatic)
- FFmpeg & OpenCV system libraries (`ffmpeg`, `libgl1`, `libglib2.0-0` on Linux)

## PostgreSQL Setup (Production / Optional Dev)

### Windows

Install PostgreSQL from https://www.postgresql.org/download/windows/

Open PowerShell and create database and user:

```powershell
# Connect to PostgreSQL
psql -U postgres

# In psql prompt:
CREATE USER mot_user WITH PASSWORD 'your_password';
CREATE DATABASE mot_db OWNER mot_user;
GRANT ALL PRIVILEGES ON DATABASE mot_db TO mot_user;
\q
```

### Linux / Mac

```bash
# Create user
sudo -u postgres createuser mot_user

# Create database
sudo -u postgres createdb mot_db --owner=mot_user

# Set password
sudo -u postgres psql -c "ALTER USER mot_user WITH PASSWORD 'your_password';"
```

## Installation

### 1. Create Virtual Environment

```powershell
# Windows (PowerShell)
python -m venv venv
.\venv\Scripts\Activate.ps1
```

```bash
# Linux / Mac
python3 -m venv venv
source venv/bin/activate
```

### 2. Install Backend & ML Dependencies

```bash
pip install -r requirements.txt
```

### 3. Configure Environment

Copy `.env.example` to `.env` in the project root and update with your credentials:

```powershell
# Windows
copy .env.example .env
```

```bash
# Linux / Mac
cp .env.example .env
```

Edit `.env`:

```env
SECRET_KEY=your-secret-key-here-change-in-production
DATABASE_URL=postgresql+asyncpg://mot_user:your_password@localhost:5432/mot_db
REDIS_URL=redis://localhost:6379/0
STORAGE_BACKEND=local
YOLO_MODEL_PATH=weights/yolov8m.pt
```

### 4. Install Frontend Dependencies

```bash
cd frontend
npm install
cd ..
```

### 5. Run Development Servers

Start the FastAPI backend:

```bash
uvicorn backend.app.main:app --host 0.0.0.0 --port 8000 --workers 1
```

Start the React frontend (in a separate terminal):

```bash
cd frontend
npm run dev
```

Optional: Start a dedicated RQ worker when Redis is running:

```bash
rq worker mot_tracking_jobs
```

Access the application at: `http://localhost:5173`
Access API documentation at: `http://localhost:8000/docs`

## Standalone ML CLI

The `ml/` package has zero dependencies on FastAPI, PostgreSQL, or Redis and can be executed directly from the terminal:

```bash
# Track objects in a video file
python -m ml track --input data/uploads/sample.mp4 --output data/outputs/sample_annotated.mp4 --mot-output data/results/sample_mot.txt --conf 0.5

# Fine-tune Re-ID appearance model on MOT17
python -m ml train-reid --mot17-dir data/mot17 --output-weights weights/reid_fine_tuned.pth --epochs 10 --batch-size 32

# Evaluate tracking output against MOT17 ground truth
python -m ml evaluate --mot17-dir data/mot17 --sequence MOT17-04-FRCNN --results-file data/results/MOT17-04.txt
```

## Testing

Run all backend tests:

```bash
python -m pytest backend/tests/ -v
```

Run individual ML and tracker unit tests:

```bash
python -m unittest backend/tests/unit/test_detector.py
python -m unittest backend/tests/unit/test_kalman.py
python -m unittest backend/tests/unit/test_tracker_lifecycle.py
```

Verify frontend production build:

```bash
cd frontend
npm run build
```

## Project Structure

```text
Multi-Object Traking System/
├── backend/
│   ├── app/
│   │   ├── api/                 # HTTP & WebSocket routers (auth, video, jobs, live, cctv, benchmark, health)
│   │   ├── services/            # Business logic (job dispatch, live/CCTV streaming, storage monitor, email)
│   │   ├── repositories/        # Async SQLAlchemy data access objects
│   │   ├── models/              # ORM models (User, Video, TrackingJob, TrackResult, MOT17Evaluation)
│   │   ├── schemas/             # Pydantic request/response schemas
│   │   ├── core/                # Config, JWT/bcrypt security, L1/L2 cache, rate limiter, S3 storage
│   │   ├── db/                  # Async PostgreSQL engine & SQLite fallback
│   │   └── workers/             # Process-isolated tracking_worker.py & RQ entrypoint
│   └── tests/                   # Unit and integration tests
├── ml/
│   ├── detectors/               # BaseDetector ABC & YOLOv8Detector
│   ├── tracker/                 # Kalman filter, ResNet-18 Re-ID, Matching Cascade, DeepSORT
│   ├── evaluation/              # CLEAR-MOT evaluator (motmetrics)
│   ├── training/                # MOT17 Re-ID dataset & training script
│   ├── utils/                   # OpenCV VideoReader/VideoWriter & MOT exporters
│   ├── pipeline.py              # End-to-end TrackingPipeline orchestrator
│   └── cli.py                   # Standalone CLI entrypoint
├── frontend/
│   ├── src/
│   │   ├── api/                 # REST fetch client & WebSocket helper
│   │   ├── components/          # Shared UI components
│   │   ├── pages/               # Login, Dashboard, UploadVideo, TrackingViewer, History,
│   │   │                        # LiveWebcamMOT, CCTVLiveTracking, MOT17Benchmark, Profile, Settings
│   │   ├── App.jsx              # Client router & layout
│   │   └── index.css            # Dark Mode Liquid Glass CSS
│   └── dist/                    # Production static bundle (~514 KB)
├── data/                        # Local uploads, annotated outputs, benchmark results, MOT17 sequences
├── weights/                     # Pre-trained weights (yolov8m.pt)
├── docs/                        # Tech Stack & Deployment Guide
├── Dockerfile
├── requirements.txt
└── README.md
```

## Tracking Modes

### Offline Video Tracking
- Browser requests a 15-minute pre-signed PUT URL (`POST /api/v1/videos/upload-url`) and uploads directly to Cloudflare R2 / S3
- `POST /api/v1/jobs` validates admission limits (max 20 active/queued jobs per user) and creates a `TrackingJob`
- Dispatched to Redis/RQ (`mot_tracking_jobs`) or bounded Fair-Share subprocess scheduler (`MAX_CONCURRENT_TRACKING_JOBS=2`)
- Isolated worker runs `YOLOv8m -> ResNet-18 Re-ID -> DeepSORT` and uploads annotated `.mp4` + MOT `.txt` back to R2/S3

### Live Webcam Tracking
- Browser connects via binary WebSocket (`/api/v1/live/ws?token=<JWT>`)
- Sends JPEG frames with a 16-byte header (`frame_id`, `client_timestamp_ms`, `payload_len`)
- Server uses a size-1 Latest-Frame-Wins buffer and returns lightweight JSON bounding-box coordinates for `<canvas>` rendering

### Live CCTV / RTSP Tracking
- Backend worker connects directly to `rtsp://` (with `rtsp_transport;tcp`), `http://`, or `sample` streams
- Drains buffered frames for zero lag, runs shared YOLOv8m/ResNet-18 + per-camera DeepSORT, and serves annotated HTTP Multipart MJPEG (`/api/v1/cctv/stream/{camera_id}`)

## Track & Job States

### Tracking Job States
- `QUEUED` -> Waiting in RQ or Fair-Share scheduler
- `PROCESSING` -> Running in isolated ML worker subprocess
- `COMPLETED` -> Annotated video & MOT `.txt` saved
- `FAILED` -> Error captured without affecting API server

### DeepSORT Track Lifecycle States
- `TENTATIVE` -> Newly detected object (grace period: `max_tentative_age = 3` frames)
- `CONFIRMED` -> Promoted after `n_init = 3` consecutive hits
- `DELETED` -> Purged after `max_age = 30` consecutive missed frames

## Key Features

### DeepSORT Data Association
- **Stage 1 (Matching Cascade)**: Matches confirmed tracks by `time_since_update` using Cosine distance on 128-D L2-normalized ResNet-18 features (`max_cosine_distance = 0.2`) and Hungarian assignment
- **Stage 2 (Spatial IoU Fallback)**: Matches remaining detections and tentative/recent tracks using IoU distance (`max_iou_distance = 0.7`, minimum 30% overlap)

### MOT17 Benchmark Results
Evaluated on local sequences (`data/results/benchmark_evaluations.json`):
- `MOT17-02-FRCNN`: MOTA `1.0000`, IDF1 `1.0000`, IDSW `0`, Precision `1.0000`, Recall `1.0000`
- `MOT17-04-FRCNN`: MOTA `0.9625`, IDF1 `0.8750`, IDSW `1`, Precision `0.9875`, Recall `0.9875`

### Fair-Share Job Scheduling
- Enforces FIFO order per user and Round-Robin scheduling across different `user_id`s so bulk uploads by one user cannot starve others

## Security

- HS256 JWT authentication and bcrypt password hashing
- Optional Google OAuth 2.0 and single-use password reset tokens
- Sliding-window rate limiting (Redis Sorted Sets with in-memory fallback)
- Concurrent live stream slot enforcement (max 2 active streams per user)
- Pre-signed R2/S3 URLs (15-minute upload expiry) so storage credentials never reach the browser
- RTSP credential masking (`rtsp://***:***@...`) in logs and UI responses

## Known Limitations

- **Single-Worker Live/CCTV State**: In-memory Latest-Frame-Wins buffers for WebSocket and CCTV streams require `--workers 1` or sticky sessions behind a load balancer.
- **CPU Inference Throughput**: High-resolution 1080p multi-camera streams perform significantly faster with a CUDA GPU (`4-10x` speedup over CPU).
- **MOT17 Local Subset**: Included MOT17 evaluation results reflect the local sequences stored in `data/mot17/`.

## Production Deployment

For production deployment (see [docs/TECH_STACK_AND_DEPLOYMENT_GUIDE.md](docs/TECH_STACK_AND_DEPLOYMENT_GUIDE.md)):

- Replace `SECRET_KEY` with a strong 64-character random secret
- Configure `BACKEND_CORS_ORIGINS` in `backend/app/main.py` for your production frontend domain
- Use PostgreSQL 14+ and Redis 6+/7+
- Set `STORAGE_BACKEND=s3` with Cloudflare R2 / AWS S3 and configure bucket CORS (`PUT`, `GET`)
- Deploy the 514 KB `frontend/dist/` static bundle to a CDN (Vercel / Cloudflare Pages / Netlify)
- Deploy the FastAPI backend + ML worker on a container/VM with at least 4–8 GB RAM (or NVIDIA GPU with 8+ GB VRAM)
- Serve over HTTPS (`wss://` required for browser webcam `getUserMedia()`)

## License

- **Ultralytics YOLOv8**: Used under the AGPL-3.0 License.
- **MOT17 Benchmark**: Data subject to MOT Challenge terms of use.
