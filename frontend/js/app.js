import { closeOverlays, hasOpenOverlay, showOverlay } from './utils/overlays.js';
/* ═══════════════════════════════════════════════════════════════════════════
   app.js — Router + application shell
   ═══════════════════════════════════════════════════════════════════════════ */
import {
  signOut, webLedgerEnabled, webOfflineAvailable, webOfflineConfigured, webOfflineUnlocked, openWebOffline, lockWebOffline,
  webOfflineShellAvailable, webOfflineUnavailableReason,
  Auth, SseManager, api, toast, requestNotificationPermission, ensureSession,
  isNativeMobile, isFriendRequestNotification, mobileLedgerStatus, discardMobileLedgerChanges, startMobileLedgerSync,
} from './utils/api.js';
import { icon } from './utils/icons.js';
import { downloadOfflineData } from './utils/offline-download.js';
import { renderAuth }          from './views/auth.js';
import {
  esc, escAttr, avatar, applyTheme, getThemePreference, setThemePreference,
  openModal, displayName, confirmModal,
} from './utils/ui.js';
import { openDashboardTransaction, renderDashboard }     from './views/dashboard.js';
import { renderTransactions }  from './views/transactions.js';
import { renderBillScanner }   from './views/bill-scanner.js';
import { renderSplit }         from './views/split.js';
import { renderAnalytics }     from './views/analytics.js';
import { renderProfile }       from './views/profile.js';
import { renderSubscriptions } from './views/subscriptions.js';
import { renderGoals }         from './views/goals.js';

const NAV_ITEMS = [
  { id: 'dashboard',     icon: 'dashboard',     label: 'Home',        path: '/dashboard' },
  { id: 'split',         icon: 'split',         label: 'Shared bills',   path: '/split' },
  { id: 'transactions',  icon: 'transactions',  label: 'Money log',     path: '/transactions' },
  { id: 'bill-scanner',  icon: 'bill-scanner',  label: 'Scan receipt',     path: '/bill-scanner' },
  { id: 'analytics',     icon: 'analytics',     label: 'Spending breakdown',        path: '/analytics' },
  { id: 'subscriptions', icon: 'subscriptions', label: 'Recurring bills',    path: '/subscriptions' },
  { id: 'goals',         icon: 'goals',         label: 'Money plans', path: '/goals' },
  { id: 'profile',       icon: 'profile',       label: 'Profile',          path: '/profile' },
];

const NAV_SECTIONS = [
  { label: 'Everyday', views: ['dashboard', 'split', 'transactions'] },
  { label: 'Tools', views: ['bill-scanner', 'analytics', 'subscriptions', 'goals'] },
  { label: 'Account', views: ['profile'] },
];

const VIEW_BY_PATH = Object.fromEntries(NAV_ITEMS.map(n => [n.path, n.id]));
const PATH_BY_VIEW = Object.fromEntries(NAV_ITEMS.map(n => [n.id, n.path]));

// Views that live behind the bottom bar's "More" sheet.
const MORE_VIEWS = NAV_ITEMS
  .map(n => n.id)
  .filter(id => !['dashboard', 'transactions', 'split'].includes(id));

let currentView = viewFromPath();
let renderedPath = location.pathname + location.search;

/* ── Notification inbox ─────────────────────────────────────────────────── */
const NOTIF = { items: [], unread: 0, announced: false };

async function refreshNotifications() {
  if (!Auth.isLoggedIn()) return;
  const owner = Auth.getUserId();
  try {
    const page = await api.get('/command/notifications', { page: 0, size: 25 });
    if (!Auth.isLoggedIn() || Auth.getUserId() !== owner) return;
    const items = page.items || [];
    NOTIF.items = items.filter(item => !isFriendRequestNotification(item));
    const hiddenUnread = items.filter(item => !item.readAt && isFriendRequestNotification(item)).length;
    NOTIF.unread = Math.max(0, (page.unread ?? 0) - hiddenUnread);
    updateNotifBadges();
    if (!NOTIF.announced && NOTIF.unread > 0) {
      NOTIF.announced = true;
      toast(`${NOTIF.unread} notification${NOTIF.unread === 1 ? '' : 's'} while you were away`,
        'info', { duration: 1000 });
    }
  } catch { /* the inbox is best-effort; never break the shell for it */ }
}

function updateNotifBadges() {
  document.querySelectorAll('[data-notif-badge]').forEach(b => {
    if (NOTIF.unread > 0) {
      b.textContent = NOTIF.unread > 99 ? '99+' : String(NOTIF.unread);
      b.hidden = false;
    } else {
      b.hidden = true;
    }
  });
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

function openNotificationsPanel() {
  const rows = NOTIF.items.map((item, index) => {
    const text = `
      <span class="notif-dot ${item.status === 'ERROR' ? 'is-neg' : item.status === 'SUCCESS' ? 'is-pos' : ''}" aria-hidden="true"></span>
      <span class="notif-body">
        <span class="notif-msg" id="notif-message-${index}">${esc(item.message)}</span>
        <span class="notif-time">${esc(notifTime(item.createdAt))}</span>
      </span>`;
    return `
      <li class="notif-item ${item.readAt ? '' : 'is-unread'}" data-notif-index="${index}">
        ${item.groupId
          ? `<button type="button" class="notif-content" data-notif-open>${text}${icon('chevron-right', 'sm')}</button>`
          : `<div class="notif-content">${text}</div>`}
        ${item.readAt ? '' : `<button type="button" class="btn btn-ghost btn-sm notif-read" data-notif-read aria-describedby="notif-message-${index}">Mark as read</button>`}
      </li>`;
  }).join('');
  const items = [...NOTIF.items];

  const { overlay, close } = openModal('Updates', `
    <div class="notif-toolbar">
      <span class="notif-unread-count meta" aria-live="polite"></span>
      <button type="button" class="btn btn-ghost btn-sm" id="notif-read-all">Mark all as read</button>
      ${items.length ? '<button type="button" class="btn btn-ghost btn-sm" id="notif-clear">Clear all</button>' : ''}
      <button type="button" class="btn btn-ghost btn-sm" id="notif-permission">
        ${icon('bell', 'sm')} Enable ${isNativeMobile() ? 'Android' : 'browser'} notifications
      </button>
    </div>
    ${rows ? `<ul class="notif-list">${rows}</ul>` : '<p class="meta">No updates yet.</p>'}`);
  const readAll = overlay.querySelector('#notif-read-all');
  const unreadCount = overlay.querySelector('.notif-unread-count');

  const syncReadState = () => {
    updateNotifBadges();
    unreadCount.textContent = `${NOTIF.unread} unread`;
    readAll.disabled = NOTIF.unread === 0;
  };

  async function markRead(row, item) {
    if (item.readAt) return;
    const mark = row.querySelector('[data-notif-read]');
    const open = row.querySelector('[data-notif-open]');
    if (!mark || mark.disabled) return;
    mark.disabled = true;
    if (open) open.disabled = true;
    try {
      const result = await api.post(`/command/notifications/${encodeURIComponent(item.id)}/read`, null);
      if (result?.pendingSync && navigator.onLine === false) toast('Read status saved on this device.', 'info');
      const current = NOTIF.items.find(n => n.id === item.id);
      if ((!current || !current.readAt) && !item.readAt) NOTIF.unread = Math.max(0, NOTIF.unread - 1);
      const timestamp = current?.readAt || new Date().toISOString();
      item.readAt = timestamp;
      if (current) current.readAt = timestamp;
      row.classList.remove('is-unread');
      mark.hidden = true;
      syncReadState();
    } catch (err) {
      mark.disabled = false;
      toast(err.message || 'Could not mark the notification as read', 'error');
    } finally {
      if (open) open.disabled = false;
    }
  }

  overlay.querySelectorAll('[data-notif-index]').forEach(row => {
    const item = items[Number(row.dataset.notifIndex)];
    row.querySelector('[data-notif-read]')?.addEventListener('click', () => markRead(row, item));
    row.querySelector('[data-notif-open]')?.addEventListener('click', async () => {
      await markRead(row, item);
      if (!overlay.isConnected) return;
      close();
      window._pfaOpenGroupId = String(item.groupId);
      navigateTo('split');
    });
  });

  readAll.onclick = async () => {
    readAll.disabled = true;
    try {
      await api.post('/command/notifications/read-all', null);
      const timestamp = new Date().toISOString();
      for (const item of [...items, ...NOTIF.items]) item.readAt ||= timestamp;
      NOTIF.unread = 0;
      overlay.querySelectorAll('.notif-item.is-unread').forEach(row => {
        row.classList.remove('is-unread');
        row.querySelector('[data-notif-read]').hidden = true;
      });
    } catch (err) {
      toast(err.message || 'Could not mark all notifications as read', 'error');
    } finally {
      syncReadState();
    }
  };

  overlay.querySelector('#notif-clear')?.addEventListener('click', async () => {
    if (!(await confirmModal('Clear updates',
        'Every notification in your inbox will be removed. This cannot be undone.', 'Clear all'))) return;
    try {
      await api.delete('/command/notifications');
    } catch (err) {
      toast(err.message || 'Could not clear notifications', 'error');
      return;
    }
    NOTIF.items = [];
    NOTIF.unread = 0;
    NOTIF.announced = true;
    updateNotifBadges();
    close();
    openNotificationsPanel();
  });

  overlay.querySelector('#notif-permission').onclick = async () => {
    const state = await requestNotificationPermission();
    toast(state === 'granted' ? 'Notifications enabled' : 'Notifications are disabled in your settings',
      state === 'granted' ? 'success' : 'info');
  };
  syncReadState();
}

// A foreground notification is already shown as a toast. Mark only that
// delivered notification read; background arrivals and older unread items
// remain in the inbox. Use the existing offline-aware read endpoint.
const foregroundReads = new Map();
window.addEventListener('app-notification', async ({ detail }) => {
  if (!Auth.isLoggedIn() || !detail || isFriendRequestNotification(detail)) return;
  NOTIF.announced = true;
  const owner = Auth.getUserId();
  const id = String(detail.notificationId ?? '');
  if (document.visibilityState !== 'visible' || !/^\d+$/.test(id)) {
    await refreshNotifications();
    return;
  }
  const key = owner + ':' + id;
  if (foregroundReads.has(key)) return;
  foregroundReads.set(key, true);
  try {
    await api.post(`/command/notifications/${encodeURIComponent(id)}/read`, null);
  } catch {
    // A failed write must not falsely clear the unread badge.
  } finally {
    foregroundReads.delete(key);
    if (Auth.isLoggedIn() && Auth.getUserId() === owner) await refreshNotifications();
  }
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && Auth.isLoggedIn()) refreshNotifications();
});

function viewFromPath() {
  const path = location.pathname.replace(/\/+$/, '') || '/';
  return Object.hasOwn(VIEW_BY_PATH, path) ? VIEW_BY_PATH[path] : 'dashboard';
}

let webVaultConfigured = false;

async function refreshWebVaultStatus() {
  try { webVaultConfigured = webOfflineAvailable() && await webOfflineConfigured(); }
  catch { webVaultConfigured = false; }
}

function offlineForm(root, configured, { modal = false, onUnlocked } = {}) {
  root.innerHTML = `
    <form class="web-offline-form">
      ${modal ? '' : '<h1>Unlock offline storage</h1>'}
      <p>${configured
        ? 'Enter your offline passphrase to open previously downloaded views.'
        : 'On a private device, choose a separate passphrase. Personal entries, groups, and default analytics download in the background while offline storage is unlocked. The browser may clear stored data.'}</p>
      <label for="offline-passphrase">Offline passphrase</label>
      <input id="offline-passphrase" type="password" required
        autocomplete="${configured ? 'current-password' : 'new-password'}"
        ${configured ? '' : 'minlength="12"'} />
      <button class="btn btn-primary" type="submit">${configured ? 'Unlock' : 'Enable'}</button>
      <p role="alert"></p>
      ${modal ? '' : '<button class="btn btn-ghost" type="button" data-offline-signout>Sign out</button>'}
    </form>`;
  const form = root.querySelector('form');
  form.querySelector('[data-offline-signout]')?.addEventListener('click', async () => {
    if (!(await signOut())) toast('Signed out on this device. Server sign-out could not be confirmed.', 'info');
  });
  form.onsubmit = async (event) => {
    event.preventDefault();
    const button = form.querySelector('button');
    const input = form.querySelector('input');
    button.disabled = true;
    try {
      await openWebOffline(input.value, configured);
      webVaultConfigured = true;
      if (!configured && !webOfflineShellAvailable()) {
        toast('Offline storage is on. This browser cannot install the offline app; saved data and queued changes work while Varavu stays open.', 'info', { duration: 12000 });
      }
      if (onUnlocked) onUnlocked();
      else {
        closeOverlays();
        renderShell();
      }
    } catch (error) {
      form.querySelector('[role="alert"]').textContent = error.message;
    } finally {
      input.value = '';
      button.disabled = false;
    }
  };
}

function renderShell() {
  const root = document.getElementById('app');

  if (!Auth.isLoggedIn()) {
    window.dispatchEvent(new Event('view-unmount'));
    closeOverlays();
    SseManager.disconnect();
    NOTIF.items = [];
    NOTIF.unread = 0;
    NOTIF.announced = false;
    if (location.pathname !== '/' || location.search) history.replaceState({}, '', '/');
    root.innerHTML = '<div id="view-root"></div>';
    renderAuth(document.getElementById('view-root'));
    return;
  }

  if (webVaultConfigured && !Auth.getToken() && !webOfflineUnlocked()) {
    window.dispatchEvent(new Event('view-unmount'));
    closeOverlays();
    offlineForm(root, true);
    return;
  }

  SseManager.connect();
  applyTheme();

  currentView = viewFromPath();

  const email = Auth.getEmail() || 'User';
  let savedName = Auth.getName();
  if (savedName === 'undefined') savedName = '';
  const name = displayName(savedName || email.split('@')[0], 'User');
  const initial = avatar(name, 32);

  // Sidebar collapse is a desktop preference; remembered across reloads.
  let sidebarCollapsed = false;
  try { sidebarCollapsed = localStorage.getItem('pfa_sidebar_collapsed') === '1'; } catch { /* storage unavailable */ }

  const offlineActionLabel = webOfflineUnlocked() ? 'Lock offline storage'
    : webVaultConfigured ? 'Unlock offline storage' : 'Enable offline storage';

  root.innerHTML = `
    <div id="app-shell" class="${sidebarCollapsed ? 'sidebar-collapsed' : ''}">
      <aside class="sidebar" id="sidebar">
        <div class="sidebar-head">
          <a class="logo" href="/dashboard" data-view="dashboard" aria-label="Varavu — home">
            <img class="logo-mark" src="/assets/varavu-mark.png" alt="" width="28" height="28">
            <span class="logo-text">Varavu</span>
          </a>
          <div class="sidebar-head-tools">
            <button type="button" class="sidebar-bell" id="sidebar-bell" aria-label="Updates">
              ${icon('bell', 'sm')}<span class="notif-badge" data-notif-badge hidden></span>
            </button>
            <button type="button" class="sidebar-collapse" id="sidebar-collapse" aria-label="Collapse navigation">${icon('chevron-left', 'sm')}</button>
          </div>
        </div>
        <nav id="sidebar-nav" aria-label="Main navigation">
          ${NAV_SECTIONS.map(section => `
            <div class="sidebar-section" role="group" aria-label="${esc(section.label)}">
              <span class="sidebar-section-label" aria-hidden="true">${esc(section.label)}</span>
              ${section.views.map(id => {
                const n = NAV_ITEMS.find(item => item.id === id);
                return `<a href="${n.path}" data-view="${n.id}" aria-label="${esc(n.label)}">
                  <span class="icon">${icon(n.icon, 'sm')}</span><span class="nav-label">${esc(n.label)}</span>
                </a>`;
              }).join('')}
            </div>`).join('')}
        </nav>
        <div class="sidebar-user-wrap">
          <button type="button" class="sidebar-user" id="sidebar-user" aria-haspopup="menu" aria-expanded="false">
            <span id="shell-avatar">${initial}</span>
            <span class="sidebar-user-info">
              <span class="sidebar-user-name">${esc(name)}</span>
              <span class="sidebar-user-email">${esc(email)}</span>
            </span>
            <span class="sr-only"> — account menu</span>
          </button>
          <div class="user-menu" id="user-menu" role="menu" hidden>
            <a class="user-menu-item" role="menuitem" href="/profile" data-view="profile">${icon('profile', 'sm')} Profile</a>
            <div class="user-menu-theme">
              <span class="user-menu-label">Theme</span>
              <div class="segmented segmented--sm" role="group" aria-label="Theme">
                <button type="button" class="segmented-item" data-theme-pref="system" role="menuitemradio">System</button>
                <button type="button" class="segmented-item" data-theme-pref="dark" role="menuitemradio">Dark</button>
                <button type="button" class="segmented-item" data-theme-pref="light" role="menuitemradio">Light</button>
              </div>
            </div>
            ${isNativeMobile() ? '' : webOfflineAvailable()
              ? `<button type="button" class="user-menu-item" role="menuitem" id="user-menu-offline"><span data-offline-action-label>${offlineActionLabel}</span></button>`
              : `<button type="button" class="user-menu-item" role="menuitem" id="user-menu-offline-unavailable" title="${escAttr(webOfflineUnavailableReason())}">Offline storage unavailable</button>`}
            <button type="button" class="user-menu-item" role="menuitem" id="user-menu-signout">${icon('log-out', 'sm')} Sign out</button>
          </div>
        </div>
      </aside>
      <div class="main-content">
        <button type="button" class="sidebar-expand" id="sidebar-expand" aria-label="Expand navigation">${icon('menu')}</button>
        <header class="mobile-header">
          <a class="logo" href="/dashboard" data-view="dashboard" aria-label="Varavu home">
            <img class="logo-mark" src="/assets/varavu-mark.png" alt="" width="28" height="28">
            <span class="logo-text">Varavu</span>
          </a>
          <button type="button" class="mobile-notif" id="mobile-notif" aria-label="Updates">
            ${icon('bell')}<span class="notif-badge" data-notif-badge hidden></span>
          </button>
        </header>
        ${(isNativeMobile() || webVaultConfigured) ? `<div class="offline-ledger-status" id="mobile-ledger-status" hidden>
          <span role="status" id="mobile-ledger-message"></span>
          <button class="btn btn-ghost btn-sm" type="button" id="mobile-ledger-review" hidden>Review</button>
        </div>` : ''}
        <main id="view-root"></main>
      </div>

      <nav class="bottom-nav" id="bottom-nav" aria-label="Main navigation">
        ${[['dashboard', 'Home'], ['split', 'Shared bills'], ['transactions', 'Money log']].map(([id, label]) => {
          const n = NAV_ITEMS.find(item => item.id === id);
          return `<a href="${n.path}" data-view="${id}" class="bottom-nav-item">
            ${icon(n.icon)}<span>${label}</span>
          </a>`;
        }).join('')}
        <button type="button" id="mobile-more-btn" class="bottom-nav-item" aria-haspopup="dialog" aria-expanded="false" aria-controls="more-menu-sheet">
          ${icon('menu')}<span>More</span>
        </button>
      </nav>

      <!-- Mobile More sheet -->
      <div class="bottom-sheet-overlay" id="more-menu-overlay" aria-hidden="true" hidden></div>
      <div class="bottom-sheet" id="more-menu-sheet" role="dialog" aria-modal="true" aria-label="More destinations" hidden>
        <div class="bottom-sheet-handle" aria-hidden="true"></div>
        <div class="more-menu-list">
          ${NAV_ITEMS.filter(n => MORE_VIEWS.includes(n.id)).map(n => `
            <a href="${n.path}" data-view="${n.id}" class="more-menu-item">${icon(n.icon)} ${esc(n.label)}</a>`).join('')}
          ${isNativeMobile() ? '' : webOfflineAvailable()
            ? `<button type="button" class="more-menu-item" id="more-menu-offline">${icon('download')} <span data-offline-action-label>${offlineActionLabel}</span></button>`
            : `<button type="button" class="more-menu-item" id="more-menu-offline-unavailable">${icon('warning')} Offline storage unavailable</button>`}
        </div>
      </div>
    </div>`;

  wireShell();
  updateMobileLedgerStatus();
  startMobileLedgerSync();
  updateNavActive(currentView);
  renderView();
  refreshNotifications();

  api.get('/auth/me').then(me => {
    Auth.setDefaultCurrency(me.defaultCurrency);
    if (me.profilePicture) {
      const sidebarAvatar = document.getElementById('shell-avatar');
      if (sidebarAvatar) {
        sidebarAvatar.innerHTML = avatar(me.name || name, 32, me.profilePicture);
      }
    }
  }).catch(() => {}).finally(downloadOfflineData);
}

window.addEventListener('online', () => downloadOfflineData({ force: true }));
window.addEventListener('mobile-ledger-change', () => downloadOfflineData());
document.addEventListener('visibilitychange', () => downloadOfflineData());

async function updateMobileLedgerStatus() {
  const banner = document.getElementById('mobile-ledger-status');
  const label = document.getElementById('mobile-ledger-message');
  const review = document.getElementById('mobile-ledger-review');
  if (!banner || !label || !review) return;
  if (!isNativeMobile() && !webLedgerEnabled()) { banner.hidden = true; return; }
  const owner = Auth.getUserId();
  const state = await mobileLedgerStatus().catch(() => null);
  if (!label.isConnected || owner !== Auth.getUserId()) return;
  if (!state) {
    label.textContent = 'Could not open the local transaction database.';
    banner.hidden = false;
    review.hidden = true;
    return;
  }
  const message = state.failure ? 'Change sync needs attention'
    : state.pending ? `${state.pending} pending ${state.pending === 1 ? 'change' : 'changes'}`
    : state.complete === false ? 'Connect to download your ledger for offline editing.' : '';
  if (label.textContent !== message) label.textContent = message;
  banner.hidden = !message;
  review.hidden = !state.failure;
  review.onclick = () => {
    const failure = state.failure;
    const { overlay, close } = openModal('Sync needs attention', `
      ${failure.name ? `<p><strong>${esc(failure.name)}</strong></p>` : ''}
      <p>${esc(failure.message)}</p>
      <details><summary>Review saved drafts</summary><pre>${esc(JSON.stringify(failure.drafts, null, 2))}</pre></details>
      <div class="modal-actions">
        <button class="btn btn-secondary" type="button" data-modal-cancel>Keep changes</button>
        ${failure.ambiguous ? '' : '<button class="btn btn-danger" type="button" data-discard>Discard changes</button>'}
      </div>`);
    const discard = overlay.querySelector('[data-discard]');
    if (!discard) return;
    discard.onclick = async () => {
      if (owner !== Auth.getUserId()) return close();
      discard.disabled = true;
      try {
        await discardMobileLedgerChanges(failure.target, failure.groupId);
        close();
      } catch (error) {
        toast(error.message, 'error');
        discard.disabled = false;
      }
    };
  };
}

window.addEventListener('mobile-ledger-change', updateMobileLedgerStatus);
window.addEventListener('offline-notification-change', refreshNotifications);

function wireShell() {
  document.getElementById('sidebar-bell')?.addEventListener('click', openNotificationsPanel);
  document.getElementById('mobile-notif')?.addEventListener('click', openNotificationsPanel);

  document.querySelectorAll('#sidebar-nav a, .logo[data-view]').forEach(a => {
    a.onclick = (e) => { e.preventDefault(); navigateTo(a.dataset.view); };
  });

  document.querySelectorAll('#bottom-nav .bottom-nav-item[data-view]').forEach(a => {
    a.onclick = (e) => { e.preventDefault(); navigateTo(a.dataset.view); };
  });
  document.querySelectorAll('.more-menu-item[data-view], .user-menu-item[data-view]').forEach(a => {
    a.onclick = (e) => {
      e.preventDefault();
      closeUserMenu();
      navigateTo(a.dataset.view);
    };
  });

  const shell = document.getElementById('app-shell');
  const setSidebarCollapsed = (collapsed) => {
    shell.classList.toggle('sidebar-collapsed', collapsed);
    try { localStorage.setItem('pfa_sidebar_collapsed', collapsed ? '1' : '0'); } catch { /* storage unavailable */ }
  };
  document.getElementById('sidebar-collapse')?.addEventListener('click', () => setSidebarCollapsed(true));
  document.getElementById('sidebar-expand')?.addEventListener('click', () => setSidebarCollapsed(false));

  wireUserMenu();

  const moreOverlay = document.getElementById('more-menu-overlay');
  const moreSheet = document.getElementById('more-menu-sheet');
  const moreBtn = document.getElementById('mobile-more-btn');
  let moreLayer;
  const closeOnResize = () => { if (window.innerWidth > 880) moreLayer?.close(); };
  const openMore = () => {
    moreOverlay.hidden = moreSheet.hidden = false;
    moreOverlay.classList.add('open');
    moreSheet.classList.add('open');
    moreBtn.setAttribute('aria-expanded', 'true');
    moreLayer = showOverlay({
      root: moreSheet, backdrop: moreOverlay, trigger: moreBtn,
      onClose: () => {
        moreOverlay.classList.remove('open');
        moreSheet.classList.remove('open');
        moreOverlay.hidden = moreSheet.hidden = true;
        moreBtn.setAttribute('aria-expanded', 'false');
        window.removeEventListener('resize', closeOnResize);
        moreLayer = null;
      },
    });
    window.addEventListener('resize', closeOnResize);
  };
  moreBtn.onclick = () => { if (moreLayer) moreLayer.dismiss(); else openMore(); };
  moreOverlay.onclick = () => moreLayer?.dismiss();
  document.getElementById('more-menu-offline')?.addEventListener('click', () => {
    moreLayer?.close();
    openOfflineStorageAction();
  });
  document.getElementById('more-menu-offline-unavailable')?.addEventListener('click', () => {
    moreLayer?.close();
    showOfflineStorageUnavailable();
  });
}

function wireUserMenu() {
  const btn = document.getElementById('sidebar-user');
  const menu = document.getElementById('user-menu');
  if (!btn || !menu) return;

  const themeItems = [...menu.querySelectorAll('[data-theme-pref]')];
  const syncTheme = () => {
    const pref = getThemePreference();
    themeItems.forEach(b => {
      const active = b.dataset.themePref === pref;
      b.classList.toggle('is-active', active);
      b.setAttribute('aria-checked', active ? 'true' : 'false');
    });
  };
  themeItems.forEach(b => {
    b.onclick = () => {
      setThemePreference(b.dataset.themePref);
      syncTheme();
    };
  });
  syncTheme();

  btn.onclick = (e) => {
    e.stopPropagation();
    const open = menu.hidden;
    menu.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
    if (open) menu.querySelector('.user-menu-item')?.focus();
  };
  menu.onclick = (e) => e.stopPropagation();
  document.addEventListener('click', () => {
    if (!menu.hidden) { menu.hidden = true; btn.setAttribute('aria-expanded', 'false'); }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !menu.hidden && !hasOpenOverlay()) {
      e.preventDefault();
      menu.hidden = true;
      btn.setAttribute('aria-expanded', 'false');
      btn.focus();
    }
  });

  document.getElementById('user-menu-offline')?.addEventListener('click', () => {
    closeUserMenu();
    openOfflineStorageAction();
  });

  document.getElementById('user-menu-offline-unavailable')?.addEventListener('click', () => {
    closeUserMenu();
    showOfflineStorageUnavailable();
  });

  document.getElementById('user-menu-signout').onclick = async () => {
    closeUserMenu();
    const confirmed = await signOut();
    toast(confirmed ? 'Signed out' : 'Signed out on this device. Server sign-out could not be confirmed.', 'info');
  };
}

function openOfflineStorageAction() {
  if (webOfflineUnlocked()) {
    lockWebOffline();
  } else {
    const { overlay } = openModal(
      webVaultConfigured ? 'Unlock offline storage' : 'Enable offline storage',
      '<div data-offline-form></div>',
    );
    offlineForm(overlay.querySelector('[data-offline-form]'), webVaultConfigured, { modal: true });
    overlay.querySelector('input').focus();
  }
}

function showOfflineStorageUnavailable() {
  toast(webOfflineUnavailableReason(), 'info', { duration: 12000 });
}

function closeUserMenu() {
  const menu = document.getElementById('user-menu');
  const btn = document.getElementById('sidebar-user');
  if (menu) menu.hidden = true;
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

/** Navigate to a top-level view and reflect it in the URL. */
export function navigateTo(view, { replace = false, query = '' } = {}) {
  if (!Object.hasOwn(PATH_BY_VIEW, view)) view = 'dashboard';
  // Router destinations must be known routes, never arbitrary URLs.
  query = typeof query === 'string' && query.startsWith('?') ? query : '';
  if (view === 'bill-scanner' && currentView === view && renderedPath === PATH_BY_VIEW[view] + (query || '')) return;
  const proceed = window.dispatchEvent(new CustomEvent('before-view-change', {
    cancelable: true, detail: { next: view, replace, query },
  }));
  if (!proceed) return;
  currentView = view;

  const path = PATH_BY_VIEW[view] + (query || '');
  if (`${location.pathname}${location.search}` !== path) {
    if (replace) history.replaceState({ view }, '', path);
    else history.pushState({ view }, '', path);
  }

  if (!document.getElementById('app-shell')) { renderShell(); return; }
  updateNavActive(view);
  renderView();
  try { window.scrollTo({ top: 0, behavior: 'instant' }); } catch { /* jsdom has no layout */ }
}

function updateNavActive(view) {
  document.querySelectorAll('#sidebar-nav a').forEach(a => {
    const active = a.dataset.view === view;
    a.classList.toggle('active', active);
    a.setAttribute('aria-current', active ? 'page' : 'false');
  });

  document.querySelectorAll('#bottom-nav .bottom-nav-item[data-view]').forEach(a => {
    const active = a.dataset.view === view;
    a.classList.toggle('active', active);
    if (active) a.setAttribute('aria-current', 'page');
    else a.removeAttribute('aria-current');
  });

  const moreBtn = document.getElementById('mobile-more-btn');
  if (moreBtn) {
    const active = MORE_VIEWS.includes(view);
    moreBtn.classList.toggle('active', active);
  }
  document.querySelectorAll('.more-menu-item[data-view]').forEach(link => {
    if (link.dataset.view === view) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
}

function openAddTransaction() {
  if (currentView === 'dashboard') {
    openDashboardTransaction(() => {
      if (currentView === 'dashboard') renderView();
    });
    return;
  }
  if (currentView !== 'transactions') navigateTo('transactions');
  document.getElementById('t-add')?.click();
}

function renderView() {
  renderedPath = location.pathname + location.search;
  const root = document.getElementById('view-root');
  if (!root) return;
  gPressed = 0;
  closeOverlays();
  window.dispatchEvent(new Event('view-unmount'));
  root.innerHTML = '';

  const views = {
    dashboard:       renderDashboard,
    transactions:    renderTransactions,
    'bill-scanner':  renderBillScanner,
    split:           renderSplit,
    analytics:       renderAnalytics,
    subscriptions:   renderSubscriptions,
    goals:           renderGoals,
    profile:         renderProfile,
  };

  (views[currentView] || renderDashboard)(root);
}

/* ── Keyboard shortcuts ─────────────────────────────────────────────────── */
let gPressed = 0;

window.addEventListener('overlay-change', () => { gPressed = 0; });

function singleKeyShortcutsEnabled() {
  try { return localStorage.getItem('pfa_single_key_shortcuts') !== 'off'; }
  catch { return true; }
}

document.addEventListener('keydown', (e) => {
  const target = e.target instanceof Element ? e.target : null;
  if (!Auth.isLoggedIn() || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented ||
      e.isComposing || e.repeat || hasOpenOverlay() ||
      target?.closest('input, textarea, select, button, a[href], [contenteditable]:not([contenteditable=false]), [role=button], [role=combobox]')) {
    gPressed = 0;
    return;
  }
  if (!singleKeyShortcutsEnabled() && e.key !== 'F1') return;
  const key = e.key;

  if (key === 'n' || key === 'N') {
    e.preventDefault();
    openAddTransaction();
    return;
  }

  if (key === '/') {
    const search = document.getElementById('t-search') || document.querySelector('.page-search input');
    if (search) { e.preventDefault(); search.focus(); }
    return;
  }

  if (key === '?' || key === 'F1') {
    e.preventDefault();
    openShortcutsDialog();
    return;
  }

  if (key === 'g' || key === 'G') { gPressed = Date.now(); return; }
  const activeSequence = gPressed && Date.now() - gPressed < 1500;
  gPressed = 0;
  if (activeSequence) {
    const map = { d: 'dashboard', t: 'transactions', a: 'analytics', s: 'split', b: 'bill-scanner', p: 'profile' };
    const dest = map[key.toLowerCase()];
    if (dest) { e.preventDefault(); gPressed = 0; navigateTo(dest); }
  }
});

function openShortcutsDialog() {
  const rows = [
    ['N', 'Add entry'],
    ['/', 'Focus search'],
    ['G then D', 'Home'],
    ['G then T', 'Money log'],
    ['G then A', 'Spending breakdown'],
    ['G then S', 'Shared bills'],
    ['? or F1', 'Show this dialog'],
  ];
  const { overlay } = openModal('Keyboard shortcuts', `
    <div class="modal-detail-panel">
      ${rows.map(([keys, label]) => `
        <div class="modal-detail-row">
          <span class="detail-label">${esc(label)}</span>
          <span class="detail-value"><kbd class="kbd">${esc(keys)}</kbd></span>
        </div>`).join('')}
    </div>
    <label class="keyboard-preference">
      <input type="checkbox" ${singleKeyShortcutsEnabled() ? 'checked' : ''}> Enable single-key shortcuts
    </label>`);
  overlay.querySelector('.keyboard-preference input').onchange = event => {
    try { localStorage.setItem('pfa_single_key_shortcuts', event.target.checked ? 'on' : 'off'); }
    catch { /* storage unavailable */ }
  };
}

window.navigateTo = navigateTo;
window.openAddTransaction = openAddTransaction;

window.addEventListener('popstate', () => {
  if (!Auth.isLoggedIn()) return;
  const next = viewFromPath();
  const query = location.search;
  const requestedPath = location.pathname + query;
  if (currentView === 'bill-scanner' && requestedPath !== renderedPath) {
    const proceed = window.dispatchEvent(new CustomEvent('before-view-change', {
      cancelable: true, detail: { next, replace: true, query },
    }));
    if (!proceed) {
      // Restore the scanner URL without remounting the edited form. A later
      // explicit discard uses the normal guarded navigation path.
      history.pushState({ view: 'bill-scanner' }, '', '/bill-scanner');
      renderedPath = '/bill-scanner';
      return;
    }
  }
  if (requestedPath === renderedPath && currentView === next) return;
  currentView = next;
  updateNavActive(currentView);
  renderView();
});
window.addEventListener('auth-change', async () => {
  await refreshWebVaultStatus();
  currentView = viewFromPath();
  renderShell();
});
window.addEventListener('auth-expired', () => renderShell());
window.addEventListener('web-offline-unlock-request', event => {
  event.preventDefault();
  const { finish } = event.detail;
  const { overlay, close } = openModal('Unlock offline storage to save',
    '<div data-offline-form></div>');
  overlay.addEventListener('overlay-close', () => finish(false), { once: true });
  offlineForm(overlay.querySelector('[data-offline-form]'), true, {
    modal: true,
    onUnlocked() {
      finish(true);
      close();
      document.querySelectorAll('[data-offline-action-label]').forEach(label => {
        label.textContent = 'Lock offline storage';
      });
      startMobileLedgerSync();
      downloadOfflineData();
      updateMobileLedgerStatus();
    },
  });
  overlay.querySelector('input').focus();
});
window.addEventListener('web-offline-lock', () => renderShell());
window.addEventListener('web-offline-storage-error', () => toast('Could not save this view for offline use.', 'error'));
window.addEventListener('web-offline-snapshot', () => toast('Showing a saved offline view.', 'info'));

document.addEventListener('DOMContentLoaded', async () => {
  applyTheme();
  // The access token is memory-only; restore it from the HttpOnly refresh
  // cookie before rendering so /auth/me and the notification stream work.
  if (isNativeMobile()) {
    renderShell();
    ensureSession();
  } else {
    await Promise.all([ensureSession(), refreshWebVaultStatus()]);
    renderShell();
  }
  if (Auth.isLoggedIn() && !VIEW_BY_PATH[location.pathname.replace(/\/+$/, '') || '/']) {
    history.replaceState({ view: 'dashboard' }, '', '/dashboard');
  }
});
