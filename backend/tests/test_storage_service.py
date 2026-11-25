"""
Unit tests for Universal Cloud Storage Adapter (Local & S3/Cloudflare R2)
and 9 GB Free-Tier Storage Monitor Service.
"""

import os
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from backend.app.core.storage import (
    LocalStorageBackend,
    S3StorageBackend,
    is_s3_uri,
    make_s3_uri,
    parse_s3_key,
)
from backend.app.services import storage_monitor_service


def test_s3_uri_helpers():
    assert is_s3_uri("s3://uploads/u1/clip.mp4") is True
    assert is_s3_uri("/tmp/clip.mp4") is False
    assert is_s3_uri(None) is False
    assert make_s3_uri("/uploads/u1/clip.mp4") == "s3://uploads/u1/clip.mp4"
    assert parse_s3_key("s3://uploads/u1/clip.mp4") == "uploads/u1/clip.mp4"


def test_local_storage_backend_roundtrip(tmp_path, monkeypatch):
    upload_dir = tmp_path / "uploads"
    output_dir = tmp_path / "outputs"
    results_dir = tmp_path / "results"
    upload_dir.mkdir()
    output_dir.mkdir()
    results_dir.mkdir()

    monkeypatch.setattr("backend.app.core.storage.settings.UPLOAD_DIR", str(upload_dir))
    monkeypatch.setattr("backend.app.core.storage.settings.OUTPUT_DIR", str(output_dir))
    monkeypatch.setattr("backend.app.core.storage.settings.RESULTS_DIR", str(results_dir))

    src = tmp_path / "sample.mp4"
    src.write_bytes(b"0" * 2048)

    backend = LocalStorageBackend()
    stored_path = backend.upload_file(str(src), "u1/sample.mp4")
    assert os.path.isfile(stored_path)
    assert backend.exists(stored_path) is True
    assert backend.get_object_size(stored_path) == 2048

    usage = backend.get_bucket_usage()
    assert usage["used_bytes"] == 2048
    assert usage["object_count"] == 1

    dest = tmp_path / "downloaded.mp4"
    backend.download_file(stored_path, str(dest))
    assert dest.read_bytes() == b"0" * 2048

    assert backend.delete_object(stored_path) is True
    assert backend.exists(stored_path) is False


def test_s3_storage_backend_presigned_and_usage(tmp_path):
    mock_client = MagicMock()
    mock_client.generate_presigned_url.side_effect = [
        "https://r2.example.com/put-signed",
        "https://r2.example.com/get-signed",
    ]
    paginator = MagicMock()
    paginator.paginate.return_value = [
        {"Contents": [{"Size": 5 * 1024 ** 3}, {"Size": 4 * 1024 ** 3 + 512 * 1024 ** 2}]}
    ]
    mock_client.get_paginator.return_value = paginator

    with patch("boto3.client", return_value=mock_client):
        s3 = S3StorageBackend(
            endpoint_url="https://acc.r2.cloudflarestorage.com",
            access_key_id="AKIA_TEST",
            secret_access_key="SECRET_TEST",
            bucket_name="mot-system-videos",
            region_name="auto",
        )

        put_url = s3.generate_presigned_put_url("uploads/u1/test.mp4", "video/mp4")
        assert put_url == "https://r2.example.com/put-signed"

        get_url = s3.generate_presigned_get_url("s3://uploads/u1/test.mp4", filename="test.mp4")
        assert get_url == "https://r2.example.com/get-signed"

        usage = s3.get_bucket_usage()
        assert usage["object_count"] == 2
        assert usage["used_bytes"] == 9 * 1024 ** 3 + 512 * 1024 ** 2


@pytest.mark.asyncio
async def test_storage_monitor_triggers_warning_and_email_at_9gb(monkeypatch):
    fake_backend = MagicMock()
    fake_backend.is_cloud = True
    # 9.25 GB used
    fake_backend.get_bucket_usage.return_value = {
        "used_bytes": int(9.25 * (1024 ** 3)),
        "object_count": 42,
    }

    monkeypatch.setattr(storage_monitor_service, "get_storage_backend", lambda: fake_backend)
    monkeypatch.setattr(storage_monitor_service.settings, "STORAGE_ALERT_EMAIL", "admin@example.com")
    monkeypatch.setattr(storage_monitor_service, "_last_alert_sent_ts", 0.0)

    mock_send = AsyncMock(return_value={"success": True, "dispatched": True})
    monkeypatch.setattr(
        storage_monitor_service.EmailService,
        "send_storage_limit_warning_email",
        mock_send,
    )

    report = await storage_monitor_service.check_and_alert_storage_usage(force_refresh=True)
    assert report["is_warning"] is True
    assert report["used_gb"] == 9.25
    assert "almost reaching its free-tier limit" in report["warning_message"]
    assert "9.25 GB" in report["warning_message"]
    mock_send.assert_awaited_once()

    # Second call within 24h cooldown should not re-send email
    await storage_monitor_service.check_and_alert_storage_usage(force_refresh=True)
    assert mock_send.await_count == 1
