"""
Job Service orchestrating TrackingJob creation and ML pipeline dispatch.
"""

import asyncio
from collections import defaultdict, deque
import json
import logging
import os
import subprocess
import sys
import tempfile
import weakref
from pathlib import Path
from typing import Any, Awaitable, Callable, Deque, Dict, List, Optional, Tuple

from fastapi import HTTPException, status

from backend.app.core.cache import cache_manager
from backend.app.core.config import settings
from backend.app.core.storage import (
    S3StorageBackend,
    is_s3_configured,
    is_s3_uri,
    make_s3_uri,
    parse_s3_key,
)
from backend.app.db import database
from backend.app.models.tracking_job import JobStatus
from backend.app.repositories.tracking_job_repository import TrackingJobRepository
from backend.app.repositories.track_result_repository import TrackResultRepository
from backend.app.repositories.video_repository import VideoRepository
from backend.app.schemas.tracking_job import (
    JobCreateRequest,
    JobResponse,
    JobResultsResponse,
)
from backend.app.services.job_artifact_service import (
    artifact_exists,
    build_artifact_paths,
    build_artifact_temp_paths,
    build_artifact_urls,
    build_s3_artifact_keys,
    get_output_dir,
    parse_mot_results,
)

logger = logging.getLogger("uvicorn.error")

# Strong references to in-flight background tasks so they are not garbage collected.
_BACKGROUND_TASKS: set = set()

# Repository root. The tracking worker is launched from this directory so that
# relative weight paths (`weights/yolov8m.pt`) resolve exactly like they do for
# the rest of the project.
REPO_ROOT = Path(__file__).resolve().parents[3]

# Upper bound for a single tracking run. A long 1080p clip on CPU inference can
# legitimately take tens of minutes, so this limit only exists to reclaim a
# worker that has hung instead of leaving it running forever.
WORKER_TIMEOUT_SECONDS = 60 * 60 * 3


def _read_worker_result(result_path: str) -> Dict[str, Any]:
    """
    Read the JSON result document produced by the tracking worker.

    Args:
        result_path: Filesystem path of the worker result document.

    Returns:
        The decoded document, or an empty dictionary when it cannot be read.
    """
    try:
        with open(result_path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, json.JSONDecodeError):
        return {}


def _discard_partial_artifacts(*paths: str) -> None:
    """Delete staging files left behind by a failed tracking run."""
    for path in paths:
        try:
            if path and os.path.isfile(path):
                os.remove(path)
        except OSError:
            logger.warning("[JOB WARNING] Could not remove partial artifact '%s'.", path)


async def _run_tracking_job_in_worker(
    video_path: str,
    output_video_path: str,
    output_mot_path: str,
    conf_threshold: float,
    max_cosine_distance: float,
    max_age: int,
    n_init: int,
    reid_weights: Optional[str] = None,
    target_classes: Optional[List[int]] = None,
    progress_callback: Optional[Callable[[int, int, int], Any]] = None,
) -> Dict[str, Any]:
    """
    Execute the tracking pipeline inside a dedicated worker process.

    Uses a thread-backed synchronous subprocess invocation so that it is fully
    compatible with any asyncio event loop on Windows (including SelectorEventLoop,
    which does not implement asyncio.create_subprocess_exec and raises NotImplementedError).
    """
    loop = asyncio.get_running_loop()

    def _worker_runner() -> Dict[str, Any]:
        with tempfile.TemporaryDirectory(prefix="mot_worker_") as tmp_dir:
            result_path = os.path.join(tmp_dir, "worker_result.json")
            max_concurrent = max(1, int(getattr(settings, "MAX_CONCURRENT_TRACKING_JOBS", 2)))
            num_threads = max(1, ((os.cpu_count() or 4) - 1) // max_concurrent)
            payload = {
                "video_path": video_path,
                "output_video_path": output_video_path,
                "output_mot_path": output_mot_path,
                "result_path": result_path,
                "conf_threshold": conf_threshold,
                "max_cosine_distance": max_cosine_distance,
                "max_age": max_age,
                "n_init": n_init,
                "reid_weights": reid_weights,
                "target_classes": target_classes,
                "num_threads": num_threads,
            }

            env = dict(os.environ)
            env["PYTHONUNBUFFERED"] = "1"
            existing_pythonpath = env.get("PYTHONPATH", "")
            env["PYTHONPATH"] = os.pathsep.join(
                [str(REPO_ROOT)] + ([existing_pythonpath] if existing_pythonpath else [])
            )

            process = subprocess.Popen(
                [sys.executable, "-m", "backend.app.workers.tracking_worker"],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                cwd=str(REPO_ROOT),
                env=env,
                text=True,
                encoding="utf-8",
                errors="replace",
            )

            # Send payload via stdin and close
            if process.stdin:
                process.stdin.write(json.dumps(payload))
                process.stdin.close()

            stderr_lines = []
            if process.stderr:
                for line in iter(process.stderr.readline, ""):
                    stderr_lines.append(line)
                    stripped = line.strip()
                    if stripped.startswith("PROGRESS:") and progress_callback is not None:
                        parts = stripped.split(":")
                        if len(parts) >= 4:
                            try:
                                curr_f = int(parts[1])
                                tot_f = int(parts[2])
                                pct = int(parts[3])
                                asyncio.run_coroutine_threadsafe(
                                    progress_callback(curr_f, tot_f, pct), loop
                                )
                            except Exception:
                                pass

            process.wait(timeout=WORKER_TIMEOUT_SECONDS)
            worker_log = "".join(stderr_lines).strip()
            if worker_log:
                logger.debug("[WORKER] %s", worker_log[-2000:])

            result = _read_worker_result(result_path)

            if process.returncode != 0:
                detail = result.get("error") or worker_log[-2000:] or "no details reported"
                raise RuntimeError(
                    f"Tracking worker exited with code {process.returncode}: {detail}"
                )

            if not result.get("ok"):
                raise RuntimeError(result.get("error") or "Tracking worker reported an unknown failure.")

            return result

    return await asyncio.to_thread(_worker_runner)


async def recover_orphaned_jobs() -> int:
    """
    Fail every job that was still in flight when the server was stopped.

    Tracking jobs run in a worker process that does not survive an API restart,
    so a job left in QUEUED or PROCESSING can never complete on its own. Marking
    them as FAILED keeps the operator UI honest instead of showing a progress
    bar that never moves.

    Returns:
        Number of jobs that were transitioned to FAILED.
    """
    async with database.AsyncSessionLocal() as session:
        repo = TrackingJobRepository(session)
        orphaned = await repo.list_by_status(JobStatus.QUEUED)
        orphaned += await repo.list_by_status(JobStatus.PROCESSING)

        for job in orphaned:
            await repo.update_status(
                job.id,
                JobStatus.FAILED,
                progress=0,
                error_message="Server restarted while this job was running.",
            )

        return len(orphaned)


async def _is_job_still_queued(job_id: str) -> bool:
    """
    Verify a queued job still exists and has not been deleted/cancelled before
    allocating worker resources. Fails open if the DB session is uninitialized.
    """
    try:
        async with database.AsyncSessionLocal() as session:
            repo = TrackingJobRepository(session)
            job = await repo.get_by_id(job_id)
            if job is None:
                return False
            return job.status == JobStatus.QUEUED
    except Exception:
        return True


class _FairShareJobScheduler:
    """
    In-process bounded fair-share job scheduler (fallback when Redis + RQ is
    offline or no external RQ worker is running).

    Guarantees:
    - Never exceeds `max_concurrent` simultaneous tracking subprocesses.
    - Round-robins across active `user_id`s with FIFO order per user so a
      single user's bulk upload cannot starve other users.
    """

    def __init__(self, max_concurrent: int):
        self.max_concurrent = max(1, int(max_concurrent))
        self._user_queues: Dict[str, Deque[Tuple[str, Callable[[], Awaitable[None]]]]] = defaultdict(deque)
        self._user_order: Deque[str] = deque()
        self._active_workers: int = 0
        self._pending_count: int = 0

    def enqueue(
        self,
        user_id: str,
        job_id: str,
        coro_factory: Callable[[], Awaitable[None]],
    ) -> None:
        key = str(user_id or "anonymous")
        if not self._user_queues[key]:
            self._user_order.append(key)
        self._user_queues[key].append((job_id, coro_factory))
        self._pending_count += 1
        self._maybe_spawn_workers()

    def _pop_next(self) -> Optional[Tuple[str, Callable[[], Awaitable[None]]]]:
        while self._user_order:
            user_key = self._user_order.popleft()
            queue = self._user_queues.get(user_key)
            if not queue:
                self._user_queues.pop(user_key, None)
                continue
            item = queue.popleft()
            self._pending_count = max(0, self._pending_count - 1)
            if queue:
                self._user_order.append(user_key)
            else:
                self._user_queues.pop(user_key, None)
            return item
        return None

    def _maybe_spawn_workers(self) -> None:
        while self._active_workers < self.max_concurrent and self._pending_count > 0:
            self._active_workers += 1
            task = asyncio.create_task(self._worker_loop())
            _BACKGROUND_TASKS.add(task)
            task.add_done_callback(_BACKGROUND_TASKS.discard)

    async def _worker_loop(self) -> None:
        try:
            while True:
                item = self._pop_next()
                if item is None:
                    break
                job_id, coro_factory = item
                try:
                    if not await _is_job_still_queued(job_id):
                        logger.info("[JOB QUEUE] Skipping deleted/non-queued job %s.", job_id)
                        continue
                    await coro_factory()
                except Exception as exc:
                    logger.warning("[JOB QUEUE] Unhandled error in job %s: %s", job_id, exc)
        finally:
            self._active_workers = max(0, self._active_workers - 1)
            if self._pending_count > 0:
                self._maybe_spawn_workers()


_LOOP_SCHEDULERS: "weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, _FairShareJobScheduler]" = (
    weakref.WeakKeyDictionary()
)


def _get_fair_share_scheduler() -> _FairShareJobScheduler:
    """Return the fair-share scheduler bound to the current running event loop."""
    loop = asyncio.get_running_loop()
    max_concurrent = max(1, int(getattr(settings, "MAX_CONCURRENT_TRACKING_JOBS", 2)))
    scheduler = _LOOP_SCHEDULERS.get(loop)
    if scheduler is None or scheduler.max_concurrent != max_concurrent:
        scheduler = _FairShareJobScheduler(max_concurrent=max_concurrent)
        _LOOP_SCHEDULERS[loop] = scheduler
    return scheduler


def _try_enqueue_rq(
    job_id: str,
    video_path: str,
    config: Dict[str, Any],
    source_filename: Optional[str],
) -> bool:
    """
    Attempt to enqueue the tracking job onto Redis + RQ if enabled, reachable,
    and at least one live RQ worker is listening on the target queue.
    """
    if not getattr(settings, "USE_RQ_WORKER", True) or not getattr(settings, "REDIS_URL", ""):
        return False

    try:
        import redis as sync_redis
        from rq import Queue, Worker

        conn = sync_redis.Redis.from_url(
            settings.REDIS_URL,
            socket_connect_timeout=0.5,
            socket_timeout=0.5,
        )
        queue_name = getattr(settings, "RQ_QUEUE_NAME", "mot_tracking_jobs")
        queue = Queue(queue_name, connection=conn)
        if Worker.count(queue=queue) <= 0:
            return False

        queue.enqueue(
            "backend.app.workers.tracking_worker.run_rq_job",
            job_id,
            video_path,
            config,
            source_filename or "",
            job_id=job_id,
            job_timeout=WORKER_TIMEOUT_SECONDS,
        )
        logger.info("[JOB QUEUE] Enqueued job %s to Redis/RQ queue '%s'.", job_id, queue_name)
        return True
    except Exception as exc:
        logger.debug("[JOB QUEUE] RQ dispatch unavailable, using bounded local queue: %s", exc)
        return False


class JobService:
    def __init__(
        self,
        job_repo: TrackingJobRepository,
        video_repo: VideoRepository,
        track_result_repo: Optional[TrackResultRepository] = None,
    ):
        self.job_repo = job_repo
        self.video_repo = video_repo
        self.track_result_repo = track_result_repo

    async def create_and_dispatch_job(self, req: JobCreateRequest, user_id: str) -> JobResponse:
        video = await self.video_repo.get_by_id(req.video_id)
        if not video or video.user_id != user_id:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Video asset '{req.video_id}' not found.",
            )

        # Admission control: prevent one user from flooding the queue indefinitely.
        max_queued_per_user = max(1, int(getattr(settings, "MAX_QUEUED_JOBS_PER_USER", 20)))
        if hasattr(self.job_repo, "list_by_user"):
            try:
                recent_jobs = await self.job_repo.list_by_user(user_id, limit=max_queued_per_user + 5)
                if isinstance(recent_jobs, list):
                    active_jobs = [
                        j
                        for j in recent_jobs
                        if getattr(j, "status", None) in (JobStatus.QUEUED, JobStatus.PROCESSING)
                    ]
                    if len(active_jobs) >= max_queued_per_user:
                        raise HTTPException(
                            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                            detail=(
                                f"Queue limit reached ({len(active_jobs)}/{max_queued_per_user} active/queued jobs). "
                                "Wait for a running job to finish before submitting more."
                            ),
                        )
            except HTTPException:
                raise
            except Exception:
                pass

        config = {
            "conf_threshold": req.conf_threshold,
            "max_cosine_distance": req.max_cosine_distance,
            "max_age": req.max_age,
            "n_init": req.n_init,
            "reid_weights": req.reid_weights,
            "target_classes": req.target_classes,
        }

        job = await self.job_repo.create(
            video_id=req.video_id,
            user_id=user_id,
            config=config,
        )

        # Dispatch via Redis + RQ when a live RQ worker is available; otherwise
        # route through the bounded fair-share in-process queue.
        enqueued_rq = await asyncio.to_thread(
            _try_enqueue_rq,
            job.id,
            video.file_path,
            config,
            video.filename,
        )
        if not enqueued_rq:
            scheduler = _get_fair_share_scheduler()
            scheduler.enqueue(
                user_id=user_id,
                job_id=job.id,
                coro_factory=lambda j_id=job.id, v_path=video.file_path, cfg=config, fname=video.filename: (
                    self._execute_pipeline(j_id, v_path, cfg, source_filename=fname)
                ),
            )

        return JobResponse.model_validate(job)

    async def _execute_pipeline(
        self,
        job_id: str,
        video_path: str,
        config: dict,
        source_filename: Optional[str] = None,
    ):
        """Run the tracking pipeline and persist the resulting artifacts + statistics."""
        use_cloud = is_s3_configured() and (is_s3_uri(video_path) or is_s3_configured())
        artifact_paths = build_artifact_paths(job_id)
        staging_paths = build_artifact_temp_paths(job_id)

        final_video = artifact_paths["annotated_video_path"]
        final_mot = artifact_paths["output_mot_path"]
        staging_video = staging_paths["annotated_video_path"]
        staging_mot = staging_paths["output_mot_path"]

        try:
            await self._update_job_status(job_id, JobStatus.PROCESSING, progress=5)
            last_saved_pct = 5

            async def on_progress(curr_f: int, tot_f: int, pct: int):
                nonlocal last_saved_pct
                await cache_manager.set_job_progress(job_id, pct)

                if pct >= last_saved_pct + 10 or pct == 95:
                    last_saved_pct = pct
                    try:
                        await self._update_job_status(
                            job_id, JobStatus.PROCESSING, progress=pct
                        )
                    except Exception as prog_exc:
                        logger.debug("Failed to record intermediate progress: %s", prog_exc)

            if use_cloud:
                # Zero-Disk Cloud Mode: download to temp dir, track, upload outputs to R2, auto-clean temp dir
                s3 = S3StorageBackend()
                s3_keys = build_s3_artifact_keys(job_id, source_filename=source_filename)
                with tempfile.TemporaryDirectory(prefix=f"mot_cloud_job_{job_id}_") as tmp_dir:
                    if is_s3_uri(video_path):
                        local_input = os.path.join(tmp_dir, "input_source.mp4")
                        await asyncio.to_thread(s3.download_file, video_path, local_input)
                    else:
                        local_input = video_path

                    tmp_video = os.path.join(tmp_dir, f"{job_id}_annotated.mp4")
                    tmp_mot = os.path.join(tmp_dir, f"{job_id}_mot.txt")

                    res = await _run_tracking_job_in_worker(
                        local_input,
                        tmp_video,
                        tmp_mot,
                        config.get("conf_threshold", 0.50),
                        config.get("max_cosine_distance", 0.20),
                        config.get("max_age", 30),
                        config.get("n_init", 3),
                        reid_weights=config.get("reid_weights"),
                        target_classes=config.get("target_classes"),
                        progress_callback=on_progress,
                    )

                    mot_stats = parse_mot_results(tmp_mot)
                    summary_stats = {
                        "total_tracks": mot_stats["total_tracks"],
                        "total_detections": mot_stats["total_detections"],
                        "total_frames": mot_stats["total_frames"],
                        "first_frame": mot_stats["first_frame"],
                        "last_frame": mot_stats["last_frame"],
                        "avg_track_length": mot_stats["avg_track_length"],
                        "longest_track_frames": mot_stats["longest_track_frames"],
                        "tracks": mot_stats["tracks"],
                    }

                    final_video_uri = await asyncio.to_thread(
                        s3.upload_file, tmp_video, s3_keys["annotated_video_key"], "video/mp4"
                    )
                    final_mot_uri = await asyncio.to_thread(
                        s3.upload_file, tmp_mot, s3_keys["output_mot_key"], "text/plain"
                    )
            else:
                # Local Disk Mode
                output_dir = get_output_dir()
                os.makedirs(output_dir, exist_ok=True)

                res = await _run_tracking_job_in_worker(
                    video_path,
                    staging_video,
                    staging_mot,
                    config.get("conf_threshold", 0.50),
                    config.get("max_cosine_distance", 0.20),
                    config.get("max_age", 30),
                    config.get("n_init", 3),
                    reid_weights=config.get("reid_weights"),
                    target_classes=config.get("target_classes"),
                    progress_callback=on_progress,
                )

                mot_stats = parse_mot_results(staging_mot)
                summary_stats = {
                    "total_tracks": mot_stats["total_tracks"],
                    "total_detections": mot_stats["total_detections"],
                    "total_frames": mot_stats["total_frames"],
                    "first_frame": mot_stats["first_frame"],
                    "last_frame": mot_stats["last_frame"],
                    "avg_track_length": mot_stats["avg_track_length"],
                    "longest_track_frames": mot_stats["longest_track_frames"],
                    "tracks": mot_stats["tracks"],
                }

                os.replace(staging_video, final_video)
                os.replace(staging_mot, final_mot)
                final_video_uri = final_video
                final_mot_uri = final_mot

            try:
                await self._persist_track_result(
                    job_id=job_id,
                    total_tracks=int(res.get("total_tracks") or mot_stats["total_tracks"]),
                    fps=float(res.get("fps") or 0.0),
                    output_video_path=final_video_uri,
                    output_mot_path=final_mot_uri,
                    summary=summary_stats,
                )
            except Exception as persist_exc:
                logger.warning(
                    "[JOB WARNING] Could not persist track result for job %s: %s",
                    job_id,
                    persist_exc,
                )

            await self._update_job_status(job_id, JobStatus.COMPLETED, progress=100)

            if use_cloud:
                try:
                    from backend.app.services.storage_monitor_service import check_and_alert_storage_usage

                    task = asyncio.create_task(check_and_alert_storage_usage(force_refresh=True))
                    task.add_done_callback(lambda t: t.exception() if not t.cancelled() else None)
                except Exception:
                    pass
        except Exception as e:
            logger.warning("[JOB ERROR] Job %s failed: %s", job_id, e)
            _discard_partial_artifacts(staging_video, staging_mot)
            err_msg = str(e).strip()
            if not err_msg:
                err_msg = f"{type(e).__name__}: Pipeline execution aborted unexpectedly."
            await self._update_job_status(
                job_id, JobStatus.FAILED, progress=0, error_message=err_msg
            )

    async def _update_job_status(
        self,
        job_id: str,
        job_status: JobStatus,
        progress: Optional[int] = None,
        error_message: Optional[str] = None,
    ) -> None:
        """Update job status using a dedicated background session."""
        if progress is not None:
            try:
                await cache_manager.set_job_progress(job_id, progress)
            except Exception:
                pass
        async with database.AsyncSessionLocal() as session:
            repo = TrackingJobRepository(session)
            await repo.update_status(
                job_id, job_status, progress=progress, error_message=error_message
            )

    async def _persist_track_result(
        self,
        job_id: str,
        total_tracks: int,
        fps: float,
        output_video_path: str,
        output_mot_path: str,
        summary: Dict[str, Any],
    ) -> None:
        """Persist the aggregate tracking statistics for a completed job."""
        async with database.AsyncSessionLocal() as session:
            repo = TrackResultRepository(session)
            await repo.upsert(
                job_id=job_id,
                total_tracks=total_tracks,
                fps=fps,
                output_video_path=output_video_path,
                output_mot_path=output_mot_path,
                summary=summary,
            )

    async def get_job_artifacts(self, job_id: str, user_id: str) -> Dict:
        """
        Resolve the on-disk artifact paths produced by the tracking pipeline.

        Args:
            job_id: Identifier of the tracking job.
            user_id: Identifier of the requesting user (ownership check).

        Returns:
            Dictionary with artifact paths, public URLs and existence flags.

        Raises:
            HTTPException 404: If the job does not exist or belongs to another user.
        """
        job = await self.job_repo.get_by_id(job_id)
        if not job or job.user_id != user_id:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Job '{job_id}' not found.",
            )

        paths = build_artifact_paths(job_id)
        urls = build_artifact_urls(job_id)
        s3_keys = build_s3_artifact_keys(job_id)

        annotated_local = artifact_exists(paths["annotated_video_path"])
        mot_local = artifact_exists(paths["output_mot_path"])

        annotated_cloud = False
        mot_cloud = False
        annotated_filename = f"{job_id}_annotated.mp4"
        mot_filename = f"{job_id}_mot.txt"

        record = None
        if self.track_result_repo is not None:
            record = await self.track_result_repo.get_by_job_id(job_id)

        if record and is_s3_uri(getattr(record, "output_video_path", "")):
            s3_keys["annotated_video_key"] = parse_s3_key(record.output_video_path)
            annotated_filename = os.path.basename(s3_keys["annotated_video_key"])
            if not annotated_local and is_s3_configured():
                annotated_cloud = True
        if record and is_s3_uri(getattr(record, "output_mot_path", "")):
            s3_keys["output_mot_key"] = parse_s3_key(record.output_mot_path)
            mot_filename = os.path.basename(s3_keys["output_mot_key"])
            if not mot_local and is_s3_configured():
                mot_cloud = True

        return {
            "paths": paths,
            "urls": urls,
            "s3_keys": s3_keys,
            "annotated_filename": annotated_filename,
            "mot_filename": mot_filename,
            "annotated_video_available": annotated_local or annotated_cloud,
            "mot_results_available": mot_local or mot_cloud,
            "is_cloud": annotated_cloud or mot_cloud,
        }

    async def get_source_video_fps(self, job_id: str, user_id: str) -> Optional[float]:
        """
        Resolve the true frame rate of the source video behind a tracking job.

        The frame-indexed overlay payload is mapped onto the video timeline by the
        frontend using this value, so it has to be the *video* frame rate. The
        persisted track-result record holds the pipeline processing throughput
        (how many frames per second the tracker managed to process), which is a
        completely different quantity and shifts every overlay box onto the wrong
        frame.

        Args:
            job_id: Identifier of the tracking job.
            user_id: Identifier of the requesting user (ownership check).

        Returns:
            Source video frame rate in frames per second, or None when it cannot be
            determined from the stored video metadata.
        """
        job = await self.job_repo.get_by_id(job_id)
        if not job or job.user_id != user_id:
            return None

        video = await self.video_repo.get_by_id(job.video_id)
        if not video:
            return None

        if video.fps:
            return float(video.fps)

        if video.frame_count and video.duration:
            return float(video.frame_count) / float(video.duration)

        return None

    async def get_job_results(self, job_id: str, user_id: str) -> JobResultsResponse:
        """
        Build the aggregated tracking statistics payload for a tracking job.

        Statistics are sourced from the persisted TrackResult row when available and
        are otherwise re-derived by parsing the MOT challenge artifact from disk.

        Args:
            job_id: Identifier of the tracking job.
            user_id: Identifier of the requesting user (ownership check).

        Returns:
            JobResultsResponse DTO describing track counts and artifact availability.

        Raises:
            HTTPException 404: If the job does not exist or belongs to another user.
        """
        cache_key = f"job_results:{job_id}"
        cached_res = cache_manager.get_system_l1(cache_key)
        if cached_res is not None:
            return cached_res

        job = await self.job_repo.get_by_id(job_id)
        if not job or job.user_id != user_id:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Job '{job_id}' not found.",
            )

        artifacts = await self.get_job_artifacts(job_id, user_id)
        paths = artifacts["paths"]
        urls = artifacts["urls"]

        stats = parse_mot_results(paths["output_mot_path"])

        total_tracks = int(stats["total_tracks"])
        total_detections = int(stats["total_detections"])
        total_frames = int(stats["total_frames"])
        avg_track_length = float(stats["avg_track_length"])
        longest_track_frames = int(stats["longest_track_frames"])
        tracks: List[Dict] = list(stats["tracks"])
        fps = 0.0

        record = None
        if self.track_result_repo is not None:
            record = await self.track_result_repo.get_by_job_id(job_id)

        if record is not None:
            if hasattr(record, "total_tracks") and record.total_tracks:
                total_tracks = int(record.total_tracks)
            if hasattr(record, "fps") and record.fps:
                fps = float(record.fps)

            summary = getattr(record, "summary_json", None)
            if isinstance(summary, dict):
                total_detections = int(summary.get("total_detections", total_detections))
                total_frames = int(summary.get("total_frames", total_frames))
                avg_track_length = float(summary.get("avg_track_length", avg_track_length))
                longest_track_frames = int(
                    summary.get("longest_track_frames", longest_track_frames)
                )
                if summary.get("tracks"):
                    tracks = summary["tracks"]

        video = await self.video_repo.get_by_id(job.video_id)
        source_video_url = None
        s3_client = S3StorageBackend() if is_s3_configured() else None

        if video and video.file_path:
            if is_s3_uri(video.file_path) and s3_client is not None:
                source_video_url = s3_client.generate_presigned_get_url(
                    video.file_path,
                    filename=video.filename,
                    inline=True,
                    expires_in=3600,
                )
            elif os.path.isfile(video.file_path):
                source_video_url = f"/uploads/{os.path.basename(video.file_path)}"

        annotated_video_url = urls["annotated_video_url"]
        mot_results_url = urls["mot_results_url"]
        if artifacts.get("is_cloud") and s3_client is not None:
            if artifacts.get("annotated_video_available"):
                annotated_video_url = s3_client.generate_presigned_get_url(
                    artifacts["s3_keys"]["annotated_video_key"],
                    filename=artifacts.get("annotated_filename", f"{job_id}_annotated.mp4"),
                    inline=True,
                    expires_in=3600,
                )
            if artifacts.get("mot_results_available"):
                mot_results_url = s3_client.generate_presigned_get_url(
                    artifacts["s3_keys"]["output_mot_key"],
                    filename=artifacts.get("mot_filename", f"{job_id}_mot.txt"),
                    inline=False,
                    expires_in=3600,
                )

        res_payload = JobResultsResponse(
            job_id=job.id,
            status=job.status.value if hasattr(job.status, "value") else str(job.status),
            video_id=job.video_id,
            total_tracks=total_tracks,
            total_detections=total_detections,
            total_frames=total_frames,
            fps=fps,
            avg_track_length=avg_track_length,
            longest_track_frames=longest_track_frames,
            tracks=tracks,
            annotated_video_available=artifacts["annotated_video_available"],
            mot_results_available=artifacts["mot_results_available"],
            source_video_url=source_video_url,
            annotated_video_url=annotated_video_url,
            mot_results_url=mot_results_url,
            error_message=job.error_message,
        )
        if job.status == JobStatus.COMPLETED and not artifacts.get("is_cloud"):
            cache_manager.set_system_l1(cache_key, res_payload)
        return res_payload

    async def get_job(self, job_id: str, user_id: str) -> JobResponse:
        job = await self.job_repo.get_by_id(job_id)
        if not job or job.user_id != user_id:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Job '{job_id}' not found.",
            )
        # Check atomic progress in Redis distributed cache (SET job:{id}:progress)
        cached_pct = await cache_manager.get_job_progress(job_id)
        if cached_pct is not None and job.status == JobStatus.PROCESSING:
            job.progress_percentage = cached_pct
        return JobResponse.model_validate(job)

    async def list_user_jobs(self, user_id: str) -> List[JobResponse]:
        jobs = await self.job_repo.list_by_user(user_id)
        return [JobResponse.model_validate(j) for j in jobs]

    async def delete_job(self, job_id: str, user_id: str) -> dict:
        """
        Delete a TrackingJob record, clean up its disk artifacts, and cascade delete results.
        """
        job = await self.job_repo.get_by_id(job_id)
        if not job or job.user_id != user_id:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Job '{job_id}' not found.",
            )

        # Invalidate cached results
        cache_manager.set_system_l1(f"job_results:{job_id}", None)

        # Remove physical disk artifacts
        paths = build_artifact_paths(job_id)
        temp_paths = build_artifact_temp_paths(job_id)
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

        # Remove Cloudflare R2 / S3 artifacts if configured
        if is_s3_configured():
            s3 = S3StorageBackend()
            record = None
            if self.track_result_repo is not None:
                record = await self.track_result_repo.get_by_job_id(job_id)
            if record and is_s3_uri(getattr(record, "output_video_path", "")):
                await asyncio.to_thread(s3.delete_object, record.output_video_path)
            if record and is_s3_uri(getattr(record, "output_mot_path", "")):
                await asyncio.to_thread(s3.delete_object, record.output_mot_path)
            s3_keys = build_s3_artifact_keys(job_id)
            await asyncio.to_thread(s3.delete_object, s3_keys["annotated_video_key"])
            await asyncio.to_thread(s3.delete_object, s3_keys["output_mot_key"])

        await self.job_repo.delete(job_id)
        return {"status": "deleted", "job_id": job_id}
