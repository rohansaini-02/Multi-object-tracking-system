import React, { useState, useEffect } from 'react';
import { getRateLimitsApi, getToken } from '../api/client';

// Standard enterprise rule metadata matching the backend rate limiting matrix
const FALLBACK_RULES = {
  auth_signin: {
    id: 'auth_signin',
    name: 'Authentication & Sign-In (OTP/Login)',
    limit: 5,
    window_seconds: 60,
    unit: 'minute',
    description: 'OTP Authentication: You can only make 5 requests per minute.',
  },
  password_management: {
    id: 'password_management',
    name: 'Password Reset & Account Security',
    limit: 3,
    window_seconds: 900,
    unit: '15 minutes',
    description: 'Password Reset: You can only make 3 requests within 15 minutes.',
  },
  live_streaming: {
    id: 'live_streaming',
    name: 'Live Stream & CCTV Concurrency',
    limit: 2,
    window_seconds: 0,
    unit: 'concurrent streams',
    description: 'Live Stream Concurrency: Max 2 concurrent streams on Free tier.',
  },
  video_ingest: {
    id: 'video_ingest',
    name: 'Batch Video Processing',
    limit: 10,
    window_seconds: 3600,
    unit: 'hour',
    description: 'Batch Video Ingestion: You can submit up to 10 video processing jobs per hour.',
  },
  benchmark_runs: {
    id: 'benchmark_runs',
    name: 'MOT17 Benchmark Suite',
    limit: 2,
    window_seconds: 600,
    unit: '10 minutes',
    description: 'Benchmark Execution: You can only execute 2 benchmark runs within 10 minutes.',
  },
  telemetry_reads: {
    id: 'telemetry_reads',
    name: 'Telemetry & Read APIs',
    limit: 120,
    window_seconds: 60,
    unit: 'minute',
    description: 'Telemetry Polling: You can make up to 120 polling requests per minute.',
  },
};

/**
 * Mandatory Enterprise Rate Limit Notice.
 * Clean, non-bypassable rate limit notice positioned prominently near primary action buttons.
 * No enable/disable switch is offered to users.
 *
 * @param {string} ruleId - Target rule identifier ('auth_signin', 'password_management', etc.)
 * @param {string} customNotice - Optional custom explanation string override
 * @param {boolean} compact - Render in compact horizontal layout
 */
export default function RateLimitToggle({ ruleId, customNotice, compact = false }) {
  const fallback = FALLBACK_RULES[ruleId] || {
    id: ruleId,
    name: ruleId,
    limit: 5,
    unit: 'minute',
    description: 'Rate limiting protection is active.',
  };

  const [rule, setRule] = useState(fallback);

  useEffect(() => {
    if (!getToken()) return undefined;
    let cancelled = false;
    getRateLimitsApi().then((data) => {
      if (!cancelled && data?.rules) {
        const found = data.rules.find((r) => r.id === ruleId);
        if (found) {
          setRule(found);
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [ruleId]);

  const rawText = customNotice || rule.description;
  const parts = rawText.split(/:\s*(.+)/);
  const title = parts.length > 1 ? parts[0] : 'Rate Limit';
  const message = parts.length > 1 ? parts[1] : parts[0];

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: '9px',
        padding: compact ? '7px 11px' : '9px 13px',
        borderRadius: '6px',
        backgroundColor: 'rgba(0, 229, 255, 0.04)',
        border: '1px solid rgba(0, 229, 255, 0.2)',
      }}
    >
      <div style={{ fontSize: compact ? '0.72rem' : '0.75rem', color: 'var(--text-secondary)', lineHeight: 1.4 }}>
        <strong style={{ color: 'var(--text-primary)' }}>{title}:</strong>{' '}
        <span>{message}</span>
      </div>
    </div>
  );
}
