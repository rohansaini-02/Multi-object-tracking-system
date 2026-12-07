"""
Public Read-Only Demo API Router.

Exposes read-only endpoints for the 3 curated demo videos and their real
tracking jobs/results so unauthenticated visitors can explore Dashboard,
History, and Tracking Viewer without accessing any private user data.
"""

import asyncio
import logging
import os
import tempfile
from typing import Any, Dict, List

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from fastapi.responses import RedirectResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from backend.app.api.deps import get_db_session
from backend.app.core.file_response import stream_file_response
from backend.app.core.storage import S3StorageBackend, is_s3_configured, is_s3_uri
from backend.app.models.tracking_job import TrackingJob
from backend.app.models.video import Video
from backend.app.repositories.tracking_job_repository import TrackingJobRepository
from backend.app.repositories.track_result_repository import TrackResultRepository
from backend.app.repositories.video_repository import VideoRepository
from backend.app.schemas.tracking_job import JobResponse, JobResultsResponse
from backend.app.schemas.video import VideoResponse
from backend.app.services.demo_seed import ensure_demo_records_seeded
from backend.app.services.job_artifact_service import parse_mot_frames
from backend.app.services.job_service import JobService

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/demo", tags=["demo"])

# Curated demo video IDs owned by the dedicated system demo account
# (Demo_Video.mp4, DemoVideo.mp4, Demovideo4.mp4)
DEMO_VIDEO_IDS = (
    "6a33813a-01b2-4cff-a3e5-8b05d83435b5",
    "2bd6ac07-5341-48e6-a585-98d3b059efe9",
    "f3f4a70d-54a1-4ff3-8e2e-90d84402794c",
)


def _build_service(session: AsyncSession) -> JobService:
    """Instantiate JobService with required repositories."""
    return JobService(
        TrackingJobRepository(session),
        VideoRepository(session),
        TrackResultRepository(session),
    )


async def _get_demo_job_or_404(job_id: str, session: AsyncSession) -> TrackingJob:
    """Return the TrackingJob only if it belongs to one of the curated demo videos."""
    await ensure_demo_records_seeded(session)
    result = await session.execute(
        select(TrackingJob).where(
            TrackingJob.id == job_id,
            TrackingJob.video_id.in_(DEMO_VIDEO_IDS),
        )
    )
    job = result.scalar_one_or_none()
    if job is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Demo tracking job not found.",
        )
    return job


@router.get("/videos", response_model=List[VideoResponse])
async def list_demo_videos(
    session: AsyncSession = Depends(get_db_session),
) -> List[VideoResponse]:
    """Return metadata for the 3 public demo videos."""
    await ensure_demo_records_seeded(session)
    result = await session.execute(
        select(Video)
        .where(Video.id.in_(DEMO_VIDEO_IDS))
        .order_by(Video.created_at.desc())
    )
    videos = result.scalars().all()
    return [VideoResponse.model_validate(v) for v in videos]


@router.get("/jobs", response_model=List[JobResponse])
async def list_demo_jobs(
    session: AsyncSession = Depends(get_db_session),
) -> List[JobResponse]:
    """Return the latest tracking job for each of the 3 public demo videos."""
    await ensure_demo_records_seeded(session)
    result = await session.execute(
        select(TrackingJob)
        .where(TrackingJob.video_id.in_(DEMO_VIDEO_IDS))
        .order_by(TrackingJob.created_at.desc())
    )
    all_demo_jobs = result.scalars().all()

    seen_videos = set()
    latest_jobs: List[JobResponse] = []
    for job in all_demo_jobs:
        if job.video_id in seen_videos:
            continue
        seen_videos.add(job.video_id)
        latest_jobs.append(JobResponse.model_validate(job))
    return latest_jobs


@router.get("/jobs/{job_id}", response_model=JobResponse)
async def get_demo_job(
    job_id: str,
    session: AsyncSession = Depends(get_db_session),
) -> JobResponse:
    """Fetch a single public demo tracking job by ID."""
    job = await _get_demo_job_or_404(job_id, session)
    return JobResponse.model_validate(job)


@router.get("/jobs/{job_id}/results", response_model=JobResultsResponse)
async def get_demo_job_results(
    job_id: str,
    session: AsyncSession = Depends(get_db_session),
) -> JobResultsResponse:
    """Fetch real tracking statistics for a public demo job."""
    job = await _get_demo_job_or_404(job_id, session)
    service = _build_service(session)
    return await service.get_job_results(job.id, job.user_id)


@router.get("/jobs/{job_id}/frames")
async def get_demo_job_frames(
    job_id: str,
    session: AsyncSession = Depends(get_db_session),
) -> Dict[str, Any]:
    """Return per-frame bounding box tracking data for a public demo job."""
    job = await _get_demo_job_or_404(job_id, session)
    service = _build_service(session)
    artifacts = await service.get_job_artifacts(job.id, job.user_id)

    mot_paths = artifacts["paths"]
    local_mot_path = mot_paths["output_mot_path"]

    if local_mot_path and os.path.isfile(local_mot_path):
        frames = parse_mot_frames(local_mot_path)
    elif is_s3_configured() and artifacts.get("mot_results_available"):
        try:
            s3 = S3StorageBackend()
            s3_key = artifacts["s3_keys"]["output_mot_key"]
            with tempfile.TemporaryDirectory(prefix="mot_demo_frames_") as tmp_dir:
                tmp_mot = os.path.join(tmp_dir, f"{job.id}_mot.txt")
                await asyncio.to_thread(s3.download_file, s3_key, tmp_mot)
                frames = parse_mot_frames(tmp_mot)
        except Exception as exc:
            logger.warning("Failed to fetch demo MOT frames from S3 for job %s: %s", job.id, exc)
            frames = {}
    else:
        frames = {}

    fps = await service.get_source_video_fps(job.id, job.user_id) or 30.0
    return {
        "frames": {str(key): value for key, value in frames.items()},
        "total_frames": max(frames.keys()) if frames else 0,
        "fps": fps,
    }


@router.get("/jobs/{job_id}/download/video")
async def download_demo_annotated_video(
    job_id: str,
    request: Request,
    session: AsyncSession = Depends(get_db_session),
) -> Response:
    """Stream or redirect to the annotated MP4 video for a public demo job."""
    job = await _get_demo_job_or_404(job_id, session)
    service = _build_service(session)
    artifacts = await service.get_job_artifacts(job.id, job.user_id)

    path = artifacts["paths"]["annotated_video_path"]
    if path and os.path.isfile(path):
        return stream_file_response(
            path,
            media_type="video/mp4",
            filename=f"{job.id}_annotated.mp4",
            range_header=request.headers.get("range"),
            inline=True,
        )

    if is_s3_configured() and artifacts.get("annotated_video_available"):
        try:
            s3 = S3StorageBackend()
            s3_key = artifacts["s3_keys"]["annotated_video_key"]
            url = s3.generate_presigned_get_url(
                s3_key,
                filename=artifacts.get("annotated_filename", f"{job.id}_annotated.mp4"),
                inline=True,
                expires_in=3600,
            )
            return RedirectResponse(url=url, status_code=status.HTTP_307_TEMPORARY_REDIRECT)
        except Exception as exc:
            logger.warning("Failed to presign demo annotated video for job %s: %s", job.id, exc)
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Demo video storage is temporarily unavailable.",
            )

    raise HTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        detail="Annotated video is not available for this demo job yet.",
    )


@router.get("/jobs/{job_id}/download/mot")
async def download_demo_mot_data(
    job_id: str,
    session: AsyncSession = Depends(get_db_session),
) -> Response:
    """Download the MOT tracking results text file for a public demo job."""
    job = await _get_demo_job_or_404(job_id, session)
    service = _build_service(session)
    artifacts = await service.get_job_artifacts(job.id, job.user_id)

    path = artifacts["paths"]["output_mot_path"]
    if path and os.path.isfile(path):
        return stream_file_response(
            path,
            media_type="text/plain",
            filename=f"{job.id}_mot.txt",
        )

    if is_s3_configured() and artifacts.get("mot_results_available"):
        try:
            s3 = S3StorageBackend()
            s3_key = artifacts["s3_keys"]["output_mot_key"]
            url = s3.generate_presigned_get_url(
                s3_key,
                filename=artifacts.get("mot_filename", f"{job.id}_mot.txt"),
                inline=False,
                expires_in=3600,
            )
            return RedirectResponse(url=url, status_code=status.HTTP_307_TEMPORARY_REDIRECT)
        except Exception as exc:
            logger.warning("Failed to presign demo MOT file for job %s: %s", job.id, exc)
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Demo tracking storage is temporarily unavailable.",
            )

    raise HTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        detail="MOT tracking results are not available for this demo job yet.",
    )


@router.get("/jobs/{job_id}/source-video")
async def stream_demo_source_video(
    job_id: str,
    request: Request,
    session: AsyncSession = Depends(get_db_session),
) -> Response:
    """Stream or redirect to the original source video for a public demo job."""
    job = await _get_demo_job_or_404(job_id, session)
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
        try:
            s3 = S3StorageBackend()
            url = s3.generate_presigned_get_url(
                video.file_path,
                filename=video.filename or f"{job.id}_source.mp4",
                inline=True,
                expires_in=3600,
            )
            return RedirectResponse(url=url, status_code=status.HTTP_307_TEMPORARY_REDIRECT)
        except Exception as exc:
            logger.warning("Failed to presign demo source video for job %s: %s", job.id, exc)
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Demo source video storage is temporarily unavailable.",
            )

    if not os.path.isfile(video.file_path):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Original source video is not available on disk.",
        )

    return stream_file_response(
        video.file_path,
        media_type="video/mp4",
        filename=f"{job.id}_source.mp4",
        range_header=request.headers.get("range"),
        inline=True,
    )
