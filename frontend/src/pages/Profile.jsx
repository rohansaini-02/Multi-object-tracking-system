import { useState, useEffect, useMemo, useCallback } from 'react';
import {
  changePasswordApi,
  revokeSessionsApi,
  updateProfileApi,
  getActiveSessionsApi,
  revokeSingleSessionApi,
  deleteAccountApi,
} from '../api/client';
import { formatDateTime } from '../utils/format';

export default function Profile({ user, onLogout, onRequestLogout, onUserUpdated }) {
  // 1. Personal Info state
  const [fullName, setFullName] = useState(user?.full_name || '');
  const [isSavingProfile, setIsSavingProfile] = useState(false);
  const [profileStatus, setProfileStatus] = useState(null);
  const [copiedId, setCopiedId] = useState(false);

  // 2. Security (Change Password) state
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showCurrent, setShowCurrent] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [isSubmittingPwd, setIsSubmittingPwd] = useState(false);
  const [pwdError, setPwdError] = useState('');
  const [pwdSuccess, setPwdSuccess] = useState('');

  // 3. Sessions & Devices state
  const [sessions, setSessions] = useState([]);
  const [loadingSessions, setLoadingSessions] = useState(true);
  const [isRevokingAll, setIsRevokingAll] = useState(false);
  const [revokingId, setRevokingId] = useState(null);
  const [sessionStatus, setSessionStatus] = useState(null);

  // 4. Account Management state
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deletePassword, setDeletePassword] = useState('');
  const [isDeletingAccount, setIsDeletingAccount] = useState(false);
  const [deleteError, setDeleteError] = useState('');

  const loadSessions = useCallback(async () => {
    setLoadingSessions(true);
    try {
      const list = await getActiveSessionsApi();
      setSessions(Array.isArray(list) ? list : []);
    } catch {
      setSessions([]);
    } finally {
      setLoadingSessions(false);
    }
  }, []);

  useEffect(() => {
    if (user) {
      loadSessions();
    }
  }, [user, loadSessions]);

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

  if (!user) return null;

  const isGoogleOnly = user.auth_provider === 'google';
  const displayName = user.full_name || user.email || 'Operator';
  const initials =
    displayName
      .split(/[\s@._-]+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((p) => p[0].toUpperCase())
      .join('') || 'OP';

  const handleCopyId = async () => {
    try {
      await navigator.clipboard.writeText(user.id);
      setCopiedId(true);
      setTimeout(() => setCopiedId(false), 1800);
    } catch {
      // Clipboard fallback ignored
    }
  };

  const handleDiscardProfile = () => {
    setFullName(user?.full_name || '');
    setProfileStatus(null);
  };

  const handleSaveProfile = async (e) => {
    e.preventDefault();
    setIsSavingProfile(true);
    setProfileStatus(null);
    try {
      const updated = await updateProfileApi(fullName);
      if (onUserUpdated) onUserUpdated(updated);
      setProfileStatus({ type: 'success', text: 'Profile changes saved.' });
    } catch (err) {
      setProfileStatus({ type: 'error', text: err.message || 'Failed to update profile.' });
    } finally {
      setIsSavingProfile(false);
    }
  };

  const handlePasswordSubmit = async (e) => {
    e.preventDefault();
    setPwdError('');
    setPwdSuccess('');

    if (!currentPassword) {
      setPwdError('Please enter your current password.');
      return;
    }
    if (!passwordCriteria.isStrong) {
      setPwdError('New password must meet all 5 strong password requirements below.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setPwdError('New passwords do not match.');
      return;
    }

    setIsSubmittingPwd(true);
    try {
      const res = await changePasswordApi(currentPassword, newPassword);
      setPwdSuccess(res?.message || 'Password updated successfully.');
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      loadSessions();
    } catch (err) {
      setPwdError(err.message || 'Failed to update password.');
    } finally {
      setIsSubmittingPwd(false);
    }
  };

  const handleRevokeSingle = async (sessionId) => {
    setRevokingId(sessionId);
    setSessionStatus(null);
    try {
      await revokeSingleSessionApi(sessionId);
      setSessions((prev) => prev.filter((s) => s.id !== sessionId));
      setSessionStatus({ type: 'success', text: 'Device session revoked.' });
    } catch (err) {
      setSessionStatus({ type: 'error', text: err.message || 'Failed to revoke device.' });
    } finally {
      setRevokingId(null);
    }
  };

  const handleRevokeAll = async () => {
    setIsRevokingAll(true);
    setSessionStatus(null);
    try {
      const res = await revokeSessionsApi();
      setSessionStatus({
        type: 'success',
        text: res?.message || 'All other active sessions have been signed out.',
      });
      await loadSessions();
    } catch (err) {
      setSessionStatus({
        type: 'error',
        text: err.message || 'Failed to revoke other sessions.',
      });
    } finally {
      setIsRevokingAll(false);
    }
  };

  const handleDeleteAccount = async (e) => {
    e.preventDefault();
    setIsDeletingAccount(true);
    setDeleteError('');
    try {
      await deleteAccountApi(isGoogleOnly ? null : deletePassword);
      if (onLogout) onLogout();
    } catch (err) {
      setDeleteError(err.message || 'Could not delete account.');
      setIsDeletingAccount(false);
    }
  };

  const inputStyle = {
    width: '100%',
    padding: '10px 14px',
    borderRadius: '6px',
    backgroundColor: 'rgba(10, 12, 18, 0.9)',
    border: '1px solid var(--border-subtle)',
    color: 'var(--text-primary)',
    fontSize: '0.86rem',
    outline: 'none',
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '28px', width: '100%', paddingBottom: '40px' }}>
      {/* ===================================================================== */}
      {/* HEADER                                                                */}
      {/* ===================================================================== */}
      <div style={{ paddingBottom: '16px', borderBottom: '1px solid var(--border-subtle)' }}>
        <h1 style={{ fontSize: '1.75rem', fontWeight: 800, color: 'var(--text-primary)', letterSpacing: '-0.02em' }}>
          Account Settings
        </h1>
        <p style={{ color: 'var(--text-secondary)', fontSize: '0.86rem', marginTop: '6px' }}>
          Manage your personal identity credentials, authentication providers, and connected edge sessions.
        </p>
      </div>

      {/* ===================================================================== */}
      {/* SECTION_01: PROFILE DETAILS                                           */}
      {/* ===================================================================== */}
      <section style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px' }}>
          <div>
            <h2 style={{ fontSize: '1.18rem', fontWeight: 700, color: 'var(--text-primary)' }}>
              Profile Details
            </h2>
            <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginTop: '3px' }}>
              Update your display name and registered user credentials.
            </p>
          </div>
          <span className="font-mono" style={{ fontSize: '0.7rem', color: 'var(--text-muted)', letterSpacing: '0.08em' }}>
            SECTION_01
          </span>
        </div>

        {/* Identity Card */}
        <div
          className="glass-card glass-card-static"
          style={{
            padding: '18px 20px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '16px',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: '16px' }}>
            {user.avatar_url || user.picture ? (
              <img
                src={user.avatar_url || user.picture}
                alt={displayName}
                style={{
                  width: '56px',
                  height: '56px',
                  borderRadius: '10px',
                  border: '1.5px solid rgba(0, 229, 255, 0.45)',
                  objectFit: 'cover',
                }}
              />
            ) : (
              <div
                style={{
                  width: '56px',
                  height: '56px',
                  borderRadius: '10px',
                  backgroundColor: 'rgba(0, 229, 255, 0.1)',
                  border: '1.5px solid rgba(0, 229, 255, 0.45)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: '1.2rem',
                  fontWeight: 800,
                  color: 'var(--accent-cyan)',
                }}
              >
                {initials}
              </div>
            )}

            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                <span style={{ fontSize: '1.05rem', fontWeight: 700, color: 'var(--text-primary)' }}>
                  {displayName}
                </span>
                <span
                  className="font-mono"
                  style={{
                    fontSize: '0.68rem',
                    padding: '2px 8px',
                    borderRadius: '4px',
                    backgroundColor: 'rgba(0, 229, 255, 0.12)',
                    border: '1px solid rgba(0, 229, 255, 0.3)',
                    color: 'var(--accent-cyan)',
                    fontWeight: 600,
                  }}
                >
                  {isGoogleOnly ? 'Google SSO' : 'Local Operator'}
                </span>
              </div>
              <div className="font-mono" style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '4px' }}>
                {user.email}
              </div>
            </div>
          </div>

          <span className="badge badge-emerald font-mono" style={{ fontSize: '0.68rem' }}>
            • {isGoogleOnly ? 'SSO AUTHENTICATED' : 'ACTIVE ACCOUNT'}
          </span>
        </div>

        {/* Profile Form */}
        <form onSubmit={handleSaveProfile} style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '16px' }}>
            <div>
              <label style={{ display: 'block', fontSize: '0.74rem', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '6px' }}>
                Full Name
              </label>
              <input
                type="text"
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                placeholder="Enter your full name"
                style={inputStyle}
              />
            </div>

            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '6px' }}>
                <label style={{ fontSize: '0.74rem', fontWeight: 600, color: 'var(--text-secondary)' }}>
                  Email Address
                </label>
                <span className="font-mono" style={{ fontSize: '0.7rem', color: 'var(--accent-emerald)', fontWeight: 600 }}>
                  ● Verified
                </span>
              </div>
              <input
                type="email"
                value={user.email}
                readOnly
                style={{ ...inputStyle, color: 'var(--text-secondary)', cursor: 'not-allowed' }}
              />
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '16px' }}>
            <div>
              <label style={{ display: 'block', fontSize: '0.74rem', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '6px' }}>
                Account ID
              </label>
              <div style={{ position: 'relative' }}>
                <input
                  type="text"
                  value={user.id}
                  readOnly
                  className="font-mono"
                  style={{ ...inputStyle, paddingRight: '40px', color: 'var(--text-secondary)', fontSize: '0.78rem' }}
                />
                <button
                  type="button"
                  onClick={handleCopyId}
                  title="Copy Account ID"
                  style={{
                    position: 'absolute',
                    right: '10px',
                    top: '50%',
                    transform: 'translateY(-50%)',
                    background: 'none',
                    border: 'none',
                    color: copiedId ? 'var(--accent-emerald)' : 'var(--text-muted)',
                    cursor: 'pointer',
                    padding: '4px 6px',
                    fontSize: '0.72rem',
                    fontWeight: 600,
                  }}
                >
                  {copiedId ? 'Copied' : 'Copy'}
                </button>
              </div>
            </div>

            <div>
              <label style={{ display: 'block', fontSize: '0.74rem', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '6px' }}>
                Account Created
              </label>
              <input
                type="text"
                value={user.created_at ? formatDateTime(user.created_at) : '--'}
                readOnly
                className="font-mono"
                style={{ ...inputStyle, color: 'var(--text-secondary)', fontSize: '0.78rem' }}
              />
            </div>
          </div>

          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              paddingTop: '14px',
              borderTop: '1px solid var(--border-subtle)',
              gap: '12px',
              flexWrap: 'wrap',
            }}
          >
            <div style={{ fontSize: '0.78rem', color: profileStatus?.type === 'error' ? 'var(--accent-rose)' : 'var(--accent-emerald)' }}>
              {profileStatus?.text || ''}
            </div>
            <div style={{ display: 'flex', gap: '12px', alignItems: 'center' }}>
              <button
                type="button"
                onClick={handleDiscardProfile}
                style={{
                  background: 'none',
                  border: 'none',
                  color: 'var(--text-secondary)',
                  fontSize: '0.82rem',
                  fontWeight: 600,
                  cursor: 'pointer',
                  padding: '8px 12px',
                }}
              >
                Discard
              </button>
              <button
                type="submit"
                disabled={isSavingProfile}
                className="btn btn-cyan"
                style={{ padding: '9px 18px', fontSize: '0.82rem' }}
              >
                {isSavingProfile ? 'Saving...' : 'Save Changes'}
              </button>
            </div>
          </div>
        </form>
      </section>

      <hr style={{ border: 'none', borderTop: '1px solid var(--border-subtle)' }} />

      {/* ===================================================================== */}
      {/* SECTION_02: SECURITY & AUTHENTICATION                                 */}
      {/* ===================================================================== */}
      <section style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px' }}>
          <div>
            <h2 style={{ fontSize: '1.18rem', fontWeight: 700, color: 'var(--text-primary)' }}>
              Security &amp; Authentication
            </h2>
            <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginTop: '3px' }}>
              {isGoogleOnly
                ? 'Manage your federated identity provider and single sign-on security.'
                : 'Update your account password to keep your tracking workspace secure.'}
            </p>
          </div>
          <span className="font-mono" style={{ fontSize: '0.7rem', color: 'var(--text-muted)', letterSpacing: '0.08em' }}>
            SECTION_02
          </span>
        </div>

        {isGoogleOnly ? (
          <div className="glass-card glass-card-static" style={{ padding: '20px' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '16px', flexWrap: 'wrap' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
                <div
                  style={{
                    width: '40px',
                    height: '40px',
                    borderRadius: '8px',
                    backgroundColor: 'rgba(255, 255, 255, 0.05)',
                    border: '1px solid var(--border-subtle)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontWeight: 800,
                    fontSize: '1.1rem',
                    color: 'var(--text-primary)',
                  }}
                >
                  G
                </div>
                <div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <span style={{ fontSize: '0.94rem', fontWeight: 700, color: 'var(--text-primary)' }}>
                      Signed in with Google
                    </span>
                    <span className="badge badge-emerald font-mono" style={{ fontSize: '0.62rem' }}>
                      ● Connected
                    </span>
                    <span className="badge badge-cyan font-mono" style={{ fontSize: '0.62rem' }}>
                      Active
                    </span>
                  </div>
                  <div className="font-mono" style={{ fontSize: '0.74rem', color: 'var(--text-muted)', marginTop: '3px' }}>
                    {user.email}
                  </div>
                </div>
              </div>

              <a
                href="https://myaccount.google.com/security"
                target="_blank"
                rel="noopener noreferrer"
                className="btn btn-secondary"
                style={{
                  padding: '8px 14px',
                  fontSize: '0.78rem',
                  textDecoration: 'none',
                }}
              >
                <span>Manage Google Account</span>
              </a>
            </div>

            <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '14px', lineHeight: 1.5 }}>
              Your account is authenticated via Google OAuth single sign-on. Master password credentials, multi-factor authentication (2FA), and passkeys are managed directly through your Google Account security center.
            </p>
          </div>
        ) : (
          <div className="glass-card glass-card-static" style={{ padding: '22px' }}>
            <form onSubmit={handlePasswordSubmit} autoComplete="off" style={{ display: 'flex', flexDirection: 'column', gap: '14px', maxWidth: '480px' }}>
              {pwdError && (
                <div style={{ padding: '10px 12px', borderRadius: '6px', backgroundColor: 'rgba(244, 63, 94, 0.12)', border: '1px solid rgba(244, 63, 94, 0.35)', color: 'var(--accent-rose)', fontSize: '0.8rem' }}>
                  <span>{pwdError}</span>
                </div>
              )}
              {pwdSuccess && (
                <div style={{ padding: '10px 12px', borderRadius: '6px', backgroundColor: 'rgba(16, 185, 129, 0.12)', border: '1px solid rgba(16, 185, 129, 0.35)', color: 'var(--accent-emerald)', fontSize: '0.8rem' }}>
                  <span>{pwdSuccess}</span>
                </div>
              )}

              <div>
                <label style={{ display: 'block', fontSize: '0.74rem', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '5px' }}>
                  Current Password
                </label>
                <div style={{ position: 'relative' }}>
                  <input
                    type={showCurrent ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={currentPassword}
                    onChange={(e) => setCurrentPassword(e.target.value)}
                    placeholder="Enter current password"
                    required
                    style={{ ...inputStyle, paddingRight: '52px' }}
                  />
                  <button type="button" onClick={() => setShowCurrent(!showCurrent)} style={{ position: 'absolute', right: '10px', top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', fontSize: '0.72rem', fontWeight: 600 }}>
                    {showCurrent ? 'Hide' : 'Show'}
                  </button>
                </div>
              </div>

              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '5px' }}>
                  <label style={{ fontSize: '0.74rem', fontWeight: 600, color: 'var(--text-secondary)' }}>New Password</label>
                  {strengthMeta.label && (
                    <span className="font-mono" style={{ fontSize: '0.7rem', color: strengthMeta.color, fontWeight: 600 }}>
                      {strengthMeta.label}
                    </span>
                  )}
                </div>
                <div style={{ position: 'relative' }}>
                  <input
                    type={showNew ? 'text' : 'password'}
                    autoComplete="new-password"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="Enter strong new password"
                    required
                    minLength={8}
                    style={{ ...inputStyle, paddingRight: '52px' }}
                  />
                  <button type="button" onClick={() => setShowNew(!showNew)} style={{ position: 'absolute', right: '10px', top: '50%', transform: 'translateY(-50%)', background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', fontSize: '0.72rem', fontWeight: 600 }}>
                    {showNew ? 'Hide' : 'Show'}
                  </button>
                </div>

                {newPassword && (
                  <div style={{ marginTop: '8px', display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    <div style={{ height: '4px', backgroundColor: 'var(--border-strong)', borderRadius: '2px', overflow: 'hidden' }}>
                      <div style={{ height: '100%', width: strengthMeta.width, backgroundColor: strengthMeta.color, transition: 'width 0.3s ease' }} />
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '4px 8px', fontSize: '0.7rem' }}>
                      <span style={{ color: passwordCriteria.hasMinLength ? 'var(--accent-emerald)' : 'var(--text-muted)' }}>{passwordCriteria.hasMinLength ? '✓' : '○'} Min 8 chars</span>
                      <span style={{ color: passwordCriteria.hasUpper ? 'var(--accent-emerald)' : 'var(--text-muted)' }}>{passwordCriteria.hasUpper ? '✓' : '○'} Uppercase (A-Z)</span>
                      <span style={{ color: passwordCriteria.hasLower ? 'var(--accent-emerald)' : 'var(--text-muted)' }}>{passwordCriteria.hasLower ? '✓' : '○'} Lowercase (a-z)</span>
                      <span style={{ color: passwordCriteria.hasNumber ? 'var(--accent-emerald)' : 'var(--text-muted)' }}>{passwordCriteria.hasNumber ? '✓' : '○'} Number (0-9)</span>
                      <span style={{ color: passwordCriteria.hasSpecial ? 'var(--accent-emerald)' : 'var(--text-muted)', gridColumn: 'span 2' }}>{passwordCriteria.hasSpecial ? '✓' : '○'} Special symbol (!@#$%^&*...)</span>
                    </div>
                  </div>
                )}
              </div>

              <div>
                <label style={{ display: 'block', fontSize: '0.74rem', fontWeight: 600, color: 'var(--text-secondary)', marginBottom: '5px' }}>
                  Confirm New Password
                </label>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Re-enter new password"
                  required
                  style={{ ...inputStyle, borderColor: confirmPassword && confirmPassword !== newPassword ? 'rgba(244, 63, 94, 0.5)' : 'var(--border-subtle)' }}
                />
              </div>

              <div>
                <button type="submit" disabled={isSubmittingPwd} className="btn btn-cyan" style={{ padding: '9px 18px', fontSize: '0.82rem' }}>
                  {isSubmittingPwd ? 'Updating...' : 'Update Password'}
                </button>
              </div>
            </form>
          </div>
        )}
      </section>

      <hr style={{ border: 'none', borderTop: '1px solid var(--border-subtle)' }} />

      {/* ===================================================================== */}
      {/* SECTION_03: SESSIONS & DEVICES                                        */}
      {/* ===================================================================== */}
      <section style={{ display: 'flex', flexDirection: 'column', gap: '18px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '14px', flexWrap: 'wrap' }}>
          <div>
            <h2 style={{ fontSize: '1.18rem', fontWeight: 700, color: 'var(--text-primary)' }}>
              Sessions &amp; Devices
            </h2>
            <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginTop: '3px' }}>
              Active browser sessions and hardware terminals currently logged into your account.
            </p>
          </div>

          <button
            type="button"
            onClick={handleRevokeAll}
            disabled={isRevokingAll}
            className="btn btn-secondary"
            style={{
              padding: '8px 14px',
              fontSize: '0.78rem',
              cursor: isRevokingAll ? 'wait' : 'pointer',
            }}
          >
            {isRevokingAll ? 'Revoking...' : 'Revoke all other sessions'}
          </button>
        </div>

        {sessionStatus && (
          <div style={{ padding: '10px 12px', borderRadius: '6px', fontSize: '0.78rem', backgroundColor: sessionStatus.type === 'success' ? 'rgba(16, 185, 129, 0.12)' : 'rgba(244, 63, 94, 0.12)', border: sessionStatus.type === 'success' ? '1px solid rgba(16, 185, 129, 0.35)' : '1px solid rgba(244, 63, 94, 0.35)', color: sessionStatus.type === 'success' ? 'var(--accent-emerald)' : 'var(--accent-rose)' }}>
            {sessionStatus.text}
          </div>
        )}

        <div className="glass-card glass-card-static" style={{ padding: 0, overflow: 'hidden' }}>
          {loadingSessions ? (
            <div className="font-mono" style={{ padding: '18px 20px', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
              Loading active devices...
            </div>
          ) : sessions.length === 0 ? (
            <div className="font-mono" style={{ padding: '18px 20px', fontSize: '0.8rem', color: 'var(--text-muted)' }}>
              No recorded device sessions yet. Sign in again to record device telemetry.
            </div>
          ) : (
            sessions.map((sess, idx) => (
              <div
                key={sess.id}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  gap: '14px',
                  padding: '16px 20px',
                  borderBottom: idx < sessions.length - 1 ? '1px solid var(--border-subtle)' : 'none',
                  backgroundColor: sess.is_current ? 'rgba(255, 255, 255, 0.015)' : 'transparent',
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <span style={{ fontSize: '0.9rem', fontWeight: 700, color: 'var(--text-primary)' }}>
                        {sess.browser} on {sess.device_name}
                      </span>
                      {sess.is_current && (
                        <span className="badge badge-cyan font-mono" style={{ fontSize: '0.62rem' }}>
                          Current session
                        </span>
                      )}
                    </div>
                    <div className="font-mono" style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: '3px' }}>
                      IP: {sess.ip_address} •{' '}
                      {sess.is_current ? (
                        <span style={{ color: 'var(--accent-emerald)' }}>● Active now</span>
                      ) : (
                        <span>Signed in {formatDateTime(sess.created_at)}</span>
                      )}
                    </div>
                  </div>
                </div>

                {!sess.is_current && (
                  <button
                    type="button"
                    onClick={() => handleRevokeSingle(sess.id)}
                    disabled={revokingId === sess.id}
                    style={{
                      background: 'none',
                      border: 'none',
                      color: 'var(--text-secondary)',
                      fontSize: '0.78rem',
                      fontWeight: 600,
                      cursor: 'pointer',
                      padding: '6px 10px',
                    }}
                  >
                    {revokingId === sess.id ? 'Revoking...' : 'Revoke'}
                  </button>
                )}
              </div>
            ))
          )}
        </div>
      </section>

      <hr style={{ border: 'none', borderTop: '1px solid var(--border-subtle)' }} />

      {/* ===================================================================== */}
      {/* SECTION_04: ACCOUNT MANAGEMENT                                        */}
      {/* ===================================================================== */}
      <section style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px' }}>
          <div>
            <h2 style={{ fontSize: '1.18rem', fontWeight: 700, color: 'var(--text-primary)' }}>
              Account Management
            </h2>
            <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', marginTop: '3px' }}>
              Manage session termination on this workstation or execute permanent deletion.
            </p>
          </div>
          <span className="font-mono" style={{ fontSize: '0.7rem', color: 'var(--text-muted)', letterSpacing: '0.08em' }}>
            SECTION_04
          </span>
        </div>

        {/* Sign Out Card */}
        <div
          className="glass-card glass-card-static"
          style={{
            padding: '18px 20px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: '16px',
            flexWrap: 'wrap',
          }}
        >
          <div>
            <div style={{ fontSize: '0.92rem', fontWeight: 700, color: 'var(--text-primary)' }}>
              Sign Out
            </div>
            <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: '3px' }}>
              Safely terminate active authentication token on this device.
            </div>
          </div>
          <button
            type="button"
            onClick={onRequestLogout || onLogout}
            className="btn btn-secondary"
            style={{ padding: '8px 16px', fontSize: '0.8rem' }}
          >
            Sign Out
          </button>
        </div>

        {/* Danger Zone: Delete Account */}
        <div
          style={{
            padding: '18px 20px',
            borderRadius: '10px',
            backgroundColor: 'rgba(244, 63, 94, 0.06)',
            border: '1px solid rgba(244, 63, 94, 0.28)',
            display: 'flex',
            flexDirection: 'column',
            gap: '14px',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '16px', flexWrap: 'wrap' }}>
            <div>
              <div style={{ fontSize: '0.92rem', fontWeight: 700, color: 'var(--text-primary)' }}>
                Delete Account
              </div>
              <div style={{ fontSize: '0.78rem', color: 'rgba(244, 63, 94, 0.85)', marginTop: '3px' }}>
                Permanently purge personal profile data and associated video tracking pipelines. This action cannot be rolled back.
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowDeleteConfirm(!showDeleteConfirm)}
              className="btn"
              style={{
                padding: '8px 14px',
                fontSize: '0.78rem',
                backgroundColor: 'rgba(244, 63, 94, 0.12)',
                border: '1px solid rgba(244, 63, 94, 0.4)',
                color: 'var(--accent-rose)',
                cursor: 'pointer',
              }}
            >
              Delete Account...
            </button>
          </div>

          {showDeleteConfirm && (
            <form onSubmit={handleDeleteAccount} style={{ paddingTop: '12px', borderTop: '1px solid rgba(244, 63, 94, 0.2)', display: 'flex', flexDirection: 'column', gap: '10px', maxWidth: '460px' }}>
              {!isGoogleOnly && (
                <input
                  type="password"
                  autoComplete="new-password"
                  value={deletePassword}
                  onChange={(e) => setDeletePassword(e.target.value)}
                  placeholder="Enter your password to confirm deletion"
                  required
                  style={{ ...inputStyle, borderColor: 'rgba(244, 63, 94, 0.45)' }}
                />
              )}
              {deleteError && (
                <div style={{ fontSize: '0.76rem', color: 'var(--accent-rose)' }}>{deleteError}</div>
              )}
              <div style={{ display: 'flex', gap: '8px' }}>
                <button type="submit" disabled={isDeletingAccount} className="btn" style={{ padding: '7px 14px', fontSize: '0.78rem', backgroundColor: 'var(--accent-rose)', color: '#fff', border: 'none', cursor: 'pointer' }}>
                  {isDeletingAccount ? 'Deleting...' : 'Confirm Permanent Delete'}
                </button>
                <button type="button" onClick={() => setShowDeleteConfirm(false)} className="btn btn-secondary" style={{ padding: '7px 14px', fontSize: '0.78rem' }}>
                  Cancel
                </button>
              </div>
            </form>
          )}
        </div>
      </section>
    </div>
  );
}
