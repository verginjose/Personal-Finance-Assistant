import { reportBounds } from './ledger-time.js';
/* ═══════════════════════════════════════════════════════════════════════════
   api.js — Fetch wrapper with JWT injection + toast notifications
   ═══════════════════════════════════════════════════════════════════════════ */

import { createOfflineLedger } from './offline-ledger.js';
import { createWebGroups, groupExpenseRequest } from './offline/web-groups.js';
import { createWebLedger, downloadLedgerSnapshot, ledgerRequest } from './offline/web-ledger.js';
import { createOfflinePlanning } from './offline/planning.js';
import { createNotificationReads } from './offline/notification-reads.js';
import { createWebReadStore } from './offline/web-store.js';
import { LOCAL_ANALYTICS_PATHS } from './offline/analytics.js';
import { nativeNotificationPayload, webNotificationPayload } from './native-notifications.js';

// Only the bundled Android origin uses cross-origin requests. Keep the
// browser deployment same-origin and never accept a caller-provided API host.
export const MOBILE_ORIGIN = 'https://mobile.verginjose.cloud';
export const MOBILE_API_ORIGIN = 'https://verginjose.cloud';
// Capacitor's Android WebView can report its local origin differently across
// WebView versions. Native platform identity is the reliable boundary here;
// ordinary Firefox/desktop browsers do not expose this Capacitor signal.
export const isNativeMobile = () => window.Capacitor?.isNativePlatform?.() === true
  && window.Capacitor?.getPlatform?.() === 'android';
export const apiOrigin = () => isNativeMobile() ? MOBILE_API_ORIGIN : '';
const API_BASE = '/api';

/**
 * Session storage policy.
 *
 * The access token lives only in this module (memory). The refresh token is an
 * HttpOnly, SameSite cookie set by auth-service and is never readable from
 * JavaScript. A localStorage flag records that a session may exist so the
 * shell can render and silently refresh after a page reload; it carries no
 * credential, so it is safe for scripts to see.
 */
const SESSION_FLAG = 'pfa_session';
const WEB_LOGOUT_PENDING = 'pfa_logout_pending';
let webLogout;
let accessToken = null;
let sessionRevision = 0;

export const Auth = {
  getToken()       { return accessToken; },
  // Kept for callers that predate the cookie migration. There is no
  // JS-readable refresh token any more.
  getRefresh()     { return null; },
  getUserId()      { return localStorage.getItem('pfa_userId'); },
  getEmail()       { return localStorage.getItem('pfa_email'); },
  getName()               { return localStorage.getItem('pfa_name');},
  getDefaultCurrency()    { return localStorage.getItem('pfa_defaultCurrency') || 'INR'; },
  setDefaultCurrency(c)   { if (c) localStorage.setItem('pfa_defaultCurrency', String(c).toUpperCase()); },
  hasSession()     { try { return localStorage.getItem(SESSION_FLAG) === '1'; } catch { return false; } },
  isLoggedIn()     { return !!accessToken || this.hasSession(); },

  save(data) {
    cancelSessionRetry();
    const previousOwner = this.getUserId();
    if (previousOwner !== String(data.userId)) {
      webReadStore?.lock();
      SseManager.clearCursor(previousOwner);
      SseManager.disconnect();
      clearNativeNotifications();
    }
    sessionRevision++;
    invalidateReadCache();
    accessToken = data.token || null;
    localStorage.setItem('pfa_userId',  data.userId);
    localStorage.setItem('pfa_email',   data.email);
    localStorage.setItem('pfa_name',    data.name || data.username || '');
    if (data.defaultCurrency) this.setDefaultCurrency(data.defaultCurrency);
    localStorage.removeItem(WEB_LOGOUT_PENDING);
    try { localStorage.setItem(SESSION_FLAG, '1'); } catch { /* storage unavailable */ }
    scheduleProactiveRefresh();
    offlineLedger?.kick();
  },

  clearInMemory() {
    cancelSessionRetry();
    SseManager.disconnect();
    clearNativeNotifications();
    sessionRevision++;
    invalidateReadCache();
    accessToken = null;
    clearTimeout(proactiveRefreshTimer);
    webReadStore?.lock();
  },

  clear() {
    SseManager.clearCursor(this.getUserId());
    this.clearInMemory();
    ['pfa_token','pfa_refresh','pfa_userId','pfa_email','pfa_name','pfa_defaultCurrency', SESSION_FLAG]
      .forEach(k => localStorage.removeItem(k));
  }
};

export const isFriendRequestNotification = (item) =>
  item.event === 'friend-invite' || item.event === 'friend-invite-accepted';

const CURSOR_PREFIX = 'pfa_live_cursor:';
const WATCHDOG_TIMEOUT_MS = 45_000;

export const SseManager = {
  eventSource: null,
  _reconnectTimer: null,
  _watchdogTimer: null,
  _connecting: null,
  _retryDelay: 1500,
  _maxRetryDelay: 30000,
  _status: 'idle',
  _seenEvents: new Set(),

  getCursor(owner = Auth.getUserId()) {
    if (!owner) return null;
    try { return globalThis.sessionStorage?.getItem(CURSOR_PREFIX + owner) || null; }
    catch { return null; }
  },

  setCursor(owner, cursor) {
    if (!owner || !cursor) return;
    try { globalThis.sessionStorage?.setItem(CURSOR_PREFIX + owner, String(cursor)); }
    catch { /* storage unavailable */ }
  },

  clearCursor(owner) {
    if (!owner) return;
    try { globalThis.sessionStorage?.removeItem(CURSOR_PREFIX + owner); }
    catch { /* storage unavailable */ }
  },

  _setStatus(status) {
    if (this._status === status) return;
    this._status = status;
    window.dispatchEvent(new CustomEvent('live-sync-status', { detail: { status } }));
  },

  _rememberEvent(owner, kind, id) {
    if (!id) return true;
    const key = `${owner}:${kind}:${id}`;
    if (this._seenEvents.has(key)) return false;
    this._seenEvents.add(key);
    if (this._seenEvents.size > 500) {
      const oldest = this._seenEvents.values().next().value;
      this._seenEvents.delete(oldest);
    }
    return true;
  },

  _resetWatchdog() {
    clearTimeout(this._watchdogTimer);
    if (!this.eventSource) return;
    this._watchdogTimer = setTimeout(() => {
      if (!this.eventSource) return;
      this._closeSource();
      this._setStatus('reconnecting');
      this._scheduleReconnect();
    }, WATCHDOG_TIMEOUT_MS);
  },

  connect() {
    if (this.eventSource) return;          // already connected
    if (this._reconnectTimer) return;      // reconnect already scheduled
    if (this._connecting) return;          // ticket request in flight

    const userId = Auth.getUserId();
    if (!userId || !Auth.isLoggedIn()) return;

    this._setStatus(this._status === 'reconnecting' ? 'reconnecting' : 'connecting');

    // EventSource cannot set an Authorization header. Rather than put the
    // long-lived access token in the URL (history, Referer, nginx logs), ask
    // auth-service for a short-lived single-purpose stream ticket.
    const pending = {};
    this._connecting = pending;
    request('POST', '/auth/stream-ticket')
      .then((data) => {
        if (this._connecting !== pending || Auth.getUserId() !== userId || !Auth.isLoggedIn()) return;
        if (!data || !data.ticket) throw new Error('No stream ticket');
        const cursor = this.getCursor(userId);
        const query = `ticket=${encodeURIComponent(data.ticket)}`
          + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : '');
        this.eventSource = new EventSource(
          `${apiOrigin()}${API_BASE}/command/notifications/stream?${query}`);
        this._wireSource(userId);
        this._resetWatchdog();
      })
      .catch(() => {
        if (this._connecting === pending) {
          this._setStatus('reconnecting');
          this._scheduleReconnect();
        }
      })
      .finally(() => {
        if (this._connecting === pending) this._connecting = null;
      });
  },

  _wireSource(owner = Auth.getUserId()) {
    const source = this.eventSource;
    source.onopen = () => {
      if (source !== this.eventSource) return;
      this._retryDelay = 1500;
      this._resetWatchdog();
      this._setStatus('connected');
    };

    source.addEventListener('ping', (e) => {
      if (source !== this.eventSource || !owner || owner !== Auth.getUserId()) return;
      this._resetWatchdog();
      if (typeof e?.data === 'string' && e.data.startsWith('v1:') && !this.getCursor(owner)) {
        this.setCursor(owner, e.data);
      }
    });

    source.addEventListener('notification', (e) => {
      if (source !== this.eventSource || !owner || owner !== Auth.getUserId() || !Auth.isLoggedIn()) return;
      this._resetWatchdog();
      try {
        const data = JSON.parse(e.data);
        if (data.notificationId != null && !this._rememberEvent(owner, 'n', data.notificationId)) {
          return;
        }
        if (isFriendRequestNotification(data)) {
          if (isNativeMobile() && document.visibilityState !== 'visible') showSystemNotification(data);
          window.dispatchEvent(new CustomEvent(data.event, { detail: data }));
          window.dispatchEvent(new CustomEvent('app-notification', { detail: data }));
          return;
        }
        if (data.status === 'SUCCESS' || data.status === 'ERROR' || data.status === 'INFO') {
          if (document.visibilityState !== 'visible') showSystemNotification(data);
          if (data.event) {
            window.dispatchEvent(new CustomEvent(data.event, { detail: data }));
          } else {
            window.dispatchEvent(new CustomEvent('ocr-completed', { detail: data }));
          }
          window.dispatchEvent(new CustomEvent('app-notification', { detail: data }));
        }
      } catch (err) {
        console.error('Failed to parse SSE notification', err);
      }
    });

    source.addEventListener('change', (e) => {
      if (source !== this.eventSource || !owner || owner !== Auth.getUserId() || !Auth.isLoggedIn()) return;
      this._resetWatchdog();
      try {
        const data = JSON.parse(e.data);
        if (data?.eventId && !this._rememberEvent(owner, 'c', data.eventId)) return;
        // Live delivery can overtake missed changes. Only replay confirms a contiguous cursor.
        window.dispatchEvent(new CustomEvent('app-change', { detail: data }));
      } catch (err) {
        console.error('Failed to parse SSE change event', err);
      }
    });

    source.addEventListener('resync-required', (e) => {
      if (source !== this.eventSource || !owner || owner !== Auth.getUserId() || !Auth.isLoggedIn()) return;
      this._resetWatchdog();
      let detail = {};
      try { detail = JSON.parse(e.data || '{}'); } catch { /* ignore */ }
      window.dispatchEvent(new CustomEvent('app-resync-required', { detail }));
    });

    source.onerror = () => {
      if (source !== this.eventSource) return;
      // Always close and mint a fresh short-lived stream ticket on reconnect;
      // never let EventSource reuse a potentially expired single-use ticket.
      this._closeSource();
      this._setStatus('reconnecting');
      this._scheduleReconnect();
    };
  },

  _closeSource() {
    clearTimeout(this._watchdogTimer);
    this._watchdogTimer = null;
    if (this.eventSource) {
      this.eventSource.close();
      this.eventSource = null;
    }
  },

  _scheduleReconnect() {
    if (this._reconnectTimer) return;      // already scheduled
    const jitter = Math.floor(Math.random() * 400);
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this.connect();
    }, this._retryDelay + jitter);
    // Exponential backoff: 1.5s → 3s → 6s → 12s → 24s → 30s (capped)
    this._retryDelay = Math.min(this._retryDelay * 2, this._maxRetryDelay);
  },

  disconnect() {
    this._connecting = null;
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    this._seenEvents.clear();
    this._retryDelay = 1500;
    this._closeSource();
    this._setStatus('idle');
  }
};

let isRefreshing = false;
let refreshPromise = null;
let proactiveRefreshTimer = null;

function tokenClaims(token) {
  try {
    const part = token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return JSON.parse(atob(part.padEnd(Math.ceil(part.length / 4) * 4, '=')));
  } catch {
    return null;
  }
}

function tokenExpiryMs(token) {
  const exp = tokenClaims(token)?.exp;
  return exp ? exp * 1000 : null;
}

function timedOptions(options, timeout) {
  return timeout && typeof AbortSignal.timeout === 'function'
    ? { ...options, signal: AbortSignal.timeout(timeout) } : options;
}

/** Notification permission must be requested from a user gesture. */
export async function requestNotificationPermission() {
  if (isNativeMobile()) {
    try {
      const result = await window.Capacitor.Plugins.VaravuNotifications.request();
      return result.granted ? 'granted' : 'denied';
    } catch { return 'unsupported'; }
  }
  if (!('Notification' in window)) return 'unsupported';
  if (Notification.permission !== 'default') return Notification.permission;
  try { return await Notification.requestPermission(); } catch { return 'default'; }
}

function clearNativeNotifications() {
  if (isNativeMobile()) {
    window.Capacitor?.Plugins?.VaravuNotifications?.clear?.()?.catch(() => {});
  }
}

function showSystemNotification(data) {
  if (isNativeMobile()) {
    const payload = nativeNotificationPayload(data);
    if (payload) window.Capacitor?.Plugins?.VaravuNotifications?.show?.(payload)?.catch(() => {});
    return;
  }
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  // A toast already covers the foreground case; the OS notification is for
  // tabs the user cannot see.
  if (document.visibilityState === 'visible') return;
  try {
    const { title, body, tag } = webNotificationPayload(data);
    const n = new Notification(title, {
      body,
      tag,
      icon: '/assets/varavu-mark.png',
    });
    n.onclick = () => { window.focus(); n.close(); };
  } catch { /* some browsers reject notifications without a service worker */ }
}

/**
 * Rotate the session using the HttpOnly refresh cookie. The cookie is sent
 * automatically (same-origin), and the new access token is kept in memory.
 */
async function nativeSessionExchange(action, body = {}, token = null) {
  const plugin = window.Capacitor?.Plugins?.VaravuSession;
  if (!plugin?.exchange) throw new Error('Android session support is unavailable. Update Varavu.');
  const result = await plugin.exchange({
    action,
    ...(action === 'login' ? { email: body.email, password: body.password } : {}),
    ...(action === 'logout' && token ? { token } : {}),
  });
  // Match the fetch response interface without passing cookie headers to JS.
  return new Response(result.body || null, {
    status: result.status,
    headers: { 'Content-Type': result.contentType || 'text/plain' },
  });
}

let retryTimer;
let retryDelay = 5000;

function cancelSessionRetry() {
  clearTimeout(retryTimer);
  retryTimer = undefined;
  retryDelay = 5000;
}

function retrySession() {
  if (retryTimer === undefined) return;
  clearTimeout(retryTimer);
  retryTimer = undefined;
  refreshTokens().catch(() => {}); // A transient failure schedules the next attempt.
}

window.addEventListener('online', retrySession);

function scheduleSessionRetry() {
  if (retryTimer !== undefined || localStorage.getItem(WEB_LOGOUT_PENDING)) return;
  retryTimer = setTimeout(retrySession, retryDelay);
  if (retryDelay === 5000) window.dispatchEvent(new Event('session-unavailable'));
  retryDelay = Math.min(60000, retryDelay * 2);
}

async function refreshTokens() {
  if (localStorage.getItem(WEB_LOGOUT_PENDING)) {
    throw Object.assign(new Error('Sign in to restore the session.'), { fatal: true });
  }
  if (!isRefreshing) {
    isRefreshing = true;
    const revision = sessionRevision;
    const owner = Auth.getUserId();
    const native = isNativeMobile();
    refreshPromise = (native ? nativeSessionExchange('refresh') : fetch(apiOrigin() + API_BASE + '/auth/refresh', timedOptions({
      method: 'POST',
      credentials: isNativeMobile() ? 'include' : 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }, 10_000))).then(async (refreshRes) => {
      if (revision !== sessionRevision) throw new Error('The active session changed.');
      if (!refreshRes.ok) {
        const err = new Error('Refresh failed');
        const denied = refreshRes.status === 401 || refreshRes.status === 403;
        // An HTML denial from a proxy or captive portal does not identify a revoked session.
        err.fatal = denied && refreshRes.headers?.get('Content-Type')?.includes('application/json');
        throw err;
      }
      const data = await refreshRes.json();
      if (!data || !data.token) throw new Error('Refresh returned no token');
      if (revision !== sessionRevision) throw new Error('The active session changed.');
      if ((native || webReadStore && owner) && (
        !tokenClaims(data.token)?.userId ||
        (owner ? tokenClaims(data.token).userId !== owner : String(data.userId) !== tokenClaims(data.token).userId)
      )) {
        const err = new Error('The session belongs to a different account.');
        err.fatal = true;
        throw err;
      }
      // Only the access token changes. Keep the stored identity fields: a
      // refresh response does not repeat the display name.
      const recovering = retryDelay > 5000;
      cancelSessionRetry();
      if (!owner) Auth.save(data);
      else {
        accessToken = data.token;
        try { localStorage.setItem(SESSION_FLAG, '1'); } catch { /* storage unavailable */ }
      }
      scheduleProactiveRefresh();
      // Re-establish SSE connection with a fresh ticket immediately.
      SseManager.disconnect();
      SseManager.connect();
      if (recovering) window.dispatchEvent(new Event('session-restored'));
      return data.token;
    }).catch(async (err) => {
      // A network error or a 5xx must not end the session; the reactive path
      // can retry. Only an explicit 401/403 does.
      if (!err.fatal && revision === sessionRevision) scheduleSessionRetry();
      if (err.fatal && revision === sessionRevision) {
        if (native) {
          localStorage.setItem(WEB_LOGOUT_PENDING, '1');
          await window.Capacitor?.Plugins?.VaravuSession?.clear?.().catch(() => {});
          if (revision !== sessionRevision) throw err;
        }
        Auth.clear();
        window.dispatchEvent(new Event('auth-expired'));
      }
      throw err;
    }).finally(() => {
      isRefreshing = false;
      refreshPromise = null;
    });
  }
  return refreshPromise;
}

/**
 * Restore the in-memory access token after a page reload. The refresh cookie
 * is the only credential that survives a reload, so one silent refresh is
 * enough to re-establish the session.
 */
export async function ensureSession({ force = false } = {}) {
  if (localStorage.getItem(WEB_LOGOUT_PENDING)) return;
  if (Auth.getToken() || (!force && !Auth.hasSession())) return;
  try { await refreshTokens(); } catch { /* auth-expired handles the UI */ }
}

/**
 * Refresh before the access token expires instead of waiting for a 401. Long-idle
 * tabs used to wake up holding a stale token; with rotation racing across tabs
 * that could end in a hard logout. Refreshing 5 minutes early avoids the race.
 */
export function scheduleProactiveRefresh() {
  clearTimeout(proactiveRefreshTimer);
  const token = Auth.getToken();
  if (!token) return;
  const exp = tokenExpiryMs(token);
  if (!exp) return;
  const delay = Math.max(30_000, exp - Date.now() - 5 * 60_000);
  proactiveRefreshTimer = setTimeout(() => {
    refreshTokens().catch(() => { /* reactive path will retry on 401 */ });
  }, Math.min(delay, 24 * 60 * 60_000));
}

export async function signOut() {
  cancelSessionRetry();
  if (isNativeMobile()) {
    // Finish any rotation, then revoke using the current token when possible.
    // Even when the network is down, delete the native cookie and prevent
    // cold-start restoration after an explicit local sign-out.
    try {
      if (refreshPromise) await refreshPromise;
      const exp = tokenExpiryMs(Auth.getToken() || '');
      if (!Auth.getToken() || (exp && exp <= Date.now())) await refreshTokens();
    } catch { /* still sign out locally */ }
    localStorage.setItem(WEB_LOGOUT_PENDING, '1');
    let revoked = false;
    try {
      revoked = (await nativeSessionExchange('logout', {}, Auth.getToken())).ok;
    } catch { /* clear local session */ }
    finally {
      await window.Capacitor?.Plugins?.VaravuSession?.clear?.().catch(() => {});
      Auth.clear();
      window.dispatchEvent(new Event('auth-change'));
    }
    return revoked;
  }
  const token = Auth.getToken();
  webLogout = token && navigator.onLine !== false && fetch('/api/auth/logout', timedOptions({
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: '{}',
  }, 5_000)).then(response => response.ok).catch(() => false);
  // Prevent silent refresh of the cookie after an explicit local sign-out.
  localStorage.setItem(WEB_LOGOUT_PENDING, '1');
  Auth.clear();
  window.dispatchEvent(new Event('auth-change'));
  return !!(await webLogout);
}

// Another tab signing in or out changes the shared session flag. Follow it:
// reuse the cookie session, or drop the in-memory token.
window.addEventListener('storage', (e) => {
  if (webReadStore && (e.key === 'pfa_userId' || (e.key === SESSION_FLAG && e.newValue === null))) {
    Auth.clearInMemory();
    ensureSession().finally(() => window.dispatchEvent(new Event('auth-change')));
    return;
  }
  if (e.key !== SESSION_FLAG) return;
  if (e.newValue === '1') {
    ensureSession().then(() => {
      if (webReadStore) window.dispatchEvent(new Event('auth-change'));
    });
  } else if (e.newValue === null) {
    // Another tab cleared the flag (a failed refresh or a logout), but the
    // HttpOnly cookie is the real credential and may still be valid. Try it
    // before dropping this tab's session; refreshTokens() ends the session
    // itself only if the cookie is gone too.
    accessToken = null;
    ensureSession({ force: true });
  }
});

// A tab brought back to the foreground may have slept past its timer.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if (!Auth.getToken()) {
    if (Auth.hasSession()) ensureSession();
    return;
  }
  const exp = tokenExpiryMs(Auth.getToken());
  if (exp && exp - Date.now() < 2 * 60_000) {
    refreshTokens().catch(() => {});
  } else {
    scheduleProactiveRefresh();
  }
});

scheduleProactiveRefresh();

const inflightGets = new Map();
const privateReadCache = new Map();
let readCacheGeneration = 0;

function readCacheTtl(path) {
  if (path === '/query/groups') return 60_000;
  if (/^\/query\/groups\/\d+\/members$/.test(path)) return 300_000;
  if (path === '/auth/me') return 300_000;
  return 0;
}

export function invalidateReadCache(prefixes = null) {
  readCacheGeneration++;
  if (!prefixes || !prefixes.length) {
    privateReadCache.clear();
    inflightGets.clear();
    return;
  }
  for (const [key, entry] of privateReadCache.entries()) {
    if (prefixes.some(prefix => entry.path.startsWith(prefix))) privateReadCache.delete(key);
  }
  for (const [key, entry] of inflightGets.entries()) {
    if (prefixes.some(prefix => entry.path.startsWith(prefix))) inflightGets.delete(key);
  }
}

function normalizedGetKey(owner, revision, path, params) {
  const sp = new URLSearchParams();
  if (params && typeof params === 'object') {
    for (const [k, v] of Object.entries(params)) {
      if (v != null && k !== 'consistency') sp.set(k, String(v));
    }
    sp.sort();
  }
  return `${owner || 'anon'}:${revision}:${path}?${sp.toString()}`;
}

function withCallerAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener('abort', onAbort); resolve(value); },
      (error) => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

async function rawRequest(method, path, { body, params, headers = {}, raw = false, syncOwner, cachedRead = false, timeout } = {}) {
  if (path === '/auth/login' && webLogout) await webLogout;
  const url = new URL(API_BASE + path, apiOrigin() || location.origin);
  if (params) Object.entries(params).forEach(([k, v]) => { if (v != null) url.searchParams.set(k, v); });

  const native = isNativeMobile();
  const getOpts = () => {
    const opts = { method, headers: { ...headers }, credentials: native ? 'include' : 'same-origin' };
    const token = Auth.getToken();
    if (syncOwner && (Auth.getUserId() !== syncOwner || tokenClaims(token)?.userId !== syncOwner)) {
      throw new Error('Sign in to sync this account.');
    }
    if (cachedRead || syncOwner) opts.cache = 'no-store';
    if (token) opts.headers['Authorization'] = `Bearer ${token}`;

    if (body instanceof FormData) {
      opts.body = body;
    } else if (body) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }

    const userId = Auth.getUserId();
    if (userId && !native) opts.headers['X-User-Id'] = userId;
    return timedOptions(opts, timeout ?? (cachedRead ? 5_000 : (syncOwner || (native && !(body instanceof FormData))) ? 15_000 : 0));
  };

  const isAuthRequest = path === '/auth/login' || path === '/auth/refresh' || path === '/auth/register' || path === '/auth/register/otp' || path.startsWith('/auth/password/');
  if (native && !isAuthRequest && !Auth.getToken() && Auth.hasSession()) await ensureSession();
  const revision = sessionRevision;
  const send = () => {
    const options = getOpts();
    const exchange = native && method === 'POST' && path === '/auth/login'
      ? nativeSessionExchange('login', body) : fetch(url.toString(), options);
    return exchange.catch((error) => {
      // A rejected fetch (offline, DNS, TLS) carries no status. Mark it
      // transient so reads fall back to the cache and writes can queue.
      error.transient = true;
      throw error;
    });
  };
  let res = await send();

  // These endpoints report "wrong password" as a 401 too. Never treat that as an
  // expired session: pass the response through so the form shows the real error.
  // Handle 401 Unauthorized for token refresh. The refresh credential is an
  // HttpOnly cookie, so attempt one silent refresh even when the localStorage
  // flag is missing: a tab that never saw the login, or one whose flag another
  // tab cleared, can still hold a perfectly good cookie. Only an explicit
  // 401/403 from /auth/refresh ends the session.
  if (res.status === 401 && !isAuthRequest) {
    try {
      await refreshTokens(); // Wait for the refresh to finish
      if (revision !== sessionRevision) throw new Error('The active session changed.');
      try {
        res = await send(); // Retry the original request
      } catch (networkErr) {
        // Give the network 1 second to stabilize on wake-up and try one last time
        await new Promise(r => setTimeout(r, 1000));
        res = await send();
      }
    } catch (e) {
      // A network error or a 5xx from /auth/refresh is not a logout; the
      // cookie may still be valid once the service is reachable again.
      if (e.fatal) throw new Error('Session expired. Please log in again.');
      throw Object.assign(new Error('Could not reach the server. Please try again.'), { transient: true });
    }
  }

  if (res.status === 401 && !isAuthRequest) {
    if (!res.headers?.get('Content-Type')?.includes('application/json')) {
      throw Object.assign(new Error('Could not reach the server. Please try again.'), { transient: true });
    }
    if (revision !== sessionRevision) throw new Error('The active session changed.');
    if (native) {
      localStorage.setItem(WEB_LOGOUT_PENDING, '1');
      await window.Capacitor?.Plugins?.VaravuSession?.clear?.().catch(() => {});
      if (revision !== sessionRevision) throw new Error('The active session changed.');
    }
    Auth.clear();
    window.dispatchEvent(new Event('auth-expired'));
    throw new Error('Session expired');
  }

  if (raw) return res;

  const text = await res.text().catch(error => {
    error.transient = true;
    throw error;
  });
  let data;
  try { data = JSON.parse(text); } catch { data = text; }

  if (!res.ok) {
    let msg = data?.message || data?.error || `Request failed (${res.status})`;
    if (Array.isArray(data?.details) && data.details.length) {
      msg += ': ' + data.details.join('; ');
    }
    const error = new Error(msg);
    error.status = res.status;
    const retryAfter = res.headers?.get('Retry-After');
    if (retryAfter) error.retryAfterMs = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Math.max(0, Date.parse(retryAfter) - Date.now());
    const proxyDenial = [401, 403].includes(res.status) && res.headers?.get('Content-Type')?.includes('text/html');
    error.transient = res.status >= 500 || [408, 429].includes(res.status) || proxyDenial;
    error.rejected = [400, 403, 404, 409, 422].includes(res.status) && !!data?.error;
    throw error;
  }
  if (cachedRead && (!data || typeof data !== 'object')) {
    throw Object.assign(new Error('The server returned an invalid response.'), { transient: true });
  }
  if (method !== 'GET' && !['/auth/stream-ticket', '/auth/refresh', '/auth/login'].includes(path)) {
    invalidateReadCache();
  }
  return data;
}

async function request(method, path, opts = {}) {
  const { params, raw = false, syncOwner, signal, noDedup = false } = opts;
  if (method !== 'GET' || raw || syncOwner || noDedup || params?.refresh || path === '/command/notifications/changes') {
    return withCallerAbort(rawRequest(method, path, opts), signal);
  }
  const owner = Auth.getUserId() || 'anon';
  const key = normalizedGetKey(owner, sessionRevision, path, params);
  const ttl = readCacheTtl(path);
  const cached = ttl > 0 ? privateReadCache.get(key) : null;
  if (cached && cached.generation === readCacheGeneration && cached.expiresAt > Date.now()) {
    return withCallerAbort(Promise.resolve(structuredClone(cached.value)), signal);
  }
  const existing = inflightGets.get(key);
  if (existing) {
    return withCallerAbort(existing.promise, signal);
  }
  const generation = readCacheGeneration;
  const sharedPromise = rawRequest('GET', path, opts)
    .then((value) => {
      if (ttl > 0 && generation === readCacheGeneration && value !== undefined) {
        privateReadCache.set(key, {
          path,
          value: structuredClone(value),
          expiresAt: Date.now() + ttl,
          generation,
        });
      }
      return value;
    })
    .finally(() => {
      const current = inflightGets.get(key);
      if (current?.promise === sharedPromise) inflightGets.delete(key);
    });
  inflightGets.set(key, { path, promise: sharedPromise });
  return withCallerAbort(sharedPromise, signal);
}

const webOwner = () => Auth.hasSession() ? Auth.getUserId() : null;
const webReadStore = !isNativeMobile() && globalThis.indexedDB && globalThis.crypto?.subtle
  ? createWebReadStore({
      currentOwner: webOwner,
      onLock: () => queueMicrotask(() => window.dispatchEvent(new Event('web-offline-lock'))),
    })
  : null;
const WEB_CACHED_READ = /^(?:\/query\/(?:entries(?:\/\d+)?|search|summary|subscriptions|budgets|goals(?:\/\d+\/transactions)?)|\/query\/analytics\/(?:category-pie-chart|timeline-chart|comprehensive|ai-insights|budgets\/trends|goals\/\d+\/forecast)|\/auth\/me)$/;
const WEB_GROUP_READ = /^\/query\/groups(?:\/(?:members|shared-people|\d+(?:\/(?:members|balances|spending|expenses|activity))?))?$/;

export const webOfflineShellAvailable = () => 'serviceWorker' in navigator;
export const webOfflineSupported = () => !!webReadStore && !!navigator.locks;
export const webOfflineAvailable = webOfflineSupported;
export function webOfflineUnavailableReason() {
  if (isNativeMobile()) return 'Offline storage is provided by the Android app.';
  if (globalThis.isSecureContext === false) {
    return 'Offline storage needs HTTPS. Open Varavu at https://verginjose.cloud, not a local HTTP address.';
  }
  if (!globalThis.indexedDB) return 'This browser does not support IndexedDB.';
  if (!globalThis.crypto?.subtle) return 'This browser does not support Web Crypto.';
  if (!navigator.locks) return 'This browser does not support Web Locks.';
  return 'Offline storage is unavailable in this browser.';
}
const browserWriteOwner = () => navigator.locks && webOfflineUnlocked() ? webOwner() : null;
export const webOfflineUnlocked = () => webReadStore?.unlocked(webOwner()) ?? false;
export const webOfflineConfigured = async () => !!webOwner() && !!(await webReadStore?.hasVault(webOwner()));
export const lockWebOffline = () => webReadStore?.lock();

window.addEventListener('storage', event => {
  if (event.key !== 'varavu-vault-invalidated' || !event.newValue) return;
  try {
    const [owner] = JSON.parse(event.newValue);
    if (owner === webOwner()) lockWebOffline();
  } catch { /* Ignore malformed storage events. */ }
});

export async function resetRecoveredVault(owner) {
  if (!webOfflineAvailable() || !owner) return;
  if (String(owner) === webOwner()) Auth.clear();
  await webReadStore.reset(String(owner));
}

export async function changeVaultPassword(owner, current, next) {
  if (webOfflineAvailable() && owner) await webReadStore.rewrap(owner, current, next);
}

export async function signInWithVault(email, password, { offline = false, reset = false, deferOfflineSetup = false } = {}) {
  const canOfflineUnlock = () =>
    webOfflineAvailable() && webOwner() && email.toLowerCase() === Auth.getEmail()?.toLowerCase();
  if (offline) {
    if (!canOfflineUnlock())
      throw new Error('Sign in online first on this device.');
    // Never issue a token or create a session from the local password.
    return openWebOffline(password, true, true);
  }
  const owner = webOwner();
  let data;
  try {
    data = await api.post('/auth/login', { email, password });
  } catch (error) {
    // On Linux/Firefox with local bridge interfaces up, navigator.onLine can
    // stay true even when Wi-Fi is off. Fall back to the local vault instead
    // of surfacing a raw NetworkError when unlocking the saved account.
    if (error?.transient && !reset && canOfflineUnlock() && await webOfflineConfigured()) {
      return openWebOffline(password, true, true);
    }
    throw error;
  }
  if (!data?.token || !data.userId) throw new Error('Sign-in could not be verified.');
  if (reset && (!owner || owner !== webOwner() || String(data.userId) !== owner))
    throw new Error('The active account changed.');
  Auth.save({ ...data, email: data.email || email });
  if (!webOfflineAvailable()) return;
  const account = String(data.userId);
  const setupOffline = async () => {
    try {
      const configured = await webOfflineConfigured();
      if (webOwner() !== account) return;
      await openWebOffline(password, configured && !reset, false, reset);
      if (webOwner() === account && webOfflineUnlocked()) {
        window.dispatchEvent(new CustomEvent('web-offline-ready', { detail: { owner: account } }));
      }
    } catch (error) {
      if (reset) throw error;
      if (error.vaultMismatch && webOwner() === account &&
          window.confirm('Your saved vault uses an older password. Rebuild it with this password? Unsynced edits on this device will be lost.')) {
        await openWebOffline(password, false, false, true);
        if (webOwner() === account && webOfflineUnlocked()) {
          window.dispatchEvent(new CustomEvent('web-offline-ready', { detail: { owner: account } }));
        }
        return;
      }
      if (webOwner() === account) {
        toast('Signed in online. Offline storage is unavailable. Retry from the account menu.', 'info');
      }
    }
  };
  if (deferOfflineSetup && !reset) {
    void setupOffline();
    return;
  }
  await setupOffline();
}

async function verifyWebOwner(owner, vaultId, digest) {
  if (navigator.onLine === false) return null;
  await ensureSession();
  if (!Auth.getToken()) return null;
  try {
    const profile = await request('GET', '/auth/me', { params: vaultId ? { offlineVault: vaultId, offlineSeal: digest } : undefined, syncOwner: owner, cachedRead: true });
    if (owner !== webOwner()) return null;
    return { verifiedAt: Date.now(), lease: profile.offlineLease };
  } catch (error) {
    if (error.transient) return null;
    throw error;
  }
}

async function prepareWebOfflineShell() {
  if (!webOfflineShellAvailable()) return false;
  const workers = navigator.serviceWorker;
  let timer;
  try {
    await Promise.race([
      workers.register('/service-worker.js', { updateViaCache: 'none' }).then(() => workers.ready),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Offline app installation timed out.')), 20_000);
      }),
    ]);
  } catch {
    throw new Error('Could not download the offline app. Stay connected and try again.');
  } finally {
    clearTimeout(timer);
  }
  return true;
}

export async function openWebOffline(passphrase, configured, offlineOnly = false, replace = false) {
  if (!webOfflineAvailable()) throw new Error(webOfflineUnavailableReason());
  const owner = webOwner();
  if (!owner) throw new Error('Sign in online first.');
  if (configured) {
    await webReadStore.unlock(owner, passphrase, async vaultId => {
      const verified = offlineOnly ? null : await verifyWebOwner(owner, vaultId);
      if (verified && webOfflineShellAvailable() && !navigator.serviceWorker.controller) {
        await prepareWebOfflineShell();
      }
      return verified;
    });
    await importWebDownloads(owner).catch(() => window.dispatchEvent(new Event('web-offline-storage-error')));
  } else {
    const estimate = await navigator.storage?.estimate?.();
    if (estimate?.quota && estimate.usage >= estimate.quota) throw new Error('Offline storage is full.');
    // Firefox can leave the persistence request pending while its permission prompt is open.
    navigator.storage?.persist?.().catch(() => false);
    await prepareWebOfflineShell();
    await webReadStore.enable(owner, passphrase, async vaultId => {
      const verified = await verifyWebOwner(owner, vaultId);
      if (!verified) throw new Error('Sign in online to enable offline storage.');
      return verified;
    }, replace);
  }
}

for (const event of ['pointerdown', 'keydown']) {
  window.addEventListener(event, () => {
    if (webOfflineUnlocked()) webReadStore.touch();
  }, { passive: true });
}

function snapshotKey(path, params) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params || {})) {
    if (key !== 'userId' && key !== 'consistency' && value != null) query.set(key, value);
  }
  query.sort();
  return path + '?' + query;
}

// Locked downloads are server READS ONLY. They cannot read the private
// IndexedDB vault, inspect pending operations, or send any of them.
export async function prepareLockedWebDownload(owner) {
  if (!webReadStore || !navigator.locks || owner !== webOwner()) return null;
  const handle = await webReadStore.prepareDownload(owner, id => verifyWebOwner(owner, id));
  if (!handle) return null;
  const revision = sessionRevision;
  const current = () => owner === webOwner() && sessionRevision === revision && !!Auth.getToken();
  const read = async (path, params = {}) => {
    if (!current()) throw Object.assign(new Error('Sign in to sync this account.'), { transient: true });
    const value = await request('GET', path, {
      params: { ...reportBounds(params), userId: owner, consistency: 'primary' },
      syncOwner: owner, cachedRead: true,
    });
    if (!current()) throw Object.assign(new Error('The active account changed.'), { transient: true });
    return value;
  };
  const stage = async (slot, data, capturedAt) => {
    if (!current()) throw Object.assign(new Error('The active account changed.'), { transient: true });
    return webReadStore.stage(handle, slot, data, capturedAt, async (id, digest) => {
      if (!current()) throw new Error('The active account changed.');
      const verified = await verifyWebOwner(owner, id, digest);
      if (!current()) throw new Error('The active account changed.');
      return verified?.lease;
    });
  };
  return {
    read: async (path, params) => {
      if (!WEB_CACHED_READ.test(path) && !WEB_GROUP_READ.test(path) && path !== '/command/notifications') {
        throw new Error('This endpoint is not eligible for offline downloads.');
      }
      return read(path, params);
    },
    record: (path, params, capturedAt, value, denied = false) => {
      const normalized = reportBounds(params);
      const key = snapshotKey(path, normalized);
      return { path, params: normalized, key, capturedAt, ...(denied ? { denied } : { value }) };
    },
    stage,
    async ledger() {
      const capturedAt = Date.now();
      const probe = await read('/query/ledger/snapshot', { probe: true });
      const snapshot = await downloadLedgerSnapshot(owner, (_owner, method, path, opts) => {
        if (method !== 'GET') throw new Error('Invalid offline download.');
        return read(path, opts.params);
      }, probe);
      await stage('ledger', snapshot, capturedAt);
    },
  };
}

async function importWebDownloads(owner) {
  await webReadStore.importDownloads(owner, async (slot, value, capturedAt) => {
    if (slot === 'ledger') return webLedger.acceptDownload(owner, value, capturedAt);
    if (!Array.isArray(value)) return;
    const records = value.filter(record => record && typeof record.key === 'string'
      && (!record.params?.userId || record.params.userId === owner)
      && (WEB_CACHED_READ.test(record.path) || WEB_GROUP_READ.test(record.path) || record.path === '/command/notifications')
      && Number.isSafeInteger(record.capturedAt) && record.capturedAt >= capturedAt
      && record.key === snapshotKey(record.path, record.params));
    // Import domain projections under their existing Web Locks, preserving
    // pending operations. An already refreshed tab wins over older batches.
    await webGroups.acceptDownload(owner, records, capturedAt);
    await planning.acceptDownload(owner, records, capturedAt);
    for (const record of records) {
      if (GROUP_EXPENSE_PAGE.test(record.path) || ['/query/goals', '/query/budgets'].includes(record.path)) continue;
      if (record.denied) await webReadStore.remove(owner, record.key, record.capturedAt);
      else if (record.value !== undefined) await webReadStore.save(owner, record.key, record.value, record.capturedAt);
    }
  });
}

async function readWebSnapshot(owner, path, params, cacheFallback, markFresh, markCached) {
  const key = snapshotKey(path, params);
  try {
    if (navigator.onLine === false) throw Object.assign(new Error('Offline'), { transient: true });
    await ensureSession();
    if (!Auth.getToken()) throw Object.assign(new Error('Cannot reach the server.'), { transient: true });
    const value = await request('GET', path, { params, syncOwner: owner, cachedRead: true });
    if (owner !== webOwner()) throw new Error('The active account changed.');
    try {
      await webReadStore.save(owner, key, value);
      markFresh?.();
    } catch {
      window.dispatchEvent(new Event('web-offline-storage-error'));
    }
    return value;
  } catch (error) {
    if (!error.transient && [403, 404].includes(error.status)) await webReadStore.remove(owner, key);
    if (!cacheFallback || !error.transient) throw error;
    const value = await webReadStore.read(owner, key);
    if (value === undefined) throw Object.assign(new Error('This view has not been downloaded for offline use.'), {
      transient: true, cause: error, code: 'OFFLINE_CACHE_MISS',
    });
    markCached?.();
    window.dispatchEvent(new Event('web-offline-snapshot'));
    return value;
  }
}

const activeOfflineOwner = () => isNativeMobile() && Auth.hasSession() ? Auth.getUserId() : null;
const offlineLedger = isNativeMobile() ? createOfflineLedger({
  currentOwner: activeOfflineOwner,
  transport: async (owner, method, path, opts) => {
    await ensureSession();
    if (owner !== activeOfflineOwner()) throw new Error('The active account changed.');
    if (!Auth.getToken()) throw Object.assign(new Error('Could not reach the server.'), { transient: true });
    return request(method, path, { ...opts, syncOwner: owner });
  },
  onChange: (owner, entriesChanged) => {
    if (owner === activeOfflineOwner()) {
      window.dispatchEvent(new CustomEvent('mobile-ledger-change', { detail: { entriesChanged } }));
    }
  },
}) : null;

const ledgerChange = (entriesChanged) =>
  window.dispatchEvent(new CustomEvent('mobile-ledger-change', { detail: { entriesChanged } }));
const broadcast = !isNativeMobile() && typeof BroadcastChannel === 'function'
  ? new BroadcastChannel('varavu-offline-changes') : null;
const broadcastChange = (owner, kind) => broadcast?.postMessage({ owner, kind });
if (broadcast) broadcast.onmessage = ({ data }) => {
  if (data.owner !== browserWriteOwner()) return;
  if (data.kind === 'ledger') ledgerChange(true);
  if (data.kind === 'planning') window.dispatchEvent(new Event('offline-planning-change'));
  if (data.kind === 'notifications') window.dispatchEvent(new Event('offline-notification-change'));
};

async function replayTransport(owner, method, path, opts) {
  if (owner !== (activeOfflineOwner() || browserWriteOwner())) throw new Error('The active account changed.');
  await ensureSession();
  if (owner !== (activeOfflineOwner() || browserWriteOwner())) throw new Error('The active account changed.');
  if (!Auth.getToken()) throw Object.assign(new Error('Could not reach the server.'), { transient: true });
  return request(method, path, { ...opts, syncOwner: owner, cachedRead: method === 'GET' });
}

const webLedger = webReadStore && createWebLedger({
  store: webReadStore.state,
  transport: replayTransport,
  onChange(owner, entriesChanged, goalChanged) {
    if (owner !== browserWriteOwner()) return;
    ledgerChange(entriesChanged);
    broadcastChange(owner, 'ledger');
    if (goalChanged) {
      window.dispatchEvent(new Event('offline-planning-change'));
      broadcastChange(owner, 'planning');
    }
  },
});
const webGroups = webReadStore && createWebGroups({
  store: webReadStore.state,
  transport: replayTransport,
  onChange(owner) {
    if (owner !== browserWriteOwner()) return;
    ledgerChange(true);
    broadcastChange(owner, 'ledger');
  },
});
const offlineState = (owner, domain, apply, capturedAt) => (offlineLedger || webReadStore).state(owner, domain, apply, capturedAt);
const planning = createOfflinePlanning({
  store: offlineState,
  transport: replayTransport,
  onChange(owner) {
    if (owner !== (activeOfflineOwner() || browserWriteOwner())) return;
    window.dispatchEvent(new Event('offline-planning-change'));
    broadcastChange(owner, 'planning');
  },
});
const notificationReads = createNotificationReads({
  store: offlineState,
  transport: replayTransport,
  onChange: () => window.dispatchEvent(new Event('offline-notification-change')),
});

let syncTimer, synchronizing = false, requested = false, nextAllowed = 0, failures = 0;
function scheduleSharedSync(delay = 0) {
  clearTimeout(syncTimer);
  if (navigator.onLine === false || document.visibilityState === 'hidden') return;
  if (!activeOfflineOwner() && !browserWriteOwner()) return;
  syncTimer = setTimeout(runSharedSync, Math.max(delay, nextAllowed - Date.now()));
}

async function runSharedSync() {
  if (synchronizing) { requested = true; return; }
  if (navigator.onLine === false || document.visibilityState === 'hidden') return;
  const owner = activeOfflineOwner() || browserWriteOwner();
  if (!owner) return;
  synchronizing = true;
  try {
    const locked = (name, task) => offlineLedger ? task()
      : navigator.locks.request(`varavu-${name}-replay:${owner}`, { ifAvailable: true }, lock => lock && task());
    const tasks = [
      () => locked('notifications', () => notificationReads.sync(owner)),
      () => locked('planning', () => planning.sync(owner)),
    ];
    if (webGroups) tasks.push(() => locked('groups', () => webGroups.sync(owner)));
    if (webLedger) tasks.push(() => webLedger.sync(owner));
    let problem;
    for (const sync of tasks) {
      try { await sync(); } catch (error) {
        if (error.status === 429 || error.retryAfterMs) throw error;
        problem ||= error;
      }
    }
    if (problem) throw problem;
    nextAllowed = 0;
    failures = 0;
  } catch (error) {
    const delay = Math.min(60_000, 5_000 * 2 ** Math.min(failures++, 4));
    nextAllowed = Date.now() + Math.max(delay, error.retryAfterMs || 0);
  } finally {
    synchronizing = false;
    const delay = requested || failures ? 0 : 60_000;
    requested = false;
    scheduleSharedSync(delay);
  }
}

export async function mobileLedgerStatus() {
  if (offlineLedger) return offlineLedger.status(activeOfflineOwner());
  const owner = browserWriteOwner();
  if (!owner) return null;
  const [ledger, groups] = await Promise.all([webLedger.status(owner), webGroups.status(owner)]);
  return { ...ledger, pending: ledger.pending + groups.pending, failure: ledger.failure || groups.failure };
}
export const discardMobileLedgerChanges = (target, groupId = null) => offlineLedger
  ? offlineLedger.discard(activeOfflineOwner(), target, groupId)
  : groupId == null ? webLedger?.discard(browserWriteOwner(), target)
    : webGroups?.discard(browserWriteOwner(), target, groupId);
export const startMobileLedgerSync = () => {
  offlineLedger?.kick();
  scheduleSharedSync();
};
export const webLedgerEnabled = () => !!browserWriteOwner();

export async function planningSyncFailures(owner) {
  if (!owner || owner !== (activeOfflineOwner() || browserWriteOwner())) return [];
  const failures = await planning.failures(owner);
  return owner === (activeOfflineOwner() || browserWriteOwner()) ? failures : [];
}

export async function discardPlanningChange(owner, key) {
  if (!owner || owner !== (activeOfflineOwner() || browserWriteOwner())) {
    throw new Error('Unlock offline storage for this account.');
  }
  await planning.discard(owner, key);
  scheduleSharedSync();
}

function capturedEntryVersion(entry, id) {
  return Number(id) > 0 && entry && Object.hasOwn(entry, 'updatedAt')
    ? entry.updatedAt ?? 'none' : null;
}

async function writeBrowserLedger(owner, kind, body, base, onlineWrite) {
  const state = await webLedger.status(owner);
  if (owner !== browserWriteOwner()) throw new Error('Offline storage locked.');
  if (!state.complete && navigator.onLine !== false) return onlineWrite();
  const result = await webLedger.enqueue(owner, kind, body, base);
  scheduleSharedSync();
  return result;
}

function savePlanning(owner, type, body, goal, options) {
  return planning.enqueue(owner, type, body, goal, options).then(result => {
    scheduleSharedSync();
    return result;
  });
}

function queueWebLedger(owner, kind, body, base, options) {
  return webLedger.enqueue(owner, kind, body, base, options).then(result => {
    scheduleSharedSync();
    return result;
  });
}

const GROUP_EXPENSE_PAGE = /^\/query\/groups\/(\d+)\/expenses$/;
const GROUP_EXPENSE_CREATE = /^\/command\/groups\/(\d+)\/expenses$/;
const GROUP_EXPENSE_ONE = /^\/command\/groups\/(\d+)\/expenses\/(-?\d+)$/;

/** Attach a stable idempotency key so a queued retry cannot duplicate a write. */
function groupWriteKey(kind, opts) {
  const headers = { ...(opts?.headers || {}) };
  const key = headers['X-Idempotency-Key'] || `varavu-group:${kind}:${crypto.randomUUID()}`;
  headers['X-Idempotency-Key'] = key;
  return { headers, key };
}

function saveGroup(owner, kind, group, body, opts, attempted) {
  const { key } = groupWriteKey(kind, opts);
  if (offlineLedger) return offlineLedger.writeGroup(owner, kind, group, body, key);
  return webGroups.enqueue(owner, kind, group, body, key, attempted).then(result => {
    scheduleSharedSync();
    return result;
  });
}

let unlockRequest;
async function unlockOfflineStorage(account) {
  if (webOwner() !== account) throw new Error('The active account changed.');
  if (!browserWriteOwner()) {
    unlockRequest ||= new Promise(resolve => {
      const handled = !window.dispatchEvent(new CustomEvent('web-offline-unlock-request', {
        cancelable: true, detail: { finish: resolve },
      }));
      if (!handled) resolve(false);
    }).finally(() => { unlockRequest = null; });
    if (!(await unlockRequest)) throw new Error('Unlock offline storage to save this change.');
  }
  if (browserWriteOwner() !== account) throw new Error('The active account changed.');
}

const OFFLINE_WRITE_UNAVAILABLE =
  'Could not reach the server. Enable offline storage while connected to save changes on this device.';

/**
 * Run a write through the encrypted vault when it is unlocked. When it is
 * configured but locked, try the network first; a transient failure (outage,
 * lost connection or a proxy denial) prompts for the passphrase and then queues
 * the operation instead of discarding the edit. Creates pass `keyPrefix` so the
 * network attempt and the queued replay share one idempotency key.
 */
async function writeThroughVault({ onlineWrite, writeUnlocked, queueWrite, keyPrefix, key: fixedKey, skipOnline }) {
  const unlocked = activeOfflineOwner() || browserWriteOwner();
  if (unlocked) return writeUnlocked(unlocked);

  const account = webOwner();
  const configured = navigator.locks && account
    ? await webOfflineConfigured().catch(() => false) : false;
  if (configured) {
    const key = fixedKey || (keyPrefix ? keyPrefix + crypto.randomUUID() : undefined);
    const attempted = navigator.onLine !== false && !skipOnline;
    if (attempted) {
      try {
        return await onlineWrite(key);
      } catch (error) {
        if (!error.transient) throw error;
      }
    }
    if (webOwner() !== account) throw new Error('The active account changed.');
    await unlockOfflineStorage(account);
    return queueWrite(account, key, attempted);
  }

  try {
    return await onlineWrite();
  } catch (error) {
    if (!error.transient) throw error;
    throw new Error(OFFLINE_WRITE_UNAVAILABLE);
  }
}

async function writeGroup(kind, group, body, opts, onlineWrite) {
  const owner = activeOfflineOwner() || browserWriteOwner();
  if (owner) return saveGroup(owner, kind, group, body, opts);

  const account = webOwner();
  const configured = navigator.locks && account
    ? await webOfflineConfigured().catch(() => false) : false;
  if (configured) {
    if (browserWriteOwner() === account) return saveGroup(account, kind, group, body, opts);
    let attempted;
    const { headers, key } = groupWriteKey(kind, opts);
    const keyed = { ...opts, headers };
    if (navigator.onLine !== false) {
      const { id, ...fields } = body;
      attempted = groupExpenseRequest(account, { kind, group, target: id, body: fields, key });
      try {
        const result = await request(attempted.method, attempted.path, { ...attempted.options, timeout: 15_000 });
        if (!result || typeof result !== 'object') {
          throw Object.assign(new Error('The server did not confirm the shared expense.'), { transient: true });
        }
        return result;
      } catch (error) {
        if (!error.transient) throw error;
      }
    }
    if (webOwner() !== account) throw new Error('The active account changed.');
    await unlockOfflineStorage(account);
    return saveGroup(account, kind, group, body, keyed, attempted);
  }

  try {
    return await onlineWrite();
  } catch (error) {
    if (!error.transient) throw error;
    throw new Error(OFFLINE_WRITE_UNAVAILABLE);
  }
}

if (offlineLedger || webReadStore) {
  window.addEventListener('online', startMobileLedgerSync);
  window.addEventListener('app-notification', startMobileLedgerSync);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') startMobileLedgerSync();
  });
}

const cacheMiss = () => Object.assign(new Error('This view has not been downloaded for offline use.'), {
  transient: true, code: 'OFFLINE_CACHE_MISS',
});
export const localViewAvailable = () => !!(activeOfflineOwner() || browserWriteOwner());
export async function hasLocalLedgerSnapshot() {
  const native = activeOfflineOwner();
  if (native) return offlineLedger.hasSnapshot(native);
  const owner = browserWriteOwner();
  if (!owner) return false;
  return !!(await webLedger.status(owner)).complete;
}

let visibleRefreshes = 0;
export function beginViewRefresh() {
  visibleRefreshes++;
  window.dispatchEvent(new CustomEvent('view-refresh-status', { detail: { pending: visibleRefreshes } }));
  let done = false;
  return () => {
    if (done) return;
    done = true;
    visibleRefreshes = Math.max(0, visibleRefreshes - 1);
    window.dispatchEvent(new CustomEvent('view-refresh-status', { detail: { pending: visibleRefreshes } }));
  };
}

/** Opt-in for view reads only. Always use existing encrypted projections;
 * after painting cache, verify the same query and never replace a newer view.
 * Callers render within their original route/filter request guard. */
export async function readLocalFirst(path, params, render, { current = () => true, alwaysRenderFresh = false, ...options } = {}) {
  const owner = Auth.getUserId();
  const active = () => current() && Auth.getUserId() === owner;
  let saved;
  let showedSaved = false;
  if (navigator.onLine !== false && localViewAvailable()) {
    try {
      saved = await api.get(path, params, { ...options, cacheOnly: true });
      if (!active() || !localViewAvailable()) return;
      // Render with a freshness flag so actions derived from balances can
      // remain disabled until the authoritative read succeeds.
      if (saved !== undefined) { render(saved, { cached: true }); showedSaved = true; }
    } catch { /* miss: use the ordinary network-first path */ }
  }
  if (!active()) return;
  const finish = showedSaved ? beginViewRefresh() : () => {};
  try {
    const fresh = await api.get(path, params, { ...options, ...(showedSaved ? { cacheFallback: false } : {}) });
    if (!active()) return;
    if (alwaysRenderFresh || !showedSaved || JSON.stringify(fresh) !== JSON.stringify(saved)) render(fresh, { cached: false });
  } catch (error) {
    if (!active()) return;
    if (!showedSaved || !error.transient) throw error;
    // A transient outage leaves the already painted saved data intact.
  } finally { finish(); }
}

export const api = {
  get: (path, params, { cacheFallback = true, cacheOnly = false, timeout, signal } = {}) => {
    params = reportBounds(params);
    const browserOwner = webOwner();
    const notificationsOwner = activeOfflineOwner() || browserWriteOwner();
    // Cache-only is opt-in for presentation reads, never mutation checks.
    // It must not call the network, even with navigator.onLine === true.
    if (cacheOnly && (!notificationsOwner || (params?.userId && params.userId !== notificationsOwner) || params?.refresh)) {
      return Promise.reject(cacheMiss());
    }
    if (notificationsOwner && (path === '/query/goals' || path === '/query/budgets')
        && (!params?.userId || params.userId === notificationsOwner)) {
      return planning.read(notificationsOwner, path.slice('/query/'.length), async () => {
        if (cacheOnly || navigator.onLine === false) throw Object.assign(new Error('Offline'), { transient: true });
        await ensureSession();
        if (!Auth.getToken()) throw Object.assign(new Error('Cannot reach the server.'), { transient: true });
        return replayTransport(notificationsOwner, 'GET', path, {
          params: { ...params, userId: notificationsOwner, consistency: 'primary' },
        });
      }, () => {
        const key = snapshotKey(path, params);
        if (!offlineLedger) return webReadStore.read(notificationsOwner, key);
        return offlineLedger.readThrough(notificationsOwner, key, async () => {
          throw Object.assign(new Error('Offline'), { transient: true });
        }).catch(() => undefined);
      });
    }
    if (path === '/command/notifications' && notificationsOwner) {
      let fresh = false;
      const markFresh = () => { fresh = true; };
      const inbox = offlineLedger
        ? offlineLedger.readThrough(notificationsOwner, snapshotKey(path, params), async () => {
            if (cacheOnly) throw cacheMiss();
            const value = await replayTransport(notificationsOwner, 'GET', path, { params });
            markFresh();
            return value;
          }, { cacheFallback })
        : cacheOnly ? webReadStore.read(notificationsOwner, snapshotKey(path, params)).then(value => { if (value === undefined) throw cacheMiss(); return value; })
          : readWebSnapshot(notificationsOwner, path, params, cacheFallback, markFresh);
      return inbox.then(value => notificationReads.project(notificationsOwner, value, fresh));
    }
    // reportBounds adds the device IANA zone and exact UTC bounds on normal
    // chart requests. The local projection supports both named zones and
    // legacy fixed offsets, so do not silently bypass a downloaded ledger.
    const isLocalAnalytics = LOCAL_ANALYTICS_PATHS.has(path) && !params?.refresh;
    const isPersonalRead = path === '/query/entries' || path === '/query/search' || path === '/query/summary'
      || /^\/query\/entries\/-?\d+$/.test(path);
    const isPlanningRead = path === '/query/goals' || path === '/query/budgets' || path === '/query/subscriptions'
      || /^\/query\/goals\/\d+\/transactions$/.test(path);
    if ((isPersonalRead || isPlanningRead) && !activeOfflineOwner()) params = { ...params, consistency: 'primary' };
    if ((isPersonalRead || isLocalAnalytics) && browserWriteOwner() && (!params?.userId || params.userId === browserOwner)) {
      return webLedger.read(browserOwner, path, params || {}, Auth.getDefaultCurrency()).then(value =>
        value ?? (cacheOnly ? webReadStore.read(browserOwner, snapshotKey(path, params)).then(value => {
          if (value === undefined) throw cacheMiss(); return value;
        }) : readWebSnapshot(browserOwner, path, params, cacheFallback)));
    }
    const groupPage = path.match(GROUP_EXPENSE_PAGE);
    if (groupPage && browserWriteOwner() && (!params?.userId || params.userId === browserOwner)) {
      const key = snapshotKey(path, params);
      return webGroups.read(browserOwner, Number(groupPage[1]), key, params, async () => {
        if (cacheOnly || navigator.onLine === false) throw Object.assign(new Error('Offline'), { transient: true });
        try {
          return await replayTransport(browserOwner, 'GET', path, { params: { ...params, consistency: 'primary' } });
        } catch (error) {
          if (!error.transient && [403, 404].includes(error.status)) await webReadStore.remove(browserOwner, key);
          throw error;
        }
      }, () => webReadStore.read(browserOwner, key), cacheFallback);
    }
    if (webReadStore?.unlocked(browserOwner) && (!params?.userId || params.userId === browserOwner)
        && !params?.refresh && (WEB_CACHED_READ.test(path) || WEB_GROUP_READ.test(path))) {
      let cached = false;
      const read = cacheOnly
        ? webReadStore.read(browserOwner, snapshotKey(path, params)).then(value => {
            if (value === undefined) throw cacheMiss();
            cached = true;
            return value;
          })
        : readWebSnapshot(browserOwner, path, params, cacheFallback, undefined, () => { cached = true; });
      if (browserWriteOwner() && /^\/query\/goals\/\d+\/transactions$/.test(path)) {
        return read.then(page => cached ? webLedger.projectContributionHistory(browserOwner, page) : page);
      }
      return read;
    }
    const owner = activeOfflineOwner();
    const isLedger = path === '/query/entries' || path === '/query/search' || /^\/query\/entries\/-?\d+$/.test(path);
    const sameAccount = owner && (!params?.userId || params.userId === owner);
    if (sameAccount && (path === '/query/summary' || isLocalAnalytics)) {
      // Totals must not present an incomplete native ledger as a complete
      // report. Until the first snapshot arrives, use the persisted API
      // response for the exact range (or report that it is unavailable).
      const projection = path === '/query/summary'
        ? offlineLedger.hasSnapshot(owner).then(complete =>
            complete ? offlineLedger.summary(owner, params || {}, Auth.getDefaultCurrency()) : undefined)
        : offlineLedger.analytics(owner, path, params || {}, Auth.getDefaultCurrency());
      return projection.then((value) => {
        if (value !== undefined) return value;
        return offlineLedger.readThrough(owner, snapshotKey(path, params), async () => {
          if (cacheOnly || navigator.onLine === false) {
            throw Object.assign(new Error('No internet connection.'), { transient: true });
          }
          return request('GET', path, { params: { ...params, consistency: 'primary' }, cachedRead: true });
        }, { cacheFallback });
      });
    }
    if (sameAccount && isLedger) return cacheOnly
      ? offlineLedger.hasSnapshot(owner).then(complete => {
          if (!complete) throw cacheMiss();
          return offlineLedger.read(owner, path, params);
        })
      : offlineLedger.read(owner, path, params);
    const canCache = /^(?:\/query\/(?:groups|goals|budgets|subscriptions|summary)(?:\/|$)|\/command\/notifications(?:\/|$)|\/query\/analytics\/|\/auth\/me$)/.test(path);
    if (sameAccount && canCache && !params?.refresh) {
      const read = offlineLedger.readThrough(owner, snapshotKey(path, params), async () => {
        if (cacheOnly || navigator.onLine === false) {
          throw Object.assign(new Error('No internet connection.'), { transient: true });
        }
        return request('GET', path, { params: { ...params, consistency: 'primary' }, cachedRead: true });
      }, { cacheFallback });
      const groupPage = path.match(GROUP_EXPENSE_PAGE);
      return groupPage
        ? read.then((value) => offlineLedger.projectGroup(owner, Number(groupPage[1]), value, params))
        : read;
    }
    if (cacheOnly) return Promise.reject(cacheMiss());
    const groupExpenses = GROUP_EXPENSE_PAGE.test(path);
    if (groupExpenses) params = { ...params, consistency: 'primary' };
    return request('GET', path, {
      params,
      cachedRead: isPersonalRead || isPlanningRead || groupExpenses,
      timeout,
      signal,
    });
  },
  post: (path, body, opts) => {
    if (!activeOfflineOwner() && path === '/command/create' && body && body.createdAt == null) body = { ...body, createdAt: new Date().toISOString() };
    if (path === '/command/create/bulk' && Array.isArray(body)) {
      const captured = new Date().toISOString();
      body = body.map((entry) => ({ ...entry, createdAt: entry.createdAt ?? captured }));
    }
    if (!activeOfflineOwner() && GROUP_EXPENSE_CREATE.test(path) && body && body.expenseDate == null) body = { ...body, expenseDate: new Date().toISOString() };
    const owner = activeOfflineOwner();
    const account = webOwner();
    if (owner && body?.userId === owner && !opts?.raw) {
      if (path === '/command/goals') return savePlanning(owner, 'create_goal', body);
      if (path === '/command/budgets') return savePlanning(owner, 'create_budget', body);
    }
    if (!owner && account && body?.userId === account && !opts?.raw) {
      if (path === '/command/goals' || path === '/command/budgets') {
        const type = path === '/command/goals' ? 'create_goal' : 'create_budget';
        return writeThroughVault({
          keyPrefix: 'varavu-planning:',
          writeUnlocked: unlocked => savePlanning(unlocked, type, body),
          queueWrite: (queued, key) => savePlanning(queued, type, body, undefined, { key }),
          onlineWrite: key => request('POST', path, {
            body, ...opts,
            headers: { ...(opts?.headers || {}), ...(key ? { 'X-Idempotency-Key': key } : {}) },
          }),
        });
      }
    }
    const notification = path.match(/^\/command\/notifications\/(\d+)\/read$/);
    if (notification && !opts?.raw) {
      const notificationOwner = owner || account;
      if (notificationOwner) {
        const mark = markOwner => notificationReads.mark(markOwner, Number(notification[1])).then(result => {
          scheduleSharedSync();
          broadcastChange(markOwner, 'notifications');
          return result;
        });
        return writeThroughVault({
          writeUnlocked: mark,
          queueWrite: mark,
          onlineWrite: () => request('POST', path, { body, ...opts }),
        });
      }
    }
    if (!owner && account && path === '/command/create' && body?.userId === account && !opts?.raw && !opts?.receiptId) {
      // A queued create must use the offline key namespace: that is what makes
      // the server return offlineAppliedVersion and lets the ledger acknowledge
      // the replayed row. Normalize a caller's online key before either attempt.
      const providedKey = opts?.headers?.['X-Idempotency-Key'];
      const key = providedKey?.startsWith('varavu-offline:create:')
        ? providedKey : 'varavu-offline:create:' + (providedKey || crypto.randomUUID());
      return writeThroughVault({
        key,
        writeUnlocked: unlocked => writeBrowserLedger(unlocked, 'create', body, null,
          () => request('POST', path, { body, ...opts })),
        queueWrite: (queued, key, attempted) => queueWebLedger(queued, 'create', body, null, {
          key, exact: true,
          request: attempted ? ledgerRequest(queued, { kind: 'create', key, body }) : undefined,
        }),
        onlineWrite: key => request('POST', path, {
          body, ...opts,
          headers: { ...(opts?.headers || {}), ...(key ? { 'X-Idempotency-Key': key } : {}) },
        }),
      });
    }
    if (owner && path === '/command/create' && body?.userId === owner && !opts?.raw) {
      return offlineLedger.write(owner, 'create', body, opts?.receiptId);
    }
    const group = path.match(GROUP_EXPENSE_CREATE);
    if (group && body && !opts?.raw) {
      return writeGroup('create', Number(group[1]), body, opts, () => request('POST', path, { body, ...opts }));
    }
    return request('POST', path, { body, ...opts });
  },
  put: (path, body, opts) => {
    const owner = activeOfflineOwner();
    const account = webOwner();
    if (!owner && account && path === '/command/update' && body?.userId === account && !opts?.raw) {
      const skipOnline = Number(body?.id) < 0;
      const version = capturedEntryVersion(body, body?.id);
      return writeThroughVault({
        keyPrefix: 'varavu-offline:update:',
        key: opts?.headers?.['X-Idempotency-Key'],
        skipOnline,
        writeUnlocked: unlocked => writeBrowserLedger(unlocked, 'update', body, null,
          () => request('PUT', path, { body, ...opts })),
        queueWrite: (queued, key) => queueWebLedger(queued, 'update', body, null,
          { key, version: skipOnline ? undefined : version, exact: !skipOnline }),
        onlineWrite: key => request('PUT', path, {
          body, ...opts,
          headers: { ...(opts?.headers || {}), ...(key ? {
            'X-Idempotency-Key': key, ...(version != null ? { 'X-Entry-Version': version } : {}),
          } : {}) },
        }),
      });
    }
    if (owner && path === '/command/update' && body?.userId === owner && !opts?.raw) {
      return offlineLedger.write(owner, 'update', body);
    }
    const group = path.match(GROUP_EXPENSE_ONE);
    if (group && body && !opts?.raw) {
      const rev = body.revision != null && Number.isSafeInteger(Number(body.revision)) && Number(body.revision) >= 0
        ? Number(body.revision) : null;
      const { revision: _ignored, ...cleanBody } = body;
      return writeGroup('update', Number(group[1]), { ...body, id: Number(group[2]) }, opts, () => request('PUT', path, {
        body: cleanBody,
        ...opts,
        headers: { ...(opts?.headers || {}), ...(rev !== null ? { 'X-Expense-Revision': String(rev) } : {}) },
      }));
    }
    return request('PUT', path, { body, ...opts });
  },
  patch: (path, body, params) => {
    const owner = activeOfflineOwner();
    const account = webOwner();
    const [pathname, query] = path.split('?');
    if (pathname === '/command/notifications' && body && Array.isArray(body.ids)) {
      const notificationOwner = owner || account;
      if (notificationOwner) {
        const key = `varavu-notifications:${body.action}:${crypto.randomUUID()}`;
        const mark = markOwner => notificationReads.markObserved(markOwner, body.action, body.ids).then(result => {
          scheduleSharedSync();
          broadcastChange(markOwner, 'notifications');
          return result;
        });
        return writeThroughVault({
          key,
          writeUnlocked: mark,
          queueWrite: mark,
          onlineWrite: (opKey) => request('PATCH', path, {
            body,
            params,
            headers: { 'X-Idempotency-Key': opKey || key },
          }),
        });
      }
    }
    const goal = pathname.match(/^\/command\/goals\/(-?\d+)\/contribute$/);
    const requestedOwner = params?.userId ?? new URLSearchParams(query).get('userId');
    if (goal && body && (!requestedOwner || requestedOwner === (owner || account))) {
      const save = (target, key) => savePlanning(target, 'contribute', body, Number(goal[1]), key ? { key } : undefined);
      return writeThroughVault({
        keyPrefix: 'varavu-planning:',
        skipOnline: Number(goal[1]) < 0,
        writeUnlocked: save,
        queueWrite: save,
        onlineWrite: key => request('PATCH', path, {
          body, params,
          headers: key ? { 'X-Idempotency-Key': key } : {},
        }),
      });
    }
    const id = path.match(/^\/command\/entries\/(-?\d+)\/amount$/)?.[1];
    if (owner && id && body && (!params?.userId || params.userId === owner)) {
      return offlineLedger.enqueue(owner, 'amount', { ...body, id: Number(id) });
    }
    return request('PATCH', path, { body, params });
  },
  delete: (path, params, entry) => {
    const owner = activeOfflineOwner();
    const account = webOwner();
    const id = path.match(/^\/command\/delete\/(-?\d+)$/)?.[1];
    const planningItem = path.match(/^\/command\/(goals|budgets)\/(-?\d+)$/);
    if (planningItem && (!params?.userId || params.userId === (owner || account))) {
      const type = planningItem[1] === 'goals' ? 'delete_goal' : 'delete_budget';
      const target = Number(planningItem[2]);
      return writeThroughVault({
        skipOnline: target < 0,
        writeUnlocked: unlocked => savePlanning(unlocked, type, {}, target),
        queueWrite: queued => savePlanning(queued, type, {}, target),
        onlineWrite: () => request('DELETE', path, { params }),
      });
    }
    if (!owner && account && id && (!params?.userId || params.userId === account)) {
      const remove = { id: Number(id) };
      const version = capturedEntryVersion(entry, id);
      return writeThroughVault({
        keyPrefix: 'varavu-offline:delete:',
        skipOnline: Number(entry?.id ?? id) < 0,
        writeUnlocked: unlocked => writeBrowserLedger(unlocked, 'delete', remove, entry,
          () => request('DELETE', path, { params })),
        queueWrite: (queued, key) => queueWebLedger(queued, 'delete', remove, entry, { key, version: remove.id < 0 ? undefined : version }),
        onlineWrite: key => request('DELETE', path, {
          params, headers: key ? {
            'X-Idempotency-Key': key, ...(version != null ? { 'X-Entry-Version': version } : {}),
          } : {},
        }),
      });
    }
    if (owner && id && (!params?.userId || params.userId === owner)) {
      return offlineLedger.write(owner, 'delete', { ...entry, id: Number(id) });
    }
    const group = path.match(GROUP_EXPENSE_ONE);
    if (group && (!params?.userId || params.userId === Auth.getUserId())) {
      const rev = entry?.revision != null && Number.isSafeInteger(Number(entry.revision)) && Number(entry.revision) >= 0
        ? Number(entry.revision) : null;
      return writeGroup('delete', Number(group[1]), {
        id: Number(group[2]), description: entry?.description, ...(rev !== null ? { revision: rev } : {}),
      }, undefined, () => request('DELETE', path, {
        params,
        headers: rev !== null ? { 'X-Expense-Revision': String(rev) } : {},
      }));
    }
    return request('DELETE', path, { params });
  },
  upload: (path, formData) => request('POST', path, { body: formData }),
  raw: (method, path, opts) => request(method, path, { ...opts, raw: true }),
};

/* ── Toast helper ──────────────────────────────────────────────────────── */
let toastContainer;
/**
 * Bottom-centre toast. Pass `{ undo: fn }` for a reversible action; the undo
 * label reuses the action's verb by default ("Undo").
 */
export function toast(message, type = 'info', opts = {}) {
  const options = typeof opts === 'number' ? { duration: opts } : (opts || {});
  // Keep ordinary confirmations brief; validation errors remain readable.
  // Hovering pauses the countdown so it never disappears mid-read.
  const duration = options.duration ?? (type === 'error' ? 9000 : 1000);

  if (!toastContainer) {
    toastContainer = document.createElement('div');
    toastContainer.className = 'toast-container';
    toastContainer.setAttribute('role', 'status');
    toastContainer.setAttribute('aria-live', 'polite');
    document.body.appendChild(toastContainer);
  }
  const el = document.createElement('div');
  el.className = `toast toast-${type}`;
  const label = document.createElement('span');
  label.className = 'toast-message';
  label.textContent = message;
  el.appendChild(label);

  // A burst of identical messages (e.g. a repeatedly failing action) should
  // read as one toast, and the stack never grows past three. Premium apps feel
  // calm because the interface does not shout over itself.
  const toastKey = `${type}\u0000${message}`;
  el.dataset.toastKey = toastKey;
  const live = [...toastContainer.querySelectorAll('.toast:not(.toast--leaving)')];
  const duplicate = live.find((t) => t.dataset.toastKey === toastKey);
  if (duplicate && duplicate._restart) {
    duplicate._restart();
    return duplicate._dismiss;
  }
  while (live.length >= 3) {
    const oldest = live.shift();
    if (oldest._dismiss) oldest._dismiss();
  }

  let timer = null;
  let remaining = duration;
  let expiresAt = 0;

  const dismiss = () => {
    clearTimeout(timer);
    timer = null;
    el.classList.add('toast--leaving');
    setTimeout(() => el.remove(), 200);
  };

  const startTimer = () => {
    expiresAt = Date.now() + remaining;
    timer = setTimeout(dismiss, remaining);
  };
  const pauseTimer = () => {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
    remaining = Math.max(250, expiresAt - Date.now());
  };
  const resumeTimer = () => {
    if (timer === null) startTimer();
  };

  // Identical toasts share a lifetime: a repeat resets the clock instead of
  // stacking. Exposed so the dedupe/cap above can reach this toast's controls.
  el._restart = () => {
    remaining = duration;
    clearTimeout(timer);
    timer = null;
    startTimer();
  };
  el._dismiss = dismiss;

  el.addEventListener('mouseenter', pauseTimer);
  el.addEventListener('mouseleave', resumeTimer);
  el.addEventListener('focusin', pauseTimer);
  el.addEventListener('focusout', resumeTimer);

  if (typeof options.undo === 'function') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = options.undoLabel || 'Undo';
    btn.onclick = async () => {
      dismiss();
      try { await options.undo(); } catch (err) { toast(err.message || 'Could not undo', 'error'); }
    };
    el.appendChild(btn);
  }

  toastContainer.appendChild(el);
  startTimer();
  return dismiss;
}
