"""
Universal Object Storage Adapter (Local Disk + S3 / Cloudflare R2).

Provides a unified abstraction for storing, streaming, and deleting video assets
and tracking artifacts across:
  - Local Filesystem (`STORAGE_BACKEND="local"`)
  - Cloudflare R2 / AWS S3 / Backblaze B2 / MinIO (`STORAGE_BACKEND="s3"`)

All S3 object references stored in the database use the canonical URI scheme
`s3://<object_key>` (e.g. `s3://uploads/<user_id>/<uuid>_clip.mp4`), keeping
local filesystem paths and cloud object keys unambiguously distinguishable.
"""

import logging
import os
import shutil
from abc import ABC, abstractmethod
from typing import Dict, Optional
from urllib.parse import quote

from backend.app.core.config import settings

logger = logging.getLogger(__name__)

S3_URI_PREFIX = "s3://"


def is_s3_uri(path: Optional[str]) -> bool:
    """Return True if `path` is a canonical S3/R2 object URI."""
    return bool(path) and str(path).startswith(S3_URI_PREFIX)


def make_s3_uri(object_key: str) -> str:
    """Wrap an object key into canonical `s3://<key>` form."""
    clean = str(object_key).lstrip("/")
    return f"{S3_URI_PREFIX}{clean}"


def parse_s3_key(path_or_key: str) -> str:
    """Extract the bare S3 object key from `s3://<key>` or a raw key."""
    if str(path_or_key).startswith(S3_URI_PREFIX):
        return str(path_or_key)[len(S3_URI_PREFIX) :].lstrip("/")
    return str(path_or_key).lstrip("/")


class StorageBackend(ABC):
    """Abstract interface implemented by Local and S3/R2 storage providers."""

    is_cloud: bool = False

    @abstractmethod
    def upload_file(
        self, local_path: str, object_key: str, content_type: Optional[str] = None
    ) -> str:
        """Persist a local file into storage and return its canonical stored path/URI."""

    @abstractmethod
    def download_file(self, path_or_key: str, local_dest: str) -> str:
        """Download or copy an object to `local_dest` and return `local_dest`."""

    @abstractmethod
    def delete_object(self, path_or_key: str) -> bool:
        """Delete an object if it exists. Returns True if deleted or absent."""

    @abstractmethod
    def exists(self, path_or_key: str) -> bool:
        """Return True if the object currently exists in storage."""

    @abstractmethod
    def get_object_size(self, path_or_key: str) -> Optional[int]:
        """Return size in bytes if object exists, else None."""

    @abstractmethod
    def get_bucket_usage(self) -> Dict[str, int]:
        """Return {'used_bytes': int, 'object_count': int} across storage."""

    def generate_presigned_put_url(
        self, object_key: str, content_type: str = "video/mp4", expires_in: int = 900
    ) -> Optional[str]:
        """Return a pre-signed PUT URL for direct browser uploads, or None if local."""
        return None

    def generate_presigned_get_url(
        self,
        path_or_key: str,
        filename: Optional[str] = None,
        inline: bool = True,
        expires_in: int = 3600,
    ) -> Optional[str]:
        """Return a pre-signed GET URL for direct streaming/downloading, or None if local."""
        return None


class LocalStorageBackend(StorageBackend):
    """Local filesystem storage backend (development / fallback mode)."""

    is_cloud: bool = False

    def _resolve_local_path(self, path_or_key: str) -> str:
        if os.path.isabs(path_or_key):
            return path_or_key
        key = parse_s3_key(path_or_key)
        return os.path.abspath(os.path.join(settings.UPLOAD_DIR, key))

    def upload_file(
        self, local_path: str, object_key: str, content_type: Optional[str] = None
    ) -> str:
        dest_path = self._resolve_local_path(object_key)
        os.makedirs(os.path.dirname(dest_path), exist_ok=True)
        if os.path.abspath(local_path) != dest_path:
            shutil.copy2(local_path, dest_path)
        return dest_path

    def download_file(self, path_or_key: str, local_dest: str) -> str:
        src = self._resolve_local_path(path_or_key)
        if not os.path.isfile(src):
            raise FileNotFoundError(f"Local storage file not found: {src}")
        os.makedirs(os.path.dirname(os.path.abspath(local_dest)), exist_ok=True)
        if os.path.abspath(src) != os.path.abspath(local_dest):
            shutil.copy2(src, local_dest)
        return local_dest

    def delete_object(self, path_or_key: str) -> bool:
        target = self._resolve_local_path(path_or_key)
        try:
            if os.path.isfile(target):
                os.remove(target)
            return True
        except OSError as exc:
            logger.warning("Failed to delete local file '%s': %s", target, exc)
            return False

    def exists(self, path_or_key: str) -> bool:
        return os.path.isfile(self._resolve_local_path(path_or_key))

    def get_object_size(self, path_or_key: str) -> Optional[int]:
        target = self._resolve_local_path(path_or_key)
        return os.path.getsize(target) if os.path.isfile(target) else None

    def get_bucket_usage(self) -> Dict[str, int]:
        total_bytes = 0
        count = 0
        seen_dirs = set()
        for folder in (settings.UPLOAD_DIR, settings.OUTPUT_DIR, settings.RESULTS_DIR):
            abs_dir = os.path.abspath(folder)
            if abs_dir in seen_dirs or not os.path.isdir(abs_dir):
                continue
            seen_dirs.add(abs_dir)
            for root, _, files in os.walk(abs_dir):
                for fname in files:
                    fpath = os.path.join(root, fname)
                    try:
                        total_bytes += os.path.getsize(fpath)
                        count += 1
                    except OSError:
                        pass
        return {"used_bytes": total_bytes, "object_count": count}


class S3StorageBackend(StorageBackend):
    """
    S3-compatible cloud storage backend supporting Cloudflare R2, AWS S3,
    Backblaze B2, and MinIO via boto3.
    """

    is_cloud: bool = True

    def __init__(
        self,
        endpoint_url: Optional[str] = None,
        access_key_id: Optional[str] = None,
        secret_access_key: Optional[str] = None,
        bucket_name: Optional[str] = None,
        region_name: Optional[str] = None,
        public_domain: Optional[str] = None,
    ):
        import boto3
        from botocore.config import Config

        self.endpoint_url = (endpoint_url or settings.S3_ENDPOINT_URL).strip()
        self.access_key_id = (access_key_id or settings.S3_ACCESS_KEY_ID).strip()
        self.secret_access_key = (secret_access_key or settings.S3_SECRET_ACCESS_KEY).strip()
        self.bucket_name = (bucket_name or settings.S3_BUCKET_NAME).strip()
        self.region_name = (region_name or settings.S3_REGION or "auto").strip()
        self.public_domain = (public_domain or settings.S3_PUBLIC_DOMAIN).strip().rstrip("/")

        self.client = boto3.client(
            "s3",
            endpoint_url=self.endpoint_url or None,
            aws_access_key_id=self.access_key_id,
            aws_secret_access_key=self.secret_access_key,
            region_name=self.region_name,
            config=Config(
                signature_version="s3v4",
                s3={"addressing_style": "path"},
            ),
        )

    def upload_file(
        self, local_path: str, object_key: str, content_type: Optional[str] = None
    ) -> str:
        key = parse_s3_key(object_key)
        extra_args = {"ContentType": content_type} if content_type else None
        if extra_args:
            self.client.upload_file(local_path, self.bucket_name, key, ExtraArgs=extra_args)
        else:
            self.client.upload_file(local_path, self.bucket_name, key)
        return make_s3_uri(key)

    def download_file(self, path_or_key: str, local_dest: str) -> str:
        key = parse_s3_key(path_or_key)
        os.makedirs(os.path.dirname(os.path.abspath(local_dest)), exist_ok=True)
        self.client.download_file(self.bucket_name, key, local_dest)
        return local_dest

    def delete_object(self, path_or_key: str) -> bool:
        key = parse_s3_key(path_or_key)
        try:
            self.client.delete_object(Bucket=self.bucket_name, Key=key)
            return True
        except Exception as exc:
            logger.warning("Failed to delete S3 object '%s': %s", key, exc)
            return False

    def exists(self, path_or_key: str) -> bool:
        return self.get_object_size(path_or_key) is not None

    def get_object_size(self, path_or_key: str) -> Optional[int]:
        key = parse_s3_key(path_or_key)
        try:
            head = self.client.head_object(Bucket=self.bucket_name, Key=key)
            return int(head.get("ContentLength", 0))
        except Exception:
            return None

    def get_bucket_usage(self) -> Dict[str, int]:
        total_bytes = 0
        count = 0
        paginator = self.client.get_paginator("list_objects_v2")
        for page in paginator.paginate(Bucket=self.bucket_name):
            for obj in page.get("Contents", []):
                total_bytes += int(obj.get("Size", 0))
                count += 1
        return {"used_bytes": total_bytes, "object_count": count}

    def generate_presigned_put_url(
        self, object_key: str, content_type: str = "video/mp4", expires_in: int = 900
    ) -> str:
        key = parse_s3_key(object_key)
        return self.client.generate_presigned_url(
            "put_object",
            Params={
                "Bucket": self.bucket_name,
                "Key": key,
                "ContentType": content_type,
            },
            ExpiresIn=expires_in,
        )

    def generate_presigned_get_url(
        self,
        path_or_key: str,
        filename: Optional[str] = None,
        inline: bool = True,
        expires_in: int = 3600,
    ) -> str:
        key = parse_s3_key(path_or_key)
        if self.public_domain:
            return f"{self.public_domain}/{key}"

        params: Dict[str, str] = {
            "Bucket": self.bucket_name,
            "Key": key,
        }
        if filename:
            disposition = "inline" if inline else "attachment"
            quoted = quote(filename)
            if quoted != filename:
                params["ResponseContentDisposition"] = f"{disposition}; filename*=utf-8''{quoted}"
            else:
                params["ResponseContentDisposition"] = f'{disposition}; filename="{filename}"'

        return self.client.generate_presigned_url(
            "get_object",
            Params=params,
            ExpiresIn=expires_in,
        )


def is_s3_configured() -> bool:
    """Return True when `STORAGE_BACKEND=s3` and required R2/S3 credentials are set."""
    if settings.STORAGE_BACKEND.strip().lower() != "s3":
        return False
    placeholder_keys = {"your-r2-access-key-id", "your-r2-secret-access-key", ""}
    return (
        bool(settings.S3_ENDPOINT_URL.strip())
        and settings.S3_ACCESS_KEY_ID.strip() not in placeholder_keys
        and settings.S3_SECRET_ACCESS_KEY.strip() not in placeholder_keys
        and bool(settings.S3_BUCKET_NAME.strip())
    )


def get_storage_backend() -> StorageBackend:
    """
    Factory returning the active StorageBackend (`S3StorageBackend` if configured,
    otherwise safe `LocalStorageBackend` fallback).
    """
    if is_s3_configured():
        return S3StorageBackend()
    return LocalStorageBackend()
