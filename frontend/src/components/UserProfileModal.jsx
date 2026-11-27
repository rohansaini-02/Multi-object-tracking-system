import { useState, useMemo } from 'react';
import { changePasswordApi, revokeSessionsApi } from '../api/client';

export default function UserProfileModal({ isOpen, onClose, user }) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [isRevoking, setIsRevoking] = useState(false);
  const [revokeStatus, setRevokeStatus] = useState(null);

  const passwordCriteria = useMemo(() => {
    const hasMinLength = newPassword.length >= 8;
    const hasUpper = /[A-Z]/.test(newPassword);
    const hasLower = /[a-z]/.test(newPassword);
    const hasNumber = /[0-9]/.test(newPassword);
    const hasSpecial = /[^A-Za-z0-9]/.test(newPassword);
    const passedCount = [hasMinLength, hasUpper, hasLower, hasNumber, hasSpecial].filter(Boolean).length;
    return {
      hasMinLength,
      hasUpper,
      hasLower,
      hasNumber,
      hasSpecial,
      passedCount,
      isStrong: passedCount === 5,
    };
  }, [newPassword]);

  const strengthMeta = useMemo(() => {
    switch (passwordCriteria.passedCount) {
      case 1:
        return { label: 'Very Weak', color: 'var(--accent-rose)', width: '20%' };
      case 2:
        return { label: 'Weak', color: 'var(--accent-rose)', width: '40%' };
      case 3:
        return { label: 'Fair', color: 'var(--accent-amber)', width: '60%' };
      case 4:
        return { label: 'Good', color: 'var(--accent-cyan)', width: '80%' };
      case 5:
        return { label: 'Strong', color: 'var(--accent-emerald)', width: '100%' };
      default:
        return { label: '', color: 'transparent', width: '0%' };
    }
  }, [passwordCriteria.passedCount]);

  if (!isOpen || !user) return null;

  const isGoogleOnly = user.auth_provider === 'google';
  const displayName = user.full_name || user.email || 'Operator';
  const initials =
    displayName
      .split(/[\s@._-]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((p) => p[0].toUpperCase())
      .join('') || 'OP';

  const handleClose = () => {
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setError('');
    setSuccess('');
    setRevokeStatus(null);
    onClose();
  };

  const handleRevokeSessions = async () => {
    setIsRevoking(true);
    setRevokeStatus(null);
    try {
      const res = await revokeSessionsApi();
      setRevokeStatus({
        type: 'success',
        text: res?.message || 'All other active sessions have been signed out.',
      });
    } catch (err) {
      setRevokeStatus({
        type: 'error',
        text: err.message || 'Failed to revoke other sessions.',
      });
    } finally {
      setIsRevoking(false);
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError('');
    setSuccess('');

    if (!currentPassword) {
      setError('Please enter your current password.');
      return;
    }
    if (!passwordCriteria.isStrong) {
      setError('New password must meet all 5 strong password requirements below.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setError('New passwords do not match.');
      return;
    }

    setIsSubmitting(true);
    try {
      const res = await changePasswordApi(currentPassword, newPassword);
      setSuccess(res?.message || 'Password updated successfully.');
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
    } catch (err) {
      setError(err.message || 'Failed to update password.');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div
      onClick={handleClose}
      style={{
        position: 'fixed',
        inset: 0,
        backgroundColor: 'rgba(0, 0, 0, 0.78)',
        backdropFilter: 'blur(6px)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '16px',
        zIndex: 1000,
      }}
    >
      <div
        className="glass-card"
        onClick={(e) => e.stopPropagation()}
        style={{
          width: '100%',
          maxWidth: '480px',
          padding: '24px',
          borderRadius: '12px',
          border: '1px solid var(--border-strong)',
          backgroundColor: '#050508',
          boxShadow: '0 24px 60px rgba(0, 0, 0, 0.85)',
        }}
      >
        {/* Header */}
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            paddingBottom: '14px',
            borderBottom: '1px solid var(--border-subtle)',
            marginBottom: '18px',
          }}
        >
          <div>
            <h2 style={{ fontSize: '1.1rem', fontWeight: 700, color: 'var(--text-primary)' }}>
              Operator Profile &amp; Security
            </h2>
          </div>
          <button
            type="button"
            onClick={handleClose}
            style={{
              background: 'none',
              border: 'none',
              color: 'var(--text-muted)',
              cursor: 'pointer',
              padding: '4px 8px',
              fontSize: '0.78rem',
              fontWeight: 600,
            }}
          >
            Close
          </button>
        </div>

        {/* User Identity Summary */}
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: '14px',
            padding: '12px 14px',
            borderRadius: '8px',
            backgroundColor: 'var(--bg-elevated)',
            border: '1px solid var(--border-subtle)',
            marginBottom: '20px',
          }}
        >
          {user.avatar_url || user.picture ? (
            <img
              src={user.avatar_url || user.picture}
              alt={displayName}
              style={{
                width: '44px',
                height: '44px',
                borderRadius: '50%',
                border: '1.5px solid var(--accent-cyan)',
                objectFit: 'cover',
              }}
            />
          ) : (
            <div
              style={{
                width: '44px',
                height: '44px',
                borderRadius: '50%',
                backgroundColor: 'rgba(0, 229, 255, 0.1)',
                border: '1px solid var(--accent-cyan)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                fontWeight: 700,
                color: 'var(--accent-cyan)',
              }}
            >
              {initials}
            </div>
          )}
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ fontSize: '0.92rem', fontWeight: 700, color: 'var(--text-primary)' }}>
              {displayName}
            </div>
            <div
              className="font-mono"
              style={{
                fontSize: '0.72rem',
                color: 'var(--text-muted)',
                display: 'flex',
                alignItems: 'center',
                gap: '5px',
                marginTop: '2px',
              }}
            >
              {user.email}
            </div>
          </div>
          <span className="badge badge-cyan font-mono" style={{ fontSize: '0.64rem' }}>
            {isGoogleOnly ? 'GOOGLE OAUTH' : 'LOCAL AUTH'}
          </span>
        </div>

        {/* Change Password Section */}
        {isGoogleOnly ? (
          <div
            style={{
              padding: '14px',
              borderRadius: '8px',
              backgroundColor: 'rgba(0, 229, 255, 0.06)',
              border: '1px solid rgba(0, 229, 255, 0.25)',
              color: 'var(--text-secondary)',
              fontSize: '0.8rem',
              lineHeight: 1.5,
              display: 'flex',
              alignItems: 'flex-start',
              gap: '10px',
            }}
          >
            <div>
              <strong style={{ color: 'var(--text-primary)' }}>Managed by Google OAuth2</strong>
              <div style={{ marginTop: '4px' }}>
                Your account signs in securely through Google. Password changes and 2FA are managed directly in your Google Account settings.
              </div>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} autoComplete="off" style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            <div className="font-mono" style={{ fontSize: '0.72rem', fontWeight: 700, color: 'var(--accent-cyan)', letterSpacing: '0.06em' }}>
              CHANGE LOCAL PASSWORD
            </div>

            {error && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  padding: '10px 12px',
                  borderRadius: '6px',
                  backgroundColor: 'rgba(244, 63, 94, 0.12)',
                  border: '1px solid rgba(244, 63, 94, 0.35)',
                  color: 'var(--accent-rose)',
                  fontSize: '0.78rem',
                }}
              >
                <span>{error}</span>
              </div>
            )}

            {success && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  padding: '10px 12px',
                  borderRadius: '6px',
                  backgroundColor: 'rgba(16, 185, 129, 0.12)',
                  border: '1px solid rgba(16, 185, 129, 0.35)',
                  color: 'var(--accent-emerald)',
                  fontSize: '0.78rem',
                }}
              >
                <span>{success}</span>
              </div>
            )}

            {/* Current Password */}
            <div>
              <label style={{ display: 'block', fontSize: '0.72rem', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '5px' }}>
                CURRENT PASSWORD
              </label>
              <div style={{ position: 'relative' }}>
                <input
                  type={showCurrent ? 'text' : 'password'}
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  placeholder="Enter current password"
                  required
                  style={{
                    width: '100%',
                    padding: '10px 52px 10px 14px',
                    borderRadius: '6px',
                    backgroundColor: 'var(--bg-elevated)',
                    border: '1px solid var(--border-strong)',
                    color: 'var(--text-primary)',
                    fontSize: '0.84rem',
                    outline: 'none',
                  }}
                />
                <button
                  type="button"
                  onClick={() => setShowCurrent(!showCurrent)}
                  style={{
                    position: 'absolute',
                    right: '10px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                    background: 'none',
                    border: 'none',
                    color: 'var(--text-muted)',
                    cursor: 'pointer',
                    fontSize: '0.72rem',
                    fontWeight: 600,
                  }}
                >
                  {showCurrent ? 'Hide' : 'Show'}
                </button>
              </div>
            </div>

            {/* New Password */}
            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '5px' }}>
                <label style={{ fontSize: '0.72rem', fontWeight: 600, color: 'var(--text-secondary)' }}>
                  NEW PASSWORD
                </label>
                {strengthMeta.label && (
                  <span className="font-mono" style={{ fontSize: '0.68rem', color: strengthMeta.color, fontWeight: 600 }}>
                    {strengthMeta.label}
                  </span>
                )}
              </div>
              <div style={{ position: 'relative' }}>
                <input
                  type={showNew ? 'text' : 'password'}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="Enter strong new password"
                  required
                  minLength={8}
                  style={{
                    width: '100%',
                    padding: '10px 52px 10px 14px',
                    borderRadius: '6px',
                    backgroundColor: 'var(--bg-elevated)',
                    border: '1px solid var(--border-strong)',
                    color: 'var(--text-primary)',
                    fontSize: '0.84rem',
                    outline: 'none',
                  }}
                />
                <button
                  type="button"
                  onClick={() => setShowNew(!showNew)}
                  style={{
                    position: 'absolute',
                    right: '10px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                    background: 'none',
                    border: 'none',
                    color: 'var(--text-muted)',
                    cursor: 'pointer',
                    fontSize: '0.72rem',
                    fontWeight: 600,
                  }}
                >
                  {showNew ? 'Hide' : 'Show'}
                </button>
              </div>

              {newPassword && (
                <div style={{ marginTop: '8px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                  <div style={{ height: '4px', backgroundColor: 'var(--border-strong)', borderRadius: '2px', overflow: 'hidden' }}>
                    <div style={{ height: '100%', width: strengthMeta.width, backgroundColor: strengthMeta.color, transition: 'width 0.3s ease' }} />
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '4px 8px', fontSize: '0.68rem' }}>
                    <span style={{ color: passwordCriteria.hasMinLength ? 'var(--accent-emerald)' : 'var(--text-muted)' }}>
                      {passwordCriteria.hasMinLength ? '✓' : '○'} Min 8 chars
                    </span>
                    <span style={{ color: passwordCriteria.hasUpper ? 'var(--accent-emerald)' : 'var(--text-muted)' }}>
                      {passwordCriteria.hasUpper ? '✓' : '○'} Uppercase (A-Z)
                    </span>
                    <span style={{ color: passwordCriteria.hasLower ? 'var(--accent-emerald)' : 'var(--text-muted)' }}>
                      {passwordCriteria.hasLower ? '✓' : '○'} Lowercase (a-z)
                    </span>
                    <span style={{ color: passwordCriteria.hasNumber ? 'var(--accent-emerald)' : 'var(--text-muted)' }}>
                      {passwordCriteria.hasNumber ? '✓' : '○'} Number (0-9)
                    </span>
                    <span style={{ color: passwordCriteria.hasSpecial ? 'var(--accent-emerald)' : 'var(--text-muted)', gridColumn: 'span 2' }}>
                      {passwordCriteria.hasSpecial ? '✓' : '○'} Special symbol (!@#$%^&*...)
                    </span>
                  </div>
                </div>
              )}
            </div>

            {/* Confirm New Password */}
            <div>
              <label style={{ display: 'block', fontSize: '0.72rem', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '5px' }}>
                CONFIRM NEW PASSWORD
              </label>
              <input
                type="password"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="Re-enter new password"
                required
                style={{
                  width: '100%',
                  padding: '10px 12px',
                  borderRadius: '6px',
                  backgroundColor: 'var(--bg-elevated)',
                  border: confirmPassword && confirmPassword !== newPassword ? '1px solid rgba(244, 63, 94, 0.5)' : '1px solid var(--border-strong)',
                  color: 'var(--text-primary)',
                  fontSize: '0.84rem',
                  outline: 'none',
                }}
              />
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '10px', marginTop: '6px' }}>
              <button
                type="button"
                onClick={handleClose}
                className="btn btn-secondary"
                style={{ padding: '8px 16px', fontSize: '0.8rem' }}
              >
                Close
              </button>
              <button
                type="submit"
                disabled={isSubmitting}
                className="btn btn-cyan"
                style={{ padding: '8px 18px', fontSize: '0.8rem' }}
              >
                {isSubmitting ? 'Updating...' : 'Update Password'}
              </button>
            </div>
          </form>
        )}

        {/* Active Sessions & Global Sign-Out */}
        <div
          style={{
            marginTop: '20px',
            paddingTop: '16px',
            borderTop: '1px solid var(--border-subtle)',
            display: 'flex',
            flexDirection: 'column',
            gap: '10px',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
            <div>
              <div className="font-mono" style={{ fontSize: '0.72rem', fontWeight: 700, color: 'var(--text-primary)', letterSpacing: '0.04em' }}>
                ACTIVE SESSIONS
              </div>
              <div style={{ fontSize: '0.74rem', color: 'var(--text-muted)', marginTop: '2px' }}>
                Instantly sign out of all other phones and browsers.
              </div>
            </div>
            <button
              type="button"
              onClick={handleRevokeSessions}
              disabled={isRevoking}
              className="btn btn-sm"
              style={{
                padding: '7px 12px',
                fontSize: '0.75rem',
                backgroundColor: 'rgba(244, 63, 94, 0.12)',
                border: '1px solid rgba(244, 63, 94, 0.35)',
                color: 'var(--accent-rose)',
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                cursor: isRevoking ? 'wait' : 'pointer',
              }}
            >
              {isRevoking ? 'Signing Out...' : 'Log Out All Other Devices'}
            </button>
          </div>

          {revokeStatus && (
            <div
              style={{
                padding: '8px 10px',
                borderRadius: '6px',
                fontSize: '0.74rem',
                backgroundColor: revokeStatus.type === 'success' ? 'rgba(16, 185, 129, 0.1)' : 'rgba(244, 63, 94, 0.1)',
                border: revokeStatus.type === 'success' ? '1px solid rgba(16, 185, 129, 0.35)' : '1px solid rgba(244, 63, 94, 0.35)',
                color: revokeStatus.type === 'success' ? 'var(--accent-emerald)' : 'var(--accent-rose)',
              }}
            >
              {revokeStatus.text}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
