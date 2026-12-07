import React, { useState, useEffect, useRef, useCallback } from 'react';
import { getLiveWsUrl, getLiveStatusApi } from '../api/client';
import RateLimitToggle from '../components/RateLimitToggle';


// High-contrast, persistent color palette for unique Track IDs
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
  return TRACK_COLORS[Math.abs(trackId) % TRACK_COLORS.length];
}

export default function LiveStreamWorkspace({ isAuthenticated = true, onRequireAuth } = {}) {
  // Streaming & Connection States
  const [isStreaming, setIsStreaming] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState('disconnected'); // disconnected | connecting | connected | error
  const [errorMessage, setErrorMessage] = useState(null);
  const [availableDevices, setAvailableDevices] = useState([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState('');
  const [serverStatus, setServerStatus] = useState(null);

  // Visualization Toggles
  const [showBoxes, setShowBoxes] = useState(true);
  const [showTrails, setShowTrails] = useState(true);
  const [showLabels, setShowLabels] = useState(true);
  const [minConfidence, setMinConfidence] = useState(0.50);
  const [detectionMode, setDetectionMode] = useState('desk'); // 'desk' | 'all' | 'person'

  // Live Telemetry & Tracking Statistics
  const [metrics, setMetrics] = useState({
    fps: 0,
    inferenceMs: 0,
    rttMs: 0,
    droppedFrames: 0,
    activeTracksCount: 0,
    totalUniqueTracked: 0,
    totalFramesSent: 0,
  });

  // Track Registry (List of unique objects tracked)
  const [trackRegistry, setTrackRegistry] = useState([]);
  const [classBreakdown, setClassBreakdown] = useState({});
  const [selectedTrackDetail, setSelectedTrackDetail] = useState(null);

  // DOM References
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const containerRef = useRef(null);
  const offscreenCanvasRef = useRef(null);
  const wsRef = useRef(null);
  const streamRef = useRef(null);
  const animFrameIdRef = useRef(null);
  const captureIntervalRef = useRef(null);

  // Mutable tracking memory for fast canvas rendering
  const frameCounterRef = useRef(0);
  const activeTracksRef = useRef([]);
  const trackTrailsRef = useRef({}); // trackId -> [{cx, cy, time}]
  const lastFpsCalcTimeRef = useRef(performance.now());
  const framesRenderedRef = useRef(0);
  const isSendingFrameRef = useRef(false);

  // 1. Check backend live capability on mount
  useEffect(() => {
    if (!isAuthenticated) {
      setServerStatus(null);
      return;
    }
    getLiveStatusApi().then((status) => {
      setServerStatus(status);
    });
  }, [isAuthenticated]);

  // 2. Discover camera devices
  const refreshDevices = useCallback(async () => {
    try {
      if (!navigator.mediaDevices?.enumerateDevices) return;
      const devices = await navigator.mediaDevices.enumerateDevices();
      const videoInputs = devices.filter((d) => d.kind === 'videoinput');
      setAvailableDevices(videoInputs);
      if (videoInputs.length > 0 && !selectedDeviceId) {
        setSelectedDeviceId(videoInputs[0].deviceId);
      }
    } catch (err) {
      console.warn('Error enumerating cameras:', err);
    }
  }, [selectedDeviceId]);

  useEffect(() => {
    refreshDevices();
  }, [refreshDevices]);

  // 3. Stop streaming & cleanup
  const stopStream = useCallback(() => {
    if (captureIntervalRef.current) {
      clearInterval(captureIntervalRef.current);
      captureIntervalRef.current = null;
    }
    if (animFrameIdRef.current) {
      cancelAnimationFrame(animFrameIdRef.current);
      animFrameIdRef.current = null;
    }
    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }

    if (canvasRef.current) {
      const ctx = canvasRef.current.getContext('2d');
      if (ctx) ctx.clearRect(0, 0, canvasRef.current.width, canvasRef.current.height);
    }

    activeTracksRef.current = [];
    trackTrailsRef.current = {};
    setIsStreaming(false);
    setConnectionStatus('disconnected');
    isSendingFrameRef.current = false;
  }, []);

  useEffect(() => {
    return () => {
      stopStream();
    };
  }, [stopStream]);

  // 4. Start streaming & WebSocket communication
  const startStream = async () => {
    if (!isAuthenticated) {
      onRequireAuth?.('Please log in or create an account to start real-time webcam monitoring.', 'live');
      return;
    }
    setErrorMessage(null);
    setConnectionStatus('connecting');

    try {
      const constraints = {
        video: {
          deviceId: selectedDeviceId ? { exact: selectedDeviceId } : undefined,
          width: { ideal: 640 },
          height: { ideal: 480 },
          frameRate: { ideal: 30, max: 30 },
        },
        audio: false,
      };

      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      streamRef.current = stream;

      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }

      refreshDevices();

      const wsUrl = getLiveWsUrl();
      const ws = new WebSocket(wsUrl);
      ws.binaryType = 'arraybuffer';
      wsRef.current = ws;

      ws.onopen = () => {
        setConnectionStatus('connected');
        setIsStreaming(true);
        startCaptureLoop();
        startRenderLoop();
      };

      ws.onmessage = (event) => {
        try {
          const payload = JSON.parse(event.data);
          handleServerTrackingResult(payload);
        } catch (err) {
          console.error('Failed to parse tracking JSON:', err);
        }
      };

      ws.onerror = (err) => {
        console.error('WebSocket live tracking error:', err);
        setErrorMessage('WebSocket connection error. Make sure the backend server is running.');
        setConnectionStatus('error');
      };

      ws.onclose = (event) => {
        setConnectionStatus('disconnected');
        if (event.code === 1013) {
          setErrorMessage('Maximum concurrent live streaming sessions reached on server.');
        } else if (event.code === 1008) {
          setErrorMessage(event.reason || 'Authentication required or stream limit exceeded.');
        }
        stopStream();
      };
    } catch (err) {
      console.error('Failed to start camera or live session:', err);
      setErrorMessage(
        err.name === 'NotAllowedError'
          ? 'Camera permission denied. Please allow camera access in your browser.'
          : `Failed to initialize camera: ${err.message}`
      );
      setConnectionStatus('error');
      stopStream();
    }
  };

  // 5. Ingest tracking payload from backend
  const handleServerTrackingResult = (payload) => {
    const {
      frame_id,
      client_timestamp_ms,
      inference_ms,
      dropped_frames,
      tracks,
      total_unique_tracked,
      class_breakdown: classes,
      track_registry: registry,
    } = payload;

    const now = performance.now() + performance.timeOrigin;
    const rtt = Math.max(0, Math.round(now - client_timestamp_ms));

    activeTracksRef.current = tracks || [];

    // Update trajectory history in native video coordinate space
    const currentTrails = trackTrailsRef.current;
    const activeIds = new Set();

    (tracks || []).forEach((t) => {
      activeIds.add(t.track_id);
      const [x1, y1, x2, y2] = t.bbox;
      const cx = (x1 + x2) / 2;
      const cy = (y1 + y2) / 2;

      if (!currentTrails[t.track_id]) {
        currentTrails[t.track_id] = [];
      }
      currentTrails[t.track_id].push({ cx, cy, time: now });
      if (currentTrails[t.track_id].length > 30) {
        currentTrails[t.track_id].shift();
      }
    });

    Object.keys(currentTrails).forEach((id) => {
      if (!activeIds.has(Number(id))) {
        delete currentTrails[id];
      }
    });

    setMetrics((prev) => ({
      ...prev,
      inferenceMs: inference_ms,
      rttMs: rtt,
      droppedFrames: dropped_frames,
      activeTracksCount: tracks ? tracks.length : 0,
      totalUniqueTracked: total_unique_tracked || 0,
    }));

    if (classes) setClassBreakdown(classes);
    if (registry) setTrackRegistry(registry);
  };

  // 6. Binary Capture Loop (Sends frames via WebSocket with 16-byte header)
  const startCaptureLoop = () => {
    if (!offscreenCanvasRef.current) {
      offscreenCanvasRef.current = document.createElement('canvas');
    }
    const offscreen = offscreenCanvasRef.current;

    captureIntervalRef.current = setInterval(() => {
      const ws = wsRef.current;
      const video = videoRef.current;

      if (!ws || ws.readyState !== WebSocket.OPEN || !video || video.readyState < 2) {
        return;
      }

      if (isSendingFrameRef.current || ws.bufferedAmount > 256 * 1024) {
        return;
      }

      isSendingFrameRef.current = true;
      const vw = video.videoWidth || 640;
      const vh = video.videoHeight || 480;

      if (offscreen.width !== vw || offscreen.height !== vh) {
        offscreen.width = vw;
        offscreen.height = vh;
      }

      const offCtx = offscreen.getContext('2d');
      offCtx.drawImage(video, 0, 0, vw, vh);

      offscreen.toBlob(
        (blob) => {
          if (!blob || ws.readyState !== WebSocket.OPEN) {
            isSendingFrameRef.current = false;
            return;
          }

          blob.arrayBuffer().then((jpegBuffer) => {
            frameCounterRef.current += 1;
            const currentFrameId = frameCounterRef.current;
            const clientTimestamp = Math.round(performance.now() + performance.timeOrigin);
            const jpegBytes = new Uint8Array(jpegBuffer);

            // Pack 16-byte Big-Endian Header:
            // [frame_id: uint32 (4B)][client_timestamp: uint64 (8B)][payload_len: uint32 (4B)]
            const headerBuffer = new ArrayBuffer(16);
            const view = new DataView(headerBuffer);
            view.setUint32(0, currentFrameId, false);
            view.setBigUint64(4, BigInt(clientTimestamp), false);
            view.setUint32(12, jpegBytes.byteLength, false);

            const combinedBuffer = new Uint8Array(16 + jpegBytes.byteLength);
            combinedBuffer.set(new Uint8Array(headerBuffer), 0);
            combinedBuffer.set(jpegBytes, 16);

            ws.send(combinedBuffer.buffer);

            setMetrics((prev) => ({
              ...prev,
              totalFramesSent: currentFrameId,
            }));

            isSendingFrameRef.current = false;
          }).catch(() => {
            isSendingFrameRef.current = false;
          });
        },
        'image/jpeg',
        0.75
      );
    }, 45); // ~22 FPS
  };

  // 7. Canvas Render Loop with Letterbox & Coordinate Scaling Correction
  const startRenderLoop = () => {
    const render = () => {
      const video = videoRef.current;
      const canvas = canvasRef.current;
      const container = containerRef.current;

      if (video && canvas && container && video.readyState >= 2) {
        const bounds = container.getBoundingClientRect();
        const videoWidth = video.videoWidth;
        const videoHeight = video.videoHeight;

        if (videoWidth && videoHeight && bounds.width && bounds.height) {
          const displayWidth = Math.round(bounds.width);
          const displayHeight = Math.round(bounds.height);

          if (canvas.width !== displayWidth || canvas.height !== displayHeight) {
            canvas.width = displayWidth;
            canvas.height = displayHeight;
          }

          const ctx = canvas.getContext('2d');
          ctx.clearRect(0, 0, displayWidth, displayHeight);

          // Calculate aspect ratio scale and letterbox offset
          const scale = Math.min(displayWidth / videoWidth, displayHeight / videoHeight);
          const offsetX = (displayWidth - videoWidth * scale) / 2;
          const offsetY = (displayHeight - videoHeight * scale) / 2;

          // FPS calculation
          framesRenderedRef.current += 1;
          const now = performance.now();
          if (now - lastFpsCalcTimeRef.current >= 1000) {
            const fps = Math.round(
              (framesRenderedRef.current * 1000) / (now - lastFpsCalcTimeRef.current)
            );
            setMetrics((prev) => ({ ...prev, fps }));
            framesRenderedRef.current = 0;
            lastFpsCalcTimeRef.current = now;
          }

          const tracks = activeTracksRef.current;
          const trails = trackTrailsRef.current;

          const DESK_CLASSES = new Set([
            'person', 'cell phone', 'laptop', 'mouse', 'keyboard', 'book',
            'bottle', 'cup', 'chair', 'backpack', 'handbag', 'scissors', 'clock',
            'bowl', 'banana', 'apple', 'remote'
          ]);

          const isTrackEligible = (t) => {
            if (t.confidence < minConfidence) return false;
            const cname = (t.class_name || '').toLowerCase();
            if (detectionMode === 'person') return cname === 'person';
            if (detectionMode === 'desk') return DESK_CLASSES.has(cname);
            return true;
          };

          // A. Draw Trajectory Trails with fading gradient
          if (showTrails) {
            Object.entries(trails).forEach(([trackId, points]) => {
              if (points.length < 2) return;
              const matchingTrack = tracks.find((tr) => tr.track_id === Number(trackId));
              if (matchingTrack && !isTrackEligible(matchingTrack)) return;

              const color = getTrackColor(Number(trackId));
              ctx.save();
              ctx.strokeStyle = color;
              ctx.lineWidth = 2.5;
              ctx.lineCap = 'round';
              ctx.lineJoin = 'round';

              for (let i = 1; i < points.length; i++) {
                const p0 = points[i - 1];
                const p1 = points[i];
                const alpha = (i / points.length) * 0.85;

                ctx.beginPath();
                ctx.strokeStyle = color;
                ctx.globalAlpha = alpha;
                ctx.moveTo(offsetX + p0.cx * scale, offsetY + p0.cy * scale);
                ctx.lineTo(offsetX + p1.cx * scale, offsetY + p1.cy * scale);
                ctx.stroke();
              }
              ctx.restore();
            });
          }

          // B. Draw High-Tech Bounding Boxes, Reticles & Badges
          if (showBoxes) {
            tracks.forEach((t) => {
              if (!isTrackEligible(t)) return;

              const [x1, y1, x2, y2] = t.bbox;
              const drawX = offsetX + x1 * scale;
              const drawY = offsetY + y1 * scale;
              const drawW = (x2 - x1) * scale;
              const drawH = (y2 - y1) * scale;
              const color = getTrackColor(t.track_id);

              ctx.save();

              // 1. Box fill (subtle transparent glow)
              ctx.fillStyle = `${color}18`;
              ctx.fillRect(drawX, drawY, drawW, drawH);

              // 2. Main Box Border
              ctx.strokeStyle = color;
              ctx.lineWidth = 1.8;
              ctx.strokeRect(drawX, drawY, drawW, drawH);

              // 3. High-tech Corner Reticles
              const cornerLen = Math.min(16, drawW / 4, drawH / 4);
              ctx.lineWidth = 3.5;
              ctx.strokeStyle = color;

              // Top-Left Corner
              ctx.beginPath();
              ctx.moveTo(drawX, drawY + cornerLen);
              ctx.lineTo(drawX, drawY);
              ctx.lineTo(drawX + cornerLen, drawY);
              ctx.stroke();

              // Top-Right Corner
              ctx.beginPath();
              ctx.moveTo(drawX + drawW - cornerLen, drawY);
              ctx.lineTo(drawX + drawW, drawY);
              ctx.lineTo(drawX + drawW, drawY + cornerLen);
              ctx.stroke();

              // Bottom-Left Corner
              ctx.beginPath();
              ctx.moveTo(drawX, drawY + drawH - cornerLen);
              ctx.lineTo(drawX, drawY + drawH);
              ctx.lineTo(drawX + cornerLen, drawY + drawH);
              ctx.stroke();

              // Bottom-Right Corner
              ctx.beginPath();
              ctx.moveTo(drawX + drawW - cornerLen, drawY + drawH);
              ctx.lineTo(drawX + drawW, drawY + drawH);
              ctx.lineTo(drawX + drawW, drawY + drawH - cornerLen);
              ctx.stroke();

              // 4. Center Crosshair Reticle
              const cx = drawX + drawW / 2;
              const cy = drawY + drawH / 2;
              ctx.beginPath();
              ctx.arc(cx, cy, 3, 0, 2 * Math.PI);
              ctx.fillStyle = color;
              ctx.fill();

              // 5. Identity Badge Chip
              if (showLabels) {
                const labelText = `#${t.track_id} ${t.class_name.toUpperCase()} ${(t.confidence * 100).toFixed(0)}%`;
                ctx.font = 'bold 11px JetBrains Mono, monospace';
                const textWidth = ctx.measureText(labelText).width;
                const badgeHeight = 20;
                const badgeY = Math.max(0, drawY - badgeHeight - 2);

                // Badge Background with colored border
                ctx.fillStyle = '#060608';
                ctx.strokeStyle = color;
                ctx.lineWidth = 1;
                ctx.beginPath();
                ctx.roundRect(drawX, badgeY, textWidth + 14, badgeHeight, [4, 4, 0, 0]);
                ctx.fill();
                ctx.stroke();

                // Colored status indicator dot inside badge
                ctx.beginPath();
                ctx.arc(drawX + 8, badgeY + 10, 3, 0, 2 * Math.PI);
                ctx.fillStyle = color;
                ctx.fill();

                // Text
                ctx.fillStyle = '#ffffff';
                ctx.fillText(labelText, drawX + 16, badgeY + 14);
              }

              ctx.restore();
            });
          }
        }
      }

      animFrameIdRef.current = requestAnimationFrame(render);
    };

    animFrameIdRef.current = requestAnimationFrame(render);
  };

  // 8. Snapshot Current Frame & Overlays into Downloadable Image
  const takeSnapshot = () => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas) return;

    const snapCanvas = document.createElement('canvas');
    snapCanvas.width = canvas.width;
    snapCanvas.height = canvas.height;
    const sCtx = snapCanvas.getContext('2d');

    // Draw video scaled with letterboxing
    const scale = Math.min(canvas.width / video.videoWidth, canvas.height / video.videoHeight);
    const offsetX = (canvas.width - video.videoWidth * scale) / 2;
    const offsetY = (canvas.height - video.videoHeight * scale) / 2;
    sCtx.fillStyle = '#000000';
    sCtx.fillRect(0, 0, canvas.width, canvas.height);
    sCtx.drawImage(video, offsetX, offsetY, video.videoWidth * scale, video.videoHeight * scale);

    // Draw canvas overlay
    sCtx.drawImage(canvas, 0, 0);

    // Add telemetry watermark
    sCtx.font = 'bold 12px JetBrains Mono, monospace';
    sCtx.fillStyle = '#00E5FF';
    sCtx.fillText(`MOT LIVE SNAPSHOT | ${new Date().toISOString()} | Unique IDs: ${metrics.totalUniqueTracked}`, 16, canvas.height - 16);

    const dataUrl = snapCanvas.toDataURL('image/png');
    const a = document.createElement('a');
    a.href = dataUrl;
    a.download = `mot-live-snapshot-${Date.now()}.png`;
    a.click();
  };

  // 9. Export Session Tracking Log (JSON)
  const exportSessionJson = () => {
    const data = {
      timestamp: new Date().toISOString(),
      metrics: {
        total_unique_tracked: metrics.totalUniqueTracked,
        total_frames_streamed: metrics.totalFramesSent,
        server_inference_ms: metrics.inferenceMs,
        round_trip_ms: metrics.rttMs,
        dropped_frames: metrics.droppedFrames,
      },
      class_breakdown: classBreakdown,
      tracks: trackRegistry,
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `mot-live-tracking-session-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
      {/* Top Vision Studio Header */}
      <div
        className="glass-card glass-card-static"
        style={{
          padding: '12px 18px',
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '12px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          <div
            style={{
              width: '34px',
              height: '34px',
              borderRadius: '6px',
              backgroundColor: isStreaming ? 'rgba(16, 185, 129, 0.12)' : 'rgba(255, 255, 255, 0.04)',
              border: isStreaming ? '1px solid rgba(16, 185, 129, 0.35)' : '1px solid rgba(255, 255, 255, 0.08)',
              color: isStreaming ? 'var(--accent-emerald)' : 'var(--text-secondary)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <span>CAM</span>
          </div>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <h1 style={{ fontSize: '1.05rem', fontWeight: 800, color: 'var(--text-primary)', letterSpacing: '-0.01em', margin: 0 }}>
                Live Webcam MOT
              </h1>
              {connectionStatus === 'connected' && (
                <span className="badge badge-emerald font-mono" style={{ fontSize: '0.65rem' }}>
                  <span className="live-pulse-dot" style={{ width: '6px', height: '6px' }} /> LIVE
                </span>
              )}
              {connectionStatus === 'connecting' && (
                <span className="badge badge-amber font-mono" style={{ fontSize: '0.65rem' }}>CONNECTING</span>
              )}
              {connectionStatus === 'disconnected' && (
                <span className="badge font-mono" style={{ background: '#0a0a0c', color: 'var(--text-muted)', border: '1px solid rgba(255, 255, 255, 0.06)', fontSize: '0.65rem' }}>
                  STANDBY
                </span>
              )}
              {connectionStatus === 'error' && (
                <span className="badge badge-rose font-mono" style={{ fontSize: '0.65rem' }}>ERROR</span>
              )}
            </div>
            <div className="font-mono" style={{ fontSize: '0.68rem', color: 'var(--text-muted)', marginTop: '2px' }}>
              DeepSORT tracking with persistent unique identities & zero-lag streaming
            </div>
          </div>
        </div>

        {/* Top Controls Toolbar */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          {availableDevices.length > 1 && !isStreaming && (
            <select
              value={selectedDeviceId}
              onChange={(e) => setSelectedDeviceId(e.target.value)}
              className="font-mono"
              style={{
                backgroundColor: 'rgba(255, 255, 255, 0.04)',
                border: '1px solid rgba(255, 255, 255, 0.12)',
                color: 'var(--text-primary)',
                fontSize: '0.75rem',
                borderRadius: '6px',
                padding: '6px 10px',
                outline: 'none',
                cursor: 'pointer',
              }}
            >
              {availableDevices.map((d, idx) => (
                <option key={d.deviceId || idx} value={d.deviceId} style={{ background: '#0a0a0d', color: '#fff' }}>
                  {d.label || `Camera ${idx + 1}`}
                </option>
              ))}
            </select>
          )}

          {isStreaming && (
            <>
              <button
                onClick={takeSnapshot}
                className="btn btn-secondary btn-sm"
                title="Save annotated snapshot with bounding boxes"
                style={{ padding: '6px 11px', fontSize: '0.75rem' }}
              >
                <span>Snapshot</span>
              </button>
              <button
                onClick={exportSessionJson}
                className="btn btn-secondary btn-sm"
                title="Export JSON tracking session logs"
                style={{ padding: '6px 11px', fontSize: '0.75rem' }}
              >
                <span>Export Log</span>
              </button>
            </>
          )}

          {!isStreaming ? (
            <button
              onClick={startStream}
              disabled={connectionStatus === 'connecting'}
              className="btn btn-cyan btn-sm"
              style={{ padding: '7px 18px', fontSize: '0.8rem' }}
            >
              <span>Start Webcam</span>
            </button>
          ) : (
            <button
              onClick={stopStream}
              className="btn btn-sm"
              style={{
                backgroundColor: 'rgba(244, 63, 94, 0.14)',
                color: 'var(--accent-rose)',
                border: '1px solid rgba(244, 63, 94, 0.35)',
                padding: '7px 16px',
                fontSize: '0.8rem',
              }}
            >
              <span>Stop Tracking</span>
            </button>
          )}
        </div>
      </div>

      {/* Error Alert */}
      {errorMessage && (
        <div
          style={{
            padding: '10px 14px',
            backgroundColor: 'rgba(244, 63, 94, 0.12)',
            border: '1px solid rgba(244, 63, 94, 0.4)',
            borderRadius: '6px',
            color: 'var(--accent-rose)',
            fontSize: '0.78rem',
          }}
        >
          <span>{errorMessage}</span>
        </div>
      )}

      {/* Main Grid: Live Video Monitor on Left, Telemetry & Controls on Right */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'minmax(0, 1fr) 320px',
          gap: '16px',
          alignItems: 'start',
        }}
      >
        {/* LEFT: Video Viewport & Objects Status Inspector */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          {/* Viewport Frame */}
          <div
            ref={containerRef}
            className="glass-card glass-card-static"
            style={{
              position: 'relative',
              backgroundColor: '#000000',
              borderRadius: '12px',
              overflow: 'hidden',
              height: '520px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              border: isStreaming ? '1px solid rgba(0, 229, 255, 0.35)' : '1px solid rgba(255, 255, 255, 0.08)',
              boxShadow: isStreaming ? '0 0 30px rgba(0, 229, 255, 0.12)' : 'none',
              transition: 'border-color 0.3s ease, box-shadow 0.3s ease',
            }}
          >
            {/* Viewfinder Corner Accents */}
            <span className="viewfinder-corner viewfinder-tl" />
            <span className="viewfinder-corner viewfinder-tr" />
            <span className="viewfinder-corner viewfinder-bl" />
            <span className="viewfinder-corner viewfinder-br" />

            {/* Live Video Element */}
            <video
              ref={videoRef}
              style={{
                width: '100%',
                height: '100%',
                objectFit: 'contain',
                display: isStreaming ? 'block' : 'none',
              }}
              muted
              playsInline
            />

            {/* HTML5 Canvas Overlay */}
            <canvas
              ref={canvasRef}
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                width: '100%',
                height: '100%',
                pointerEvents: 'none',
                display: isStreaming ? 'block' : 'none',
              }}
            />

            {/* Standby Viewport when offline */}
            {!isStreaming && (
              <div
                style={{
                  display: 'flex',
                  flexDirection: 'column',
                  alignItems: 'center',
                  justifyContent: 'center',
                  padding: '36px 20px',
                  textAlign: 'center',
                  zIndex: 2,
                }}
              >
                <h3 style={{ fontSize: '1.05rem', fontWeight: 700, color: 'var(--text-primary)', marginBottom: '4px' }}>
                  Camera Optical Viewport Standby
                </h3>
                <p style={{ color: 'var(--text-secondary)', fontSize: '0.8rem', maxWidth: '380px', marginBottom: '18px', lineHeight: 1.4 }}>
                  Connect your local camera device to stream frames into the DeepSORT appearance Re-ID cascade.
                </p>
                <button
                  onClick={startStream}
                  className="btn btn-cyan btn-sm"
                  style={{ padding: '8px 20px', fontSize: '0.82rem' }}
                >
                  <span>Initialize Video Feed</span>
                </button>
              </div>
            )}

            {/* In-Viewport Top Tactical HUD Bar */}
            {isStreaming && (
              <div
                className="font-mono"
                style={{
                  position: 'absolute',
                  top: '12px',
                  left: '12px',
                  right: '12px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  pointerEvents: 'none',
                  zIndex: 3,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    padding: '5px 10px',
                    backgroundColor: 'rgba(0, 0, 0, 0.75)',
                    border: '1px solid rgba(255, 255, 255, 0.1)',
                    borderRadius: '6px',
                    backdropFilter: 'blur(8px)',
                    fontSize: '0.7rem',
                  }}
                >
                  <span className="live-pulse-dot" style={{ width: '6px', height: '6px' }} />
                  <span style={{ fontWeight: 700, color: 'var(--accent-emerald)' }}>REC</span>
                  <span style={{ color: 'rgba(255, 255, 255, 0.2)' }}>|</span>
                  <span style={{ color: 'var(--text-primary)' }}>{metrics.fps} FPS</span>
                  <span style={{ color: 'rgba(255, 255, 255, 0.2)' }}>|</span>
                  <span style={{ color: 'var(--accent-cyan)' }}>{metrics.inferenceMs} ms</span>
                </div>

                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '8px',
                    padding: '5px 10px',
                    backgroundColor: 'rgba(0, 0, 0, 0.75)',
                    border: '1px solid rgba(255, 255, 255, 0.1)',
                    borderRadius: '6px',
                    backdropFilter: 'blur(8px)',
                    fontSize: '0.7rem',
                  }}
                >
                  <span style={{ color: 'var(--accent-amber)', fontWeight: 700 }}>
                    {metrics.activeTracksCount} IN VIEW
                  </span>
                  <span style={{ color: 'rgba(255, 255, 255, 0.2)' }}>|</span>
                  <span style={{ color: 'var(--text-secondary)' }}>
                    {metrics.totalUniqueTracked} TOTAL
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* Tactical Viewport Controls Bar */}
          <div
            className="glass-card glass-card-static"
            style={{
              padding: '10px 14px',
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '12px',
            }}
          >
            {/* Visual Overlay Toggles */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <span className="font-mono" style={{ fontSize: '0.65rem', color: 'var(--text-muted)', letterSpacing: '0.05em', marginRight: '4px' }}>
                OVERLAYS:
              </span>
              <button
                type="button"
                onClick={() => setShowBoxes(!showBoxes)}
                className={`studio-toggle-pill ${showBoxes ? 'active' : ''}`}
                title="Toggle Bounding Boxes"
              >
                <span>⊡</span>
                <span>Boxes</span>
              </button>
              <button
                type="button"
                onClick={() => setShowTrails(!showTrails)}
                className={`studio-toggle-pill ${showTrails ? 'active' : ''}`}
                title="Toggle Trajectory Motion Trails"
              >
                <span>〰</span>
                <span>Trails</span>
              </button>
              <button
                type="button"
                onClick={() => setShowLabels(!showLabels)}
                className={`studio-toggle-pill ${showLabels ? 'active' : ''}`}
                title="Toggle Object ID Badges"
              >
                <span>🏷</span>
                <span>Badges</span>
              </button>
            </div>

            {/* Preset Selector & Confidence Slider */}
            <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <span className="font-mono" style={{ fontSize: '0.65rem', color: 'var(--text-muted)' }}>PRESET:</span>
                <select
                  value={detectionMode}
                  onChange={(e) => setDetectionMode(e.target.value)}
                  className="font-mono"
                  style={{
                    backgroundColor: 'rgba(255, 255, 255, 0.04)',
                    border: '1px solid rgba(255, 255, 255, 0.1)',
                    color: 'var(--accent-cyan)',
                    fontSize: '0.72rem',
                    borderRadius: '5px',
                    padding: '4px 8px',
                    outline: 'none',
                    cursor: 'pointer',
                    fontWeight: 600,
                  }}
                >
                  <option value="desk" style={{ background: '#0a0a0d', color: '#fff' }}>Desk & Indoor</option>
                  <option value="all" style={{ background: '#0a0a0d', color: '#fff' }}>All 80 COCO</option>
                  <option value="person" style={{ background: '#0a0a0d', color: '#fff' }}>Person Only</option>
                </select>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span className="font-mono" style={{ fontSize: '0.65rem', color: 'var(--text-muted)' }}>CONF:</span>
                <input
                  type="range"
                  min="0.30"
                  max="0.90"
                  step="0.05"
                  value={minConfidence}
                  onChange={(e) => setMinConfidence(parseFloat(e.target.value))}
                  className="studio-slider"
                  style={{ width: '70px' }}
                />
                <span className="font-mono" style={{ fontSize: '0.72rem', color: 'var(--accent-cyan)', width: '30px', fontWeight: 700 }}>
                  {(minConfidence * 100).toFixed(0)}%
                </span>
              </div>
            </div>
          </div>

          {/* Live Tracked Objects Inspector Table */}
          <div className="glass-card glass-card-static" style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                <span className="font-mono" style={{ fontSize: '0.72rem', fontWeight: 700, color: 'var(--text-primary)', letterSpacing: '0.06em' }}>
                  TRACKED TARGET REGISTRY
                </span>
                <span className="badge badge-cyan font-mono" style={{ fontSize: '0.62rem', padding: '2px 6px' }}>
                  {metrics.totalUniqueTracked} TOTAL IDS
                </span>
              </div>

              {/* Class breakdown counts */}
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                {Object.entries(classBreakdown).map(([cls, count]) => (
                  <span
                    key={cls}
                    className="font-mono"
                    style={{
                      padding: '2px 6px',
                      backgroundColor: 'rgba(255, 255, 255, 0.04)',
                      border: '1px solid rgba(255, 255, 255, 0.08)',
                      borderRadius: '4px',
                      fontSize: '0.65rem',
                      color: 'var(--accent-cyan)',
                      fontWeight: 600,
                    }}
                  >
                    {cls}: {count}
                  </span>
                ))}
              </div>
            </div>

            {/* Target Registry List */}
            {trackRegistry.length === 0 ? (
              <div
                style={{
                  padding: '20px',
                  textAlign: 'center',
                  color: 'var(--text-muted)',
                  fontSize: '0.78rem',
                  backgroundColor: 'rgba(255, 255, 255, 0.02)',
                  borderRadius: '6px',
                  border: '1px dashed rgba(255, 255, 255, 0.06)',
                }}
              >
                No active targets registered. Connect camera feed to observe DeepSORT assignment.
              </div>
            ) : (
              <div style={{ maxHeight: '200px', overflowY: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.75rem' }}>
                  <thead>
                    <tr style={{ borderBottom: '1px solid var(--border-subtle)', color: 'var(--text-muted)', textAlign: 'left' }}>
                      <th style={{ padding: '6px 8px' }}>TRACK ID</th>
                      <th style={{ padding: '6px 8px' }}>OBJECT CLASS</th>
                      <th style={{ padding: '6px 8px' }}>CONFIDENCE</th>
                      <th style={{ padding: '6px 8px' }}>FIRST SEEN</th>
                      <th style={{ padding: '6px 8px' }}>FRAME HITS</th>
                      <th style={{ padding: '6px 8px' }}>STATUS</th>
                    </tr>
                  </thead>
                  <tbody>
                    {trackRegistry.map((item) => {
                      const color = getTrackColor(item.track_id);
                      const isActive = item.status === 'ACTIVE';
                      return (
                        <tr
                          key={item.track_id}
                          style={{
                            borderBottom: '1px solid rgba(255, 255, 255, 0.04)',
                            backgroundColor: isActive ? 'rgba(0, 229, 255, 0.03)' : 'transparent',
                          }}
                        >
                          <td style={{ padding: '6px 8px' }}>
                            <span
                              className="font-mono"
                              style={{
                                padding: '1px 6px',
                                borderRadius: '3px',
                                backgroundColor: `${color}18`,
                                border: `1px solid ${color}88`,
                                color: color,
                                fontWeight: 700,
                                fontSize: '0.7rem',
                              }}
                            >
                              #{item.track_id}
                            </span>
                          </td>
                          <td style={{ padding: '6px 8px', textTransform: 'capitalize', fontWeight: 600, color: 'var(--text-primary)' }}>
                            {item.class_name}
                          </td>
                          <td style={{ padding: '6px 8px', fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)' }}>
                            {(item.confidence * 100).toFixed(0)}%
                          </td>
                          <td style={{ padding: '6px 8px', fontFamily: 'var(--font-mono)', color: 'var(--text-muted)' }}>
                            {item.first_seen_time || '--'}
                          </td>
                          <td style={{ padding: '6px 8px', fontFamily: 'var(--font-mono)', color: 'var(--text-secondary)' }}>
                            {item.total_hits}
                          </td>
                          <td style={{ padding: '6px 8px' }}>
                            {isActive ? (
                              <span className="badge badge-emerald" style={{ fontSize: '0.6rem', padding: '1px 6px' }}>ACTIVE</span>
                            ) : (
                              <span className="badge font-mono" style={{ backgroundColor: 'rgba(255, 255, 255, 0.04)', color: 'var(--text-muted)', fontSize: '0.6rem', padding: '1px 6px' }}>
                                LOST
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>

        {/* RIGHT: Live Telemetry & System Diagnostics */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
          {/* Live Performance Panel */}
          <div className="glass-card glass-card-static" style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                <span className="font-mono" style={{ fontSize: '0.7rem', fontWeight: 700, color: 'var(--text-secondary)', letterSpacing: '0.08em' }}>
                  TELEMETRY METRICS
                </span>
              </div>
              <span className="font-mono" style={{ fontSize: '0.65rem', color: isStreaming ? 'var(--accent-emerald)' : 'var(--text-muted)' }}>
                {isStreaming ? '● STREAMING' : 'IDLE'}
              </span>
            </div>

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' }}>
              {/* FPS Card */}
              <div
                className="glass-panel"
                style={{
                  padding: '10px',
                  borderRadius: '6px',
                }}
              >
                <div className="font-mono" style={{ fontSize: '0.62rem', color: 'var(--text-muted)' }}>
                  DISPLAY FPS
                </div>
                <div className="font-mono" style={{ fontSize: '1.35rem', fontWeight: 800, color: 'var(--accent-cyan)', marginTop: '2px' }}>
                  {metrics.fps}
                </div>
              </div>

              {/* Server Inference Latency Card */}
              <div
                className="glass-panel"
                style={{
                  padding: '10px',
                  borderRadius: '6px',
                }}
              >
                <div className="font-mono" style={{ fontSize: '0.62rem', color: 'var(--text-muted)' }}>
                  INFERENCE
                </div>
                <div className="font-mono" style={{ fontSize: '1.35rem', fontWeight: 800, color: 'var(--accent-emerald)', marginTop: '2px' }}>
                  {metrics.inferenceMs}{' '}
                  <span style={{ fontSize: '0.65rem', fontWeight: 500, color: 'var(--text-muted)' }}>ms</span>
                </div>
              </div>

              {/* Round Trip Time Card */}
              <div
                className="glass-panel"
                style={{
                  padding: '10px',
                  borderRadius: '6px',
                }}
              >
                <div className="font-mono" style={{ fontSize: '0.62rem', color: 'var(--text-muted)' }}>
                  ROUND TRIP
                </div>
                <div className="font-mono" style={{ fontSize: '1.35rem', fontWeight: 800, color: 'var(--accent-amber)', marginTop: '2px' }}>
                  {metrics.rttMs}{' '}
                  <span style={{ fontSize: '0.65rem', fontWeight: 500, color: 'var(--text-muted)' }}>ms</span>
                </div>
              </div>

              {/* Stale Dropped Frames Card */}
              <div
                className="glass-panel"
                style={{
                  padding: '10px',
                  borderRadius: '6px',
                }}
              >
                <div className="font-mono" style={{ fontSize: '0.62rem', color: 'var(--text-muted)' }}>
                  DROPPED
                </div>
                <div className="font-mono" style={{ fontSize: '1.35rem', fontWeight: 800, color: metrics.droppedFrames > 0 ? 'var(--accent-rose)' : 'var(--text-secondary)', marginTop: '2px' }}>
                  {metrics.droppedFrames}
                </div>
              </div>
            </div>

            {/* Cumulative Objects Counter */}
            <div
              className="glass-panel"
              style={{
                padding: '10px 12px',
                borderRadius: '6px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
              }}
            >
              <div>
                <div className="font-mono" style={{ fontSize: '0.65rem', color: 'var(--accent-cyan)', fontWeight: 700 }}>
                  CUMULATIVE UNIQUE OBJECTS
                </div>
                <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', marginTop: '1px' }}>
                  Session persistent identities
                </div>
              </div>
              <div className="font-mono" style={{ fontSize: '1.5rem', fontWeight: 800, color: 'var(--accent-cyan)' }}>
                {metrics.totalUniqueTracked}
              </div>
            </div>
          </div>

          {/* Engine Architecture & Specification Card */}
          <div className="glass-card glass-card-static" style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', marginBottom: '4px' }}>
              <span className="font-mono" style={{ fontSize: '0.7rem', fontWeight: 700, color: 'var(--text-secondary)', letterSpacing: '0.08em' }}>
                ARCHITECTURE SPECS
              </span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', fontSize: '0.74rem' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', paddingBottom: '4px', borderBottom: '1px solid rgba(255, 255, 255, 0.05)' }}>
                <span style={{ color: 'var(--text-muted)' }}>Detector:</span>
                <span style={{ fontWeight: 600, color: 'var(--text-primary)' }}>YOLOv8 Medium</span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', paddingBottom: '4px', borderBottom: '1px solid rgba(255, 255, 255, 0.05)' }}>
                <span style={{ color: 'var(--text-muted)' }}>Tracker:</span>
                <span style={{ fontWeight: 600, color: 'var(--text-primary)' }}>DeepSORT (Kalman + Re-ID)</span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', paddingBottom: '4px', borderBottom: '1px solid rgba(255, 255, 255, 0.05)' }}>
                <span style={{ color: 'var(--text-muted)' }}>Buffer Policy:</span>
                <span className="font-mono" style={{ fontWeight: 700, color: 'var(--accent-cyan)', fontSize: '0.7rem' }}>
                  Latest-Frame FIFO (Cap: 1)
                </span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', paddingBottom: '4px', borderBottom: '1px solid rgba(255, 255, 255, 0.05)' }}>
                <span style={{ color: 'var(--text-muted)' }}>Transport:</span>
                <span className="font-mono" style={{ fontWeight: 600, color: 'var(--text-secondary)', fontSize: '0.7rem' }}>
                  Binary WS (16B Header)
                </span>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <span style={{ color: 'var(--text-muted)' }}>Device:</span>
                <span className="font-mono" style={{ fontWeight: 700, color: 'var(--accent-emerald)', fontSize: '0.7rem' }}>
                  {serverStatus?.device?.toUpperCase() || 'GPU / CUDA'}
                </span>
              </div>
            </div>
          </div>

          {/* Concurrency Limit notice (subtle) */}
          <div style={{ padding: '0 4px' }}>
            <RateLimitToggle
              ruleId="live_streaming"
              compact={true}
              customNotice="Live Stream Concurrency: Max 2 active camera sessions on Free tier."
            />
          </div>
        </div>
      </div>
    </div>
  );
}
