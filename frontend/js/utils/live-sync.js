import { api, Auth, SseManager, invalidateReadCache, mobileLedgerStatus } from './api.js';
import { clearTotalsCache } from './totals.js';

const BATCH_MS = 180;
const STATUS_LABELS = {
  idle: 'Offline',
  live: 'Live',
  syncing: 'Syncing',
  reconnecting: 'Reconnecting',
  offline: 'Offline',
  failed: 'Sync failed',
};

let initialized = false;
let batchTimer = null;
let pendingBatch = [];
let catchUpInFlight = null;
let currentOwner = null;
let generation = 0;
const dirtyViews = new Set();
const listeners = new Set();

const state = {
  status: 'idle',
  lastSyncAt: null,
  pendingCount: 0,
  lastError: null,
  caughtUp: false,
};

function notifyStatus() {
  const snapshot = getSyncState();
  for (const fn of listeners) {
    try { fn(snapshot); } catch { /* listener errors must not break sync */ }
  }
  window.dispatchEvent(new CustomEvent('varavu-sync-state', { detail: snapshot }));
}

export function syncStatusLabel(status = state.status) {
  return STATUS_LABELS[status] || 'Offline';
}

export function getSyncState() {
  return { ...state, label: syncStatusLabel(state.status) };
}

export function onSyncStateChange(fn) {
  listeners.add(fn);
  fn(getSyncState());
  return () => listeners.delete(fn);
}

export function consumeDirtyView(viewId) {
  return dirtyViews.delete(viewId);
}

export function isViewDirty(viewId) {
  return dirtyViews.has(viewId);
}

function resetForAccount(owner) {
  generation++;
  catchUpInFlight = null;
  state.lastSyncAt = null;
  clearTimeout(batchTimer);
  batchTimer = null;
  pendingBatch = [];
  dirtyViews.clear();
  currentOwner = owner || null;
  state.caughtUp = false;
  state.lastError = null;
  state.pendingCount = 0;
  state.status = owner ? (navigator.onLine === false ? 'offline' : 'syncing') : 'idle';
  notifyStatus();
}

function markDirtyViews(entities) {
  if (entities.has('transaction') || entities.has('group-expense') || entities.has('group-settlement')) {
    dirtyViews.add('dashboard');
    dirtyViews.add('transactions');
    dirtyViews.add('analytics');
  }
  if (entities.has('group-expense') || entities.has('group-settlement') || entities.has('group')) {
    dirtyViews.add('split');
  }
  if (entities.has('goal') || entities.has('budget')) {
    dirtyViews.add('goals');
    dirtyViews.add('analytics');
  }
  if (entities.has('subscription')) {
    dirtyViews.add('subscriptions');
    dirtyViews.add('dashboard');
  }
  if (entities.has('receipt')) {
    dirtyViews.add('bill-scanner');
  }
}

function prefixesForEntities(entities, groupIds) {
  const prefixes = new Set();
  if (entities.has('transaction') || entities.has('group-expense') || entities.has('group-settlement') || entities.has('goal')) {
    prefixes.add('/query/summary');
    prefixes.add('/query/entries');
    prefixes.add('/query/search');
    prefixes.add('/query/dashboard');
    prefixes.add('/query/analytics/');
  }
  if (entities.has('group-expense') || entities.has('group-settlement') || entities.has('group')) {
    prefixes.add('/query/groups');
    for (const gid of groupIds) prefixes.add(`/query/groups/${gid}`);
  }
  if (entities.has('goal')) prefixes.add('/query/goals');
  if (entities.has('budget')) {
    prefixes.add('/query/budgets');
    prefixes.add('/query/analytics/budgets');
  }
  if (entities.has('subscription')) {
    prefixes.add('/query/subscriptions');
    prefixes.add('/query/dashboard');
  }
  if (entities.has('notification-inbox')) {
    prefixes.add('/command/notifications');
  }
  return [...prefixes];
}

function flushBatch(resync = false) {
  clearTimeout(batchTimer);
  batchTimer = null;
  const events = pendingBatch;
  pendingBatch = [];
  if (!events.length && !resync) return;

  const owner = Auth.getUserId();
  if (!owner) return;

  const entities = new Set();
  const groupIds = new Set();
  const operations = new Set();
  for (const ev of events) {
    if (ev.entity) entities.add(ev.entity);
    if (ev.groupId != null) groupIds.add(String(ev.groupId));
    if (ev.operation) operations.add(ev.operation);
  }

  if (resync) {
    invalidateReadCache();
    ['dashboard', 'transactions', 'split', 'goals', 'subscriptions', 'analytics'].forEach((v) => dirtyViews.add(v));
  } else {
    const prefixes = prefixesForEntities(entities, groupIds);
    if (prefixes.length) invalidateReadCache(prefixes);
    markDirtyViews(entities);
  }

  clearTotalsCache();
  window.dispatchEvent(new CustomEvent('varavu-live-update', {
    detail: {
      owner,
      entities,
      groupIds,
      operations,
      events,
      resync,
    },
  }));
}

function queueEvent(ev) {
  if (!ev || !Auth.isLoggedIn()) return;
  pendingBatch.push(ev);
  if (batchTimer) return;
  batchTimer = setTimeout(() => flushBatch(false), BATCH_MS);
}

async function refreshPendingCount() {
  const attempt = generation;
  try {
    const st = await mobileLedgerStatus();
    if (attempt === generation) state.pendingCount = st?.pending || 0;
  } catch {
    if (attempt === generation) state.pendingCount = 0;
  }
}

export async function catchUp({ force = false } = {}) {
  const owner = Auth.getUserId();
  if (!owner || !Auth.isLoggedIn()) {
    resetForAccount(null);
    return;
  }
  if (navigator.onLine === false) {
    await refreshPendingCount();
    state.status = 'offline';
    notifyStatus();
    return;
  }
  if (catchUpInFlight && !force) return catchUpInFlight;

  const attempt = ++generation;
  const active = () => generation === attempt && Auth.getUserId() === owner && Auth.isLoggedIn();
  const run = (async () => {
    state.caughtUp = false;
    state.status = 'syncing';
    state.lastError = null;
    notifyStatus();
    try {
      let cursor = SseManager.getCursor(owner);
      let resync = false;
      const collected = [];
      for (let page = 0; page < 5; page++) {
        if (!active()) return;
        const params = cursor ? { cursor, limit: 200 } : { limit: 1 };
        const result = await api.get('/command/notifications/changes', params, { cacheFallback: false });
        if (!active()) return;
        if (Array.isArray(result?.events) && result.events.length) {
          collected.push(...result.events);
        }
        if (result?.resyncRequired) resync = true;
        if (result?.nextCursor) cursor = result.nextCursor;
        if (!result?.hasMore) break;
        if (!result.nextCursor) throw new Error('Missing replay cursor');
        if (page === 4) {
          // Bound replay work. Invalidate every view when history exceeds 1,000 changes.
          const latest = await api.get('/command/notifications/changes', { limit: 1 }, { cacheFallback: false });
          if (!active()) return;
          if (!latest?.nextCursor) throw new Error('Missing snapshot cursor');
          cursor = latest.nextCursor;
          resync = true;
        }
      }
      if (collected.length) {
        for (const event of collected) {
          if (!event.eventId || SseManager._rememberEvent(owner, 'c', event.eventId)) pendingBatch.push(event);
        }
      }
      flushBatch(resync);
      if (!active()) return;
      if (cursor) SseManager.setCursor(owner, cursor);
      state.caughtUp = true;
      state.lastSyncAt = Date.now();
      state.lastError = null;
      await refreshPendingCount();
      if (!active()) return;
      state.status = navigator.onLine === false ? 'offline' : (SseManager.eventSource ? 'live' : 'reconnecting');
      notifyStatus();
    } catch (error) {
      if (!active()) return;
      state.lastError = error?.message || 'Could not sync latest updates.';
      await refreshPendingCount();
      if (!active()) return;
      state.status = navigator.onLine === false ? 'offline' : 'failed';
      notifyStatus();
    }
  })().finally(() => {
    if (catchUpInFlight === run) catchUpInFlight = null;
  });

  catchUpInFlight = run;
  return run;
}

export function retrySync() {
  if (!Auth.isLoggedIn()) return Promise.resolve();
  SseManager.disconnect();
  SseManager.connect();
  return catchUp({ force: true });
}

export function initLiveSync() {
  if (initialized) return;
  initialized = true;

  window.addEventListener('app-change', ({ detail }) => {
    if (detail) queueEvent(detail);
  });

  window.addEventListener('app-resync-required', ({ detail }) => {
    // A truncated stream is a hint, not proof that its prefix was applied.
    if (detail?.reason === 'cursor-expired') flushBatch(true);
    catchUp({ force: true });
  });

  window.addEventListener('live-sync-status', ({ detail }) => {
    if (!Auth.isLoggedIn()) return;
    const sseStatus = detail?.status;
    if (sseStatus === 'connected') {
      catchUp({ force: true });
    } else if (sseStatus === 'reconnecting' || sseStatus === 'connecting') {
      state.caughtUp = false;
      state.status = navigator.onLine === false ? 'offline' : 'reconnecting';
      notifyStatus();
    } else if (sseStatus === 'idle') {
      state.status = Auth.isLoggedIn() ? (navigator.onLine === false ? 'offline' : 'reconnecting') : 'idle';
      notifyStatus();
    }
  });

  window.addEventListener('online', () => {
    SseManager.connect();
    catchUp({ force: true });
  });

  window.addEventListener('offline', async () => {
    await refreshPendingCount();
    state.status = 'offline';
    notifyStatus();
  });

  window.addEventListener('mobile-ledger-change', async () => {
    await refreshPendingCount();
    notifyStatus();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Auth.isLoggedIn()) {
      SseManager.connect();
      catchUp();
    }
  });

  window.addEventListener('auth-change', () => {
    const owner = Auth.getUserId();
    if (owner !== currentOwner) resetForAccount(owner);
  });

  window.addEventListener('auth-expired', () => resetForAccount(null));

  try {
    window.Capacitor?.Plugins?.App?.addListener?.('appStateChange', ({ isActive }) => {
      if (isActive && Auth.isLoggedIn()) {
        SseManager.connect();
        catchUp({ force: true });
      }
    });
  } catch { /* Capacitor App plugin optional */ }

  if (Auth.isLoggedIn()) resetForAccount(Auth.getUserId());
}
