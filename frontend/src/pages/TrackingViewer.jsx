import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  API_BASE_URL,
  BACKEND_BASE_URL,
  authHeaders,
  getJobApi,
  getJobResultsApi,
  getJobFramesApi,
  getJobsApi,
  getVideosApi,
  downloadJobArtifactApi,
  deleteJobApi,
  createJobApi,
  getDemoJobApi,
  getDemoJobResultsApi,
  getDemoJobFramesApi,
  getDemoJobsApi,
  getDemoVideosApi,
  downloadDemoJobArtifactApi,
} from '../api/client';
import { formatDateTime } from '../utils/format';
import ConfirmModal from '../components/ConfirmModal';

/* Palette used to colour-code the tracked identities on the canvas overlay. */
const TRACK_PALETTE = [
  '#00e5ff', '#10b981', '#f59e0b', '#f43f5e', '#a78bfa',
  '#38bdf8', '#fb923c', '#4ade80', '#e879f9', '#facc15',
];

const trackColor = (trackId) =>
  TRACK_PALETTE[Math.abs(Number(trackId) || 0) % TRACK_PALETTE.length];

const STATUS_BADGE = {
  COMPLETED: 'badge badge-completed',
  PROCESSING: 'badge badge-processing',
  QUEUED: 'badge badge-cyan',
  FAILED: 'badge badge-failed',
};

export default function DetectionWorkspace({ selectedJobId, setSelectedJobId, uploadedVideoUrl, onCloneJob, setActivePage, isAuthenticated = true, onRequireAuth }) {
  /* ----------------------------- server state ---------------------------- */
  const [job, setJob] = useState(null);
  const [results, setResults] = useState(null);
  const [frameData, setFrameData] = useState(null);
  const [videoMeta, setVideoMeta] = useState(null);
  const [sourceVideoUrl, setSourceVideoUrl] = useState(null);
  const [resolvedJobId, setResolvedJobId] = useState(null);
  const [loadError, setLoadError] = useState(null);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [isRetrying, setIsRetrying] = useState(false);

  /* ---------------------------- playback state ---------------------------- */
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentFrame, setCurrentFrame] = useState(1);
  const [playbackSpeed, setPlaybackSpeed] = useState(1);

  /* ---------------------------- view mode state ---------------------------- */
  const [viewMode, setViewMode] = useState('interactive');

  /* ---------------------------- overlay state ----------------------------- */
  const [overlays, setOverlays] = useState({
    boundingBoxes: true,
    trackIds: true,
    confidence: true,
    trajectory: false,
    heatmap: false,
  });
  const [hiddenTracks, setHiddenTracks] = useState(() => new Set());
  const [selectedTrackId, setSelectedTrackId] = useState(null);
  const [trackSearch, setTrackSearch] = useState('');
  const [classFilter, setClassFilter] = useState('ALL');
  const [showAllTracks, setShowAllTracks] = useState(false);
  const [videoDuration, setVideoDuration] = useState(0);

  /* --------------------------- download state ---------------------------- */
  const [downloadState, setDownloadState] = useState({});
  const [downloadMessage, setDownloadMessage] = useState(null);

  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const rafRef = useRef(null);

  /* ======================= job / artifact data loading ==================== */

  /* When the viewer is opened directly from the sidebar there is no explicit
     job selection, so the most recent run (or demo run for guests) is resolved. */
  useEffect(() => {
    if (selectedJobId) {
      return undefined;
    }

    let cancelled = false;

    const resolveLatestJob = async () => {
      const jobs = isAuthenticated ? await getJobsApi() : await getDemoJobsApi();
      if (cancelled || !Array.isArray(jobs) || jobs.length === 0) return;
      const latest = [...jobs].sort(
        (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
      )[0];
      if (latest && !cancelled) setResolvedJobId(latest.id);
    };

    resolveLatestJob();

    return () => {
      cancelled = true;
    };
  }, [selectedJobId, isAuthenticated]);

  const jobId = selectedJobId || resolvedJobId;

  useEffect(() => {
    if (!jobId) {
      return undefined;
    }

    let cancelled = false;
    let stopped = false;
    let timer = null;

    const loadArtifacts = async () => {
      const [resultPayload, framePayload] = await Promise.all([
        isAuthenticated ? getJobResultsApi(jobId) : getDemoJobResultsApi(jobId),
        isAuthenticated ? getJobFramesApi(jobId) : getDemoJobFramesApi(jobId),
      ]);
      if (cancelled) return;
      if (resultPayload) setResults(resultPayload);
      if (framePayload) setFrameData(framePayload);
    };

    const loadVideoMeta = async (jobPayload) => {
      const videoPayload = isAuthenticated ? await getVideosApi() : await getDemoVideosApi();
      if (cancelled || !Array.isArray(videoPayload)) return;
      const match = videoPayload.find((video) => video.id === jobPayload?.video_id);
      if (match) setVideoMeta(match);
    };

    const poll = async () => {
      if (stopped || cancelled) return;
      const jobPayload = isAuthenticated ? await getJobApi(jobId) : await getDemoJobApi(jobId);
      if (cancelled) return;

      if (!jobPayload) {
        setLoadError('This tracking job could not be loaded from the backend.');
        stopped = true;
        if (timer) clearInterval(timer);
        return;
      }

      setJob(jobPayload);
      setLoadError(null);
      loadVideoMeta(jobPayload);

      // Stop polling once the pipeline reached a terminal state.
      if (jobPayload.status === 'COMPLETED' || jobPayload.status === 'FAILED') {
        stopped = true;
        if (timer) clearInterval(timer);
        loadArtifacts();
      }
    };

    loadArtifacts();
    poll();

    // Poll the job endpoint every 2 seconds while the job is in flight.
    timer = setInterval(() => {
      if (stopped) {
        clearInterval(timer);
        return;
      }
      poll();
    }, 2000);

    return () => {
      cancelled = true;
      if (timer) clearInterval(timer);
    };
  }, [jobId, isAuthenticated]);

  /* The source clip is only reachable through an authenticated endpoint (or public demo endpoint for guests), so it
     is fetched as a blob and handed to the <video> element as an object URL. */
  useEffect(() => {
    if (!jobId) return undefined;

    let cancelled = false;
    let objectUrl = null;

    const loadSourceVideo = async () => {
      try {
        const sourceEndpoint = isAuthenticated
          ? `${API_BASE_URL}/jobs/${jobId}/source-video`
          : `${API_BASE_URL}/demo/jobs/${jobId}/source-video`;
        const res = await fetch(sourceEndpoint, {
          headers: isAuthenticated ? authHeaders() : {},
        });
        if (!res.ok) return;
        const blob = await res.blob();
        if (cancelled) return;
        objectUrl = window.URL.createObjectURL(blob);
        setSourceVideoUrl(objectUrl);
      } catch {
        /* the annotated artifact is used instead when the source is unavailable */
      }
    };

    loadSourceVideo();

    return () => {
      cancelled = true;
      if (objectUrl) window.URL.revokeObjectURL(objectUrl);
    };
  }, [jobId, isAuthenticated]);

  const handleDirectRetry = async () => {
    if (!isAuthenticated) {
      onRequireAuth?.(
        'Shared sample demo runs cannot be cloned or re-run in guest mode. Log in or create an account to upload videos and run your own tracking jobs.',
        'workspace',
        'Demo Action Restricted'
      );
      return;
    }
    const vId = job?.video_id || videoMeta?.id;
    if (!vId) {
      if (onCloneJob) {
        onCloneJob({
          videoId: job?.video_id,
          videoName: videoMeta?.filename,
          confThreshold: jobConfig?.conf_threshold ?? 0.25,
          cosineDist: jobConfig?.max_cosine_distance ?? 0.20,
          maxAge: jobConfig?.max_age ?? 30,
          nInit: jobConfig?.n_init ?? 1,
        });
      }
      return;
    }

    setIsRetrying(true);
    try {
      const newJob = await createJobApi({
        videoId: vId,
        confThreshold: jobConfig?.conf_threshold ?? 0.25,
        cosineDist: jobConfig?.max_cosine_distance ?? 0.20,
        maxAge: jobConfig?.max_age ?? 30,
        nInit: jobConfig?.n_init ?? 1,
        reidWeights: jobConfig?.reid_weights,
        targetClasses: jobConfig?.target_classes,
      });

      if (setSelectedJobId) {
        setSelectedJobId(newJob.id);
      }
      setResolvedJobId(newJob.id);
      setJob(newJob);
      setResults(null);
      setFrameData(null);
      setLoadError(null);
    } catch (err) {
      console.error('Failed to direct retry job:', err);
      if (onCloneJob) {
        onCloneJob({
          videoId: vId,
          videoName: videoMeta?.filename,
          confThreshold: jobConfig?.conf_threshold ?? 0.25,
          cosineDist: jobConfig?.max_cosine_distance ?? 0.20,
          maxAge: jobConfig?.max_age ?? 30,
          nInit: jobConfig?.n_init ?? 1,
        });
      }
    } finally {
      setIsRetrying(false);
    }
  };

  /* ============================ derived values ============================ */
  const resolveMediaUrl = (url) => {
    if (!url) return null;
    const normalized = !isAuthenticated && url.startsWith('/api/v1/jobs/')
      ? url.replace('/api/v1/jobs/', '/api/v1/demo/jobs/')
      : url;
    if (normalized.startsWith('http://') || normalized.startsWith('https://')) return normalized;
    return `${BACKEND_BASE_URL}${normalized}`;
  };

  // Prioritize direct Cloudflare R2 pre-signed URL or static mount URL for zero-lag HTTP 206 seeking
  const cleanSourceUrl =
    resolveMediaUrl(results?.source_video_url) ||
    sourceVideoUrl ||
    uploadedVideoUrl ||
    null;

  const annotatedVideoUrl =
    results && results.annotated_video_available && results.annotated_video_url
      ? resolveMediaUrl(results.annotated_video_url)
      : null;

  const isPreRendered = viewMode === 'rendered' && Boolean(annotatedVideoUrl);
  // In interactive mode, prefer clean source video so canvas can isolate selected targets cleanly
  const activeVideoSrc = isPreRendered
    ? annotatedVideoUrl
    : (cleanSourceUrl || (!results ? annotatedVideoUrl : null));

  const frameMap = useMemo(() => {
    const frames = frameData?.frames;
    if (!frames) return {};
    const map = {};
    Object.entries(frames).forEach(([key, value]) => {
      map[Number(key)] = value;
    });
    return map;
  }, [frameData]);

  const sourceFps = Number(frameData?.fps) || Number(videoMeta?.fps) || 0;

  const totalFrames =
    Number(frameData?.total_frames) ||
    Number(results?.total_frames) ||
    Number(videoMeta?.frame_count) ||
    0;

  // Ultra-accurate effective FPS calculation with video duration fallback
  const effectiveFps = useMemo(() => {
    if (sourceFps > 0) return sourceFps;
    if (totalFrames > 0 && videoDuration > 0) {
      const calc = totalFrames / videoDuration;
      if (calc >= 5 && calc <= 120) return calc;
    }
    return 30.0;
  }, [sourceFps, totalFrames, videoDuration]);

  // Exact lookup: numeric track_id -> array of frame numbers where this ID was detected
  const trackFrameLookup = useMemo(() => {
    const lookup = new Map();
    if (frameMap) {
      for (const [fKey, dets] of Object.entries(frameMap)) {
        const frameNum = Number(fKey);
        if (Array.isArray(dets)) {
          dets.forEach((d) => {
            const tid = Number(d.track_id);
            if (!lookup.has(tid)) {
              lookup.set(tid, []);
            }
            lookup.get(tid).push(frameNum);
          });
        }
      }
      for (const frames of lookup.values()) {
        frames.sort((a, b) => a - b);
      }
    }
    return lookup;
  }, [frameMap]);

  /* Full per-identity statistics derived from the real MOT frame payload. */
  const trackList = useMemo(() => {
    const frameKeys = Object.keys(frameMap);
    if (frameKeys.length > 0) {
      const map = new Map();
      frameKeys.forEach((key) => {
        const frame = Number(key);
        (frameMap[frame] || []).forEach((det) => {
          const tid = Number(det.track_id);
          let entry = map.get(tid);
          if (!entry) {
            entry = {
              track_id: tid,
              class_id: det.class_id ?? 0,
              class_name: det.class_name || 'person',
              frames: 0,
              confSum: 0,
              first: frame,
              last: frame,
            };
            map.set(tid, entry);
          }
          entry.frames += 1;
          entry.confSum += det.confidence;
          if (det.class_name && det.class_name !== 'person') {
            entry.class_name = det.class_name;
            entry.class_id = det.class_id ?? entry.class_id;
          }
          entry.first = Math.min(entry.first, frame);
          entry.last = Math.max(entry.last, frame);
        });
      });
      return Array.from(map.values())
        .map((entry) => ({
          track_id: entry.track_id,
          class_id: entry.class_id,
          class_name: entry.class_name,
          frames: entry.frames,
          avg_confidence: entry.frames ? entry.confSum / entry.frames : 0,
          first: entry.first,
          last: entry.last,
        }))
        .sort((a, b) => b.frames - a.frames);
    }

    return (results?.tracks || []).map((track) => ({
      track_id: Number(track.track_id),
      class_id: track.class_id ?? 0,
      class_name: track.class_name || 'person',
      frames: track.frames,
      avg_confidence: track.avg_confidence,
      first: track.first_frame,
      last: track.last_frame,
    }));
  }, [frameMap, results]);

  // On initial load, keep selectedTrackId as null so that all tracked objects
  // are visible simultaneously. Clicking any identity card enters Solo Target Tracking Mode.

  const currentDetections = useMemo(
    () => frameMap[currentFrame] || [],
    [frameMap, currentFrame]
  );

  const statusCounts = useMemo(() => {
    let active = currentDetections.length;
    let fresh = 0;
    let lost = 0;
    trackList.forEach((track) => {
      if (track.first === currentFrame) fresh += 1;
      if (track.last < currentFrame) lost += 1;
    });
    if (active === 0) active = 0;
    return { active, fresh, lost };
  }, [currentDetections, trackList, currentFrame]);

  const selectedTrack = trackList.find((track) => Number(track.track_id) === Number(selectedTrackId)) || null;

  // Selected track's full detection timeline
  const selectedTrackFrames = useMemo(() => {
    if (selectedTrackId === null) return [];
    return trackFrameLookup.get(Number(selectedTrackId)) || [];
  }, [selectedTrackId, trackFrameLookup]);

  const prevFrameForSelected = useMemo(() => {
    const past = selectedTrackFrames.filter((f) => f < currentFrame);
    return past.length > 0 ? past[past.length - 1] : null;
  }, [selectedTrackFrames, currentFrame]);

  const nextFrameForSelected = useMemo(() => {
    const future = selectedTrackFrames.filter((f) => f > currentFrame);
    return future.length > 0 ? future[0] : null;
  }, [selectedTrackFrames, currentFrame]);

  /* ============================= canvas overlay =========================== */
  const drawOverlay = useCallback(() => {
    const canvas = canvasRef.current;
    const video = videoRef.current;
    if (!canvas || !video) return;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const bounds = canvas.getBoundingClientRect();
    if (bounds.width === 0 || bounds.height === 0) return;

    const dpr = window.devicePixelRatio || 1;
    const pixelWidth = Math.round(bounds.width * dpr);
    const pixelHeight = Math.round(bounds.height * dpr);
    if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
      canvas.width = pixelWidth;
      canvas.height = pixelHeight;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, bounds.width, bounds.height);

    const videoWidth = video.videoWidth;
    const videoHeight = video.videoHeight;
    if (!videoWidth || !videoHeight) return;

    // The video uses object-fit: contain, so the rendered content is letterboxed.
    const scale = Math.min(bounds.width / videoWidth, bounds.height / videoHeight);
    const offsetX = (bounds.width - videoWidth * scale) / 2;
    const offsetY = (bounds.height - videoHeight * scale) / 2;

    // MOT frame ids are 1-based: the frame displayed at video time t is floor(t * fps) + 1.
    // When paused (after jumping or scrubbing), currentFrame is the exact, authoritative frame.
    // When actively playing, synchronize frameNumber with video.currentTime.
    const frameNumber = isPlaying && effectiveFps > 0
      ? Math.max(1, Math.min(totalFrames || Number.MAX_SAFE_INTEGER, Math.floor(video.currentTime * effectiveFps) + 1))
      : currentFrame;
    const detections = frameMap[frameNumber] || [];

    // Pre-rendered video already has annotations permanently baked into the frames.
    if (isPreRendered) return;

    // Motion path of the selected identity.
    if ((overlays.trajectory || selectedTrackId !== null) && selectedTrackId !== null) {
      const points = [];
      const startF = Math.max(1, frameNumber - 90);
      for (let frame = startF; frame <= frameNumber; frame += 1) {
        const list = frameMap[frame];
        if (!list) continue;
        const det = list.find((item) => Number(item.track_id) === Number(selectedTrackId));
        if (det) {
          points.push([
            offsetX + (det.x1 + det.w / 2) * scale,
            offsetY + (det.y1 + det.h / 2) * scale,
          ]);
        }
      }
      if (points.length > 1) {
        ctx.save();
        ctx.strokeStyle = trackColor(selectedTrackId);
        ctx.lineWidth = 2.5;
        ctx.setLineDash([4, 4]);
        ctx.beginPath();
        ctx.moveTo(points[0][0], points[0][1]);
        points.slice(1).forEach((point) => ctx.lineTo(point[0], point[1]));
        ctx.stroke();
        ctx.restore();
      }
    }

    // Motion Density / Activity Heatmap overlay
    if (overlays.heatmap && frameMap) {
      ctx.save();
      ctx.globalCompositeOperation = 'screen';
      const allFrames = Object.keys(frameMap);
      const step = allFrames.length > 250 ? 3 : 1;

      for (let i = 0; i < allFrames.length; i += step) {
        const fKey = allFrames[i];
        const fNum = Number(fKey);
        // During active video playback, accumulate heat up to the current frame
        if (isPlaying && fNum > currentFrame) continue;

        const list = frameMap[fKey];
        if (!list) continue;

        for (let j = 0; j < list.length; j += 1) {
          const det = list[j];
          if (selectedTrackId !== null && Number(det.track_id) !== Number(selectedTrackId)) continue;
          if (hiddenTracks.has(det.track_id)) continue;

          const cx = offsetX + (det.x1 + det.w / 2) * scale;
          const cy = offsetY + (det.y1 + det.h / 2) * scale;
          const radius = Math.max(18, Math.min(60, (det.w + det.h) * 0.22 * scale));

          const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, radius);
          grad.addColorStop(0, 'rgba(255, 68, 68, 0.20)');
          grad.addColorStop(0.35, 'rgba(255, 170, 0, 0.14)');
          grad.addColorStop(0.7, 'rgba(0, 229, 255, 0.08)');
          grad.addColorStop(1, 'rgba(0, 229, 255, 0)');

          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(cx, cy, radius, 0, Math.PI * 2);
          ctx.fill();
        }
      }
      ctx.restore();
    }

    const shouldDrawBoxes = overlays.boundingBoxes;
    const shouldDrawLabels = overlays.trackIds || overlays.confidence;

    if (!shouldDrawBoxes && !shouldDrawLabels) return;

    const soloMode = selectedTrackId !== null;

    detections.forEach((det) => {
      const isSelected = soloMode && Number(det.track_id) === Number(selectedTrackId);

      // Solo Target Tracking: When an object is selected, hide all other objects so only the selected object's bounding box remains visible
      if (soloMode && !isSelected) return;

      if (hiddenTracks.has(det.track_id) && !isSelected) return;

      const x = offsetX + det.x1 * scale;
      const y = offsetY + det.y1 * scale;
      const width = Math.max(2, det.w * scale);
      const height = Math.max(2, det.h * scale);
      const color = trackColor(det.track_id);

      if (shouldDrawBoxes || isSelected) {
        ctx.save();
        ctx.strokeStyle = isSelected ? '#00e5ff' : color;
        ctx.lineWidth = isSelected ? 3 : 2;
        ctx.shadowColor = isSelected ? '#00e5ff' : color;
        ctx.shadowBlur = isSelected ? 16 : 6;
        ctx.strokeRect(x, y, width, height);

        // Tactical HUD corner reticles for selected object
        if (isSelected) {
          const corner = Math.max(6, Math.min(14, width * 0.25, height * 0.25));
          ctx.strokeStyle = '#00e5ff';
          ctx.lineWidth = 3;
          ctx.shadowBlur = 10;
          // Top-left
          ctx.beginPath();
          ctx.moveTo(x - 2, y + corner);
          ctx.lineTo(x - 2, y - 2);
          ctx.lineTo(x + corner, y - 2);
          ctx.stroke();
          // Top-right
          ctx.beginPath();
          ctx.moveTo(x + width + 2 - corner, y - 2);
          ctx.lineTo(x + width + 2, y - 2);
          ctx.lineTo(x + width + 2, y + corner);
          ctx.stroke();
          // Bottom-left
          ctx.beginPath();
          ctx.moveTo(x - 2, y + height + 2 - corner);
          ctx.lineTo(x - 2, y + height + 2);
          ctx.lineTo(x + corner, y + height + 2);
          ctx.stroke();
          // Bottom-right
          ctx.beginPath();
          ctx.moveTo(x + width + 2 - corner, y + height + 2);
          ctx.lineTo(x + width + 2, y + height + 2);
          ctx.lineTo(x + width + 2, y + height + 2 - corner);
          ctx.stroke();
        }
        ctx.restore();
      }

      if (shouldDrawLabels || isSelected) {
        const parts = [];
        const cname = (det.class_name || 'person').toUpperCase();
        if (overlays.trackIds || isSelected) parts.push(`#${det.track_id} ${cname}`);
        if (overlays.confidence) parts.push(`${Math.round(det.confidence * 100)}%`);
        if (isSelected) parts.push('LOCKED');
        const label = parts.join(' ');
        if (label) {
          ctx.save();
          ctx.font = isSelected ? '700 12px "JetBrains Mono", monospace' : '600 11px "JetBrains Mono", monospace';
          const textWidth = ctx.measureText(label).width;
          const textHeight = 16;
          const labelY = y - textHeight - 3 < 0 ? y : y - textHeight - 3;
          ctx.fillStyle = isSelected ? '#00e5ff' : color;
          ctx.fillRect(x, labelY, textWidth + 8, textHeight);
          ctx.fillStyle = '#040D14';
          ctx.fillText(label, x + 4, labelY + textHeight - 4);
          ctx.restore();
        }
      }
    });
  }, [frameMap, effectiveFps, currentFrame, overlays, hiddenTracks, selectedTrackId, isPreRendered, isPlaying, totalFrames]);

  /* Animation loop: keeps the overlay aligned with the playing video. */
  useEffect(() => {
    let running = true;

    const loop = () => {
      if (!running) return;

      const video = videoRef.current;
      if (video && !video.paused && effectiveFps > 0 && video.duration) {
        const frameNumber = Math.max(
          1,
          Math.min(totalFrames || Number.MAX_SAFE_INTEGER, Math.floor(video.currentTime * effectiveFps) + 1)
        );
        setCurrentFrame((prev) => (prev === frameNumber ? prev : frameNumber));
      }

      drawOverlay();
      rafRef.current = window.requestAnimationFrame(loop);
    };

    rafRef.current = window.requestAnimationFrame(loop);

    return () => {
      running = false;
      if (rafRef.current) window.cancelAnimationFrame(rafRef.current);
    };
  }, [drawOverlay, effectiveFps, totalFrames]);

  /* =========================== playback controls ========================== */
  const handlePlayPause = () => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      video.play();
      setIsPlaying(true);
    } else {
      video.pause();
      setIsPlaying(false);
    }
  };

  const handleSpeedChange = (spd) => {
    setPlaybackSpeed(spd);
    if (videoRef.current) videoRef.current.playbackRate = spd;
  };

  const handleFrameStep = (delta) => {
    const video = videoRef.current;
    const fps = effectiveFps > 0 ? effectiveFps : 30;
    const nextFrame = Math.min(totalFrames || 1, Math.max(1, currentFrame + delta));

    setCurrentFrame(nextFrame);
    if (video) {
      video.pause();
      setIsPlaying(false);
      video.currentTime = Math.max(0, (nextFrame - 0.5) / fps);
    }
  };

  const handleScrubberChange = (val) => {
    const fps = effectiveFps > 0 ? effectiveFps : 30;
    setCurrentFrame(val);
    const video = videoRef.current;
    if (video) {
      video.currentTime = Math.max(0, (val - 0.5) / fps);
    }
  };

  const formatTime = (frame) => {
    const fps = effectiveFps > 0 ? effectiveFps : 30;
    const totalSeconds = Math.max(0, (frame - 0.5) / fps);
    const mins = String(Math.floor(totalSeconds / 60)).padStart(2, '0');
    const secs = String(Math.floor(totalSeconds % 60)).padStart(2, '0');
    const ms = String(Math.floor((totalSeconds % 1) * 100)).padStart(2, '0');
    return `${mins}:${secs}.${ms}`;
  };

  /* ============================== downloads =============================== */
  const handleDownload = async (kind) => {
    if (!jobId) return;
    setDownloadState((prev) => ({ ...prev, [kind]: 'loading' }));
    setDownloadMessage(null);
    try {
      if (isAuthenticated) {
        await downloadJobArtifactApi(jobId, kind);
      } else {
        await downloadDemoJobArtifactApi(jobId, kind);
      }
      setDownloadState((prev) => ({ ...prev, [kind]: 'done' }));
      window.setTimeout(
        () => setDownloadState((prev) => ({ ...prev, [kind]: null })),
        2500
      );
    } catch (err) {
      setDownloadState((prev) => ({ ...prev, [kind]: 'error' }));
      setDownloadMessage(err.message);
    }
  };

  /* ================================ helpers =============================== */
  const toggleOverlay = (key) => {
    if (viewMode === 'rendered') {
      setViewMode('interactive');
    }
    setOverlays((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const toggleTrackVisibility = (trackId) => {
    setHiddenTracks((prev) => {
      const next = new Set(prev);
      if (next.has(trackId)) next.delete(trackId);
      else next.add(trackId);
      return next;
    });
  };

  // Jump to an exact frame with 100% mathematical certainty that the object exists on that frame.
  // When preferredFrame is null (e.g. clicking an object ID), it automatically jumps to the FIRST frame the object appears.
  const jumpToTrack = (trackId, preferredFrame = null) => {
    const numericTrackId = Number(trackId);
    setSelectedTrackId(numericTrackId);

    // Auto-switch to interactive overlay mode if on pre-rendered video so highlight reticle is shown
    if (viewMode === 'rendered') {
      setViewMode('interactive');
    }

    const availableFrames = trackFrameLookup.get(numericTrackId) || [];
    const targetTrack = trackList.find((t) => Number(t.track_id) === numericTrackId);

    let targetFrame = null;

    if (availableFrames.length > 0) {
      if (preferredFrame !== null && preferredFrame !== undefined) {
        // Explicit frame requested (e.g. Next, Prev, Last, Nearest step buttons)
        if (availableFrames.includes(Number(preferredFrame))) {
          targetFrame = Number(preferredFrame);
        } else {
          const pref = Number(preferredFrame);
          targetFrame = availableFrames.reduce((prev, curr) =>
            Math.abs(curr - pref) < Math.abs(prev - pref) ? curr : prev
          );
        }
      } else {
        // REQUIREMENT: Automatically jump to the frame where that object FIRST appears!
        targetFrame = availableFrames[0];
      }
    } else if (targetTrack?.first) {
      targetFrame = targetTrack.first;
    } else if (preferredFrame !== null && preferredFrame !== undefined) {
      targetFrame = Number(preferredFrame);
    }

    if (targetFrame && targetFrame >= 1) {
      const fps = effectiveFps > 0 ? effectiveFps : 30;
      setCurrentFrame(targetFrame);

      const video = videoRef.current;
      if (video) {
        video.pause();
        setIsPlaying(false);
        // CRITICAL: Seek to the frame MIDPOINT (targetFrame - 0.5) / fps.
        // Seeking to (targetFrame - 1) / fps hits the knife-edge lower boundary where
        // decoder PTS jitter or IEEE-754 precision drops into frame (targetFrame - 1).
        // (targetFrame - 0.5) gives a rock-solid +/- 50% frame safety buffer!
        const targetTime = Math.max(0, (targetFrame - 0.5) / fps);
        video.currentTime = targetTime;
      }
    }
  };

  // Toggle selection: Clicking an already selected object ID exits solo mode and reveals all bounding boxes
  const handleTrackCardClick = (trackId) => {
    const numericTrackId = Number(trackId);
    if (selectedTrackId === numericTrackId) {
      setSelectedTrackId(null);
    } else {
      jumpToTrack(numericTrackId, null);
    }
  };

  const selectTrack = (trackId) => {
    handleTrackCardClick(trackId);
  };

  const handleCanvasClick = (e) => {
    const canvas = canvasRef.current;
    const video = videoRef.current;
    if (!canvas || !video || !video.videoWidth) return;

    const bounds = canvas.getBoundingClientRect();
    const clickX = e.clientX - bounds.left;
    const clickY = e.clientY - bounds.top;

    const videoWidth = video.videoWidth;
    const videoHeight = video.videoHeight;
    const scale = Math.min(bounds.width / videoWidth, bounds.height / videoHeight);
    const offsetX = (bounds.width - videoWidth * scale) / 2;
    const offsetY = (bounds.height - videoHeight * scale) / 2;

    const frameNumber = isPlaying && effectiveFps > 0
      ? Math.max(1, Math.min(totalFrames || Number.MAX_SAFE_INTEGER, Math.floor(video.currentTime * effectiveFps) + 1))
      : currentFrame;
    const detections = frameMap[frameNumber] || [];

    const hit = [...detections].reverse().find((det) => {
      const x = offsetX + det.x1 * scale;
      const y = offsetY + det.y1 * scale;
      const w = Math.max(2, det.w * scale);
      const h = Math.max(2, det.h * scale);
      return clickX >= x && clickX <= x + w && clickY >= y && clickY <= y + h;
    });

    if (hit) {
      jumpToTrack(hit.track_id, frameNumber);
    }
  };

  const overlayCount = Object.values(overlays).filter(Boolean).length;
  const status = !jobId ? 'IDLE' : (job?.status || (results?.status ?? 'PROCESSING'));
  const jobConfig = job?.config || {};

  const availableClasses = useMemo(() => {
    const set = new Set();
    trackList.forEach((t) => {
      if (t.class_name) set.add(t.class_name.toUpperCase());
    });
    return ['ALL', ...Array.from(set).sort()];
  }, [trackList]);

  const filteredTracks = useMemo(() => {
    let list = trackList;
    if (classFilter !== 'ALL') {
      list = list.filter((t) => (t.class_name || 'person').toUpperCase() === classFilter);
    }
    if (trackSearch.trim()) {
      const q = trackSearch.trim().replace(/^#/, '').toLowerCase();
      list = list.filter((t) => 
        String(t.track_id).toLowerCase().includes(q) || 
        (t.class_name || '').toLowerCase().includes(q)
      );
    }
    return list;
  }, [trackList, classFilter, trackSearch]);

  const visibleTracks = showAllTracks ? filteredTracks : filteredTracks.slice(0, 10);

  return (
    <div style={{
      display: 'grid',
      gridTemplateColumns: '240px 1fr 280px',
      gap: '16px',
      height: 'calc(100vh - 92px)',
      overflow: 'hidden'
    }}>
      {/* LEFT PANEL: Overlays, Filters & Track States */}
      <div className="glass-card glass-card-static" style={{
        padding: '16px',
        display: 'flex',
        flexDirection: 'column',
        gap: '20px',
        overflowY: 'auto'
      }}>
        {/* Active Sequence Header */}
        <div>
          <div className="font-mono" style={{ fontSize: '0.65rem', color: 'var(--text-muted)', letterSpacing: '0.08em' }}>
            CURRENT VIDEO
          </div>
          <div className="font-mono" style={{ fontSize: '0.82rem', fontWeight: 700, color: 'var(--text-primary)', marginTop: '4px', wordBreak: 'break-all' }}>
            {videoMeta?.filename || job?.video_id || (!jobId ? 'No video selected' : 'Loading...')}
          </div>
          <div style={{ fontSize: '0.72rem', color: 'var(--text-secondary)', marginTop: '2px' }}>
            {videoMeta?.width && videoMeta?.height
              ? `${videoMeta.width}x${videoMeta.height} • ${effectiveFps ? effectiveFps.toFixed(1) : '--'} FPS`
              : 'Awaiting video metadata'}
          </div>
        </div>

        <div style={{ height: '1px', backgroundColor: 'var(--border-subtle)' }} />

        {/* Display Overlays Section */}
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px' }}>
            <span style={{ fontSize: '0.8rem', fontWeight: 700, color: 'var(--text-primary)' }}>
              SHOW ON VIDEO
            </span>
            <span className="badge badge-cyan font-mono" style={{ fontSize: '0.62rem' }}>{overlayCount} Active</span>
          </div>

          {viewMode === 'rendered' && (
            <div
              className="font-mono"
              style={{
                fontSize: '0.68rem',
                color: 'var(--accent-amber)',
                backgroundColor: 'rgba(245, 158, 11, 0.1)',
                border: '1px solid rgba(245, 158, 11, 0.3)',
                borderRadius: '4px',
                padding: '6px 8px',
                marginBottom: '8px',
                lineHeight: 1.3,
              }}
            >
              Viewing pre-rendered video. Clicking any overlay below switches back to live interactive mode.
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            {[
              { id: 'boundingBoxes', label: 'Bounding Boxes', icon: '[ ]' },
              { id: 'trackIds', label: 'Object ID Labels', icon: '#' },
              { id: 'confidence', label: 'Confidence Scores', icon: '%' },
              { id: 'trajectory', label: 'Motion Path', icon: '~' },
              { id: 'heatmap', label: 'Activity Heatmap', icon: 'H' },
            ].map((item) => (
              <label
                key={item.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '8px 10px',
                  borderRadius: '6px',
                  backgroundColor: overlays[item.id] ? 'rgba(0, 229, 255, 0.06)' : '#000000',
                  border: overlays[item.id] ? '1px solid var(--border-cyan)' : '1px solid var(--border-subtle)',
                  cursor: 'pointer',
                  fontSize: '0.78rem',
                  color: overlays[item.id] ? 'var(--text-primary)' : 'var(--text-muted)',
                  transition: 'all 0.15s ease',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span>{item.icon}</span>
                  <span style={{ fontWeight: overlays[item.id] ? 600 : 400 }}>{item.label}</span>
                </div>
                <input
                  type="checkbox"
                  checked={overlays[item.id]}
                  onChange={() => toggleOverlay(item.id)}
                  style={{ accentColor: 'var(--accent-cyan)', cursor: 'pointer', width: '16px', height: '16px' }}
                />
              </label>
            ))}
          </div>
        </div>

        <div style={{ height: '1px', backgroundColor: 'var(--border-subtle)' }} />

        {/* Tracked Identities */}
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
            <div style={{ fontSize: '0.8rem', fontWeight: 700, color: 'var(--text-primary)' }}>
              TRACKED IDENTITIES ({trackList.length})
            </div>
            {trackList.length > 10 && (
              <button
                type="button"
                onClick={() => setShowAllTracks((prev) => !prev)}
                className="font-mono"
                style={{
                  background: 'none',
                  border: 'none',
                  color: 'var(--accent-cyan)',
                  fontSize: '0.68rem',
                  cursor: 'pointer',
                  padding: 0,
                  fontWeight: 600,
                }}
              >
                {showAllTracks ? 'Top 10' : `All (${trackList.length})`}
              </button>
            )}
          </div>

          {/* Multi-Class Filter Tabs */}
          {availableClasses.length > 2 && (
            <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap', marginBottom: '8px' }}>
              {availableClasses.map((cls) => {
                const isSelected = classFilter === cls;
                return (
                  <button
                    key={cls}
                    type="button"
                    onClick={() => setClassFilter(cls)}
                    className="font-mono"
                    style={{
                      padding: '2px 7px',
                      borderRadius: '4px',
                      border: isSelected ? '1px solid var(--accent-cyan)' : '1px solid var(--border-subtle)',
                      backgroundColor: isSelected ? 'rgba(0, 229, 255, 0.16)' : 'rgba(255, 255, 255, 0.03)',
                      color: isSelected ? 'var(--accent-cyan)' : 'var(--text-secondary)',
                      fontSize: '0.62rem',
                      fontWeight: isSelected ? 700 : 500,
                      cursor: 'pointer',
                      transition: 'all 0.15s ease',
                    }}
                  >
                    {cls}
                  </button>
                );
              })}
            </div>
          )}

          {trackList.length > 5 && (
            <div style={{ marginBottom: '8px' }}>
              <input
                type="text"
                placeholder="Filter Track ID (e.g. 4)..."
                value={trackSearch}
                onChange={(e) => setTrackSearch(e.target.value)}
                className="font-mono"
                style={{
                  width: '100%',
                  padding: '6px 10px',
                  fontSize: '0.74rem',
                  backgroundColor: 'var(--bg-elevated)',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: '4px',
                  color: 'var(--text-primary)',
                  outline: 'none',
                }}
              />
            </div>
          )}

          {visibleTracks.length === 0 && (
            <div className="font-mono" style={{ fontSize: '0.7rem', color: 'var(--text-muted)', padding: '8px 0' }}>
              {trackSearch ? 'No track found matching search.' : 'No identity data yet.'}
            </div>
          )}

          {/* Solo Focus Mode Banner if an object is isolated */}
          {selectedTrackId !== null && (
            <div style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              padding: '6px 10px',
              backgroundColor: 'rgba(0, 229, 255, 0.12)',
              border: '1px solid var(--accent-cyan)',
              borderRadius: '6px',
              marginBottom: '8px',
            }}>
              <span className="font-mono" style={{ fontSize: '0.68rem', color: 'var(--accent-cyan)', fontWeight: 700 }}>
                SOLO FOCUS: #{selectedTrackId}
              </span>
              <button
                type="button"
                onClick={() => setSelectedTrackId(null)}
                className="font-mono"
                style={{
                  background: 'rgba(255, 255, 255, 0.1)',
                  border: '1px solid var(--border-subtle)',
                  color: 'var(--text-primary)',
                  fontSize: '0.62rem',
                  borderRadius: '4px',
                  padding: '2px 6px',
                  cursor: 'pointer',
                  fontWeight: 600,
                }}
                title="Exit solo mode and show all object bounding boxes"
              >
                ✕ Show All
              </button>
            </div>
          )}

          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: showAllTracks ? '320px' : 'auto', overflowY: showAllTracks ? 'auto' : 'visible' }}>
            {visibleTracks.map((track) => {
              const active = !hiddenTracks.has(track.track_id);
              const isSelected = selectedTrackId !== null && Number(track.track_id) === Number(selectedTrackId);
              const isDetectedInCurrentFrame = (frameMap[currentFrame] || []).some(
                (det) => Number(det.track_id) === Number(track.track_id)
              );

              return (
                <div
                  key={track.track_id}
                  onClick={() => handleTrackCardClick(track.track_id)}
                  title={isSelected
                    ? `Click to exit Solo Focus mode and show all object boxes`
                    : `Click to isolate Track #${track.track_id} and jump to its first appearance (f${track.first})`}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '8px 10px',
                    borderRadius: '6px',
                    border: isSelected
                      ? '1px solid var(--accent-cyan)'
                      : isDetectedInCurrentFrame
                        ? '1px solid rgba(16, 185, 129, 0.4)'
                        : '1px solid var(--border-subtle)',
                    backgroundColor: isSelected
                      ? 'rgba(0, 229, 255, 0.16)'
                      : isDetectedInCurrentFrame
                        ? 'rgba(16, 185, 129, 0.08)'
                        : 'rgba(255, 255, 255, 0.02)',
                    boxShadow: isSelected ? '0 0 12px rgba(0, 229, 255, 0.3)' : 'none',
                    opacity: selectedTrackId !== null && !isSelected ? 0.6 : 1,
                    color: active ? 'var(--text-primary)' : 'var(--text-muted)',
                    cursor: 'pointer',
                    fontSize: '0.78rem',
                    fontWeight: isSelected ? 700 : 400,
                    transition: 'all 0.15s ease',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '7px' }}>
                    <span
                      onClick={(event) => {
                        event.stopPropagation();
                        toggleTrackVisibility(track.track_id);
                      }}
                      title={active ? 'Hide box overlay' : 'Show box overlay'}
                      style={{ color: trackColor(track.track_id), display: 'inline-flex', alignItems: 'center', cursor: 'pointer' }}
                    >
                      {active ? '[x]' : '[ ]'}
                    </span>
                    <span className="font-mono" style={{ fontSize: '0.75rem', fontWeight: 700, color: trackColor(track.track_id) }}>
                      #{track.track_id}
                    </span>
                    <span
                      className="font-mono"
                      style={{
                        fontSize: '0.58rem',
                        padding: '1px 5px',
                        borderRadius: '3px',
                        backgroundColor: isSelected ? 'rgba(0, 229, 255, 0.2)' : 'rgba(255, 255, 255, 0.06)',
                        border: isSelected ? '1px solid var(--accent-cyan)' : '1px solid var(--border-subtle)',
                        color: isSelected ? 'var(--accent-cyan)' : 'var(--text-secondary)',
                        textTransform: 'uppercase',
                        letterSpacing: '0.04em',
                      }}
                    >
                      {track.class_name || 'person'}
                    </span>
                    {isSelected && (
                      <span className="badge badge-cyan font-mono" style={{ fontSize: '0.58rem', padding: '1px 5px' }}>
                        SOLO
                      </span>
                    )}
                    {isDetectedInCurrentFrame && (
                      <span
                        style={{
                          width: '6px',
                          height: '6px',
                          borderRadius: '50%',
                          backgroundColor: 'var(--accent-emerald)',
                          boxShadow: '0 0 8px var(--accent-emerald)',
                        }}
                        title="Active in current video frame"
                      />
                    )}
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <span className="font-mono" style={{ fontSize: '0.65rem', color: isSelected ? 'var(--accent-cyan)' : 'var(--text-muted)' }}>
                      f{track.first}
                    </span>
                    <span className={`badge ${isSelected ? 'badge-cyan' : 'badge-processing'} font-mono`} style={{ fontSize: '0.62rem', padding: '1px 5px' }}>
                      {track.frames}f
                    </span>
                  </div>
                </div>
              );
            })}
          </div>

          {!showAllTracks && trackList.length > visibleTracks.length && (
            <button
              type="button"
              onClick={() => setShowAllTracks(true)}
              className="font-mono"
              style={{
                width: '100%',
                background: 'none',
                border: '1px dashed var(--border-subtle)',
                borderRadius: '4px',
                color: 'var(--text-muted)',
                fontSize: '0.65rem',
                padding: '6px',
                marginTop: '6px',
                cursor: 'pointer',
              }}
            >
              + {trackList.length - visibleTracks.length} more identities • View all
            </button>
          )}
        </div>

        {/* Track States Footer */}
        <div style={{ marginTop: 'auto', paddingTop: '12px', borderTop: '1px solid var(--border-subtle)' }}>
          <div className="font-mono" style={{ fontSize: '0.65rem', color: 'var(--text-muted)', marginBottom: '8px' }}>
            TRACKING STATUS
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '6px', textAlign: 'center' }}>
            <div style={{ backgroundColor: 'rgba(16, 185, 129, 0.12)', border: '1px solid rgba(16, 185, 129, 0.3)', borderRadius: '4px', padding: '6px' }}>
              <div className="font-mono" style={{ fontSize: '0.85rem', fontWeight: 700, color: 'var(--accent-emerald)' }}>{statusCounts.active}</div>
              <div className="font-mono" style={{ fontSize: '0.6rem', color: 'var(--accent-emerald)' }}>ACTIVE</div>
            </div>
            <div style={{ backgroundColor: 'rgba(245, 158, 11, 0.12)', border: '1px solid rgba(245, 158, 11, 0.3)', borderRadius: '4px', padding: '6px' }}>
              <div className="font-mono" style={{ fontSize: '0.85rem', fontWeight: 700, color: 'var(--accent-amber)' }}>{statusCounts.fresh}</div>
              <div className="font-mono" style={{ fontSize: '0.6rem', color: 'var(--accent-amber)' }}>NEW</div>
            </div>
            <div style={{ backgroundColor: 'rgba(244, 63, 94, 0.12)', border: '1px solid rgba(244, 63, 94, 0.3)', borderRadius: '4px', padding: '6px' }}>
              <div className="font-mono" style={{ fontSize: '0.85rem', fontWeight: 700, color: 'var(--accent-rose)' }}>{statusCounts.lost}</div>
              <div className="font-mono" style={{ fontSize: '0.6rem', color: 'var(--accent-rose)' }}>LOST</div>
            </div>
          </div>
        </div>
      </div>

      {/* CENTER PANEL: Video Canvas & Interactive Scrubber Bar */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', height: '100%' }}>
        {/* Telemetry Bar */}
        <div className="glass-card glass-card-static" style={{ padding: '8px 16px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
          <div className="font-mono" style={{ fontSize: '0.8rem', fontWeight: 700, color: 'var(--text-primary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {videoMeta?.filename || job?.video_id || (!jobId ? 'No tracking job selected' : 'Loading source...')}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            {/* View Mode Toggle: Interactive vs Pre-Rendered */}
            <div style={{ display: 'flex', background: 'rgba(0,0,0,0.6)', padding: '2px', borderRadius: '6px', border: '1px solid var(--border-subtle)' }}>
              <button
                type="button"
                onClick={() => setViewMode('interactive')}
                style={{
                  padding: '4px 10px',
                  borderRadius: '4px',
                  border: 'none',
                  fontSize: '0.68rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  backgroundColor: viewMode === 'interactive' ? 'var(--accent-cyan)' : 'transparent',
                  color: viewMode === 'interactive' ? '#000' : 'var(--text-secondary)',
                  transition: 'all 0.2s',
                }}
              >
                Interactive Filters ({overlayCount})
              </button>
              <button
                type="button"
                onClick={() => setViewMode('rendered')}
                disabled={!annotatedVideoUrl}
                title={annotatedVideoUrl ? 'View exported video with baked-in annotations' : 'Annotated video not ready'}
                style={{
                  padding: '4px 10px',
                  borderRadius: '4px',
                  border: 'none',
                  fontSize: '0.68rem',
                  fontWeight: 600,
                  cursor: annotatedVideoUrl ? 'pointer' : 'not-allowed',
                  backgroundColor: viewMode === 'rendered' ? 'var(--accent-cyan)' : 'transparent',
                  color: viewMode === 'rendered' ? '#000' : 'var(--text-secondary)',
                  opacity: annotatedVideoUrl ? 1 : 0.5,
                  transition: 'all 0.2s',
                }}
              >
                Pre-Rendered MP4
              </button>
            </div>

            <div className="font-mono" style={{ display: 'flex', gap: '12px', fontSize: '0.72rem', color: 'var(--text-secondary)', alignItems: 'center' }}>
              <span>
                {effectiveFps ? `${effectiveFps.toFixed(1)} FPS` : '--'}
              </span>
              {videoMeta?.width ? <span>{videoMeta.width}x{videoMeta.height}</span> : null}
              <span style={{ color: 'var(--accent-cyan)' }}>YOLOv8 + DeepSORT</span>
            </div>
          </div>
        </div>

        {/* Video Canvas Container */}
        {loadError && (
          <div
            className="font-mono"
            style={{
              fontSize: '0.72rem',
              color: 'var(--accent-rose)',
              backgroundColor: 'rgba(244, 63, 94, 0.1)',
              border: '1px solid rgba(244, 63, 94, 0.35)',
              borderRadius: '6px',
              padding: '8px 12px',
            }}
          >
            {loadError}
          </div>
        )}

        <div style={{
          flex: 1,
          backgroundColor: '#000',
          borderRadius: '10px',
          border: '1px solid var(--border-strong)',
          overflow: 'hidden',
          position: 'relative',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center'
        }}>
          {(status === 'PROCESSING' || status === 'QUEUED') ? (
            <div style={{
              width: '100%',
              height: '100%',
              background: 'radial-gradient(ellipse at center, rgba(0, 229, 255, 0.05) 0%, rgba(3, 7, 18, 0.98) 75%), #030712',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              padding: '32px',
              textAlign: 'center',
              position: 'relative',
              overflow: 'hidden'
            }}>
              {/* Glowing Hex/Radar Core */}
              <div style={{
                position: 'relative',
                width: '84px',
                height: '84px',
                marginBottom: '20px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center'
              }}>
                <div style={{
                  position: 'absolute',
                  inset: 0,
                  borderRadius: '50%',
                  border: '2px dashed rgba(0, 229, 255, 0.4)',
                  animation: 'spin 10s linear infinite'
                }} />
                <div style={{
                  position: 'absolute',
                  inset: '8px',
                  borderRadius: '50%',
                  border: '2px solid rgba(0, 229, 255, 0.6)',
                  borderTopColor: 'transparent',
                  animation: 'spin 2s linear infinite reverse'
                }} />
              </div>

              {/* Title & Status */}
              <div className="font-mono" style={{ fontSize: '0.72rem', color: 'var(--accent-cyan)', letterSpacing: '0.15em', fontWeight: 700, marginBottom: '6px' }}>
                DEEPSORT TRACKING PIPELINE ACTIVE
              </div>
              <h3 style={{ fontSize: '1.25rem', fontWeight: 800, color: 'var(--text-primary)', marginBottom: '8px' }}>
                {videoMeta?.filename || 'Processing Video Frames...'}
              </h3>
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.82rem', maxWidth: '460px', marginBottom: '22px', lineHeight: 1.5 }}>
                {(job?.progress ?? 5) < 20
                  ? 'Initializing YOLOv8 object detector weights & preparing tensor frames...'
                  : (job?.progress ?? 5) < 85
                    ? 'Extracting 512-d Re-ID feature embeddings & updating Kalman spatial filters...'
                    : 'Synthesizing tracked bounding boxes & encoding high-compatibility H.264 artifact...'}
              </p>

              {/* Main Progress Bar Container */}
              <div style={{ width: '100%', maxWidth: '420px', marginBottom: '16px' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', fontSize: '0.75rem' }}>
                  <span className="font-mono" style={{ color: 'var(--text-muted)' }}>
                    PIPELINE EXECUTION
                  </span>
                  <span className="font-mono" style={{ color: 'var(--accent-cyan)', fontWeight: 700, fontSize: '0.9rem' }}>
                    {job?.progress ?? 5}%
                  </span>
                </div>
                <div style={{
                  width: '100%',
                  height: '10px',
                  backgroundColor: 'rgba(255, 255, 255, 0.05)',
                  borderRadius: '6px',
                  border: '1px solid rgba(0, 229, 255, 0.25)',
                  padding: '1px',
                  overflow: 'hidden'
                }}>
                  <div style={{
                    height: '100%',
                    width: `${Math.max(5, job?.progress ?? 5)}%`,
                    background: 'linear-gradient(90deg, #00e5ff 0%, #38bdf8 50%, #00e5ff 100%)',
                    borderRadius: '4px',
                    boxShadow: '0 0 12px rgba(0, 229, 255, 0.6)',
                    transition: 'width 0.4s ease'
                  }} />
                </div>
              </div>

              {/* Live Status Badges */}
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', justifyContent: 'center' }}>
                <span className="badge badge-cyan font-mono" style={{ fontSize: '0.68rem' }}>
                  • Detector: YOLOv8 (480p Fast CPU)
                </span>
                <span className="badge badge-processing font-mono" style={{ fontSize: '0.68rem' }}>
                  • Associator: DeepSORT + Cosine
                </span>
                <span className="badge badge-emerald font-mono" style={{ fontSize: '0.68rem' }}>
                  • Live Polling (2s)
                </span>
              </div>
            </div>
          ) : status === 'FAILED' ? (
            <div style={{
              width: '100%',
              height: '100%',
              background: 'radial-gradient(ellipse at center, rgba(244, 63, 94, 0.08) 0%, rgba(0, 0, 0, 0.95) 75%), #050505',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              padding: '32px',
              textAlign: 'center'
            }}>
              <h3 style={{ fontSize: '1.2rem', fontWeight: 800, color: 'var(--accent-rose)', marginBottom: '8px' }}>
                Tracking Pipeline Execution Failed
              </h3>
              <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem', maxWidth: '480px', marginBottom: '16px' }}>
                {job?.error_message || 'Pipeline execution halted prematurely.'}
              </p>
              <div style={{ display: 'flex', gap: '10px', alignItems: 'center', flexWrap: 'wrap', justifyContent: 'center' }}>
                <button
                  type="button"
                  className="btn btn-cyan font-mono"
                  style={{ padding: '10px 18px', fontSize: '0.85rem' }}
                  onClick={handleDirectRetry}
                  disabled={isRetrying}
                >
                  <span>{isRetrying ? 'Starting Re-Run...' : 'Re-Run Tracking Pipeline Now'}</span>
                </button>

                {onCloneJob && (
                  <button
                    type="button"
                    className="btn btn-secondary font-mono"
                    style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', padding: '10px 14px', fontSize: '0.8rem' }}
                    onClick={() => onCloneJob({
                      videoId: job?.video_id || videoMeta?.id,
                      videoName: videoMeta?.filename,
                      confThreshold: jobConfig?.conf_threshold ?? 0.25,
                      cosineDist: jobConfig?.max_cosine_distance ?? 0.20,
                      maxAge: jobConfig?.max_age ?? 30,
                      nInit: jobConfig?.n_init ?? 1,
                      reidWeights: jobConfig?.reid_weights,
                      targetClasses: jobConfig?.target_classes,
                    })}
                  >
                    <span>Adjust Ingest Settings →</span>
                  </button>
                )}
              </div>
            </div>
          ) : activeVideoSrc ? (
            <video
              key={activeVideoSrc}
              ref={videoRef}
              src={activeVideoSrc}
              onPlay={() => setIsPlaying(true)}
              onPause={() => setIsPlaying(false)}
              onEnded={() => setIsPlaying(false)}
              onLoadedMetadata={(e) => {
                if (e.target.duration) {
                  setVideoDuration(e.target.duration);
                }
              }}
              controls
              autoPlay
              loop
              muted
              playsInline
              style={{ width: '100%', height: '100%', objectFit: 'contain' }}
            />
          ) : (
            <div style={{
              width: '100%',
              height: '100%',
              background: 'linear-gradient(180deg, rgba(0,0,0,0.4) 0%, rgba(0,0,0,0.95) 100%), #050505',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              color: 'var(--text-muted)',
              fontSize: '0.85rem'
            }}>
              {!jobId
                ? 'No tracking job selected. Upload a video or pick a run from History to inspect results.'
                : 'No playable artifact for this job.'}
            </div>
          )}

          {/* OVERLAY LAYER */}
          <div
            style={{ position: 'absolute', inset: 0, pointerEvents: 'auto', cursor: 'crosshair' }}
            onClick={handleCanvasClick}
            title="Click any tracked object on video to select and inspect"
          >
            <canvas
              ref={canvasRef}
              style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}
            />

            {/* Solo Target Focus Mode HUD Indicator */}
            {selectedTrackId !== null && (
              <div
                style={{
                  position: 'absolute',
                  top: '12px',
                  left: '12px',
                  zIndex: 10,
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  backgroundColor: 'rgba(3, 7, 18, 0.90)',
                  border: '1px solid var(--accent-cyan)',
                  boxShadow: '0 0 16px rgba(0, 229, 255, 0.35)',
                  borderRadius: '6px',
                  padding: '6px 12px',
                  backdropFilter: 'blur(8px)',
                  pointerEvents: 'auto',
                }}
                onClick={(e) => e.stopPropagation()}
              >
                <span
                  style={{
                    width: '8px',
                    height: '8px',
                    borderRadius: '50%',
                    backgroundColor: 'var(--accent-cyan)',
                    boxShadow: '0 0 8px var(--accent-cyan)',
                  }}
                />
                <span className="font-mono" style={{ fontSize: '0.74rem', fontWeight: 700, color: 'var(--accent-cyan)' }}>
                  SOLO TRACK: #{selectedTrackId}
                </span>
                <span className="font-mono" style={{ fontSize: '0.66rem', color: 'var(--text-muted)' }}>
                  (Other boxes hidden)
                </span>
                <button
                  type="button"
                  onClick={() => setSelectedTrackId(null)}
                  className="font-mono"
                  style={{
                    padding: '2px 8px',
                    fontSize: '0.65rem',
                    fontWeight: 600,
                    cursor: 'pointer',
                    marginLeft: '4px',
                    backgroundColor: 'rgba(255, 255, 255, 0.1)',
                    border: '1px solid var(--border-subtle)',
                    borderRadius: '4px',
                    color: 'var(--text-primary)',
                  }}
                  title="Show all object bounding boxes again"
                >
                  ✕ Show All Objects
                </button>
              </div>
            )}

            {/* Warning if user uploaded a video that already has baked-in annotations */}
            {videoMeta?.filename && /annotated/i.test(videoMeta.filename) && (
              <div
                style={{
                  position: 'absolute',
                  bottom: '12px',
                  left: '50%',
                  transform: 'translateX(-50%)',
                  zIndex: 10,
                  backgroundColor: 'rgba(245, 158, 11, 0.92)',
                  color: '#030712',
                  fontSize: '0.72rem',
                  fontWeight: 600,
                  padding: '5px 14px',
                  borderRadius: '20px',
                  boxShadow: '0 0 12px rgba(245, 158, 11, 0.4)',
                  pointerEvents: 'none',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                }}
              >
                <span>Note: This video file contains pre-rendered annotations. For isolated Solo Tracking, use raw un-annotated video.</span>
              </div>
            )}

            {/* Processing Banner if job is running */}
            {(status === 'PROCESSING' || status === 'QUEUED') && (
              <div style={{
                position: 'absolute',
                top: '12px',
                left: '50%',
                transform: 'translateX(-50%)',
                backgroundColor: 'rgba(245, 158, 11, 0.9)',
                color: '#040D14',
                fontSize: '0.75rem',
                fontWeight: 700,
                padding: '6px 16px',
                borderRadius: '20px',
                boxShadow: '0 0 16px rgba(245, 158, 11, 0.5)',
                zIndex: 10,
              }}>
                <span>YOLOv8 + DeepSORT Processing video... Drawing Bounding Boxes & Tracking IDs</span>
              </div>
            )}

            {/* Dark contrast vignette overlay */}
            <div style={{ position: 'absolute', inset: 0, background: 'rgba(0, 0, 0, 0.12)' }} />

            {/* Timestamp Watermark Overlay */}
            <div className="font-mono" style={{
              position: 'absolute',
              bottom: '12px',
              right: '16px',
              backgroundColor: 'rgba(0,0,0,0.85)',
              border: '1px solid var(--border-subtle)',
              padding: '6px 12px',
              borderRadius: '4px',
              color: 'var(--text-secondary)',
              fontSize: '0.68rem',
              textAlign: 'right'
            }}>
              <div>{job?.created_at ? `${formatDateTime(job.created_at)} UTC` : '--'}</div>
              <div style={{ color: 'var(--accent-cyan)' }}>FRAME_{String(currentFrame).padStart(6, '0')}</div>
              <div style={{ color: 'var(--text-muted)', fontSize: '0.6rem' }}>TRACKING PREVIEW</div>
            </div>
          </div>
        </div>

        {/* Video Scrubber & Playback Controls Bar */}
        <div className="glass-card glass-card-static" style={{ padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
          {/* Progress Timeline Slider */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            <span className="font-mono" style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>00:00.00</span>
            <input
              type="range"
              min="1"
              max={Math.max(1, totalFrames)}
              value={Math.min(currentFrame, Math.max(1, totalFrames))}
              onChange={(e) => handleScrubberChange(parseInt(e.target.value))}
              style={{ flex: 1, accentColor: 'var(--accent-cyan)', cursor: 'pointer' }}
            />
            <span className="font-mono" style={{ fontSize: '0.72rem', color: 'var(--accent-cyan)', fontWeight: 700 }}>
              {formatTime(currentFrame)} (Frame {currentFrame.toLocaleString()} / {totalFrames.toLocaleString()})
            </span>
          </div>

          {/* Controls Row */}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            {/* Play/Pause & Step Buttons */}
            <div style={{ display: 'flex', gap: '6px' }}>
              <button
                onClick={handlePlayPause}
                className="btn btn-cyan btn-sm"
                style={{ padding: '6px 16px' }}
                disabled={!activeVideoSrc}
              >
                <span>{isPlaying ? 'Pause' : 'Play'}</span>
              </button>
              <button onClick={() => handleFrameStep(-1)} className="btn btn-secondary btn-sm">
                ← 1 Frame
              </button>
              <button onClick={() => handleFrameStep(1)} className="btn btn-secondary btn-sm">
                1 Frame →
              </button>
            </div>

            {/* Speed Selector Buttons */}
            <div style={{ display: 'flex', gap: '4px', alignItems: 'center' }}>
              <span className="font-mono" style={{ fontSize: '0.7rem', color: 'var(--text-muted)', marginRight: '4px' }}>SPEED:</span>
              {[0.5, 1.0, 2.0].map((spd) => (
                <button
                  key={spd}
                  onClick={() => handleSpeedChange(spd)}
                  className={`btn btn-sm ${playbackSpeed === spd ? 'btn-cyan' : 'btn-secondary'}`}
                  style={{ padding: '4px 8px', fontSize: '0.7rem' }}
                >
                  {spd}x
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* RIGHT PANEL: Job Summary, Artifact Export & Active Target Inspector */}
      <div className="glass-card glass-card-static" style={{
        padding: '16px',
        display: 'flex',
        flexDirection: 'column',
        gap: '16px',
        overflowY: 'auto'
      }}>
        {/* Job Summary Header */}
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
            <span className="font-mono" style={{ fontSize: '0.65rem', color: 'var(--text-muted)', letterSpacing: '0.08em' }}>
              TRACKING SUMMARY
            </span>
            <span className={STATUS_BADGE[status] || 'badge badge-cyan'}>• {status}</span>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
            <div>
              <div className="font-mono" style={{ fontSize: '1.8rem', fontWeight: 800, color: 'var(--accent-cyan)' }}>
                {results ? results.total_tracks : '-'}
              </div>
              <div style={{ fontSize: '0.72rem', color: 'var(--text-secondary)' }}>OBJECTS TRACKED</div>
            </div>
            <div style={{ textAlign: 'right' }}>
              <div className="font-mono" style={{ fontSize: '0.85rem', fontWeight: 700, color: 'var(--accent-emerald)' }}>
                {results ? results.total_detections.toLocaleString() : '-'}
              </div>
              <div style={{ fontSize: '0.65rem', color: 'var(--text-muted)' }}>Detections</div>
            </div>
          </div>

          {results?.error_message && (
            <div className="font-mono" style={{ fontSize: '0.68rem', color: 'var(--accent-rose)', marginTop: '8px' }}>
              {results.error_message}
            </div>
          )}
        </div>

        <div style={{ height: '1px', backgroundColor: 'var(--border-subtle)' }} />

        {/* Primary Export Artifacts Buttons */}
        <div>
          <div className="font-mono" style={{ fontSize: '0.65rem', color: 'var(--text-muted)', marginBottom: '8px', letterSpacing: '0.08em' }}>
            DOWNLOAD RESULTS
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <button
              onClick={() => handleDownload('video')}
              disabled={downloadState.video === 'loading'}
              className="btn btn-cyan"
              style={{ width: '100%', justifyContent: 'center', fontSize: '0.8rem', padding: '10px' }}
            >
              {downloadState.video === 'loading'
                ? 'Preparing video...'
                : downloadState.video === 'done'
                  ? 'Video downloaded'
                  : 'Download Tracked Video'}
            </button>
            <button
              onClick={() => handleDownload('mot')}
              disabled={downloadState.mot === 'loading'}
              className="btn btn-outline-cyan"
              style={{ width: '100%', justifyContent: 'center', fontSize: '0.8rem', padding: '8px' }}
            >
              {downloadState.mot === 'loading'
                ? 'Preparing data...'
                : downloadState.mot === 'done'
                  ? 'Tracking data downloaded'
                  : 'Download Tracking Data'}
            </button>
          </div>

          {downloadMessage && (
            <div
              className="font-mono"
              style={{
                fontSize: '0.68rem',
                color: 'var(--accent-rose)',
                marginTop: '8px',
                backgroundColor: 'rgba(244, 63, 94, 0.1)',
                border: '1px solid rgba(244, 63, 94, 0.3)',
                borderRadius: '4px',
                padding: '6px 8px',
              }}
            >
              {downloadMessage}
            </div>
          )}
        </div>

        <div style={{ height: '1px', backgroundColor: 'var(--border-subtle)' }} />

        {/* Pipeline Hyperparameters */}
        <div>
          <div className="font-mono" style={{ fontSize: '0.65rem', color: 'var(--text-muted)', marginBottom: '8px', letterSpacing: '0.08em' }}>
            TRACKING SETTINGS USED
          </div>

          <div className="font-mono" style={{
            fontSize: '0.72rem',
            backgroundColor: 'var(--bg-elevated)',
            padding: '10px',
            borderRadius: '6px',
            display: 'flex',
            flexDirection: 'column',
            gap: '4px',
            color: 'var(--text-secondary)'
          }}>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span>Model:</span> <span style={{ color: 'var(--text-primary)' }}>yolov8m.pt</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span>Sensitivity:</span> <span style={{ color: 'var(--accent-cyan)' }}>{jobConfig.conf_threshold ?? '--'}</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span>Match Strictness:</span> <span style={{ color: 'var(--accent-cyan)' }}>{jobConfig.max_cosine_distance ?? '--'}</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span>Memory (frames):</span> <span style={{ color: 'var(--text-primary)' }}>{jobConfig.max_age ?? '--'} frames</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
              <span>Min Detections:</span> <span style={{ color: 'var(--text-primary)' }}>{jobConfig.n_init ?? '--'} frames</span>
            </div>
          </div>

          {/* Job Management: Clone & Delete */}
          {job && (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', marginTop: '10px' }}>
              <button
                type="button"
                className="btn btn-outline-cyan"
                style={{ fontSize: '0.72rem', padding: '6px 8px', justifyContent: 'center' }}
                title="Clone tracking parameters into a new run"
                onClick={() => {
                  if (onCloneJob) {
                    onCloneJob({
                      videoId: job.video_id,
                      videoName: videoMeta?.filename || 'Current Video',
                      confThreshold: jobConfig.conf_threshold,
                      cosineDist: jobConfig.max_cosine_distance,
                      maxAge: jobConfig.max_age,
                      nInit: jobConfig.n_init,
                      reidWeights: jobConfig.reid_weights || 'base',
                    });
                  } else if (setActivePage) {
                    setActivePage('ingest');
                  }
                }}
              >
                <span>Clone Run</span>
              </button>
              <button
                type="button"
                className="btn"
                style={{
                  fontSize: '0.72rem',
                  padding: '6px 8px',
                  justifyContent: 'center',
                  backgroundColor: 'rgba(244, 63, 94, 0.1)',
                  borderColor: 'rgba(244, 63, 94, 0.4)',
                  color: 'var(--accent-rose)',
                }}
                title="Delete this tracking run and its files"
                onClick={() => {
                  if (!isAuthenticated) {
                    onRequireAuth?.(
                      'These are shared sample demo videos and cannot be modified or deleted. Log in or create an account to upload and manage your own tracking runs.',
                      'workspace',
                      'Demo Data Is Read-Only'
                    );
                    return;
                  }
                  setShowDeleteConfirm(true);
                }}
              >
                <span>Delete Run</span>
              </button>
            </div>
          )}
        </div>

        {/* Active Target Inspector */}
        <div style={{
          marginTop: 'auto',
          backgroundColor: 'rgba(0, 229, 255, 0.05)',
          border: '1px solid var(--border-cyan)',
          borderRadius: '8px',
          padding: '12px'
        }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
            <span className="font-mono" style={{ fontSize: '0.65rem', color: 'var(--text-muted)' }}>SELECTED OBJECT</span>
            {selectedTrack ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <span className="badge badge-cyan font-mono" style={{ fontSize: '0.62rem' }}>
                  #{selectedTrack.track_id} SOLO
                </span>
                <button
                  type="button"
                  onClick={() => setSelectedTrackId(null)}
                  className="font-mono"
                  style={{
                    background: 'none',
                    border: 'none',
                    color: 'var(--accent-cyan)',
                    fontSize: '0.65rem',
                    cursor: 'pointer',
                    padding: 0,
                    textDecoration: 'underline',
                    fontWeight: 600,
                  }}
                  title="Deselect object and reveal all other bounding boxes"
                >
                  ✕ Show All
                </button>
              </div>
            ) : (
              <span className="badge badge-cyan">--</span>
            )}
          </div>

          {selectedTrack ? (() => {
            const isObjectInFrame = currentDetections.some(
              (det) => Number(det.track_id) === Number(selectedTrack.track_id)
            );
            const nearestValidFrame = selectedTrackFrames.length > 0
              ? selectedTrackFrames.reduce((prev, curr) =>
                Math.abs(curr - currentFrame) < Math.abs(prev - currentFrame) ? curr : prev
              )
              : selectedTrack.first;

            return (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px', fontSize: '0.75rem' }}>
                  <div>
                    <div style={{ color: 'var(--text-muted)', fontSize: '0.65rem' }}>TRACK ID</div>
                    <div style={{ fontWeight: 700, color: trackColor(selectedTrack.track_id) }}>
                      #{selectedTrack.track_id}
                    </div>
                  </div>
                  <div>
                    <div style={{ color: 'var(--text-muted)', fontSize: '0.65rem' }}>CLASS</div>
                    <div className="font-mono" style={{ fontWeight: 700, color: 'var(--accent-amber)', textTransform: 'uppercase' }}>
                      {selectedTrack.class_name || 'person'}
                    </div>
                  </div>
                  <div>
                    <div style={{ color: 'var(--text-muted)', fontSize: '0.65rem' }}>CONFIDENCE</div>
                    <div className="font-mono" style={{ fontWeight: 700, color: 'var(--accent-cyan)' }}>
                      {(selectedTrack.avg_confidence * 100).toFixed(1)}%
                    </div>
                  </div>
                  <div>
                    <div style={{ color: 'var(--text-muted)', fontSize: '0.65rem' }}>STATUS IN FRAME</div>
                    <div style={{
                      color: isObjectInFrame ? 'var(--accent-emerald)' : 'var(--accent-amber)',
                      fontWeight: 700,
                      fontSize: '0.72rem'
                    }}>
                      {isObjectInFrame ? '● Active In Frame' : `○ Absent on f${currentFrame}`}
                    </div>
                  </div>
                  <div style={{ gridColumn: 'span 2' }}>
                    <div style={{ color: 'var(--text-muted)', fontSize: '0.65rem' }}>LIFESPAN</div>
                    <div className="font-mono" style={{ color: 'var(--text-secondary)' }}>
                      f{selectedTrack.first}–f{selectedTrack.last} ({selectedTrack.frames} frames)
                    </div>
                  </div>
                </div>

                {!isObjectInFrame && (
                  <button
                    type="button"
                    onClick={() => jumpToTrack(selectedTrack.track_id, nearestValidFrame)}
                    className="btn btn-cyan btn-sm font-mono"
                    style={{ width: '100%', fontSize: '0.72rem', padding: '6px 8px', justifyContent: 'center' }}
                    title={`Jump video directly to Frame #${nearestValidFrame} where #${selectedTrack.track_id} is detected`}
                  >
                    Jump to Nearest Detection (f{nearestValidFrame})
                  </button>
                )}

                {/* Direct Frame Stepping and Boundary Controls */}
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '4px', paddingTop: '6px', borderTop: '1px solid var(--border-subtle)' }}>
                  <button
                    type="button"
                    onClick={() => jumpToTrack(selectedTrack.track_id, selectedTrack.first)}
                    className="btn btn-secondary btn-sm font-mono"
                    style={{ fontSize: '0.65rem', padding: '4px 2px', justifyContent: 'center' }}
                    title={`Seek video directly to First Appearance (Frame #${selectedTrack.first})`}
                  >
                    ⇤ First
                  </button>
                  <button
                    type="button"
                    onClick={() => prevFrameForSelected && jumpToTrack(selectedTrack.track_id, prevFrameForSelected)}
                    disabled={!prevFrameForSelected}
                    className="btn btn-secondary btn-sm font-mono"
                    style={{
                      fontSize: '0.65rem',
                      padding: '4px 2px',
                      justifyContent: 'center',
                      opacity: prevFrameForSelected ? 1 : 0.4
                    }}
                    title={prevFrameForSelected ? `Jump to previous detection at Frame #${prevFrameForSelected}` : 'No earlier detection'}
                  >
                    ◀ Prev
                  </button>
                  <button
                    type="button"
                    onClick={() => nextFrameForSelected && jumpToTrack(selectedTrack.track_id, nextFrameForSelected)}
                    disabled={!nextFrameForSelected}
                    className="btn btn-secondary btn-sm font-mono"
                    style={{
                      fontSize: '0.65rem',
                      padding: '4px 2px',
                      justifyContent: 'center',
                      opacity: nextFrameForSelected ? 1 : 0.4
                    }}
                    title={nextFrameForSelected ? `Jump to next detection at Frame #${nextFrameForSelected}` : 'No later detection'}
                  >
                    Next ▶
                  </button>
                  <button
                    type="button"
                    onClick={() => jumpToTrack(selectedTrack.track_id, selectedTrack.last)}
                    className="btn btn-secondary btn-sm font-mono"
                    style={{ fontSize: '0.65rem', padding: '4px 2px', justifyContent: 'center' }}
                    title={`Seek video directly to Last Appearance (Frame #${selectedTrack.last})`}
                  >
                    Last ⇥
                  </button>
                </div>
              </div>
            );
          })() : (
            <div className="font-mono" style={{ fontSize: '0.72rem', color: 'var(--text-muted)', lineHeight: 1.5 }}>
              Click any identity card above or bounding box to enter <span style={{ color: 'var(--accent-cyan)', fontWeight: 600 }}>Solo Target Mode</span>.
            </div>
          )}
        </div>
      </div>

      <ConfirmModal
        isOpen={showDeleteConfirm}
        title="Delete Tracking Run"
        message={`Are you sure you want to delete Run #${job?.id?.slice(0, 8)}? All tracked video outputs and MOT tracking data will be permanently removed from disk.`}
        confirmLabel="Delete Run"
        isDanger={true}
        isLoading={isDeleting}
        onCancel={() => setShowDeleteConfirm(false)}
        onConfirm={async () => {
          if (!isAuthenticated) {
            setShowDeleteConfirm(false);
            onRequireAuth?.(
              'These are shared sample demo videos and cannot be modified or deleted. Log in or create an account to upload and manage your own tracking runs.',
              'workspace',
              'Demo Data Is Read-Only'
            );
            return;
          }
          if (!job) return;
          setIsDeleting(true);
          try {
            await deleteJobApi(job.id);
            setShowDeleteConfirm(false);
            if (setActivePage) {
              setActivePage('dashboard');
            }
          } catch (err) {
            console.error('Failed to delete job:', err);
            alert(err.message || 'Failed to delete tracking run');
          } finally {
            setIsDeleting(false);
          }
        }}
      />
    </div>
  );
}
