import React, { useState, useEffect, useCallback } from 'react';
import Sidebar from './components/Sidebar';
import TopHeader from './components/TopHeader';

import CommandCenter from './pages/CommandCenter';
import UploadIngest from './pages/UploadIngest';
import DetectionWorkspace from './pages/DetectionWorkspace';
import LiveStreamWorkspace from './pages/LiveStreamWorkspace';
import CCTVWorkspace from './pages/CCTVWorkspace';
import MOT17Benchmark from './pages/MOT17Benchmark';
import JobHistory from './pages/JobHistory';
import Profile from './pages/Profile';
import Login from './pages/Login';

import {
  getCurrentUserApi,
  getToken,
  logoutApi,
  getHealthApi,
  getStorageUsageApi,
} from './api/client';
import RateLimitToggle from './components/RateLimitToggle';
import ConfirmModal from './components/ConfirmModal';

function SettingsView() {
  const [healthInfo, setHealthInfo] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [storageInfo, setStorageInfo] = useState(null);
  const [refreshingStorage, setRefreshingStorage] = useState(false);

  const loadStorage = useCallback(async (force = false) => {
    if (force) setRefreshingStorage(true);
    const data = await getStorageUsageApi(force);
    if (data) setStorageInfo(data);
    setRefreshingStorage(false);
  }, []);

  useEffect(() => {
    let cancelled = false;
    getHealthApi().then((data) => {
      if (!cancelled) {
        setHealthInfo(data);
        setIsLoading(false);
      }
    });
    loadStorage(false);
    return () => {
      cancelled = true;
    };
  }, [loadStorage]);



  const status = healthInfo?.status === 'ok' ? 'Online' : (isLoading ? 'Checking...' : 'Disconnected');
  const version = healthInfo?.version ? `v${healthInfo.version}` : '--';

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '24px' }}>
      {/* System & Hardware Overview */}
      <div className="glass-card" style={{ padding: '28px' }}>
        <h1 style={{ fontSize: '1.4rem', fontWeight: 800, color: 'var(--text-primary)', marginBottom: '6px' }}>
          System Settings &amp; Status
        </h1>
        <p style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>
          Platform health status, cloud storage quota, and security policies.
        </p>
        <div style={{ marginTop: '20px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
          <div style={{ padding: '14px', background: 'var(--bg-elevated)', borderRadius: '6px' }}>
            <span style={{ fontWeight: 600 }}>Backend Status:</span>{' '}
            <span className={`badge ${healthInfo?.status === 'ok' ? 'badge-emerald' : 'badge-failed'}`}>
              • {status} ({version})
            </span>
          </div>
        </div>
      </div>

      {/* Cloudflare R2 / Object Storage & 9 GB Free-Tier Monitor */}
      <div className="glass-card" style={{ padding: '28px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
          <div>
            <div className="font-mono" style={{ fontSize: '0.68rem', color: 'var(--accent-cyan)', letterSpacing: '0.08em', fontWeight: 700, marginBottom: '4px' }}>
              CLOUD OBJECT STORAGE &amp; QUOTA MONITOR
            </div>
            <h2 style={{ fontSize: '1.25rem', fontWeight: 800, color: 'var(--text-primary)' }}>
              {storageInfo?.backend === 'cloudflare_r2' ? 'Cloudflare R2 Storage' : 'Local Disk Storage (R2 Ready)'}
            </h2>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.82rem', marginTop: '4px' }}>
              Tracks bucket consumption against the 10 GB free-tier limit and triggers automatic alerts at {storageInfo?.warning_threshold_gb ?? 9} GB.
            </p>
          </div>
          <button
            type="button"
            onClick={() => loadStorage(true)}
            disabled={refreshingStorage}
            className="btn-secondary"
            style={{ padding: '8px 14px', fontSize: '0.78rem', cursor: 'pointer' }}
          >
            {refreshingStorage ? 'Refreshing...' : 'Refresh Usage'}
          </button>
        </div>

        {storageInfo ? (
          <div style={{ marginTop: '18px', display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {storageInfo.is_warning && (
              <div
                style={{
                  padding: '12px 16px',
                  borderRadius: '8px',
                  backgroundColor: 'rgba(245, 158, 11, 0.12)',
                  border: '1px solid rgba(245, 158, 11, 0.45)',
                  color: 'var(--accent-amber)',
                  fontSize: '0.84rem',
                  fontWeight: 600,
                }}
              >
                Warning: {storageInfo.warning_message}
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.82rem', color: 'var(--text-secondary)' }}>
              <span>
                Used: <strong className="font-mono" style={{ color: 'var(--text-primary)' }}>{storageInfo.used_gb.toFixed(2)} GB</strong> / {storageInfo.limit_gb.toFixed(0)} GB ({storageInfo.percent_used}%)
              </span>
              <span className="font-mono">
                {storageInfo.object_count} objects • Bucket: {storageInfo.bucket}
              </span>
            </div>

            <div style={{ height: '10px', width: '100%', backgroundColor: 'var(--bg-elevated)', borderRadius: '6px', overflow: 'hidden', border: '1px solid var(--border-subtle)' }}>
              <div
                style={{
                  height: '100%',
                  width: `${Math.min(100, storageInfo.percent_used)}%`,
                  backgroundColor: storageInfo.is_warning ? 'var(--accent-amber)' : 'var(--accent-cyan)',
                  transition: 'width 0.3s ease',
                }}
              />
            </div>
          </div>
        ) : (
          <div style={{ marginTop: '14px', fontSize: '0.82rem', color: 'var(--text-muted)' }}>
            Loading storage metrics...
          </div>
        )}
      </div>

      {/* Enterprise Rate Limiting & Abuse Prevention Administration Matrix */}
      <div className="glass-card" style={{ padding: '28px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', flexWrap: 'wrap', gap: '12px' }}>
          <div>
            <div className="font-mono" style={{ fontSize: '0.68rem', color: 'var(--accent-cyan)', letterSpacing: '0.08em', fontWeight: 700, marginBottom: '4px' }}>
              SECURITY & ABUSE PREVENTION
            </div>
            <h2 style={{ fontSize: '1.25rem', fontWeight: 800, color: 'var(--text-primary)' }}>
              Enterprise API Rate Limiting Matrix
            </h2>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.82rem', marginTop: '4px' }}>
              Sliding window counters and concurrency slot throttles protect GPU VRAM, real-time video streaming, and authentication endpoints against abuse.
            </p>
          </div>
          <span
            className="font-mono"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              padding: '4px 10px',
              borderRadius: '16px',
              border: '1px solid rgba(0, 229, 255, 0.35)',
              backgroundColor: 'rgba(0, 229, 255, 0.1)',
              color: 'var(--accent-cyan)',
              fontSize: '0.7rem',
              fontWeight: 700,
            }}
          >
            <span
              style={{
                width: '6px',
                height: '6px',
                borderRadius: '50%',
                backgroundColor: 'var(--accent-cyan)',
                boxShadow: '0 0 8px var(--accent-cyan)',
              }}
            />
            ALL ENDPOINTS PROTECTED
          </span>
        </div>

        <div style={{ marginTop: '20px', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))', gap: '16px' }}>
          <RateLimitToggle ruleId="auth_signin" customNotice="OTP Authentication: You can only make 5 requests per minute." />
          <RateLimitToggle ruleId="password_management" customNotice="Password Reset: You can only make 3 requests within 15 minutes." />
          <RateLimitToggle ruleId="live_streaming" customNotice="Live Stream & CCTV Feeds: Max 2 concurrent active video streams on Free tier." />
          <RateLimitToggle ruleId="video_ingest" customNotice="Batch Video Processing: You can submit up to 10 video processing jobs per hour." />
          <RateLimitToggle ruleId="benchmark_runs" customNotice="MOT17 Benchmark Suite: You can only execute 2 runs within 10 minutes." />
          <RateLimitToggle ruleId="telemetry_reads" customNotice="Telemetry Polling: You can make up to 120 polling requests per minute." />
        </div>
      </div>

    </div>
  );
}


export default function App() {
  const [activePage, setActivePage] = useState('dashboard');
  const [selectedJobId, setSelectedJobId] = useState(null);
  const [uploadedVideoUrl, setUploadedVideoUrl] = useState(null);
  const [clonedConfig, setClonedConfig] = useState(null);

  // Authentication state
  const [user, setUser] = useState(null);
  const [isAuthResolved, setIsAuthResolved] = useState(false);
  // Why the restore failed, surfaced on the login screen (e.g. backend down).
  const [authNotice, setAuthNotice] = useState('');
  const [storageWarning, setStorageWarning] = useState(null);
  const [dismissedStorageWarning, setDismissedStorageWarning] = useState(false);
  const [isLogoutConfirmOpen, setIsLogoutConfirmOpen] = useState(false);
  const [isLoggingOut, setIsLoggingOut] = useState(false);

  useEffect(() => {
    if (!user) {
      setStorageWarning(null);
      return;
    }
    let cancelled = false;
    getStorageUsageApi(false).then((info) => {
      if (!cancelled && info?.is_warning) {
        setStorageWarning(info);
      } else if (!cancelled) {
        setStorageWarning(null);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [user, activePage]);

  const handleCloneJob = useCallback((jobConfig) => {
    setClonedConfig(jobConfig);
    setActivePage('ingest');
  }, []);

  // Restore the session from the persisted JWT on mount.
  useEffect(() => {
    let cancelled = false;

    const bootstrapAuth = async () => {
      const token = getToken();

      if (!token) {
        if (cancelled) return;
        setUser(null);
        setAuthNotice('');
        setActivePage('login');
        setIsAuthResolved(true);
        return;
      }

      // The gate below must always lift: a dead or booting backend used to
      // throw out of this await and leave the app on "Restoring session..."
      // forever. Distinguish "token rejected" (log out) from "backend
      // unreachable" (keep the token, show why).
      try {
        const profile = await getCurrentUserApi();
        if (cancelled) return;

        if (profile) {
          setUser(profile);
          setAuthNotice('');
          setActivePage('dashboard');
        } else {
          // Token was rejected (expired / revoked) -> force a fresh sign in.
          await logoutApi();
          if (cancelled) return;
          setUser(null);
          setAuthNotice('Your session expired. Please sign in again.');
          setActivePage('login');
        }
      } catch (err) {
        if (cancelled) return;
        console.warn('Session restore failed:', err.message);
        setUser(null);
        setAuthNotice(err.message || 'Could not reach the backend.');
        setActivePage('login');
      } finally {
        if (!cancelled) setIsAuthResolved(true);
      }
    };

    bootstrapAuth();

    const handleUnauthorized = () => {
      logoutApi();
      setUser(null);
      setSelectedJobId(null);
      setUploadedVideoUrl(null);
      setAuthNotice('Your session has expired. Please sign in again.');
      setActivePage('login');
    };

    window.addEventListener('mot:unauthorized', handleUnauthorized);

    return () => {
      cancelled = true;
      window.removeEventListener('mot:unauthorized', handleUnauthorized);
    };
  }, []);

  const handleAuthenticated = useCallback((profile) => {
    setUser(profile);
    setAuthNotice('');
    setActivePage('dashboard');
  }, []);

  const handleLogout = useCallback(async () => {
    await logoutApi();
    setUser(null);
    setSelectedJobId(null);
    setUploadedVideoUrl(null);
    setClonedConfig(null);
    setAuthNotice('');
    setStorageWarning(null);
    setDismissedStorageWarning(false);
    setActivePage('login');
  }, []);

  const requestLogout = useCallback(() => {
    setIsLogoutConfirmOpen(true);
  }, []);

  const confirmLogout = useCallback(async () => {
    setIsLoggingOut(true);
    try {
      await handleLogout();
    } finally {
      setIsLoggingOut(false);
      setIsLogoutConfirmOpen(false);
    }
  }, [handleLogout]);

  const isAuthenticated = Boolean(user);

  const renderPage = () => {
    // Gate every protected page behind an active session.
    if (!isAuthenticated) {
      return (
        <Login
          setActivePage={setActivePage}
          onAuthenticated={handleAuthenticated}
          notice={authNotice}
        />
      );
    }

    switch (activePage) {
      case 'dashboard':
        return (
          <CommandCenter
            setActivePage={setActivePage}
            setSelectedJobId={setSelectedJobId}
            onCloneJob={handleCloneJob}
          />
        );
      case 'ingest':
      case 'upload':
        return (
          <UploadIngest
            setActivePage={setActivePage}
            setSelectedJobId={setSelectedJobId}
            setUploadedVideoUrl={setUploadedVideoUrl}
            clonedConfig={clonedConfig}
            setClonedConfig={setClonedConfig}
            userPreferences={user?.preferences}
          />
        );
      case 'live':
        return <LiveStreamWorkspace />;
      case 'cctv':
        return <CCTVWorkspace />;
      case 'workspace':
      case 'results':
        return (
          <DetectionWorkspace
            selectedJobId={selectedJobId}
            setSelectedJobId={setSelectedJobId}
            uploadedVideoUrl={uploadedVideoUrl}
            onCloneJob={handleCloneJob}
            setActivePage={setActivePage}
          />
        );
      case 'benchmark':
        return <MOT17Benchmark />;
      case 'history':
        return (
          <JobHistory
            setActivePage={setActivePage}
            setSelectedJobId={setSelectedJobId}
            onCloneJob={handleCloneJob}
          />
        );
      case 'login':
        return (
          <Login
            setActivePage={setActivePage}
            onAuthenticated={handleAuthenticated}
            notice={authNotice}
          />
        );
      case 'profile':
        return (
          <Profile
            user={user}
            onLogout={handleLogout}
            onRequestLogout={requestLogout}
            onUserUpdated={setUser}
          />
        );
      case 'config':
      case 'settings':
        return <SettingsView />;
      default:
        return (
          <CommandCenter
            setActivePage={setActivePage}
            setSelectedJobId={setSelectedJobId}
            onCloneJob={handleCloneJob}
          />
        );
    }
  };

  if (!isAuthResolved) {
    return (
      <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100vh' }}>
        <div className="font-mono" style={{ color: 'var(--text-secondary)', fontSize: '0.85rem' }}>
          Restoring session...
        </div>
      </div>
    );
  }

  return (
    <div className="app-layout">
      {/* Left Vertical Sidebar */}
      <Sidebar
        activePage={activePage}
        setActivePage={setActivePage}
        user={user}
        onLogout={requestLogout}
      />

      {/* Main Right Content Workspace */}
      <div className="main-wrapper">
        <TopHeader activePage={activePage} setActivePage={setActivePage} />
        <main className="page-content">
          {isAuthenticated && storageWarning?.is_warning && !dismissedStorageWarning && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '12px',
                padding: '12px 16px',
                marginBottom: '18px',
                borderRadius: '8px',
                backgroundColor: 'rgba(245, 158, 11, 0.14)',
                border: '1px solid rgba(245, 158, 11, 0.45)',
                color: 'var(--accent-amber)',
                fontSize: '0.84rem',
                fontWeight: 600,
                flexWrap: 'wrap',
              }}
            >
              <span>Warning: {storageWarning.warning_message}</span>
              <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                <button
                  type="button"
                  onClick={() => setActivePage('history')}
                  style={{
                    padding: '5px 10px',
                    borderRadius: '6px',
                    border: '1px solid rgba(245, 158, 11, 0.5)',
                    backgroundColor: 'rgba(245, 158, 11, 0.2)',
                    color: 'var(--text-primary)',
                    fontSize: '0.75rem',
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  Manage Storage
                </button>
                <button
                  type="button"
                  onClick={() => setDismissedStorageWarning(true)}
                  style={{
                    background: 'none',
                    border: 'none',
                    color: 'var(--text-muted)',
                    cursor: 'pointer',
                    fontSize: '0.8rem',
                  }}
                >
                  Dismiss
                </button>
              </div>
            </div>
          )}
          {renderPage()}
        </main>
      </div>

      <ConfirmModal
        isOpen={isLogoutConfirmOpen}
        title="Sign Out"
        message="Are you sure you want to log out? You will need to sign in again to access your workspace."
        confirmLabel="Sign Out"
        cancelText="Cancel"
        isDestructive={true}
        isBusy={isLoggingOut}
        onConfirm={confirmLogout}
        onCancel={() => setIsLogoutConfirmOpen(false)}
      />
    </div>
  );
}
