"""
Video Management API Presentation Router (Backend API Layer Tier).

Exposes HTTP REST endpoints for uploading video files, listing user-owned video assets,
and retrieving individual video metadata details.

Architectural Role:
- Enforces authentication checks on all video endpoints via `get_current_user`.
- Validates file payloads (`UploadFile`) and delegates disk streaming & metadata extraction to `VideoService`.
- Returns serialized `VideoResponse` DTOs.
"""

import os
from typing import List
from fastapi import APIRouter, Depends, File, HTTPException, Request, Response, UploadFile, status
from fastapi.responses import RedirectResponse
from sqlalchemy.ext.asyncio import AsyncSession

from backend.app.api.deps import get_current_user, get_db_session
from backend.app.core.file_response import stream_file_response
from backend.app.core.storage import S3StorageBackend, is_s3_configured, is_s3_uri
from backend.app.models.user import User
from backend.app.repositories.video_repository import VideoRepository
from backend.app.schemas.video import (
    ConfirmUploadRequest,
    PresignedUploadRequest,
    PresignedUploadResponse,
    VideoRenameRequest,
    VideoResponse,
)
from backend.app.services.video_service import VideoService

router = APIRouter(prefix="/videos", tags=["videos"])


@router.post("/upload-url", response_model=PresignedUploadResponse)
async def get_presigned_upload_url(
    req: PresignedUploadRequest,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> PresignedUploadResponse:
    """
    Request a 15-minute pre-signed PUT URL for direct browser-to-Cloudflare R2 upload.
    Returns `mode='local'` if cloud storage is not enabled.
    """
    video_repo = VideoRepository(session)
    service = VideoService(video_repo)
    return service.create_presigned_upload_url(
        filename=req.filename,
        content_type=req.content_type,
        file_size=req.file_size,
        user_id=current_user.id,
    )


@router.post("/confirm-upload", response_model=VideoResponse, status_code=201)
async def confirm_presigned_upload(
    req: ConfirmUploadRequest,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> VideoResponse:
    """
    Confirm a direct browser-to-R2 upload finished and register the video asset in DB.
    """
    video_repo = VideoRepository(session)
    service = VideoService(video_repo)
    return await service.confirm_presigned_upload(req, current_user.id)


@router.post("/upload", response_model=VideoResponse, status_code=201)
async def upload_video(
    file: UploadFile = File(...),
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> VideoResponse:
    """
    Upload a raw video file asset, extract OpenCV metadata, and persist record in database.

    Args:
        file: Multipart file stream uploaded by the client (.mp4, .avi, .mov, .mkv).
        current_user: Authenticated User entity resolved from JWT bearer token dependency.
        session: Injected async database session transaction context.

    Returns:
        VideoResponse schema populated with extracted FPS, duration, dimensions, and file path.

    Raises:
        HTTPException 422 Unprocessable Entity: If file extension is unsupported.
        HTTPException 413 Request Entity Too Large: If file size exceeds 500 MB.
    """
    video_repo = VideoRepository(session)
    service = VideoService(video_repo)
    return await service.upload_video(file, current_user.id)


@router.get("", response_model=List[VideoResponse])
async def list_videos(
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> List[VideoResponse]:
    """
    Retrieve a paginated list of uploaded video assets owned by the current user.

    Args:
        current_user: Authenticated User entity resolved from JWT bearer token dependency.
        session: Injected async database session transaction context.

    Returns:
        List of VideoResponse schemas ordered by creation date descending.
    """
    video_repo = VideoRepository(session)
    service = VideoService(video_repo)
    return await service.list_user_videos(current_user.id)


@router.get("/{video_id}", response_model=VideoResponse)
async def get_video(
    video_id: str,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> VideoResponse:
    """
    Fetch metadata details for a specific video asset by unique UUID.
    """
    video_repo = VideoRepository(session)
    service = VideoService(video_repo)
    return await service.get_video(video_id, current_user.id)


@router.patch("/{video_id}", response_model=VideoResponse)
async def rename_video(
    video_id: str,
    req: VideoRenameRequest,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> VideoResponse:
    """
    Rename an uploaded video's display filename.
    """
    video_repo = VideoRepository(session)
    service = VideoService(video_repo)
    return await service.rename_video(video_id, req.filename, current_user.id)


@router.get("/{video_id}/stream")
async def stream_video(
    video_id: str,
    request: Request,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> Response:
    """
    Stream uploaded video asset. When stored on Cloudflare R2 / S3, redirects
    directly to a short-lived pre-signed GET URL so Cloudflare handles HTTP 206
    Byte-Range seeking with zero backend bandwidth load.
    """
    video_repo = VideoRepository(session)
    service = VideoService(video_repo)
    video = await service.get_video_entity(video_id, current_user.id)

    if video.file_path and is_s3_uri(video.file_path):
        if not is_s3_configured():
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Cloud storage is referenced by this video but S3 credentials are not configured.",
            )
        s3 = S3StorageBackend()
        presigned_url = s3.generate_presigned_get_url(
            video.file_path,
            filename=video.filename,
            inline=True,
            expires_in=3600,
        )
        return RedirectResponse(url=presigned_url, status_code=status.HTTP_307_TEMPORARY_REDIRECT)

    if not video.file_path or not os.path.isfile(video.file_path):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Video file not found on disk.",
        )
    return stream_file_response(
        video.file_path,
        media_type="video/mp4",
        filename=os.path.basename(video.file_path),
        range_header=request.headers.get("range"),
        inline=True,
    )


@router.delete("/{video_id}", status_code=status.HTTP_200_OK)
async def delete_video(
    video_id: str,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> dict:
    """
    Delete a video asset, its uploaded disk file, and cascade delete associated tracking jobs.

    Args:
        video_id: UUID of video to delete.
        current_user: Authenticated User entity resolved from JWT bearer token.
        session: Injected async database session context.

    Returns:
        Confirmation dictionary with deleted video ID.
    """
    video_repo = VideoRepository(session)
    service = VideoService(video_repo)
    return await service.delete_video(video_id, current_user.id)
