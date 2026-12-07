export default function Sidebar({ activePage, setActivePage, user, onLogout, isOpen = true }) {
  const navItems = [
    { id: 'dashboard', label: 'Dashboard' },
    { id: 'live', label: 'Live Webcam MOT' },
    { id: 'cctv', label: 'CCTV Live Tracking' },
    { id: 'ingest', label: 'Upload Video' },
    { id: 'workspace', label: 'Tracking Viewer' },
    { id: 'benchmark', label: 'MOT17 Benchmark' },
    { id: 'history', label: 'History' },
    { id: 'config', label: 'Settings' },
  ];

  // Identity is derived from the authenticated session when one is available.
  const isAuthenticated = Boolean(user);
  const displayName = user?.full_name || user?.email || 'Guest Visitor';
  const displayEmail = user?.email || 'Public Demo Mode';
  const initials = displayName
    .split(/[\s@._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0].toUpperCase())
    .join('') || 'GV';

  const handleAuthActionClick = () => {
    if (isAuthenticated && onLogout) {
      onLogout();
    } else if (setActivePage) {
      setActivePage('login');
    }
  };

  return (
    <aside style={{
      width: isOpen ? '240px' : '0px',
      height: '100vh',
      backgroundColor: 'rgba(0, 0, 0, 0.25)',
      borderRight: isOpen ? '1px solid var(--border-subtle)' : 'none',
      display: 'flex',
      flexDirection: 'column',
      justifyContent: 'space-between',
      flexShrink: 0,
      overflow: 'hidden',
      opacity: isOpen ? 1 : 0,
      pointerEvents: isOpen ? 'auto' : 'none',
      transition: 'width 0.2s cubic-bezier(0.16, 1, 0.3, 1), opacity 0.15s ease',
      zIndex: 10,
    }}>
      {/* Top Section */}
      <div>
        {/* Brand Header */}
        <div style={{
          padding: '20px 18px 16px 18px',
          borderBottom: '1px solid var(--border-subtle)',
          display: 'flex',
          alignItems: 'center',
          gap: '12px',
        }}>
          {/* Logo monogram box (not clickable) */}
          <div style={{
            width: '32px',
            height: '32px',
            borderRadius: '6px',
            border: '1px solid var(--accent-cyan)',
            backgroundColor: 'rgba(0, 229, 255, 0.1)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            fontSize: '0.72rem',
            fontWeight: 800,
            letterSpacing: '0.04em',
            color: 'var(--accent-cyan)',
            flexShrink: 0,
            userSelect: 'none',
          }}>
            MT
          </div>

          {/* Only the text is clickable */}
          <div
            role="button"
            tabIndex={0}
            onClick={() => setActivePage?.('dashboard')}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                setActivePage?.('dashboard');
              }
            }}
            title="Return to Dashboard"
            style={{
              cursor: 'pointer',
              userSelect: 'none',
            }}
          >
            <div
              style={{
                fontFamily: 'var(--font-heading)',
                fontWeight: 800,
                fontSize: '0.95rem',
                color: 'var(--text-primary)',
                letterSpacing: '0.04em',
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                transition: 'color 0.15s ease',
              }}
              onMouseEnter={(e) => (e.currentTarget.style.color = 'var(--accent-cyan)')}
              onMouseLeave={(e) => (e.currentTarget.style.color = 'var(--text-primary)')}
            >
              Multi-Object Tracker{' '}
              <span
                className="font-mono"
                style={{
                  fontSize: '0.6rem',
                  color: 'var(--text-muted)',
                  background: 'var(--bg-elevated)',
                  padding: '1px 4px',
                  borderRadius: '3px',
                }}
              >
                v0.1.0
              </span>
            </div>
            <div
              className="font-mono"
              style={{
                fontSize: '0.6rem',
                color: 'var(--accent-cyan)',
                letterSpacing: '0.04em',
                marginTop: '3px',
                fontWeight: 600,
              }}
            >
              DETECTION & TRACKING PLATFORM
            </div>
          </div>
        </div>

        {/* Section Title */}
        <div className="font-mono" style={{
          padding: '16px 18px 8px 18px',
          fontSize: '0.65rem',
          color: 'var(--text-muted)',
          letterSpacing: '0.12em',
          fontWeight: 600
        }}>
          MAIN MENU
        </div>

        {/* Navigation Items */}
        <nav style={{ display: 'flex', flexDirection: 'column', gap: '4px', padding: '0 10px' }}>
          {navItems.map((item) => {
            const isActive = activePage === item.id;
            return (
              <button
                key={item.id}
                onClick={() => setActivePage(item.id)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: '9px 12px',
                  borderRadius: '6px',
                  border: isActive ? '1px solid var(--border-cyan)' : '1px solid transparent',
                  backgroundColor: isActive ? 'var(--accent-cyan-bg)' : 'transparent',
                  color: isActive ? 'var(--accent-cyan)' : 'var(--text-secondary)',
                  cursor: 'pointer',
                  fontWeight: isActive ? 600 : 400,
                  fontSize: '0.85rem',
                  fontFamily: 'var(--font-body)',
                  transition: 'all 0.15s ease',
                  textAlign: 'left',
                  width: '100%',
                }}
                className="nav-btn"
              >
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>
      </div>

      {/* User Profile Footer (Pinned to absolute bottom) */}
      <div style={{
        marginTop: 'auto',
        padding: '14px 16px',
        borderTop: '1px solid var(--border-subtle)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '8px',
      }}>
        <div
          role={user ? 'button' : undefined}
          tabIndex={user ? 0 : undefined}
          onClick={() => user && setActivePage?.('profile')}
          onKeyDown={(e) => {
            if (user && (e.key === 'Enter' || e.key === ' ')) {
              e.preventDefault();
              setActivePage?.('profile');
            }
          }}
          title={user ? 'Open Profile & Change Password' : undefined}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            minWidth: 0,
            flex: 1,
            cursor: user ? 'pointer' : 'default',
            padding: '5px 6px',
            borderRadius: '6px',
            backgroundColor: activePage === 'profile' ? 'var(--accent-cyan-bg)' : 'transparent',
            border: activePage === 'profile' ? '1px solid var(--border-cyan)' : '1px solid transparent',
            transition: 'background-color 0.15s ease, border-color 0.15s ease',
          }}
        >
          {user?.avatar_url || user?.picture ? (
            <img
              src={user.avatar_url || user.picture}
              alt={displayName}
              style={{
                width: '32px',
                height: '32px',
                borderRadius: '50%',
                border: '1.5px solid var(--accent-cyan)',
                objectFit: 'cover',
                flexShrink: 0,
              }}
            />
          ) : (
            <div style={{
              width: '32px',
              height: '32px',
              borderRadius: '50%',
              backgroundColor: 'var(--bg-elevated)',
              border: '1px solid var(--border-strong)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              fontSize: '0.8rem',
              fontWeight: 700,
              color: 'var(--accent-cyan)',
              flexShrink: 0,
            }}>
              {initials}
            </div>
          )}
          <div style={{ overflow: 'hidden' }}>
            <div style={{ fontSize: '0.8rem', fontWeight: 600, color: 'var(--text-primary)', textOverflow: 'ellipsis', overflow: 'hidden', whiteSpace: 'nowrap' }}>
              {displayName}
            </div>
            <div className="font-mono" style={{ fontSize: '0.65rem', color: 'var(--text-muted)', textOverflow: 'ellipsis', overflow: 'hidden', whiteSpace: 'nowrap' }}>
              {displayEmail}
            </div>
          </div>
        </div>
        <button
          onClick={handleAuthActionClick}
          title={isAuthenticated ? 'Sign Out' : 'Sign In'}
          style={{
            background: isAuthenticated ? 'rgba(255, 255, 255, 0.04)' : 'var(--accent-cyan-bg)',
            border: isAuthenticated ? '1px solid var(--border-subtle)' : '1px solid var(--border-cyan)',
            borderRadius: '6px',
            color: isAuthenticated ? 'var(--text-secondary)' : 'var(--accent-cyan)',
            cursor: 'pointer',
            fontSize: '0.72rem',
            fontWeight: 600,
            padding: '5px 9px',
            flexShrink: 0,
          }}
        >
          {isAuthenticated ? 'Sign Out' : 'Sign In'}
        </button>
      </div>
    </aside>
  );
}
