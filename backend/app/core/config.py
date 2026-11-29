"""
Application configuration management using Pydantic Settings.
Reads environment variables from root or backend .env file.
"""

from typing import List, Optional
import os
from pydantic_settings import BaseSettings, SettingsConfigDict

# Sanitize corrupted machine-level CA bundle paths (e.g. broken PostgreSQL ca-bundle.crt)
for ca_var in ("CURL_CA_BUNDLE", "REQUESTS_CA_BUNDLE", "SSL_CERT_FILE"):
    ca_val = os.environ.get(ca_var)
    if ca_val and not os.path.isfile(ca_val):
        os.environ.pop(ca_var, None)


class Settings(BaseSettings):
    PROJECT_NAME: str = "Multi-Object Tracking System API"
    API_V1_STR: str = "/api/v1"
    SECRET_KEY: str = "dev-secret-key-change-in-production-123456789"
    ALGORITHM: str = "HS256"
    ACCESS_TOKEN_EXPIRE_MINUTES: int = 60 * 24 * 7  # 7 days

    # Database & Redis settings
    DATABASE_URL: str = "postgresql+asyncpg://postgres:postgres@localhost:5432/mot_db"
    REDIS_URL: str = "redis://localhost:6379/0"

    # Tracking Job Queue & Worker Concurrency
    USE_RQ_WORKER: bool = True
    RQ_QUEUE_NAME: str = "mot_tracking_jobs"
    MAX_CONCURRENT_TRACKING_JOBS: int = 2
    MAX_QUEUED_JOBS_PER_USER: int = 20

    # CORS
    BACKEND_CORS_ORIGINS: List[str] = ["http://localhost:5173", "http://localhost:3000", "http://127.0.0.1:5173"]

    # Paths
    UPLOAD_DIR: str = "data/uploads"
    OUTPUT_DIR: str = "data/outputs"
    RESULTS_DIR: str = "data/results"
    MOT17_DIR: str = "data/mot17"
    WEIGHTS_DIR: str = "weights"

    # ML Config
    YOLO_MODEL_PATH: str = "weights/yolov8m.pt"
    REID_BASE_WEIGHTS_PATH: str = "weights/reid_base.pth"
    REID_FINETUNED_WEIGHTS_PATH: str = "weights/reid_fine_tuned.pth"

    # Google OAuth (loaded from .env or environment variables)
    GOOGLE_CLIENT_ID: str = ""
    GOOGLE_CLIENT_SECRET: str = ""

    # Transactional Email & Password Recovery (Resend API)
    RESEND_API_KEY: str = ""
    EMAILS_FROM_EMAIL: str = "onboarding@resend.dev"
    EMAILS_FROM_NAME: str = "Multi-Object Tracking System (MOTS)"
    FRONTEND_BASE_URL: str = "http://localhost:5173"
    RESET_PASSWORD_EXPIRE_MINUTES: int = 15

    # Cloud Object Storage (Cloudflare R2 / AWS S3 / Backblaze B2 / MinIO)
    STORAGE_BACKEND: str = "local"  # "local" | "s3"
    S3_ENDPOINT_URL: str = ""
    S3_ACCESS_KEY_ID: str = ""
    S3_SECRET_ACCESS_KEY: str = ""
    S3_BUCKET_NAME: str = "mot-system-videos"
    S3_REGION: str = "auto"
    S3_PUBLIC_DOMAIN: str = ""

    # Cloud Storage Monitoring & 9 GB Free-Tier Alerting
    STORAGE_FREE_TIER_LIMIT_GB: float = 10.0
    STORAGE_WARNING_THRESHOLD_GB: float = 9.0
    STORAGE_ALERT_EMAIL: str = ""

    model_config = SettingsConfigDict(
        env_file=".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )


settings = Settings()
