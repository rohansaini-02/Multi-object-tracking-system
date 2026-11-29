import React, { useState, useEffect, useCallback } from 'react';
import Sidebar from './components/Sidebar';
import TopHeader from './components/TopHeader';

import Dashboard from './pages/Dashboard';
import UploadVideo from './pages/UploadVideo';
import TrackingViewer from './pages/TrackingViewer';
import LiveWebcamMOT from './pages/LiveWebcamMOT';
import CCTVLiveTracking from './pages/CCTVLiveTracking';
import MOT17Benchmark from './pages/MOT17Benchmark';
import History from './pages/History';
import Settings from './pages/Settings';
import Profile from './pages/Profile';
import Login from './pages/Login';

import {
  getCurrentUserApi,
  getToken,
  logoutApi,
  getStorageUsageApi,
} from './api/client';
import ConfirmModal from './components/ConfirmModal';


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
          <Dashboard
            setActivePage={setActivePage}
            setSelectedJobId={setSelectedJobId}
            onCloneJob={handleCloneJob}
          />
        );
      case 'ingest':
      case 'upload':
        return (
          <UploadVideo
            setActivePage={setActivePage}
            setSelectedJobId={setSelectedJobId}
            setUploadedVideoUrl={setUploadedVideoUrl}
            clonedConfig={clonedConfig}
            setClonedConfig={setClonedConfig}
            userPreferences={user?.preferences}
          />
        );
      case 'live':
        return <LiveWebcamMOT />;
      case 'cctv':
        return <CCTVLiveTracking />;
      case 'workspace':
      case 'results':
        return (
          <TrackingViewer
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
          <History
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
        return <Settings />;
      default:
        return (
          <Dashboard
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
