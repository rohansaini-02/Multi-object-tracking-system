# Stage 1: Build the React + Vite frontend bundle
FROM node:20-slim AS frontend-builder

WORKDIR /app/frontend
COPY frontend/package*.json ./
RUN npm ci

COPY frontend/ ./
RUN npm run build


# Stage 2: Python backend + ML runtime + built SPA
FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PYTHONPATH=/app \
    PORT=8080 \
    YOLO_CONFIG_DIR=/tmp/ultralytics

WORKDIR /app

# System libraries for OpenCV, FFmpeg video transcoding, and healthchecks
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    libgl1 \
    libglib2.0-0 \
    && rm -rf /var/lib/apt/lists/*

# Install CPU-only PyTorch first to keep the Cloud Run image compact and fast to pull
RUN pip install --no-cache-dir --upgrade pip && \
    pip install --no-cache-dir torch torchvision --index-url https://download.pytorch.org/whl/cpu

# Install backend Python dependencies
COPY backend/requirements.txt ./backend/requirements.txt
RUN pip install --no-cache-dir -r backend/requirements.txt

# Copy backend code, top-level ML packages, weights directory, and built frontend assets
COPY backend/ ./backend/
COPY ml/ ./ml/
COPY modules/ ./modules/
COPY weights/ ./weights/
COPY --from=frontend-builder /app/frontend/dist ./frontend/dist

# Ensure runtime directories exist and pre-cache yolov8m.pt if not already present
RUN mkdir -p data/uploads data/outputs data/results data/mot17 weights /tmp/ultralytics && \
    python -c "import os; from ultralytics import YOLO; os.path.isfile('weights/yolov8m.pt') or YOLO('weights/yolov8m.pt')"

EXPOSE 8080

# Single worker required so in-memory Live/CCTV session managers and fair-share job queue stay consistent
CMD ["sh", "-c", "uvicorn backend.app.main:app --host 0.0.0.0 --port ${PORT:-8080} --workers 1"]
