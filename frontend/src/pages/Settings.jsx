import { useState, useEffect, useCallback } from 'react';
import { getHealthApi, getStorageUsageApi } from '../api/client';
import RateLimitToggle from '../components/RateLimitToggle';

export default function Settings() {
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
      <div className="glass-card glass-card-static" style={{ padding: '28px' }}>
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
      <div className="glass-card glass-card-static" style={{ padding: '28px' }}>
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
      <div className="glass-card glass-card-static" style={{ padding: '28px' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px', flexWrap: 'wrap', gap: '12px' }}>
          <div>
            <div className="font-mono" style={{ fontSize: '0.68rem', color: 'var(--accent-cyan)', letterSpacing: '0.08em', fontWeight: 700, marginBottom: '4px' }}>
              SECURITY &amp; ABUSE PREVENTION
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
