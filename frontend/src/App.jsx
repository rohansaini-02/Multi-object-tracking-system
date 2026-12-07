import React, { useState, useEffect, useCallback, useRef } from 'react';
import Sidebar from './components/Sidebar';
import TopHeader from './components/TopHeader';

import Dashboard, { prefetchDashboardTelemetry, clearDashboardCache } from './pages/Dashboard';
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
import AuthPromptModal from './components/AuthPromptModal';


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
  const [authPrompt, setAuthPrompt] = useState({ isOpen: false, title: '', message: '', redirectPage: null });
  const [postLoginPage, setPostLoginPage] = useState(null);
  const [isSidebarOpen, setIsSidebarOpen] = useState(true);
  const pageContentRef = useRef(null);

  useEffect(() => {
    if (pageContentRef.current) {
      pageContentRef.current.scrollTop = 0;
    }
  }, [activePage]);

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
    if (!user) {
      setAuthPrompt({
        isOpen: true,
        title: 'Demo Action Restricted',
        message: 'Shared sample demo runs cannot be cloned or re-run in guest mode. Log in or create an account to upload videos and run your own tracking jobs.',
        redirectPage: 'ingest',
      });
      return;
    }
    setClonedConfig(jobConfig);
    setActivePage('ingest');
  }, [user]);

  // Restore the session from the persisted JWT on mount.
  useEffect(() => {
    let cancelled = false;

    const bootstrapAuth = async () => {
      const token = getToken();

      if (!token) {
        if (cancelled) return;
        setUser(null);
        setAuthNotice('');
        setActivePage('dashboard');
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
          prefetchDashboardTelemetry();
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
    prefetchDashboardTelemetry();
    setUser(profile);
    setAuthNotice('');
    setActivePage(postLoginPage || 'dashboard');
    setPostLoginPage(null);
  }, [postLoginPage]);

  const requireAuth = useCallback((message, redirectPage = null, title = 'Sign In Required') => {
    setAuthPrompt({
      isOpen: true,
      title,
      message: message || 'Please log in or create an account to use this feature.',
      redirectPage,
    });
  }, []);

  const handleLogout = useCallback(async () => {
    await logoutApi();
    clearDashboardCache();
    setUser(null);
    setSelectedJobId(null);
    setUploadedVideoUrl(null);
    setClonedConfig(null);
    setAuthNotice('');
    setStorageWarning(null);
    setDismissedStorageWarning(false);
    setActivePage('dashboard');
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
    // Only Profile and Settings are strictly gated behind authentication.
    if (!isAuthenticated && (activePage === 'profile' || activePage === 'config' || activePage === 'settings')) {
      return (
        <Login
          setActivePage={setActivePage}
          onAuthenticated={handleAuthenticated}
          notice={authNotice || 'Please sign in to access your Profile and Settings.'}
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
            isAuthenticated={isAuthenticated}
            onRequireAuth={requireAuth}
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
            isAuthenticated={isAuthenticated}
            onRequireAuth={requireAuth}
          />
        );
      case 'live':
        return (
          <LiveWebcamMOT
            isAuthenticated={isAuthenticated}
            onRequireAuth={requireAuth}
          />
        );
      case 'cctv':
        return (
          <CCTVLiveTracking
            isAuthenticated={isAuthenticated}
            onRequireAuth={requireAuth}
          />
        );
      case 'workspace':
      case 'results':
        return (
          <TrackingViewer
            selectedJobId={selectedJobId}
            setSelectedJobId={setSelectedJobId}
            uploadedVideoUrl={uploadedVideoUrl}
            onCloneJob={handleCloneJob}
            setActivePage={setActivePage}
            isAuthenticated={isAuthenticated}
            onRequireAuth={requireAuth}
          />
        );
      case 'benchmark':
        return (
          <MOT17Benchmark
            isAuthenticated={isAuthenticated}
            onRequireAuth={requireAuth}
          />
        );
      case 'history':
        return (
          <History
            setActivePage={setActivePage}
            setSelectedJobId={setSelectedJobId}
            onCloneJob={handleCloneJob}
            isAuthenticated={isAuthenticated}
            onRequireAuth={requireAuth}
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
        isOpen={isSidebarOpen}
      />

      {/* Seam Toggle Button (< / >) centered on the right border of the navbar */}
      <div style={{ position: 'relative', width: 0, height: '100vh', zIndex: 30, flexShrink: 0 }}>
        <button
          type="button"
          onClick={() => setIsSidebarOpen((prev) => !prev)}
          title={isSidebarOpen ? 'Hide navigation bar' : 'Show navigation bar'}
          aria-label={isSidebarOpen ? 'Hide navigation bar' : 'Show navigation bar'}
          style={{
            position: 'absolute',
            top: '50%',
            left: 0,
            transform: isSidebarOpen ? 'translate(-50%, -50%)' : 'translate(6px, -50%)',
            width: '24px',
            height: '40px',
            borderRadius: '999px',
            border: '1px solid #2E2E35',
            backgroundColor: '#0A0A0E',
            color: 'var(--text-primary)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            cursor: 'pointer',
            boxShadow: '0 4px 12px rgba(0, 0, 0, 0.7)',
            transition: 'transform 0.2s cubic-bezier(0.16, 1, 0.3, 1), border-color 0.15s ease, color 0.15s ease, background-color 0.15s ease',
          }}
          onMouseEnter={(e) => {
            e.currentTarget.style.borderColor = 'var(--border-cyan)';
            e.currentTarget.style.backgroundColor = '#07161A';
            e.currentTarget.style.color = 'var(--accent-cyan)';
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.borderColor = '#2E2E35';
            e.currentTarget.style.backgroundColor = '#0A0A0E';
            e.currentTarget.style.color = 'var(--text-primary)';
          }}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            {isSidebarOpen ? (
              <polyline points="15 18 9 12 15 6" />
            ) : (
              <polyline points="9 18 15 12 9 6" />
            )}
          </svg>
        </button>
      </div>

      {/* Main Right Content Workspace */}
      <div className="main-wrapper">
        <TopHeader activePage={activePage} setActivePage={setActivePage} />
        <main ref={pageContentRef} className="page-content">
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
          <div key={activePage} className="page-transition">
            {renderPage()}
          </div>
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

      <AuthPromptModal
        isOpen={authPrompt.isOpen}
        title={authPrompt.title}
        message={authPrompt.message}
        onLogin={() => {
          const redirectTarget = authPrompt.redirectPage || activePage;
          setAuthPrompt((prev) => ({ ...prev, isOpen: false }));
          setPostLoginPage(redirectTarget === 'login' ? 'dashboard' : redirectTarget);
          setActivePage('login');
        }}
        onCancel={() => setAuthPrompt((prev) => ({ ...prev, isOpen: false }))}
      />
    </div>
  );
}
