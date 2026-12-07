import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import {
  getJobsApi,
  getVideosApi,
  getJobResultsApi,
  deleteJobApi,
  getDemoJobsApi,
  getDemoVideosApi,
  getDemoJobResultsApi,
} from '../api/client';
import { formatRelativeTime } from '../utils/format';
import ConfirmModal from '../components/ConfirmModal';
import EditableVideoName from '../components/EditableVideoName';
import AnalyticsCharts from '../components/AnalyticsCharts';

// Module-level + sessionStorage cache so Dashboard renders immediately on login & refresh
const CACHE_STORAGE_KEY = 'mot_dashboard_telemetry_cache';

function loadInitialCache() {
  try {
    const raw = sessionStorage.getItem(CACHE_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.jobs)) {
        return {
          jobs: parsed.jobs,
          videos: Array.isArray(parsed.videos) ? parsed.videos : [],
          jobStats: parsed.jobStats && typeof parsed.jobStats === 'object' ? parsed.jobStats : {},
          statsKeys: parsed.statsKeys && typeof parsed.statsKeys === 'object' ? parsed.statsKeys : {},
          hasLoaded: true,
        };
      }
    }
  } catch {
    // Ignore storage parse errors
  }
  return {
    jobs: [],
    videos: [],
    jobStats: {},
    statsKeys: {},
    hasLoaded: false,
  };
}

function persistCache(cache) {
  try {
    sessionStorage.setItem(CACHE_STORAGE_KEY, JSON.stringify(cache));
  } catch {
    // Ignore quota errors
  }
}

const telemetryCache = loadInitialCache();

export function clearDashboardCache() {
  telemetryCache.jobs = [];
  telemetryCache.videos = [];
  telemetryCache.jobStats = {};
  telemetryCache.statsKeys = {};
  telemetryCache.hasLoaded = false;
  try {
    sessionStorage.removeItem(CACHE_STORAGE_KEY);
  } catch {
    // Ignore
  }
}

export async function prefetchDashboardTelemetry() {
  try {
    const [jobPayload, videoPayload] = await Promise.all([getJobsApi(), getVideosApi()]);
    const jobList = Array.isArray(jobPayload) ? jobPayload : [];
    const videoList = Array.isArray(videoPayload) ? videoPayload : [];

    telemetryCache.jobs = jobList;
    telemetryCache.videos = videoList;
    telemetryCache.hasLoaded = true;

    const pending = jobList.filter((job) => {
      if (job.status !== 'COMPLETED') return false;
      const key = `${job.id}:${job.status}`;
      return telemetryCache.statsKeys[job.id] !== key;
    });

    if (pending.length > 0) {
      const results = await Promise.all(
        pending.map(async (job) => {
          const payload = await getJobResultsApi(job.id);
          return [job.id, payload];
        })
      );
      results.forEach(([jobId, payload]) => {
        if (payload) telemetryCache.jobStats[jobId] = payload;
      });
      pending.forEach((job) => {
        telemetryCache.statsKeys[job.id] = `${job.id}:${job.status}`;
      });
    }

    persistCache(telemetryCache);
  } catch {
    // Best-effort prefetch
  }
}

export default function CommandCenter({ setActivePage, setSelectedJobId, onCloneJob, isAuthenticated = true, onRequireAuth }) {
  const [jobs, setJobs] = useState(telemetryCache.jobs);
  const [videos, setVideos] = useState(telemetryCache.videos);
  const [jobStats, setJobStats] = useState(telemetryCache.jobStats);
  const [isLoading, setIsLoading] = useState(!telemetryCache.hasLoaded);
  const [isLive, setIsLive] = useState(telemetryCache.hasLoaded);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [actionError, setActionError] = useState(null);
  const [errorTarget, setErrorTarget] = useState(null);

  // Tracks which jobs already have statistics loaded (keyed by id + status) so
  // the polling loop does not re-request unchanged results.
  const statsKeyRef = useRef({ ...telemetryCache.statsKeys });

  const loadTelemetry = useCallback(async () => {
    const fetchJobs = isAuthenticated ? getJobsApi : getDemoJobsApi;
    const fetchVideos = isAuthenticated ? getVideosApi : getDemoVideosApi;
    const fetchJobResults = isAuthenticated ? getJobResultsApi : getDemoJobResultsApi;

    const [jobPayload, videoPayload] = await Promise.all([fetchJobs(), fetchVideos()]);

    const jobList = Array.isArray(jobPayload) ? jobPayload : [];
    const videoList = Array.isArray(videoPayload) ? videoPayload : [];

    if (isAuthenticated) {
      telemetryCache.jobs = jobList;
      telemetryCache.videos = videoList;
      telemetryCache.hasLoaded = true;
    }

    setJobs(jobList);
    setVideos(videoList);

    // Only request results for COMPLETED jobs whose status changed since the last poll.
    const pending = jobList.filter((job) => {
      if (job.status !== 'COMPLETED') return false;
      const key = `${job.id}:${job.status}`;
      return statsKeyRef.current[job.id] !== key;
    });

    if (pending.length > 0) {
      const results = await Promise.all(
        pending.map(async (job) => {
          const payload = await fetchJobResults(job.id);
          return [job.id, payload];
        })
      );

      setJobStats((prev) => {
        const next = { ...prev };
        results.forEach(([jobId, payload]) => {
          if (payload) next[jobId] = payload;
        });
        if (isAuthenticated) {
          telemetryCache.jobStats = next;
        }
        return next;
      });

      pending.forEach((job) => {
        const key = `${job.id}:${job.status}`;
        statsKeyRef.current[job.id] = key;
        if (isAuthenticated) {
          telemetryCache.statsKeys[job.id] = key;
        }
      });
    }

    if (isAuthenticated) {
      persistCache(telemetryCache);
    }
    setIsLoading(false);
    setIsLive(true);
  }, [isAuthenticated]);

  // Initial load + live polling of the job queue.
  useEffect(() => {
    let active = true;
    const poll = async () => {
      if (active) await loadTelemetry();
    };
    poll();
    if (!isAuthenticated) {
      return () => {
        active = false;
      };
    }
    const timer = setInterval(poll, 5000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [isAuthenticated, loadTelemetry]);

  const videoNameById = useMemo(() => {
    const map = {};
    videos.forEach((video) => {
      map[video.id] = video.filename;
    });
    return map;
  }, [videos]);

  const rows = useMemo(
    () =>
      [...jobs]
        .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
        .map((job) => {
          const stats = jobStats[job.id];
          return {
            id: job.id,
            rawJob: job,
            videoId: job.video_id,
            videoName: videoNameById[job.video_id] || job.video_id || 'Unknown source',
            status: job.status,
            progress: job.progress ?? 0,
            totalTracks: stats ? stats.total_tracks : '-',
            speed: stats && stats.fps ? `${stats.fps.toFixed(2)} FPS` : '-',
            submitted: formatRelativeTime(job.created_at),
            error: job.error_message,
          };
        }),
    [jobs, jobStats, videoNameById]
  );

  const completedCount = jobs.filter((job) => job.status === 'COMPLETED').length;
  const failedCount = jobs.filter((job) => job.status === 'FAILED').length;
  const activeCount = jobs.filter(
    (job) => job.status === 'PROCESSING' || job.status === 'QUEUED'
  ).length;
  const successRate = jobs.length > 0 ? (completedCount / jobs.length) * 100 : 0;
  const failureRate = jobs.length > 0 ? (failedCount / jobs.length) * 100 : 0;
  const totalObjects = jobs.reduce(
    (sum, job) => sum + (jobStats[job.id]?.total_tracks || 0),
    0
  );

  const handleActionClick = (job) => {
    if (setSelectedJobId) setSelectedJobId(job.id);
    if (job.status === 'COMPLETED' || job.status === 'PROCESSING') {
      setActivePage('workspace');
    } else {
      setErrorTarget(job);
    }
  };

  const handleCloneClick = (job) => {
    if (!isAuthenticated) {
      onRequireAuth?.(
        'Shared sample demo runs cannot be cloned or re-run in guest mode. Log in or create an account to upload videos and run your own tracking jobs.',
        'ingest',
        'Demo Action Restricted'
      );
      return;
    }
    if (onCloneJob) {
      onCloneJob({
        videoId: job.videoId,
        videoName: job.videoName,
        confThreshold: job.rawJob?.config?.conf_threshold ?? 0.25,
        cosineDist: job.rawJob?.config?.max_cosine_distance ?? 0.20,
        maxAge: job.rawJob?.config?.max_age ?? 30,
        nInit: job.rawJob?.config?.n_init ?? 1,
        reidWeights: job.rawJob?.config?.reid_weights ?? 'base',
      });
    } else if (setActivePage) {
      setActivePage('ingest');
    }
  };

  const handleDeleteConfirm = async () => {
    if (!isAuthenticated) {
      setDeleteTarget(null);
      onRequireAuth?.(
        'These are shared sample demo videos and cannot be modified or deleted. Log in or create an account to upload and manage your own tracking runs.',
        'dashboard',
        'Demo Data Is Read-Only'
      );
      return;
    }
    if (!deleteTarget) return;
    setIsDeleting(true);
    setActionError(null);
    try {
      await deleteJobApi(deleteTarget.id);
      setJobs((prev) => prev.filter((j) => j.id !== deleteTarget.id));
      setDeleteTarget(null);
    } catch (err) {
      setActionError(`Failed to delete run: ${err.message}`);
    } finally {
      setIsDeleting(false);
    }
  };

  return (
    <div style={{ position: 'relative', display: 'flex', flexDirection: 'column', gap: '18px' }}>
      {/* Subtle Faded Black & Bluish Ambient Glow + Blueprint Grid Background (matching Login panel) */}
      <div
        aria-hidden="true"
        style={{
          position: 'fixed',
          inset: 0,
          background:
            'radial-gradient(120% 60% at 50% -10%, rgba(255, 255, 255, 0.06) 0%, transparent 55%), radial-gradient(circle at 12% 20%, rgba(0, 229, 255, 0.05) 0%, transparent 60%), linear-gradient(180deg, rgba(0, 0, 0, 0.2) 0%, rgba(0, 0, 0, 0.88) 75%, #000000 100%)',
          pointerEvents: 'none',
          zIndex: 0,
        }}
      />
      <div
        aria-hidden="true"
        style={{
          position: 'fixed',
          inset: 0,
          opacity: 0.04,
          backgroundImage:
            'linear-gradient(to right, #00E5FF 1px, transparent 1px), linear-gradient(to bottom, #00E5FF 1px, transparent 1px)',
          backgroundSize: '24px 24px',
          pointerEvents: 'none',
          zIndex: 0,
        }}
      />
      <div style={{ position: 'relative', zIndex: 1, display: 'flex', flexDirection: 'column', gap: '18px' }}>
      {/* Demo Information Banner for Unauthenticated Visitors */}
      {!isAuthenticated && (
        <div
          className="glass-card"
          style={{
            padding: '18px 20px',
            borderRadius: '10px',
            border: '1px solid var(--border-cyan)',
            background: 'linear-gradient(135deg, rgba(0, 229, 255, 0.08) 0%, rgba(10, 14, 23, 0.85) 100%)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '20px',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ flex: '1 1 480px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              <span
                className="font-mono"
                style={{
                  fontSize: '0.68rem',
                  fontWeight: 700,
                  letterSpacing: '0.08em',
                  padding: '3px 8px',
                  borderRadius: '4px',
                  backgroundColor: 'var(--accent-cyan-bg)',
                  border: '1px solid var(--border-cyan)',
                  color: 'var(--accent-cyan)',
                }}
              >
                DEMO DATA • NOT LIVE PROCESSING
              </span>
              <h2 style={{ fontSize: '1.08rem', fontWeight: 700, color: 'var(--text-primary)', margin: 0 }}>
                Explore Our Video Analytics Demo
              </h2>
            </div>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.86rem', lineHeight: 1.55, margin: 0 }}>
              You&apos;re viewing demo results generated from sample videos to showcase our video processing, real-time object detection, and object tracking capabilities. Explore the dashboard and processed video history without logging in.
            </p>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.84rem', lineHeight: 1.5, margin: 0 }}>
              Want to experience these features yourself? Log in to upload your own videos or access real-time webcam and CCTV monitoring.
            </p>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexShrink: 0 }}>
            <button
              type="button"
              onClick={() => setActivePage?.('login')}
              className="btn btn-cyan"
              style={{ padding: '9px 18px', fontSize: '0.85rem', whiteSpace: 'nowrap' }}
            >
              Log In
            </button>
          </div>
        </div>
      )}

      {/* Header Banner */}
      <div style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '16px',
        paddingBottom: '8px',
        borderBottom: '1px solid var(--border-subtle)'
      }}>
        <div>
          <h1 style={{ fontSize: '1.75rem', fontWeight: 600, color: 'var(--text-primary)', marginBottom: '4px', letterSpacing: '-0.02em' }}>
            Tracking Operations
          </h1>
          <p style={{ color: 'var(--text-secondary)', fontSize: '0.9rem' }}>
            Manage DeepSORT pipeline jobs, inspect tracking fidelity, and evaluate MOT17 benchmark sequences.
          </p>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'nowrap', flexShrink: 0 }}>
          <button
            onClick={() => setActivePage('live')}
            className="btn btn-secondary"
            style={{ padding: '8px 14px', fontSize: '0.85rem', whiteSpace: 'nowrap' }}
          >
            <span>Live Webcam MOT</span>
          </button>
          <button
            onClick={() => setActivePage('cctv')}
            className="btn btn-secondary"
            style={{ padding: '8px 14px', fontSize: '0.85rem', whiteSpace: 'nowrap' }}
          >
            <span>CCTV Tracking</span>
          </button>
          <button
            onClick={() => setActivePage('ingest')}
            className="btn btn-cyan"
            style={{ padding: '8px 16px', fontSize: '0.85rem', whiteSpace: 'nowrap' }}
          >
            <span>+ New Tracking Job</span>
          </button>
        </div>
      </div>

      {actionError && (
        <div
          className="font-mono"
          style={{
            padding: '10px 14px',
            backgroundColor: 'rgba(244, 63, 94, 0.1)',
            border: '1px solid rgba(244, 63, 94, 0.4)',
            borderRadius: '6px',
            color: 'var(--accent-rose)',
            fontSize: '0.75rem',
          }}
        >
          {actionError}
        </div>
      )}

      {/* 4 Compact KPI Cards */}
      <div style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
        gap: '12px'
      }}>
        {/* Metric 1 */}
        <div className="glass-card kpi-card" style={{ padding: '14px 16px' }}>
          <div style={{ fontSize: '0.82rem', color: 'var(--text-secondary)', fontWeight: 500, marginBottom: '6px' }}>
            Videos Uploaded
          </div>
          <div style={{ fontSize: '2.1rem', fontWeight: 600, color: 'var(--text-primary)', lineHeight: 1.1, marginBottom: '6px', letterSpacing: '-0.02em' }}>
            {videos.length}
          </div>
          <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
            <span className="font-mono">{activeCount}</span> active {activeCount === 1 ? 'sequence' : 'sequences'}
          </div>
        </div>

        {/* Metric 2 */}
        <div className="glass-card kpi-card" style={{ padding: '14px 16px' }}>
          <div style={{ fontSize: '0.82rem', color: 'var(--text-secondary)', fontWeight: 500, marginBottom: '6px' }}>
            Tracking Runs
          </div>
          <div style={{ fontSize: '2.1rem', fontWeight: 600, color: 'var(--text-primary)', lineHeight: 1.1, marginBottom: '6px', letterSpacing: '-0.02em' }}>
            {jobs.length}
          </div>
          <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
            <span className="font-mono">{totalObjects.toLocaleString()}</span> objects tracked
          </div>
        </div>

        {/* Metric 3 */}
        <div className="glass-card kpi-card" style={{ padding: '14px 16px' }}>
          <div style={{ fontSize: '0.82rem', color: 'var(--text-secondary)', fontWeight: 500, marginBottom: '6px' }}>
            Completed
          </div>
          <div style={{ fontSize: '2.1rem', fontWeight: 600, color: 'var(--accent-emerald)', lineHeight: 1.1, marginBottom: '6px', letterSpacing: '-0.02em' }}>
            {completedCount}
          </div>
          <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
            <span className="font-mono">{successRate.toFixed(1)}%</span> completion rate · {completedCount} of {jobs.length} runs
          </div>
        </div>

        {/* Metric 4 */}
        <div className="glass-card kpi-card" style={{ padding: '14px 16px' }}>
          <div style={{ fontSize: '0.82rem', color: 'var(--text-secondary)', fontWeight: 500, marginBottom: '6px' }}>
            Failed
          </div>
          <div style={{ fontSize: '2.1rem', fontWeight: 600, color: failedCount > 0 ? 'var(--accent-rose)' : 'var(--text-primary)', lineHeight: 1.1, marginBottom: '6px', letterSpacing: '-0.02em' }}>
            {failedCount}
          </div>
          <div style={{ fontSize: '0.78rem', color: failedCount > 0 ? 'rgba(244, 63, 94, 0.85)' : 'var(--text-muted)' }}>
            <span className="font-mono">{failureRate.toFixed(1)}%</span> failure rate · {failedCount > 0 ? 'Requires investigation' : 'No pipeline errors'}
          </div>
        </div>
      </div>

      {/* Real-time Tracking Analytics & System Performance Charts */}
      <AnalyticsCharts jobs={jobs} jobStats={jobStats} isLoading={isLoading || (completedCount > 0 && Object.keys(jobStats).length === 0)} />

      {/* Active Processing In-Progress Banner */}
      {activeCount > 0 && (
        <div
          className="glass-card glass-card-static"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '12px 16px',
            gap: '16px',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
            <span style={{
              display: 'inline-block',
              width: '8px',
              height: '8px',
              borderRadius: '50%',
              backgroundColor: 'var(--accent-cyan)',
              animation: 'pulse 1.5s infinite'
            }} />
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span style={{ fontWeight: 600, color: 'var(--text-primary)', fontSize: '0.9rem' }}>
                  Active Tracking Pipeline
                </span>
                <span className="badge badge-processing">
                  {activeCount} in flight
                </span>
              </div>
              <div className="font-mono" style={{ fontSize: '0.76rem', color: 'var(--text-secondary)', marginTop: '2px' }}>
                {rows.find((r) => r.status === 'PROCESSING' || r.status === 'QUEUED')?.videoName || 'Video asset'}
              </div>
            </div>
          </div>
          <button
            className="btn btn-secondary btn-sm"
            onClick={() => {
              const active = rows.find((r) => r.status === 'PROCESSING' || r.status === 'QUEUED');
              if (active) handleActionClick(active);
            }}
          >
            View Live Progress
          </button>
        </div>
      )}

      {/* Recent Tracking Jobs Native Data Table */}
      <div
        className="glass-card glass-card-static"
        style={{
          overflow: 'hidden',
        }}
      >
        <div style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          padding: '14px 18px',
          borderBottom: '1px solid #1F1F23',
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <h2 style={{ fontSize: '1.05rem', fontWeight: 600, color: 'var(--text-primary)' }}>
              Recent Tracking Jobs
            </h2>
            <span className="font-mono" style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>
              {rows.length} runs
            </span>
            {isLive && (
              <span className="badge badge-emerald">● Live</span>
            )}
            {activeCount > 0 && (
              <span className="badge badge-processing">
                {activeCount} tracking
              </span>
            )}
          </div>
          <div style={{ display: 'flex', gap: '8px' }}>
            <button
              className="btn btn-secondary btn-sm"
              onClick={loadTelemetry}
            >
              Refresh
            </button>
          </div>
        </div>

        {/* Table (shows up to 15 latest runs by default, vertical scroll when > 15) */}
        <div
          style={{
            overflowX: 'auto',
            maxHeight: rows.length > 15 ? '840px' : 'none',
            overflowY: rows.length > 15 ? 'auto' : 'visible',
          }}
        >
          <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: '0.88rem' }}>
            <thead style={{ position: 'sticky', top: 0, zIndex: 2, backgroundColor: '#000000' }}>
              <tr style={{ borderBottom: '1px solid #1F1F23', backgroundColor: '#000000' }}>
                <th style={{ padding: '10px 12px 10px 18px', color: 'var(--text-secondary)', fontSize: '0.78rem', fontWeight: 500, whiteSpace: 'nowrap', width: '56px' }}>S.No.</th>
                <th style={{ padding: '10px 14px', color: 'var(--text-secondary)', fontSize: '0.78rem', fontWeight: 500 }}>Video Name</th>
                <th style={{ padding: '10px 14px', color: 'var(--text-secondary)', fontSize: '0.78rem', fontWeight: 500 }}>Status</th>
                <th style={{ padding: '10px 14px', color: 'var(--text-secondary)', fontSize: '0.78rem', fontWeight: 500, whiteSpace: 'nowrap' }}>Progress</th>
                <th style={{ padding: '10px 14px', color: 'var(--text-secondary)', fontSize: '0.78rem', fontWeight: 500, whiteSpace: 'nowrap' }}>Objects Found</th>
                <th style={{ padding: '10px 14px', color: 'var(--text-secondary)', fontSize: '0.78rem', fontWeight: 500, whiteSpace: 'nowrap' }}>Speed</th>
                <th style={{ padding: '10px 14px', color: 'var(--text-secondary)', fontSize: '0.78rem', fontWeight: 500, whiteSpace: 'nowrap' }}>Started</th>
                <th style={{ padding: '10px 18px 10px 14px', color: 'var(--text-secondary)', fontSize: '0.78rem', fontWeight: 500, textAlign: 'right', whiteSpace: 'nowrap' }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {isLoading && rows.length === 0 && (
                <tr>
                  <td colSpan={8} style={{ padding: '24px 16px', textAlign: 'center', color: 'var(--text-muted)' }}>
                    Loading tracking telemetry...
                  </td>
                </tr>
              )}
              {!isLoading && rows.length === 0 && (
                <tr>
                  <td colSpan={8} style={{ padding: '24px 16px', textAlign: 'center', color: 'var(--text-muted)' }}>
                    No tracking jobs yet. Upload a video to dispatch your first run.
                  </td>
                </tr>
              )}
              {rows.map((job, idx) => (
                <tr key={job.id} style={{ borderBottom: '1px solid #1F1F23', backgroundColor: '#000000', transition: 'background-color 0.15s ease' }}
                  onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = '#0A0A0C')}
                  onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = '#000000')}
                >
                  <td className="font-mono" style={{ padding: '12px 12px 12px 18px', color: 'var(--text-muted)', fontSize: '0.8rem', whiteSpace: 'nowrap' }}>
                    {idx + 1}
                  </td>
                  <td style={{ padding: '12px 14px', fontWeight: 500, color: 'var(--text-primary)' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <EditableVideoName
                        videoId={isAuthenticated ? job.videoId : null}
                        name={job.videoName}
                        onRenamed={(vidId, newName) =>
                          setVideos((prev) =>
                            prev.map((v) => (v.id === vidId ? { ...v, filename: newName } : v))
                          )
                        }
                      />
                    </div>
                  </td>
                  <td style={{ padding: '12px 14px' }}>
                    <span className={`badge badge-${job.status.toLowerCase()}`}>
                      • {job.status === 'PROCESSING' ? `PROCESSING (${job.progress}%)` : job.status}
                    </span>
                  </td>
                  <td style={{ padding: '12px 14px', minWidth: '140px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <div style={{ flex: 1, height: '6px', backgroundColor: '#0A0A0C', borderRadius: '3px', overflow: 'hidden' }}>
                        <div style={{
                          height: '100%',
                          width: `${Math.max(job.status === 'PROCESSING' ? 5 : 0, job.progress)}%`,
                          backgroundColor: job.status === 'FAILED'
                            ? 'var(--accent-rose)'
                            : job.status === 'PROCESSING'
                              ? 'var(--accent-cyan)'
                              : 'var(--accent-emerald)',
                          transition: 'width 0.3s ease'
                        }}></div>
                      </div>
                      <span className="font-mono" style={{ fontSize: '0.78rem', color: job.status === 'PROCESSING' ? 'var(--accent-cyan)' : 'var(--text-secondary)', width: '36px', fontWeight: job.status === 'PROCESSING' ? 600 : 400 }}>
                        {job.progress}%
                      </span>
                    </div>
                  </td>
                  <td className="font-mono" style={{ padding: '12px 14px', color: 'var(--text-primary)', fontWeight: 500, fontSize: '0.82rem', whiteSpace: 'nowrap' }}>
                    {job.totalTracks !== '-' ? `${job.totalTracks} tracks` : '-'}
                  </td>
                  <td className="font-mono" style={{ padding: '12px 14px', color: 'var(--text-secondary)', fontSize: '0.82rem', whiteSpace: 'nowrap' }}>
                    {job.speed}
                  </td>
                  <td className="font-mono" style={{ padding: '12px 14px', color: 'var(--text-muted)', fontSize: '0.78rem', whiteSpace: 'nowrap' }}>
                    {job.submitted}
                  </td>
                  <td style={{ padding: '14px 16px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '6px', alignItems: 'center' }}>
                      <button
                        onClick={() => handleActionClick(job)}
                        className={job.status === 'COMPLETED' ? 'btn btn-cyan btn-sm' : job.status === 'PROCESSING' ? 'btn btn-outline-cyan btn-sm' : 'btn btn-secondary btn-sm'}
                        style={{ padding: '4px 10px', fontSize: '0.75rem', fontWeight: 600, display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                      >
                        {job.status === 'COMPLETED' ? (
                          'View Results'
                        ) : job.status === 'PROCESSING' ? (
                          <span>View Live</span>
                        ) : (
                          'Error Log'
                        )}
                      </button>
                      <button
                        onClick={() => handleCloneClick(job)}
                        className="btn btn-secondary btn-sm"
                        style={{ padding: '4px 8px', fontSize: '0.72rem' }}
                        title="Clone parameters to new run"
                      >
                        <span>Clone</span>
                      </button>
                      <button
                        onClick={() => {
                          if (!isAuthenticated) {
                            onRequireAuth?.(
        'These are shared sample demo videos and cannot be modified or deleted. Log in or create an account to upload and manage your own tracking runs.',
        'dashboard',
        'Demo Data Is Read-Only'
      );
                            return;
                          }
                          setDeleteTarget(job);
                        }}
                        className="btn btn-sm"
                        style={{
                          padding: '4px 8px',
                          fontSize: '0.72rem',
                          backgroundColor: 'rgba(244, 63, 94, 0.1)',
                          borderColor: 'rgba(244, 63, 94, 0.3)',
                          color: 'var(--accent-rose)',
                        }}
                        title="Delete run and artifacts"
                      >
                        Delete
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <ConfirmModal
        isOpen={Boolean(deleteTarget)}
        title="Delete Tracking Run"
        message={`Are you sure you want to delete Run #${deleteTarget?.id?.slice(0, 8)}? All tracked video outputs and MOT data files will be permanently deleted from disk.`}
        confirmLabel="Delete Run"
        isDanger={true}
        isLoading={isDeleting}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={handleDeleteConfirm}
      />

      {/* Cyber Error Diagnostics Modal */}
      {errorTarget && (
        <div style={{
          position: 'fixed',
          inset: 0,
          backgroundColor: 'rgba(0, 0, 0, 0.8)',
          backdropFilter: 'blur(8px)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          zIndex: 1000,
          padding: '20px'
        }}>
          <div className="glass-card glass-card-static" style={{
            maxWidth: '560px',
            width: '100%',
            padding: '28px',
            borderRadius: '12px',
            border: '1px solid rgba(244, 63, 94, 0.4)',
            boxShadow: '0 0 30px rgba(244, 63, 94, 0.2)',
            backgroundColor: '#000000',
            display: 'flex',
            flexDirection: 'column',
            gap: '16px'
          }}>
            <div>
              <h3 style={{ fontSize: '1.1rem', fontWeight: 800, color: 'var(--text-primary)' }}>
                Tracking Run Diagnostics
              </h3>
              <div className="font-mono" style={{ fontSize: '0.72rem', color: 'var(--accent-rose)' }}>
                RUN ID: {errorTarget.id}
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '0.82rem' }}>
              <div style={{ color: 'var(--text-secondary)' }}>
                Target Video: <span className="font-mono" style={{ color: 'var(--text-primary)' }}>{errorTarget.videoName}</span>
              </div>
              <div style={{ color: 'var(--text-secondary)' }}>
                Started: <span style={{ color: 'var(--text-primary)' }}>{errorTarget.submitted}</span>
              </div>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <div className="font-mono" style={{ fontSize: '0.7rem', color: 'var(--text-muted)', letterSpacing: '0.06em' }}>
                DETAILED PIPELINE ERROR LOG
              </div>
              <div className="font-mono" style={{
                backgroundColor: 'rgba(0, 0, 0, 0.7)',
                border: '1px solid var(--border-subtle)',
                borderRadius: '6px',
                padding: '12px 14px',
                color: 'var(--accent-rose)',
                fontSize: '0.78rem',
                maxHeight: '160px',
                overflowY: 'auto',
                whiteSpace: 'pre-wrap',
                lineHeight: 1.4
              }}>
                {errorTarget.error || errorTarget.rawJob?.error_message || 'Pipeline execution halted prematurely (server restart or unexpected termination).'}
              </div>
            </div>

            <div style={{
              backgroundColor: 'rgba(0, 229, 255, 0.05)',
              border: '1px solid rgba(0, 229, 255, 0.2)',
              borderRadius: '6px',
              padding: '10px 14px',
              fontSize: '0.75rem',
              color: 'var(--text-secondary)',
              lineHeight: 1.4,
            }}>
              <div>
                <strong style={{ color: 'var(--accent-cyan)' }}>Tip:</strong> If using <code style={{ color: 'var(--accent-cyan)' }}>uvicorn --reload</code>, run with <code style={{ color: 'var(--accent-cyan)' }}>--reload-dir backend --reload-dir ml</code> to prevent upload events from restarting active jobs.
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '8px' }}>
              <button
                className="btn btn-secondary btn-sm"
                onClick={() => setErrorTarget(null)}
              >
                Close
              </button>
              <button
                className="btn btn-cyan btn-sm"
                onClick={() => {
                  const target = errorTarget;
                  setErrorTarget(null);
                  handleCloneClick(target);
                }}
              >
                <span>Clone & Re-run Job</span>
              </button>
            </div>
          </div>
        </div>
      )}
      </div>
    </div>
  );
}
