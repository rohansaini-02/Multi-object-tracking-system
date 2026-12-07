import { useMemo, useState, useEffect } from 'react';
import {
  uploadVideoApi,
  createJobApi,
  getVideosApi,
  deleteVideoApi,
  authHeaders,
  API_BASE_URL,
} from '../api/client';
import { formatBytes } from '../utils/format';
import ConfirmModal from '../components/ConfirmModal';
import RateLimitToggle from '../components/RateLimitToggle';
import EditableVideoName from '../components/EditableVideoName';


export default function UploadIngest({
  setActivePage,
  setSelectedJobId,
  setUploadedVideoUrl,
  clonedConfig,
  userPreferences,
  isAuthenticated = true,
  onRequireAuth,
}) {
  const [selectedFile, setSelectedFile] = useState(null);
  const [previewUrl, setPreviewUrl] = useState(null);
  const [videoRecord, setVideoRecord] = useState(null);
  const [videoLibrary, setVideoLibrary] = useState([]);
  const [showLibrary, setShowLibrary] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [showDeleteModal, setShowDeleteModal] = useState(false);
  const [videoToDelete, setVideoToDelete] = useState(null);
  const [errorMessage, setErrorMessage] = useState(null);
  const [successNotice, setSuccessNotice] = useState(null);

  const [confThreshold, setConfThreshold] = useState(
    typeof clonedConfig?.confThreshold === 'number'
      ? clonedConfig.confThreshold
      : (typeof userPreferences?.default_conf_threshold === 'number' ? userPreferences.default_conf_threshold : 0.25)
  );
  const [cosineDist, setCosineDist] = useState(
    typeof clonedConfig?.cosineDist === 'number'
      ? clonedConfig.cosineDist
      : (typeof userPreferences?.default_max_cosine_distance === 'number' ? userPreferences.default_max_cosine_distance : 0.20)
  );
  const [targetClassPreset, setTargetClassPreset] = useState(
    userPreferences?.default_target_preset || 'surveillance'
  );
  const [showAdvanced, setShowAdvanced] = useState(false);

  // Tracker memory / confirmation presets forwarded to the tracking pipeline.
  const maxAge = 30;
  const nInit = 1;

  // Helper to fetch an authenticated streaming preview blob URL for a server video asset
  const loadAuthenticatedVideoPreview = async (record) => {
    if (!record?.id) return null;
    try {
      const res = await fetch(`${API_BASE_URL}/videos/${record.id}/stream`, {
        headers: authHeaders(),
      });
      if (!res.ok) return null;
      const blob = await res.blob();
      return URL.createObjectURL(blob);
    } catch {
      return null;
    }
  };

  // Fetch all user video assets from backend to populate library
  const refreshVideoLibrary = async () => {
    if (!isAuthenticated) {
      setVideoLibrary([]);
      return [];
    }
    try {
      const videos = await getVideosApi();
      if (Array.isArray(videos)) {
        setVideoLibrary(videos);
        return videos;
      }
    } catch (err) {
      console.warn('Failed to load video library:', err);
    }
    return [];
  };

  useEffect(() => {
    if (isAuthenticated) {
      refreshVideoLibrary();
    } else {
      setVideoLibrary([]);
    }
  }, [isAuthenticated]);

  // Automatically restore existing video record when navigating with clonedConfig
  useEffect(() => {
    if (!clonedConfig?.videoId || videoRecord) return;
    let cancelled = false;

    const fetchClonedVideo = async () => {
      try {
        const videos = await getVideosApi();
        if (cancelled || !Array.isArray(videos)) return;
        const match = videos.find((v) => v.id === clonedConfig.videoId);
        if (match && !cancelled) {
          setVideoRecord(match);
          const url = await loadAuthenticatedVideoPreview(match);
          if (url && !cancelled) {
            setPreviewUrl(url);
            if (setUploadedVideoUrl) setUploadedVideoUrl(url);
          } else if (url) {
            URL.revokeObjectURL(url);
          }
          if (clonedConfig.targetClasses) {
            setTargetClassPreset('surveillance');
          }
        }
      } catch (err) {
        console.warn('Failed to restore cloned video asset:', err);
      }
    };

    fetchClonedVideo();
    return () => {
      cancelled = true;
    };
  }, [clonedConfig, videoRecord]);

  // Real metadata returned by the backend upload endpoint.
  const videoMeta = useMemo(() => {
    const record = videoRecord;
    const file = selectedFile;
    return {
      filename: record?.filename || file?.name || '--',
      resolution:
        record?.width && record?.height ? `${record.width}x${record.height}` : '--',
      framerate: record?.fps ? `${Number(record.fps).toFixed(1)} FPS` : '--',
      duration: record?.duration ? `${Number(record.duration).toFixed(1)}s` : '--',
      size: record?.file_size
        ? formatBytes(record.file_size)
        : file
          ? formatBytes(file.size)
          : '--',
      totalFrames: record?.frame_count
        ? `${Number(record.frame_count).toLocaleString()} frames`
        : '--',
      frameCount: record?.frame_count ?? null,
    };
  }, [videoRecord, selectedFile]);

  // The API client only returns a locally generated identifier when the backend
  // is unreachable, so the presence of a creation timestamp tells us whether the
  // asset really landed on the server.
  const isServerAsset = Boolean(videoRecord && videoRecord.created_at);

  const handleFileChange = async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;

    // Reset native input so the user can re-select the same filename if needed
    e.target.value = '';

    if (!isAuthenticated) {
      onRequireAuth?.('Please log in or create an account to upload and process videos.', 'ingest');
      return;
    }

    setSelectedFile(file);
    setVideoRecord(null);
    setErrorMessage(null);
    setSuccessNotice(null);

    const url = URL.createObjectURL(file);
    setPreviewUrl(url);
    if (setUploadedVideoUrl) setUploadedVideoUrl(url);

    setIsUploading(true);
    try {
      const record = await uploadVideoApi(file);
      setVideoRecord(record);
      await refreshVideoLibrary();
    } catch (err) {
      setErrorMessage(`Upload failed: ${err.message}`);
    } finally {
      setIsUploading(false);
    }
  };

  const handleSelectFromLibrary = async (video) => {
    if (previewUrl && previewUrl.startsWith('blob:')) {
      URL.revokeObjectURL(previewUrl);
    }
    setSelectedFile(null);
    setVideoRecord(video);
    setErrorMessage(null);
    setSuccessNotice(null);
    setShowLibrary(false);
    const url = await loadAuthenticatedVideoPreview(video);
    if (url) {
      setPreviewUrl(url);
      if (setUploadedVideoUrl) setUploadedVideoUrl(url);
    }
  };

  const handleDeselect = () => {
    if (previewUrl && previewUrl.startsWith('blob:')) {
      URL.revokeObjectURL(previewUrl);
    }
    setSelectedFile(null);
    setVideoRecord(null);
    setPreviewUrl(null);
    if (setUploadedVideoUrl) setUploadedVideoUrl(null);
    setErrorMessage(null);
  };

  const confirmDeleteCurrent = () => {
    if (!isAuthenticated) {
      onRequireAuth?.('Please log in or create an account to manage uploaded videos.', 'ingest');
      return;
    }
    if (!videoRecord && !selectedFile) return;
    setVideoToDelete(videoRecord || { filename: selectedFile?.name });
    setShowDeleteModal(true);
  };

  const confirmDeleteSpecific = (video, e) => {
    if (e) e.stopPropagation();
    if (!isAuthenticated) {
      onRequireAuth?.('Please log in or create an account to manage uploaded videos.', 'ingest');
      return;
    }
    setVideoToDelete(video);
    setShowDeleteModal(true);
  };

  const handleDeleteConfirmed = async () => {
    if (!videoToDelete) return;
    setIsDeleting(true);
    setErrorMessage(null);

    try {
      const targetId = videoToDelete.id;
      const targetName = videoToDelete.filename || videoToDelete.name || 'Video';

      if (targetId) {
        await deleteVideoApi(targetId);
      }

      // If the deleted video is the currently active one, reset form state
      if (!targetId || videoRecord?.id === targetId) {
        if (previewUrl && previewUrl.startsWith('blob:')) {
          URL.revokeObjectURL(previewUrl);
        }
        setSelectedFile(null);
        setVideoRecord(null);
        setPreviewUrl(null);
        if (setUploadedVideoUrl) setUploadedVideoUrl(null);
      }

      setShowDeleteModal(false);
      setVideoToDelete(null);
      setSuccessNotice(`"${targetName}" was permanently removed from uploads.`);
      setTimeout(() => setSuccessNotice(null), 5000);

      await refreshVideoLibrary();
    } catch (err) {
      console.error('Failed to delete video:', err);
      setErrorMessage(`Failed to delete video: ${err.message}`);
    } finally {
      setIsDeleting(false);
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!isAuthenticated) {
      onRequireAuth?.('Please log in or create an account to upload videos and start tracking jobs.', 'ingest');
      return;
    }
    if (!videoRecord) return;

    setIsSubmitting(true);
    setErrorMessage(null);

    try {
      let targetClasses = null;
      if (targetClassPreset === 'person') targetClasses = [0];
      else if (targetClassPreset === 'vehicles') targetClasses = [1, 2, 3, 5, 7];
      else if (targetClassPreset === 'surveillance') targetClasses = [0, 1, 2, 3, 5, 7, 24, 26, 28];

      // Dispatch the tracking job to the ML backend for the uploaded asset.
      const jobRecord = await createJobApi({
        videoId: videoRecord.id,
        confThreshold,
        cosineDist,
        maxAge,
        nInit,
        targetClasses,
      });

      if (setSelectedJobId) setSelectedJobId(jobRecord.id);
      // Clear file selection state upon successful job submission
      setSelectedFile(null);
      setVideoRecord(null);
      setActivePage('workspace');
    } catch (err) {
      setErrorMessage('Something went wrong: ' + err.message);
    } finally {
      setIsSubmitting(false);
    }
  };

  const isBusy = isUploading || isSubmitting || isDeleting;
  const hasActiveVideo = Boolean(videoRecord || selectedFile);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
      {/* Header */}
      <div style={{ paddingBottom: '8px', borderBottom: '1px solid var(--border-subtle)' }}>
        <div className="font-mono" style={{ fontSize: '0.7rem', color: 'var(--accent-cyan)', letterSpacing: '0.1em', fontWeight: 600 }}>
          UPLOAD & CONFIGURE
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: '4px' }}>
          <h1 style={{ fontSize: '1.6rem', fontWeight: 800, color: 'var(--text-primary)' }}>
            Upload Video & Configure Tracking
          </h1>
          <div style={{ display: 'flex', gap: '10px' }}>
            <span className="badge badge-cyan">Mode: Real-Time Tracking</span>
            <span className={isBusy ? 'badge badge-processing' : 'badge badge-emerald'}>
              {isUploading ? '• Uploading' : isSubmitting ? '• Dispatching' : '• Ready'}
            </span>
          </div>
        </div>
      </div>

      {/* 2 Step Cards Layout */}
      <div style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(380px, 1fr))',
        gap: '24px',
        alignItems: 'start'
      }}>
        {/* Step 1: Video Source Asset Card */}
        <div className="glass-card glass-card-static" style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '20px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <span className="badge badge-cyan font-mono" style={{ fontSize: '0.65rem' }}>STEP 01</span>
              <h2 style={{ fontSize: '1.1rem', fontWeight: 700, color: 'var(--text-primary)' }}>
                1. Select Video
              </h2>
            </div>
            <span className={isUploading ? 'badge badge-processing' : hasActiveVideo ? 'badge badge-emerald' : 'badge badge-cyan'}>
              {isUploading ? '• Uploading' : hasActiveVideo ? '• Ready' : '• Standby'}
            </span>
          </div>

          <p style={{ color: 'var(--text-secondary)', fontSize: '0.82rem' }}>
            {hasActiveVideo
              ? 'Your video is ready for tracking. You can replace, deselect, or delete it below.'
              : 'Select or upload a video file (.mp4, .mov, .avi, .mkv) to track objects.'}
          </p>

          {/* Video Preview Box */}
          <div style={{
            position: 'relative',
            borderRadius: '8px',
            overflow: 'hidden',
            border: '1px solid var(--border-strong)',
            backgroundColor: '#000',
            aspectRatio: '16/9',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center'
          }}>
            {previewUrl ? (
              <video
                src={previewUrl}
                controls
                muted
                style={{ width: '100%', height: '100%', objectFit: 'contain' }}
              />
            ) : (
              <div style={{
                width: '100%',
                height: '100%',
                background: 'linear-gradient(180deg, rgba(0,0,0,0.4) 0%, rgba(0,0,0,0.95) 100%), #050505',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
                padding: '16px',
              }}>
                <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                  <span className="font-mono" style={{ fontSize: '0.7rem', color: 'var(--accent-cyan)', background: 'rgba(0,0,0,0.6)', padding: '2px 8px', borderRadius: '4px' }}>
                    AWAITING UPLOAD
                  </span>
                  <span className="badge badge-cyan">• STANDBY</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end' }}>
                  <div>
                    <div className="font-mono" style={{ fontSize: '0.85rem', fontWeight: 700, color: 'var(--text-primary)' }}>
                      {videoMeta.filename}
                    </div>
                    <div className="font-mono" style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
                      {videoMeta.totalFrames}
                    </div>
                  </div>
                  <span className="font-mono" style={{ fontSize: '0.72rem', color: 'var(--text-secondary)' }}>
                    {videoMeta.resolution} • {videoMeta.framerate}
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* Metadata Grid */}
          <div style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(4, 1fr)',
            gap: '8px',
            backgroundColor: 'var(--bg-elevated)',
            padding: '12px',
            borderRadius: '6px',
            textAlign: 'center'
          }}>
            <div>
              <div className="font-mono" style={{ fontSize: '0.62rem', color: 'var(--text-muted)' }}>RESOLUTION</div>
              <div className="font-mono" style={{ fontSize: '0.8rem', fontWeight: 700, color: 'var(--text-primary)' }}>{videoMeta.resolution}</div>
            </div>
            <div>
              <div className="font-mono" style={{ fontSize: '0.62rem', color: 'var(--text-muted)' }}>FRAMERATE</div>
              <div className="font-mono" style={{ fontSize: '0.8rem', fontWeight: 700, color: 'var(--text-primary)' }}>{videoMeta.framerate}</div>
            </div>
            <div>
              <div className="font-mono" style={{ fontSize: '0.62rem', color: 'var(--text-muted)' }}>DURATION</div>
              <div className="font-mono" style={{ fontSize: '0.8rem', fontWeight: 700, color: 'var(--accent-cyan)' }}>{videoMeta.duration}</div>
            </div>
            <div>
              <div className="font-mono" style={{ fontSize: '0.62rem', color: 'var(--text-muted)' }}>SIZE</div>
              <div className="font-mono" style={{ fontSize: '0.8rem', fontWeight: 700, color: 'var(--text-primary)' }}>{videoMeta.size}</div>
            </div>
          </div>

          {/* Feedback & Notice Banners */}
          {successNotice && (
            <div
              className="font-mono"
              style={{
                fontSize: '0.76rem',
                color: 'var(--accent-emerald)',
                backgroundColor: 'rgba(16, 185, 129, 0.12)',
                border: '1px solid rgba(16, 185, 129, 0.4)',
                borderRadius: '6px',
                padding: '10px 14px',
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
              }}
            >
              <span>{successNotice}</span>
            </div>
          )}

          {errorMessage && (
            <div
              className="font-mono"
              style={{
                fontSize: '0.75rem',
                color: 'var(--accent-rose)',
                backgroundColor: 'rgba(244, 63, 94, 0.1)',
                border: '1px solid rgba(244, 63, 94, 0.35)',
                borderRadius: '6px',
                padding: '10px 12px',
              }}
            >
              {errorMessage}
            </div>
          )}

          {/* Active Video Management Action Strip */}
          {hasActiveVideo && (
            <div style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: '12px',
              backgroundColor: 'rgba(255, 255, 255, 0.02)',
              border: '1px solid var(--border-subtle)',
              borderRadius: '8px',
              padding: '10px 14px',
              flexWrap: 'wrap',
            }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: '160px', flex: 1 }}>
                <span className={isServerAsset ? 'badge badge-cyan font-mono' : 'badge badge-processing font-mono'} style={{ fontSize: '0.62rem' }}>
                  {isServerAsset ? 'ON SERVER' : 'LOCAL'}
                </span>
                <EditableVideoName
                  videoId={videoRecord?.id}
                  name={videoMeta.filename}
                  fontSize="0.8rem"
                  onRenamed={(vidId, newName) => {
                    setVideoLibrary((prev) =>
                      prev.map((v) => (v.id === vidId ? { ...v, filename: newName } : v))
                    );
                    setVideoRecord((prev) => (prev ? { ...prev, filename: newName } : prev));
                  }}
                />
              </div>

              <div style={{ display: 'flex', gap: '8px', alignItems: 'center', flexShrink: 0 }}>
                {/* Deselect / remove from current session */}
                <button
                  type="button"
                  onClick={handleDeselect}
                  disabled={isBusy}
                  className="btn btn-secondary btn-sm font-mono"
                  style={{ fontSize: '0.72rem', padding: '5px 10px' }}
                  title="Remove from this form without deleting the file from server storage"
                >
                  <span>Deselect</span>
                </button>

                {/* Delete permanently from server storage */}
                <button
                  type="button"
                  onClick={confirmDeleteCurrent}
                  disabled={isBusy}
                  className="btn btn-sm font-mono"
                  style={{
                    fontSize: '0.72rem',
                    padding: '5px 12px',
                    backgroundColor: 'rgba(244, 63, 94, 0.15)',
                    border: '1px solid rgba(244, 63, 94, 0.45)',
                    color: 'var(--accent-rose)',
                    cursor: 'pointer',
                    borderRadius: '6px',
                    fontWeight: 600,
                  }}
                  title="Permanently remove this video file from server uploads"
                >
                  <span>Delete from Uploads</span>
                </button>
              </div>
            </div>
          )}

          {/* Drag & Drop Upload / Replace Zone */}
          <label
            onClick={(e) => {
              if (!isAuthenticated) {
                e.preventDefault();
                onRequireAuth?.(
                  'Log in or create an account to upload videos and run multi-object tracking.',
                  'ingest',
                  'Sign In Required'
                );
              }
            }}
            onDragOver={(e) => {
              if (!isAuthenticated) e.preventDefault();
            }}
            onDrop={(e) => {
              if (!isAuthenticated) {
                e.preventDefault();
                onRequireAuth?.(
                  'Log in or create an account to upload videos and run multi-object tracking.',
                  'ingest',
                  'Sign In Required'
                );
              }
            }}
            style={{
            border: '2px dashed var(--border-strong)',
            borderRadius: '8px',
            padding: '20px',
            textAlign: 'center',
            cursor: isBusy ? 'not-allowed' : 'pointer',
            backgroundColor: 'rgba(255, 255, 255, 0.02)',
            transition: 'border-color 0.2s ease',
            display: 'block'
          }}>
            <input type="file" accept="video/*" onChange={handleFileChange} disabled={isBusy} style={{ display: 'none' }} />
            <div style={{ fontWeight: 600, fontSize: '0.88rem', color: 'var(--text-primary)' }}>
              {hasActiveVideo ? 'Replace Video File' : 'Select Video File'}
            </div>
            <div style={{ fontSize: '0.75rem', color: 'var(--text-secondary)', marginTop: '4px' }}>
              {hasActiveVideo
                ? `Click or drop a different clip to replace "${videoMeta.filename}"`
                : 'Drag and drop a video here or click to browse (.mp4, .mov, .avi, .mkv up to 500 MB)'}
            </div>
          </label>

          {/* Previous Uploads Library Collapsible Section */}
          {videoLibrary.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <button
                type="button"
                onClick={() => setShowLibrary(!showLibrary)}
                className="btn btn-secondary font-mono"
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  padding: '8px 14px',
                  fontSize: '0.78rem',
                  width: '100%',
                }}
              >
                <span>Choose from Uploaded Videos Library ({videoLibrary.length})</span>
                <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>{showLibrary ? 'Hide' : 'Show'}</span>
              </button>

              {showLibrary && (
                <div style={{
                  backgroundColor: 'var(--bg-elevated)',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: '8px',
                  padding: '12px',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: '8px',
                  maxHeight: '220px',
                  overflowY: 'auto'
                }}>
                  {videoLibrary.map((vid) => {
                    const isSelected = videoRecord?.id === vid.id;
                    return (
                      <div
                        key={vid.id}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          padding: '8px 12px',
                          backgroundColor: isSelected ? 'rgba(0, 229, 255, 0.08)' : 'rgba(255, 255, 255, 0.02)',
                          border: isSelected ? '1px solid var(--accent-cyan)' : '1px solid var(--border-subtle)',
                          borderRadius: '6px',
                          gap: '10px'
                        }}
                      >
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <EditableVideoName
                            videoId={vid.id}
                            name={vid.filename}
                            fontSize="0.78rem"
                            color={isSelected ? 'var(--accent-cyan)' : 'var(--text-primary)'}
                            onRenamed={(vidId, newName) => {
                              setVideoLibrary((prev) =>
                                prev.map((v) => (v.id === vidId ? { ...v, filename: newName } : v))
                              );
                              if (videoRecord?.id === vidId) {
                                setVideoRecord((prev) => (prev ? { ...prev, filename: newName } : prev));
                              }
                            }}
                          />
                          <div className="font-mono" style={{ fontSize: '0.66rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                            {vid.width && vid.height ? `${vid.width}×${vid.height}` : ''} {vid.fps ? `• ${Number(vid.fps).toFixed(1)} FPS` : ''} • {formatBytes(vid.file_size)}
                          </div>
                        </div>

                        <div style={{ display: 'flex', gap: '6px', alignItems: 'center', flexShrink: 0 }}>
                          <button
                            type="button"
                            onClick={() => handleSelectFromLibrary(vid)}
                            className={`btn btn-sm font-mono ${isSelected ? 'btn-cyan' : 'btn-secondary'}`}
                            style={{ fontSize: '0.68rem', padding: '4px 10px' }}
                            disabled={isSelected}
                          >
                            {isSelected ? 'Active' : 'Select'}
                          </button>
                          <button
                            type="button"
                            onClick={(e) => confirmDeleteSpecific(vid, e)}
                            disabled={isDeleting}
                            className="btn btn-sm"
                            style={{
                              fontSize: '0.68rem',
                              padding: '4px 8px',
                              backgroundColor: 'rgba(244, 63, 94, 0.15)',
                              border: '1px solid rgba(244, 63, 94, 0.4)',
                              color: 'var(--accent-rose)',
                              borderRadius: '4px',
                              cursor: 'pointer'
                            }}
                            title={`Permanently delete ${vid.filename} from server`}
                          >
                            Delete
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Step 2: Pipeline Parameters Card */}
        <div className="glass-card glass-card-static" style={{ padding: '24px', display: 'flex', flexDirection: 'column', gap: '20px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
              <span className="badge badge-cyan font-mono" style={{ fontSize: '0.65rem' }}>STEP 02</span>
              <h2 style={{ fontSize: '1.1rem', fontWeight: 700, color: 'var(--text-primary)' }}>
                2. Tracking Settings
              </h2>
            </div>
            <span className="badge badge-cyan">YOLOv8 + DeepSORT</span>
          </div>

          <p style={{ color: 'var(--text-secondary)', fontSize: '0.82rem' }}>
            Configure object detection sensitivity and spatial-temporal tracking association.
          </p>

          {/* Slider 1: Confidence Threshold */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', backgroundColor: 'var(--bg-elevated)', padding: '16px', borderRadius: '8px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <label style={{ fontWeight: 600, fontSize: '0.88rem', color: 'var(--text-primary)' }}>
                Detection Sensitivity
              </label>
              <span className="font-mono" style={{ fontSize: '0.95rem', fontWeight: 700, color: 'var(--accent-cyan)' }}>
                {confThreshold.toFixed(2)} <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>/ 1.00</span>
              </span>
            </div>
            <input
              type="range"
              min="0.10"
              max="0.95"
              step="0.05"
              value={confThreshold}
              onChange={(e) => setConfThreshold(parseFloat(e.target.value))}
              style={{ accentColor: 'var(--accent-cyan)', cursor: 'pointer', width: '100%' }}
            />
            <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
              Minimum detection confidence score to register an object bounding box. Higher values detect fewer objects but with more certainty.
            </span>
          </div>

          {/* Slider 2: Tracking Strictness */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', backgroundColor: 'var(--bg-elevated)', padding: '16px', borderRadius: '8px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <label style={{ fontWeight: 600, fontSize: '0.88rem', color: 'var(--text-primary)' }}>
                Tracking Strictness
              </label>
              <span className="font-mono" style={{ fontSize: '0.95rem', fontWeight: 700, color: 'var(--accent-cyan)' }}>
                {cosineDist.toFixed(2)} <span style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>dist</span>
              </span>
            </div>
            <input
              type="range"
              min="0.05"
              max="0.50"
              step="0.05"
              value={cosineDist}
              onChange={(e) => setCosineDist(parseFloat(e.target.value))}
              style={{ accentColor: 'var(--accent-cyan)', cursor: 'pointer', width: '100%' }}
            />
            <span style={{ fontSize: '0.75rem', color: 'var(--text-secondary)' }}>
              Appearance Re-ID matching threshold for identity persistence.
            </span>
          </div>

          {/* Target Tracking Classes */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px', backgroundColor: 'var(--bg-elevated)', padding: '16px', borderRadius: '8px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <label style={{ fontWeight: 600, fontSize: '0.88rem', color: 'var(--text-primary)' }}>
                Target Tracking Classes
              </label>
              <span className="badge badge-cyan font-mono" style={{ fontSize: '0.65rem' }}>
                {targetClassPreset === 'surveillance' ? 'Multi-Class (8)' : targetClassPreset === 'person' ? 'Pedestrians (1)' : targetClassPreset === 'vehicles' ? 'Vehicles (5)' : 'All 80 Classes'}
              </span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: '6px' }}>
              {[
                { id: 'surveillance', label: 'Surveillance Suite', desc: 'People, Cars, Bags' },
                { id: 'person', label: 'Pedestrians', desc: 'Person (Class 0)' },
                { id: 'vehicles', label: 'Vehicles', desc: 'Cars, Trucks, Bikes' },
              ].map((preset) => (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => setTargetClassPreset(preset.id)}
                  className="font-mono"
                  style={{
                    padding: '8px 6px',
                    borderRadius: '6px',
                    border: targetClassPreset === preset.id ? '1px solid var(--accent-cyan)' : '1px solid var(--border-subtle)',
                    backgroundColor: targetClassPreset === preset.id ? 'rgba(0, 229, 255, 0.12)' : 'rgba(255, 255, 255, 0.02)',
                    color: targetClassPreset === preset.id ? 'var(--accent-cyan)' : 'var(--text-secondary)',
                    cursor: 'pointer',
                    textAlign: 'center',
                    transition: 'all 0.15s ease',
                  }}
                >
                  <div style={{ fontWeight: 700, fontSize: '0.72rem' }}>{preset.label}</div>
                  <div style={{ fontSize: '0.6rem', color: 'var(--text-muted)', marginTop: '2px' }}>{preset.desc}</div>
                </button>
              ))}
            </div>
          </div>

          {/* Advanced Tuning Accordion */}
          <div style={{ border: '1px solid var(--border-subtle)', borderRadius: '6px', overflow: 'hidden' }}>
            <button
              onClick={() => setShowAdvanced(!showAdvanced)}
              style={{
                width: '100%',
                padding: '12px 16px',
                background: 'var(--bg-elevated)',
                border: 'none',
                color: 'var(--text-primary)',
                fontWeight: 600,
                fontSize: '0.82rem',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                cursor: 'pointer'
              }}
            >
              <span>
                {showAdvanced ? '[-]' : '[+]'} Advanced Tuning (Max Track Age, Initial Hits)
              </span>
              <span className="font-mono" style={{ fontSize: '0.7rem', color: 'var(--text-muted)' }}>Default preset</span>
            </button>
            {showAdvanced && (
              <div style={{ padding: '16px', display: 'flex', flexDirection: 'column', gap: '12px', background: 'var(--bg-card)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>Max Track Age (frames):</span>
                  <span className="font-mono" style={{ fontWeight: 700, color: 'var(--text-primary)' }}>{maxAge}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <span style={{ fontSize: '0.8rem', color: 'var(--text-secondary)' }}>Initial Hits Required:</span>
                  <span className="font-mono" style={{ fontWeight: 700, color: 'var(--text-primary)' }}>{nInit}</span>
                </div>
              </div>
            )}
          </div>

          {/* Source Summary */}
          <div style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            backgroundColor: 'var(--bg-elevated)',
            padding: '12px 16px',
            borderRadius: '6px',
            fontSize: '0.8rem'
          }}>
            <div style={{ color: 'var(--text-secondary)' }}>
              <span>
                Source: <strong>{videoMeta.resolution}</strong> • <strong>{videoMeta.framerate}</strong>
              </span>
            </div>
            <span className="badge badge-emerald font-mono">
              {videoMeta.frameCount ? `${Number(videoMeta.frameCount).toLocaleString()} FRAMES` : 'NO CLIP'}
            </span>
          </div>

          {/* Rate Limiting Disclosure & Interactive Toggle */}
          <RateLimitToggle
            ruleId="video_ingest"
            customNotice="Batch Video Processing: You can submit up to 10 video processing jobs per hour."
          />

          {/* Submit Button */}
          <button
            type="button"
            onClick={(e) => {
              if (!isAuthenticated) {
                onRequireAuth?.(
                  'Log in or create an account to upload videos and start tracking jobs.',
                  'ingest',
                  'Sign In Required'
                );
                return;
              }
              handleSubmit(e);
            }}
            disabled={isAuthenticated && (isBusy || !videoRecord)}
            className="btn btn-cyan"
            style={{
              width: '100%',
              padding: '14px',
              fontSize: '0.95rem',
              letterSpacing: '0.02em',
              marginTop: '4px'
            }}
          >
            {isSubmitting ? (
              <span>Dispatching Job to Queue...</span>
            ) : isUploading ? (
              <span>Uploading Asset...</span>
            ) : !videoRecord ? (
              <span>Select a video to continue</span>
            ) : (
              <span>Start Tracking</span>
            )}
          </button>

          {!isServerAsset && videoRecord && (
            <div
              className="font-mono"
              style={{
                fontSize: '0.7rem',
                color: 'var(--accent-amber)',
                backgroundColor: 'rgba(245, 158, 11, 0.1)',
                border: '1px solid rgba(245, 158, 11, 0.35)',
                borderRadius: '6px',
                padding: '8px 12px',
              }}
            >
              Backend unreachable: the asset was kept locally. Tracking will run in offline preview mode.
            </div>
          )}
        </div>
      </div>

      {/* Confirmation Modal for Permanent Video Deletion */}
      <ConfirmModal
        isOpen={showDeleteModal}
        title="Delete Video from Uploads"
        message={`Are you sure you want to permanently delete "${videoToDelete?.filename || videoToDelete?.name || videoMeta.filename}" from the server? This will remove the video file from disk storage and delete any associated tracking results.`}
        confirmText={isDeleting ? 'Deleting Video...' : 'Delete Video File'}
        cancelText="Cancel"
        isDestructive={true}
        isBusy={isDeleting}
        onCancel={() => {
          setShowDeleteModal(false);
          setVideoToDelete(null);
        }}
        onConfirm={handleDeleteConfirmed}
      />
    </div>
  );
}
