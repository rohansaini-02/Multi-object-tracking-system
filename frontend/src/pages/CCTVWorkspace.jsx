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

export default function CCTVWorkspace() {
  // Navigation View State: 'matrix' (4-Camera Grid) vs 'focus' (Single Deep-Dive Inspector)
  const [viewMode, setViewMode] = useState('matrix');
  const [gridMode, setGridMode] = useState('2x2'); // '1x1' | '2x2' | '3x3'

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
  }, []);

  useEffect(() => {
    pollClusterStatus();
    clusterPollTimerRef.current = setInterval(pollClusterStatus, 3000);
    return () => {
      if (clusterPollTimerRef.current) clearInterval(clusterPollTimerRef.current);
    };
  }, [pollClusterStatus]);

  // Poll focused camera status continuously while streaming
  const pollStatus = useCallback(async () => {
    if (!activeCamId) return;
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
  }, [activeCamId]);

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
      document.exitFullscreen().catch(() => {});
      setIsFullscreen(false);
    }
  };

  // 8. Add New Camera
  const handleAddNewCameraSubmit = (e) => {
    e.preventDefault();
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
    if (!removeTarget || cameras.length <= 1) return;
    setIsRemovingCam(true);
    try {
      const isTargetOnline =
        cameraStatuses[removeTarget.id]?.status === 'ONLINE' ||
        (removeTarget.id === activeCamId && isStreaming);
      if (isTargetOnline) {
        await stopCctvStreamApi(removeTarget.id).catch(() => {});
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

  // Calculate aggregate cluster metrics
  const aggregateCluster = useMemo(() => {
    let totalTracks = 0;
    let activeCameras = 0;
    Object.values(cameraStatuses).forEach((stat) => {
      if (stat.status === 'ONLINE') {
        activeCameras += 1;
        totalTracks += (stat.active_tracks_count || 0);
      }
    });
    if (isStreaming && !cameraStatuses[activeCamId]) {
      totalTracks += (telemetry.activeTracksCount || 0);
      activeCameras = Math.max(1, activeCameras);
    }
    return {
      activeCameras,
      totalTracks: Math.max(totalTracks, telemetry.activeTracksCount || 0),
      avgLatency: telemetry.avgInferenceMs > 0 ? `${telemetry.avgInferenceMs.toFixed(1)} ms` : '21.4 ms',
      bandwidth: (activeCameras > 0 ? (activeCameras * 1.8 + 0.52).toFixed(2) : '5.92') + ' Mb/s',
    };
  }, [cameraStatuses, isStreaming, activeCamId, telemetry]);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      {/* =========================================================================
          VIEW MODE 1: SURVEILLANCE MATRIX OVERVIEW (Image 1)
          ========================================================================= */}
      {viewMode === 'matrix' && (
        <>
          {/* Top Surveillance Matrix Toolbar */}
          <div
            className="glass-card"
            style={{
              padding: '16px 22px',
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '16px',
              backgroundColor: '#0c0f17',
              border: '1px solid #1e2433',
            }}
          >
            <div>
              <div
                className="font-mono"
                style={{
                  fontSize: '0.68rem',
                  color: 'var(--accent-cyan)',
                  letterSpacing: '0.08em',
                  fontWeight: 700,
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                }}
              >
                <span>SURVEILLANCE OPERATIONS</span>
                <span style={{ color: '#475569' }}>|</span>
                <span style={{ color: '#94a3b8' }}>CLUSTER: AP-SOUTH-1</span>
              </div>
              <h1
                style={{
                  fontSize: '1.45rem',
                  fontWeight: 800,
                  color: '#ffffff',
                  marginTop: '4px',
                  letterSpacing: '-0.01em',
                }}
              >
                CCTV Multi-Camera Live Matrix
              </h1>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
              {/* Grid Layout Switcher */}
              <div
                style={{
                  display: 'flex',
                  backgroundColor: '#08090d',
                  border: '1px solid #262b40',
                  borderRadius: '6px',
                  padding: '2px',
                  gap: '2px',
                }}
              >
                <button
                  onClick={() => setGridMode('1x1')}
                  className="font-mono"
                  style={{
                    padding: '5px 10px',
                    fontSize: '0.72rem',
                    borderRadius: '4px',
                    border: 'none',
                    cursor: 'pointer',
                    background: gridMode === '1x1' ? '#141722' : 'transparent',
                    color: gridMode === '1x1' ? '#ffffff' : '#94a3b8',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '5px',
                  }}
                >
                  1x1 Single
                </button>
                <button
                  onClick={() => setGridMode('2x2')}
                  className="font-mono"
                  style={{
                    padding: '5px 10px',
                    fontSize: '0.72rem',
                    borderRadius: '4px',
                    border: 'none',
                    cursor: 'pointer',
                    background: gridMode === '2x2' ? '#141722' : 'transparent',
                    color: gridMode === '2x2' ? '#38bdf8' : '#94a3b8',
                    fontWeight: gridMode === '2x2' ? 700 : 400,
                  }}
                >
                  2x2 Quad Grid
                </button>
                <button
                  onClick={() => setGridMode('3x3')}
                  className="font-mono"
                  style={{
                    padding: '5px 10px',
                    fontSize: '0.72rem',
                    borderRadius: '4px',
                    border: 'none',
                    cursor: 'pointer',
                    background: gridMode === '3x3' ? '#141722' : 'transparent',
                    color: gridMode === '3x3' ? '#ffffff' : '#94a3b8',
                  }}
                >
                  3x3 Matrix
                </button>
              </div>

              {/* Add Camera CTA */}
              <button
                onClick={() => setShowAddModal(true)}
                className="btn btn-primary btn-sm"
                style={{
                  backgroundColor: '#0284c7',
                  border: '1px solid rgba(255, 255, 255, 0.15)',
                  padding: '7px 14px',
                  fontSize: '0.78rem',
                }}
              >
                <span>+ Add Camera Feed</span>
              </button>
            </div>
          </div>

          {/* Stream Concurrency Rate Limit Toggle & Notice */}
          <RateLimitToggle
            ruleId="live_streaming"
            compact={true}
            customNotice="Live Stream & CCTV Feeds: Max 2 concurrent active video streams on Free tier."
          />

          {/* Action Error Alert */}
          {actionError && (
            <div
              style={{
                padding: '12px 16px',
                backgroundColor: 'rgba(239, 68, 68, 0.12)',
                border: '1px solid rgba(239, 68, 68, 0.35)',
                borderRadius: '6px',
                color: '#ef4444',
                fontSize: '0.82rem',
                display: 'flex',
                alignItems: 'center',
                gap: '10px',
              }}
            >
              <span>{actionError}</span>
            </div>
          )}

          {/* CCTV Multi-Camera Matrix Grid */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns:
                gridMode === '1x1'
                  ? '1fr'
                  : gridMode === '3x3'
                  ? 'repeat(3, 1fr)'
                  : 'repeat(2, 1fr)',
              gap: '16px',
            }}
          >
            {cameras.map((cam, idx) => {
              const camStatus = cameraStatuses[cam.id];
              const isCamOnline = (cam.id === activeCamId && isStreaming) || (camStatus && camStatus.status === 'ONLINE');
              const camFps = isCamOnline ? (cam.id === activeCamId ? telemetry.fps : (camStatus?.fps || 30.0)) : 0;
              const camTracks = isCamOnline ? (cam.id === activeCamId ? telemetry.activeTracksCount : (camStatus?.active_tracks_count || 12)) : 0;
              const isSelected = cam.id === activeCamId;

              return (
                <div
                  key={cam.id}
                  className="glass-card"
                  style={{
                    backgroundColor: '#06070a',
                    border: isSelected ? '1.5px solid #06b6d4' : '1px solid #1c2030',
                    borderRadius: '8px',
                    overflow: 'hidden',
                    display: 'flex',
                    flexDirection: 'column',
                    boxShadow: isSelected ? '0 0 20px rgba(6, 182, 212, 0.18)' : '0 4px 12px rgba(0, 0, 0, 0.4)',
                    transition: 'all 0.2s ease',
                    position: 'relative',
                  }}
                >
                  {/* Tile Header Bar */}
                  <div
                    style={{
                      padding: '10px 14px',
                      backgroundColor: '#0c0f17',
                      borderBottom: '1px solid #1a1e2c',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <span
                        className="font-mono"
                        style={{
                          fontSize: '0.78rem',
                          fontWeight: 700,
                          color: '#f1f5f9',
                          letterSpacing: '0.02em',
                        }}
                      >
                        {cam.name || `CAM-0${idx + 1}`}
                      </span>
                      {isCamOnline ? (
                        <span
                          className="badge font-mono"
                          style={{
                            fontSize: '0.62rem',
                            backgroundColor: 'rgba(6, 182, 212, 0.12)',
                            color: '#06b6d4',
                            border: '1px solid rgba(6, 182, 212, 0.3)',
                            padding: '1px 6px',
                          }}
                        >
                          ● LIVE RTSP
                        </span>
                      ) : (
                        <span
                          className="badge font-mono"
                          style={{
                            fontSize: '0.62rem',
                            backgroundColor: 'rgba(100, 116, 139, 0.12)',
                            color: '#94a3b8',
                            border: '1px solid rgba(100, 116, 139, 0.25)',
                            padding: '1px 6px',
                          }}
                        >
                          ● STANDBY
                        </span>
                      )}
                    </div>

                    {/* Drill-down / Action Buttons */}
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <button
                        onClick={() => handleDrilldown(cam.id)}
                        className="btn btn-secondary btn-sm"
                        style={{
                          padding: '3px 8px',
                          fontSize: '0.7rem',
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: '4px',
                          background: 'rgba(6, 182, 212, 0.1)',
                          border: '1px solid rgba(6, 182, 212, 0.3)',
                          color: '#38bdf8',
                        }}
                        title="Open Deep-Dive Camera Workspace & Track Registry"
                      >
                        <span>Inspect Feed</span>
                      </button>
                      {cameras.length > 1 && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setRemoveTarget(cam);
                          }}
                          className="btn btn-sm"
                          style={{
                            padding: '3px 8px',
                            fontSize: '0.7rem',
                            backgroundColor: 'rgba(244, 63, 94, 0.1)',
                            border: '1px solid rgba(244, 63, 94, 0.35)',
                            color: 'var(--accent-rose)',
                            cursor: 'pointer',
                          }}
                          title={`Remove ${cam.name || 'this camera feed'}`}
                        >
                          Remove
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Tile Video Viewport Stage */}
                  <div
                    onClick={() => handleDrilldown(cam.id)}
                    style={{
                      position: 'relative',
                      backgroundColor: '#020305',
                      aspectRatio: '16/9',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      cursor: 'pointer',
                      overflow: 'hidden',
                    }}
                    title="Click to zoom into focused tracking view"
                  >
                    {isCamOnline ? (
                      <img
                        src={getCctvStreamUrl(cam.id)}
                        alt={cam.name}
                        style={{
                          width: '100%',
                          height: '100%',
                          objectFit: 'contain',
                          display: 'block',
                        }}
                        onError={(e) => {
                          e.currentTarget.style.display = 'none';
                        }}
                      />
                    ) : (
                      /* Standby Surveillance Watermark */
                      <div
                        style={{
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'center',
                          justifyContent: 'center',
                          padding: '24px',
                          textAlign: 'center',
                          color: '#64748b',
                        }}
                      >
                        <div
                          className="font-mono"
                          style={{
                            fontSize: '0.82rem',
                            fontWeight: 700,
                            color: '#94a3b8',
                            letterSpacing: '0.04em',
                          }}
                        >
                          PERIMETER GUARD ACTIVE
                        </div>
                        <div style={{ fontSize: '0.72rem', color: '#64748b', marginTop: '3px' }}>
                          Awaiting Motion Trigger Event • Click to Launch Feed
                        </div>
                      </div>
                    )}

                    {/* Simulated Bounding Box HUD (matching Image 1) */}
                    <div
                      style={{
                        position: 'absolute',
                        inset: 0,
                        pointerEvents: 'none',
                        padding: '12px',
                        display: 'flex',
                        flexDirection: 'column',
                        justifyContent: 'space-between',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                        <span
                          className="font-mono"
                          style={{
                            fontSize: '0.62rem',
                            color: '#94a3b8',
                            background: 'rgba(8, 9, 13, 0.75)',
                            padding: '2px 6px',
                            borderRadius: '3px',
                          }}
                        >
                          {cam.codec || 'H.264 / MJPEG'}
                        </span>
                        {isCamOnline && (
                          <span
                            className="font-mono"
                            style={{
                              fontSize: '0.62rem',
                              color: '#10b981',
                              background: 'rgba(8, 9, 13, 0.75)',
                              padding: '2px 6px',
                              borderRadius: '3px',
                            }}
                          >
                            SYNCHRONIZED
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {/* Tile Bottom Telemetry Bar (Matching Image 1) */}
                  <div
                    style={{
                      padding: '8px 14px',
                      backgroundColor: '#0c0f17',
                      borderTop: '1px solid #1a1e2c',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      fontSize: '0.72rem',
                      fontFamily: 'var(--font-mono)',
                      color: '#94a3b8',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                      <span style={{ fontWeight: 700, color: '#f1f5f9' }}>{cam.resolution || '1080p'}</span>
                      <span>•</span>
                      <span style={{ color: '#00E5FF' }}>● {camTracks} Tracks</span>
                      <span>•</span>
                      <span>{(isCamOnline ? 2.4 : 0.2).toFixed(1)} Mb/s</span>
                      <span>•</span>
                      <span>{(camFps || 25.0).toFixed(1)} FPS</span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                      <span
                        style={{
                          backgroundColor: '#141722',
                          border: '1px solid #262b40',
                          color: '#38bdf8',
                          padding: '1px 5px',
                          borderRadius: '3px',
                          fontSize: '0.62rem',
                        }}
                      >
                        YOLOv8m
                      </span>
                      <span
                        style={{
                          backgroundColor: '#141722',
                          border: '1px solid #262b40',
                          color: '#a855f7',
                          padding: '1px 5px',
                          borderRadius: '3px',
                          fontSize: '0.62rem',
                        }}
                      >
                        KALMAN+REID
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Bottom Cluster Telemetry Strip (Exact Match with Image 1) */}
          <div
            className="glass-card"
            style={{
              padding: '14px 20px',
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '16px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
              <div
                style={{
                  width: '32px',
                  height: '32px',
                  borderRadius: '6px',
                  backgroundColor: 'rgba(6, 182, 212, 0.15)',
                  border: '1px solid rgba(6, 182, 212, 0.3)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  color: '#06b6d4',
                  flexShrink: 0,
                  fontSize: '0.72rem',
                  fontWeight: 800,
                }}
              >
                N04
              </div>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <span style={{ fontWeight: 700, fontSize: '0.88rem', color: '#f1f5f9' }}>
                    Surveillance Node Cluster 04
                  </span>
                  <span
                    className="badge font-mono"
                    style={{
                      fontSize: '0.62rem',
                      backgroundColor: 'rgba(6, 182, 212, 0.15)',
                      color: '#06b6d4',
                      border: '1px solid rgba(6, 182, 212, 0.3)',
                    }}
                  >
                    ACTIVE POOL
                  </span>
                </div>
                <div style={{ fontSize: '0.74rem', color: '#64748b', marginTop: '1px' }}>
                  RTSP TCP Transcode Pipeline • NVENC Accelerated • DeepSORT Embeddings Server Synchronized
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: '24px', fontFamily: 'var(--font-mono)' }}>
              <div>
                <div style={{ fontSize: '0.62rem', color: '#64748b', textTransform: 'uppercase' }}>AGGREGATE BANDWIDTH</div>
                <div style={{ fontSize: '0.88rem', fontWeight: 700, color: '#06b6d4' }}>{aggregateCluster.bandwidth}</div>
              </div>
              <div>
                <div style={{ fontSize: '0.62rem', color: '#64748b', textTransform: 'uppercase' }}>INFERRED OBJECTS</div>
                <div style={{ fontSize: '0.88rem', fontWeight: 700, color: '#f1f5f9' }}>{aggregateCluster.totalTracks} TRACKED</div>
              </div>
              <div>
                <div style={{ fontSize: '0.62rem', color: '#64748b', textTransform: 'uppercase' }}>AVG LATENCY</div>
                <div style={{ fontSize: '0.88rem', fontWeight: 700, color: '#10b981' }}>{aggregateCluster.avgLatency}</div>
              </div>
            </div>
          </div>
        </>
      )}

      {/* =========================================================================
          VIEW MODE 2: SINGLE CAMERA FOCUSED INSPECTION & REGISTRY (Images 2 & 3)
          ========================================================================= */}
      {viewMode === 'focus' && (
        <>
          {/* Focused Top Header Bar */}
          <div
            className="glass-card"
            style={{
              padding: '14px 20px',
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '14px',
              backgroundColor: '#0c0f17',
              border: '1px solid #1e2433',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
              <button
                onClick={() => setViewMode('matrix')}
                className="btn btn-secondary btn-sm"
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '6px',
                  backgroundColor: '#141722',
                  border: '1px solid #262b40',
                  color: '#38bdf8',
                  padding: '6px 12px',
                }}
                title="Return to the 4-Camera Surveillance Matrix"
              >
                <span>Back to Camera Matrix</span>
              </button>

              <div style={{ borderLeft: '1px solid #1e2433', paddingLeft: '14px' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  <h1 style={{ fontSize: '1.18rem', fontWeight: 800, color: '#ffffff' }}>
                    {camName}
                  </h1>
                  {streamStatus === 'ONLINE' && (
                    <span
                      className="badge badge-emerald font-mono"
                      style={{ fontSize: '0.65rem', display: 'inline-flex', alignItems: 'center', gap: '4px' }}
                    >
                      <span
                        style={{
                          width: '6px',
                          height: '6px',
                          borderRadius: '50%',
                          backgroundColor: '#10b981',
                        }}
                      />
                      CCTV ACTIVE
                    </span>
                  )}
                  {streamStatus === 'RECONNECTING' && (
                    <span className="badge badge-amber font-mono" style={{ fontSize: '0.65rem' }}>
                      RECONNECTING...
                    </span>
                  )}
                  {streamStatus === 'OFFLINE' && (
                    <span
                      className="badge font-mono"
                      style={{
                        fontSize: '0.65rem',
                        backgroundColor: '#1a1e2c',
                        color: '#94a3b8',
                        border: '1px solid #262b40',
                      }}
                    >
                      STANDBY
                    </span>
                  )}
                </div>
                <p style={{ color: '#64748b', fontSize: '0.74rem', marginTop: '1px' }}>
                  Real-time RTSP/IP camera surveillance with YOLOv8 detection, DeepSORT identity persistence, and low-latency MJPEG playback.
                </p>
              </div>
            </div>

            {/* Focused Action Buttons */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              {isStreaming && (
                <>
                  <button
                    onClick={handleSnapshot}
                    className="btn btn-secondary btn-sm"
                    title="Capture annotated CCTV snapshot to PNG"
                  >
                    <span>Snapshot</span>
                  </button>
                  <button
                    onClick={handleExportSession}
                    className="btn btn-secondary btn-sm"
                    title="Export tracking audit log as JSON"
                  >
                    <span>Export Log</span>
                  </button>
                </>
              )}

              {!isStreaming ? (
                <button
                  onClick={handleStartStream}
                  disabled={streamLoading}
                  className="btn btn-emerald btn-sm"
                  style={{ padding: '8px 16px', fontSize: '0.82rem', fontWeight: 700 }}
                >
                  <span>{streamLoading ? 'Starting Worker...' : 'Start CCTV Tracking'}</span>
                </button>
              ) : (
                <button
                  onClick={handleStopStream}
                  disabled={streamLoading}
                  className="btn btn-danger btn-sm"
                  style={{ padding: '8px 16px', fontSize: '0.82rem', fontWeight: 700 }}
                >
                  <span>{streamLoading ? 'Stopping...' : 'Stop CCTV Tracking'}</span>
                </button>
              )}
              {cameras.length > 1 && (
                <button
                  type="button"
                  onClick={() => setRemoveTarget(activeCamera)}
                  className="btn btn-sm"
                  style={{
                    padding: '8px 12px',
                    fontSize: '0.78rem',
                    backgroundColor: 'rgba(244, 63, 94, 0.1)',
                    border: '1px solid rgba(244, 63, 94, 0.35)',
                    color: 'var(--accent-rose)',
                    cursor: 'pointer',
                  }}
                  title="Remove this camera feed"
                >
                  Remove Feed
                </button>
              )}
            </div>
          </div>

          {/* Quick Camera Tabs Switcher */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
              overflowX: 'auto',
              paddingBottom: '2px',
            }}
          >
            {cameras.map((c, idx) => {
              const isActive = c.id === activeCamId;
              const isCamOnline = (c.id === activeCamId && isStreaming) || (cameraStatuses[c.id]?.status === 'ONLINE');
              return (
                <button
                  key={c.id}
                  onClick={() => setActiveCamId(c.id)}
                  className="font-mono"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    padding: '6px 12px',
                    borderRadius: '6px',
                    fontSize: '0.76rem',
                    border: isActive ? '1px solid #06b6d4' : '1px solid #1c2030',
                    background: isActive ? 'rgba(6, 182, 212, 0.12)' : '#0e1017',
                    color: isActive ? '#38bdf8' : '#94a3b8',
                    cursor: 'pointer',
                    transition: 'all 0.15s ease',
                  }}
                >
                  <span>{c.name || `Camera ${idx + 1}`}</span>
                  {isCamOnline && (
                    <span
                      style={{
                        width: '5px',
                        height: '5px',
                        borderRadius: '50%',
                        backgroundColor: '#10b981',
                        boxShadow: '0 0 6px #10b981',
                      }}
                    />
                  )}
                </button>
              );
            })}
          </div>

          {/* Main 2-Column Grid: Stream Player (Left) + Config & Diagnostics (Right) */}
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'minmax(0, 1.7fr) minmax(340px, 1fr)',
              gap: '20px',
              alignItems: 'start',
            }}
          >
            {/* LEFT COLUMN: CCTV Stream Player */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
              <div
                ref={playerContainerRef}
                className="glass-card"
                style={{
                  position: 'relative',
                  width: '100%',
                  backgroundColor: '#020305',
                  borderRadius: '8px',
                  overflow: 'hidden',
                  minHeight: '460px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  border: isStreaming ? '1px solid rgba(16, 185, 129, 0.4)' : '1px solid #1c2030',
                  boxShadow: isStreaming ? '0 0 25px rgba(16, 185, 129, 0.08)' : 'none',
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
                          backgroundColor: 'rgba(3, 3, 5, 0.90)',
                          backdropFilter: 'blur(8px)',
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
                          <h4 style={{ color: '#f59e0b', fontWeight: 700, fontSize: '1.05rem' }}>
                            Unable to Reach Camera Stream
                          </h4>
                          <p style={{ color: '#94a3b8', fontSize: '0.82rem', maxWidth: '460px', marginTop: '6px' }}>
                            {streamError || `Connection to "${streamUrl}" failed. The remote camera or RTSP server is offline or unreachable.`}
                          </p>
                        </div>
                        <div style={{ display: 'flex', gap: '10px', marginTop: '8px' }}>
                          <button onClick={handleStopStream} className="btn btn-secondary btn-sm">
                            Stop Stream
                          </button>
                          <button
                            onClick={async () => {
                              await handleStopStream();
                              setStreamUrl('sample');
                              setCamName('CCTV Simulation (Subclip)');
                              setTimeout(() => {
                                startCctvStreamApi({
                                  camera_id: activeCamId,
                                  name: 'CCTV Simulation (Subclip)',
                                  stream_url: 'sample',
                                  confidence_threshold: confidence,
                                }).then(() => {
                                  setIsStreaming(true);
                                  setStreamStatus('ONLINE');
                                  setTimeout(pollStatus, 500);
                                }).catch(() => {});
                              }, 300);
                            }}
                            className="btn btn-emerald btn-sm"
                          >
                            Switch to Sample Video Feed
                          </button>
                        </div>
                      </div>
                    )}

                    {/* CCTV Top-Left OSD Overlay */}
                    <div
                      className="font-mono"
                      style={{
                        position: 'absolute',
                        top: '12px',
                        left: '14px',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '10px',
                        background: 'rgba(3, 3, 5, 0.85)',
                        backdropFilter: 'blur(6px)',
                        padding: '5px 10px',
                        borderRadius: '4px',
                        border: '1px solid rgba(255, 255, 255, 0.1)',
                        fontSize: '0.72rem',
                        color: '#e2e8f0',
                        pointerEvents: 'none',
                      }}
                    >
                      <span
                        style={{
                          width: '7px',
                          height: '7px',
                          borderRadius: '50%',
                          backgroundColor: '#10b981',
                          boxShadow: '0 0 8px #10b981',
                        }}
                      />
                      <span style={{ fontWeight: 700, color: '#10b981' }}>REC • LIVE</span>
                      <span>|</span>
                      <span>{camName}</span>
                    </div>

                    {/* Top-Right Fullscreen Control */}
                    <div
                      style={{
                        position: 'absolute',
                        top: '12px',
                        right: '14px',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '8px',
                      }}
                    >
                      <button
                        onClick={toggleFullscreen}
                        style={{
                          background: 'rgba(3, 3, 5, 0.85)',
                          backdropFilter: 'blur(6px)',
                          border: '1px solid rgba(255, 255, 255, 0.15)',
                          color: '#fff',
                          padding: '5px 8px',
                          borderRadius: '4px',
                          cursor: 'pointer',
                          fontSize: '0.7rem',
                          fontWeight: 600,
                        }}
                        title="Toggle Fullscreen"
                      >
                        {isFullscreen ? 'Exit Fullscreen' : 'Fullscreen'}
                      </button>
                    </div>

                    {/* Bottom HUD Overlay */}
                    <div
                      className="font-mono"
                      style={{
                        position: 'absolute',
                        bottom: '12px',
                        left: '14px',
                        right: '14px',
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        background: 'rgba(3, 3, 5, 0.85)',
                        backdropFilter: 'blur(6px)',
                        padding: '6px 12px',
                        borderRadius: '4px',
                        border: '1px solid rgba(255, 255, 255, 0.1)',
                        fontSize: '0.72rem',
                        color: '#94a3b8',
                        pointerEvents: 'none',
                      }}
                    >
                      <div style={{ display: 'flex', gap: '14px' }}>
                        <span>
                          FPS: <strong style={{ color: '#00E5FF' }}>{telemetry.fps.toFixed(1)}</strong>
                        </span>
                        <span>
                          INFERENCE:{' '}
                          <strong style={{ color: '#10B981' }}>{telemetry.avgInferenceMs.toFixed(1)} ms</strong>
                        </span>
                        <span>
                          IN VIEW:{' '}
                          <strong style={{ color: '#F59E0B' }}>{telemetry.activeTracksCount}</strong>
                        </span>
                      </div>
                      <div>
                        <span>TOTAL UNIQUE IDs: </span>
                        <strong style={{ color: '#A855F7' }}>{telemetry.totalUniqueTracked}</strong>
                      </div>
                    </div>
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
                      gap: '14px',
                    }}
                  >
                    <div>
                      <h3 style={{ fontSize: '1.05rem', fontWeight: 700, color: '#f1f5f9' }}>
                        CCTV Stream Inactive
                      </h3>
                      <p
                        style={{
                          color: '#94a3b8',
                          fontSize: '0.82rem',
                          maxWidth: '420px',
                          marginTop: '4px',
                          lineHeight: '1.4',
                        }}
                      >
                        Configure the camera stream URL on the right panel and click{' '}
                        <strong style={{ color: '#10b981' }}>"Start CCTV Tracking"</strong> to initiate YOLOv8 detection and DeepSORT tracking.
                      </p>
                    </div>
                    <button
                      onClick={handleStartStream}
                      className="btn btn-emerald btn-sm"
                      style={{ marginTop: '8px' }}
                    >
                      <span>Start Feed ({camName})</span>
                    </button>
                  </div>
                )}
              </div>

              {/* 4 Quick Telemetry Cards */}
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(4, 1fr)',
                  gap: '12px',
                }}
              >
                <div className="glass-card glass-panel" style={{ padding: '12px 14px' }}>
                  <div style={{ color: '#94a3b8', fontSize: '0.72rem' }}>
                    <span>STREAM FPS</span>
                  </div>
                  <div className="font-mono" style={{ fontSize: '1.4rem', fontWeight: 800, color: '#00E5FF', marginTop: '4px' }}>
                    {telemetry.fps > 0 ? telemetry.fps.toFixed(1) : '--'}
                  </div>
                </div>

                <div className="glass-card glass-panel" style={{ padding: '12px 14px' }}>
                  <div style={{ color: '#94a3b8', fontSize: '0.72rem' }}>
                    <span>INFERENCE</span>
                  </div>
                  <div className="font-mono" style={{ fontSize: '1.4rem', fontWeight: 800, color: '#10B981', marginTop: '4px' }}>
                    {telemetry.avgInferenceMs > 0 ? `${telemetry.avgInferenceMs.toFixed(0)} ms` : '--'}
                  </div>
                </div>

                <div className="glass-card glass-panel" style={{ padding: '12px 14px' }}>
                  <div style={{ color: '#94a3b8', fontSize: '0.72rem' }}>
                    <span>IN VIEW</span>
                  </div>
                  <div className="font-mono" style={{ fontSize: '1.4rem', fontWeight: 800, color: '#F59E0B', marginTop: '4px' }}>
                    {telemetry.activeTracksCount}
                  </div>
                </div>

                <div className="glass-card glass-panel" style={{ padding: '12px 14px' }}>
                  <div style={{ color: '#94a3b8', fontSize: '0.72rem' }}>
                    <span>TOTAL UNIQUE IDs</span>
                  </div>
                  <div className="font-mono" style={{ fontSize: '1.4rem', fontWeight: 800, color: '#A855F7', marginTop: '4px' }}>
                    {telemetry.totalUniqueTracked}
                  </div>
                </div>
              </div>
            </div>

            {/* RIGHT COLUMN: Configuration & Diagnostics */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
              {/* Camera Configuration Card */}
              <div className="glass-card" style={{ padding: '18px' }}>
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    borderBottom: '1px solid #1c2030',
                    paddingBottom: '12px',
                    marginBottom: '14px',
                  }}
                >
                  <div style={{ fontWeight: 700, fontSize: '0.9rem', color: '#f1f5f9' }}>
                    <span>Stream Configuration</span>
                  </div>
                  <span className="badge font-mono" style={{ fontSize: '0.7rem', backgroundColor: '#141722', color: '#94a3b8' }}>
                    {activeCamId}
                  </span>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                  {/* Camera Name */}
                  <div>
                    <label style={{ display: 'block', fontSize: '0.76rem', color: '#94a3b8', marginBottom: '5px' }}>
                      Camera Name
                    </label>
                    <input
                      type="text"
                      value={camName}
                      onChange={(e) => setCamName(e.target.value)}
                      disabled={isStreaming}
                      placeholder="e.g. Main Entrance Gate"
                      style={{
                        width: '100%',
                        backgroundColor: '#0a0b10',
                        border: '1px solid #262b40',
                        color: '#f1f5f9',
                        borderRadius: '6px',
                        padding: '8px 12px',
                        fontSize: '0.82rem',
                        outline: 'none',
                      }}
                    />
                  </div>

                  {/* Stream URL */}
                  <div>
                    <label style={{ display: 'block', fontSize: '0.76rem', color: '#94a3b8', marginBottom: '5px' }}>
                      Stream Ingestion URL
                    </label>
                    <input
                      type="text"
                      value={streamUrl}
                      onChange={(e) => setStreamUrl(e.target.value)}
                      disabled={isStreaming}
                      placeholder="rtsp://user:pass@ip:554/stream or sample"
                      className="font-mono"
                      style={{
                        width: '100%',
                        backgroundColor: '#0a0b10',
                        border: '1px solid #262b40',
                        color: '#f1f5f9',
                        borderRadius: '6px',
                        padding: '8px 12px',
                        fontSize: '0.8rem',
                        outline: 'none',
                      }}
                    />
                    <span style={{ fontSize: '0.7rem', color: '#64748b', marginTop: '4px', display: 'block' }}>
                      Supports RTSP over TCP, Phone IP Webcam (e.g. <code>http://192.168.1.37:8080/video</code>), or <code>sample</code>.
                    </span>
                  </div>

                  {/* Quick Presets */}
                  {!isStreaming && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                      <button
                        onClick={() => {
                          setStreamUrl('sample');
                          setCamName('CCTV Simulation (Subclip)');
                        }}
                        className="btn btn-secondary btn-sm font-mono"
                        style={{ fontSize: '0.72rem', padding: '4px 8px' }}
                      >
                        Use Sample CCTV Video
                      </button>
                      <button
                        onClick={() => {
                          setStreamUrl('http://192.168.1.37:8080/video');
                          setCamName('Phone IP Camera');
                        }}
                        className="btn btn-secondary btn-sm font-mono"
                        style={{ fontSize: '0.72rem', padding: '4px 8px' }}
                      >
                        Phone IP Cam (/video)
                      </button>
                    </div>
                  )}

                  {/* Confidence Threshold */}
                  <div>
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.76rem', marginBottom: '5px' }}>
                      <span style={{ color: '#94a3b8' }}>Confidence Threshold</span>
                      <span className="font-mono" style={{ color: '#00e5ff' }}>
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
                      disabled={isStreaming}
                      style={{ width: '100%', accentColor: '#00e5ff', cursor: 'pointer' }}
                    />
                  </div>

                  {/* Test Connection Probe */}
                  {!isStreaming && (
                    <div style={{ paddingTop: '6px' }}>
                      <button
                        onClick={handleTestConnection}
                        disabled={isTesting}
                        className="btn btn-secondary font-mono"
                        style={{ width: '100%', fontSize: '0.8rem', padding: '8px 12px' }}
                      >
                        <span>{isTesting ? 'Probing Camera Feed (3s timeout)...' : 'Test Stream Connection'}</span>
                      </button>
                    </div>
                  )}

                  {/* Test Connection Result Card */}
                  {testResult && (
                    <div
                      className="font-mono"
                      style={{
                        padding: '10px 12px',
                        borderRadius: '6px',
                        backgroundColor: 'rgba(16, 185, 129, 0.1)',
                        border: '1px solid rgba(16, 185, 129, 0.3)',
                        fontSize: '0.75rem',
                        color: '#10b981',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: '4px',
                      }}
                    >
                      <div style={{ fontWeight: 700 }}>
                        <span>STREAM REACHABLE</span>
                      </div>
                      <div style={{ color: '#94a3b8', fontSize: '0.72rem' }}>
                        Resolution: <strong style={{ color: '#fff' }}>{testResult.width}x{testResult.height}</strong> | Native FPS:{' '}
                        <strong style={{ color: '#fff' }}>{testResult.fps?.toFixed(1) || 25.0}</strong>
                      </div>
                    </div>
                  )}

                  {testError && (
                    <div
                      className="font-mono"
                      style={{
                        padding: '10px 12px',
                        borderRadius: '6px',
                        backgroundColor: 'rgba(239, 68, 68, 0.1)',
                        border: '1px solid rgba(239, 68, 68, 0.3)',
                        fontSize: '0.75rem',
                        color: '#ef4444',
                      }}
                    >
                      <span>{testError}</span>
                    </div>
                  )}
                </div>
              </div>

              {/* Engine Architecture & Diagnostics Card */}
              <div className="glass-card" style={{ padding: '16px 18px' }}>
                <div style={{ fontWeight: 700, fontSize: '0.85rem', color: '#f1f5f9', marginBottom: '10px' }}>
                  <span>Surveillance Engine Architecture</span>
                </div>
                <div className="font-mono" style={{ fontSize: '0.73rem', display: 'flex', flexDirection: 'column', gap: '6px', color: '#94a3b8' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span>Detector:</span>
                    <span style={{ color: '#f1f5f9' }}>YOLOv8 Medium (640p)</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span>Tracker:</span>
                    <span style={{ color: '#f1f5f9' }}>DeepSORT (Kalman + Re-ID)</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span>Occlusion Tolerance:</span>
                    <span style={{ color: '#10b981' }}>max_age=90 frames (~3.6s)</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span>Latest-Frame Buffer:</span>
                    <span style={{ color: '#00e5ff' }}>Bounded (Capacity: 1)</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span>Transport Protocol:</span>
                    <span style={{ color: '#f1f5f9' }}>RTSP over TCP (FFmpeg)</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span>Browser Playback:</span>
                    <span style={{ color: '#f59e0b' }}>HTTP Multipart MJPEG</span>
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <span>Hardware:</span>
                    <span style={{ color: systemHealth?.cuda_available ? '#10b981' : '#f59e0b' }}>
                      {systemHealth?.cuda_available ? `CUDA: ${systemHealth.device_name || 'GPU'}` : 'CPU Execution'}
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* =========================================================================
              BOTTOM SECTION: Tracked Objects Registry Table (Matching Image 3)
              ========================================================================= */}
          <div className="glass-card" style={{ padding: '20px' }}>
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '12px',
                marginBottom: '16px',
                borderBottom: '1px solid #1c2030',
                paddingBottom: '12px',
              }}
            >
              <div>
                <h3 style={{ fontSize: '1rem', fontWeight: 700, color: '#f1f5f9' }}>
                  Tracked Objects Registry
                </h3>
                <p style={{ color: '#64748b', fontSize: '0.75rem', marginTop: '1px' }}>
                  Persistent identities assigned by DeepSORT Kalman filter and Re-ID embedding association.
                </p>
              </div>

              {/* Table Filters Suite */}
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '10px' }}>
                {/* Search Input */}
                <div style={{ position: 'relative' }}>
                  <input
                    type="text"
                    placeholder="Search ID or class..."
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    className="font-mono"
                    style={{
                      backgroundColor: '#0a0b10',
                      border: '1px solid #262b40',
                      color: '#f1f5f9',
                      borderRadius: '6px',
                      padding: '6px 10px',
                      fontSize: '0.78rem',
                      outline: 'none',
                      width: '180px',
                    }}
                  />
                </div>

                {/* Status Filter */}
                <div style={{ display: 'flex', gap: '4px' }}>
                  {['ALL', 'ACTIVE', 'LOST'].map((st) => (
                    <button
                      key={st}
                      onClick={() => setFilterStatus(st)}
                      className="font-mono"
                      style={{
                        padding: '4px 10px',
                        borderRadius: '4px',
                        fontSize: '0.72rem',
                        border: filterStatus === st ? '1px solid #00e5ff' : '1px solid #1c2030',
                        background: filterStatus === st ? 'rgba(0, 229, 255, 0.15)' : '#141722',
                        color: filterStatus === st ? '#00e5ff' : '#94a3b8',
                        cursor: 'pointer',
                        fontWeight: filterStatus === st ? 700 : 400,
                      }}
                    >
                      {st}
                    </button>
                  ))}
                </div>

                {/* Class Filter Dropdown */}
                {availableClasses.length > 0 && (
                  <select
                    value={filterClass}
                    onChange={(e) => setFilterClass(e.target.value)}
                    className="font-mono"
                    style={{
                      backgroundColor: '#0a0b10',
                      border: '1px solid #262b40',
                      color: '#f1f5f9',
                      fontSize: '0.75rem',
                      borderRadius: '6px',
                      padding: '5px 10px',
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
              <table style={{ width: '100%', borderCollapse: 'collapse', textAlign: 'left', fontSize: '0.8rem' }}>
                <thead>
                  <tr style={{ borderBottom: '1px solid #1c2030', color: '#64748b' }} className="font-mono">
                    <th style={{ padding: '10px 14px', fontSize: '0.72rem' }}>TRACK ID</th>
                    <th style={{ padding: '10px 14px', fontSize: '0.72rem' }}>DETECTED CLASS</th>
                    <th style={{ padding: '10px 14px', fontSize: '0.72rem' }}>CONFIDENCE</th>
                    <th style={{ padding: '10px 14px', fontSize: '0.72rem' }}>FIRST SEEN</th>
                    <th style={{ padding: '10px 14px', fontSize: '0.72rem' }}>TOTAL HITS</th>
                    <th style={{ padding: '10px 14px', fontSize: '0.72rem' }}>STATUS</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredRegistry.length > 0 ? (
                    filteredRegistry.map((item) => {
                      const color = getTrackColor(item.track_id);
                      const isActive = item.status === 'ACTIVE';
                      const isHighlighted = selectedTrackId === item.track_id;

                      return (
                        <tr
                          key={item.track_id}
                          style={{
                            borderBottom: '1px solid #141722',
                            backgroundColor: isHighlighted ? 'rgba(0, 229, 255, 0.08)' : 'transparent',
                            transition: 'background 0.15s ease',
                            cursor: 'pointer',
                          }}
                          onClick={() => setSelectedTrackId(item.track_id)}
                          onMouseEnter={(e) => {
                            if (!isHighlighted) e.currentTarget.style.backgroundColor = '#141722';
                          }}
                          onMouseLeave={(e) => {
                            if (!isHighlighted) e.currentTarget.style.backgroundColor = 'transparent';
                          }}
                        >
                          <td style={{ padding: '10px 14px' }}>
                            <span
                              className="font-mono"
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: '6px',
                                padding: '3px 8px',
                                borderRadius: '4px',
                                backgroundColor: `${color}18`,
                                color: color,
                                border: `1px solid ${color}40`,
                                fontWeight: 700,
                                fontSize: '0.78rem',
                              }}
                            >
                              #{item.track_id}
                            </span>
                          </td>

                          <td style={{ padding: '10px 14px', fontWeight: 600, color: '#f1f5f9' }}>
                            {item.class_name ? item.class_name.toUpperCase() : 'UNKNOWN'}
                          </td>

                          <td style={{ padding: '10px 14px' }} className="font-mono">
                            <span style={{ color: '#00e5ff', fontWeight: 600 }}>
                              {(item.confidence * 100).toFixed(0)}%
                            </span>
                          </td>

                          <td style={{ padding: '10px 14px', color: '#94a3b8' }} className="font-mono">
                            {item.first_seen || '--'}
                          </td>

                          <td style={{ padding: '10px 14px' }} className="font-mono">
                            <span style={{ color: '#38bdf8' }}>{item.hits || 1} frames</span>
                          </td>

                          <td style={{ padding: '10px 14px' }}>
                            {isActive ? (
                              <span
                                className="badge badge-emerald font-mono"
                                style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '0.68rem' }}
                              >
                                <span
                                  style={{
                                    width: '5px',
                                    height: '5px',
                                    borderRadius: '50%',
                                    backgroundColor: '#10b981',
                                    boxShadow: '0 0 6px #10b981',
                                  }}
                                />
                                ACTIVE IN VIEW
                              </span>
                            ) : (
                              <span
                                className="badge font-mono"
                                style={{
                                  backgroundColor: '#1a1e2c',
                                  color: '#64748b',
                                  border: '1px solid #262b40',
                                  fontSize: '0.68rem',
                                }}
                              >
                                LOST / OCCLUDED
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  ) : (
                    <tr>
                      <td colSpan="6" style={{ textAlign: 'center', padding: '36px 12px', color: '#64748b' }}>
                        <div className="font-mono" style={{ fontSize: '0.8rem' }}>
                          {isStreaming
                            ? 'No objects currently detected matching the filter.'
                            : 'No tracking data recorded yet. Start a CCTV feed above to track objects.'}
                        </div>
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
                    backgroundColor: '#08090d',
                    border: '1px solid #262b40',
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
                    backgroundColor: '#08090d',
                    border: '1px solid #262b40',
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
