"""
Idempotent seeder for the 3 curated public demo videos and their real
processed tracking results (backed by Cloudflare R2 objects under `demo/`).
"""

import logging
import uuid
from datetime import datetime
from typing import Any, Dict, List

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from backend.app.models.track_result import TrackResult
from backend.app.models.tracking_job import JobStatus, TrackingJob
from backend.app.models.user import User
from backend.app.models.video import Video

logger = logging.getLogger(__name__)

DEMO_SYSTEM_EMAIL = "demo@system.local"

DEMO_SEED_RECORDS: List[Dict[str, Any]] = [
    {
        "video": {
            "id": "6a33813a-01b2-4cff-a3e5-8b05d83435b5",
            "filename": "Demo_Video.mp4",
            "file_path": "s3://demo/6a33813a-01b2-4cff-a3e5-8b05d83435b5/Demo_Video.mp4",
            "file_size": 1954608,
            "fps": 29.97002997002997,
            "duration": 22.022000000000002,
            "width": 768,
            "height": 432,
            "frame_count": 660,
            "created_at": "2026-12-06T20:50:48.722402+00:00",
        },
        "job": {
            "id": "293ec9a6-025b-4984-aa57-600fd04e3db9",
            "video_id": "6a33813a-01b2-4cff-a3e5-8b05d83435b5",
            "status": "COMPLETED",
            "progress": 100,
            "config": {
                "conf_threshold": 0.25,
                "max_cosine_distance": 0.2,
                "max_age": 30,
                "n_init": 1,
                "reid_weights": None,
                "target_classes": [0, 1, 2, 3, 5, 7, 24, 26, 28],
            },
            "created_at": "2026-12-06T20:51:14.350713+00:00",
        },
        "result": {
            "id": "c9d9afcd-bc0c-47f2-bc67-4ec7f11fa4e8",
            "job_id": "293ec9a6-025b-4984-aa57-600fd04e3db9",
            "total_tracks": 192,
            "fps": 1.1274020515131122,
            "output_video_path": "s3://demo/293ec9a6-025b-4984-aa57-600fd04e3db9/annotated.mp4",
            "output_mot_path": "s3://demo/293ec9a6-025b-4984-aa57-600fd04e3db9/mot.txt",
            "summary_json": {
                "total_tracks": 192,
                "total_detections": 11979,
                "total_frames": 659,
                "first_frame": 2,
                "last_frame": 660,
                "avg_track_length": 62.39,
                "longest_track_frames": 529,
                "tracks": [
                    {"track_id": 40, "class_id": 0, "class_name": "person", "frames": 529, "avg_confidence": 0.748, "first_frame": 38, "last_frame": 579},
                    {"track_id": 67, "class_id": 2, "class_name": "car", "frames": 518, "avg_confidence": 0.5512, "first_frame": 80, "last_frame": 660},
                    {"track_id": 156, "class_id": 0, "class_name": "person", "frames": 436, "avg_confidence": 0.4416, "first_frame": 222, "last_frame": 660},
                    {"track_id": 7, "class_id": 0, "class_name": "person", "frames": 353, "avg_confidence": 0.8181, "first_frame": 2, "last_frame": 355},
                    {"track_id": 23, "class_id": 2, "class_name": "car", "frames": 351, "avg_confidence": 0.61, "first_frame": 22, "last_frame": 477},
                    {"track_id": 210, "class_id": 0, "class_name": "person", "frames": 304, "avg_confidence": 0.7217, "first_frame": 352, "last_frame": 660},
                    {"track_id": 2, "class_id": 0, "class_name": "person", "frames": 303, "avg_confidence": 0.7519, "first_frame": 2, "last_frame": 315},
                    {"track_id": 146, "class_id": 2, "class_name": "car", "frames": 298, "avg_confidence": 0.7497, "first_frame": 205, "last_frame": 528},
                    {"track_id": 37, "class_id": 2, "class_name": "car", "frames": 291, "avg_confidence": 0.5686, "first_frame": 34, "last_frame": 398},
                    {"track_id": 88, "class_id": 2, "class_name": "car", "frames": 285, "avg_confidence": 0.5695, "first_frame": 115, "last_frame": 483},
                ],
            },
            "created_at": "2026-12-06T21:01:16.443172+00:00",
        },
    },
    {
        "video": {
            "id": "2bd6ac07-5341-48e6-a585-98d3b059efe9",
            "filename": "DemoVideo.mp4",
            "file_path": "s3://demo/2bd6ac07-5341-48e6-a585-98d3b059efe9/DemoVideo.mp4",
            "file_size": 3208714,
            "fps": 23.976,
            "duration": 29.904904904904907,
            "width": 768,
            "height": 432,
            "frame_count": 717,
            "created_at": "2026-12-06T20:51:36.460264+00:00",
        },
        "job": {
            "id": "7b4b520b-8d4f-450c-b961-70da45441d79",
            "video_id": "2bd6ac07-5341-48e6-a585-98d3b059efe9",
            "status": "COMPLETED",
            "progress": 100,
            "config": {
                "conf_threshold": 0.25,
                "max_cosine_distance": 0.2,
                "max_age": 30,
                "n_init": 1,
                "reid_weights": None,
                "target_classes": [0, 1, 2, 3, 5, 7, 24, 26, 28],
            },
            "created_at": "2026-12-06T20:51:46.105517+00:00",
        },
        "result": {
            "id": "4625dc93-0783-419d-806a-d3835f8221cc",
            "job_id": "7b4b520b-8d4f-450c-b961-70da45441d79",
            "total_tracks": 188,
            "fps": 1.2450799674746416,
            "output_video_path": "s3://demo/7b4b520b-8d4f-450c-b961-70da45441d79/annotated.mp4",
            "output_mot_path": "s3://demo/7b4b520b-8d4f-450c-b961-70da45441d79/mot.txt",
            "summary_json": {
                "total_tracks": 188,
                "total_detections": 9436,
                "total_frames": 716,
                "first_frame": 2,
                "last_frame": 717,
                "avg_track_length": 50.19,
                "longest_track_frames": 600,
                "tracks": [
                    {"track_id": 66, "class_id": 0, "class_name": "person", "frames": 600, "avg_confidence": 0.7578, "first_frame": 87, "last_frame": 717},
                    {"track_id": 14, "class_id": 0, "class_name": "person", "frames": 565, "avg_confidence": 0.7189, "first_frame": 10, "last_frame": 675},
                    {"track_id": 2, "class_id": 0, "class_name": "person", "frames": 422, "avg_confidence": 0.7846, "first_frame": 2, "last_frame": 456},
                    {"track_id": 165, "class_id": 2, "class_name": "car", "frames": 367, "avg_confidence": 0.6392, "first_frame": 271, "last_frame": 712},
                    {"track_id": 193, "class_id": 0, "class_name": "person", "frames": 330, "avg_confidence": 0.6847, "first_frame": 355, "last_frame": 717},
                    {"track_id": 119, "class_id": 0, "class_name": "person", "frames": 318, "avg_confidence": 0.7852, "first_frame": 183, "last_frame": 538},
                    {"track_id": 145, "class_id": 0, "class_name": "person", "frames": 248, "avg_confidence": 0.8503, "first_frame": 231, "last_frame": 479},
                    {"track_id": 184, "class_id": 2, "class_name": "car", "frames": 245, "avg_confidence": 0.4018, "first_frame": 314, "last_frame": 641},
                    {"track_id": 147, "class_id": 0, "class_name": "person", "frames": 227, "avg_confidence": 0.7416, "first_frame": 235, "last_frame": 520},
                    {"track_id": 224, "class_id": 0, "class_name": "person", "frames": 225, "avg_confidence": 0.8596, "first_frame": 470, "last_frame": 697},
                ],
            },
            "created_at": "2026-12-06T21:01:41.783856+00:00",
        },
    },
    {
        "video": {
            "id": "f3f4a70d-54a1-4ff3-8e2e-90d84402794c",
            "filename": "Demovideo4.mp4",
            "file_path": "s3://demo/f3f4a70d-54a1-4ff3-8e2e-90d84402794c/Demovideo4.mp4",
            "file_size": 6600664,
            "fps": 59.94005994005994,
            "duration": 24.140783333333335,
            "width": 768,
            "height": 432,
            "frame_count": 1447,
            "created_at": "2026-12-06T21:01:54.572716+00:00",
        },
        "job": {
            "id": "21dec75b-a98c-4571-89c3-c56534f29e76",
            "video_id": "f3f4a70d-54a1-4ff3-8e2e-90d84402794c",
            "status": "COMPLETED",
            "progress": 100,
            "config": {
                "conf_threshold": 0.25,
                "max_cosine_distance": 0.2,
                "max_age": 30,
                "n_init": 1,
                "reid_weights": None,
                "target_classes": [0, 1, 2, 3, 5, 7, 24, 26, 28],
            },
            "created_at": "2026-12-06T21:02:10.680636+00:00",
        },
        "result": {
            "id": "e590a194-5d7d-40a2-be3d-54ea8cbf5b18",
            "job_id": "21dec75b-a98c-4571-89c3-c56534f29e76",
            "total_tracks": 238,
            "fps": 1.1991758916511766,
            "output_video_path": "s3://demo/21dec75b-a98c-4571-89c3-c56534f29e76/annotated.mp4",
            "output_mot_path": "s3://demo/21dec75b-a98c-4571-89c3-c56534f29e76/mot.txt",
            "summary_json": {
                "total_tracks": 238,
                "total_detections": 22838,
                "total_frames": 1446,
                "first_frame": 2,
                "last_frame": 1447,
                "avg_track_length": 95.96,
                "longest_track_frames": 1343,
                "tracks": [
                    {"track_id": 26, "class_id": 0, "class_name": "person", "frames": 1343, "avg_confidence": 0.5111, "first_frame": 64, "last_frame": 1447},
                    {"track_id": 63, "class_id": 0, "class_name": "person", "frames": 1231, "avg_confidence": 0.4949, "first_frame": 176, "last_frame": 1447},
                    {"track_id": 56, "class_id": 0, "class_name": "person", "frames": 804, "avg_confidence": 0.4255, "first_frame": 156, "last_frame": 1168},
                    {"track_id": 140, "class_id": 0, "class_name": "person", "frames": 736, "avg_confidence": 0.6062, "first_frame": 470, "last_frame": 1282},
                    {"track_id": 8, "class_id": 0, "class_name": "person", "frames": 628, "avg_confidence": 0.6525, "first_frame": 2, "last_frame": 643},
                    {"track_id": 233, "class_id": 0, "class_name": "person", "frames": 604, "avg_confidence": 0.7741, "first_frame": 844, "last_frame": 1447},
                    {"track_id": 127, "class_id": 0, "class_name": "person", "frames": 568, "avg_confidence": 0.6864, "first_frame": 405, "last_frame": 995},
                    {"track_id": 248, "class_id": 0, "class_name": "person", "frames": 530, "avg_confidence": 0.6677, "first_frame": 917, "last_frame": 1447},
                    {"track_id": 238, "class_id": 0, "class_name": "person", "frames": 515, "avg_confidence": 0.6776, "first_frame": 875, "last_frame": 1396},
                    {"track_id": 258, "class_id": 0, "class_name": "person", "frames": 512, "avg_confidence": 0.7792, "first_frame": 936, "last_frame": 1447},
                ],
            },
            "created_at": "2026-12-06T21:22:35.760865+00:00",
        },
    },
]


async def ensure_demo_records_seeded(session: AsyncSession) -> None:
    """
    Ensure the 3 curated demo videos, jobs, and track results exist in the
    connected database (e.g., on fresh Cloud Run / production deployments).
    """
    demo_video_ids = [item["video"]["id"] for item in DEMO_SEED_RECORDS]
    existing_vids = set(
        (await session.execute(select(Video.id).where(Video.id.in_(demo_video_ids)))).scalars().all()
    )
    if len(existing_vids) == len(DEMO_SEED_RECORDS):
        return

    demo_user = (
        await session.execute(select(User).where(User.email == DEMO_SYSTEM_EMAIL))
    ).scalar_one_or_none()
    if demo_user is None:
        demo_user = User(
            id=str(uuid.uuid4()),
            email=DEMO_SYSTEM_EMAIL,
            full_name="Public Demo Showcase",
            auth_provider="local",
            is_active=False,
        )
        session.add(demo_user)
        await session.flush()

    inserted = 0
    for item in DEMO_SEED_RECORDS:
        v_data = item["video"]
        j_data = item["job"]
        r_data = item["result"]

        if v_data["id"] not in existing_vids:
            session.add(
                Video(
                    id=v_data["id"],
                    user_id=demo_user.id,
                    filename=v_data["filename"],
                    file_path=v_data["file_path"],
                    file_size=v_data["file_size"],
                    fps=v_data["fps"],
                    duration=v_data["duration"],
                    width=v_data["width"],
                    height=v_data["height"],
                    frame_count=v_data["frame_count"],
                    created_at=datetime.fromisoformat(v_data["created_at"]),
                )
            )
            inserted += 1

        job_exists = (
            await session.execute(select(TrackingJob.id).where(TrackingJob.id == j_data["id"]))
        ).scalar_one_or_none()
        if job_exists is None:
            session.add(
                TrackingJob(
                    id=j_data["id"],
                    video_id=j_data["video_id"],
                    user_id=demo_user.id,
                    status=JobStatus(j_data["status"]),
                    progress=j_data["progress"],
                    config=j_data["config"],
                    error_message=None,
                    created_at=datetime.fromisoformat(j_data["created_at"]),
                )
            )

        res_exists = (
            await session.execute(select(TrackResult.job_id).where(TrackResult.job_id == r_data["job_id"]))
        ).scalar_one_or_none()
        if res_exists is None:
            session.add(
                TrackResult(
                    id=r_data["id"],
                    job_id=r_data["job_id"],
                    total_tracks=r_data["total_tracks"],
                    fps=r_data["fps"],
                    output_video_path=r_data["output_video_path"],
                    output_mot_path=r_data["output_mot_path"],
                    summary_json=r_data["summary_json"],
                    created_at=datetime.fromisoformat(r_data["created_at"]),
                )
            )

    await session.commit()
    if inserted:
        logger.info("[DEMO SEED] Seeded %s public demo video record(s).", inserted)
