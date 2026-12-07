import { useState, useEffect, useMemo, useCallback } from 'react';
import {
  getJobsApi,
  getVideosApi,
  getJobResultsApi,
  deleteJobApi,
  getDemoJobsApi,
  getDemoVideosApi,
  getDemoJobResultsApi,
} from '../api/client';
import { formatDateTime } from '../utils/format';
import ConfirmModal from '../components/ConfirmModal';
import EditableVideoName from '../components/EditableVideoName';

const STATUS_FILTERS = ['ALL', 'COMPLETED', 'PROCESSING', 'FAILED'];

export default function JobHistory({ setActivePage, setSelectedJobId, onCloneJob, isAuthenticated = true, onRequireAuth }) {
  const [jobs, setJobs] = useState([]);
  const [videos, setVideos] = useState([]);
  const [jobStats, setJobStats] = useState({});
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [errorTarget, setErrorTarget] = useState(null);
  const [isDeleting, setIsDeleting] = useState(false);
  const [actionError, setActionError] = useState(null);

  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [sortBy, setSortBy] = useState('newest');

  const loadHistory = useCallback(async (manual = false) => {
    if (manual) setIsRefreshing(true);
    try {
      const fetchJobs = isAuthenticated ? getJobsApi : getDemoJobsApi;
      const fetchVideos = isAuthenticated ? getVideosApi : getDemoVideosApi;
      const fetchJobResults = isAuthenticated ? getJobResultsApi : getDemoJobResultsApi;

      const [jobPayload, videoPayload] = await Promise.all([fetchJobs(), fetchVideos()]);

      const jobList = Array.isArray(jobPayload) ? jobPayload : [];
      const videoList = Array.isArray(videoPayload) ? videoPayload : [];

      setJobs(jobList);
      setVideos(videoList);

      const results = await Promise.all(
        jobList.map(async (job) => {
          const payload = await fetchJobResults(job.id);
          return [job.id, payload];
        })
      );

      setJobStats((prev) => {
        const next = { ...prev };
        results.forEach(([jobId, payload]) => {
          if (payload) next[jobId] = payload;
        });
        return next;
      });
    } finally {
      setIsLoading(false);
      setIsRefreshing(false);
    }
  }, [isAuthenticated]);

  useEffect(() => {
    let active = true;
    const fetchHistory = async () => {
      if (active) await loadHistory(false);
    };
    fetchHistory();
    return () => {
      active = false;
    };
  }, [loadHistory]);

  const videoNameById = useMemo(() => {
    const map = {};
    videos.forEach((video) => {
      map[video.id] = video.filename;
    });
    return map;
  }, [videos]);

  const historyList = useMemo(
    () =>
      jobs.map((job) => {
        const stats = jobStats[job.id];
        const status = String(job.status || 'QUEUED').toUpperCase();
        const progress =
          status === 'COMPLETED'
            ? 100
            : typeof job.progress === 'number'
              ? job.progress
              : status === 'PROCESSING'
                ? 50
                : 0;
        return {
          id: job.id,
          rawJob: job,
          videoId: job.video_id,
          name: videoNameById[job.video_id] || job.video_id || 'Unknown source',
          status,
          progress,
          createdAtMs: job.created_at ? new Date(job.created_at).getTime() : 0,
          date: formatDateTime(job.created_at),
          tracksCount: typeof stats?.total_tracks === 'number' ? stats.total_tracks : null,
          tracks: typeof stats?.total_tracks === 'number' ? `${stats.total_tracks} tracks` : '-',
          fpsValue: typeof stats?.fps === 'number' ? stats.fps : null,
          fps: typeof stats?.fps === 'number' ? `${stats.fps.toFixed(2)} FPS` : '-',
          confThreshold: job.config?.conf_threshold ?? 0.25,
        };
      }),
    [jobs, jobStats, videoNameById]
  );

  const summary = useMemo(() => {
    const total = historyList.length;
    const completed = historyList.filter((j) => j.status === 'COMPLETED').length;
    const failed = historyList.filter((j) => j.status === 'FAILED').length;
    const processing = historyList.filter((j) => j.status === 'PROCESSING' || j.status === 'QUEUED').length;
    const totalTracks = historyList.reduce((acc, j) => acc + (j.tracksCount || 0), 0);
    const fpsRuns = historyList.filter((j) => j.fpsValue !== null && j.fpsValue > 0);
    const avgFps =
      fpsRuns.length > 0
        ? (fpsRuns.reduce((acc, j) => acc + j.fpsValue, 0) / fpsRuns.length).toFixed(2)
        : null;
    const successRate = total > 0 ? Math.round((completed / total) * 100) : 0;

    return { total, completed, failed, processing, totalTracks, avgFps, successRate };
  }, [historyList]);

  const statusCounts = useMemo(() => {
    const counts = { ALL: historyList.length, COMPLETED: 0, PROCESSING: 0, FAILED: 0 };
    historyList.forEach((item) => {
      if (item.status === 'COMPLETED') counts.COMPLETED += 1;
      else if (item.status === 'FAILED') counts.FAILED += 1;
      else counts.PROCESSING += 1;
    });
    return counts;
  }, [historyList]);

  const filteredList = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = historyList.filter((item) => {
      if (statusFilter === 'COMPLETED' && item.status !== 'COMPLETED') return false;
      if (statusFilter === 'FAILED' && item.status !== 'FAILED') return false;
      if (
        statusFilter === 'PROCESSING' &&
        item.status !== 'PROCESSING' &&
        item.status !== 'QUEUED'
      ) {
        return false;
      }
      if (q) {
        const matchName = item.name.toLowerCase().includes(q);
        const matchId = item.id.toLowerCase().includes(q);
        if (!matchName && !matchId) return false;
      }
      return true;
    });

    const sorted = [...list];
    if (sortBy === 'oldest') {
      sorted.sort((a, b) => a.createdAtMs - b.createdAtMs);
    } else if (sortBy === 'tracks') {
      sorted.sort((a, b) => (b.tracksCount ?? -1) - (a.tracksCount ?? -1));
    } else if (sortBy === 'fps') {
      sorted.sort((a, b) => (b.fpsValue ?? -1) - (a.fpsValue ?? -1));
    } else {
      sorted.sort((a, b) => b.createdAtMs - a.createdAtMs);
    }
    return sorted;
  }, [historyList, searchQuery, statusFilter, sortBy]);

  const handleActionClick = (item) => {
    if (setSelectedJobId) setSelectedJobId(item.id);
    if (item.status === 'COMPLETED' || item.status === 'PROCESSING') {
      setActivePage('workspace');
    } else {
      setErrorTarget(item);
    }
  };

  const handleCloneClick = (item) => {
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
        videoId: item.videoId,
        videoName: item.name,
        confThreshold: item.rawJob?.config?.conf_threshold ?? 0.25,
        cosineDist: item.rawJob?.config?.max_cosine_distance ?? 0.2,
        maxAge: item.rawJob?.config?.max_age ?? 30,
        nInit: item.rawJob?.config?.n_init ?? 1,
        reidWeights: item.rawJob?.config?.reid_weights ?? 'base',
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
        'history',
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
    <div style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
      {/* Header Banner */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '16px',
          paddingBottom: '10px',
          borderBottom: '1px solid var(--border-subtle)',
          flexWrap: 'wrap',
        }}
      >
        <div>
          <h1 style={{ fontSize: '1.6rem', fontWeight: 800, color: 'var(--text-primary)', marginBottom: '4px' }}>
            Tracking History
          </h1>
          <p style={{ color: 'var(--text-secondary)', fontSize: '0.875rem' }}>
            Audit, inspect, clone, or manage all executed DeepSORT tracking inference runs.
          </p>
        </div>
        <button
          type="button"
          onClick={() => setActivePage && setActivePage('ingest')}
          className="btn btn-cyan"
          style={{ padding: '10px 18px', fontSize: '0.875rem' }}
        >
          <span style={{ fontSize: '1.05rem' }}>+</span>
          <span>New Tracking Job</span>
        </button>
      </div>

      {actionError && (
        <div
          className="font-mono"
          style={{
            padding: '10px 14px',
            backgroundColor: 'rgba(244, 63, 94, 0.1)',
            border: '1px solid rgba(244, 63, 94, 0.4)',
            borderRadius: '8px',
            color: 'var(--accent-rose)',
            fontSize: '0.78rem',
          }}
        >
          {actionError}
        </div>
      )}

      {/* Summary KPI Cards */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
          gap: '14px',
        }}
      >
        <div className="glass-card" style={{ padding: '16px 18px' }}>
          <div className="font-mono" style={{ fontSize: '0.7rem', color: 'var(--text-secondary)', letterSpacing: '0.08em', fontWeight: 600, marginBottom: '6px' }}>
            TOTAL RUNS
          </div>
          <div className="font-mono" style={{ fontSize: '1.9rem', fontWeight: 800, color: 'var(--text-primary)', lineHeight: 1.1, marginBottom: '6px' }}>
            {summary.total}
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.74rem', color: 'var(--text-muted)' }}>
            <span>{summary.processing} active</span>
            <span className="font-mono" style={{ color: 'var(--accent-cyan)' }}>All time</span>
          </div>
        </div>

        <div className="glass-card" style={{ padding: '16px 18px' }}>
          <div className="font-mono" style={{ fontSize: '0.7rem', color: 'var(--text-secondary)', letterSpacing: '0.08em', fontWeight: 600, marginBottom: '6px' }}>
            COMPLETED
          </div>
          <div className="font-mono" style={{ fontSize: '1.9rem', fontWeight: 800, color: 'var(--accent-emerald)', lineHeight: 1.1, marginBottom: '6px' }}>
            {summary.completed}
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.74rem', color: 'var(--text-muted)' }}>
            <span>{summary.successRate}% success rate</span>
            <span className="font-mono" style={{ color: 'var(--accent-emerald)' }}>Verified</span>
          </div>
        </div>

        <div className="glass-card" style={{ padding: '16px 18px' }}>
          <div className="font-mono" style={{ fontSize: '0.7rem', color: 'var(--text-secondary)', letterSpacing: '0.08em', fontWeight: 600, marginBottom: '6px' }}>
            OBJECTS TRACKED
          </div>
          <div className="font-mono" style={{ fontSize: '1.9rem', fontWeight: 800, color: 'var(--text-primary)', lineHeight: 1.1, marginBottom: '6px' }}>
            {summary.totalTracks}
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.74rem', color: 'var(--text-muted)' }}>
            <span>{summary.avgFps ? `${summary.avgFps} FPS avg` : 'Awaiting metrics'}</span>
            <span className="font-mono" style={{ color: 'var(--text-secondary)' }}>DeepSORT</span>
          </div>
        </div>

        <div className="glass-card" style={{ padding: '16px 18px' }}>
          <div className="font-mono" style={{ fontSize: '0.7rem', color: 'var(--text-secondary)', letterSpacing: '0.08em', fontWeight: 600, marginBottom: '6px' }}>
            FAILED RUNS
          </div>
          <div className="font-mono" style={{ fontSize: '1.9rem', fontWeight: 800, color: summary.failed > 0 ? 'var(--accent-rose)' : 'var(--text-primary)', lineHeight: 1.1, marginBottom: '6px' }}>
            {summary.failed}
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.74rem', color: 'var(--text-muted)' }}>
            <span>{summary.failed > 0 ? 'Inspect error log' : 'No pipeline errors'}</span>
            <span className="font-mono" style={{ color: summary.failed > 0 ? 'var(--accent-rose)' : 'var(--accent-emerald)' }}>
              {summary.failed > 0 ? 'Attention' : 'Healthy'}
            </span>
          </div>
        </div>
      </div>

      {/* Main History Table Card */}
      <div className="glass-card glass-card-static" style={{ padding: '18px 20px' }}>
        {/* Toolbar: Status Pills, Search, Sort & Refresh */}
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '12px',
            marginBottom: '16px',
            flexWrap: 'wrap',
          }}
        >
          {/* Status Filter Pills */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
            {STATUS_FILTERS.map((filterKey) => {
              const active = statusFilter === filterKey;
              return (
                <button
                  key={filterKey}
                  type="button"
                  onClick={() => setStatusFilter(filterKey)}
                  className="font-mono"
                  style={{
                    padding: '6px 11px',
                    borderRadius: '6px',
                    fontSize: '0.72rem',
                    fontWeight: 600,
                    cursor: 'pointer',
                    whiteSpace: 'nowrap',
                    border: active
                      ? '1px solid var(--border-cyan)'
                      : '1px solid var(--border-subtle)',
                    backgroundColor: active
                      ? 'var(--accent-cyan-bg)'
                      : 'rgba(255, 255, 255, 0.03)',
                    color: active ? 'var(--accent-cyan)' : 'var(--text-secondary)',
                    transition: 'all 0.15s ease',
                  }}
                >
                  {filterKey} ({statusCounts[filterKey]})
                </button>
              );
            })}
          </div>

          {/* Search, Sort, Refresh */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search video or job ID..."
              style={{
                padding: '7px 12px',
                borderRadius: '6px',
                border: '1px solid var(--border-subtle)',
                backgroundColor: 'rgba(255, 255, 255, 0.03)',
                color: 'var(--text-primary)',
                fontSize: '0.8rem',
                minWidth: '210px',
                outline: 'none',
              }}
            />
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value)}
              style={{
                padding: '7px 10px',
                borderRadius: '6px',
                border: '1px solid var(--border-subtle)',
                backgroundColor: '#000000',
                color: 'var(--text-secondary)',
                fontSize: '0.78rem',
                outline: 'none',
                cursor: 'pointer',
              }}
            >
              <option value="newest">Newest First</option>
              <option value="oldest">Oldest First</option>
              <option value="tracks">Most Objects</option>
              <option value="fps">Fastest FPS</option>
            </select>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => loadHistory(true)}
              disabled={isRefreshing}
            >
              {isRefreshing ? 'Refreshing...' : '↻ Refresh'}
            </button>
          </div>
        </div>

        {/* Table */}
        <div style={{ overflowX: 'auto' }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: '0.84rem' }}>
            <thead>
              <tr style={{ borderBottom: '1px solid var(--border-subtle)', backgroundColor: '#000000' }}>
                <th className="font-mono" style={{ padding: '12px', color: 'var(--text-muted)', fontSize: '0.7rem', whiteSpace: 'nowrap' }}>JOB ID</th>
                <th className="font-mono" style={{ padding: '12px', color: 'var(--text-muted)', fontSize: '0.7rem', whiteSpace: 'nowrap' }}>VIDEO NAME</th>
                <th className="font-mono" style={{ padding: '12px', color: 'var(--text-muted)', fontSize: '0.7rem', whiteSpace: 'nowrap' }}>STATUS</th>
                <th className="font-mono" style={{ padding: '12px', color: 'var(--text-muted)', fontSize: '0.7rem', whiteSpace: 'nowrap' }}>PROGRESS</th>
                <th className="font-mono" style={{ padding: '12px', color: 'var(--text-muted)', fontSize: '0.7rem', whiteSpace: 'nowrap' }}>OBJECTS FOUND</th>
                <th className="font-mono" style={{ padding: '12px', color: 'var(--text-muted)', fontSize: '0.7rem', whiteSpace: 'nowrap' }}>SPEED</th>
                <th className="font-mono" style={{ padding: '12px', color: 'var(--text-muted)', fontSize: '0.7rem', whiteSpace: 'nowrap' }}>EXECUTION DATE</th>
                <th className="font-mono" style={{ padding: '12px', color: 'var(--text-muted)', fontSize: '0.7rem', textAlign: 'right', whiteSpace: 'nowrap' }}>ACTIONS</th>
              </tr>
            </thead>
            <tbody>
              {isLoading && historyList.length === 0 && (
                <tr>
                  <td colSpan={8} style={{ padding: '32px 12px', textAlign: 'center', color: 'var(--text-muted)' }}>
                    Loading tracking history...
                  </td>
                </tr>
              )}
              {!isLoading && historyList.length === 0 && (
                <tr>
                  <td colSpan={8} style={{ padding: '36px 12px', textAlign: 'center', color: 'var(--text-muted)' }}>
                    No tracking runs recorded yet. Upload a video to start your first tracking job.
                  </td>
                </tr>
              )}
              {!isLoading && historyList.length > 0 && filteredList.length === 0 && (
                <tr>
                  <td colSpan={8} style={{ padding: '32px 12px', textAlign: 'center', color: 'var(--text-muted)' }}>
                    <div style={{ marginBottom: '10px' }}>No tracking runs match your current filters.</div>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => {
                        setSearchQuery('');
                        setStatusFilter('ALL');
                      }}
                    >
                      Clear Filters
                    </button>
                  </td>
                </tr>
              )}
              {filteredList.map((item) => (
                <tr key={item.id} style={{ borderBottom: '1px solid var(--border-subtle)', backgroundColor: '#000000' }}>
                  <td className="font-mono" style={{ padding: '12px', color: 'var(--accent-cyan)', whiteSpace: 'nowrap' }}>
                    {item.id.slice(0, 8)}
                  </td>
                  <td style={{ padding: '12px', fontWeight: 600, color: 'var(--text-primary)' }}>
                    <EditableVideoName
                      videoId={isAuthenticated ? item.videoId : null}
                      name={item.name}
                      onRenamed={(vidId, newName) =>
                        setVideos((prev) =>
                          prev.map((v) => (v.id === vidId ? { ...v, filename: newName } : v))
                        )
                      }
                    />
                  </td>
                  <td style={{ padding: '12px', whiteSpace: 'nowrap' }}>
                    <span className={`badge badge-${item.status.toLowerCase()}`}>
                      • {item.status === 'PROCESSING' ? `PROCESSING (${item.progress}%)` : item.status}
                    </span>
                  </td>
                  <td style={{ padding: '12px', minWidth: '130px', whiteSpace: 'nowrap' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <div style={{ flex: 1, height: '6px', backgroundColor: '#141418', borderRadius: '4px', overflow: 'hidden' }}>
                        <div
                          style={{
                            height: '100%',
                            width: `${Math.max(item.status === 'PROCESSING' ? 5 : 0, item.progress)}%`,
                            background:
                              item.status === 'FAILED'
                                ? 'var(--accent-rose)'
                                : item.status === 'PROCESSING'
                                  ? 'linear-gradient(90deg, #00e5ff 0%, #38bdf8 50%, #00e5ff 100%)'
                                  : 'var(--accent-emerald)',
                            transition: 'width 0.3s ease',
                          }}
                        />
                      </div>
                      <span className="font-mono" style={{ fontSize: '0.74rem', color: 'var(--text-secondary)', width: '34px' }}>
                        {item.progress}%
                      </span>
                    </div>
                  </td>
                  <td className="font-mono" style={{ padding: '12px', color: 'var(--text-primary)', fontWeight: 600, whiteSpace: 'nowrap' }}>
                    {item.tracks}
                  </td>
                  <td className="font-mono" style={{ padding: '12px', color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
                    {item.fps}
                  </td>
                  <td className="font-mono" style={{ padding: '12px', color: 'var(--text-muted)', fontSize: '0.78rem', whiteSpace: 'nowrap' }}>
                    {item.date}
                  </td>
                  <td style={{ padding: '12px', textAlign: 'right', whiteSpace: 'nowrap' }}>
                    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '6px', alignItems: 'center' }}>
                      <button
                        type="button"
                        onClick={() => handleActionClick(item)}
                        className={
                          item.status === 'COMPLETED'
                            ? 'btn btn-cyan btn-sm'
                            : item.status === 'PROCESSING'
                              ? 'btn btn-outline-cyan btn-sm'
                              : 'btn btn-secondary btn-sm'
                        }
                        style={{ padding: '4px 10px', fontSize: '0.75rem' }}
                      >
                        {item.status === 'COMPLETED'
                          ? 'View Results'
                          : item.status === 'PROCESSING'
                            ? 'View Live'
                            : 'Error Log'}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleCloneClick(item)}
                        className="btn btn-secondary btn-sm"
                        style={{ padding: '4px 8px', fontSize: '0.72rem' }}
                        title="Clone parameters to new run"
                      >
                        Clone
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          if (!isAuthenticated) {
                            onRequireAuth?.(
        'These are shared sample demo videos and cannot be modified or deleted. Log in or create an account to upload and manage your own tracking runs.',
        'history',
        'Demo Data Is Read-Only'
      );
                            return;
                          }
                          setDeleteTarget(item);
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

      {errorTarget && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            backgroundColor: 'rgba(0, 0, 0, 0.8)',
            backdropFilter: 'blur(8px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 1000,
            padding: '20px',
          }}
          onClick={() => setErrorTarget(null)}
        >
          <div
            className="glass-card glass-card-elevated"
            style={{
              width: '100%',
              maxWidth: '520px',
              padding: '24px',
              border: '1px solid rgba(244, 63, 94, 0.4)',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
              <h3 style={{ fontSize: '1.05rem', fontWeight: 700, color: 'var(--accent-rose)' }}>
                Run #{errorTarget.id.slice(0, 8)} Error Log
              </h3>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setErrorTarget(null)}
              >
                Close
              </button>
            </div>
            <div
              className="font-mono"
              style={{
                padding: '12px',
                borderRadius: '8px',
                backgroundColor: 'rgba(244, 63, 94, 0.08)',
                border: '1px solid rgba(244, 63, 94, 0.25)',
                color: 'var(--text-primary)',
                fontSize: '0.78rem',
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
              }}
            >
              {errorTarget.rawJob?.error_message || 'Pipeline execution failed without a detailed error message.'}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
