/**
 * API Client Services for MOT Vision Frontend.
 * Interacts with FastAPI endpoints at http://localhost:8000/api/v1
 */

export const BACKEND_BASE_URL =
  import.meta.env?.VITE_BACKEND_BASE_URL ||
  (import.meta.env?.PROD && typeof window !== 'undefined'
    ? window.location.origin
    : 'http://localhost:8000');

export const API_BASE_URL = `${BACKEND_BASE_URL}/api/v1`;

const TOKEN_STORAGE_KEY = 'mot_auth_token';

/**
 * Health check & hardware info endpoint
 */
export async function getHealthApi() {
  try {
    const res = await fetchWithTimeout(`${API_BASE_URL}/health`, {}, 5000);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Deadline for requests that gate the UI. The tracking backend warms up
 * torch/ultralytics for ~45s on boot and an idle socket can hang for minutes,
 * so anything the first paint waits on must carry its own timeout.
 */
const REQUEST_TIMEOUT_MS = 15000;

/**
 * `fetch` with a bounded wait.
 * Network failures are re-thrown with an actionable message; callers decide
 * whether that means "fall back to mock data" or "show the login screen".
 *
 * The deadline is enforced with `Promise.race`, not only via the abort signal,
 * so a `fetch` implementation that ignores the signal can still never wedge the
 * caller (that is exactly how "Restoring session..." used to hang forever).
 */
export async function fetchWithTimeout(url, options = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const seconds = Math.round(timeoutMs / 1000);

  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      const err = new Error(
        `Backend did not respond within ${seconds}s (${BACKEND_BASE_URL}).`
      );
      err.name = 'TimeoutError';
      reject(err);
    }, timeoutMs);
  });

  try {
    const res = await Promise.race([
      fetch(url, { ...options, signal: controller.signal }),
      deadline,
    ]);
    if (
      res.status === 401 &&
      getToken() &&
      !url.includes('/auth/login') &&
      !url.includes('/auth/register') &&
      !url.includes('/auth/google')
    ) {
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('mot:unauthorized'));
      }
    }
    return res;
  } catch (err) {
    if (err?.name === 'TimeoutError') throw err;
    if (err?.name === 'AbortError') {
      throw new Error(`Request to ${BACKEND_BASE_URL} timed out after ${seconds}s.`);
    }
    throw new Error(`Cannot reach the backend at ${BACKEND_BASE_URL}. Is it running?`);
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ *
 * Token storage helpers
 * ------------------------------------------------------------------ */

/** Read the persisted JWT access token from localStorage (null when absent). */
export function getToken() {
  try {
    return window.localStorage.getItem(TOKEN_STORAGE_KEY);
  } catch (err) {
    console.warn('Unable to read auth token from localStorage:', err.message);
    return null;
  }
}

/** Persist the JWT access token in localStorage. */
export function setToken(token) {
  try {
    window.localStorage.setItem(TOKEN_STORAGE_KEY, token);
  } catch (err) {
    console.warn('Unable to persist auth token to localStorage:', err.message);
  }
}

/** Remove the persisted JWT access token from localStorage. */
export function clearToken() {
  try {
    window.localStorage.removeItem(TOKEN_STORAGE_KEY);
  } catch (err) {
    console.warn('Unable to clear auth token from localStorage:', err.message);
  }
}

/**
 * Build the Authorization header for an authenticated request.
 * Returns an empty object when no token is stored (public endpoints).
 */
export function authHeaders(extraHeaders = {}) {
  const token = getToken();
  const headers = { ...extraHeaders };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

/** Parse a FastAPI error payload into a human readable message. */
async function readError(res, fallback) {
  try {
    const body = await res.json();
    if (typeof body?.detail === 'string') return body.detail;
    if (Array.isArray(body?.detail) && body.detail.length > 0) {
      const first = body.detail[0];
      return first?.msg || fallback;
    }
    if (body?.message) return body.message;
  } catch {
    /* fall through to generic message */
  }
  return fallback;
}

/* ------------------------------------------------------------------ *
 * Authentication
 * ------------------------------------------------------------------ */

/**
 * Authenticate with email + password and persist the returned JWT.
 * Uses the OAuth2 password grant (form encoded, not JSON).
 */
export async function loginApi(email, password) {
  const formData = new URLSearchParams();
  formData.append('username', email);
  formData.append('password', password);

  const res = await fetchWithTimeout(`${API_BASE_URL}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: formData.toString(),
  });

  if (!res.ok) {
    throw new Error(await readError(res, 'Invalid email or password.'));
  }

  const data = await res.json();
  const token = data.access_token || data.token || null;
  if (token) setToken(token);

  return { token, tokenType: data.token_type || 'bearer' };
}

/**
 * Authenticate using a verified Google ID Token and persist the returned application JWT.
 */
export async function loginWithGoogleApi(credential) {
  const res = await fetchWithTimeout(`${API_BASE_URL}/auth/google`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ credential }),
  });

  if (!res.ok) {
    throw new Error(await readError(res, 'Google authentication failed.'));
  }

  const data = await res.json();
  const token = data.access_token || data.token || null;
  if (token) setToken(token);

  return { token, tokenType: data.token_type || 'bearer' };
}

/** Register a new account. Returns the created user profile. */
export async function registerApi(email, password, name) {
  const res = await fetchWithTimeout(`${API_BASE_URL}/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email,
      password,
      full_name: name || null,
    }),
  });

  if (!res.ok) {
    throw new Error(await readError(res, 'Failed to register account.'));
  }

  return await res.json();
}

/**
 * Resolve the currently authenticated user profile from the stored token.
 *
 * Returns `null` only when the backend explicitly rejected the token
 * (expired / revoked). Network failures and 5xx responses throw instead, so
 * the caller can keep the token and show "backend unreachable" rather than
 * silently logging the user out.
 */
export async function getCurrentUserApi() {
  const token = getToken();
  if (!token) return null;

  const res = await fetchWithTimeout(`${API_BASE_URL}/auth/me`, {
    headers: authHeaders(),
  });

  if (res.status === 401 || res.status === 403) return null;
  if (!res.ok) {
    throw new Error(await readError(res, 'Backend rejected the session restore request.'));
  }

  return await res.json();
}

/** Clear the local session (token removed from localStorage). */
export async function logoutApi() {
  clearToken();
  return true;
}

/* ------------------------------------------------------------------ *
 * Videos
 * ------------------------------------------------------------------ */

export async function uploadVideoApi(file) {
  const contentType = file.type || 'video/mp4';

  try {
    // 1. Check whether direct-to-Cloudflare R2 pre-signed upload is active
    const presignRes = await fetch(`${API_BASE_URL}/videos/upload-url`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        filename: file.name,
        content_type: contentType,
        file_size: file.size,
      }),
    });

    if (presignRes.ok) {
      const presign = await presignRes.json();
      if (presign.mode === 's3' && presign.upload_url && presign.object_key) {
        // Direct browser-to-R2 PUT upload (bypasses FastAPI RAM & disk)
        const putRes = await fetch(presign.upload_url, {
          method: 'PUT',
          headers: { 'Content-Type': presign.content_type || contentType },
          body: file,
        });
        if (!putRes.ok) {
          throw new Error(`Direct cloud storage upload failed (HTTP ${putRes.status}).`);
        }

        const confirmRes = await fetch(`${API_BASE_URL}/videos/confirm-upload`, {
          method: 'POST',
          headers: authHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify({
            filename: file.name,
            object_key: presign.object_key,
            file_size: file.size,
          }),
        });
        if (!confirmRes.ok) {
          const err = await readError(confirmRes, 'Failed to confirm cloud video upload.');
          throw new Error(err);
        }
        return await confirmRes.json();
      }
    } else if (presignRes.status === 413 || presignRes.status === 422) {
      const err = await readError(presignRes, 'Invalid video upload request.');
      throw new Error(err);
    }

    // 2. Local Disk Fallback: standard multipart FormData upload
    const formData = new FormData();
    formData.append('file', file);

    const res = await fetch(`${API_BASE_URL}/videos/upload`, {
      method: 'POST',
      headers: authHeaders(),
      body: formData,
    });
    if (!res.ok) {
      const err = await readError(res, 'Failed to upload video asset.');
      throw new Error(err);
    }
    return await res.json();
  } catch (err) {
    console.error('Video upload failed:', err.message);
    throw err;
  }
}

/** Query active storage usage & 9 GB free-tier warning status. */
export async function getStorageUsageApi(refresh = false) {
  try {
    const query = refresh ? '?refresh=true' : '';
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/system/storage-usage${query}`,
      { headers: authHeaders() },
      6000
    );
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/** List the video assets owned by the authenticated user. */
export async function getVideosApi() {
  try {
    const res = await fetchWithTimeout(`${API_BASE_URL}/videos`, {
      headers: authHeaders(),
    });
    if (!res.ok) throw new Error('Failed to fetch videos.');
    return await res.json();
  } catch (err) {
    console.warn('Unable to list videos:', err.message);
    return null;
  }
}

/** Rename an uploaded video's display filename. */
export async function renameVideoApi(videoId, filename) {
  const res = await fetchWithTimeout(
    `${API_BASE_URL}/videos/${videoId}`,
    {
      method: 'PATCH',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ filename }),
    },
    6000
  );
  if (!res.ok) {
    throw new Error(await readError(res, 'Failed to rename video.'));
  }
  return await res.json();
}

/* ------------------------------------------------------------------ *
 * Tracking jobs
 * ------------------------------------------------------------------ */

export async function createJobApi({ videoId, confThreshold, cosineDist, maxAge, nInit, reidWeights, targetClasses }) {
  try {
    const res = await fetch(`${API_BASE_URL}/jobs`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        video_id: videoId,
        conf_threshold: confThreshold,
        max_cosine_distance: cosineDist,
        max_age: maxAge,
        n_init: nInit,
        reid_weights: reidWeights || undefined,
        target_classes: targetClasses || undefined,
      }),
    });
    if (!res.ok) {
      const err = await readError(res, 'Failed to create tracking job.');
      throw new Error(err);
    }
    return await res.json();
  } catch (err) {
    console.error('Tracking job dispatch failed:', err.message);
    throw err;
  }
}

export async function getJobsApi() {
  try {
    const res = await fetchWithTimeout(`${API_BASE_URL}/jobs`, {
      headers: authHeaders(),
    });
    if (!res.ok) throw new Error('Failed to fetch jobs.');
    return await res.json();
  } catch {
    return null; // Return null so UI maintains telemetry fallback
  }
}

/** Fetch a single tracking job by id. */
export async function getJobApi(jobId) {
  try {
    const res = await fetchWithTimeout(`${API_BASE_URL}/jobs/${jobId}`, {
      headers: authHeaders(),
    });
    if (!res.ok) throw new Error('Failed to fetch job.');
    return await res.json();
  } catch {
    return null;
  }
}

/** Fetch the aggregated tracking statistics for a job. */
export async function getJobResultsApi(jobId) {
  try {
    const res = await fetchWithTimeout(`${API_BASE_URL}/jobs/${jobId}/results`, {
      headers: authHeaders(),
    });
    if (!res.ok) throw new Error('Failed to fetch job results.');
    return await res.json();
  } catch {
    return null;
  }
}

/** Fetch the per-frame bounding box overlay payload for a job. */
export async function getJobFramesApi(jobId) {
  try {
    const res = await fetchWithTimeout(`${API_BASE_URL}/jobs/${jobId}/frames`, {
      headers: authHeaders(),
    });
    if (!res.ok) throw new Error('Failed to fetch frame data.');
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Download a job artifact through the authenticated API and trigger a browser save.
 * `kind` is either 'video' (annotated MP4) or 'mot' (tracking data text file).
 */
export async function downloadJobArtifactApi(jobId, kind) {
  const path = kind === 'mot' ? 'mot' : 'video';
  const res = await fetch(`${API_BASE_URL}/jobs/${jobId}/download/${path}`, {
    headers: authHeaders(),
  });

  if (!res.ok) {
    throw new Error(
      await readError(res, 'Artifact is not available for this job yet.')
    );
  }

  const blob = await res.blob();
  const objectUrl = window.URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = `${jobId}_${kind === 'mot' ? 'mot.txt' : 'annotated.mp4'}`;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.URL.revokeObjectURL(objectUrl);

  return true;
}

/* ------------------------------------------------------------------ *
 * Public Demo (unauthenticated read-only showcase)
 * ------------------------------------------------------------------ */

/** Fetch the 3 curated demo videos (public, no auth). */
export async function getDemoVideosApi() {
  try {
    const res = await fetchWithTimeout(`${API_BASE_URL}/demo/videos`);
    if (!res.ok) throw new Error('Failed to fetch demo videos.');
    return await res.json();
  } catch (err) {
    console.warn('Unable to list demo videos:', err.message);
    return null;
  }
}

/** Fetch the 3 curated demo tracking jobs (public, no auth). */
export async function getDemoJobsApi() {
  try {
    const res = await fetchWithTimeout(`${API_BASE_URL}/demo/jobs`);
    if (!res.ok) throw new Error('Failed to fetch demo jobs.');
    return await res.json();
  } catch {
    return null;
  }
}

/** Fetch a single public demo tracking job by id. */
export async function getDemoJobApi(jobId) {
  try {
    const res = await fetchWithTimeout(`${API_BASE_URL}/demo/jobs/${jobId}`);
    if (!res.ok) throw new Error('Failed to fetch demo job.');
    return await res.json();
  } catch {
    return null;
  }
}

/** Fetch aggregated tracking statistics for a public demo job. */
export async function getDemoJobResultsApi(jobId) {
  try {
    const res = await fetchWithTimeout(`${API_BASE_URL}/demo/jobs/${jobId}/results`);
    if (!res.ok) throw new Error('Failed to fetch demo job results.');
    return await res.json();
  } catch {
    return null;
  }
}

/** Fetch per-frame bounding box overlay payload for a public demo job. */
export async function getDemoJobFramesApi(jobId) {
  try {
    const res = await fetchWithTimeout(`${API_BASE_URL}/demo/jobs/${jobId}/frames`);
    if (!res.ok) throw new Error('Failed to fetch demo frame data.');
    return await res.json();
  } catch {
    return null;
  }
}

/** Download a public demo job artifact ('video' or 'mot'). */
export async function downloadDemoJobArtifactApi(jobId, kind) {
  const path = kind === 'mot' ? 'mot' : 'video';
  const res = await fetch(`${API_BASE_URL}/demo/jobs/${jobId}/download/${path}`);

  if (!res.ok) {
    throw new Error(
      await readError(res, 'Artifact is not available for this demo job yet.')
    );
  }

  const blob = await res.blob();
  const objectUrl = window.URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = objectUrl;
  anchor.download = `${jobId}_${kind === 'mot' ? 'mot.txt' : 'annotated.mp4'}`;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.URL.revokeObjectURL(objectUrl);

  return true;
}

/* ------------------------------------------------------------------ *
 * MOT17 benchmark
 * ------------------------------------------------------------------ */

/** Discover the MOT17 sequences available for evaluation. */
export async function getBenchmarkSequencesApi() {
  try {
    const res = await fetchWithTimeout(`${API_BASE_URL}/benchmark/sequences`, {
      headers: authHeaders(),
    });
    if (!res.ok) throw new Error('Failed to fetch benchmark sequences.');
    return await res.json();
  } catch (err) {
    console.warn('Unable to list benchmark sequences:', err.message);
    return null;
  }
}

/** Read the persisted benchmark evaluation history. */
export async function getBenchmarkResultsApi() {
  try {
    const res = await fetchWithTimeout(`${API_BASE_URL}/benchmark/results`, {
      headers: authHeaders(),
    });
    if (!res.ok) throw new Error('Failed to fetch benchmark results.');
    return await res.json();
  } catch (err) {
    console.warn('Unable to list benchmark results:', err.message);
    return null;
  }
}

/** Trigger a MOT17 CLEAR-MOT evaluation for a single sequence. */
export async function runBenchmarkApi({ sequenceName, resultsFile, jobId }) {
  const res = await fetch(`${API_BASE_URL}/benchmark/evaluate`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      sequence_name: sequenceName,
      results_file: resultsFile || null,
      job_id: jobId || null,
    }),
  });

  if (!res.ok) {
    throw new Error(await readError(res, 'Benchmark evaluation failed.'));
  }

  return await res.json();
}

/* ------------------------------------------------------------------ *
 * Job & Video Deletion (CRUD Completeness)
 * ------------------------------------------------------------------ */

/** Delete a tracking run and its output artifacts from the backend and database. */
export async function deleteJobApi(jobId) {
  const res = await fetch(`${API_BASE_URL}/jobs/${jobId}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  if (!res.ok) {
    throw new Error(await readError(res, 'Failed to delete tracking run.'));
  }
  return await res.json();
}

/** Delete a video and all associated jobs from the backend. */
export async function deleteVideoApi(videoId) {
  const res = await fetch(`${API_BASE_URL}/videos/${videoId}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  if (!res.ok) {
    throw new Error(await readError(res, 'Failed to delete video.'));
  }
  return await res.json();
}

/**
 * Live Tracking WebSocket URL resolver (includes JWT bearer token for authentication).
 */
export function getLiveWsUrl() {
  let base;
  if (BACKEND_BASE_URL.startsWith('http://')) {
    base = BACKEND_BASE_URL.replace('http://', 'ws://') + '/api/v1/live/ws';
  } else if (BACKEND_BASE_URL.startsWith('https://')) {
    base = BACKEND_BASE_URL.replace('https://', 'wss://') + '/api/v1/live/ws';
  } else {
    const wsProto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    base = `${wsProto}//${window.location.host}/api/v1/live/ws`;
  }
  const token = getToken();
  return token ? `${base}?token=${encodeURIComponent(token)}` : base;
}

/**
 * Get Live tracking system status & capacity.
 */
export async function getLiveStatusApi() {
  try {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/live/status`,
      { headers: authHeaders() },
      4000
    );
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Test a CCTV or IP Camera connection reachability and obtain stream properties.
 */
export async function testCctvConnectionApi(stream_url) {
  const res = await fetchWithTimeout(
    `${API_BASE_URL}/cctv/test-connection`,
    {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ stream_url }),
    },
    8000
  );
  if (!res.ok) {
    throw new Error(await readError(res, 'Failed to connect to CCTV / RTSP stream.'));
  }
  return await res.json();
}

/**
 * Start a CCTV / IP Camera tracking worker.
 */
export async function startCctvStreamApi({ camera_id, name, stream_url, confidence_threshold = 0.45 }) {
  const res = await fetchWithTimeout(
    `${API_BASE_URL}/cctv/start`,
    {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        camera_id,
        name,
        stream_url,
        confidence_threshold: Number(confidence_threshold) || 0.45,
      }),
    },
    10000
  );
  if (!res.ok) {
    throw new Error(await readError(res, 'Failed to start CCTV stream worker.'));
  }
  return await res.json();
}

/**
 * Fetch status and telemetry for a specific CCTV camera stream.
 */
export async function getCctvStatusApi(camera_id) {
  try {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/cctv/status/${camera_id}`,
      { headers: authHeaders() },
      3000
    );
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Fetch all active CCTV camera streams and statuses.
 */
export async function getAllCctvStatusApi() {
  try {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/cctv/status`,
      { headers: authHeaders() },
      3000
    );
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Stop a CCTV camera tracking worker.
 */
export async function stopCctvStreamApi(camera_id) {
  const res = await fetchWithTimeout(
    `${API_BASE_URL}/cctv/stop/${camera_id}`,
    {
      method: 'POST',
      headers: authHeaders(),
    },
    5000
  );
  if (!res.ok) {
    throw new Error(await readError(res, 'Failed to stop CCTV camera stream.'));
  }
  return await res.json();
}

/**
 * Get the low-latency HTTP Multipart MJPEG stream URL for a CCTV camera.
 * Can be plugged directly into an <img src={url} /> tag for instant browser playback.
 */
export function getCctvStreamUrl(camera_id) {
  const base = `${API_BASE_URL}/cctv/stream/${encodeURIComponent(camera_id)}`;
  const token = getToken();
  return token ? `${base}?token=${encodeURIComponent(token)}` : base;
}

/* ------------------------------------------------------------------ *
 * Rate Limiting & Enterprise Abuse Prevention API Services
 * ------------------------------------------------------------------ */

/**
 * Fetch all defined rate limiting rules, thresholds, and toggle states.
 */
export async function getRateLimitsApi() {
  try {
    const res = await fetchWithTimeout(
      `${API_BASE_URL}/system/rate-limits`,
      { headers: authHeaders() },
      4000
    );
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

/**
 * Toggle a rate limiting rule on/off or reconfigure its threshold dynamically.
 */
export async function toggleRateLimitRuleApi(ruleId, enabled, limit = null, windowSeconds = null) {
  const payload = { rule_id: ruleId };
  if (typeof enabled === 'boolean') payload.enabled = enabled;
  if (limit !== null) payload.limit = limit;
  if (windowSeconds !== null) payload.window_seconds = windowSeconds;

  const res = await fetchWithTimeout(
    `${API_BASE_URL}/system/rate-limits/toggle`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify(payload),
    },
    5000
  );
  if (!res.ok) {
    throw new Error(await readError(res, 'Failed to update rate limit configuration.'));
  }
  return await res.json();
}

/**
 * Reset all rate limiting configurations back to enterprise defaults.
 */
export async function resetRateLimitsApi() {
  const res = await fetchWithTimeout(
    `${API_BASE_URL}/system/rate-limits/reset`,
    {
      method: 'POST',
      headers: authHeaders(),
    },
    5000
  );
  if (!res.ok) {
    throw new Error(await readError(res, 'Failed to reset rate limits.'));
  }
  return await res.json();
}

/**
 * Submit password reset request.
 */
export async function requestPasswordResetApi(email) {
  const res = await fetchWithTimeout(
    `${API_BASE_URL}/auth/reset-password`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email }),
    },
    6000
  );
  if (!res.ok) {
    throw new Error(await readError(res, 'Password reset request failed.'));
  }
  return await res.json();
}

/**
 * Complete password reset using cryptographic token and candidate new password.
 */
export async function confirmPasswordResetApi(token, newPassword) {
  const res = await fetchWithTimeout(
    `${API_BASE_URL}/auth/reset-password/confirm`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, new_password: newPassword }),
    },
    8000
  );
  if (!res.ok) {
    throw new Error(await readError(res, 'Failed to reset password.'));
  }
  return await res.json();
}

/**
 * Change password for authenticated session.
 * Updates stored JWT when backend bumps token_version so current session remains active.
 */
export async function changePasswordApi(currentPassword, newPassword) {
  const res = await fetchWithTimeout(
    `${API_BASE_URL}/auth/change-password`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({
        current_password: currentPassword,
        new_password: newPassword,
      }),
    },
    6000
  );
  if (!res.ok) {
    throw new Error(await readError(res, 'Failed to change password.'));
  }
  const data = await res.json();
  if (data?.access_token) {
    setToken(data.access_token);
  }
  return data;
}

/**
 * Revoke all other active sessions across devices by bumping token_version.
 */
export async function revokeSessionsApi() {
  const res = await fetchWithTimeout(
    `${API_BASE_URL}/auth/revoke-sessions`,
    {
      method: 'POST',
      headers: authHeaders(),
    },
    6000
  );
  if (!res.ok) {
    throw new Error(await readError(res, 'Failed to revoke other sessions.'));
  }
  const data = await res.json();
  if (data?.access_token) {
    setToken(data.access_token);
  }
  return data;
}






/**
 * Update authenticated user's profile (full_name).
 */
export async function updateProfileApi(fullName) {
  const res = await fetchWithTimeout(
    `${API_BASE_URL}/auth/profile`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ full_name: fullName }),
    },
    6000
  );
  if (!res.ok) {
    throw new Error(await readError(res, 'Failed to update profile.'));
  }
  return await res.json();
}

/**
 * Persist notification and default MOT tracking preferences.
 */
export async function updatePreferencesApi(prefs) {
  const res = await fetchWithTimeout(
    `${API_BASE_URL}/auth/preferences`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify(prefs),
    },
    6000
  );
  if (!res.ok) {
    throw new Error(await readError(res, 'Failed to save preferences.'));
  }
  return await res.json();
}

/**
 * List active login devices/browsers for the current user.
 */
export async function getActiveSessionsApi() {
  const res = await fetchWithTimeout(
    `${API_BASE_URL}/auth/sessions`,
    { headers: authHeaders() },
    6000
  );
  if (!res.ok) {
    throw new Error(await readError(res, 'Failed to load active sessions.'));
  }
  return await res.json();
}

/**
 * Revoke a single active device session.
 */
export async function revokeSingleSessionApi(sessionId) {
  const res = await fetchWithTimeout(
    `${API_BASE_URL}/auth/sessions/${encodeURIComponent(sessionId)}`,
    {
      method: 'DELETE',
      headers: authHeaders(),
    },
    6000
  );
  if (!res.ok) {
    throw new Error(await readError(res, 'Failed to revoke session.'));
  }
  return await res.json();
}

/**
 * Permanently delete the authenticated user's account.
 */
export async function deleteAccountApi(password = null) {
  const res = await fetchWithTimeout(
    `${API_BASE_URL}/auth/account`,
    {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ password }),
    },
    8000
  );
  if (!res.ok) {
    throw new Error(await readError(res, 'Failed to delete account.'));
  }
  clearToken();
  return await res.json();
}
