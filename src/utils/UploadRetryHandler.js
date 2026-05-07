// UploadRetryHandler.js
// Handles transient 401 errors during bulk file/folder uploads.
// Instead of immediately redirecting to login (which interrupts an in-progress upload),
// this module retries the failed request up to MAX_RETRIES times with exponential backoff.
// Only if ALL retries fail does it fall through to the normal logout/redirect flow.
//
// USAGE (in add-document.js, at the top of the IIFE):
//   const { withUploadRetry, setUploadRetryActive } = require('./UploadRetryHandler');
//
// Then wrap any axios upload call:
//   const result = await withUploadRetry(() => axios.post(url, formData, config));
//
// Call setUploadRetryActive(true) before a bulk upload run starts,
// and setUploadRetryActive(false) when it ends (success or failure).
// While active, 401 errors are retried here instead of triggering a page redirect.

(function () {
  'use strict';

  // -------------------------------------------------------------------------
  // Configuration
  // -------------------------------------------------------------------------
  const MAX_RETRIES = 4;           // Number of retry attempts before giving up
  const BASE_DELAY_MS = 1500;      // Initial wait before first retry (ms)
  const BACKOFF_MULTIPLIER = 1.8;  // Each retry waits longer: 1.5s, 2.7s, 4.9s, 8.7s
  const RETRY_STATUS_CODES = [401, 503]; // HTTP status codes considered retryable
  // 401 = transient auth/deadlock, 503 = server temporarily unavailable

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------
  // Track whether an upload run is currently active.
  // When true, 401s are retried locally rather than immediately redirecting.
  let _uploadRetryActive = false;

  // Track whether a retry-exhausted redirect is already pending
  // (prevents multiple simultaneous upload failures all trying to redirect).
  let _redirectPending = false;

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  /**
   * Returns a promise that resolves after `ms` milliseconds.
   */
  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
  }

  /**
   * Extract the HTTP status code from an axios error or a plain Error object.
   * Returns null if the status cannot be determined.
   */
  function extractStatusCode(err) {
    if (!err) return null;
    try {
      // Axios error: err.response.status
      const fromResponse = err && err.response && err.response.status;
      if (fromResponse) return Number(fromResponse);

      // Custom property set by some interceptors
      const fromProp = err.statusCode || err.status;
      if (fromProp) return Number(fromProp);

      // Check the error message for an HTTP status pattern like "401: {...}"
      const msg = String((err && err.message) || '');
      const match = msg.match(/^(\d{3})[\s:]/);
      if (match) return Number(match[1]);
    } catch (_) { /* ignore */ }
    return null;
  }

  /**
   * Returns true if the error looks like a retryable upload failure.
   * Specifically:
   *   - HTTP 401 with a deadlock/session-check message (transient server-side error)
   *   - HTTP 401 in general while an upload is active (may be token refresh race)
   *   - HTTP 503 (server temporarily unavailable)
   */
  function isRetryableError(err) {
    const status = extractStatusCode(err);
    if (!status) return false;
    if (!RETRY_STATUS_CODES.includes(status)) return false;

    // For 401 specifically, also accept if the body mentions "deadlock" or
    // "session status" — these are server-side transient failures, not real
    // authentication rejections.
    if (status === 401) {
      try {
        const body = JSON.stringify(err.response && err.response.data ? err.response.data : {});
        const msg = String((err && err.message) || '');
        const combined = (body + ' ' + msg).toLowerCase();
        const isDeadlock = combined.includes('deadlock') ||
          combined.includes('session status') ||
          combined.includes('unexpected error') ||
          combined.includes('transaction');
        // If it's clearly a deadlock/transient, always retry.
        if (isDeadlock) return true;
        // If an upload is active, also retry plain 401s
        // (could be a token-refresh race during a long bulk operation).
        if (_uploadRetryActive) return true;
      } catch (_) { /* ignore */ }
    }

    return status === 503;
  }

  /**
   * Trigger the normal unauthorized flow (alert + logout/redirect).
   * Only fires once even if multiple upload failures exhaust their retries
   * simultaneously.
   */
  function triggerLogoutFlow() {
    if (_redirectPending) return;
    _redirectPending = true;

    try {
      // Show alert once (matches the existing UnauthorizedHandler behaviour)
      if (typeof window !== 'undefined') {
        if (!window.__oisUnauthorizedAlertShown) {
          window.__oisUnauthorizedAlertShown = true;
          setTimeout(() => {
            try {
              window.alert(
                'Your session has expired after multiple retry attempts (401 Unauthorized).\n' +
                'Please log in again.'
              );
            } catch (_) { /* ignore if window is gone */ }
          }, 0);
        }
      }
    } catch (_) { /* ignore */ }

    // Delegate to the existing handler's logout path.
    // The global flag __oisUnauthorizedHandlingInProgress prevents double-firing.
    try {
      const globalObj = (typeof globalThis !== 'undefined') ? globalThis
        : (typeof window !== 'undefined' ? window : global);

      if (globalObj && !globalObj.__oisUnauthorizedHandlingInProgress) {
        globalObj.__oisUnauthorizedHandlingInProgress = true;

        // Prefer IPC logout (Electron main-process session clear + navigate)
        const ipcRenderer = (() => {
          try { return require('electron').ipcRenderer; } catch (_) { return null; }
        })();

        if (ipcRenderer && typeof ipcRenderer.send === 'function') {
          ipcRenderer.send('logout');
        } else if (typeof window !== 'undefined' && window.location) {
          try { window.location.href = '../login/login.html'; } catch (_) { /* ignore */ }
        }

        // Release the lock after a short delay
        setTimeout(() => {
          try { globalObj.__oisUnauthorizedHandlingInProgress = false; } catch (_) { /* ignore */ }
        }, 1500);
      }
    } catch (_) { /* ignore */ }
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  /**
   * Mark whether a bulk upload run is currently active.
   * While active, 401 errors are caught and retried up to MAX_RETRIES times
   * before the normal redirect/logout flow is triggered.
   *
   * @param {boolean} active
   */
  function setUploadRetryActive(active) {
    _uploadRetryActive = !!active;
    if (!active) {
      // Reset redirect guard when the upload run finishes so the next run starts clean.
      _redirectPending = false;
    }
  }

  /**
   * Wraps an async function (typically an axios call) with retry logic.
   *
   * If the call fails with a retryable status code (401/503), it will be
   * retried up to MAX_RETRIES times with exponential backoff.
   * After MAX_RETRIES failures the function throws the last error AND
   * triggers the logout/redirect flow.
   *
   * Non-retryable errors are re-thrown immediately without any retry.
   *
   * @param {() => Promise<any>} fn  - The async function to execute (called with no args).
   * @param {object}             [opts]
   * @param {number}             [opts.maxRetries=MAX_RETRIES]   - Override retry count.
   * @param {number}             [opts.baseDelayMs=BASE_DELAY_MS] - Override initial delay.
   * @param {Function}           [opts.onRetry]  - Called before each retry: (attempt, delayMs, err) => void
   * @returns {Promise<any>}
   */
  async function withUploadRetry(fn, opts) {
    const maxRetries = (opts && typeof opts.maxRetries === 'number') ? opts.maxRetries : MAX_RETRIES;
    const baseDelay = (opts && typeof opts.baseDelayMs === 'number') ? opts.baseDelayMs : BASE_DELAY_MS;
    const onRetry = (opts && typeof opts.onRetry === 'function') ? opts.onRetry : null;

    let lastError = null;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastError = err;

        // If this is the last attempt OR the error is not retryable, give up.
        if (attempt >= maxRetries || !isRetryableError(err)) {
          const status = extractStatusCode(err);
          // Only trigger logout for 401 (not 503 or other retryable codes).
          if (status === 401) {
            triggerLogoutFlow();
          }
          throw err;
        }

        // Calculate delay for this retry attempt (exponential backoff with jitter)
        const rawDelay = baseDelay * Math.pow(BACKOFF_MULTIPLIER, attempt);
        // Add ±15% jitter to prevent thundering-herd when many files fail at once
        const jitter = rawDelay * 0.15 * (Math.random() * 2 - 1);
        const delayMs = Math.round(Math.max(500, rawDelay + jitter));

        if (onRetry) {
          try { onRetry(attempt + 1, delayMs, err); } catch (_) { /* ignore */ }
        }

        const status = extractStatusCode(err);
        console.warn(
          `[UploadRetry] Attempt ${attempt + 1}/${maxRetries} failed` +
          ` (HTTP ${status || 'unknown'}). Retrying in ${delayMs}ms…`,
          err && err.message ? err.message : err
        );

        await sleep(delayMs);
      }
    }

    // Should not normally reach here, but just in case:
    throw lastError;
  }

  // -------------------------------------------------------------------------
  // Export
  // -------------------------------------------------------------------------
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { withUploadRetry, setUploadRetryActive, MAX_RETRIES };
  } else if (typeof window !== 'undefined') {
    window.UploadRetryHandler = { withUploadRetry, setUploadRetryActive, MAX_RETRIES };
  }
})();
