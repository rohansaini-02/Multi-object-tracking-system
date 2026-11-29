"""
Unit tests for bounded fair-share job queuing, admission control, and Redis/RQ dispatch.
"""

import asyncio
import sys
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException

from backend.app.models.tracking_job import JobStatus
from backend.app.schemas.tracking_job import JobCreateRequest
from backend.app.services import job_service
from backend.app.services.job_service import JobService, _FairShareJobScheduler


@pytest.mark.asyncio
async def test_fair_share_scheduler_bounds_concurrency():
    scheduler = _FairShareJobScheduler(max_concurrent=2)
    active = 0
    peak_active = 0
    completed = []
    gate = asyncio.Event()

    async def make_job(job_id: str):
        nonlocal active, peak_active
        active += 1
        peak_active = max(peak_active, active)
        await gate.wait()
        completed.append(job_id)
        active -= 1

    with patch.object(job_service, "_is_job_still_queued", new=AsyncMock(return_value=True)):
        for i in range(6):
            scheduler.enqueue("user_1", f"job_{i}", lambda idx=i: make_job(f"job_{idx}"))

        await asyncio.sleep(0.02)
        assert peak_active <= 2
        gate.set()

        for _ in range(50):
            if len(completed) == 6:
                break
            await asyncio.sleep(0.01)

    assert len(completed) == 6
    assert peak_active == 2


@pytest.mark.asyncio
async def test_fair_share_scheduler_prevents_user_starvation():
    scheduler = _FairShareJobScheduler(max_concurrent=1)
    execution_order = []
    first_started = asyncio.Event()
    release_first = asyncio.Event()

    async def run_item(label: str, wait_first: bool = False):
        execution_order.append(label)
        if wait_first:
            first_started.set()
            await release_first.wait()

    with patch.object(job_service, "_is_job_still_queued", new=AsyncMock(return_value=True)):
        scheduler.enqueue("user_a", "a1", lambda: run_item("a1", wait_first=True))
        await first_started.wait()

        # User A queues 2 more jobs, then User B queues 1 job.
        scheduler.enqueue("user_a", "a2", lambda: run_item("a2"))
        scheduler.enqueue("user_a", "a3", lambda: run_item("a3"))
        scheduler.enqueue("user_b", "b1", lambda: run_item("b1"))

        release_first.set()
        for _ in range(50):
            if len(execution_order) == 4:
                break
            await asyncio.sleep(0.01)

    # b1 must be interleaved before User A finishes all queued jobs (no starvation),
    # while User A's jobs stay strictly FCFS (a1 -> a2 -> a3).
    assert execution_order[0] == "a1"
    assert execution_order.index("b1") < execution_order.index("a3")
    assert execution_order.index("a2") < execution_order.index("a3")


@pytest.mark.asyncio
async def test_fair_share_scheduler_skips_deleted_queued_job():
    scheduler = _FairShareJobScheduler(max_concurrent=1)
    executed = []

    async def run_job(job_id: str):
        executed.append(job_id)

    async def fake_still_queued(job_id: str) -> bool:
        return job_id != "deleted_job"

    with patch.object(job_service, "_is_job_still_queued", side_effect=fake_still_queued):
        scheduler.enqueue("user_1", "deleted_job", lambda: run_job("deleted_job"))
        scheduler.enqueue("user_1", "valid_job", lambda: run_job("valid_job"))
        for _ in range(50):
            if executed:
                break
            await asyncio.sleep(0.01)

    assert executed == ["valid_job"]


@pytest.mark.asyncio
async def test_admission_control_rejects_when_user_queue_limit_reached():
    video_repo = MagicMock()
    video_repo.get_by_id = AsyncMock(
        return_value=SimpleNamespace(id="vid1", user_id="u1", file_path="data/uploads/a.mp4", filename="a.mp4")
    )
    job_repo = MagicMock()
    job_repo.list_by_user = AsyncMock(
        return_value=[SimpleNamespace(status=JobStatus.QUEUED) for _ in range(3)]
    )

    service = JobService(job_repo=job_repo, video_repo=video_repo)
    req = JobCreateRequest(video_id="vid1")

    with patch.object(job_service.settings, "MAX_QUEUED_JOBS_PER_USER", 3):
        with pytest.raises(HTTPException) as exc_info:
            await service.create_and_dispatch_job(req, user_id="u1")

    assert exc_info.value.status_code == 429


@pytest.mark.asyncio
async def test_create_and_dispatch_falls_back_to_local_queue_when_rq_unavailable():
    video_repo = MagicMock()
    video_repo.get_by_id = AsyncMock(
        return_value=SimpleNamespace(id="vid1", user_id="u1", file_path="data/uploads/a.mp4", filename="a.mp4")
    )
    created_job = SimpleNamespace(
        id="job-123",
        video_id="vid1",
        user_id="u1",
        status=JobStatus.QUEUED,
        progress=0,
        error_message=None,
        config={},
        created_at="2026-11-30T00:00:00Z",
        updated_at="2026-11-30T00:00:00Z",
    )
    job_repo = MagicMock()
    job_repo.list_by_user = AsyncMock(return_value=[])
    job_repo.create = AsyncMock(return_value=created_job)

    service = JobService(job_repo=job_repo, video_repo=video_repo)
    mock_scheduler = MagicMock()

    with (
        patch.object(job_service, "_try_enqueue_rq", return_value=False),
        patch.object(job_service, "_get_fair_share_scheduler", return_value=mock_scheduler),
    ):
        resp = await service.create_and_dispatch_job(JobCreateRequest(video_id="vid1"), user_id="u1")

    assert resp.id == "job-123"
    mock_scheduler.enqueue.assert_called_once()


def test_try_enqueue_rq_enqueues_when_worker_is_online():
    mock_queue = MagicMock()
    fake_redis = MagicMock()
    fake_rq = SimpleNamespace(
        Queue=MagicMock(return_value=mock_queue),
        Worker=SimpleNamespace(count=MagicMock(return_value=1)),
    )
    with (
        patch.dict(sys.modules, {"redis": fake_redis, "rq": fake_rq}),
        patch.object(job_service.settings, "USE_RQ_WORKER", True),
        patch.object(job_service.settings, "REDIS_URL", "redis://localhost:6379/0"),
    ):
        ok = job_service._try_enqueue_rq("job-99", "data/a.mp4", {"conf_threshold": 0.5}, "a.mp4")

    assert ok is True
    mock_queue.enqueue.assert_called_once()


def test_try_enqueue_rq_returns_false_when_no_worker_listening():
    mock_queue = MagicMock()
    fake_redis = MagicMock()
    fake_rq = SimpleNamespace(
        Queue=MagicMock(return_value=mock_queue),
        Worker=SimpleNamespace(count=MagicMock(return_value=0)),
    )
    with (
        patch.dict(sys.modules, {"redis": fake_redis, "rq": fake_rq}),
        patch.object(job_service.settings, "USE_RQ_WORKER", True),
        patch.object(job_service.settings, "REDIS_URL", "redis://localhost:6379/0"),
    ):
        ok = job_service._try_enqueue_rq("job-99", "data/a.mp4", {"conf_threshold": 0.5}, "a.mp4")

    assert ok is False
    mock_queue.enqueue.assert_not_called()
