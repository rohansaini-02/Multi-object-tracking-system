# Multi-Object Tracking System (MOTS) — Tech Stack, Models, Sizing & Deployment Guide

> **Audience:** Backend, Frontend, ML, and DevOps Engineers  
> **Purpose:** Complete technical specification for deploying MOTS to any cloud or self-hosted platform (Docker/VPS, AWS, GCP, Render, Railway, Vercel/Cloudflare Pages). Covers exact tech stack, AI/ML models, measured bundle sizes, RAM/CPU/GPU requirements, and environment configuration.

---

## 1. System Architecture Overview

The **Multi-Object Tracking System (MOTS)** is a full-stack Computer Vision platform supporting:
1. **Offline Video Tracking:** Upload videos, run decoupled DeepSORT + YOLOv8 inference in isolated OS worker processes, and inspect annotated videos + MOT Challenge (`frame, id, bbox, conf`) outputs.
2. **Live Webcam Tracking:** Real-time binary-framed WebSocket streaming (`/api/v1/live/ws`) using a Latest-Frame-Wins buffer.
3. **Live CCTV / RTSP Tracking:** Multi-camera RTSP/HTTP stream ingestion (`/api/v1/cctv/...`) using OpenCV FFmpeg TCP transport.
4. **MOT17 Benchmark Evaluation:** Automated CLEAR-MOT evaluation (`MOTA`, `IDF1`, `IDSW`, `FP`, `FN`) against MOT17 ground truth.

```text
┌─────────────────────────────────────────────────────────────┐
│                    Frontend (React 19 SPA)                  │
│   Vite 8.3  •  lucide-react  •  Custom Liquid Glass CSS     │
│   Production Bundle: ~514 KB (0.50 MB) static files         │
└──────────────┬──────────────────────────────┬───────────────┘
               │ HTTPS REST / JWT             │ WSS Binary Frames
               ▼                              ▼
┌─────────────────────────────────────────────────────────────┐
│                 FastAPI Async API Server                    │
│  Uvicorn  •  RateLimitMiddleware  •  L1 TTLCache  •  Auth   │
└──────┬──────────────────────┬───────────────────────┬───────┘
       │                      │                       │
       ▼                      ▼                       ▼
┌──────────────┐     ┌─────────────────┐     ┌────────────────┐
│ PostgreSQL   │     │ Redis / RQ      │     │ Object Storage │
│ (asyncpg /   │     │ (L2 Cache,      │     │ Local Disk or  │
│ SQLAlchemy)  │     │ Pub/Sub, Queue) │     │ Cloudflare R2/ │
└──────────────┘     └────────┬────────┘     │ AWS S3 (boto3) │
                              │              └────────────────┘
                              ▼
             ┌─────────────────────────────────┐
             │  Isolated Tracking Worker (OS)  │
             │  backend/app/workers/           │
             │  tracking_worker.py -> ml/      │
             │  YOLOv8m + ResNet-18 Re-ID +    │
             │  DeepSORT (Kalman + Hungarian)  │
             └─────────────────────────────────┘
```

---

## 2. AI / ML Models & Algorithms Used

| Role | Model / Algorithm | Details & Weights |
| :--- | :--- | :--- |
| **Object Detector** | **YOLOv8 Medium (`yolov8m.pt`)** | Ultralytics YOLOv8 (COCO 80-class pretrained). Weights file `weights/yolov8m.pt` is **49.7 MB** (`52,136,884` bytes). Default inference size `imgsz=480`; configurable `conf_threshold` (`0.5` default in worker/CLI, `0.45` in CCTV) and `target_classes`. |
| **Appearance Re-ID** | **ResNet-18 (`Net` CNN)** | `torchvision.models.resnet18(weights=ResNet18_Weights.DEFAULT)` backbone (~44.7 MB ImageNet weights) + `nn.Linear(512, 128)` projection head outputting **128-D L2-normalized** embeddings from `128 × 64` RGB crops. Uses deterministic seed `REID_PROJECTION_SEED = 20240517`, or loads custom fine-tuned `.pth` weights (`weights/reid_fine_tuned.pth`). |
| **Multi-Object Tracker** | **DeepSORT (`DeepSortTracker`)** | 8-state Kalman Filter `[x, y, a, h, vx, vy, va, vh]` + Matching Cascade using cosine appearance distance (`max_cosine_distance = 0.2`) + Hungarian algorithm (`scipy.optimize.linear_sum_assignment`) spatial IoU fallback (`DEFAULT_MAX_IOU_DISTANCE = 0.7`). Track lifecycle: `TENTATIVE` → `CONFIRMED` (`n_init=3`) → `DELETED` (`max_age=30`). |
| **Benchmarking** | **CLEAR-MOT (`motmetrics`)** | Evaluates `MOTA`, `IDF1`, `IDSW`, `FP`, `FN` against MOT17 ground-truth sequences. |

---

## 3. Complete Tech Stack

### 3.1 Frontend (`frontend/`)
| Layer | Technology / Package | Version | Purpose |
| :--- | :--- | :--- | :--- |
| **UI Framework** | React (`react`, `react-dom`) | `^19.2.8` | Single Page Application (SPA) |
| **Bundler / Dev** | Vite (`vite`, `@vitejs/plugin-react`) | `^8.3.0` / `^6.1.1` | Production static bundler (`frontend/dist/`) & dev server |
| **Icons** | `lucide-react` | `^1.52.0` | UI iconography |
| **Styling** | Vanilla CSS (`src/index.css`) | — | Custom Dark Mode / Liquid Glass CSS variables (`Inter` & `IBM Plex Mono`) |
| **Linter** | `oxlint` | `^1.81.0` | Static code analysis |
| **API / Streaming** | Native `fetch` + `WebSocket` (`src/api/client.js`) | — | REST client with `AbortController` timeouts & binary webcam frame streaming |

### 3.2 Backend (`backend/`)
| Layer | Technology / Package | Version | Purpose |
| :--- | :--- | :--- | :--- |
| **API Framework** | FastAPI | `>=0.110.0` | Async REST API + WebSocket server (`/api/v1`) |
| **ASGI Server** | `uvicorn[standard]` | `>=0.28.0` | Production ASGI HTTP/WebSocket server |
| **Config & Schemas** | `pydantic` / `pydantic-settings` | `>=2.6.0` / `>=2.2.0` | Schema validation & `.env` settings |
| **Database ORM** | `sqlalchemy[asyncio]` + `asyncpg` + `psycopg2-binary` | `>=2.0.28` / `>=0.29.0` | Async PostgreSQL pooling (`pool_size=25`, `max_overflow=50`) + automatic SQLite fallback (`sqlite+aiosqlite`) |
| **Migrations** | `alembic` | `>=1.11.0` | Database schema migrations |
| **Caching & Queue** | `cachetools` (`TTLCache`) + `redis` + `rq` | `>=5.3.0` / `>=5.0.3` / `>=1.16.0` | L1 RAM cache (30s TTL), L2 Redis Hashes/ZSets, Pub/Sub invalidation, sliding-window rate limiter, RQ job queue |
| **Auth & Security** | `pyjwt[crypto]` + `passlib[bcrypt]` | `>=2.8.0` / `>=1.7.4` | HS256 JWT, bcrypt passwords, Google OAuth 2.0, single-use reset tokens |
| **Cloud Storage** | `boto3` | `>=1.34.0` | Cloudflare R2 / AWS S3 / Backblaze B2 / MinIO pre-signed uploads & downloads |
| **HTTP Client** | `httpx` + `python-multipart` | `>=0.24.0` / `>=0.0.9` | Resend transactional emails, OAuth, multipart video uploads |

### 3.3 Machine Learning (`ml/` & `backend/app/ml/`)
| Layer | Technology / Package | Version | Purpose |
| :--- | :--- | :--- | :--- |
| **DL Runtime** | `torch` + `torchvision` | `>=2.0.0` / `>=0.15.0` | Neural network inference (CUDA GPU or CPU) |
| **Detection** | `ultralytics` | `>=8.0.0` | YOLOv8 model loading & inference |
| **Vision & Math** | `opencv-python`, `pillow`, `numpy`, `scipy` | `>=4.8.0`, `>=9.5.0`, `>=1.24.0`, `>=1.10.0` | Video I/O, RTSP capture, Kalman filter, Hungarian assignment |
| **Evaluation** | `motmetrics` | `>=1.4.0` | MOT17 CLEAR-MOT metrics |

---

## 4. Bundle Size & Disk Footprint

### 4.1 Measured Workspace Sizes (Exact)
| Artifact / Directory | Measured Size | Breakdown |
| :--- | :--- | :--- |
| **Frontend Production Bundle (`frontend/dist/`)** | **514.4 KB (0.50 MB)** (`526,753` B) | `index-*.js`: `491.7 KB` (`503,513` B) • `index-*.css`: `8.0 KB` (`8,205` B) • `favicon.svg` + `icons.svg` + `index.html`: `14.7 KB` |
| **YOLOv8m Weights (`weights/yolov8m.pt`)** | **49.7 MB** (`52,136,884` B) | Pre-trained Ultralytics YOLOv8 Medium weights |
| **ResNet-18 Weights (`ResNet18_Weights.DEFAULT`)** | **~44.7 MB** (cached at runtime) | Downloaded from PyTorch Hub on first run unless pre-cached in `~/.cache/torch/` or overridden by `reid_fine_tuned.pth` |
| **Source Code (`backend/` + `ml/` + `frontend/src/`)** | **~7.0 MB** | `backend/` (incl. tests): `6.42 MB` • `frontend/src/`: `532 KB` • `ml/`: `76 KB` |

### 4.2 Container / Deployment Slug Size (Estimated)
Because PyTorch (`torch` + `torchvision`) is the largest dependency, your backend container/slug size depends heavily on CPU vs. GPU build:
- **CPU-Only Backend Image** (Python 3.11-slim + `torch` CPU wheel + `ultralytics` + `opencv-python-headless` + weights): **~1.2 GB – 1.8 GB** on disk.
- **CUDA GPU Backend Image** (NVIDIA CUDA runtime + `torch` CUDA wheel + `ultralytics` + `opencv-python` + weights): **~4.5 GB – 6.5 GB** on disk.
- **Frontend Static Hosting:** **< 1 MB** (only `frontend/dist/` is deployed).

> **Platform Tip:** Many PaaS free/hobby tiers (e.g., Heroku 500 MB slug limit, Vercel serverless 250 MB limit) **cannot** host the Python ML backend due to PyTorch's size. Deploy the **Frontend** to a static host (Vercel / Cloudflare Pages / Netlify / Nginx) and deploy the **Backend + ML Worker** to a container/VM platform with ≥ 10 GB ephemeral/container disk (e.g., AWS EC2/ECS, GCP Cloud Run/GCE, DigitalOcean Droplet/App Platform, Railway, Render Docker, or RunPod).

---

## 5. RAM, CPU & GPU Requirements (Deployment Sizing)

### 5.1 Memory (RAM) Breakdown by Process
> **Important Codebase Note:** Currently, `backend/app/api/health.py` imports `torch` at module top-level, and `live_tracking_service.py` / `cctv_service.py` load `YOLOv8Detector` + `ReidFeatureExtractor` in-process when live/CCTV streams run. Offline video tracking jobs spawn separate OS subprocesses (`backend/app/workers/tracking_worker.py`), up to `MAX_CONCURRENT_TRACKING_JOBS=2` simultaneously.

| Component / Process | Estimated RAM Usage | Notes |
| :--- | :--- | :--- |
| **Frontend (Static SPA)** | **0 MB** server RAM | Served as static files from CDN/Nginx (`514 KB`). |
| **FastAPI API Process (Idle)** | **~350 – 550 MB** | FastAPI + SQLAlchemy + Redis client + `torch` import in `health.py`. |
| **FastAPI Process (Active Live Webcam / CCTV)** | **~1.2 – 2.2 GB** | Adds loaded `yolov8m.pt` + `ResNet-18` models + OpenCV JPEG/frame buffers. |
| **Offline ML Tracking Worker (per job)** | **~1.0 – 2.0 GB** | Dedicated subprocess loading PyTorch + YOLOv8m + ResNet-18 + video frames. With `MAX_CONCURRENT_TRACKING_JOBS=2`, 2 concurrent jobs use **~2.0 – 4.0 GB**. |
| **PostgreSQL 14+** | **~256 MB – 1 GB** | Managed DB recommended; minimal storage needed (MOT bounding-box files live in S3/disk, not SQL). |
| **Redis 6+/7+** | **~128 – 512 MB** | Used for L2 cache, rate limiting, Pub/Sub, and RQ queue. |

### 5.2 Recommended Deployment Tiers
| Deployment Profile | Specs | Suitable For |
| :--- | :--- | :--- |
| **Minimum (Single-Server Dev/Staging, CPU)** | **2 vCPU, 4 GB RAM, 15 GB Disk** | Testing & low-traffic demos (`MAX_CONCURRENT_TRACKING_JOBS=1`). **Do not use 512 MB or 1 GB RAM instances**—PyTorch + YOLOv8m will OOM-crash. |
| **Recommended Production (Single VM / Container, CPU)** | **4–8 vCPU, 8 GB RAM, 30+ GB Disk** | Running FastAPI + 2 concurrent tracking workers + Live/CCTV on CPU (with external managed PostgreSQL & Redis). |
| **Recommended Production (GPU-Accelerated)** | **4+ vCPU, 8–16 GB RAM, NVIDIA GPU (8+ GB VRAM)** | Real-time Live Webcam / multi-camera CCTV and fast 1080p video tracking (4–10x faster than CPU). |

---

## 6. External Services & System Prerequisites

### 6.1 Required & Optional External Services
| Service | Status | Purpose |
| :--- | :--- | :--- |
| **PostgreSQL 14+** | **Required (Prod)** | Primary database (auto-falls back to local SQLite `mot_db.db` in dev if unreachable). |
| **Redis 6+ / 7+** | **Required (Multi-Pod Prod)** | L2 cache, Pub/Sub invalidation, sliding-window rate limiting, stream concurrency leases, RQ queue (has in-memory fallback for single-node dev). |
| **Cloudflare R2 / AWS S3** | **Recommended (Prod)** | Set `STORAGE_BACKEND="s3"` for zero-disk tracking & direct browser pre-signed uploads/streaming. Built-in 9 GB / 10 GB free-tier usage monitor. |
| **Resend API** | **Optional** | HTTPS (Port 443) transactional emails for password resets & 9 GB storage alerts. |
| **Google OAuth 2.0** | **Optional** | Google Sign-In (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`). |

### 6.2 OS / System Libraries (Linux / Docker)
- **Python:** `3.10+` (`3.13` supported)
- **Node.js:** `18+` (build-time only for `frontend/dist/`)
- **Linux System Packages:** `ffmpeg`, `libgl1`, `libglib2.0-0` (required by `opencv-python` and RTSP TCP decoding)
- **Network Ports:**
  - Frontend: `80` / `443` (HTTPS required in production for browser webcam `getUserMedia()` & `wss://` WebSockets)
  - Backend API & WebSockets: `8000` (behind reverse proxy like Nginx/Caddy/ALB)
  - PostgreSQL: `5432`, Redis: `6379`

---

## 7. Environment Variables (`.env`)

### 7.1 Backend Root `.env` (Template: `.env.example`)
```env
# Application & Security
PROJECT_NAME="Multi-Object Tracking System API"
API_V1_STR="/api/v1"
SECRET_KEY="<strong-random-64-char-secret>"
ALGORITHM="HS256"
ACCESS_TOKEN_EXPIRE_MINUTES=10080
BACKEND_CORS_ORIGINS=["https://your-frontend-domain.com"]
FRONTEND_BASE_URL="https://your-frontend-domain.com"

# Database & Redis
DATABASE_URL="postgresql+asyncpg://user:password@db-host:5432/mot_db"
REDIS_URL="redis://redis-host:6379/0"
USE_RQ_WORKER=true
RQ_QUEUE_NAME="mot_tracking_jobs"
MAX_CONCURRENT_TRACKING_JOBS=2
MAX_QUEUED_JOBS_PER_USER=20

# Paths & Model Weights
UPLOAD_DIR="data/uploads"
OUTPUT_DIR="data/outputs"
RESULTS_DIR="data/results"
MOT17_DIR="data/mot17"
WEIGHTS_DIR="weights"
YOLO_MODEL_PATH="weights/yolov8m.pt"
REID_BASE_WEIGHTS_PATH="weights/reid_base.pth"
REID_FINETUNED_WEIGHTS_PATH="weights/reid_fine_tuned.pth"

# Cloud Storage (Cloudflare R2 / S3)
STORAGE_BACKEND="s3"
S3_ENDPOINT_URL="https://<account-id>.r2.cloudflarestorage.com"
S3_ACCESS_KEY_ID="<r2-access-key>"
S3_SECRET_ACCESS_KEY="<r2-secret-key>"
S3_BUCKET_NAME="mot-system-videos"
S3_REGION="auto"
S3_PUBLIC_DOMAIN=""
STORAGE_FREE_TIER_LIMIT_GB=10.0
STORAGE_WARNING_THRESHOLD_GB=9.0
STORAGE_ALERT_EMAIL="admin@yourdomain.com"

# Optional: Google OAuth & Resend Email
GOOGLE_CLIENT_ID=""
GOOGLE_CLIENT_SECRET=""
RESEND_API_KEY=""
EMAILS_FROM_EMAIL="noreply@yourdomain.com"
EMAILS_FROM_NAME="Multi-Object Tracking System (MOTS)"
RESET_PASSWORD_EXPIRE_MINUTES=15
```

### 7.2 Frontend Build Env (`frontend/.env`)
```env
VITE_BACKEND_BASE_URL="https://api.yourdomain.com"
```

---

## 8. Build, Run & Pre-Deployment Checklist

### 8.1 Build & Start Commands
```bash
# Backend
python -m venv venv
source venv/bin/activate
pip install -r backend/requirements.txt
pip install boto3>=1.34.0   # Required if STORAGE_BACKEND="s3" (listed in root requirements.txt)
uvicorn backend.app.main:app --host 0.0.0.0 --port 8000 --workers 1

# Frontend
cd frontend
npm ci
npm run build               # Outputs 514 KB static bundle to frontend/dist/
```

### 8.2 Critical Pre-Deployment Action Items for Developers
1. **Update CORS Origins in `backend/app/main.py`:** `CORSMiddleware` currently hardcodes `localhost` origins (`allow_origins=[...]`); update it to use `settings.BACKEND_CORS_ORIGINS` before deploying to a live domain.
2. **Replace `SECRET_KEY`:** Never deploy with the default `dev-secret-key-change-in-production-123456789`.
3. **Install `boto3` when using R2/S3:** `boto3>=1.34.0` is in root `requirements.txt` but omitted from `backend/requirements.txt`—ensure it is installed in the backend container.
4. **Pre-cache `ResNet18_Weights.DEFAULT` (Optional):** In air-gapped containers, pre-download PyTorch Hub ResNet-18 weights into `~/.cache/torch/hub/checkpoints/` or provide `weights/reid_fine_tuned.pth`.
5. **Use Sticky Sessions or `--workers 1` for Live/CCTV:** Active WebSocket (`/api/v1/live/ws`) and CCTV (`/api/v1/cctv/...`) frame buffers live in process memory.
6. **Configure R2/S3 Bucket CORS:** Allow `PUT` and `GET` from your production frontend domain for direct browser uploads and video playback.
7. **Verify Health Endpoint:** Confirm `GET /api/v1/health` returns `{"status": "ok", ...}`.
