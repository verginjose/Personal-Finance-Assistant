import {
  api, Auth, readLocalFirst, isFriendRequestNotification, isNativeMobile, requestNotificationPermission, toast,
} from './api.js';
import { icon } from './icons.js';
import { showOverlay } from './overlays.js';
import { confirmModal, esc, escAttr, formatMoney } from './ui.js';

const PAGE_SIZE = 25;
const EXCLUDE_FRIEND_EVENTS = 'friend-invite,friend-invite-accepted';
const TOAST_MS = 5000;

export const NOTIF = {
  items: [],
  unread: 0,
  total: 0,
  friendRequestUnread: 0,
  page: 0,
  totalPages: 1,
  filter: 'all',
  loading: false,
  error: null,
  cached: false,
  announced: false,
  owner: null,
};

let fetchGeneration = 0;
let activePanel = null;
let navigateHandler = () => {};
let foregroundBurstCount = 0;
let foregroundToastTimer = null;
let foregroundToastRemaining = TOAST_MS;
let foregroundToastExpires = 0;
let foregroundToastEl = null;
let initialized = false;

function resetState(owner = null) {
  fetchGeneration++;
  NOTIF.items = [];
  NOTIF.unread = 0;
  NOTIF.total = 0;
  NOTIF.friendRequestUnread = 0;
  NOTIF.page = 0;
  NOTIF.totalPages = 1;
  NOTIF.loading = false;
  NOTIF.error = null;
  NOTIF.cached = false;
  NOTIF.announced = false;
  NOTIF.owner = owner;
  updateNotifBadges();
  renderActivePanel();
}

export function updateNotifBadges() {
  document.querySelectorAll('[data-notif-badge]').forEach((badge) => {
    if (NOTIF.unread > 0) {
      badge.textContent = NOTIF.unread > 99 ? '99+' : String(NOTIF.unread);
      badge.hidden = false;
    } else {
      badge.hidden = true;
    }
  });
}

function parsePayload(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return {}; }
}

function notifTime(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const diff = Date.now() - d.getTime();
  if (diff < 60_000) return 'just now';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

function dayGroupLabel(value) {
  if (!value) return 'Earlier';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return 'Earlier';
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfItem = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const dayDiff = Math.round((startOfToday - startOfItem) / 86_400_000);
  if (dayDiff <= 0) return 'Today';
  if (dayDiff === 1) return 'Yesterday';
  return 'Earlier';
}

function categoryMeta(item) {
  const event = String(item.event || item.type || '');
  const payload = parsePayload(item.payload);
  if (item.status === 'ERROR' || event === 'ocr-failed') {
    return { iconName: 'warning', tone: 'is-neg', label: 'Receipt error' };
  }
  if (event === 'ocr-completed' || event === 'batch-ocr-completed' || payload.receiptId) {
    return { iconName: 'receipt', tone: 'is-pos', label: 'Receipt' };
  }
  if (event.includes('settled') || event.includes('settlement')) {
    return { iconName: 'handshake', tone: 'is-pos', label: 'Settlement' };
  }
  if (event.includes('invite')) {
    return { iconName: 'user-plus', tone: '', label: 'Invitation' };
  }
  if (event.includes('expense') || item.groupId) {
    return { iconName: 'split', tone: '', label: 'Shared expense' };
  }
  if (event === 'recurring-processed') {
    return { iconName: 'repeat', tone: '', label: 'Recurring bill' };
  }
  return { iconName: 'bell', tone: '', label: 'Update' };
}

function formatAmountBadge(item, payload) {
  const currency = payload.currency || 'INR';
  if (payload.previousAmount != null && payload.amount != null) {
    return `${formatMoney(payload.previousAmount, currency)} → ${formatMoney(payload.amount, currency)}`;
  }
  if (payload.amount != null && Number.isFinite(Number(payload.amount))) {
    return formatMoney(payload.amount, currency);
  }
  const arrow = String(item.message || '').match(/\(([A-Z]{3})\s+([\d,.]+)\s*(?:->|→)\s*(?:[A-Z]{3}\s+)?([\d,.]+)\)/i);
  if (arrow) {
    const cur = arrow[1].toUpperCase();
    return `${formatMoney(Number(arrow[2].replace(/,/g, '')), cur)} → ${formatMoney(Number(arrow[3].replace(/,/g, '')), cur)}`;
  }
  return '';
}

function formatItemSummary(item) {
  const payload = parsePayload(item.payload);
  const message = String(item.message || '').trim();
  const amountText = formatAmountBadge(item, payload);
  const inMatch = message.match(/^(.*?)\s+in\s+([^:()]+?)(?::\s*(.*))?$/);
  const groupName = payload.groupName || (inMatch ? inMatch[2].trim() : '');
  let title = message;
  if (payload.actorName && item.event === 'expense-updated' && payload.description) {
    title = `${payload.actorName} updated ${payload.description}`;
  } else if (payload.actorName && item.event === 'expense-added' && payload.description) {
    title = `${payload.actorName} added ${payload.description}`;
  } else if (payload.actorName && item.event === 'expense-deleted' && payload.description) {
    title = `${payload.actorName} deleted ${payload.description}`;
  } else if (inMatch && inMatch[1]) {
    title = inMatch[1].trim();
  }
  const contextParts = [];
  if (groupName) contextParts.push(groupName);
  if (amountText) contextParts.push(amountText);
  return {
    title: title || 'Update',
    context: contextParts.join(' · '),
    payload,
  };
}

function mergeItems(existing, incoming, { reset = false } = {}) {
  const byId = new Map();
  if (!reset) {
    for (const item of existing) byId.set(String(item.id), item);
  }
  for (const item of incoming) {
    if (!item || item.id == null || isFriendRequestNotification(item)) continue;
    const key = String(item.id);
    const prev = byId.get(key);
    byId.set(key, prev ? { ...prev, ...item, readAt: item.readAt || prev.readAt || null } : item);
  }
  return [...byId.values()].sort((a, b) => {
    const dt = Date.parse(b.createdAt || '') - Date.parse(a.createdAt || '');
    if (Number.isFinite(dt) && dt !== 0) return dt;
    return Number(b.id) - Number(a.id);
  });
}

function announcePolitely(text) {
  let region = document.getElementById('notif-live-region');
  if (!region) {
    region = document.createElement('div');
    region.id = 'notif-live-region';
    region.className = 'sr-only';
    region.setAttribute('aria-live', 'polite');
    region.setAttribute('aria-atomic', 'true');
    document.body.appendChild(region);
  }
  region.textContent = text;
}

function dismissForegroundToast() {
  clearTimeout(foregroundToastTimer);
  foregroundToastTimer = null;
  foregroundBurstCount = 0;
  if (foregroundToastEl) {
    foregroundToastEl.classList.add('toast--leaving');
    const el = foregroundToastEl;
    foregroundToastEl = null;
    setTimeout(() => el.remove(), 180);
  }
}

function showForegroundToast(item) {
  if (document.visibilityState !== 'visible') return;
  let container = document.querySelector('.toast-container');
  if (!container) {
    container = document.createElement('div');
    container.className = 'toast-container';
    container.setAttribute('role', 'status');
    container.setAttribute('aria-live', 'polite');
    document.body.appendChild(container);
  }

  const type = item.status === 'ERROR' ? 'error' : item.status === 'SUCCESS' ? 'success' : 'info';
  if (foregroundToastEl && foregroundToastEl.isConnected) {
    foregroundBurstCount++;
    const msgEl = foregroundToastEl.querySelector('.toast-message');
    const viewBtn = foregroundToastEl.querySelector('.toast-action');
    if (msgEl) {
      msgEl.textContent = `${item.message} (+${foregroundBurstCount} more)`;
    }
    if (viewBtn) {
      viewBtn.textContent = 'View';
      viewBtn.onclick = () => {
        dismissForegroundToast();
        openNotificationsPanel({ trigger: document.getElementById('sidebar-bell') || document.getElementById('mobile-notif') });
      };
    }
    foregroundToastRemaining = TOAST_MS;
    clearTimeout(foregroundToastTimer);
    foregroundToastExpires = Date.now() + foregroundToastRemaining;
    foregroundToastTimer = setTimeout(dismissForegroundToast, foregroundToastRemaining);
    announcePolitely(item.message);
    return;
  }

  foregroundBurstCount = 0;
  const el = document.createElement('div');
  el.className = `toast toast-${type} notif-toast`;
  const msg = document.createElement('span');
  msg.className = 'toast-message';
  msg.textContent = item.message || 'New update';
  const viewBtn = document.createElement('button');
  viewBtn.type = 'button';
  viewBtn.className = 'toast-action';
  viewBtn.textContent = 'View';
  viewBtn.onclick = () => {
    dismissForegroundToast();
    openNotificationTarget(item);
  };
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'toast-dismiss';
  closeBtn.setAttribute('aria-label', 'Dismiss update');
  closeBtn.innerHTML = icon('close', 'xs');
  closeBtn.onclick = () => dismissForegroundToast();

  el.append(msg, viewBtn, closeBtn);
  foregroundToastEl = el;
  foregroundToastRemaining = TOAST_MS;

  const start = () => {
    foregroundToastExpires = Date.now() + foregroundToastRemaining;
    clearTimeout(foregroundToastTimer);
    foregroundToastTimer = setTimeout(dismissForegroundToast, foregroundToastRemaining);
  };
  const pause = () => {
    if (foregroundToastTimer === null) return;
    clearTimeout(foregroundToastTimer);
    foregroundToastTimer = null;
    foregroundToastRemaining = Math.max(400, foregroundToastExpires - Date.now());
  };
  const resume = () => {
    if (foregroundToastTimer === null && el.isConnected) start();
  };

  el.addEventListener('mouseenter', pause);
  el.addEventListener('mouseleave', resume);
  el.addEventListener('focusin', pause);
  el.addEventListener('focusout', resume);

  container.appendChild(el);
  start();
  announcePolitely(item.message || 'New update');
}

export async function refreshNotifications({ page = 0, append = false, filter = NOTIF.filter } = {}) {
  if (!Auth.isLoggedIn()) return;
  const owner = Auth.getUserId();
  if (NOTIF.owner && NOTIF.owner !== owner) resetState(owner);
  NOTIF.owner = owner;
  const generation = ++fetchGeneration;
  NOTIF.loading = true;
  NOTIF.error = null;
  renderActivePanel();

  try {
    const params = {
      page,
      size: PAGE_SIZE,
      excludeEvents: EXCLUDE_FRIEND_EVENTS,
      ...(filter === 'unread' ? { filter: 'unread' } : {}),
    };
    await readLocalFirst('/command/notifications', params, (res, { cached }) => {
      const rawItems = Array.isArray(res?.items) ? res.items : [];
      const filtered = rawItems.filter((item) => !isFriendRequestNotification(item));
      const hiddenUnread = rawItems.filter((item) => !item.readAt && isFriendRequestNotification(item)).length;
      const serverFriendUnread = typeof res?.friendRequestUnread === 'number'
        ? res.friendRequestUnread
        : hiddenUnread;

      NOTIF.items = mergeItems(NOTIF.items, filtered, { reset: !append });
      NOTIF.unread = typeof res?.friendRequestUnread === 'number'
        ? Math.max(0, res.unread ?? 0)
        : Math.max(0, (res?.unread ?? 0) - hiddenUnread);
      NOTIF.friendRequestUnread = Math.max(0, serverFriendUnread);
      NOTIF.page = Number(res?.page ?? page);
      NOTIF.totalPages = Math.max(1, Number(res?.totalPages ?? 1));
      NOTIF.total = Number(res?.total ?? NOTIF.items.length);
      NOTIF.cached = cached || navigator.onLine === false;
      NOTIF.loading = false;
      NOTIF.error = null;

      updateNotifBadges();
      renderActivePanel();

      if (!NOTIF.announced && NOTIF.unread > 0) {
        NOTIF.announced = true;
        toast(`${NOTIF.unread} unread update${NOTIF.unread === 1 ? '' : 's'}`, 'info', { duration: 3500 });
      }
    }, { alwaysRenderFresh: true, current: () => Auth.isLoggedIn() && Auth.getUserId() === owner && generation === fetchGeneration });
  } catch (err) {
    if (!Auth.isLoggedIn() || Auth.getUserId() !== owner || generation !== fetchGeneration) return;
    if ([401, 403, 404, 410].includes(err?.status) && !err.transient) {
      NOTIF.items = [];
      NOTIF.unread = NOTIF.total = NOTIF.friendRequestUnread = 0;
      updateNotifBadges();
    }
    NOTIF.loading = false;
    NOTIF.error = err?.message || 'Could not load updates.';
    NOTIF.cached = navigator.onLine === false;
    renderActivePanel();
  }
}

async function markItemRead(item) {
  if (!item || item.readAt) return true;
  const owner = Auth.getUserId();
  const timestamp = new Date().toISOString();
  const prevReadAt = item.readAt;
  const prevUnread = NOTIF.unread;

  item.readAt = timestamp;
  const match = NOTIF.items.find((n) => String(n.id) === String(item.id));
  if (match) match.readAt = timestamp;
  NOTIF.unread = Math.max(0, NOTIF.unread - 1);
  updateNotifBadges();
  renderActivePanel();

  try {
    const result = await api.post(`/command/notifications/${encodeURIComponent(item.id)}/read`, null);
    if (result?.pendingSync && navigator.onLine === false) {
      toast('Read status saved on this device.', 'info', { duration: 3000 });
    }
    return true;
  } catch (err) {
    if (Auth.getUserId() === owner) {
      item.readAt = prevReadAt;
      if (match) match.readAt = prevReadAt;
      NOTIF.unread = prevUnread;
      updateNotifBadges();
      renderActivePanel();
    }
    toast(err?.message || 'Could not mark the notification as read', 'error');
    return false;
  }
}

async function markAllObservedRead() {
  const unreadItems = NOTIF.items.filter((item) => !item.readAt);
  const observedIds = unreadItems.map((item) => Number(item.id)).filter((id) => Number.isSafeInteger(id) && id > 0);
  if (!observedIds.length && NOTIF.unread === 0) return;

  const owner = Auth.getUserId();
  const timestamp = new Date().toISOString();
  const snapshot = NOTIF.items.map((item) => ({ ...item }));
  const prevUnread = NOTIF.unread;

  for (const item of NOTIF.items) item.readAt ||= timestamp;
  NOTIF.unread = Math.max(0, prevUnread - unreadItems.length);
  updateNotifBadges();
  renderActivePanel();

  try {
    let usedReadAll = false;
    if (observedIds.length && NOTIF.total <= PAGE_SIZE) {
      try {
        await api.patch('/command/notifications', { action: 'read', ids: observedIds.slice(0, 100) });
      } catch (err) {
        if (err?.status === 404 || err?.status === 405) {
          await api.post('/command/notifications/read-all', null);
          usedReadAll = true;
        } else {
          throw err;
        }
      }
    } else {
      await api.post('/command/notifications/read-all', null);
      usedReadAll = true;
    }
    if (usedReadAll) NOTIF.unread = 0;
    updateNotifBadges();
    renderActivePanel();
  } catch (err) {
    if (Auth.getUserId() === owner) {
      NOTIF.items = snapshot;
      NOTIF.unread = prevUnread;
      updateNotifBadges();
      renderActivePanel();
    }
    toast(err?.message || 'Could not mark all notifications as read', 'error');
  }
}

async function clearObservedNotifications() {
  const observedIds = NOTIF.items.map((item) => Number(item.id)).filter((id) => Number.isSafeInteger(id) && id > 0);
  if (!observedIds.length) return;
  const confirmed = await confirmModal(
    'Clear updates',
    'Clears the updates currently loaded in your inbox. Newer updates that arrive later will still appear.',
    'Clear updates',
  );
  if (!confirmed) return;

  const owner = Auth.getUserId();
  const snapshot = NOTIF.items.map((item) => ({ ...item }));
  const prevUnread = NOTIF.unread;
  const clearedUnread = NOTIF.items.filter((item) => !item.readAt).length;

  NOTIF.items = NOTIF.items.filter((item) => !observedIds.includes(Number(item.id)));
  NOTIF.unread = Math.max(0, NOTIF.unread - clearedUnread);
  NOTIF.announced = true;
  updateNotifBadges();
  renderActivePanel();

  try {
    try {
      for (let i = 0; i < observedIds.length; i += 100) {
        await api.patch('/command/notifications', { action: 'clear', ids: observedIds.slice(i, i + 100) });
      }
    } catch (err) {
      if (err?.status === 404 || err?.status === 405) {
        await api.delete('/command/notifications');
      } else {
        throw err;
      }
    }
  } catch (err) {
    if (Auth.getUserId() === owner) {
      NOTIF.items = mergeItems(snapshot, NOTIF.items);
      NOTIF.unread = Math.max(prevUnread, NOTIF.items.filter((item) => !item.readAt).length);
      updateNotifBadges();
      renderActivePanel();
    }
    toast(err?.message || 'Could not clear notifications', 'error');
  }
}

export async function openNotificationTarget(item, { closePanel = true } = {}) {
  if (!Auth.isLoggedIn()) return;
  if (item?.id != null && !item.readAt) {
    await markItemRead(item);
  }
  if (closePanel && activePanel) {
    activePanel.layer.close();
  }

  const payload = parsePayload(item?.payload);
  const event = String(item?.event || item?.type || payload.event || '');
  const groupId = item?.groupId ?? payload.groupId ?? null;
  const expenseId = item?.expenseId ?? payload.expenseId ?? null;
  const targetRoute = item?.targetRoute ?? payload.targetRoute ?? null;

  if (isFriendRequestNotification({ event }) || targetRoute === 'friends') {
    navigateHandler('split', { query: '?list=friends' });
    return;
  }

  if (event === 'ocr-completed' || event === 'batch-ocr-completed' || event === 'ocr-failed' || targetRoute === 'receipt' || payload.receiptId) {
    navigateHandler('bill-scanner');
    return;
  }

  if (targetRoute === 'goal' || event.includes('goal')) {
    navigateHandler('goals');
    return;
  }

  if (groupId && /^[1-9]\d*$/.test(String(groupId))) {
    try {
      await api.get(`/query/groups/${encodeURIComponent(groupId)}`);
    } catch (err) {
      if (err?.status === 403 || err?.status === 404) {
        toast('This group is no longer available.', 'info');
        navigateHandler('split');
        return;
      }
    }
    if (event === 'group-removed') {
      toast('You were removed from that group.', 'info');
      navigateHandler('split');
      return;
    }
    window._pfaOpenGroupId = String(groupId);
    if (expenseId && /^[1-9]\d*$/.test(String(expenseId))) {
      window._pfaOpenExpenseId = String(expenseId);
      navigateHandler('split', { query: `?group=${encodeURIComponent(groupId)}&expense=${encodeURIComponent(expenseId)}` });
    } else {
      navigateHandler('split', { query: `?group=${encodeURIComponent(groupId)}` });
    }
    return;
  }

  if (targetRoute === 'transactions' || event === 'recurring-processed') {
    navigateHandler('transactions');
    return;
  }

  navigateHandler('dashboard');
}

function osPermissionState() {
  if (isNativeMobile()) return 'prompt';
  if (!('Notification' in window)) return 'unsupported';
  return Notification.permission;
}

function renderActivePanel() {
  if (!activePanel || !activePanel.panel.isConnected) return;
  const { panel } = activePanel;
  const body = panel.querySelector('.notif-drawer-scroll');
  const prevScroll = body ? body.scrollTop : 0;

  const badge = panel.querySelector('#notif-header-unread');
  if (badge) {
    badge.textContent = NOTIF.unread > 0 ? `${NOTIF.unread} unread` : 'All caught up';
  }
  const readAllBtn = panel.querySelector('#notif-read-all');
  if (readAllBtn) {
    readAllBtn.disabled = NOTIF.unread === 0;
  }
  const clearBtn = panel.querySelector('#notif-clear');
  if (clearBtn) {
    clearBtn.disabled = NOTIF.items.length === 0;
  }

  panel.querySelectorAll('[data-notif-filter]').forEach((btn) => {
    const active = btn.dataset.notifFilter === NOTIF.filter;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });

  const banners = panel.querySelector('#notif-banners');
  if (banners) {
    const parts = [];
    if (NOTIF.friendRequestUnread > 0) {
      parts.push(`
        <button type="button" class="notif-banner notif-banner--friends" id="notif-friends-link">
          <span class="notif-banner-icon">${icon('user-plus', 'sm')}</span>
          <span class="notif-banner-text">
            <strong>${NOTIF.friendRequestUnread} pending friend request${NOTIF.friendRequestUnread === 1 ? '' : 's'}</strong>
            <span>Review in Shared bills</span>
          </span>
          ${icon('chevron-right', 'sm')}
        </button>`);
    }
    if (navigator.onLine === false || NOTIF.cached) {
      parts.push(`
        <div class="notif-banner notif-banner--offline" role="status">
          ${icon('wifi', 'sm')}
          <span>Showing saved updates · offline</span>
        </div>`);
    }
    if (osPermissionState() === 'denied') {
      parts.push(`
        <div class="notif-banner notif-banner--muted">
          ${icon('bell', 'sm')}
          <span>Device alerts are off. In-app updates continue to arrive here.</span>
        </div>`);
    }
    if (NOTIF.error) {
      parts.push(`
        <div class="notif-banner notif-banner--error" role="alert">
          <span>${esc(NOTIF.error)}</span>
          <button type="button" class="btn btn-secondary btn-sm" id="notif-retry">Retry</button>
        </div>`);
    }
    banners.innerHTML = parts.join('');
    banners.querySelector('#notif-friends-link')?.addEventListener('click', () => {
      activePanel?.layer?.close();
      navigateHandler('split', { query: '?list=friends' });
    });
    banners.querySelector('#notif-retry')?.addEventListener('click', () => refreshNotifications({ filter: NOTIF.filter }));
  }

  const listWrap = panel.querySelector('#notif-list-wrap');
  if (!listWrap) return;

  const visible = NOTIF.filter === 'unread'
    ? NOTIF.items.filter((item) => !item.readAt)
    : NOTIF.items;

  if (NOTIF.loading && !NOTIF.items.length) {
    listWrap.innerHTML = `
      <div class="notif-skeletons" aria-busy="true" aria-label="Loading updates">
        <div class="skeleton skeleton-line" style="height:54px"></div>
        <div class="skeleton skeleton-line" style="height:54px"></div>
        <div class="skeleton skeleton-line" style="height:54px"></div>
      </div>`;
    return;
  }

  if (!visible.length) {
    listWrap.innerHTML = `
      <div class="notif-empty">
        ${icon(NOTIF.filter === 'unread' ? 'check-circle' : 'inbox', 'lg')}
        <p class="notif-empty-title">${NOTIF.filter === 'unread' ? 'All caught up' : 'No updates yet'}</p>
        <p class="meta">${NOTIF.filter === 'unread' ? 'You have read every notification in your inbox.' : 'Shared expense changes, settlements and receipt alerts appear here.'}</p>
      </div>`;
    return;
  }

  const groups = new Map();
  for (const item of visible) {
    const label = dayGroupLabel(item.createdAt);
    if (!groups.has(label)) groups.set(label, []);
    groups.get(label).push(item);
  }

  const html = [...groups.entries()].map(([groupLabel, rows]) => {
    const itemsHtml = rows.map((item) => {
      const meta = categoryMeta(item);
      const { title, context } = formatItemSummary(item);
      const idStr = String(item.id);
      const hasTarget = Boolean(item.groupId || item.event || item.payload);
      return `
        <li class="notif-item ${item.readAt ? '' : 'is-unread'}" data-notif-id="${escAttr(idStr)}">
          ${hasTarget
            ? `<button type="button" class="notif-content" data-notif-open="${escAttr(idStr)}">
                <span class="notif-icon ${meta.tone}" aria-hidden="true">${icon(meta.iconName, 'sm')}</span>
                <span class="notif-body">
                  <span class="notif-msg" id="notif-msg-${escAttr(idStr)}">${esc(title)}</span>
                  ${context ? `<span class="notif-context">${esc(context)}</span>` : ''}
                  <span class="notif-time">${esc(notifTime(item.createdAt))}</span>
                </span>
                ${icon('chevron-right', 'sm')}
              </button>`
            : `<div class="notif-content">
                <span class="notif-icon ${meta.tone}" aria-hidden="true">${icon(meta.iconName, 'sm')}</span>
                <span class="notif-body">
                  <span class="notif-msg" id="notif-msg-${escAttr(idStr)}">${esc(title)}</span>
                  ${context ? `<span class="notif-context">${esc(context)}</span>` : ''}
                  <span class="notif-time">${esc(notifTime(item.createdAt))}</span>
                </span>
              </div>`}
          ${item.readAt ? '' : `<button type="button" class="btn btn-ghost btn-sm notif-read" data-notif-read="${escAttr(idStr)}" aria-describedby="notif-msg-${escAttr(idStr)}">Mark as read</button>`}
        </li>`;
    }).join('');
    return `
      <section class="notif-day-group" aria-label="${escAttr(groupLabel)}">
        <h3 class="notif-day-heading">${esc(groupLabel)}</h3>
        <ul class="notif-list">${itemsHtml}</ul>
      </section>`;
  }).join('');

  const hasMore = NOTIF.page + 1 < NOTIF.totalPages;
  listWrap.innerHTML = html + (hasMore
    ? `<div class="notif-more-wrap"><button type="button" class="btn btn-secondary btn-sm" id="notif-load-more">Load older updates</button></div>`
    : '');

  listWrap.querySelectorAll('[data-notif-read]').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const target = NOTIF.items.find((n) => String(n.id) === btn.dataset.notifRead);
      if (target) markItemRead(target);
    };
  });
  listWrap.querySelectorAll('[data-notif-open]').forEach((btn) => {
    btn.onclick = () => {
      const target = NOTIF.items.find((n) => String(n.id) === btn.dataset.notifOpen);
      if (target) openNotificationTarget(target);
    };
  });
  listWrap.querySelector('#notif-load-more')?.addEventListener('click', () => {
    refreshNotifications({ page: NOTIF.page + 1, append: true, filter: NOTIF.filter });
  });

  if (body) body.scrollTop = prevScroll;
}

export function openNotificationsPanel({ trigger } = {}) {
  if (activePanel?.panel?.isConnected) {
    activePanel.layer.close();
    return;
  }
  const backdrop = document.createElement('div');
  backdrop.className = 'side-panel-overlay notif-drawer-overlay';

  const panel = document.createElement('aside');
  panel.className = 'side-panel notif-drawer';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-labelledby', 'notif-drawer-title');

  panel.innerHTML = `
    <header class="notif-drawer-header">
      <div class="notif-drawer-title-row">
        <div class="notif-drawer-heading">
          <h2 id="notif-drawer-title">Updates</h2>
          <span class="notif-unread-count meta" id="notif-header-unread" aria-live="polite"></span>
        </div>
        <button type="button" class="btn-icon notif-close" id="notif-close" aria-label="Close updates">
          ${icon('close', 'sm')}
        </button>
      </div>
      <div class="notif-toolbar">
        <div class="segmented segmented--sm" role="group" aria-label="Filter notifications">
          <button type="button" class="segmented-item" data-notif-filter="all" aria-pressed="true">All</button>
          <button type="button" class="segmented-item" data-notif-filter="unread" aria-pressed="false">Unread</button>
        </div>
        <div class="notif-toolbar-actions">
          <button type="button" class="btn btn-ghost btn-sm" id="notif-read-all">Mark all read</button>
          <div class="notif-overflow-wrap">
            <button type="button" class="btn-icon notif-more-btn" id="notif-overflow-btn" aria-haspopup="menu" aria-expanded="false" aria-label="More notification actions">
              ${icon('more-vertical', 'sm')}
            </button>
            <div class="notif-overflow-menu" id="notif-overflow-menu" role="menu" hidden>
              <button type="button" class="user-menu-item" role="menuitem" id="notif-clear">Clear notifications</button>
              <button type="button" class="user-menu-item" role="menuitem" id="notif-permission">
                ${icon('bell', 'sm')} Enable ${isNativeMobile() ? 'Android' : 'browser'} alerts
              </button>
            </div>
          </div>
        </div>
      </div>
    </header>
    <div class="notif-drawer-scroll">
      <div id="notif-banners"></div>
      <div id="notif-list-wrap"></div>
    </div>`;

  document.body.append(backdrop, panel);
  requestAnimationFrame(() => {
    backdrop.classList.add('open');
    panel.classList.add('open');
  });

  const overflowBtn = panel.querySelector('#notif-overflow-btn');
  const overflowMenu = panel.querySelector('#notif-overflow-menu');
  const closeOverflow = () => {
    if (overflowMenu && !overflowMenu.hidden) {
      overflowMenu.hidden = true;
      overflowBtn?.setAttribute('aria-expanded', 'false');
    }
  };

  const layer = showOverlay({
    root: panel,
    backdrop,
    trigger: trigger || document.activeElement,
    initialFocus: () => panel.querySelector('#notif-close'),
    onClose: () => {
      activePanel = null;
      backdrop.classList.remove('open');
      panel.classList.remove('open');
      backdrop.remove();
      panel.remove();
    },
  });

  activePanel = { panel, backdrop, layer };

  backdrop.onclick = () => layer.dismiss();
  panel.querySelector('#notif-close').onclick = () => layer.dismiss();
  panel.querySelector('#notif-read-all').onclick = () => markAllObservedRead();
  panel.querySelectorAll('[data-notif-filter]').forEach((btn) => {
    btn.onclick = () => {
      NOTIF.filter = btn.dataset.notifFilter;
      refreshNotifications({ page: 0, filter: NOTIF.filter });
    };
  });

  overflowBtn.onclick = (e) => {
    e.stopPropagation();
    const opening = overflowMenu.hidden;
    overflowMenu.hidden = !opening;
    overflowBtn.setAttribute('aria-expanded', String(opening));
  };
  panel.addEventListener('click', () => closeOverflow());

  panel.querySelector('#notif-clear').onclick = () => {
    closeOverflow();
    clearObservedNotifications();
  };
  panel.querySelector('#notif-permission').onclick = async () => {
    closeOverflow();
    const state = await requestNotificationPermission();
    toast(state === 'granted' ? 'Notifications enabled' : 'Notifications are disabled in your settings',
      state === 'granted' ? 'success' : 'info');
    renderActivePanel();
  };

  renderActivePanel();
  refreshNotifications({ page: 0, filter: NOTIF.filter });
}

export function initNotificationCenter({ navigate } = {}) {
  if (typeof navigate === 'function') navigateHandler = navigate;
  if (initialized) return;
  initialized = true;

  window.addEventListener('app-notification', ({ detail }) => {
    if (!Auth.isLoggedIn() || !detail) return;
    const owner = Auth.getUserId();
    if (NOTIF.owner && NOTIF.owner !== owner) resetState(owner);
    NOTIF.owner = owner;
    NOTIF.announced = true;

    if (isFriendRequestNotification(detail)) {
      NOTIF.friendRequestUnread++;
      renderActivePanel();
      return;
    }

    const id = detail.notificationId;
    if (id != null && /^\d+$/.test(String(id))) {
      const existing = NOTIF.items.find((item) => String(item.id) === String(id));
      const newItem = {
        id: Number(id),
        status: detail.status || 'INFO',
        event: detail.event || detail.type || null,
        message: detail.message || 'Activity update',
        groupId: detail.groupId ?? null,
        payload: JSON.stringify(detail),
        createdAt: detail.createdAt || new Date().toISOString(),
        readAt: null,
      };
      if (!existing) {
        NOTIF.items = mergeItems(NOTIF.items, [newItem]);
        NOTIF.unread++;
        updateNotifBadges();
      }
      renderActivePanel();
      showForegroundToast(newItem);
    } else {
      refreshNotifications({ filter: NOTIF.filter });
    }
  });

  window.addEventListener('varavu-live-update', ({ detail }) => {
    if (!Auth.isLoggedIn()) return;
    if (detail?.entities?.has('notification-inbox') || detail?.resync) {
      refreshNotifications({ page: 0, filter: NOTIF.filter });
    }
  });

  window.addEventListener('offline-notification-change', () => {
    if (Auth.isLoggedIn()) refreshNotifications({ page: 0, filter: NOTIF.filter });
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && Auth.isLoggedIn()) {
      refreshNotifications({ page: 0, filter: NOTIF.filter });
    }
  });

  window.addEventListener('auth-change', () => {
    const owner = Auth.getUserId();
    if (!Auth.isLoggedIn() || !owner) resetState(null);
    else if (NOTIF.owner !== owner) resetState(owner);
  });

  window.addEventListener('auth-expired', () => resetState(null));
}
