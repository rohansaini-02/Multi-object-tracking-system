import React, { useEffect } from 'react';

export default function AuthPromptModal({
  isOpen,
  title = 'Sign In Required',
  message = 'Please log in or create an account to use this feature.',
  onLogin,
  onCancel,
}) {
  useEffect(() => {
    if (!isOpen) return undefined;
    const handleKeyDown = (e) => {
      if (e.key === 'Escape' && onCancel) {
        onCancel();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onCancel]);

  if (!isOpen) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="auth-prompt-title"
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        backgroundColor: 'rgba(0, 0, 0, 0.75)',
        backdropFilter: 'blur(4px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        zIndex: 1000,
        padding: '20px',
      }}
      onClick={onCancel}
    >
      <div
        className="glass-card glass-card-elevated"
        style={{
          position: 'relative',
          width: '100%',
          maxWidth: '440px',
          padding: '24px',
          borderRadius: '14px',
          border: '1px solid var(--border-cyan)',
          boxShadow: '0 24px 50px rgba(0, 0, 0, 0.88), inset 0 1px 0 rgba(255, 255, 255, 0.12)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          onClick={onCancel}
          aria-label="Close"
          title="Close"
          style={{
            position: 'absolute',
            top: '16px',
            right: '16px',
            width: '30px',
            height: '30px',
            borderRadius: '8px',
            border: '1px solid var(--border-subtle)',
            backgroundColor: 'rgba(255, 255, 255, 0.04)',
            color: 'var(--text-secondary)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            cursor: 'pointer',
            fontSize: '1.1rem',
            lineHeight: 1,
          }}
        >
          &times;
        </button>

        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', marginBottom: '12px' }}>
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
            AUTH REQUIRED
          </span>
        </div>

        <h3
          id="auth-prompt-title"
          style={{
            fontSize: '1.15rem',
            fontWeight: 700,
            color: 'var(--text-primary)',
            marginBottom: '10px',
          }}
        >
          {title}
        </h3>

        <p
          style={{
            color: 'var(--text-secondary)',
            fontSize: '0.875rem',
            lineHeight: 1.55,
            marginBottom: '24px',
          }}
        >
          {message}
        </p>

        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <button
            type="button"
            className="btn btn-sm btn-cyan"
            onClick={onLogin}
            style={{ padding: '8px 18px' }}
          >
            Log In / Sign Up
          </button>
        </div>
      </div>
    </div>
  );
}
