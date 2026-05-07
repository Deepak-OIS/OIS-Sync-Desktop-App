// UnauthorizedHandler.js
// Centralized 401 handling for renderer-side API calls (fetch + axios).
//
// BEHAVIOUR CHANGE (vs original):
//   Instead of immediately alerting + redirecting to login on the first 401,
//   the handler now:
//     1. Retries the failed request up to MAX_RETRIES (4) times with
//        exponential backoff.
//     2. Shows a non-blocking toast notification on each retry so the user
//        knows something is happening.
//     3. Only if ALL retries are exhausted does it show the "session expired"
//        alert and trigger the logout/redirect flow.
//
//   This covers EVERY API call in the application (fetch + axios) because
//   both are intercepted here.  No changes are needed anywhere else.

function installUnauthorizedHandlers(options = {}) {
  const globalObj =
    typeof globalThis !== 'undefined'
      ? globalThis
      : typeof window !== 'undefined'
      ? window
      : global;

  if (!globalObj) return;

  // Prevent double-installation.
  if (globalObj.__oisUnauthorizedHandlersInstalled) return;
  globalObj.__oisUnauthorizedHandlersInstalled = true;

  const ipcRenderer = options.ipcRenderer;

  // -------------------------------------------------------------------------
  // Configuration
  // -------------------------------------------------------------------------
  // 5 + 12.5 + 31 + 78 = ~126.5 seconds (with ±15% jitter on each)
  const MAX_RETRIES   = 4;
  const BASE_DELAY_MS = 5000; 
  const BACKOFF_MULT  = 2.5;
  const TOAST_HIDE_MS = 10000;

  // -------------------------------------------------------------------------
  // Helpers — session / page detection (unchanged from original)
  // -------------------------------------------------------------------------

  const getSessionToken = () => {
    try {
      if (typeof window === 'undefined' || !window.localStorage) return null;
      return (
        window.localStorage.getItem('session.dmsToken') ||
        window.localStorage.getItem('token') ||
        null
      );
    } catch (_) {
      return null;
    }
  };

  const isProbablyJwtExpired = (token) => {
    try {
      if (!token || typeof token !== 'string') return false;
      const parts = token.split('.');
      if (parts.length !== 3) return false;
      const payload = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const padded   = payload + '='.repeat((4 - (payload.length % 4)) % 4);
      const json     = Buffer.from(padded, 'base64').toString('utf8');
      const data     = JSON.parse(json);
      const exp      = data && typeof data.exp === 'number' ? data.exp : null;
      if (!exp) return false;
      const nowSec   = Math.floor(Date.now() / 1000);
      return nowSec >= exp - 5;
    } catch (_) {
      return false;
    }
  };

  const isLoginPage = () => {
    try {
      if (typeof window === 'undefined' || !window.location) return false;
      const p = String(window.location.pathname || '').toLowerCase();
      return p.includes('/login/login.html') || p.endsWith('login.html');
    } catch (_) {
      return false;
    }
  };

  // -------------------------------------------------------------------------
  // Retry toast  (lightweight — no dependency on any UI framework)
  // -------------------------------------------------------------------------

  /**
   * Show or update a small fixed toast in the bottom-right corner.
   * Creates the element on first call; reuses it afterwards.
   */
  function showRetryToast(message) {
    try {
      if (typeof window === 'undefined' || typeof document === 'undefined') return;

      let toast = document.getElementById('__oisRetryToast');
      if (!toast) {
        toast = document.createElement('div');
        toast.id = '__oisRetryToast';
        Object.assign(toast.style, {
          position:     'fixed',
          bottom:       '24px',
          right:        '24px',
          zIndex:       '2147483647',   // max z-index
          background:   '#1a1a2e',
          color:        '#f0f0f0',
          padding:      '12px 18px',
          borderRadius: '8px',
          fontSize:     '13px',
          lineHeight:   '1.5',
          boxShadow:    '0 4px 16px rgba(0,0,0,0.35)',
          maxWidth:     '360px',
          pointerEvents:'none',
          transition:   'opacity 0.25s ease',
          opacity:      '0',
        });
        document.body.appendChild(toast);
      }

      // Clear any pending hide timer
      if (toast.__hideTimer) {
        clearTimeout(toast.__hideTimer);
        toast.__hideTimer = null;
      }

      toast.textContent = message;
      toast.style.opacity = '1';

      toast.__hideTimer = setTimeout(() => {
        toast.style.opacity = '0';
      }, TOAST_HIDE_MS);
    } catch (_) {
      // Toast is purely cosmetic — never let it break the retry flow.
    }
  }

  function hideRetryToast() {
    try {
      const toast = document.getElementById('__oisRetryToast');
      if (!toast) return;
      if (toast.__hideTimer) { clearTimeout(toast.__hideTimer); toast.__hideTimer = null; }
      toast.style.opacity = '0';
    } catch (_) {}
  }

  // -------------------------------------------------------------------------
  // Sleep helper
  // -------------------------------------------------------------------------
  const sleep = (ms) =>
    new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));

  // -------------------------------------------------------------------------
  // Retry delay calculator  (exponential backoff + ±15 % jitter)
  // -------------------------------------------------------------------------
  function retryDelay(attempt) {
    const raw    = BASE_DELAY_MS * Math.pow(BACKOFF_MULT, attempt);
    const jitter = raw * 0.15 * (Math.random() * 2 - 1);
    return Math.round(Math.max(500, raw + jitter));
  }

  // -------------------------------------------------------------------------
  // Core retry wrapper
  //
  // Wraps ANY async function `fn` (an axios call, a fetch call, etc.).
  // • On success (no error):       returns the result immediately.
  // • On non-401 error:            re-throws immediately (unchanged behaviour).
  // • On 401 error:
  //     – retries up to MAX_RETRIES times with backoff + toast notifications.
  //     – if all retries fail:     calls handleUnauthorized() → alert + logout.
  //     – re-throws the last error so the caller can also record the failure.
  // -------------------------------------------------------------------------
  async function withRetry(fn, context) {
    let lastErr = null;

    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        const result = await fn();
        if (attempt > 0) {
          // Succeeded after at least one retry — hide toast and clear guard flags.
          hideRetryToast();
          try { globalObj.__oisUnauthorizedHandlingInProgress = false; } catch (_) {}
        }
        return result;
      } catch (err) {
        lastErr = err;

        // Is this actually a 401?
        const status = extractStatus(err);
        if (status !== 401) throw err; // Not a 401 — re-throw immediately.

        // Already on login page — don't retry, just bail.
        if (isLoginPage()) throw err;

        // Last attempt exhausted — trigger full logout.
        if (attempt >= MAX_RETRIES) {
          hideRetryToast();
          handleUnauthorized(context || 'retry-exhausted');
          throw err;
        }

        // ---- Retry path ----
        const delay = retryDelay(attempt);
        const attNum = attempt + 1;
        showRetryToast(
          `⚠️ Session error (401) — retrying… (${attNum} / ${MAX_RETRIES})\n` +
          `Next attempt in ${(delay / 1000).toFixed(1)} s`
        );

        console.warn(
          `[UnauthorizedHandler] 401 received (${context || 'unknown'}).` +
          ` Retry ${attNum}/${MAX_RETRIES} in ${delay}ms.`
        );

        await sleep(delay);
      }
    }

    // Should never reach here, but satisfy linter.
    throw lastErr;
  }

  // -------------------------------------------------------------------------
  // Extract HTTP status from various error shapes
  // -------------------------------------------------------------------------
  function extractStatus(err) {
    if (!err) return null;
    try {
      if (err.response && err.response.status)           return Number(err.response.status);
      if (err.statusCode)                                return Number(err.statusCode);
      if (err.status)                                    return Number(err.status);
      // fetch Response-like object stored on the error
      if (err.responseStatus)                            return Number(err.responseStatus);
      // Message pattern "401: {...}"
      const m = String(err.message || '').match(/^(\d{3})[\s:]/);
      if (m) return Number(m[1]);
    } catch (_) {}
    return null;
  }

  // -------------------------------------------------------------------------
  // handleUnauthorized  (fires ONLY after all retries are exhausted)
  // Identical logic to the original — alert once, then logout/redirect.
  // -------------------------------------------------------------------------
  const handleUnauthorized = (source) => {
    try {
      if (globalObj.__oisUnauthorizedHandlingInProgress) return;
      globalObj.__oisUnauthorizedHandlingInProgress = true;

      if (isLoginPage()) {
        globalObj.__oisUnauthorizedHandlingInProgress = false;
        return;
      }

      const msg =
        source === 'session'
          ? 'Your session has expired. Please login again.'
          : 'Your session has expired (401 Unauthorized) — all retry attempts failed.\nPlease login again.';

      showAlertOnce(msg);

      if (ipcRenderer && typeof ipcRenderer.send === 'function') {
        ipcRenderer.send('logout');
      } else if (typeof window !== 'undefined' && window.location) {
        try { window.location.href = '../login/login.html'; } catch (_) {}
      }

      setTimeout(() => {
        try { globalObj.__oisUnauthorizedHandlingInProgress = false; } catch (_) {}
      }, 1500);
    } catch (_) {
      try { globalObj.__oisUnauthorizedHandlingInProgress = false; } catch (_) {}
    }
  };

  const showAlertOnce = (message) => {
    try {
      if (typeof window === 'undefined') return;
      if (globalObj.__oisUnauthorizedAlertShown) return;
      globalObj.__oisUnauthorizedAlertShown = true;
      if (typeof window.alert === 'function') window.alert(message);
    } catch (_) {}
  };

  // -------------------------------------------------------------------------
  // Session watchdog  (unchanged logic — polls every 15 s)
  // -------------------------------------------------------------------------
  const startSessionWatchdog = () => {
    try {
      if (globalObj.__oisSessionWatchdogStarted) return;
      globalObj.__oisSessionWatchdogStarted = true;

      const intervalMs = 15000;
      globalObj.__oisSessionWatchdogTimer = setInterval(async () => {
        try {
          if (isLoginPage()) return;
          if (globalObj.__oisUnauthorizedHandlingInProgress) return;

          const token = getSessionToken();
          if (!token) {
            handleUnauthorized('session');
            return;
          }

          if (isProbablyJwtExpired(token)) {
            handleUnauthorized('session');
            return;
          }

          if (ipcRenderer && typeof ipcRenderer.invoke === 'function') {
            let sessionData = null;
            try {
              sessionData = await ipcRenderer.invoke('get-session-data');
            } catch (_) {}
            if (sessionData === null || sessionData === undefined) {
              handleUnauthorized('session');
            }
          }
        } catch (_) {}
      }, intervalMs);
    } catch (_) {}
  };

  // -------------------------------------------------------------------------
  // axios interceptor  — retry on 401 before rejecting
  // -------------------------------------------------------------------------
  try {
    const axios = require('axios');
    if (axios && axios.interceptors && axios.interceptors.response) {
      axios.interceptors.response.use(
        (response) => response,
        async (error) => {
          try {
            const status = error?.response?.status;
            if (status === 401) {
              // Grab the original request config so we can replay it.
              const originalConfig = error.config;

              // Avoid retrying the retry itself (prevents infinite loops).
              if (originalConfig && !originalConfig.__oisRetryCount) {
                originalConfig.__oisRetryCount = 0;
              }

              if (
                originalConfig &&
                originalConfig.__oisRetryCount < MAX_RETRIES
              ) {
                originalConfig.__oisRetryCount += 1;
                const attempt = originalConfig.__oisRetryCount;
                const delay   = retryDelay(attempt - 1);

                showRetryToast(
                  `⚠️ Session error (401) — retrying… (${attempt} / ${MAX_RETRIES})\n` +
                  `Next attempt in ${(delay / 1000).toFixed(1)} s`
                );

                console.warn(
                  `[UnauthorizedHandler][axios] 401 on ${originalConfig.url}.` +
                  ` Retry ${attempt}/${MAX_RETRIES} in ${delay}ms.`
                );

                await sleep(delay);

                // Re-issue the exact same request via axios.
                return axios(originalConfig);
              }

              // All retries exhausted.
              hideRetryToast();
              handleUnauthorized('axios');
            }
          } catch (_) {}

          return Promise.reject(error);
        }
      );
    }
  } catch (_) {
    // axios not available on this page
  }

  // -------------------------------------------------------------------------
  // fetch wrapper  — retry on 401 before returning the response
  // -------------------------------------------------------------------------
  try {
    if (
      typeof window !== 'undefined' &&
      typeof window.fetch === 'function' &&
      !window.__oisOriginalFetch
    ) {
      window.__oisOriginalFetch = window.fetch.bind(window);

      window.fetch = async (...args) => {
        // Track retry count on the Request/URL level via a WeakMap-keyed counter.
        // Because fetch args can be a string URL or a Request object we use a
        // simple closure-level Map keyed on a serialised request fingerprint.

        const fingerprint = (() => {
          try {
            const [input, init] = args;
            const url    = typeof input === 'string' ? input : (input && input.url) || '';
            const method = (init && init.method) || (input && input.method) || 'GET';
            return `${method}::${url}`;
          } catch (_) {
            return String(Math.random());
          }
        })();

        // Use a closure-level counter map so each logical request tracks its own retries.
        if (!window.__oisFetchRetryCounts) window.__oisFetchRetryCounts = {};
        if (!window.__oisFetchRetryCounts[fingerprint]) {
          window.__oisFetchRetryCounts[fingerprint] = 0;
        }

        // Execute with retry
        for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
          const res = await window.__oisOriginalFetch(...args);

          if (res.status !== 401) {
            // Success (or non-401 error) — clean up counter and return.
            try { delete window.__oisFetchRetryCounts[fingerprint]; } catch (_) {}
            return res;
          }

          // 401 received.
          if (isLoginPage()) {
            try { delete window.__oisFetchRetryCounts[fingerprint]; } catch (_) {}
            return res;
          }

          if (attempt >= MAX_RETRIES) {
            // All retries exhausted.
            hideRetryToast();
            try { delete window.__oisFetchRetryCounts[fingerprint]; } catch (_) {}
            handleUnauthorized('fetch');
            return res; // Return the 401 response so the caller can inspect it.
          }

          const delay   = retryDelay(attempt);
          const attNum  = attempt + 1;
          showRetryToast(
            `⚠️ Session error (401) — retrying… (${attNum} / ${MAX_RETRIES})\n` +
            `Next attempt in ${(delay / 1000).toFixed(1)} s`
          );

          console.warn(
            `[UnauthorizedHandler][fetch] 401 on ${fingerprint}.` +
            ` Retry ${attNum}/${MAX_RETRIES} in ${delay}ms.`
          );

          await sleep(delay);
        }
      };
    }
  } catch (_) {
    // ignore
  }

  // -------------------------------------------------------------------------
  // Start session watchdog
  // -------------------------------------------------------------------------
  startSessionWatchdog();
}

module.exports = { installUnauthorizedHandlers };
