import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  testCctvConnectionApi,
  startCctvStreamApi,
  getCctvStatusApi,
  getAllCctvStatusApi,
  stopCctvStreamApi,
  getCctvStreamUrl,
  getHealthApi,
} from '../api/client';
import RateLimitToggle from '../components/RateLimitToggle';
import ConfirmModal from '../components/ConfirmModal';


// Palette for track identity visualization
const TRACK_COLORS = [
  '#00E5FF', // Cyan
  '#10B981', // Emerald
  '#A855F7', // Purple
  '#F59E0B', // Amber
  '#EC4899', // Pink
  '#3B82F6', // Blue
  '#14B8A6', // Teal
  '#F97316', // Orange
  '#6366F1', // Indigo
  '#84CC16', // Lime
];

function getTrackColor(trackId) {
  return TRACK_COLORS[Math.abs(Number(trackId) || 0) % TRACK_COLORS.length];
}

const DEFAULT_CAMERAS = [
  {
    id: 'cctv_entrance',
    name: 'CAM-01 • MAIN ENTRANCE',
    url: 'sample',
    confidence: 0.45,
    resolution: '1080p',
    codec: 'H.264/MJPEG',
  },
  {
    id: 'cctv_perimeter',
    name: 'CAM-02 • PERIMETER WEST',
    url: 'sample',
    confidence: 0.45,
    resolution: '1080p',
    codec: 'H.264/MJPEG',
  },
  {
    id: 'cctv_dock',
    name: 'CAM-03 • LOADING BAY NORTH',
    url: 'sample',
    confidence: 0.45,
    resolution: '720p',
    codec: 'H.264/MJPEG',
  },
  {
    id: 'cctv_drone',
    name: 'CAM-04 • ROOFTOP DRONE DOCK',
    url: 'sample',
    confidence: 0.45,
    resolution: '4K UHD',
    codec: 'OPTICAL+FLIR',
  },
];

export default function CCTVWorkspace({ isAuthenticated = true, onRequireAuth } = {}) {
  // Navigation View State: 'matrix' (4-Camera Grid) vs 'focus' (Single Deep-Dive Inspector)
  const [viewMode, setViewMode] = useState('matrix');
  const [gridMode, setGridMode] = useState('3x3'); // '1x1' | '2x2' | '3x3'

  // Cameras List
  const [cameras, setCameras] = useState(() => {
    try {
      const saved = localStorage.getItem('mot_cctv_cameras');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length >= 1) return parsed;
      }
      return DEFAULT_CAMERAS;
    } catch {
      return DEFAULT_CAMERAS;
    }
  });

  const [activeCamId, setActiveCamId] = useState(() => {
    return cameras[0]?.id || 'cctv_entrance';
  });

  // Current Active Camera object
  const activeCamera = useMemo(() => {
    return (
      cameras.find((c) => c.id === activeCamId) ||
      cameras[0] || {
        id: 'cctv_entrance',
        name: 'CAM-01 • MAIN ENTRANCE',
        url: 'sample',
        confidence: 0.45,
      }
    );
  }, [cameras, activeCamId]);

  // Form State for Active Camera
  const [camName, setCamName] = useState(activeCamera.name);
  const [streamUrl, setStreamUrl] = useState(activeCamera.url);
  const [confidence, setConfidence] = useState(activeCamera.confidence);

  // Connection Probing & Test Status
  const [isTesting, setIsTesting] = useState(false);
  const [testResult, setTestResult] = useState(null);
  const [testError, setTestError] = useState(null);

  // Streaming State & Active Camera Telemetry
  const [isStreaming, setIsStreaming] = useState(false);
  const [streamLoading, setStreamLoading] = useState(false);
  const [startingCamId, setStartingCamId] = useState(null);
  const [openMenuCamId, setOpenMenuCamId] = useState(null);
  const [imgErrorMap, setImgErrorMap] = useState({});
  const [showRateLimitPanel, setShowRateLimitPanel] = useState(false);
  const [actionError, setActionError] = useState(null);
  const [streamError, setStreamError] = useState(null);
  const [streamStatus, setStreamStatus] = useState('OFFLINE'); // OFFLINE | CONNECTING | ONLINE | RECONNECTING | ERROR

  // Telemetry metrics for active camera
  const [telemetry, setTelemetry] = useState({
    fps: 0,
    avgInferenceMs: 0,
    framesProcessed: 0,
    framesDropped: 0,
    activeTracksCount: 0,
    totalUniqueTracked: 0,
    reconnectCount: 0,
    resolution: null,
  });

  // Cluster-wide status map for all cameras (used in Matrix View)
  const [cameraStatuses, setCameraStatuses] = useState({});

  // Tracked Objects Registry for active camera
  const [trackRegistry, setTrackRegistry] = useState([]);
  const [filterClass, setFilterClass] = useState('ALL');
  const [filterStatus, setFilterStatus] = useState('ALL'); // ALL | ACTIVE | LOST
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedTrackId, setSelectedTrackId] = useState(null);

  const [isFullscreen, setIsFullscreen] = useState(false);
  const [systemHealth, setSystemHealth] = useState(null);
  const [showAddModal, setShowAddModal] = useState(false);
  const [newCamInput, setNewCamInput] = useState({ name: '', url: 'sample', confidence: 0.45 });

  const streamImgRef = useRef(null);
  const playerContainerRef = useRef(null);
  const pollTimerRef = useRef(null);
  const clusterPollTimerRef = useRef(null);

  // Sync form inputs when switching active camera
  useEffect(() => {
    const cam = cameras.find((c) => c.id === activeCamId);
    if (cam) {
      setCamName(cam.name);
      setStreamUrl(cam.url);
      setConfidence(cam.confidence || 0.45);
      setTestResult(null);
      setTestError(null);
    }
  }, [activeCamId, cameras]);

  // Persist cameras list to localStorage
  useEffect(() => {
    try {
      localStorage.setItem('mot_cctv_cameras', JSON.stringify(cameras));
    } catch (e) {
      console.warn('Failed to save cameras to localStorage', e);
    }
  }, [cameras]);

  // Check hardware health on mount
  useEffect(() => {
    getHealthApi().then((h) => setSystemHealth(h));
  }, []);

  // Poll cluster-wide camera status periodically (for Matrix tiles)
  const pollClusterStatus = useCallback(async () => {
    if (!isAuthenticated) return;
    try {
      const data = await getAllCctvStatusApi();
      if (data && Array.isArray(data.cameras)) {
        const map = {};
        data.cameras.forEach((cam) => {
          map[cam.id] = cam;
        });
        setCameraStatuses(map);
      }
    } catch (err) {
      console.warn('Cluster status poll failed:', err);
    }
  }, [isAuthenticated]);

  useEffect(() => {
    if (!isAuthenticated) return undefined;
    pollClusterStatus();
    clusterPollTimerRef.current = setInterval(pollClusterStatus, 3000);
    return () => {
      if (clusterPollTimerRef.current) clearInterval(clusterPollTimerRef.current);
    };
  }, [isAuthenticated, pollClusterStatus]);

  // Poll focused camera status continuously while streaming
  const pollStatus = useCallback(async () => {
    if (!isAuthenticated || !activeCamId) return;
    const data = await getCctvStatusApi(activeCamId);
    if (data) {
      setStreamStatus(data.status || 'OFFLINE');
      setStreamError(data.last_error || null);
      setIsStreaming(data.status === 'ONLINE' || data.status === 'RECONNECTING');
      setTelemetry({
        fps: data.fps || 0,
        avgInferenceMs: data.avg_inference_ms || 0,
        framesProcessed: data.frames_processed || 0,
        framesDropped: data.frames_dropped || 0,
        activeTracksCount: data.active_tracks_count || 0,
        totalUniqueTracked: data.total_unique_tracked || 0,
        reconnectCount: data.reconnect_count || 0,
        resolution: data.resolution || null,
      });
      if (Array.isArray(data.track_registry)) {
        setTrackRegistry(data.track_registry);
      }
    } else {
      setIsStreaming(false);
      setStreamStatus('OFFLINE');
    }
  }, [activeCamId, isAuthenticated]);

  useEffect(() => {
    pollStatus();
  }, [pollStatus]);

  useEffect(() => {
    if (isStreaming) {
      pollTimerRef.current = setInterval(pollStatus, 1500);
    } else {
      if (pollTimerRef.current) clearInterval(pollTimerRef.current);
    }
    return () => {
      if (pollTimerRef.current) clearInterval(pollTimerRef.current);
    };
  }, [isStreaming, pollStatus]);

  const normalizeStreamUrl = (raw) => {
    let u = (raw || '').trim();
    if ((u.startsWith('http://') || u.startsWith('https://')) && !u.includes('/video') && !u.includes('.mjpg')) {
      const withoutTrailing = u.replace(/\/+$/, '');
      const parts = withoutTrailing.split('/');
      if (parts.length === 3) {
        return `${withoutTrailing}/video`;
      }
    }
    return u;
  };

  // 1. Drill-down: Click camera tile or track in Matrix -> open Focus Inspector
  const handleDrilldown = (camId, targetTrackId = null) => {
    setActiveCamId(camId);
    if (targetTrackId) setSelectedTrackId(targetTrackId);
    setViewMode('focus');
  };

  // 2. Test Camera Connection
  const handleTestConnection = async () => {
    if (!isAuthenticated) {
      onRequireAuth?.('Please log in or create an account to test CCTV stream connections.', 'cctv');
      return;
    }
    const targetUrl = normalizeStreamUrl(streamUrl);
    setStreamUrl(targetUrl);
    if (!targetUrl) {
      setTestError('Please provide a stream URL or select Sample mode.');
      return;
    }
    setIsTesting(true);
    setTestResult(null);
    setTestError(null);

    try {
      const res = await testCctvConnectionApi(targetUrl);
      setTestResult(res);
    } catch (err) {
      setTestError(err.message || 'Connection test failed.');
    } finally {
      setIsTesting(false);
    }
  };

  // 3. Start CCTV Stream
  const handleStartStream = async () => {
    if (!isAuthenticated) {
      onRequireAuth?.('Please log in or create an account to start CCTV streaming and monitoring.', 'cctv');
      return;
    }
    const targetUrl = normalizeStreamUrl(streamUrl);
    setStreamUrl(targetUrl);
    setActionError(null);
    setStreamLoading(true);

    setCameras((prev) =>
      prev.map((c) =>
        c.id === activeCamId
          ? { ...c, name: camName, url: targetUrl, confidence }
          : c
      )
    );

    try {
      const res = await startCctvStreamApi({
        camera_id: activeCamId,
        name: camName,
        stream_url: targetUrl,
        confidence_threshold: confidence,
      });

      if (res && res.status === 'started') {
        setIsStreaming(true);
        setStreamStatus('ONLINE');
        setTimeout(pollStatus, 500);
        setTimeout(pollClusterStatus, 800);
      }
    } catch (err) {
      setActionError(err.message || 'Failed to start CCTV stream.');
      setIsStreaming(false);
      setStreamStatus('ERROR');
    } finally {
      setStreamLoading(false);
    }
  };

  // Direct matrix-card start/stop handlers
  const handleStartCameraById = async (cam) => {
    if (!isAuthenticated) {
      onRequireAuth?.('Please log in or create an account to start CCTV camera monitoring.', 'cctv');
      return;
    }
    if (!cam?.id) return;
    const targetUrl = normalizeStreamUrl(cam.url);
    if (!targetUrl) {
      setActionError(`Camera "${cam.name}" has no stream URL configured.`);
      return;
    }
    setActionError(null);
    setStartingCamId(cam.id);
    setImgErrorMap((prev) => ({ ...prev, [cam.id]: false }));
    try {
      const res = await startCctvStreamApi({
        camera_id: cam.id,
        name: cam.name,
        stream_url: targetUrl,
        confidence_threshold: cam.confidence ?? 0.45,
      });
      if (res && res.status === 'started') {
        if (cam.id === activeCamId) {
          setIsStreaming(true);
          setStreamStatus('ONLINE');
        }
        setTimeout(pollClusterStatus, 400);
        if (cam.id === activeCamId) setTimeout(pollStatus, 400);
      }
    } catch (err) {
      setActionError(err.message || `Failed to start "${cam.name}".`);
    } finally {
      setStartingCamId(null);
    }
  };

  const handleStopCameraById = async (camId) => {
    setActionError(null);
    setStartingCamId(camId);
    try {
      await stopCctvStreamApi(camId);
      if (camId === activeCamId) {
        setIsStreaming(false);
        setStreamStatus('OFFLINE');
        setTelemetry((prev) => ({ ...prev, fps: 0, activeTracksCount: 0 }));
      }
      setTimeout(pollClusterStatus, 400);
    } catch (err) {
      setActionError(err.message || 'Failed to stop camera stream.');
    } finally {
      setStartingCamId(null);
    }
  };

  // 4. Stop CCTV Stream
  const handleStopStream = async () => {
    setActionError(null);
    setStreamLoading(true);

    try {
      await stopCctvStreamApi(activeCamId);
      setIsStreaming(false);
      setStreamStatus('OFFLINE');
      setTelemetry((prev) => ({ ...prev, fps: 0, activeTracksCount: 0 }));
      setTimeout(pollClusterStatus, 500);
    } catch (err) {
      setActionError(err.message || 'Failed to stop stream.');
    } finally {
      setStreamLoading(false);
    }
  };

  // 5. Take Snapshot
  const handleSnapshot = () => {
    if (!streamImgRef.current) return;
    try {
      const img = streamImgRef.current;
      const canvas = document.createElement('canvas');
      canvas.width = img.naturalWidth || 1280;
      canvas.height = img.naturalHeight || 720;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

      const link = document.createElement('a');
      link.download = `cctv-${activeCamId}-snapshot-${Date.now()}.png`;
      link.href = canvas.toDataURL('image/png');
      link.click();
    } catch (err) {
      console.warn('Snapshot capture failed:', err);
    }
  };

  // 6. Export Tracking Session
  const handleExportSession = () => {
    const payload = {
      camera_id: activeCamId,
      camera_name: camName,
      stream_url: streamUrl,
      exported_at: new Date().toISOString(),
      telemetry,
      tracked_objects_count: trackRegistry.length,
      track_registry: trackRegistry,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], {
      type: 'application/json',
    });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `cctv-${activeCamId}-tracking-report-${Date.now()}.json`;
    link.click();
    URL.revokeObjectURL(url);
  };

  // 7. Toggle Fullscreen
  const toggleFullscreen = () => {
    if (!playerContainerRef.current) return;
    if (!document.fullscreenElement) {
      playerContainerRef.current.requestFullscreen().catch((err) => {
        console.warn('Fullscreen request denied:', err);
      });
      setIsFullscreen(true);
    } else {
      document.exitFullscreen().catch(() => { });
      setIsFullscreen(false);
    }
  };

  // 8. Add New Camera
  const handleAddNewCameraSubmit = (e) => {
    e.preventDefault();
    if (!isAuthenticated) {
      setShowAddModal(false);
      onRequireAuth?.('Please log in or create an account to add a new CCTV camera feed.', 'cctv');
      return;
    }
    if (cameras.length >= 6) {
      setActionError('Maximum limit of 6 concurrent CCTV camera slots reached.');
      setShowAddModal(false);
      return;
    }
    const newId = `cctv_cam_${Date.now().toString().slice(-4)}`;
    const newCam = {
      id: newId,
      name: newCamInput.name || `CAM-0${cameras.length + 1} • CUSTOM FEED`,
      url: newCamInput.url || 'sample',
      confidence: newCamInput.confidence || 0.45,
      resolution: '1080p',
      codec: 'H.264/MJPEG',
    };
    setCameras((prev) => [...prev, newCam]);
    setActiveCamId(newId);
    setShowAddModal(false);
    setNewCamInput({ name: '', url: 'sample', confidence: 0.45 });
  };

  const [removeTarget, setRemoveTarget] = useState(null);
  const [isRemovingCam, setIsRemovingCam] = useState(false);

  const handleConfirmRemoveCamera = async () => {
    if (!isAuthenticated) {
      setRemoveTarget(null);
      onRequireAuth?.('Please log in or create an account to remove CCTV camera feeds.', 'cctv');
      return;
    }
    if (!removeTarget || cameras.length <= 1) return;
    setIsRemovingCam(true);
    try {
      const isTargetOnline =
        cameraStatuses[removeTarget.id]?.status === 'ONLINE' ||
        (removeTarget.id === activeCamId && isStreaming);
      if (isTargetOnline) {
        await stopCctvStreamApi(removeTarget.id).catch(() => { });
      }

      const remaining = cameras.filter((c) => c.id !== removeTarget.id);
      setCameras(remaining);
      setCameraStatuses((prev) => {
        const next = { ...prev };
        delete next[removeTarget.id];
        return next;
      });

      if (activeCamId === removeTarget.id && remaining.length > 0) {
        setActiveCamId(remaining[0].id);
        setIsStreaming(false);
        setStreamStatus('OFFLINE');
        if (viewMode === 'focus') setViewMode('matrix');
      }
      setRemoveTarget(null);
    } finally {
      setIsRemovingCam(false);
    }
  };

  // Filtered Registry
  const filteredRegistry = useMemo(() => {
    return trackRegistry.filter((t) => {
      if (filterStatus === 'ACTIVE' && t.status !== 'ACTIVE') return false;
      if (filterStatus === 'LOST' && t.status !== 'LOST') return false;
      if (filterClass !== 'ALL' && t.class_name.toLowerCase() !== filterClass.toLowerCase()) return false;
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        const matchId = String(t.track_id).includes(q);
        const matchCls = t.class_name.toLowerCase().includes(q);
        if (!matchId && !matchCls) return false;
      }
      return true;
    });
  }, [trackRegistry, filterStatus, filterClass, searchQuery]);

  // Unique detected classes
  const availableClasses = useMemo(() => {
    return Array.from(new Set(trackRegistry.map((t) => t.class_name.toLowerCase())));
  }, [trackRegistry]);

  // Calculate aggregate cluster metrics from live backend telemetry only
  const aggregateCluster = useMemo(() => {
    let totalTracks = 0;
    let activeCameras = 0;
    let latencySum = 0;
    let latencyCount = 0;

    Object.values(cameraStatuses).forEach((stat) => {
      if (stat.status === 'ONLINE') {
        activeCameras += 1;
        totalTracks += stat.active_tracks_count || 0;
        if (stat.avg_inference_ms > 0) {
          latencySum += stat.avg_inference_ms;
          latencyCount += 1;
        }
      }
    });

    if (isStreaming && !cameraStatuses[activeCamId]) {
      totalTracks += telemetry.activeTracksCount || 0;
      activeCameras = Math.max(1, activeCameras);
    }

    const avgLatencyMs =
      latencyCount > 0
        ? latencySum / latencyCount
        : telemetry.avgInferenceMs > 0
          ? telemetry.avgInferenceMs
          : 0;

    return {
      activeCameras,
      totalTracks: activeCameras > 0 ? Math.max(totalTracks, telemetry.activeTracksCount || 0) : 0,
      avgLatency: activeCameras > 0 && avgLatencyMs > 0 ? `${avgLatencyMs.toFixed(1)} ms` : '--',
      bandwidth: activeCameras > 0 ? `${(activeCameras * 1.8).toFixed(1)} Mb/s` : '--',
    };
  }, [cameraStatuses, isStreaming, activeCamId, telemetry]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      {/* =========================================================================
          VIEW MODE 1: SURVEILLANCE MATRIX OVERVIEW
          ========================================================================= */}
      {viewMode === 'matrix' && (
        <>
          {/* Simplified Page Header */}
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '16px',
              paddingBottom: '12px',
              borderBottom: '1px solid #1F1F23',
            }}
          >
            <div>
              <h1
                style={{
                  fontSize: '1.7rem',
                  fontWeight: 600,
                  color: 'var(--text-primary)',
                  letterSpacing: '-0.02em',
                }}
              >
                CCTV Live Tracking
              </h1>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '10px',
                  marginTop: '4px',
                  fontSize: '0.82rem',
                  color: 'var(--text-secondary)',
                  flexWrap: 'wrap',
                }}
              >
                <span>Multi-camera RTSP &amp; IP feed monitoring</span>
                <span style={{ color: '#3F3F46' }}>·</span>
                <span className="font-mono" style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>
                  Node AP-South-1
                </span>
                <span style={{ color: '#3F3F46' }}>·</span>
                <span
                  className="font-mono"
                  style={{
                    fontSize: '0.76rem',
                    color: aggregateCluster.activeCameras >= 2 ? 'var(--accent-amber)' : 'var(--text-secondary)',
                  }}
                >
                  {aggregateCluster.activeCameras}/2 concurrent streams active
                </span>
                <button
                  type="button"
                  onClick={() => setShowRateLimitPanel((v) => !v)}
                  style={{
                    background: 'none',
                    border: 'none',
                    padding: 0,
                    color: showRateLimitPanel ? 'var(--accent-cyan)' : 'var(--text-muted)',
                    fontSize: '0.76rem',
                    cursor: 'pointer',
                    textDecoration: 'underline',
                  }}
                >
                  {showRateLimitPanel ? 'Hide limit settings' : 'Stream limits'}
                </button>
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
              {/* Cohesive Grid Layout Selector */}
              <div
                role="group"
                aria-label="Camera grid layout"
                style={{
                  display: 'inline-flex',
                  backgroundColor: '#000000',
                  border: '1px solid #1F1F23',
                  borderRadius: '6px',
                  padding: '2px',
                }}
              >
                {[
                  { id: '1x1', label: '1×1' },
                  { id: '2x2', label: '2×2' },
                  { id: '3x3', label: '3×3' },
                ].map((opt) => {
                  const active = gridMode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setGridMode(opt.id)}
                      className="font-mono"
                      style={{
                        padding: '5px 11px',
                        fontSize: '0.76rem',
                        fontWeight: active ? 600 : 400,
                        borderRadius: '4px',
                        border: 'none',
                        cursor: 'pointer',
                        backgroundColor: active ? '#0A0A0C' : 'transparent',
                        color: active ? 'var(--accent-cyan)' : 'var(--text-secondary)',
                      }}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>

              {/* Primary CTA */}
              <button
                type="button"
                onClick={() => {
                  if (!isAuthenticated) {
                    onRequireAuth?.('Please log in or create an account to add a new CCTV camera feed.', 'cctv');
                    return;
                  }
                  setShowAddModal(true);
                }}
                className="btn btn-cyan"
                style={{ padding: '8px 14px', fontSize: '0.84rem' }}
              >
                + Add Camera Feed
              </button>
            </div>
          </div>

          {/* Contextual Stream Limit Controls (shown when toggled or at limit) */}
          {(showRateLimitPanel || aggregateCluster.activeCameras >= 2) && (
            <RateLimitToggle
              ruleId="live_streaming"
              compact={true}
              customNotice={
                aggregateCluster.activeCameras >= 2
                  ? `Concurrent stream cap reached (${aggregateCluster.activeCameras}/2 active). Stop a feed or toggle limit for testing.`
                  : 'Free-tier concurrency limit: max 2 simultaneous live streams.'
              }
            />
          )}

          {/* Action Error Alert */}
          {actionError && (
            <div
              style={{
                padding: '10px 14px',
                backgroundColor: 'rgba(244, 63, 94, 0.08)',
                border: '1px solid rgba(244, 63, 94, 0.3)',
                borderRadius: '6px',
                color: 'var(--accent-rose)',
                fontSize: '0.82rem',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '10px',
              }}
            >
              <span>{actionError}</span>
              <button
                type="button"
                onClick={() => setActionError(null)}
                style={{ background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', fontSize: '0.78rem' }}
              >
                Dismiss
              </button>
            </div>
          )}

          {/* Responsive CCTV Camera Grid */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns:
                gridMode === '1x1'
                  ? 'minmax(0, 1fr)'
                  : gridMode === '3x3'
                    ? 'repeat(3, minmax(0, 1fr))'
                    : 'repeat(2, minmax(0, 1fr))',
              gap: '14px',
            }}
          >
            {cameras.map((cam, idx) => {
              const camStatus = cameraStatuses[cam.id];
              const isSelected = cam.id === activeCamId;
              const isStartingThis = startingCamId === cam.id || (isSelected && streamLoading);
              const backendStatus = camStatus?.status || (isSelected ? streamStatus : 'OFFLINE');
              const hasUrl = Boolean(cam.url && cam.url.trim());
              const hasImgError = Boolean(imgErrorMap[cam.id]);

              const rawTracks = isSelected
                ? telemetry.activeTracksCount
                : (camStatus?.active_tracks_count ?? 0);
              const rawFps = isSelected
                ? telemetry.fps
                : (camStatus?.fps ?? 0);
              const rawRes =
                (isSelected ? telemetry.resolution : null) ||
                camStatus?.resolution ||
                cam.resolution ||
                '--';

              // Map cleanly to the 7 camera states without contradictory labels
              let stateKey = 'standby';
              let stateLabel = 'Standby';
              let stateColor = '#A1A1AA';
              let isStreamActive = false;

              if (isStartingThis || backendStatus === 'CONNECTING') {
                stateKey = 'connecting';
                stateLabel = 'Connecting';
                stateColor = '#F59E0B';
              } else if (backendStatus === 'ERROR' || camStatus?.last_error || (isSelected && streamError)) {
                stateKey = 'error';
                stateLabel = 'Error';
                stateColor = '#F43F5E';
              } else if (backendStatus === 'RECONNECTING' || (backendStatus === 'ONLINE' && hasImgError)) {
                stateKey = 'connection_lost';
                stateLabel = 'Connection lost';
                stateColor = '#F59E0B';
              } else if (backendStatus === 'ONLINE' || (isSelected && isStreaming)) {
                isStreamActive = true;
                if (rawTracks > 0) {
                  stateKey = 'motion';
                  stateLabel = 'Motion detected';
                  stateColor = '#00DDF5';
                } else {
                  stateKey = 'live';
                  stateLabel = 'Live';
                  stateColor = '#10B981';
                }
              } else if (!hasUrl) {
                stateKey = 'disconnected';
                stateLabel = 'Disconnected';
                stateColor = '#71717A';
              }

              const isCompactGrid = gridMode === '3x3';
              const isMenuOpen = openMenuCamId === cam.id;

              return (
                <div
                  key={cam.id}
                  style={{
                    backgroundColor: '#000000',
                    border: isSelected ? '1px solid #00DDF5' : '1px solid #1F1F23',
                    borderRadius: '8px',
                    overflow: 'hidden',
                    display: 'flex',
                    flexDirection: 'column',
                    minWidth: 0,
                    position: 'relative',
                  }}
                >
                  {/* Camera Header */}
                  <div
                    style={{
                      padding: isCompactGrid ? '8px 10px' : '10px 14px',
                      backgroundColor: '#000000',
                      borderBottom: '1px solid #1F1F23',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '8px',
                      minWidth: 0,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0, flex: 1 }}>
                      <span
                        style={{
                          width: '7px',
                          height: '7px',
                          borderRadius: '50%',
                          backgroundColor: stateColor,
                          flexShrink: 0,
                        }}
                      />
                      <span
                        title={cam.name || `Camera ${idx + 1}`}
                        style={{
                          fontSize: isCompactGrid ? '0.82rem' : '0.88rem',
                          fontWeight: 600,
                          color: 'var(--text-primary)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {cam.name || `Camera ${idx + 1}`}
                      </span>
                      <span
                        className="font-mono"
                        style={{
                          fontSize: '0.72rem',
                          color: stateColor,
                          whiteSpace: 'nowrap',
                          flexShrink: 0,
                        }}
                      >
                        {stateLabel}
                      </span>
                    </div>

                    {/* Secondary Actions */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0, position: 'relative' }}>
                      <button
                        type="button"
                        onClick={() => handleDrilldown(cam.id)}
                        className="btn btn-secondary btn-sm"
                        style={{ padding: '3px 9px', fontSize: '0.74rem' }}
                      >
                        Inspect
                      </button>

                      <button
                        type="button"
                        aria-label={`More actions for ${cam.name}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          setOpenMenuCamId(isMenuOpen ? null : cam.id);
                        }}
                        className="btn btn-secondary btn-sm"
                        style={{ padding: '3px 8px', fontSize: '0.74rem' }}
                      >
                        ···
                      </button>

                      {isMenuOpen && (
                        <div
                          onClick={(e) => e.stopPropagation()}
                          style={{
                            position: 'absolute',
                            top: '100%',
                            right: 0,
                            marginTop: '4px',
                            minWidth: '150px',
                            backgroundColor: '#0A0A0C',
                            border: '1px solid #3F3F46',
                            borderRadius: '6px',
                            padding: '4px',
                            zIndex: 30,
                            display: 'flex',
                            flexDirection: 'column',
                            gap: '2px',
                          }}
                        >
                          {!isStreamActive ? (
                            <button
                              type="button"
                              disabled={!hasUrl || isStartingThis}
                              onClick={() => {
                                setOpenMenuCamId(null);
                                handleStartCameraById(cam);
                              }}
                              style={{
                                textAlign: 'left',
                                padding: '6px 10px',
                                borderRadius: '4px',
                                border: 'none',
                                background: 'transparent',
                                color: hasUrl ? 'var(--text-primary)' : 'var(--text-muted)',
                                fontSize: '0.78rem',
                                cursor: hasUrl ? 'pointer' : 'not-allowed',
                              }}
                            >
                              Start Feed
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={isStartingThis}
                              onClick={() => {
                                setOpenMenuCamId(null);
                                handleStopCameraById(cam.id);
                              }}
                              style={{
                                textAlign: 'left',
                                padding: '6px 10px',
                                borderRadius: '4px',
                                border: 'none',
                                background: 'transparent',
                                color: 'var(--text-primary)',
                                fontSize: '0.78rem',
                                cursor: 'pointer',
                              }}
                            >
                              Stop Feed
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => {
                              setOpenMenuCamId(null);
                              handleDrilldown(cam.id);
                            }}
                            style={{
                              textAlign: 'left',
                              padding: '6px 10px',
                              borderRadius: '4px',
                              border: 'none',
                              background: 'transparent',
                              color: 'var(--text-primary)',
                              fontSize: '0.78rem',
                              cursor: 'pointer',
                            }}
                          >
                            Open Inspector
                          </button>
                          {cameras.length > 1 && (
                            <button
                              type="button"
                              onClick={() => {
                                setOpenMenuCamId(null);
                                setRemoveTarget(cam);
                              }}
                              style={{
                                textAlign: 'left',
                                padding: '6px 10px',
                                borderRadius: '4px',
                                border: 'none',
                                background: 'transparent',
                                color: 'var(--accent-rose)',
                                fontSize: '0.78rem',
                                cursor: 'pointer',
                              }}
                            >
                              Remove Camera
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Black Video Viewport */}
                  <div
                    onClick={() => {
                      if (openMenuCamId) {
                        setOpenMenuCamId(null);
                      } else {
                        handleDrilldown(cam.id);
                      }
                    }}
                    style={{
                      position: 'relative',
                      backgroundColor: '#000000',
                      aspectRatio: '16/9',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      cursor: 'pointer',
                      overflow: 'hidden',
                    }}
                  >
                    {isStreamActive && !hasImgError ? (
                      <img
                        src={getCctvStreamUrl(cam.id)}
                        alt={cam.name}
                        style={{
                          width: '100%',
                          height: '100%',
                          objectFit: 'contain',
                          display: 'block',
                        }}
                        onError={() => {
                          setImgErrorMap((prev) => ({ ...prev, [cam.id]: true }));
                        }}
                      />
                    ) : (
                      <div
                        style={{
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'center',
                          justifyContent: 'center',
                          padding: '16px',
                          textAlign: 'center',
                          gap: '10px',
                        }}
                      >
                        <div style={{ fontSize: '0.84rem', fontWeight: 500, color: 'var(--text-secondary)' }}>
                          {stateKey === 'connecting' && 'Connecting to stream...'}
                          {stateKey === 'standby' && 'Stream in standby'}
                          {stateKey === 'disconnected' && 'No stream URL configured'}
                          {stateKey === 'connection_lost' && 'Connection lost'}
                          {stateKey === 'error' && (camStatus?.last_error || streamError || 'Stream error')}
                        </div>
                        {hasUrl && stateKey !== 'connecting' && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleStartCameraById(cam);
                            }}
                            disabled={isStartingThis}
                            className="btn btn-secondary btn-sm"
                            style={{ fontSize: '0.76rem', padding: '5px 12px' }}
                          >
                            {stateKey === 'connection_lost' || stateKey === 'error' ? 'Retry Feed' : 'Start Feed'}
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Camera Footer: Prioritizes Resolution, FPS, Objects Detected */}
                  <div
                    style={{
                      padding: isCompactGrid ? '7px 10px' : '8px 14px',
                      backgroundColor: '#000000',
                      borderTop: '1px solid #1F1F23',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '8px',
                      fontSize: '0.76rem',
                      color: 'var(--text-secondary)',
                      minWidth: 0,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '12px', overflow: 'hidden', whiteSpace: 'nowrap' }}>
                      <span className="font-mono" style={{ color: 'var(--text-primary)' }}>
                        {rawRes}
                      </span>
                      <span className="font-mono">
                        {isStreamActive ? `${Number(rawFps || 0).toFixed(1)} FPS` : '-- FPS'}
                      </span>
                    </div>
                    <span
                      className="font-mono"
                      style={{
                        color: isStreamActive && rawTracks > 0 ? 'var(--accent-cyan)' : 'var(--text-muted)',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {isStreamActive ? `${rawTracks} detected` : '-- detected'}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Restrained Cluster Status Bar */}
          <div
            style={{
              backgroundColor: '#000000',
              border: '1px solid #1F1F23',
              borderRadius: '8px',
              padding: '12px 18px',
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '16px',
            }}
          >
            <div style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
              Cluster <span className="font-mono" style={{ color: 'var(--text-primary)' }}>AP-South-1</span> · RTSP/MJPEG Inference Pipeline
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '20px', flexWrap: 'wrap', fontSize: '0.78rem' }}>
              <span style={{ color: 'var(--text-muted)' }}>
                Active streams: <span className="font-mono" style={{ color: 'var(--text-primary)' }}>{aggregateCluster.activeCameras}/2</span>
              </span>
              <span style={{ color: 'var(--text-muted)' }}>
                Objects detected: <span className="font-mono" style={{ color: 'var(--text-primary)' }}>{aggregateCluster.activeCameras > 0 ? aggregateCluster.totalTracks : '--'}</span>
              </span>
              <span style={{ color: 'var(--text-muted)' }}>
                Avg latency: <span className="font-mono" style={{ color: 'var(--text-primary)' }}>{aggregateCluster.avgLatency}</span>
              </span>
              <span style={{ color: 'var(--text-muted)' }}>
                Bandwidth: <span className="font-mono" style={{ color: 'var(--text-primary)' }}>{aggregateCluster.bandwidth}</span>
              </span>
            </div>
          </div>
        </>
      )}

      {/* =========================================================================
          VIEW MODE 2: SINGLE CAMERA FOCUSED INSPECTION & REGISTRY
          ========================================================================= */}
      {viewMode === 'focus' && (
        <>
          {/* Focused Page Header */}
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '16px',
              paddingBottom: '12px',
              borderBottom: '1px solid #1F1F23',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '14px', minWidth: 0 }}>
              <button
                type="button"
                onClick={() => setViewMode('matrix')}
                className="btn btn-secondary btn-sm"
                style={{ padding: '6px 12px', fontSize: '0.8rem', whiteSpace: 'nowrap' }}
                title="Return to Camera Matrix"
              >
                &larr; Back
              </button>

              <div style={{ borderLeft: '1px solid #1F1F23', paddingLeft: '14px', minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                  <h1
                    style={{
                      fontSize: '1.4rem',
                      fontWeight: 600,
                      color: 'var(--text-primary)',
                      letterSpacing: '-0.02em',
                    }}
                  >
                    {camName}
                  </h1>
                  {streamStatus === 'ONLINE' && (
                    <span className="badge badge-emerald">● Live</span>
                  )}
                  {streamStatus === 'RECONNECTING' && (
                    <span className="badge badge-amber">Reconnecting</span>
                  )}
                  {streamStatus === 'OFFLINE' && (
                    <span
                      className="badge"
                      style={{
                        backgroundColor: '#0A0A0C',
                        color: 'var(--text-muted)',
                        border: '1px solid #1F1F23',
                      }}
                    >
                      Standby
                    </span>
                  )}
                </div>
                <p
                  className="font-mono"
                  style={{
                    color: 'var(--text-muted)',
                    fontSize: '0.75rem',
                    marginTop: '2px',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {activeCamId} · {streamUrl || 'No source configured'}
                </p>
              </div>
            </div>

            {/* Action Buttons */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'nowrap', flexShrink: 0 }}>
              {isStreaming && (
                <>
                  <button
                    type="button"
                    onClick={handleSnapshot}
                    className="btn btn-secondary btn-sm"
                    style={{ padding: '7px 12px', fontSize: '0.8rem' }}
                    title="Capture annotated snapshot (PNG)"
                  >
                    Snapshot
                  </button>
                  <button
                    type="button"
                    onClick={handleExportSession}
                    className="btn btn-secondary btn-sm"
                    style={{ padding: '7px 12px', fontSize: '0.8rem' }}
                    title="Export tracking session (JSON)"
                  >
                    Export JSON
                  </button>
                </>
              )}

              {!isStreaming ? (
                <button
                  type="button"
                  onClick={handleStartStream}
                  disabled={streamLoading}
                  className="btn btn-cyan btn-sm"
                  style={{ padding: '7px 14px', fontSize: '0.82rem' }}
                >
                  {streamLoading ? 'Starting...' : 'Start Tracking'}
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handleStopStream}
                  disabled={streamLoading}
                  className="btn btn-secondary btn-sm"
                  style={{
                    padding: '7px 14px',
                    fontSize: '0.82rem',
                    color: 'var(--accent-rose)',
                    borderColor: 'rgba(244, 63, 94, 0.35)',
                  }}
                >
                  {streamLoading ? 'Stopping...' : 'Stop Tracking'}
                </button>
              )}

              {cameras.length > 1 && (
                <button
                  type="button"
                  onClick={() => setRemoveTarget(activeCamera)}
                  className="btn btn-secondary btn-sm"
                  style={{
                    padding: '7px 10px',
                    fontSize: '0.78rem',
                    color: 'var(--text-muted)',
                  }}
                  title="Remove this camera feed"
                >
                  Remove
                </button>
              )}
            </div>
          </div>

          {/* Camera Switcher Strip */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              overflowX: 'auto',
              paddingBottom: '2px',
            }}
          >
            {cameras.map((c, idx) => {
              const isActive = c.id === activeCamId;
              const isCamOnline =
                (c.id === activeCamId && isStreaming) ||
                cameraStatuses[c.id]?.status === 'ONLINE';
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => setActiveCamId(c.id)}
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '7px',
                    padding: '6px 12px',
                    borderRadius: '6px',
                    fontSize: '0.78rem',
                    fontWeight: isActive ? 600 : 400,
                    border: isActive ? '1px solid var(--border-cyan)' : '1px solid #1F1F23',
                    backgroundColor: isActive ? 'var(--accent-cyan-bg)' : '#000000',
                    color: isActive ? 'var(--accent-cyan)' : 'var(--text-secondary)',
                    cursor: 'pointer',
                    whiteSpace: 'nowrap',
                    transition: 'all 0.15s ease',
                  }}
                >
                  <span>{c.name || `Camera ${idx + 1}`}</span>
                  {isCamOnline && (
                    <span
                      style={{
                        width: '6px',
                        height: '6px',
                        borderRadius: '50%',
                        backgroundColor: 'var(--accent-emerald)',
                      }}
                    />
                  )}
                </button>
              );
            })}
          </div>

          {/* Main 2-Column Workspace: Video Player (Left) + Source & Live Tracks (Right) */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'minmax(0, 1.75fr) minmax(320px, 1fr)',
              gap: '16px',
              alignItems: 'start',
            }}
          >
            {/* LEFT COLUMN: Video Player + Docked Telemetry Bar */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <div
                ref={playerContainerRef}
                style={{
                  position: 'relative',
                  width: '100%',
                  backgroundColor: '#000000',
                  borderRadius: '8px',
                  overflow: 'hidden',
                  minHeight: '460px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  border: '1px solid #1F1F23',
                }}
              >
                {isStreaming ? (
                  <>
                    {/* Live MJPEG Stream Image */}
                    <img
                      ref={streamImgRef}
                      src={getCctvStreamUrl(activeCamId)}
                      alt="Live CCTV Feed"
                      style={{
                        width: '100%',
                        height: '100%',
                        objectFit: 'contain',
                        display: 'block',
                      }}
                      onError={(e) => {
                        console.warn('CCTV image stream error', e);
                        setStreamStatus('RECONNECTING');
                      }}
                      onLoad={() => {
                        if (streamStatus !== 'ONLINE') setStreamStatus('ONLINE');
                      }}
                    />

                    {/* Reconnecting Overlay */}
                    {streamStatus === 'RECONNECTING' && (
                      <div
                        style={{
                          position: 'absolute',
                          inset: 0,
                          backgroundColor: 'rgba(9, 9, 11, 0.88)',
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'center',
                          justifyContent: 'center',
                          padding: '24px',
                          textAlign: 'center',
                          gap: '12px',
                          zIndex: 20,
                        }}
                      >
                        <div>
                          <h4 style={{ color: 'var(--accent-amber)', fontWeight: 600, fontSize: '1rem' }}>
                            Unable to Reach Camera Stream
                          </h4>
                          <p style={{ color: 'var(--text-secondary)', fontSize: '0.82rem', maxWidth: '440px', marginTop: '6px' }}>
                            {streamError || `Connection to "${streamUrl}" failed. The camera or RTSP source is unreachable.`}
                          </p>
                        </div>
                        <div style={{ display: 'flex', gap: '8px', marginTop: '6px' }}>
                          <button type="button" onClick={handleStopStream} className="btn btn-secondary btn-sm">
                            Stop Stream
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              if (!isAuthenticated) {
                                onRequireAuth?.('Please log in or create an account to start CCTV streaming and monitoring.', 'cctv');
                                return;
                              }
                              await handleStopStream();
                              setStreamUrl('sample');
                              setCamName('CCTV Simulation (Subclip)');
                              setTimeout(() => {
                                startCctvStreamApi({
                                  camera_id: activeCamId,
                                  name: 'CCTV Simulation (Subclip)',
                                  stream_url: 'sample',
                                  confidence_threshold: confidence,
                                })
                                  .then(() => {
                                    setIsStreaming(true);
                                    setStreamStatus('ONLINE');
                                    setTimeout(pollStatus, 500);
                                  })
                                  .catch(() => {});
                              }, 300);
                            }}
                            className="btn btn-cyan btn-sm"
                          >
                            Switch to Sample Feed
                          </button>
                        </div>
                      </div>
                    )}

                    {/* Top-Right Fullscreen Control (no overlapping top-left HUD) */}
                    <button
                      type="button"
                      onClick={toggleFullscreen}
                      style={{
                        position: 'absolute',
                        top: '10px',
                        right: '10px',
                        backgroundColor: 'rgba(9, 9, 11, 0.78)',
                        border: '1px solid #1F1F23',
                        color: 'var(--text-primary)',
                        padding: '5px 10px',
                        borderRadius: '5px',
                        cursor: 'pointer',
                        fontSize: '0.74rem',
                        fontWeight: 500,
                      }}
                      title="Toggle Fullscreen"
                    >
                      {isFullscreen ? 'Exit Fullscreen' : 'Fullscreen'}
                    </button>
                  </>
                ) : (
                  /* Offline Standby Screen */
                  <div
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      justifyContent: 'center',
                      padding: '40px',
                      textAlign: 'center',
                      gap: '12px',
                    }}
                  >
                    <div>
                      <h3 style={{ fontSize: '1.05rem', fontWeight: 600, color: 'var(--text-primary)' }}>
                        Stream in Standby
                      </h3>
                      <p
                        style={{
                          color: 'var(--text-secondary)',
                          fontSize: '0.84rem',
                          maxWidth: '400px',
                          marginTop: '4px',
                          lineHeight: 1.5,
                        }}
                      >
                        Verify the stream URL on the right and start tracking to run YOLOv8 detection and DeepSORT ID association.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={handleStartStream}
                      disabled={streamLoading}
                      className="btn btn-cyan btn-sm"
                      style={{ marginTop: '4px' }}
                    >
                      {streamLoading ? 'Starting...' : 'Start Tracking'}
                    </button>
                  </div>
                )}
              </div>

              {/* Single Docked Telemetry Strip (replaces duplicate HUD + 4-card KPI row) */}
              <div
                style={{
                  backgroundColor: '#000000',
                  border: '1px solid #1F1F23',
                  borderRadius: '8px',
                  padding: '10px 16px',
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '16px',
                  fontSize: '0.78rem',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '20px', flexWrap: 'wrap' }}>
                  <span style={{ color: 'var(--text-muted)' }}>
                    Stream FPS:{' '}
                    <span className="font-mono" style={{ color: 'var(--text-primary)', fontWeight: 600 }}>
                      {isStreaming && telemetry.fps > 0 ? telemetry.fps.toFixed(1) : '--'}
                    </span>
                  </span>
                  <span style={{ color: 'var(--text-muted)' }}>
                    Inference:{' '}
                    <span className="font-mono" style={{ color: 'var(--text-primary)', fontWeight: 600 }}>
                      {isStreaming && telemetry.avgInferenceMs > 0 ? `${telemetry.avgInferenceMs.toFixed(0)} ms` : '--'}
                    </span>
                  </span>
                  <span style={{ color: 'var(--text-muted)' }}>
                    In View:{' '}
                    <span className="font-mono" style={{ color: 'var(--accent-cyan)', fontWeight: 600 }}>
                      {telemetry.activeTracksCount}
                    </span>
                  </span>
                  <span style={{ color: 'var(--text-muted)' }}>
                    Unique IDs:{' '}
                    <span className="font-mono" style={{ color: 'var(--text-primary)', fontWeight: 600 }}>
                      {telemetry.totalUniqueTracked}
                    </span>
                  </span>
                </div>
                {telemetry.resolution && (
                  <span className="font-mono" style={{ color: 'var(--text-muted)', fontSize: '0.74rem' }}>
                    {telemetry.resolution}
                  </span>
                )}
              </div>
            </div>

            {/* RIGHT COLUMN: Stream Configuration + Live Objects Summary */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              {/* Camera Configuration Card */}
              <div
                style={{
                  backgroundColor: '#000000',
                  border: '1px solid #1F1F23',
                  borderRadius: '8px',
                  padding: '16px 18px',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    borderBottom: '1px solid #1F1F23',
                    paddingBottom: '10px',
                    marginBottom: '14px',
                  }}
                >
                  <span style={{ fontWeight: 600, fontSize: '0.92rem', color: 'var(--text-primary)' }}>
                    Stream Source
                  </span>
                  <span className="font-mono" style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                    {isStreaming ? 'Locked while live' : 'Editable'}
                  </span>
                </div>

                {isStreaming ? (
                  /* Clean Read-Only Metadata While Streaming */
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', fontSize: '0.82rem' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px' }}>
                      <span style={{ color: 'var(--text-muted)' }}>Camera</span>
                      <span style={{ color: 'var(--text-primary)', fontWeight: 500, textAlign: 'right' }}>
                        {camName}
                      </span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px' }}>
                      <span style={{ color: 'var(--text-muted)' }}>Source</span>
                      <span
                        className="font-mono"
                        style={{
                          color: 'var(--text-secondary)',
                          fontSize: '0.76rem',
                          textAlign: 'right',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                          maxWidth: '210px',
                        }}
                        title={streamUrl}
                      >
                        {streamUrl}
                      </span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px' }}>
                      <span style={{ color: 'var(--text-muted)' }}>Confidence</span>
                      <span className="font-mono" style={{ color: 'var(--accent-cyan)', fontWeight: 600 }}>
                        {(confidence * 100).toFixed(0)}%
                      </span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px' }}>
                      <span style={{ color: 'var(--text-muted)' }}>Execution</span>
                      <span className="font-mono" style={{ color: 'var(--text-secondary)', fontSize: '0.76rem' }}>
                        {systemHealth?.cuda_available ? `CUDA (${systemHealth.device_name || 'GPU'})` : 'CPU'}
                      </span>
                    </div>
                    <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)', paddingTop: '4px', borderTop: '1px solid #1F1F23' }}>
                      Stop tracking to modify stream URL or confidence threshold.
                    </div>
                  </div>
                ) : (
                  /* Editable Form While Offline */
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                    <div>
                      <label style={{ display: 'block', fontSize: '0.76rem', color: 'var(--text-secondary)', marginBottom: '5px' }}>
                        Camera Name
                      </label>
                      <input
                        type="text"
                        value={camName}
                        onChange={(e) => setCamName(e.target.value)}
                        placeholder="e.g. Main Entrance Gate"
                        style={{
                          width: '100%',
                          backgroundColor: '#000000',
                          border: '1px solid #1F1F23',
                          color: 'var(--text-primary)',
                          borderRadius: '6px',
                          padding: '8px 10px',
                          fontSize: '0.82rem',
                          outline: 'none',
                        }}
                      />
                    </div>

                    <div>
                      <label style={{ display: 'block', fontSize: '0.76rem', color: 'var(--text-secondary)', marginBottom: '5px' }}>
                        Stream URL
                      </label>
                      <input
                        type="text"
                        value={streamUrl}
                        onChange={(e) => setStreamUrl(e.target.value)}
                        placeholder="rtsp://user:pass@ip:554/stream or sample"
                        className="font-mono"
                        style={{
                          width: '100%',
                          backgroundColor: '#000000',
                          border: '1px solid #1F1F23',
                          color: 'var(--text-primary)',
                          borderRadius: '6px',
                          padding: '8px 10px',
                          fontSize: '0.78rem',
                          outline: 'none',
                        }}
                      />
                      <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '4px', display: 'block' }}>
                        RTSP over TCP, IP webcam URL, or <code>sample</code>.
                      </span>
                    </div>

                    {/* Quick Presets */}
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                      <button
                        type="button"
                        onClick={() => {
                          setStreamUrl('sample');
                          setCamName('CCTV Simulation (Subclip)');
                        }}
                        className="btn btn-secondary btn-sm"
                        style={{ fontSize: '0.74rem', padding: '4px 10px' }}
                      >
                        Sample Video
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setStreamUrl('http://192.168.1.37:8080/video');
                          setCamName('Phone IP Camera');
                        }}
                        className="btn btn-secondary btn-sm"
                        style={{ fontSize: '0.74rem', padding: '4px 10px' }}
                      >
                        Phone IP Cam
                      </button>
                    </div>

                    {/* Confidence Threshold */}
                    <div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.76rem', marginBottom: '5px' }}>
                        <span style={{ color: 'var(--text-secondary)' }}>Confidence Threshold</span>
                        <span className="font-mono" style={{ color: 'var(--accent-cyan)', fontWeight: 600 }}>
                          {(confidence * 100).toFixed(0)}%
                        </span>
                      </div>
                      <input
                        type="range"
                        min="0.25"
                        max="0.85"
                        step="0.05"
                        value={confidence}
                        onChange={(e) => setConfidence(parseFloat(e.target.value))}
                        className="studio-slider"
                        style={{ width: '100%' }}
                      />
                    </div>

                    {/* Test Connection Probe */}
                    <button
                      type="button"
                      onClick={handleTestConnection}
                      disabled={isTesting}
                      className="btn btn-secondary btn-sm"
                      style={{ width: '100%', padding: '8px 12px', fontSize: '0.8rem' }}
                    >
                      {isTesting ? 'Probing Stream...' : 'Test Connection'}
                    </button>

                    {testResult && (
                      <div
                        className="font-mono"
                        style={{
                          padding: '8px 12px',
                          borderRadius: '6px',
                          backgroundColor: 'var(--accent-emerald-bg)',
                          border: '1px solid rgba(16, 185, 129, 0.3)',
                          fontSize: '0.74rem',
                          color: 'var(--accent-emerald)',
                        }}
                      >
                        Reachable · {testResult.width}x{testResult.height} @ {testResult.fps?.toFixed(1) || 25.0} FPS
                      </div>
                    )}

                    {testError && (
                      <div
                        className="font-mono"
                        style={{
                          padding: '8px 12px',
                          borderRadius: '6px',
                          backgroundColor: 'var(--accent-rose-bg)',
                          border: '1px solid rgba(244, 63, 94, 0.3)',
                          fontSize: '0.74rem',
                          color: 'var(--accent-rose)',
                        }}
                      >
                        {testError}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Live In-View Objects Card (replaces static Surveillance Engine Architecture filler) */}
              <div
                style={{
                  backgroundColor: '#000000',
                  border: '1px solid #1F1F23',
                  borderRadius: '8px',
                  padding: '16px 18px',
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    borderBottom: '1px solid #1F1F23',
                    paddingBottom: '10px',
                    marginBottom: '10px',
                  }}
                >
                  <span style={{ fontWeight: 600, fontSize: '0.92rem', color: 'var(--text-primary)' }}>
                    Active in View
                  </span>
                  <span className="font-mono" style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                    {trackRegistry.filter((t) => t.status === 'ACTIVE').length} active
                  </span>
                </div>

                {trackRegistry.filter((t) => t.status === 'ACTIVE').length > 0 ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', maxHeight: '220px', overflowY: 'auto' }}>
                    {trackRegistry
                      .filter((t) => t.status === 'ACTIVE')
                      .slice(0, 8)
                      .map((item) => {
                        const color = getTrackColor(item.track_id);
                        const isSelected = selectedTrackId === item.track_id;
                        return (
                          <button
                            key={item.track_id}
                            type="button"
                            onClick={() => setSelectedTrackId(item.track_id)}
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              padding: '7px 10px',
                              borderRadius: '6px',
                              border: isSelected ? '1px solid var(--border-cyan)' : '1px solid #1F1F23',
                              backgroundColor: isSelected ? 'var(--accent-cyan-bg)' : '#000000',
                              cursor: 'pointer',
                              width: '100%',
                              textAlign: 'left',
                            }}
                          >
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                              <span
                                style={{
                                  width: '8px',
                                  height: '8px',
                                  borderRadius: '50%',
                                  backgroundColor: color,
                                  flexShrink: 0,
                                }}
                              />
                              <span className="font-mono" style={{ fontSize: '0.78rem', fontWeight: 600, color: 'var(--text-primary)' }}>
                                #{item.track_id}
                              </span>
                              <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', textTransform: 'capitalize' }}>
                                {(item.class_name || 'object').toLowerCase()}
                              </span>
                            </div>
                            <span className="font-mono" style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>
                              {(item.confidence * 100).toFixed(0)}%
                            </span>
                          </button>
                        );
                      })}
                  </div>
                ) : (
                  <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)', padding: '10px 0' }}>
                    {isStreaming ? 'No active objects in the current frame.' : 'Start tracking to inspect live object IDs.'}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* =========================================================================
              BOTTOM SECTION: Tracked Objects Registry Table
              ========================================================================= */}
          <div
            style={{
              backgroundColor: '#000000',
              border: '1px solid #1F1F23',
              borderRadius: '8px',
              overflow: 'hidden',
            }}
          >
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '12px',
                padding: '14px 18px',
                borderBottom: '1px solid #1F1F23',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                <h2 style={{ fontSize: '1.05rem', fontWeight: 600, color: 'var(--text-primary)' }}>
                  Tracked Objects Registry
                </h2>
                <span className="font-mono" style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>
                  {filteredRegistry.length} {filteredRegistry.length === 1 ? 'object' : 'objects'}
                </span>
              </div>

              {/* Table Filters */}
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '8px' }}>
                <input
                  type="text"
                  placeholder="Search ID or class..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  style={{
                    backgroundColor: '#000000',
                    border: '1px solid #1F1F23',
                    color: 'var(--text-primary)',
                    borderRadius: '6px',
                    padding: '6px 10px',
                    fontSize: '0.78rem',
                    outline: 'none',
                    width: '180px',
                  }}
                />

                <div style={{ display: 'flex', gap: '4px' }}>
                  {['ALL', 'ACTIVE', 'LOST'].map((st) => {
                    const active = filterStatus === st;
                    return (
                      <button
                        key={st}
                        type="button"
                        onClick={() => setFilterStatus(st)}
                        className="font-mono"
                        style={{
                          padding: '5px 10px',
                          borderRadius: '5px',
                          fontSize: '0.72rem',
                          border: active ? '1px solid var(--border-cyan)' : '1px solid #1F1F23',
                          backgroundColor: active ? 'var(--accent-cyan-bg)' : '#000000',
                          color: active ? 'var(--accent-cyan)' : 'var(--text-secondary)',
                          cursor: 'pointer',
                          fontWeight: active ? 600 : 400,
                        }}
                      >
                        {st}
                      </button>
                    );
                  })}
                </div>

                {availableClasses.length > 0 && (
                  <select
                    value={filterClass}
                    onChange={(e) => setFilterClass(e.target.value)}
                    style={{
                      backgroundColor: '#000000',
                      border: '1px solid #1F1F23',
                      color: 'var(--text-primary)',
                      fontSize: '0.76rem',
                      borderRadius: '6px',
                      padding: '6px 10px',
                      outline: 'none',
                      cursor: 'pointer',
                    }}
                  >
                    <option value="ALL">All Classes ({availableClasses.length})</option>
                    {availableClasses.map((cls) => (
                      <option key={cls} value={cls}>
                        {cls.toUpperCase()}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            </div>

            {/* Registry Data Table */}
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: '0.86rem' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid #1F1F23', backgroundColor: '#000000' }}>
                    <th style={{ padding: '10px 18px', color: 'var(--text-secondary)', fontSize: '0.78rem', fontWeight: 500 }}>Track ID</th>
                    <th style={{ padding: '10px 14px', color: 'var(--text-secondary)', fontSize: '0.78rem', fontWeight: 500 }}>Class</th>
                    <th style={{ padding: '10px 14px', color: 'var(--text-secondary)', fontSize: '0.78rem', fontWeight: 500 }}>Confidence</th>
                    <th style={{ padding: '10px 14px', color: 'var(--text-secondary)', fontSize: '0.78rem', fontWeight: 500 }}>Hits</th>
                    <th style={{ padding: '10px 18px', color: 'var(--text-secondary)', fontSize: '0.78rem', fontWeight: 500, textAlign: 'right' }}>Status</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredRegistry.length > 0 ? (
                    filteredRegistry.map((item) => {
                      const color = getTrackColor(item.track_id);
                      const isActive = item.status === 'ACTIVE';
                      const isHighlighted = selectedTrackId === item.track_id;
                      const hitsCount = item.hits || 1;

                      return (
                        <tr
                          key={item.track_id}
                          style={{
                            borderBottom: '1px solid #1F1F23',
                            backgroundColor: isHighlighted ? 'rgba(0, 221, 245, 0.06)' : '#000000',
                            transition: 'background-color 0.15s ease',
                            cursor: 'pointer',
                          }}
                          onClick={() => setSelectedTrackId(item.track_id)}
                          onMouseEnter={(e) => {
                            if (!isHighlighted) e.currentTarget.style.backgroundColor = '#0A0A0C';
                          }}
                          onMouseLeave={(e) => {
                            if (!isHighlighted) e.currentTarget.style.backgroundColor = '#000000';
                          }}
                        >
                          <td style={{ padding: '11px 18px' }}>
                            <span
                              className="font-mono"
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '6px',
                                padding: '2px 8px',
                                borderRadius: '4px',
                                backgroundColor: `${color}18`,
                                color: color,
                                border: `1px solid ${color}40`,
                                fontWeight: 600,
                                fontSize: '0.78rem',
                              }}
                            >
                              #{item.track_id}
                            </span>
                          </td>

                          <td style={{ padding: '11px 14px', fontWeight: 500, color: 'var(--text-primary)', textTransform: 'capitalize' }}>
                            {(item.class_name || 'unknown').toLowerCase()}
                          </td>

                          <td className="font-mono" style={{ padding: '11px 14px', color: 'var(--text-primary)', fontSize: '0.82rem' }}>
                            {(item.confidence * 100).toFixed(0)}%
                          </td>

                          <td className="font-mono" style={{ padding: '11px 14px', color: 'var(--text-secondary)', fontSize: '0.82rem' }}>
                            {hitsCount} {hitsCount === 1 ? 'frame' : 'frames'}
                          </td>

                          <td style={{ padding: '11px 18px', textAlign: 'right' }}>
                            {isActive ? (
                              <span className="badge badge-emerald">● Active</span>
                            ) : (
                              <span
                                className="badge"
                                style={{
                                  backgroundColor: '#0A0A0C',
                                  color: 'var(--text-muted)',
                                  border: '1px solid #1F1F23',
                                }}
                              >
                                Lost
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  ) : (
                    <tr>
                      <td colSpan="5" style={{ textAlign: 'center', padding: '28px 16px', color: 'var(--text-muted)', fontSize: '0.84rem' }}>
                        {isStreaming
                          ? 'No objects currently detected matching the filter.'
                          : 'No tracking data recorded yet. Start the camera feed to track objects.'}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {/* =========================================================================
          MODAL: ADD NEW CAMERA FEED
          ========================================================================= */}
      {showAddModal && (
        <div
          style={{
            position: 'fixed',
            inset: 0,
            backgroundColor: 'rgba(4, 5, 8, 0.8)',
            backdropFilter: 'blur(6px)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            zIndex: 1000,
            padding: '20px',
          }}
          onClick={() => setShowAddModal(false)}
        >
          <div
            className="glass-card glass-card-elevated"
            style={{
              maxWidth: '480px',
              width: '100%',
              padding: '24px',
              borderRadius: '14px',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
              <h3 style={{ fontSize: '1.05rem', fontWeight: 700, color: '#f1f5f9' }}>
                Add CCTV Camera Feed
              </h3>
              <button
                onClick={() => setShowAddModal(false)}
                className="btn btn-ghost btn-sm"
                style={{ padding: '4px 8px', color: '#94a3b8' }}
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleAddNewCameraSubmit} style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
              <div>
                <label style={{ display: 'block', fontSize: '0.78rem', color: '#94a3b8', marginBottom: '4px' }}>
                  Camera Name
                </label>
                <input
                  type="text"
                  placeholder="e.g. CAM-05 • EAST GATE"
                  value={newCamInput.name}
                  onChange={(e) => setNewCamInput({ ...newCamInput, name: e.target.value })}
                  style={{
                    width: '100%',
                    backgroundColor: '#000000',
                    border: '1px solid #1F1F23',
                    color: '#fff',
                    padding: '8px 12px',
                    borderRadius: '6px',
                    fontSize: '0.82rem',
                    outline: 'none',
                  }}
                />
              </div>

              <div>
                <label style={{ display: 'block', fontSize: '0.78rem', color: '#94a3b8', marginBottom: '4px' }}>
                  Stream URL (RTSP / IP Cam / Sample)
                </label>
                <input
                  type="text"
                  placeholder="rtsp://192.168.1.50:554/live or sample"
                  value={newCamInput.url}
                  onChange={(e) => setNewCamInput({ ...newCamInput, url: e.target.value })}
                  className="font-mono"
                  style={{
                    width: '100%',
                    backgroundColor: '#000000',
                    border: '1px solid #1F1F23',
                    color: '#fff',
                    padding: '8px 12px',
                    borderRadius: '6px',
                    fontSize: '0.8rem',
                    outline: 'none',
                  }}
                />
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '8px' }}>
                <button
                  type="button"
                  onClick={() => setShowAddModal(false)}
                  className="btn btn-secondary btn-sm"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn btn-primary btn-sm"
                  style={{ backgroundColor: '#0284c7' }}
                >
                  Add Camera
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <ConfirmModal
        isOpen={Boolean(removeTarget)}
        title="Remove Camera Feed"
        message={`Are you sure you want to remove "${removeTarget?.name || 'this camera feed'}" from your CCTV matrix? Any active stream for this camera will be stopped.`}
        confirmLabel="Remove Feed"
        isDanger={true}
        isLoading={isRemovingCam}
        onCancel={() => setRemoveTarget(null)}
        onConfirm={handleConfirmRemoveCamera}
      />
    </div>
  );
}
