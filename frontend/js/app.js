import { closeOverlays, hasOpenOverlay, showOverlay } from './utils/overlays.js';
/* ═══════════════════════════════════════════════════════════════════════════
   app.js — Router + application shell
   ═══════════════════════════════════════════════════════════════════════════ */
import {
  signOut, webLedgerEnabled, webOfflineAvailable, webOfflineConfigured, webOfflineUnlocked, openWebOffline, lockWebOffline, signInWithVault,
  webOfflineShellAvailable, webOfflineUnavailableReason,
  Auth, SseManager, api, toast, ensureSession,
  isNativeMobile, mobileLedgerStatus, discardMobileLedgerChanges, startMobileLedgerSync,
} from './utils/api.js';
import { initLiveSync, getSyncState, onSyncStateChange, retrySync } from './utils/live-sync.js';
import {
  initNotificationCenter, openNotificationsPanel, openNotificationTarget, refreshNotifications,
} from './utils/notifications-center.js';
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

initLiveSync();
initNotificationCenter({ navigate: navigateTo });

function formatSyncTime(ts) {
  if (!ts) return 'Not synced yet';
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

let refreshingSavedViews = 0;
window.addEventListener('view-refresh-status', ({ detail }) => {
  refreshingSavedViews = detail?.pending || 0;
  updateShellSyncButtons(getSyncState());
});

function updateShellSyncButtons(syncState) {
  if (refreshingSavedViews && syncState.status === 'live') {
    syncState = { ...syncState, status: 'syncing', label: 'Syncing' };
  }
  const buttons = [document.getElementById('shell-sync-status'), document.getElementById('mobile-sync-status')];
  for (const btn of buttons) {
    if (!btn) continue;
    btn.dataset.syncStatus = syncState.status;
    btn.setAttribute('aria-label', `Sync status: ${syncState.label}${syncState.pendingCount ? `, ${syncState.pendingCount} pending` : ''}`);
    const label = btn.querySelector('.sync-pill-label');
    if (label) label.textContent = syncState.label;
    const count = btn.querySelector('.sync-pill-pending');
    if (count) {
      count.textContent = syncState.pendingCount > 0 ? String(syncState.pendingCount) : '';
      count.hidden = syncState.pendingCount <= 0;
    }
  }
}

function openSyncStatusDetails(trigger) {
  const st = getSyncState();
  const { overlay, close } = openModal('Sync status', `
    <div class="sync-detail-card">
      <div class="modal-detail-row"><span class="detail-label">Connection</span><span class="detail-value">${esc(st.label)}</span></div>
      <div class="modal-detail-row"><span class="detail-label">Last synced</span><span class="detail-value">${esc(formatSyncTime(st.lastSyncAt))}</span></div>
      <div class="modal-detail-row"><span class="detail-label">Pending changes</span><span class="detail-value">${esc(String(st.pendingCount || 0))}</span></div>
      ${st.lastError ? `<div class="modal-detail-row"><span class="detail-label">Details</span><span class="detail-value">${esc(st.lastError)}</span></div>` : ''}
    </div>
    <div class="modal-actions">
      <button type="button" class="btn btn-secondary" data-modal-cancel>Close</button>
      <button type="button" class="btn btn-primary" id="sync-retry-btn">${icon('refresh', 'sm')} Retry sync</button>
    </div>`, { trigger, variant: 'centered' });
  overlay.querySelector('#sync-retry-btn')?.addEventListener('click', async () => {
    close();
    await retrySync();
  });
}

onSyncStateChange(updateShellSyncButtons);

function viewFromPath() {
  const path = location.pathname.replace(/\/+$/, '') || '/';
  return Object.hasOwn(VIEW_BY_PATH, path) ? VIEW_BY_PATH[path] : 'dashboard';
}

let webVaultConfigured = false;

async function refreshWebVaultStatus() {
  try { webVaultConfigured = webOfflineAvailable() && await webOfflineConfigured(); }
  catch { webVaultConfigured = false; }
}

function offlineForm(root, configured, { modal = false, reset = false, onUnlocked } = {}) {
  root.innerHTML = `
    <form class="web-offline-form">
      <p>${reset ? 'This deletes unsynced edits on this device and downloads your server data again.' : 'Use your account password to access saved data on this device.'}</p>
      <label for="offline-passphrase">Account password</label>
      <input id="offline-passphrase" type="password" required autocomplete="current-password" />
      <button class="btn btn-primary" type="submit">${reset ? 'Reset vault' : configured ? 'Unlock' : 'Enable'}</button>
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
      if (configured && !reset) await openWebOffline(input.value, true);
      else await signInWithVault(Auth.getEmail(), input.value, { reset });
      if (!webOfflineUnlocked()) throw new Error('Offline storage is unavailable. Please try again.');
      webVaultConfigured = true;
      if (reset) downloadOfflineData({ force: true });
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

let sessionUnavailable = false;
window.addEventListener('session-unavailable', () => {
  sessionUnavailable = true;
  toast('Cannot reach Varavu. Retrying automatically…', 'info');
});
window.addEventListener('session-restored', () => {
  sessionUnavailable = false;
  if (document.getElementById('session-retry')) renderShell();
});
window.addEventListener('auth-expired', () => { sessionUnavailable = false; });

function renderShell() {
  const root = document.getElementById('app');

  if (sessionUnavailable && !Auth.isLoggedIn()) {
    root.innerHTML = '<p id="session-retry" role="status">Cannot reach Varavu. Retrying automatically…</p>';
    return;
  }

  if (!Auth.isLoggedIn()) {
    window.dispatchEvent(new Event('view-unmount'));
    closeOverlays();
    SseManager.disconnect();
    if (location.pathname !== '/' || location.search) history.replaceState({}, '', '/');
    root.innerHTML = '<div id="view-root"></div>';
    renderAuth(document.getElementById('view-root'));
    return;
  }

  if (webVaultConfigured && !Auth.getToken() && !webOfflineUnlocked()) {
    window.dispatchEvent(new Event('view-unmount'));
    closeOverlays();
    root.innerHTML = '<div id="view-root"></div>';
    renderAuth(document.getElementById('view-root'), { savedAccount: true });
    if (sessionUnavailable) root.insertAdjacentHTML('afterbegin',
      '<p id="session-retry" role="status">Reconnecting to Varavu… You can unlock saved data offline.</p>');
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
            <img class="logo-mark brand-dark" src="/assets/varavu-mark.png" alt="" width="28" height="28">
            <img class="logo-mark brand-light" src="/assets/varavu-mark-light.png" alt="" width="28" height="28">
            <span class="logo-text"><img class="brand-dark" src="/assets/varavu-wordmark-dark.svg" alt="Varavu"><img class="brand-light" src="/assets/varavu-wordmark-light.svg" alt="Varavu"></span>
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
          <button type="button" class="sync-pill" id="shell-sync-status" data-sync-status="syncing" aria-label="Sync status">
            <span class="sync-pill-dot" aria-hidden="true"></span>
            <span class="sync-pill-label">Syncing</span>
            <span class="sync-pill-pending" hidden></span>
          </button>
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
              ? `<button type="button" class="user-menu-item" role="menuitem" id="user-menu-offline"><span data-offline-action-label>${offlineActionLabel}</span></button><button type="button" class="user-menu-item" data-reset-vault>Reset vault</button>`
              : `<button type="button" class="user-menu-item" role="menuitem" id="user-menu-offline-unavailable" title="${escAttr(webOfflineUnavailableReason())}">Offline storage unavailable</button>`}
            <button type="button" class="user-menu-item" role="menuitem" id="user-menu-signout">${icon('log-out', 'sm')} Sign out</button>
          </div>
        </div>
      </aside>
      <div class="main-content">
        <button type="button" class="sidebar-expand" id="sidebar-expand" aria-label="Expand navigation">${icon('menu')}</button>
        <header class="mobile-header">
          <a class="logo" href="/dashboard" data-view="dashboard" aria-label="Varavu home">
            <img class="logo-mark brand-dark" src="/assets/varavu-mark.png" alt="" width="28" height="28">
            <img class="logo-mark brand-light" src="/assets/varavu-mark-light.png" alt="" width="28" height="28">
            <span class="logo-text"><img class="brand-dark" src="/assets/varavu-wordmark-dark.svg" alt="Varavu"><img class="brand-light" src="/assets/varavu-wordmark-light.svg" alt="Varavu"></span>
          </a>
          <div class="mobile-header-tools">
            <button type="button" class="sync-pill sync-pill--compact" id="mobile-sync-status" data-sync-status="syncing" aria-label="Sync status">
              <span class="sync-pill-dot" aria-hidden="true"></span>
              <span class="sync-pill-label">Syncing</span>
              <span class="sync-pill-pending" hidden></span>
            </button>
            <button type="button" class="mobile-notif" id="mobile-notif" aria-label="Updates">
              ${icon('bell')}<span class="notif-badge" data-notif-badge hidden></span>
            </button>
          </div>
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
            ? `<button type="button" class="more-menu-item" id="more-menu-offline">${icon('download')} <span data-offline-action-label>${offlineActionLabel}</span></button><button type="button" class="more-menu-item" data-reset-vault>Reset vault</button>`
            : `<button type="button" class="more-menu-item" id="more-menu-offline-unavailable">${icon('warning')} Offline storage unavailable</button>`}
        </div>
      </div>
    </div>`;

  wireShell();
  updateShellSyncButtons(getSyncState());
  updateMobileLedgerStatus();
  startMobileLedgerSync();
  updateNavActive(currentView);
  renderView();
  refreshNotifications();
  consumeNativeNotificationTap();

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
  document.getElementById('sidebar-bell')?.addEventListener('click', (e) => openNotificationsPanel({ trigger: e.currentTarget }));
  document.getElementById('mobile-notif')?.addEventListener('click', (e) => openNotificationsPanel({ trigger: e.currentTarget }));
  document.getElementById('shell-sync-status')?.addEventListener('click', (e) => openSyncStatusDetails(e.currentTarget));
  document.getElementById('mobile-sync-status')?.addEventListener('click', (e) => openSyncStatusDetails(e.currentTarget));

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
  document.querySelectorAll('[data-reset-vault]').forEach(button => {
    button.onclick = () => {
      moreLayer?.close();
      resetVault();
    };
  });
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

function resetVault() {
  closeUserMenu();
  if (!Auth.getToken() || navigator.onLine === false) return toast('Sign in online to reset the vault.', 'info');
  const { overlay } = openModal('Reset vault', '<div data-offline-form></div>');
  offlineForm(overlay.querySelector('[data-offline-form]'), true, { modal: true, reset: true });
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
  sessionUnavailable = false;
  await refreshWebVaultStatus();
  currentView = viewFromPath();
  renderShell();
  if (!isNativeMobile()) downloadOfflineData({ force: true });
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
window.addEventListener('web-offline-ready', ({ detail }) => {
  if (!Auth.isLoggedIn() || (detail?.owner && detail.owner !== Auth.getUserId())) return;
  webVaultConfigured = true;
  document.querySelectorAll('[data-offline-action-label]').forEach(label => {
    label.textContent = 'Lock offline storage';
  });
  startMobileLedgerSync();
  downloadOfflineData({ force: true });
  updateMobileLedgerStatus();
});
window.addEventListener('web-offline-storage-error', () => toast('Could not save this view for offline use.', 'error'));
window.addEventListener('web-offline-snapshot', () => toast('Showing a saved offline view.', 'info'));

async function consumeNativeNotificationTap() {
  if (!isNativeMobile() || !Auth.isLoggedIn()) return;
  const plugin = window.Capacitor?.Plugins?.VaravuNotifications;
  if (!plugin) return;
  try {
    if (!window._varavuNativeTapWired && typeof plugin.addListener === 'function') {
      window._varavuNativeTapWired = true;
      plugin.addListener('notificationTap', (payload) => {
        if (!Auth.isLoggedIn()) return;
        openNotificationTarget({
          id: payload?.id ? Number(payload.id) : null,
          event: payload?.category,
          groupId: payload?.groupId,
          expenseId: payload?.expenseId,
          targetRoute: payload?.targetRoute,
        }, { closePanel: true });
      });
    }
    if (typeof plugin.getPendingTap === 'function') {
      const pending = await plugin.getPendingTap();
      if (pending && pending.id && Auth.isLoggedIn()) {
        openNotificationTarget({
          id: Number(pending.id),
          event: pending.category,
          groupId: pending.groupId,
          expenseId: pending.expenseId,
          targetRoute: pending.targetRoute,
        }, { closePanel: true });
      }
    }
  } catch { /* native tap plugin optional */ }
}

document.addEventListener('DOMContentLoaded', async () => {
  applyTheme();
  // The access token is memory-only; restore it from the HttpOnly refresh
  // cookie before rendering so /auth/me and the notification stream work.
  if (isNativeMobile()) {
    document.documentElement.classList.add('native-android');
    if (Auth.hasSession() && Auth.getUserId()) {
      renderShell();
      ensureSession();
    } else {
      // A cold start may have lost the shell metadata but retained the
      // native HttpOnly cookie. Restore the server-verified identity first.
      await ensureSession({ force: true });
      renderShell();
    }
  } else {
    await Promise.all([ensureSession(), refreshWebVaultStatus()]);
    renderShell();
  }
  if (Auth.isLoggedIn() && !VIEW_BY_PATH[location.pathname.replace(/\/+$/, '') || '/']) {
    history.replaceState({ view: 'dashboard' }, '', '/dashboard');
  }
});
