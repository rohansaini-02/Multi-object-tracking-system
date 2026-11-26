"""
Video Asset Service (Backend Application Business Logic Tier).

Coordinates video upload validation, storage persistence (Local Disk or Cloudflare R2),
pre-signed direct upload orchestration, and non-blocking OpenCV metadata extraction
off the main asyncio event loop thread.
"""

import asyncio
import logging
import os
import tempfile
import uuid
from typing import List, Optional, Tuple
import cv2
from fastapi import HTTPException, UploadFile, status

from backend.app.core.config import settings
from backend.app.core.storage import (
    S3StorageBackend,
    get_storage_backend,
    is_s3_configured,
    is_s3_uri,
    make_s3_uri,
    parse_s3_key,
)
from backend.app.models.video import Video
from backend.app.repositories.video_repository import VideoRepository
from backend.app.schemas.video import (
    ConfirmUploadRequest,
    PresignedUploadResponse,
    VideoResponse,
)
from backend.app.services.job_artifact_service import (
    build_artifact_paths,
    build_artifact_temp_paths,
    build_s3_artifact_keys,
)

logger = logging.getLogger(__name__)

ALLOWED_EXTENSIONS = {".mp4", ".avi", ".mov", ".mkv"}
MAX_FILE_SIZE = 500 * 1024 * 1024  # 500 MB limit


def _sanitize_video_filename(raw_filename: Optional[str]) -> Tuple[str, str]:
    """Sanitize filename against path traversal and return `(safe_filename, ext)`."""
    safe_filename = os.path.basename((raw_filename or "video.mp4").replace("\\", "/")).strip() or "video.mp4"
    ext = os.path.splitext(safe_filename)[1].lower()
    if ext not in ALLOWED_EXTENSIONS:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail=f"Unsupported file format '{ext}'. Allowed formats: {', '.join(ALLOWED_EXTENSIONS)}",
        )
    return safe_filename, ext


def _extract_metadata_sync(source: str) -> Tuple[Optional[float], Optional[int], Optional[int], Optional[int], Optional[float]]:
    """
    Synchronous worker function to extract OpenCV video metadata off the main event loop thread.
    Accepts either a local file path or a pre-signed HTTPS URL.
    """
    fps, width, height, frame_count, duration = None, None, None, None, None
    try:
        cap = cv2.VideoCapture(source)
        if cap.isOpened():
            width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH))
            height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
            fps = float(cap.get(cv2.CAP_PROP_FPS))
            frame_count = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
            if fps > 0 and frame_count > 0:
                duration = frame_count / fps
            cap.release()
    except Exception:
        pass
    return fps, width, height, frame_count, duration


class VideoService:
    """
    Service orchestrating video asset upload, storage, and metadata indexing.
    """

    def __init__(self, video_repo: VideoRepository):
        self.video_repo = video_repo

    def create_presigned_upload_url(
        self,
        filename: str,
        content_type: str,
        file_size: int,
        user_id: str,
    ) -> PresignedUploadResponse:
        """
        Validate upload metadata and return a 15-minute pre-signed R2 PUT URL
        when cloud storage is active, or `mode='local'` fallback otherwise.
        """
        safe_filename, _ = _sanitize_video_filename(filename)
        if file_size > MAX_FILE_SIZE:
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail="File exceeds maximum allowed size of 500MB.",
            )

        storage = get_storage_backend()
        if not storage.is_cloud:
            return PresignedUploadResponse(
                mode="local",
                upload_url=None,
                object_key=None,
                content_type=content_type or "video/mp4",
            )

        object_key = f"uploads/{user_id}/{uuid.uuid4().hex[:8]}/{safe_filename}"
        upload_url = storage.generate_presigned_put_url(
            object_key=object_key,
            content_type=content_type or "video/mp4",
            expires_in=900,
        )
        return PresignedUploadResponse(
            mode="s3",
            upload_url=upload_url,
            object_key=object_key,
            content_type=content_type or "video/mp4",
        )

    async def confirm_presigned_upload(
        self, req: ConfirmUploadRequest, user_id: str
    ) -> VideoResponse:
        """
        Verify a direct browser-to-R2 upload succeeded, extract OpenCV metadata,
        and persist the Video record using `s3://<object_key>`.
        """
        safe_filename, _ = _sanitize_video_filename(req.filename)
        object_key = parse_s3_key(req.object_key)
        expected_prefix = f"uploads/{user_id}/"
        if not object_key.startswith(expected_prefix):
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Object key does not belong to the authenticated user.",
            )

        storage = get_storage_backend()
        if not storage.is_cloud:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Cloud storage is not enabled on this server.",
            )

        actual_size = await asyncio.to_thread(storage.get_object_size, object_key)
        if actual_size is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail="Uploaded object was not found in cloud storage.",
            )
        if actual_size > MAX_FILE_SIZE:
            await asyncio.to_thread(storage.delete_object, object_key)
            raise HTTPException(
                status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                detail="Uploaded file exceeds maximum allowed size of 500MB.",
            )

        fps, width, height, frame_count, duration = (
            req.fps,
            req.width,
            req.height,
            req.frame_count,
            req.duration,
        )
        if fps is None or width is None or height is None:
            presigned_get = storage.generate_presigned_get_url(object_key, inline=True, expires_in=300)
            if presigned_get:
                fps, width, height, frame_count, duration = await asyncio.to_thread(
                    _extract_metadata_sync, presigned_get
                )

        video = await self.video_repo.create(
            user_id=user_id,
            filename=safe_filename,
            file_path=make_s3_uri(object_key),
            file_size=actual_size,
            duration=duration,
            fps=fps,
            width=width,
            height=height,
            frame_count=frame_count,
        )

        # Trigger non-blocking 9 GB threshold monitor
        self._trigger_storage_alert_background()
        return VideoResponse.model_validate(video)

    async def upload_video(self, file: UploadFile, user_id: str) -> VideoResponse:
        """
        Stream uploaded multipart file to local disk (or temp -> R2 when cloud is enabled),
        extract metadata asynchronously, and create Video database record.
        """
        safe_filename, _ = _sanitize_video_filename(file.filename)
        storage = get_storage_backend()

        if storage.is_cloud:
            object_key = f"uploads/{user_id}/{uuid.uuid4().hex[:8]}/{safe_filename}"
            with tempfile.TemporaryDirectory(prefix="mot_upload_") as tmp_dir:
                tmp_path = os.path.join(tmp_dir, safe_filename)
                file_size = await self._stream_upload_to_path(file, tmp_path)
                fps, width, height, frame_count, duration = await asyncio.to_thread(
                    _extract_metadata_sync, tmp_path
                )
                stored_uri = await asyncio.to_thread(
                    storage.upload_file,
                    tmp_path,
                    object_key,
                    file.content_type or "video/mp4",
                )

            video = await self.video_repo.create(
                user_id=user_id,
                filename=safe_filename,
                file_path=stored_uri,
                file_size=file_size,
                duration=duration,
                fps=fps,
                width=width,
                height=height,
                frame_count=frame_count,
            )
            self._trigger_storage_alert_background()
            return VideoResponse.model_validate(video)

        # Local disk storage path
        os.makedirs(settings.UPLOAD_DIR, exist_ok=True)
        unique_filename = f"{uuid.uuid4().hex}_{safe_filename}"
        dest_path = os.path.abspath(os.path.join(settings.UPLOAD_DIR, unique_filename))

        upload_root = os.path.abspath(settings.UPLOAD_DIR)
        if not dest_path.startswith(upload_root):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid destination filename path.",
            )

        file_size = await self._stream_upload_to_path(file, dest_path)

        fps, width, height, frame_count, duration = await asyncio.to_thread(
            _extract_metadata_sync, dest_path
        )

        video = await self.video_repo.create(
            user_id=user_id,
            filename=safe_filename,
            file_path=dest_path,
            file_size=file_size,
            duration=duration,
            fps=fps,
            width=width,
            height=height,
            frame_count=frame_count,
        )

        return VideoResponse.model_validate(video)

    @staticmethod
    async def _stream_upload_to_path(file: UploadFile, dest_path: str) -> int:
        """Write an UploadFile in 1MB chunks while enforcing MAX_FILE_SIZE."""
        file_size = 0
        try:
            with open(dest_path, "wb") as buffer:
                while chunk := await file.read(1024 * 1024):
                    file_size += len(chunk)
                    if file_size > MAX_FILE_SIZE:
                        raise HTTPException(
                            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                            detail="File exceeds maximum allowed size of 500MB.",
                        )
                    buffer.write(chunk)
            return file_size
        except Exception as e:
            if os.path.exists(dest_path):
                os.remove(dest_path)
            if isinstance(e, HTTPException):
                raise e
            raise HTTPException(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                detail=f"Failed to write video file to disk: {str(e)}",
            )

    @staticmethod
    def _trigger_storage_alert_background() -> None:
        """Schedule non-blocking storage usage evaluation for the 9 GB alert threshold."""
        try:
            from backend.app.services.storage_monitor_service import check_and_alert_storage_usage

            task = asyncio.create_task(check_and_alert_storage_usage(force_refresh=True))
            task.add_done_callback(lambda t: t.exception() if not t.cancelled() else None)
        except Exception as exc:
            logger.debug("Could not schedule storage alert check: %s", exc)

    async def get_video_entity(self, video_id: str, user_id: str) -> Video:
        """Fetch raw Video ORM entity after verifying ownership."""
        video = await self.video_repo.get_by_id(video_id)
        if not video or video.user_id != user_id:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Video '{video_id}' not found.",
            )
        return video

    async def get_video(self, video_id: str, user_id: str) -> VideoResponse:
        video = await self.get_video_entity(video_id, user_id)
        return VideoResponse.model_validate(video)

    async def list_user_videos(self, user_id: str) -> List[VideoResponse]:
        videos = await self.video_repo.list_by_user(user_id)
        return [VideoResponse.model_validate(v) for v in videos]

    async def rename_video(self, video_id: str, new_filename: str, user_id: str) -> VideoResponse:
        """
        Rename an uploaded video's display filename after verifying user ownership.
        Preserves the original file extension if none is supplied.
        """
        video = await self.get_video_entity(video_id, user_id)
        cleaned = os.path.basename(new_filename.replace("\\", "/")).strip()
        if not cleaned:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail="Video name cannot be empty.",
            )

        _, new_ext = os.path.splitext(cleaned)
        if not new_ext:
            _, orig_ext = os.path.splitext(video.filename or "")
            cleaned = f"{cleaned}{orig_ext or '.mp4'}"
        elif new_ext.lower() not in ALLOWED_EXTENSIONS:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail=f"Unsupported file format '{new_ext}'. Allowed formats: {', '.join(ALLOWED_EXTENSIONS)}",
            )

        updated = await self.video_repo.update_filename(video, cleaned)
        return VideoResponse.model_validate(updated)

    async def delete_video(self, video_id: str, user_id: str) -> dict:
        """
        Delete a Video asset record, clean up its local or R2 file,
        and purge associated tracking job artifacts.
        """
        video = await self.get_video_entity(video_id, user_id)

        if video.file_path:
            if is_s3_uri(video.file_path) and is_s3_configured():
                s3 = S3StorageBackend()
                await asyncio.to_thread(s3.delete_object, video.file_path)
            elif os.path.isfile(video.file_path):
                try:
                    os.remove(video.file_path)
                except OSError:
                    pass

        if hasattr(video, "tracking_jobs") and video.tracking_jobs:
            s3 = S3StorageBackend() if is_s3_configured() else None
            for job in video.tracking_jobs:
                paths = build_artifact_paths(job.id)
                temp_paths = build_artifact_temp_paths(job.id)
                for path in [
                    paths.get("annotated_video_path"),
                    paths.get("output_mot_path"),
                    temp_paths.get("annotated_video_path"),
                    temp_paths.get("output_mot_path"),
                ]:
                    if path and os.path.isfile(path):
                        try:
                            os.remove(path)
                        except OSError:
                            pass
                if s3 is not None:
                    s3_keys = build_s3_artifact_keys(job.id)
                    await asyncio.to_thread(s3.delete_object, s3_keys["annotated_video_key"])
                    await asyncio.to_thread(s3.delete_object, s3_keys["output_mot_key"])

        await self.video_repo.delete(video_id)
        if is_s3_configured():
            self._trigger_storage_alert_background()
        return {"status": "deleted", "video_id": video_id}
