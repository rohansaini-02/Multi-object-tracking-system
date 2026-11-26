"""
Tracking Job Management API Presentation Router.
"""

import asyncio
import os
import tempfile
from typing import Any, Dict, List
from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from fastapi.responses import RedirectResponse, StreamingResponse
from sqlalchemy.ext.asyncio import AsyncSession

from backend.app.api.deps import get_current_user, get_db_session
from backend.app.core.file_response import stream_file_response
from backend.app.core.storage import S3StorageBackend, is_s3_configured, is_s3_uri
from backend.app.models.user import User
from backend.app.repositories.tracking_job_repository import TrackingJobRepository
from backend.app.repositories.track_result_repository import TrackResultRepository
from backend.app.repositories.video_repository import VideoRepository
from backend.app.schemas.tracking_job import JobCreateRequest, JobResponse, JobResultsResponse
from backend.app.services.job_artifact_service import parse_mot_frames
from backend.app.services.job_service import JobService

router = APIRouter(prefix="/jobs", tags=["jobs"])


def _build_service(session: AsyncSession) -> JobService:
    """Instantiate the JobService with all required repositories."""
    return JobService(
        TrackingJobRepository(session),
        VideoRepository(session),
        TrackResultRepository(session),
    )


@router.post("", response_model=JobResponse, status_code=201)
async def create_job(
    req: JobCreateRequest,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> JobResponse:
    service = _build_service(session)
    return await service.create_and_dispatch_job(req, current_user.id)


@router.get("", response_model=List[JobResponse])
async def list_jobs(
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> List[JobResponse]:
    service = _build_service(session)
    return await service.list_user_jobs(current_user.id)


@router.get("/{job_id}", response_model=JobResponse)
async def get_job(
    job_id: str,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> JobResponse:
    service = _build_service(session)
    return await service.get_job(job_id, current_user.id)


@router.get("/{job_id}/results", response_model=JobResultsResponse)
async def get_job_results(
    job_id: str,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> JobResultsResponse:
    """
    Fetch parsed tracking statistics for a tracking job.

    Args:
        job_id: Target tracking job UUID path parameter.
        current_user: Authenticated User entity resolved from JWT bearer token dependency.
        session: Injected async database session transaction context.

    Returns:
        JobResultsResponse schema with track counts, frame statistics and artifact availability.

    Raises:
        HTTPException 404 Not Found: If the job does not exist or belong to current user.
    """
    service = _build_service(session)
    return await service.get_job_results(job_id, current_user.id)


@router.get("/{job_id}/download/video")
async def download_annotated_video(
    job_id: str,
    request: Request,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> Response:
    """
    Download or stream the annotated MP4 video artifact.
    Redirects to a Cloudflare R2 pre-signed URL when stored in cloud storage,
    or streams from local disk with HTTP 206 Byte-Range seeking.
    """
    service = _build_service(session)
    artifacts = await service.get_job_artifacts(job_id, current_user.id)

    video_paths = artifacts["paths"]
    path = video_paths["annotated_video_path"]
    if path and os.path.isfile(path):
        return stream_file_response(
            path,
            media_type="video/mp4",
            filename=f"{job_id}_annotated.mp4",
            range_header=request.headers.get("range"),
            inline=True,
        )

    if is_s3_configured() and artifacts.get("annotated_video_available"):
        s3 = S3StorageBackend()
        s3_key = artifacts["s3_keys"]["annotated_video_key"]
        url = s3.generate_presigned_get_url(
            s3_key,
            filename=artifacts.get("annotated_filename", f"{job_id}_annotated.mp4"),
            inline=True,
            expires_in=3600,
        )
        return RedirectResponse(url=url, status_code=status.HTTP_307_TEMPORARY_REDIRECT)

    raise HTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        detail="Annotated video is not available for this job yet.",
    )


@router.get("/{job_id}/download/mot")
async def download_tracking_data(
    job_id: str,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> Response:
    """
    Download the MOT challenge formatted tracking results text file for a tracking job.
    """
    service = _build_service(session)
    artifacts = await service.get_job_artifacts(job_id, current_user.id)

    mot_paths = artifacts["paths"]
    path = mot_paths["output_mot_path"]
    if path and os.path.isfile(path):
        return stream_file_response(
            path,
            media_type="text/plain",
            filename=f"{job_id}_mot.txt",
        )

    if is_s3_configured() and artifacts.get("mot_results_available"):
        s3 = S3StorageBackend()
        s3_key = artifacts["s3_keys"]["output_mot_key"]
        url = s3.generate_presigned_get_url(
            s3_key,
            filename=artifacts.get("mot_filename", f"{job_id}_mot.txt"),
            inline=False,
            expires_in=3600,
        )
        return RedirectResponse(url=url, status_code=status.HTTP_307_TEMPORARY_REDIRECT)

    raise HTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        detail="MOT tracking results are not available for this job yet.",
    )


@router.get("/{job_id}/frames")
async def get_job_frame_data(
    job_id: str,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> Dict[str, Any]:
    """
    Return per-frame bounding box tracking data for frontend canvas overlay rendering.
    """
    service = _build_service(session)
    artifacts = await service.get_job_artifacts(job_id, current_user.id)

    mot_paths = artifacts["paths"]
    local_mot_path = mot_paths["output_mot_path"]

    if local_mot_path and os.path.isfile(local_mot_path):
        frames = parse_mot_frames(local_mot_path)
    elif is_s3_configured() and artifacts.get("mot_results_available"):
        s3 = S3StorageBackend()
        s3_key = artifacts["s3_keys"]["output_mot_key"]
        with tempfile.TemporaryDirectory(prefix="mot_frames_") as tmp_dir:
            tmp_mot = os.path.join(tmp_dir, f"{job_id}_mot.txt")
            await asyncio.to_thread(s3.download_file, s3_key, tmp_mot)
            frames = parse_mot_frames(tmp_mot)
    else:
        frames = {}

    fps = await service.get_source_video_fps(job_id, current_user.id) or 30.0

    return {
        "frames": {str(key): value for key, value in frames.items()},
        "total_frames": max(frames.keys()) if frames else 0,
        "fps": fps,
    }


@router.get("/{job_id}/source-video")
async def stream_source_video(
    job_id: str,
    request: Request,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> Response:
    """
    Stream the original source video. Redirects to Cloudflare R2 pre-signed URL when stored in cloud,
    or streams from local disk with HTTP 206 Byte-Range seeking.
    """
    service = _build_service(session)
    job = await service.get_job(job_id, current_user.id)

    video_repo = VideoRepository(session)
    video = await video_repo.get_by_id(job.video_id)
    if not video or not video.file_path:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Original source video is not available.",
        )

    if is_s3_uri(video.file_path):
        if not is_s3_configured():
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Cloud storage is not configured.",
            )
        s3 = S3StorageBackend()
        url = s3.generate_presigned_get_url(
            video.file_path,
            filename=video.filename or f"{job_id}_source.mp4",
            inline=True,
            expires_in=3600,
        )
        return RedirectResponse(url=url, status_code=status.HTTP_307_TEMPORARY_REDIRECT)

    if not os.path.isfile(video.file_path):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Original source video is not available on disk.",
        )

    return stream_file_response(
        video.file_path,
        media_type="video/mp4",
        filename=f"{job_id}_source.mp4",
        range_header=request.headers.get("range"),
        inline=True,
    )


@router.delete("/{job_id}", status_code=status.HTTP_200_OK)
async def delete_job(
    job_id: str,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_db_session),
) -> dict:
    """
    Delete a tracking job, its persisted results, and disk output artifacts.

    Args:
        job_id: UUID of tracking job to delete.
        current_user: Authenticated User entity resolved from JWT bearer token.
        session: Injected async database session context.

    Returns:
        Confirmation dictionary with deleted job ID.
    """
    service = _build_service(session)
    return await service.delete_job(job_id, current_user.id)
