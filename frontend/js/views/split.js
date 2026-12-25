import { localDate, transactionTime } from '../utils/ledger-time.js';
import { api, Auth, toast, localViewAvailable, beginViewRefresh, readLocalFirst } from '../utils/api.js';
import {
  esc, escAttr, safeImageUrl, emptyState, formatMoney, formatDate, formatServerDateTime, formatCategory, dateTooltip,
  openModal, confirmModal, modalActions, avatar, displayName, chip, displayAmountFor,
  skeletonRows, SPENDING_CATS, CURRENCY_OPTIONS, categoryOptions, currencyOptionHtml, categoryIconHtml,
  pictureLightbox,
} from '../utils/ui.js';
import { icon } from '../utils/icons.js';
import { closeOverlays } from '../utils/overlays.js';
import { renderScrollFooter } from '../utils/scroll.js';
import { groupSpending } from './group-spending.js';
import { openSplitwiseImport } from './splitwise-import.js';

let currentGroupId = null;
const deniedGroups = new Set();
const deniedKey = (owner, groupId) => `${owner}:${groupId}`;
window.addEventListener('auth-change', () => deniedGroups.clear());
window.addEventListener('auth-expired', () => deniedGroups.clear());
let ledgerRefreshTimer;
function scheduleGroupRefresh(groupId, owner, { forceList = false } = {}) {
  clearTimeout(ledgerRefreshTimer);
  ledgerRefreshTimer = setTimeout(() => {
    const stillMounted = document.querySelector('#sp-content') || document.querySelector('#sp-group-menu-btn');
    if (!stillMounted || owner !== Auth.getUserId()) return;
    if (!forceList && currentGroupId && (!groupId || String(groupId) === String(currentGroupId))) {
      loadGroupDetail(currentGroupId, owner, { preserveView: true });
    } else if (!currentGroupId) {
      loadGroups(owner);
    }
  }, 150);
}

window.addEventListener('mobile-ledger-change', ({ detail }) => {
  if (!detail?.entriesChanged || !currentGroupId || !document.querySelector('#sp-content')) return;
  scheduleGroupRefresh(currentGroupId, Auth.getUserId());
});
let splitMode = 'groups';
let groupListRequest = 0;
let groupDetailRequest = 0;
let expensesPage = 0, expensesTotal = 1;
let expensesObserver = null;
let activityObserver = null;
let activityPage = 0, activityTotal = 1;
let activePanel = 'expenses';
let feedFilter = 'all';
let feedSearch = '';
let spendingSelection = {};

/* ── Global notifications ───────────────────────────────────────────────── */
window.addEventListener('group-invite', () => {
  const userId = Auth.getUserId();
  if (userId && !currentGroupId && document.getElementById('sp-content')) loadGroups(userId);
});

window.addEventListener('expense-added', (e) => {
  const userId = Auth.getUserId();
  const data = e.detail || {};
  if (userId && document.getElementById('sp-content')) {
    if (currentGroupId && String(data.groupId) === String(currentGroupId)) {
      loadGroupDetail(currentGroupId, userId, { preserveView: true });
    } else if (!currentGroupId) {
      loadGroups(userId);
    }
  }
});

window.addEventListener('expense-updated', (e) => {
  const userId = Auth.getUserId();
  const data = e.detail || {};
  if (userId && document.getElementById('sp-content')) {
    if (currentGroupId && String(data.groupId) === String(currentGroupId)) {
      loadGroupDetail(currentGroupId, userId, { preserveView: true });
    } else if (!currentGroupId) {
      loadGroups(userId);
    }
  }
});

window.addEventListener('expense-deleted', (e) => {
  const userId = Auth.getUserId();
  const data = e.detail || {};
  if (userId && document.getElementById('sp-content')) {
    if (currentGroupId && String(data.groupId) === String(currentGroupId)) {
      loadGroupDetail(currentGroupId, userId, { preserveView: true });
    } else if (!currentGroupId) {
      loadGroups(userId);
    }
  }
});

window.addEventListener('debt-settled', (e) => {
  const userId = Auth.getUserId();
  const data = e.detail || {};
  if (userId && document.getElementById('sp-content')) {
    if (currentGroupId && String(data.groupId) === String(currentGroupId)) {
      loadGroupDetail(currentGroupId, userId, { preserveView: true });
    } else if (!currentGroupId) {
      loadGroups(userId);
    }
  }
});

window.addEventListener('group-removed', (e) => {
  const userId = Auth.getUserId();
  const data = e.detail || {};
  if (!userId || !document.getElementById('sp-content')) return;
  if (currentGroupId && String(data.groupId) === String(currentGroupId)) {
    deniedGroups.add(deniedKey(userId, currentGroupId));
    currentGroupId = null;
    closeOverlays();
    toast('You no longer have access to this group', 'info');
    loadGroups(userId);
  } else if (!currentGroupId) {
    loadGroups(userId);
  }
});

window.addEventListener('group-admin-changed', (e) => {
  const userId = Auth.getUserId();
  const data = e.detail || {};
  if (userId && currentGroupId && String(data.groupId) === String(currentGroupId) && document.getElementById('sp-content')) {
    loadGroupDetail(currentGroupId, userId, { preserveView: true });
  }
});

window.addEventListener('varavu-live-update', (event) => {
  const detail = event?.detail || {};
  const userId = Auth.getUserId();
  if (!userId || detail.owner !== userId || !document.getElementById('sp-content')) return;
  const entities = detail.entities;
  if (!detail.resync && entities && !['group-expense', 'group-settlement', 'group'].some(name => entities.has(name))) {
    return;
  }

  const revoked = (detail.events || []).find(item =>
    item?.entity === 'group'
    && ['access-revoked', 'remove', 'delete'].includes(item.operation)
    && (!currentGroupId || String(item.groupId || item.entityId) === String(currentGroupId)));
  if (revoked && currentGroupId) {
    deniedGroups.add(deniedKey(userId, currentGroupId));
    currentGroupId = null;
    closeOverlays();
    toast('You no longer have access to this group', 'info');
    loadGroups(userId);
    return;
  }

  if (currentGroupId) {
    if (detail.resync || detail.groupIds?.has(String(currentGroupId))) {
      scheduleGroupRefresh(currentGroupId, userId);
    }
  } else {
    scheduleGroupRefresh(null, userId, { forceList: true });
  }
});

// The offline miss is recoverable, not a permanent missing group. Re-open
// the current view when connectivity returns even before SSE catches up.
window.addEventListener('online', () => {
  if (!document.querySelector('#sp-content')) return;
  const owner = Auth.getUserId();
  if (owner) scheduleGroupRefresh(currentGroupId, owner);
});
window.addEventListener('offline-download-progress', ({ detail }) => {
  if (detail?.owner !== Auth.getUserId() || !document.querySelector('#sp-content #sp-retry')) return;
  scheduleGroupRefresh(currentGroupId, detail.owner);
});

const recoverable = error => error?.transient || error?.code === 'OFFLINE_CACHE_MISS';

// Show only values actually downloaded; don't infer zero balances, empty
// expenses, or membership from missing responses. No edit/settle actions
// are available until the full group data can be read again.
function renderPartialGroup(el, { group, members, pages, balances, currency, retry, back }) {
  const rows = [...new Map(pages.flatMap(page => (page?.content || [])
    .map(expense => [expense.id, expense]))).values()];
  const names = new Map((members || []).map(member => [String(member.userId),
    displayName(member.name || member.username, displayNameFromId(member.userId))]));
  const debts = balances?.simplifiedDebts;
  el.innerHTML = `
    <div class="group-header" data-partial-group>
      <header class="group-header-top"><button type="button" class="btn btn-secondary btn-sm" id="sp-back">All groups</button>
        <h1 class="split-title">${esc(group?.name || 'Shared bills')}</h1></header>
      <p class="meta" role="status">Only some group data is saved on this device. Reconnect to download the rest. Balances may be out of date.</p>
      <button type="button" class="btn btn-primary btn-sm" id="sp-retry">Retry</button>
    </div>
    <section class="balances-block" aria-label="Saved expenses">
      <h2>Saved expenses</h2>
      ${rows.length ? rows.map(expense => `
        <div class="expense-row"><div class="expense-row-main">
          <div class="expense-row-title">${esc(expense.description || (expense.splitType === 'SETTLEMENT' ? 'Settlement' : 'Expense'))}</div>
          <div class="expense-row-meta">${expense.pendingSync ? 'Pending sync' : 'Saved on this device'}</div>
        </div><span class="expense-row-total">${formatMoney(expense.amount, expense.currency || currency)}</span></div>`).join('')
        : '<p class="meta">No expense entries available in this partial download.</p>'}
    </section>
    <section class="balances-block" aria-label="Saved balances">
      <h2>Last saved balances</h2>
      ${Array.isArray(debts) && debts.length ? debts.map(debt => `
        <div class="balance-person-row"><span class="balance-person-name">${esc(debt.fromUserName || names.get(String(debt.fromUserId)) || 'Member')} owes ${esc(debt.toUserName || names.get(String(debt.toUserId)) || 'Member')}</span>
          <span class="balance-person-amount">${formatMoney(debt.amount, currency)}</span></div>`).join('')
        : '<p class="meta">Balances are not confirmed in this partial view.</p>'}
    </section>`;
  el.querySelector('#sp-retry').onclick = retry;
  el.querySelector('#sp-back').onclick = back;
}

export async function renderSplit(container) {
  currentGroupId = null;
  expensesObserver?.disconnect();
  expensesObserver = null;
  activityObserver?.disconnect();
  activityObserver = null;
  const route = new URLSearchParams(location.search);
  splitMode = route.get('list') === 'friends' ? 'friends' : 'groups';
  activePanel = 'expenses';
  const userId = Auth.getUserId();

  container.innerHTML = `
    <div id="sp-list-header"></div>
    <div id="sp-content"></div>`;

  // Ledger links and notifications share the authenticated group detail.
  const linkedGroup = route.get('group');
  if (window._pfaOpenGroupId || /^[1-9]\d*$/.test(linkedGroup || '')) {
    const gid = window._pfaOpenGroupId || linkedGroup;
    delete window._pfaOpenGroupId;
    loadGroupDetail(gid, userId, { panel: route.get('panel') });
    return;
  }

  const pendingScanRaw = localStorage.getItem('pfa_pending_scan');
  if (pendingScanRaw) {
    try {
      const pendingScan = JSON.parse(pendingScanRaw);
      localStorage.removeItem('pfa_pending_scan');
      if (pendingScan.owner === userId && pendingScan.groupId !== 'PERSONAL') {
        window._pfaPendingScan = pendingScan;
        loadGroupDetail(pendingScan.groupId, userId);
        return;
      }
    } catch { /* ignore a broken queued scan */ }
  }

  loadGroups(userId);
}

/* ── Group list ─────────────────────────────────────────────────────────── */
async function loadGroups(userId) {
  const el = document.getElementById('sp-content');
  if (!el) return;
  const requestId = ++groupListRequest;
  const listHeader = document.getElementById('sp-list-header');
  if (listHeader) {
    listHeader.innerHTML = splitListHeader();
    listHeader.hidden = false;
    wireListHeader(userId);
  }
  el.innerHTML = '<div class="spinner-center"><span class="spinner"></span></div>';

  try {
    if (splitMode === 'friends') {
      await readLocalFirst('/query/groups/shared-people', { userId }, people => {
        el.innerHTML = people.length
          ? `<div class="card-grid card-grid-3">${people.map(groupFriendCard).join('')}</div>`
          : emptyState('users', 'No friends yet', 'People you share a group with appear here.');
      }, { current: () => el.isConnected && requestId === groupListRequest && !currentGroupId });
      return;
    }

    await readLocalFirst('/query/groups', { userId }, groups => {
      if (!groups.length) {
        el.innerHTML = emptyState('users', 'No groups yet',
          'Create a group to split bills with the people you share costs with.',
          '<button class="btn btn-primary" id="sp-empty-create">New group</button>');
        document.getElementById('sp-empty-create').onclick = () => createGroupModal(userId);
        return;
      }

      const activeGroups = groups.filter(g => !g.isArchived);
      const archivedGroups = groups.filter(g => g.isArchived);

      const byCurrency = new Map();
      for (const group of groups) {
        if (!group.currency || group.currencyConflict || group.currentUserNetBalance == null) continue;
        const net = Number(group.currentUserNetBalance);
        if (!net) continue;

        const totals = byCurrency.get(group.currency) || { owed: 0, owes: 0 };
        if (net > 0) totals.owed += net;
        else totals.owes -= net;
        byCurrency.set(group.currency, totals);
      }
      let html = [...byCurrency].map(([currency, { owed, owes }]) => {
        const incoming = owed ? `<strong class="is-pos">${formatMoney(owed, currency)}</strong> owed to you` : '';
        const outgoing = owes ? `<strong class="is-neg">${formatMoney(owes, currency)}</strong> owed by you` : '';
        return `<p class="split-summary-line">${esc(currency)} · ${[incoming, outgoing].filter(Boolean).join(' · ')}</p>`;
      }).join('');
      if (groups.some(group => group.currencyConflict)) {
        html += '<p class="split-summary-line">Some group balances need a currency review.</p>';
      } else if (!html && groups.some(group => group.currentUserNetBalance != null)) {
        html = `<p class="split-summary-line">${icon('check-circle', 'sm')} All settled up</p>`;
      }

      if (activeGroups.length) {
        html += `<div class="card-grid card-grid-3">${activeGroups.map(g => groupCard(g, [])).join('')}</div>`;
      } else {
        html += `<p class="meta" style="padding:20px 0">No active groups.</p>`;
      }

      if (archivedGroups.length) {
        html += `
          <div style="margin-top:var(--s6);border-top:1px solid var(--line);padding-top:var(--s4)">
            <button type="button" class="btn btn-ghost btn-sm" id="sp-archived-toggle" aria-expanded="false">
              ${icon('archive', 'sm')} Archived groups (${archivedGroups.length})
            </button>
            <div id="archived-groups-container" hidden style="margin-top:var(--s4)">
              <div class="card-grid card-grid-3">
                ${archivedGroups.map(g => groupCard(g, [])).join('')}
              </div>
            </div>
          </div>`;
      }

      el.innerHTML = html;

      document.getElementById('sp-archived-toggle')?.addEventListener('click', () => {
        const container = document.getElementById('archived-groups-container');
        const open = container.hidden;
        container.hidden = !open;
        document.getElementById('sp-archived-toggle').setAttribute('aria-expanded', String(open));
      });

      wireGroupCardActions(el, userId);
      // Names, balances and actions are useful immediately; avatars are optional.
      const visibleCards = new Map([...el.querySelectorAll('.group-card')]
        .map(card => [card.dataset.id, card]));
      enrichGroupCards(activeGroups.filter(g => g.currentUserStatus !== 'PENDING'),
        el, visibleCards, userId, requestId);
    }, { current: () => el.isConnected && requestId === groupListRequest && !currentGroupId });
  } catch (err) {
    if (el.isConnected && requestId === groupListRequest && !currentGroupId) {
      el.innerHTML = `<p role="alert" style="color:var(--neg)">${esc(err.message)}</p>
        ${recoverable(err) ? '<button type="button" class="btn btn-primary" id="sp-retry">Retry</button>' : ''}`;
      el.querySelector('#sp-retry')?.addEventListener('click', () => loadGroups(userId));
    }
  }
}

async function enrichGroupCards(groups, el, cards, userId, requestId) {
  const current = () => el.isConnected && requestId === groupListRequest
    && !currentGroupId && Auth.getUserId() === userId;
  // A bounded number of bulk calls avoids a request burst on large group lists.
  const chunks = [];
  for (let i = 0; i < groups.length; i += 20) chunks.push(groups.slice(i, i + 20));
  async function work() {
    while (chunks.length && current()) {
      const chunk = chunks.shift();
      try {
        const membersByGroup = await api.get('/query/groups/members', {
          groupIds: chunk.map(g => g.id).join(','),
        });
        if (!current()) return;
        for (const group of chunk) {
          const card = cards.get(String(group.id));
          if (!card?.isConnected) continue;
          const list = (membersByGroup[group.id] || []).filter(m => m.status !== 'PENDING');
          const slot = card.querySelector('[data-members]');
          if (slot) slot.innerHTML = groupMembersHtml(list);
        }
      } catch { /* optional enrichment must not hide usable group cards */ }
    }
  }
  await Promise.all([work(), work()]);
}

function splitListHeader() {
  const friends = splitMode === 'friends';
  return `
    <div class="page-header split-list-header">
      <div class="page-header-text"><h1>${friends ? 'Friends' : 'Shared bills'}</h1></div>
      ${friends ? '' : `<div class="page-header-actions">
        <button class="btn btn-primary" id="sp-create">${icon('plus', 'sm')} New group</button>
      </div>`}
    </div>
    <div class="segmented split-list-switch" role="group" aria-label="Shared bills">
      <button type="button" class="segmented-item${friends ? '' : ' is-active'}" data-split-list="groups" aria-pressed="${!friends}">Groups</button>
      <button type="button" class="segmented-item${friends ? ' is-active' : ''}" data-split-list="friends" aria-pressed="${friends}">Friends</button>
    </div>`;
}

function wireListHeader(userId) {
  const create = document.getElementById('sp-create');
  if (create) create.onclick = () => createGroupModal(userId);
  document.querySelectorAll('[data-split-list]').forEach(button => {
    button.onclick = () => {
      if (splitMode === button.dataset.splitList) return;
      splitMode = button.dataset.splitList;
      if (location.pathname === '/split') {
        history.replaceState(history.state, '', splitMode === 'friends' ? '/split?list=friends' : '/split');
      }
      loadGroups(userId);
      document.querySelector(`[data-split-list="${splitMode}"]`)?.focus({ preventScroll: true });
    };
  });
}

function groupFriendCard(person) {
  const name = displayName(person.name, 'Group member');
  const balances = person.balances;
  const balanceItems = balances?.map(({ amount, currency }) => {
    const owesYou = Number(amount) > 0;
    return `<p class="group-balance ${owesYou ? 'is-pos' : 'is-owe'}">${owesYou ? 'Owes you' : 'You owe'} ${formatMoney(Math.abs(Number(amount)), currency)}</p>`;
  }).join('');
  return `
    <article class="group-card group-friend-card">
      <div class="friend-card-person">
        ${avatar(name, 36)}
        <div class="group-name">${esc(name)}</div>
      </div>
      <p class="group-meta">${esc((person.sharedGroups || []).join(' · '))}</p>
      ${balanceItems || (balances ? '<p class="group-balance is-zero">Settled up</p>' : '')}
    </article>`;
}

function groupMembersHtml(members) {
  const shown = members.slice(0, 4);
  const extra = Math.max(0, members.length - shown.length);
  return shown.length ? `
    <div class="group-members">
      <span class="group-avatar-stack" aria-hidden="true">
        ${shown.map(m => avatar(displayName(m.name || m.userName, 'Member'), 26, m.profilePicture)).join('')}
      </span>
      ${extra ? `<span class="group-members-count">+${extra}</span>` : `<span class="group-members-count">${members.length} member${members.length === 1 ? '' : 's'}</span>`}
    </div>` : '';

}

function groupCard(g, members) {
  const isPending = g.currentUserStatus === 'PENDING';
  const isArchived = g.isArchived;
  const balance = Number(g.currentUserNetBalance) || 0;
  const currency = g.currency || Auth.getDefaultCurrency();

  let balanceHtml = '<div class="group-balance is-zero">Settled up</div>';
  if (g.currencyConflict) balanceHtml = '<div class="group-balance">Currency review needed</div>';
  else if (isPending) balanceHtml = '';
  else if (balance > 0) balanceHtml = `<div class="group-balance is-pos">You get back ${formatMoney(balance, currency)}</div>`;
  else if (balance < 0) balanceHtml = `<div class="group-balance is-owe">You owe ${formatMoney(Math.abs(balance), currency)}</div>`;


  return `
    <article class="group-card" data-id="${g.id}" role="button" tabindex="0"
      ${isPending ? 'aria-label="Invitation to ' + escAttr(g.name) + '"' : ''}
      ${isArchived ? 'style="opacity:.75"' : ''}>
      <div class="group-name">${esc(g.name)}</div>
      <div class="group-meta">${esc(g.description || '')}</div>
      <div data-members>${groupMembersHtml(members)}</div>
      ${balanceHtml}
      ${isPending ? `
        <div class="sp-pending-actions">
          <button class="btn btn-primary btn-sm sp-outside-accept" data-id="${g.id}">Accept</button>
          <button class="btn btn-secondary btn-sm sp-outside-decline" data-id="${g.id}">Decline</button>
        </div>` : ''}
      ${isArchived ? `
        <div class="sp-archived-actions">
          <button class="btn btn-secondary btn-sm sp-outside-unarchive" data-id="${g.id}">${icon('arrow-up', 'sm')} Unarchive</button>
        </div>` : ''}
    </article>`;
}

function wireGroupCardActions(el, userId) {
  el.querySelectorAll('.sp-outside-accept').forEach(btn => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      try {
        await api.post(`/command/groups/${btn.dataset.id}/members/${userId}/accept`);
        toast('Invitation accepted', 'success');
        loadGroups(userId);
      } catch (err) { toast(err.message, 'error'); }
    };
  });

  el.querySelectorAll('.sp-outside-decline').forEach(btn => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      if (!(await confirmModal('Decline invitation', 'Decline this group invitation?', 'Decline'))) return;
      try {
        await api.post(`/command/groups/${btn.dataset.id}/members/${userId}/reject`);
        toast('Invitation declined', 'info');
        loadGroups(userId);
      } catch (err) { toast(err.message, 'error'); }
    };
  });

  el.querySelectorAll('.sp-outside-unarchive').forEach(btn => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      try {
        await api.put(`/command/groups/${btn.dataset.id}/archive`, null, { params: { archive: false } });
        toast('Group unarchived', 'success');
        loadGroups(userId);
      } catch (err) { toast(err.message, 'error'); }
    };
  });

  el.querySelectorAll('.group-card').forEach(card => {
    const open = () => {
      window.scrollTo({ top: 0, behavior: 'instant' });
      if (location.pathname === '/split') {
        const query = new URLSearchParams(location.search);
        query.set('group', card.dataset.id);
        history.pushState(history.state, '', '/split?' + query);
      }
      loadGroupDetail(+card.dataset.id, userId);
    };
    card.onclick = (e) => {
      if (e.target.closest('.sp-pending-actions') || e.target.closest('.sp-archived-actions')) return;
      open();
    };
    card.onkeydown = (e) => {
      if (e.target !== card) return;
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
    };
  });
}

/* ── Group detail ───────────────────────────────────────────────────────── */
async function loadGroupDetail(groupId, userId, opts = {}) {
  const el = document.getElementById('sp-content');
  if (!el) return;
  const online = navigator.onLine !== false;
  const knownDenied = deniedGroups.has(deniedKey(userId, groupId));
  if (knownDenied && !online) {
    el.innerHTML = '<p role="alert">Access to this group is no longer confirmed. Reconnect to check again.</p>';
    return;
  }
  if (online && localViewAvailable() && !knownDenied) {
    // Reproject on writes as well as navigation: pending edits must be
    // visible immediately even if the network says online but is failing.
    const pending = loadGroupDetailPhase(groupId, userId, { ...opts, cacheOnly: true });
    const sequence = groupDetailRequest;
    await pending;
    if (!el.isConnected || sequence !== groupDetailRequest || currentGroupId !== groupId || Auth.getUserId() !== userId) return;
    const painted = !!el.querySelector('.group-header');
    const finish = painted ? beginViewRefresh() : () => {};
    try {
      // Keep the cached screen mounted, including its selected tab, until
      // confirmed data arrives. Access denial still clears it immediately.
      await loadGroupDetailPhase(groupId, userId, { ...opts, preserveView: true, verify: painted, initialRoute: true });
    } finally { finish(); }
    return;
  }
  if (opts.preserveView) el.querySelectorAll('.settle-btn').forEach(button => { button.disabled = true; });
  return loadGroupDetailPhase(groupId, userId, { ...opts, verify: knownDenied || (online && !!opts.preserveView && localViewAvailable()) });
}

async function loadGroupDetailPhase(groupId, userId, opts = {}) {
  expensesObserver?.disconnect();
  expensesObserver = null;
  if (!opts.preserveView) {
    expensesPage = 0;
    activityPage = 0;
    activePanel = ['balances', 'activity', 'spending'].includes(opts.panel) ? opts.panel : 'expenses';
    feedFilter = 'all';
    feedSearch = '';
    spendingSelection = {};
  }
  currentGroupId = groupId;
  const requestId = ++groupDetailRequest;
  const el = document.getElementById('sp-content');
  if (!el) return;
  const isCurrent = () => el.isConnected && requestId === groupDetailRequest && currentGroupId === groupId && Auth.getUserId() === userId;
  const listHeader = document.getElementById('sp-list-header');
  if (listHeader) listHeader.hidden = true;
  if (!opts.preserveView) {
    el.innerHTML = `
      <div class="split-layout">
        <div class="split-main">
          <div class="skeleton skeleton-line" style="width:180px;height:14px"></div>
          <div style="margin-top:var(--s4)">${skeletonRows(5)}</div>
        </div>
        <aside class="split-side" aria-hidden="true">
          <div class="skeleton skeleton-label"></div>
          <div class="skeleton skeleton-value" style="width:160px;margin-bottom:var(--s4)"></div>
          ${skeletonRows(3)}
        </aside>
      </div>`;
  }

  const read = (path, params) => api.get(path, params, opts.cacheOnly ? { cacheOnly: true }
    : opts.verify ? { cacheFallback: false } : {});
  const retry = () => {
    if (isCurrent()) loadGroupDetail(groupId, userId, { preserveView: true });
  };
  const back = () => {
    currentGroupId = null;
    if (new URLSearchParams(location.search).has('group') && typeof window.navigateTo === 'function') {
      window.navigateTo('split', { replace: true, query: '' });
    } else loadGroups(userId);
  };
  try {
    let group;
    let groupDetailMissing = false;
    try {
      group = await read(`/query/groups/${groupId}`);
    } catch (error) {
      if (!recoverable(error) || opts.verify) throw error;
      // A cached list still identifies the group even if the details were
      // interrupted. Never fall back after an authorization failure.
      const groups = await read('/query/groups', { userId });
      group = groups.find(item => String(item.id) === String(groupId));
      if (!group) throw error;
      groupDetailMissing = true;
    }
    if (!isCurrent()) return;
    if (!opts.cacheOnly && opts.verify) deniedGroups.delete(deniedKey(userId, groupId));
    if (group.friend) {
      if (opts.cacheOnly) return;
      currentGroupId = null;
      splitMode = 'friends';
      loadGroups(userId);
      return;
    }
    splitMode = 'groups';
    if (group.currentUserStatus === 'PENDING') {
      if (opts.cacheOnly) return;
      if (groupDetailMissing) renderPartialGroup(el, { group, pages: [], currency: group.currency || Auth.getDefaultCurrency(), retry, back });
      else renderInvitation(el, group, groupId, userId);
      return;
    }

    const activityPromise = read(`/query/groups/${groupId}/activity`, { page: activityPage, size: 8 }).catch(() => null);
    const results = await Promise.allSettled([
      read(`/query/groups/${groupId}/members`),
      read(`/query/groups/${groupId}/balances`),
      ...Array.from({ length: expensesPage + 1 }, (_, page) =>
        read(`/query/groups/${groupId}/expenses`, { page, size: 8 })),
    ]);
    if (!isCurrent()) return;
    // In particular, a 401/403/404 must never be treated as offline data.
    const denied = results.find(result => result.status === 'rejected' && !recoverable(result.reason));
    if (denied) throw denied.reason;
    if (opts.verify) {
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
    }
    const [membersResult, balancesResult, ...pageResults] = results;
    const membersRaw = membersResult.value;
    const balances = balancesResult.value;
    const expensePages = pageResults.filter(result => result.status === 'fulfilled').map(result => result.value);
    if (groupDetailMissing || !Array.isArray(membersRaw) || !balances || pageResults[0].status !== 'fulfilled'
        || pageResults.some(result => result.status === 'rejected')) {
      renderPartialGroup(el, {
        group, members: membersRaw, balances, pages: expensePages, currency: group.currency || Auth.getDefaultCurrency(), retry, back,
      });
      return;
    }

    expensesTotal = expensePages[0].totalPages || 1;
    expensesPage = Math.min(expensesPage, expensesTotal - 1);
    const expenses = [...new Map(expensePages.flatMap(page => (page.content || [])
      .map(expense => [expense.id, expense]))).values()];

    const members = membersRaw.map(m => ({
      ...m,
      role: m.role || (String(m.userId) === String(group.createdBy) ? 'ADMIN' : 'MEMBER'),
      displayName: displayName(m.name || m.username, displayNameFromId(m.userId)),
    }));

    const title = group.name;
    let pendingScan = null;
    if (!opts.cacheOnly && window._pfaPendingScan && window._pfaPendingScan.owner !== userId) {
      delete window._pfaPendingScan;
    }
    if (!opts.cacheOnly && window._pfaPendingScan && String(window._pfaPendingScan.groupId) === String(groupId)) {
      pendingScan = window._pfaPendingScan;
      delete window._pfaPendingScan;
      const eligible = members.filter(m => m.status === 'ACCEPTED');
      try { addExpenseModal(groupId, eligible, userId, pendingScan, group.currency, title); } catch { /* modal can retry */ }
    }

    const me = members.find(m => m.userId === userId);
    if (me && me.status === 'PENDING') {
      renderInvitation(el, group, groupId, userId);
      return;
    }

    const listLabel = 'All groups';
    const eligibleMembers = members.filter(m => m.status === 'ACCEPTED');
    const pendingMembers = members.filter(m => m.status === 'PENDING').length;
    const nameOf = (id) => {
      const m = members.find(x => x.userId === id);
      return m ? m.displayName : displayNameFromId(id);
    };
    const avatarOf = (id) => {
      const m = members.find(x => x.userId === id);
      return m ? m.profilePicture : null;
    };
    /** Small avatar that opens the same picture viewer when clicked. */
    const pictureAvatar = (id, size = 18) => `
      <button type="button" class="avatar-pic-btn" data-picture-src="${escAttr(avatarOf(id) || '')}"
              data-name="${escAttr(nameOf(id))}" aria-label="View ${escAttr(nameOf(id))}'s picture">
        ${avatar(nameOf(id), size, avatarOf(id))}
      </button>`;

    const currency = group.currency || Auth.getDefaultCurrency();
    // `currentUserRole` is derived by the API, but older groups migrated before
    // roles existed can still report MEMBER/null for their creator. Fall back to
    // the membership row and the group's creator so admins always see their tools.
    const iAmAdmin = group.currentUserRole === 'ADMIN'
      || me?.role === 'ADMIN'
      || String(group.createdBy || '') === String(userId);
    const debts = balances?.simplifiedDebts || [];
    const myDebts = debts.filter(d => d.fromUserId === userId || d.toUserId === userId);
    const iOwe = myDebts.filter(d => d.fromUserId === userId).reduce((s, d) => s + Number(d.amount || 0), 0);
    const owedToMe = myDebts.filter(d => d.toUserId === userId).reduce((s, d) => s + Number(d.amount || 0), 0);

    /* ── Side panel: balances first, settled people folded away ─────────── */
    const openBalances = members
      .filter(m => m.userId !== userId && m.status === 'ACCEPTED')
      .map(m => {
        const owesMe = myDebts.find(d => d.fromUserId === m.userId && d.toUserId === userId);
        const iOweThem = myDebts.find(d => d.fromUserId === userId && d.toUserId === m.userId);
        if (owesMe) return { member: m, amount: Number(owesMe.amount) || 0, direction: 'owed' };
        if (iOweThem) return { member: m, amount: Number(iOweThem.amount) || 0, direction: 'owe' };
        return null;
      })
      .filter(Boolean)
      .sort((a, b) => b.amount - a.amount);
    const settledMembers = members
      .filter(m => m.userId !== userId && m.status === 'ACCEPTED')
      .filter(m => !openBalances.some(b => b.member.userId === m.userId));

    const balanceRowHtml = ({ member, amount, direction }) => {
      const owesMe = direction === 'owed';
      return `
        <div class="side-balance-row">
          ${pictureAvatar(member.userId, 30)}
          <span class="side-balance-name">${esc(member.displayName)}</span>
          <span class="side-balance-amount ${owesMe ? 'is-pos' : 'is-owe'}">
            ${formatMoney(amount, currency)}
            ${owesMe ? '' : '<span class="side-balance-hint">you owe</span>'}
          </span>
          <button type="button" class="btn btn-secondary btn-sm settle-btn"
            data-value="${amount}" data-amount="${esc(formatMoney(amount, currency))}" data-from="${owesMe ? member.userId : userId}" data-to="${owesMe ? userId : member.userId}"
            data-from-name="${esc(owesMe ? member.displayName : nameOf(userId))}"
            data-to-name="${esc(owesMe ? nameOf(userId) : member.displayName)}">Settle up</button>
        </div>`;
    };

    const settledRowHtml = (member) => `
      <div class="side-balance-row is-settled">
        ${pictureAvatar(member.userId, 26)}
        <span class="side-balance-name">${esc(member.displayName)}</span>
        <span class="side-balance-settled">Settled up</span>
      </div>`;

    const memberBalances = balances?.memberBalances || [];
    // totalSpent excludes settlement payments; totalPaid includes them (they
    // are needed for the net balance) and would overstate real spending.
    const spentOf = (b) => Number(b.totalSpent != null ? b.totalSpent : b.totalPaid) || 0;
    const spendBy = memberBalances
      .map(b => ({ name: b.userId === userId ? 'You' : nameOf(b.userId), amount: spentOf(b) }))
      .filter(b => b.amount > 0)
      .sort((a, b) => b.amount - a.amount)
      .slice(0, 6);
    const spendByMax = spendBy.length ? spendBy[0].amount : 0;
    const spentTotal = balances?.totalSpend != null
      ? Number(balances.totalSpend)
      : (memberBalances.length
        ? memberBalances.reduce((sum, b) => sum + spentOf(b), 0)
        : null);
    const spendByHtml = spendBy.length > 0 ? `
      <div class="split-spendby">
        <div class="split-spendby-title">Spending by member</div>
        ${spendBy.map(b => `
          <div class="spendby-row">
            <span class="spendby-name">${esc(b.name)}</span>
            <span class="spendby-track"><span class="spendby-fill" style="width:${spendByMax ? Math.max(2, (b.amount / spendByMax) * 100).toFixed(1) : 0}%"></span></span>
            <span class="spendby-amount">${formatMoney(b.amount, currency)}</span>
          </div>`).join('')}
      </div>` : '';

    const sideHero = owedToMe > 0 && iOwe === 0
      ? `<div class="split-side-label">You are owed</div><div class="split-side-amount is-pos">${formatMoney(owedToMe, currency)}</div>`
      : iOwe > 0 && owedToMe === 0
        ? `<div class="split-side-label is-owe">You owe</div><div class="split-side-amount is-owe">${formatMoney(iOwe, currency)}</div>`
        : owedToMe > 0 && iOwe > 0
          ? `<div class="split-side-label">Net balance</div><div class="split-side-amount ${owedToMe - iOwe >= 0 ? 'is-pos' : 'is-owe'}">${formatMoney(owedToMe - iOwe, currency)}</div>`
          : `<div class="split-side-amount is-settled">${icon('check-circle', 'sm')} All settled up</div>`;

    const sidePanel = `
      <aside class="split-side" aria-label="Balances in this group">
        <div class="split-side-hero">${sideHero}</div>
        <div class="side-balance-list">
          ${openBalances.map(balanceRowHtml).join('')}
        </div>
        ${settledMembers.length ? `
          <button type="button" class="sp-settled-toggle" id="sp-settled-toggle" aria-expanded="false">
            ${settledMembers.length} settled up ${icon('chevron-down', 'xs')}
          </button>
          <div class="side-balance-list" id="sp-settled-list" hidden>
            ${settledMembers.map(settledRowHtml).join('')}
          </div>` : ''}
      </aside>`;

    el.innerHTML = `
      <div class="group-header">
        <header class="group-header-top">
          <a href="/split" class="split-crumb-link" id="sp-back" aria-label="${listLabel}">${icon('chevron-left', 'sm')} <span class="split-crumb-label">${listLabel}</span></a>
          <h1 class="split-title">${esc(title)}</h1>
          <div class="overflow-wrap">
            <button class="btn-group-menu" id="sp-group-menu-btn" aria-label="Group options" aria-haspopup="menu" aria-expanded="false">${icon('settings', 'sm')}</button>
            <div id="sp-group-menu" class="overflow-menu" role="menu" hidden>
              ${iAmAdmin && !group.isArchived ? `<button type="button" role="menuitem" id="sp-import-splitwise">${icon('upload', 'sm')} <span>Import Splitwise CSV</span></button>` : ''}
              ${iAmAdmin ? `<button type="button" role="menuitem" id="sp-edit-group">${icon('edit', 'sm')} <span>Edit group</span></button>` : ''}
              <button type="button" role="menuitem" id="sp-archive-group">${icon(group.isArchived ? 'arrow-up' : 'arrow-down', 'sm')} <span>${group.isArchived ? 'Unarchive' : 'Archive'}</span></button>
              <button type="button" role="menuitem" id="sp-leave-group">${icon('log-out', 'sm')} <span>Leave group</span></button>
              ${iAmAdmin ? `<button type="button" role="menuitem" id="sp-delete-group" style="color:var(--neg)">${icon('trash', 'sm')} <span>Delete group</span></button>` : ''}
            </div>
          </div>
        </header>
        <div class="group-summary">
          ${group.description ? `<p class="group-description">${esc(group.description)}</p>` : ''}
          <div class="split-meta-line">
            <button type="button" class="group-compact-members" id="sp-view-members">${icon('users', 'sm')} ${eligibleMembers.length} member${eligibleMembers.length === 1 ? '' : 's'}${pendingMembers ? ` · ${pendingMembers} pending` : ''}</button>
            ${spentTotal != null ? `<span>${formatMoney(spentTotal, currency)} spent in total</span>` : ''}
          </div>
          <div class="group-balance-preview">${sideHero}</div>
          ${expensePages.some(page => page.pendingChanges) ? '<p class="meta" role="status">Balances are last confirmed by the server and exclude pending changes.</p>' : ''}
          <div class="split-header-actions">
            <button type="button" class="btn btn-primary" id="sp-add-expense" ${eligibleMembers.length ? '' : 'disabled'}>${icon('plus', 'sm')} Add expense</button>
            ${iAmAdmin ? `<button type="button" class="btn btn-secondary" id="sp-add-member">${icon('user-plus', 'sm')} Add members</button>` : ''}
          </div>
        </div>
      </div>

      <div class="split-layout">
        <div class="split-main">
          <div class="tabs" role="tablist" aria-label="Group sections">
            <button type="button" class="tab ${activePanel === 'expenses' ? 'is-active' : ''}" role="tab" id="sp-tab-expenses" aria-controls="panel-expenses" data-panel="expenses" aria-selected="${activePanel === 'expenses'}">Expenses</button>
            <button type="button" class="tab ${activePanel === 'balances' ? 'is-active' : ''}" role="tab" id="sp-tab-balances" aria-controls="panel-balances" data-panel="balances" aria-selected="${activePanel === 'balances'}">Balances</button>
            <button type="button" class="tab ${activePanel === 'activity' ? 'is-active' : ''}" role="tab" id="sp-tab-activity" aria-controls="panel-activity" data-panel="activity" aria-selected="${activePanel === 'activity'}">Activity</button>
            <button type="button" class="tab ${activePanel === 'spending' ? 'is-active' : ''}" role="tab" id="sp-tab-spending" aria-controls="panel-spending" data-panel="spending" aria-selected="${activePanel === 'spending'}">Spending</button>
          </div>

          <div class="panel ${activePanel === 'expenses' ? 'is-active' : ''}" id="panel-expenses" aria-labelledby="sp-tab-expenses" role="tabpanel">
            <div class="split-feed-tools">
              <div class="split-filter-chips" role="group" aria-label="Filter the feed">
                ${['all', 'expenses', 'settlements'].map(f => `
                  <button type="button" class="chart-toggle ${feedFilter === f ? 'is-on' : ''}" data-sp-filter="${f}" aria-pressed="${feedFilter === f}">
                    ${f === 'all' ? 'All' : f === 'expenses' ? 'Expenses' : 'Settlements'}
                  </button>`).join('')}
              </div>
              <div class="search-box page-search split-search">
                ${icon('search', 'sm')}
                <input class="form-input" id="sp-feed-search" placeholder="Search expenses…" aria-label="Search expenses" autocomplete="off">
              </div>
            </div>
            <div id="expenses-list" aria-live="polite"></div>
            <div id="expenses-sentinel" class="scroll-sentinel" role="status" aria-live="polite"></div>
          </div>

          <div class="panel ${activePanel === 'balances' ? 'is-active' : ''}" id="panel-balances" aria-labelledby="sp-tab-balances" role="tabpanel">
            <div class="balances-block" style="max-width:none">
              <div class="balances-block-head"><span class="balances-block-title">Who owes who</span></div>
              ${debts.length ? debts.map(s => {
                const from = s.fromUserId === userId ? 'You' : nameOf(s.fromUserId);
                const to = s.toUserId === userId ? 'you' : nameOf(s.toUserId);
                return `
                  <div class="balance-person-row">
                    ${pictureAvatar(s.fromUserId, 28)}
                    <span class="balance-person-name">${esc(from)} ${s.fromUserId === userId ? 'owe' : 'owes'} ${esc(to)}</span>
                    <span class="balance-person-amount ${s.toUserId === userId ? 'is-pos' : 'is-owe'}">${formatMoney(s.amount, currency)}</span>
                    <button class="btn btn-secondary btn-sm settle-btn"
                      data-value="${esc(String(s.amount))}" data-amount="${esc(formatMoney(s.amount, currency))}" data-from="${s.fromUserId}" data-to="${s.toUserId}"
                      data-from-name="${esc(s.fromUserName || nameOf(s.fromUserId))}"
                      data-to-name="${esc(s.toUserName || nameOf(s.toUserId))}">Record payment</button>
                  </div>`;
              }).join('') : `<p class="meta" style="padding:16px 0">${icon('check-circle', 'sm')} All balances are settled.</p>`}
            </div>
          </div>

          <div class="panel ${activePanel === 'activity' ? 'is-active' : ''}" id="panel-activity" aria-labelledby="sp-tab-activity" role="tabpanel">
            <div id="activity-list"></div>
            <div id="activity-sentinel" class="scroll-sentinel" role="status" aria-live="polite"></div>
          </div>

          <div class="panel ${activePanel === 'spending' ? 'is-active' : ''}" id="panel-spending" aria-labelledby="sp-tab-spending" role="tabpanel">
            <div id="sp-spending"></div>
            ${spendByHtml}
            <div class="sp-mobile-summary">
              <div class="split-side-hero">${sideHero}</div>
            </div>
          </div>
        </div>
        ${sidePanel}
      </div>`;

    document.getElementById('sp-back').onclick = (e) => {
      e.preventDefault();
      currentGroupId = null;
      if (new URLSearchParams(location.search).has('group')) {
        const query = splitMode === 'friends' ? '?list=friends' : '';
        window.navigateTo('split', { replace: true, query });
      } else {
        window.scrollTo({ top: 0, behavior: 'instant' });
        loadGroups(userId);
      }
    };
    document.getElementById('sp-view-members')?.addEventListener('click', () => viewMembersModal(members, groupId, userId, group));
    document.getElementById('sp-add-member')?.addEventListener('click', () => addMemberModal(groupId, userId, members));
    const openGroupImport = () => openSplitwiseImport(groupId, eligibleMembers, () => {
      if (isCurrent()) loadGroupDetail(groupId, userId);
    });
    el.querySelector('#sp-import-splitwise')?.addEventListener('click', openGroupImport);

    // Any avatar in the detail view (side panel, who-owes-who, expense meta)
    // opens the same picture viewer as the members list.
    if (!el.dataset.pictureWired) {
      el.dataset.pictureWired = '1';
      el.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-picture-src]');
        if (!btn) return;
        e.stopPropagation();
        pictureLightbox(btn.dataset.pictureSrc || '', btn.dataset.name || 'Member');
      });
    }

    const settledToggle = document.getElementById('sp-settled-toggle');
    if (settledToggle) {
      settledToggle.onclick = () => {
        const list = document.getElementById('sp-settled-list');
        const open = list.hidden;
        list.hidden = !open;
        settledToggle.setAttribute('aria-expanded', String(open));
      };
    }

    const menu = document.getElementById('sp-group-menu');
    const groupMenuBtn = document.getElementById('sp-group-menu-btn');
    groupMenuBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      menu.hidden = !menu.hidden;
      groupMenuBtn.setAttribute('aria-expanded', String(!menu.hidden));
      if (!menu.hidden) menu.querySelector('[role="menuitem"]')?.focus({ preventScroll: true });
    });
    if (menu) document.addEventListener('click', (e) => {
      if (!e.target.closest('#sp-group-menu') && !e.target.closest('#sp-group-menu-btn')) {
        if (!menu.hidden) {
          menu.hidden = true;
          groupMenuBtn.setAttribute('aria-expanded', 'false');
        }
      }
    });

    const loadSpending = groupSpending(el.querySelector('#sp-spending'), group, currency, userId, spendingSelection, { cacheOnly: opts.cacheOnly });
    const tabs = [...el.querySelectorAll('[role=tab]')];
    const setPanel = panel => {
      activePanel = panel;
      const route = new URL(location.href);
      if (route.pathname === '/split' && route.searchParams.has('group')) {
        if (panel === 'expenses') route.searchParams.delete('panel');
        else route.searchParams.set('panel', panel);
        history.replaceState(history.state, '', route.pathname + route.search);
      }
      tabs.forEach(b => {
        const active = b.dataset.panel === panel;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-selected', String(active));
        b.tabIndex = active ? 0 : -1;
        const content = document.getElementById(b.getAttribute('aria-controls'));
        content.hidden = !active;
        content.classList.toggle('is-active', active);
      });
      if (panel === 'spending') loadSpending();
    };
    tabs.forEach((button, index) => {
      button.onclick = () => setPanel(button.dataset.panel);
      button.onkeydown = event => {
        const targets = {
          Home: 0, End: tabs.length - 1,
          ArrowLeft: (index + tabs.length - 1) % tabs.length,
          ArrowRight: (index + 1) % tabs.length,
        };
        if (!Object.hasOwn(targets, event.key)) return;
        event.preventDefault();
        const next = tabs[targets[event.key]];
        setPanel(next.dataset.panel);
        next.focus();
      };
    });
    const requestedPanel = !opts.preserveView ? new URLSearchParams(location.search).get('panel') : null;
    if (['expenses', 'activity', 'spending'].includes(requestedPanel)) activePanel = requestedPanel;
    setPanel(activePanel);

    const targetExpenseId = opts.cacheOnly ? null : window._pfaOpenExpenseId
      || (!opts.preserveView || opts.initialRoute ? new URLSearchParams(location.search).get('expense') : null);
    if (!opts.cacheOnly && window._pfaOpenExpenseId) delete window._pfaOpenExpenseId;
    if (targetExpenseId) {
      let target = expenses.find(item => String(item.id) === String(targetExpenseId));
      if (!target) {
        target = await api.get(`/query/groups/${groupId}/expenses/${targetExpenseId}`, { userId }).catch(() => null);
      }
      if (!isCurrent()) return;
      if (target) {
        openExpenseDetailsModal({ ...target, paidByName: nameOf(target.paidBy) }, groupId, userId, eligibleMembers, iAmAdmin);
      } else {
        setPanel('activity');
        toast('That expense is no longer available — showing group activity', 'info');
      }
    }

    document.getElementById('sp-add-expense').onclick = () => addExpenseModal(groupId, eligibleMembers, userId, null, currency, title);

    const memberCount = Math.max(eligibleMembers.length, 1);
    const shareOf = (e) => {
      // The API now resolves the requesting user's share for every split type.
      if (e.myShare != null) return Number(e.myShare);
      if (e.splitType === 'EQUAL') return Number(e.amount) / memberCount;
      // Older responses may omit myShare; show nothing rather than a guess.
      return null;
    };
    const amInSplit = (e) => e.myShare != null || eligibleMembers.some(m => m.userId === userId);

    let lastExpenses = [];
    const mergeExpenses = (existing, incoming) => {
      const seen = new Set(existing.map(item => String(item.id)));
      return existing.concat(incoming.filter(item => !seen.has(String(item.id))));
    };
    const updateExpensesFooter = (loading = false) => renderScrollFooter(
      document.getElementById('expenses-sentinel'),
      {
        page: expensesPage,
        totalPages: expensesTotal,
        loading,
        loadNext: () => {
          const sentinel = document.getElementById('expenses-sentinel');
          if (opts.cacheOnly || !sentinel || sentinel.dataset.loading === '1' || expensesPage >= expensesTotal - 1) return;
          expensesPage++;
          loadGroupExpenses();
        },
      },
    );
    const startExpensesScroll = () => {
      expensesObserver?.disconnect();
      expensesObserver = null;
      updateExpensesFooter();
      const sentinel = document.getElementById('expenses-sentinel');
      if (opts.cacheOnly || !sentinel || typeof IntersectionObserver !== 'function') return;
      expensesObserver = new IntersectionObserver((entries) => {
        if (!entries.some(entry => entry.isIntersecting)) return;
        if (expensesPage >= expensesTotal - 1) return;
        if (sentinel.dataset.loading === '1') return;
        sentinel.dataset.loading = '1';
        updateExpensesFooter(true);
        expensesPage++;
        loadGroupExpenses().finally(() => { sentinel.dataset.loading = '0'; });
      }, { rootMargin: '400px 0px' });
      expensesObserver.observe(sentinel);
    };

    const renderExpenses = (exps) => {
      lastExpenses = exps || [];
      const list = document.getElementById('expenses-list');
      if (!list) return;

      const matchFilter = (e) => {
        const isSettlement = String(e.splitType).toUpperCase() === 'SETTLEMENT';
        if (feedFilter === 'expenses' && isSettlement) return false;
        if (feedFilter === 'settlements' && !isSettlement) return false;
        const q = feedSearch.trim().toLowerCase();
        if (!q) return true;
        return String(e.description || '').toLowerCase().includes(q);
      };
      const rows = lastExpenses.filter(matchFilter);
      if (!rows.length) {
        list.innerHTML = emptyState('receipt',
          feedSearch ? 'No matching expenses' : 'No expenses yet',
          feedSearch ? 'Try a different search term.' : 'Add the first shared cost for this group.',
          !feedSearch && feedFilter === 'all' && expensesTotal === 1 && !lastExpenses.length && iAmAdmin && !group.isArchived
            ? '<button type="button" class="btn btn-secondary" id="sp-empty-import">Import Splitwise CSV</button>' : '');
        list.querySelector('#sp-empty-import')?.addEventListener('click', openGroupImport);
        startExpensesScroll();
        return;
      }

      // One chronological feed: expenses and settlements interleaved by date.
      const sorted = [...rows].sort((a, b) =>
        new Date(b.expenseDate || b.createdAt || 0) - new Date(a.expenseDate || a.createdAt || 0));
      const groups = new Map();
      for (const e of sorted) {
        const day = e.expenseDate || e.createdAt ? localDate(e.expenseDate || e.createdAt) : 'unknown';
        if (!groups.has(day)) groups.set(day, []);
        groups.get(day).push(e);
      }

      list.innerHTML = [...groups.entries()].map(([day, items]) => `
        <div class="split-day" title="${esc(dateTooltip(day === 'unknown' ? '' : `${day}T00:00:00`))}">${esc(day === 'unknown' ? 'Unknown date' : formatDate(`${day}T00:00:00`))}</div>
        ${items.map(e => expenseRowHtml(e)).join('')}
      `).join('');

      list.querySelectorAll('.expense-row').forEach(row => {
        const open = () => openExpenseDetailsModal(JSON.parse(row.dataset.exp), groupId, userId, eligibleMembers, group.currentUserRole === 'ADMIN');
        row.onclick = (e) => {
          if (e.target.closest('[data-receipt]') || e.target.closest('[data-open-receipt]')
              || e.target.closest('[data-picture-src]')) return;
          open();
        };
        row.onkeydown = (e) => {
          if (e.target.closest('[data-picture-src]')) return;
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
        };
      });
      list.querySelectorAll('[data-receipt]').forEach(btn => {
        btn.onclick = (e) => { e.stopPropagation(); window.openReceiptLightbox(btn.dataset.receipt); };
      });

      startExpensesScroll();
    };

    /** The personal outcome of an expense, or nothing when it cannot be known. */
    const outcomeFor = (e) => {
      if (!amInSplit(e)) return { text: 'not involved', cls: 'is-muted' };
      const share = shareOf(e);
      const iPaid = e.paidBy === userId;
      if (iPaid) {
        if (share == null) return null;
        const lent = Math.max(0, Number(e.amount) - share);
        return { text: `you lent ${formatMoney(lent, e.currency || currency)}`, cls: 'is-pos' };
      }
      if (share == null) return null;
      return { text: `you borrowed ${formatMoney(share, e.currency || currency)}`, cls: 'is-neg' };
    };

    function expenseRowHtml(e) {
      const isSettlement = String(e.splitType).toUpperCase() === 'SETTLEMENT';
      const shown = displayAmountFor(e, Auth.getDefaultCurrency());
      if (isSettlement) {
        return `
          <div class="expense-row payment-row" data-exp='${escAttr(JSON.stringify({ ...e, paidByName: nameOf(e.paidBy) }))}' role="button" tabindex="0">
            <span class="row-icon">${icon('arrow-right', 'sm')}</span>
            <div class="expense-row-main">
              <div class="expense-row-title expense-paidby">${pictureAvatar(e.paidBy, 16)}<span>${esc(settlementRowTitle(e, userId, nameOf))}</span></div>
            </div>
            <div class="expense-row-amount">
              <span class="expense-row-total">${formatMoney(shown.amount, shown.currency)}</span>
              <span class="payment-tag">Settlement</span>
            </div>
          </div>`;
      }
      const outcome = outcomeFor(e);
      const category = e.expenseCategory || 'OTHERS';
      const mine = e.paidBy === userId ? 'You paid' : `${nameOf(e.paidBy)} paid`;
      // A badge, not inline text with a separator that can orphan on wrapping.
      const metaSecondary = shown.secondary
        ? `<span class="expense-meta-badge">${esc(shown.secondary)}</span>`
        : '';
      return `
        <div class="expense-row" data-exp='${escAttr(JSON.stringify({ ...e, paidByName: nameOf(e.paidBy) }))}' role="button" tabindex="0">
          ${categoryIconHtml(category)}
          <div class="expense-row-main">
            <div class="expense-row-title">${esc(e.description || 'Expense')}</div>
            <div class="expense-row-meta">
              <span class="expense-paidby">${pictureAvatar(e.paidBy, 16)}<span>${esc(mine)}</span></span>
              <span class="expense-row-cat">${esc(formatCategory(category))}</span>
              ${chip(splitTypeLabel(e.splitType), 'neutral')}
              ${metaSecondary}
              ${e.pendingSync ? '<span class="expense-meta-badge">Pending sync</span>' : ''}
              ${e.receiptUrl ? `<button type="button" class="attach-btn" data-receipt="${escAttr(e.receiptUrl)}" aria-label="Receipt attached" title="Receipt attached">${icon('paperclip', 'xs')}</button>` : ''}
            </div>
          </div>
          <div class="expense-row-amount">
            <span class="expense-row-total">${formatMoney(shown.amount, shown.currency)}</span>
            ${outcome ? `<span class="expense-row-share ${outcome.cls}">${esc(outcome.text)}</span>` : ''}
          </div>
        </div>`;
    }

    document.querySelectorAll('[data-sp-filter]').forEach(btn => {
      btn.onclick = () => {
        feedFilter = btn.dataset.spFilter;
        document.querySelectorAll('[data-sp-filter]').forEach(b => {
          const on = b === btn;
          b.classList.toggle('is-on', on);
          b.setAttribute('aria-pressed', String(on));
        });
        renderExpenses(lastExpenses);
      };
    });
    const feedSearchInput = document.getElementById('sp-feed-search');
    if (feedSearchInput) {
      feedSearchInput.value = feedSearch;
      feedSearchInput.addEventListener('input', (e) => {
        feedSearch = e.target.value;
        renderExpenses(lastExpenses);
      });
    }

    const loadGroupExpenses = async () => {
      try {
        const res = await api.get(`/query/groups/${groupId}/expenses`, { page: expensesPage, size: 8 });
        if (!isCurrent()) return;
        expensesTotal = res.totalPages || 1;
        const incoming = res.content || [];
        renderExpenses(expensesPage === 0 ? incoming : mergeExpenses(lastExpenses, incoming));
      } catch (err) {
        if (isCurrent()) {
          expensesPage = Math.max(0, expensesPage - 1);
          expensesObserver?.disconnect();
          expensesObserver = null;
          toast(err.message, 'error');
          updateExpensesFooter();
        }
      }
    };

    let lastActivity = [];
    const updateActivityFooter = (loading = false) => renderScrollFooter(
      document.getElementById('activity-sentinel'),
      {
        page: activityPage,
        totalPages: activityTotal,
        loading,
        loadNext: () => {
          const sentinel = document.getElementById('activity-sentinel');
          if (opts.cacheOnly || !sentinel || sentinel.dataset.loading === '1' || activityPage >= activityTotal - 1) return;
          activityPage++;
          loadGroupActivity();
        },
      },
    );
    const startActivityScroll = () => {
      activityObserver?.disconnect();
      activityObserver = null;
      updateActivityFooter();
      const sentinel = document.getElementById('activity-sentinel');
      if (opts.cacheOnly || !sentinel || typeof IntersectionObserver !== 'function') return;
      activityObserver = new IntersectionObserver((entries) => {
        if (!entries.some(entry => entry.isIntersecting)) return;
        if (activityPage >= activityTotal - 1) return;
        if (sentinel.dataset.loading === '1') return;
        sentinel.dataset.loading = '1';
        updateActivityFooter(true);
        activityPage++;
        loadGroupActivity().finally(() => { sentinel.dataset.loading = '0'; });
      }, { rootMargin: '400px 0px' });
      activityObserver.observe(sentinel);
    };

    const renderActivity = (actList) => {
      lastActivity = actList || [];
      const container = document.getElementById('activity-list');
      if (!container) return;
      container.innerHTML = actList?.length ? actList.map(a => `
        <div class="activity-item">
          <div class="activity-message">
            <span>${esc(a.message)}</span>
            ${a.activityType === 'SETTLEMENT_RECORDED' ? `<button class="btn btn-danger btn-sm revert-btn" data-id="${a.referenceId}">Revert</button>` : ''}
          </div>
          <div class="activity-meta">${esc(formatServerDateTime(a.createdAt))} · ${esc(activityTypeLabel(a.activityType))}</div>
        </div>`).join('') : '<p class="meta" style="padding:20px 0;text-align:center">No activity yet.</p>';

      container.querySelectorAll('.revert-btn').forEach(btn => {
        btn.addEventListener('click', async (e) => {
          const expenseId = e.currentTarget.dataset.id;
          const settlement = (expenses?.content || []).find(item => String(item.id) === String(expenseId));
          if (await confirmModal('Revert settlement', 'The balances will go back to what they were before this payment.', 'Revert')) {
            try {
              const result = await api.delete(`/command/groups/${groupId}/expenses/${expenseId}`, { userId }, settlement);
              toast(result?.pendingSync ? 'Reversal pending sync' : 'Settlement reverted', 'success');
              loadGroupDetail(groupId, userId, { preserveView: true });
            } catch (err) { toast(err.message, 'error'); }
          }
        });
      });
      startActivityScroll();
    };

    const loadGroupActivity = async () => {
      try {
        const res = await api.get(`/query/groups/${groupId}/activity`, { page: activityPage, size: 8 });
        activityTotal = res.totalPages || 1;
        const incoming = res.content || [];
        renderActivity(activityPage === 0 ? incoming : mergeExpenses(lastActivity, incoming));
      } catch (err) {
        if (!isCurrent()) return;
        activityPage = Math.max(0, activityPage - 1);
        activityObserver?.disconnect();
        activityObserver = null;
        toast(err.message, 'error');
        updateActivityFooter();
      }
    };

    renderExpenses(expenses);

    activityPromise.then(result => {
      if (!isCurrent()) return;
      if (!result) {
        el.querySelector('#activity-list').innerHTML = '<p class="meta" role="status">Could not load activity.</p>';
        return;
      }
      activityTotal = result.totalPages || 1;
      renderActivity(result.content || []);
    });

    wireGroupMenu(group, groupId, userId);
    wireSettlementButtons(groupId, userId, currency);
    if (opts.cacheOnly || navigator.onLine === false || expensePages.some(page => page.pendingChanges || page.reconciliationPending)) {
      el.querySelectorAll('.settle-btn').forEach(button => { button.disabled = true; });
      if (opts.cacheOnly) el.querySelector('.group-summary')?.insertAdjacentHTML('beforeend',
        '<p class="meta" role="status">Saved balances · updating…</p>');
    }
  } catch (err) {
    if (!isCurrent() || Auth.getUserId() !== userId) return;
    if (opts.cacheOnly) return;
    if (!recoverable(err) && [401, 403, 404, 410].includes(err.status)) {
      deniedGroups.add(deniedKey(userId, groupId));
      if (opts.verify) closeOverlays();
    }
    // A failed refresh after a successful write must not destroy the group
    // screen or imply that the save failed. Never retain it after access denial.
    const transient = recoverable(err);
    if (transient && opts.preserveView && el.querySelector('.group-header')) {
      el.querySelector('.group-refresh-warning')?.remove();
      const warning = document.createElement('div');
      warning.className = 'group-refresh-warning';
      warning.setAttribute('role', 'status');
      const message = document.createElement('p');
      message.textContent = 'Could not refresh the group. Displayed expenses and balances may be out of date.';
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-secondary btn-sm';
      button.textContent = 'Retry refresh';
      button.onclick = retry;
      warning.append(message, button);
      el.querySelector('.group-header').append(warning);
      // Do not allow settlement using potentially outdated balances.
      el.querySelectorAll('.settle-btn').forEach(button => { button.disabled = true; });
      return;
    }
    el.innerHTML = `
      <p role="alert">${esc(err.message)}</p>
      ${transient ? '<button type="button" class="btn btn-primary" id="sp-retry">Retry</button> ' : ''}
      <button type="button" class="btn btn-secondary" id="sp-back">${splitMode === 'friends' ? 'All friends' : 'All groups'}</button>`;
    el.querySelector('#sp-retry')?.addEventListener('click', retry);
    el.querySelector('#sp-back').onclick = back;
  }
}

function displayNameFromId(id) {
  return id ? `Member ${String(id).slice(0, 4)}` : 'Member';
}

/**
 * A settlement row reads as a sentence about people. The API resolves the
 * counterparty; the description is only a fallback for older responses.
 */
function settlementRowTitle(e, userId, nameOf) {
  if (e.settlementToName) {
    const to = displayName(e.settlementToName);
    return e.paidBy === userId ? `You paid ${to}` : `${nameOf(e.paidBy)} paid ${to}`;
  }
  const desc = String(e.description || '');
  const m = /payment from\s+(.+?)\s+to\s+(.+)$/i.exec(desc);
  if (m) {
    const from = displayName(m[1]);
    const to = displayName(m[2]);
    if (e.paidBy === userId) return `You paid ${to}`;
    return `${from} paid ${to}`;
  }
  if (e.paidBy === userId) return 'You recorded a payment';
  return `${nameOf(e.paidBy)} recorded a payment`;
}

function renderInvitation(el, group, groupId, userId) {
  el.innerHTML = `
    <a href="/split" class="split-crumb-link" id="sp-back">${icon('chevron-left', 'sm')} All groups</a>
    <div class="card" style="max-width:560px;text-align:center;padding:var(--s7)">
      <h2 style="margin-bottom:6px">You've been invited</h2>
      <p class="meta" style="margin-bottom:var(--s5)">Join <strong style="color:var(--text)">${esc(group.name)}</strong> to split expenses with this group.</p>
      <div style="display:flex;justify-content:center;gap:12px">
        <button class="btn btn-secondary" id="sp-decline-invite">Decline</button>
        <button class="btn btn-primary" id="sp-accept-invite">Accept invitation</button>
      </div>
    </div>`;

  el.querySelector('#sp-back').onclick = (e) => {
    e.preventDefault();
    currentGroupId = null;
    loadGroups(userId);
  };
  document.getElementById('sp-accept-invite').onclick = async () => {
    try {
      await api.post(`/command/groups/${groupId}/members/${userId}/accept`);
      toast('Invitation accepted', 'success');
      loadGroupDetail(groupId, userId);
    } catch (e) { toast(e.message, 'error'); }
  };
  document.getElementById('sp-decline-invite').onclick = async () => {
    if (!(await confirmModal('Decline invitation', 'Decline this group invitation?', 'Decline'))) return;
    try {
      await api.post(`/command/groups/${groupId}/members/${userId}/reject`);
      toast('Invitation declined', 'info');
      currentGroupId = null;
      loadGroups(userId);
    } catch (e) { toast(e.message, 'error'); }
  };
}

async function recordSettlement(groupId, userId, btn, currency) {
  const { from, to, fromName, toName, amount, value } = btn.dataset;
  if (!(await confirmModal('Record payment',
    `Did ${fromName} pay ${amount} to ${toName}? Balances update immediately.`, 'Record payment'))) return;
  try {
    if (navigator.onLine === false) throw new Error('Reconnect to confirm the latest balances before recording a payment.');
    const latest = await api.get(`/query/groups/${groupId}/balances`, { consistency: 'primary' }, { cacheFallback: false });
    if (Auth.getUserId() !== userId || String(currentGroupId) !== String(groupId)) return;
    const debt = latest?.simplifiedDebts?.find(item => String(item.fromUserId) === from && String(item.toUserId) === to);
    if (!debt || Number(debt.amount) !== Number(value)) {
      throw new Error('The balance changed. Review the refreshed amount before recording payment.');
    }
    const result = await api.post(`/command/groups/${groupId}/settle-plan`, {
      currency, all: false, payments: [{ fromUserId: from, toUserId: to, amount: value }],
    }, { headers: { 'X-Idempotency-Key': crypto.randomUUID() } });
    if (!Array.isArray(result?.settlementIds) || result.settlementIds.length !== 1 || result.settlementIds[0] == null) {
      throw new Error('Could not confirm the payment. Check the refreshed balances.');
    }
    const peer = from === userId ? toName : fromName;
    toast(`Settled with ${displayName(peer)}`, 'success');
  } catch (e) {
    toast(e.message, 'error');
  }
  await loadGroupDetail(groupId, userId, { preserveView: true });
}

function wireSettlementButtons(groupId, userId, currency) {
  document.querySelectorAll('.settle-btn').forEach(btn => {
    if (btn.dataset.wired) return;
    btn.dataset.wired = '1';
    btn.addEventListener('click', () => recordSettlement(groupId, userId, btn, currency));
  });
}

function wireGroupMenu(group, groupId, userId) {
  const hide = () => { const m = document.getElementById('sp-group-menu'); if (m) m.hidden = true; };

  document.getElementById('sp-edit-group')?.addEventListener('click', () => {
    hide(); editGroupModal(group, userId);
  });

  document.getElementById('sp-archive-group')?.addEventListener('click', async () => {
    hide();
    if (!(await confirmModal(`${group.isArchived ? 'Unarchive' : 'Archive'} group`,
      group.isArchived ? 'This group will return to your active list.' : 'This group will move to your archived list.',
      group.isArchived ? 'Unarchive' : 'Archive'))) return;
    try {
      await api.put(`/command/groups/${groupId}/archive`, null, { params: { archive: !group.isArchived } });
      toast(group.isArchived ? 'Group unarchived' : 'Group archived', 'success');
      document.getElementById('sp-back').click();
    } catch (err) { toast(err.message, 'error'); }
  });

  document.getElementById('sp-leave-group')?.addEventListener('click', async () => {
    hide();
    if (!(await confirmModal('Leave group', 'You will stop seeing this group and its expenses.', 'Leave group'))) return;
    try {
      await api.delete(`/command/groups/${groupId}/members/${userId}`);
      toast('Left group', 'info');
      document.getElementById('sp-back').click();
    } catch (err) { toast(err.message, 'error'); }
  });

  document.getElementById('sp-delete-group')?.addEventListener('click', async () => {
    hide();
    if (!(await confirmModal('Delete group', 'This permanently deletes the group. Every expense must be settled first.', 'Delete group'))) return;
    try {
      await api.delete(`/command/groups/${groupId}`, { userId });
      toast('Group deleted', 'success');
      document.getElementById('sp-back').click();
    } catch (err) { toast(err.message, 'error'); }
  });
}

/* ── Expense details ────────────────────────────────────────────────────── */
function openExpenseDetailsModal(e, groupId, userId, members, isAdmin) {
  const canChangeExpense = isAdmin || e.createdBy === userId || e.paidBy === userId;
  const { close } = openModal(e.description || 'Expense', `
    <div class="modal-amount-hero">
      <div class="amount-value">${formatMoney(e.amount, e.currency || Auth.getDefaultCurrency())}</div>
      <div class="amount-name">${esc(e.description || 'Expense')}</div>
      <div class="amount-date">Paid by ${esc(displayName(e.paidByName || e.paidBy))}</div>
    </div>

    <div class="modal-detail-panel">
      <div class="modal-detail-row"><span class="detail-label">Split</span><span class="detail-value">${esc(splitTypeLabel(e.splitType))}</span></div>
      <div class="modal-detail-row"><span class="detail-label">Category</span><span class="detail-value">${esc(formatCategory(e.expenseCategory || 'OTHERS'))}</span></div>
      ${e.expenseDate || e.createdAt ? `<div class="modal-detail-row"><span class="detail-label">Date and time</span><span class="detail-value">${esc(formatServerDateTime(e.expenseDate || e.createdAt))}</span></div>` : ''}
      ${e.receiptUrl ? `
        <div class="modal-detail-row detail-block">
          <span class="detail-label">Receipt</span>
          <div style="margin-top:6px">
            ${e.receiptUrl.toLowerCase().endsWith('.pdf')
              ? `<button type="button" class="btn btn-secondary" data-open-receipt="${escAttr(e.receiptUrl)}">${icon('document', 'sm')} Open PDF receipt</button>`
              : `<button type="button" style="padding:0;border:0;background:none" data-open-receipt="${escAttr(e.receiptUrl)}"><img src="${escAttr(safeImageUrl(e.receiptUrl))}" alt="Receipt" style="max-width:100%;max-height:180px;border-radius:8px;border:1px solid var(--line);display:block"></button>`}
          </div>
        </div>` : ''}
    </div>

    ${canChangeExpense ? `<div style="display:flex;gap:10px;margin-top:var(--s4)">
      ${e.splitType === 'SETTLEMENT' ? '' : `<button class="btn btn-secondary" id="m-edit-exp-btn" style="flex:1">${icon('edit', 'sm')} Edit</button>`}
      <button class="btn btn-danger" id="m-del-exp-btn" style="flex:1">${icon('trash', 'sm')} Delete</button>
    </div>` : ''}
  `);

  document.getElementById('m-edit-exp-btn')?.addEventListener('click', async () => {
    close();
    let eligible = members.filter(m => m.status === 'ACCEPTED');
    if (!eligible.length) {
      try {
        const raw = await api.get(`/query/groups/${groupId}/members`);
        eligible = raw.filter(m => m.status === 'ACCEPTED');
      } catch {
        toast('Could not load group members', 'error');
        return;
      }
    }
    setTimeout(() => addExpenseModal(groupId, eligible, userId, e, e.currency), 50);
  });

  document.getElementById('m-del-exp-btn')?.addEventListener('click', async () => {
    if (!(await confirmModal('Delete expense', 'This shared expense will be removed for everyone in the group.', 'Delete'))) return;
    try {
      const result = await api.delete(`/command/groups/${groupId}/expenses/${e.id}`, { userId }, e);
      toast(result?.pendingSync ? 'Deletion pending sync' : 'Expense deleted', 'success');
      close();
      loadGroupDetail(groupId, userId, { preserveView: true });
    } catch (err) { toast(err.message, 'error'); }
  });
}

/* ── Members ────────────────────────────────────────────────────────────── */
function viewMembersModal(members, groupId, userId, group) {
  const selfRole = members.find(m => m.userId === userId)?.role;
  const iAmAdmin = group?.currentUserRole === 'ADMIN'
    || selfRole === 'ADMIN'
    || String(group?.createdBy || '') === String(userId);
  openModal('Group members', `
    <div style="margin-bottom:var(--s4);max-height:400px;overflow-y:auto">
      ${members.map(m => {
        const isSelf = m.userId === userId;
        const isAdmin = m.role === 'ADMIN' || String(m.userId) === String(group?.createdBy || '');
        return `
        <div class="member-row">
          <div class="member-main">
            <button type="button" class="member-avatar-btn" data-picture="${m.userId}"
                    aria-label="View ${escAttr(m.displayName || m.name)}'s picture">
              ${avatar(m.displayName || m.name, 44, m.profilePicture)}
            </button>
            <div class="member-identity">
              <button type="button" class="member-name member-profile-btn" data-picture="${m.userId}"
                      aria-label="View ${escAttr(m.displayName || m.name)}'s picture">
                <span>${esc(m.displayName || displayName(m.name))}${isSelf ? ' (you)' : ''}</span>
              </button>
              ${m.email ? `<span class="member-email">${esc(m.email)}</span>` : ''}
            </div>
          </div>
          <span class="member-tags">
            ${isAdmin ? chip('Admin', 'brand') : (m.status === 'PENDING' ? '' : chip('Member', 'neutral'))}
            ${m.status === 'PENDING' ? chip('Pending', 'warn') : ''}
          </span>
          ${iAmAdmin && !isSelf ? `
            <span class="member-actions">
              ${m.status === 'ACCEPTED' ? `
                <button type="button" class="btn-icon" data-admin-toggle="${m.userId}" data-admin="${isAdmin ? 'false' : 'true'}"
                        title="${isAdmin ? 'Remove admin' : 'Make admin'}" aria-label="${isAdmin ? 'Remove admin' : 'Make admin'}">
                  ${icon(isAdmin ? 'user-x' : 'user-check', 'sm')}
                </button>` : ''}
              <button type="button" class="btn-icon" data-remove-member="${m.userId}"
                      data-name="${esc(m.displayName || m.name)}"
                      data-pending="${m.status === 'PENDING' ? '1' : ''}"
                      title="${m.status === 'PENDING' ? 'Cancel invitation' : 'Remove from group'}"
                      aria-label="${m.status === 'PENDING' ? 'Cancel invitation' : 'Remove from group'}">
                ${icon('trash', 'sm')}
              </button>
            </span>` : ''}
        </div>`;
      }).join('')}
    </div>
    ${iAmAdmin ? `<button class="btn btn-secondary" style="width:100%" id="vm-add-member">${icon('user-plus', 'sm')} Add members</button>` : ''}
  `);

  setTimeout(() => {
    if (iAmAdmin) {
      document.getElementById('vm-add-member').onclick = () => {
        document.querySelector('.modal-close').click();
        addMemberModal(groupId, userId, members);
      };
    }

    // Both the avatar and the name go straight to the large picture. The email
    // is shown inline and admin actions live on the row, so the intermediate
    // profile modal is not needed here.
    document.querySelectorAll('[data-picture]').forEach(btn => {
      btn.onclick = () => {
        const member = members.find(m => String(m.userId) === String(btn.dataset.picture));
        if (member) openMemberPicture(member);
      };
    });

    document.querySelectorAll('[data-admin-toggle]').forEach(btn => {
      btn.onclick = async () => {
        const makeAdmin = btn.dataset.admin === 'true';
        try {
          await api.put(`/command/groups/${groupId}/members/${btn.dataset.adminToggle}/admin`,
            null, { params: { admin: makeAdmin } });
          toast(makeAdmin ? 'Member promoted to admin' : 'Admin role removed', 'success');
          document.querySelector('.modal-close')?.click();
          loadGroupDetail(groupId, userId, { preserveView: true });
        } catch (err) { toast(err.message, 'error'); }
      };
    });

    document.querySelectorAll('[data-remove-member]').forEach(btn => {
      btn.onclick = async () => {
        const name = btn.dataset.name;
        const pending = btn.dataset.pending === '1';
        const ok = pending
          ? await confirmModal('Cancel invitation',
              `Withdraw the invitation to ${name}? They will not be able to join this group.`,
              'Cancel invitation')
          : await confirmModal('Remove member',
              `Remove ${name} from the group? Any balance involving other members must be settled by a counterparty before removal.`,
              'Remove member');
        if (!ok) return;
        try {
          await api.delete(`/command/groups/${groupId}/members/${btn.dataset.removeMember}`, { settle: true });
          toast(pending ? `Invitation to ${name} cancelled` : `${name} removed from the group`, 'success');
          document.querySelector('.modal-close')?.click();
          loadGroupDetail(groupId, userId, { preserveView: true });
        } catch (err) { toast(err.message, 'error'); }
      };
    });
  }, 20);
}

/** Direct picture viewer — opened by the avatar in the member list. */
function openMemberPicture(member) {
  const label = displayName(member.displayName || member.name, 'Member');
  pictureLightbox(member.profilePicture, label);
}

function editGroupModal(group, userId) {
  openModal('Edit group', `
    <form id="eg-form">
      <div class="form-group"><label for="eg-name">Group name</label><input class="form-input" id="eg-name" required maxlength="100" value="${escAttr(group.name)}"></div>
      <div class="form-group"><label for="eg-desc">Description</label><textarea class="form-textarea" id="eg-desc" maxlength="300">${esc(group.description || '')}</textarea></div>
      <div class="form-group"><label for="eg-currency">Currency</label><select class="form-select" id="eg-currency">${currencyOptionHtml(group.currency || 'INR', CURRENCY_OPTIONS.includes(group.currency)
        ? CURRENCY_OPTIONS : [group.currency, ...CURRENCY_OPTIONS])}</select></div>
      ${modalActions('Cancel', 'Save changes')}
    </form>`, {
    onSubmit: async () => {
      await api.put(`/command/groups/${group.id}`, {
        name: document.getElementById('eg-name').value.trim(),
        description: document.getElementById('eg-desc').value.trim() || undefined,
        currency: document.getElementById('eg-currency').value.trim().toUpperCase(),
      });
      toast('Group updated', 'success');
      loadGroupDetail(group.id, userId);
    }
  });
}

function createGroupModal(userId) {
  openModal('New group', `
    <form id="cg-form">
      <div class="form-group"><label for="cg-name">Group name</label><input class="form-input" id="cg-name" required maxlength="100" placeholder="e.g. Office lunch crew"></div>
      <div class="form-group"><label for="cg-desc">Description (optional)</label><textarea class="form-textarea" id="cg-desc" maxlength="300"></textarea></div>
      <div class="form-group"><label for="cg-currency">Currency</label><select class="form-select" id="cg-currency">${currencyOptionHtml(Auth.getDefaultCurrency(), CURRENCY_OPTIONS)}</select></div>
      ${modalActions('Cancel', 'New group')}
    </form>`, {
    onSubmit: async () => {
      const group = await api.post('/command/groups', {
        name: document.getElementById('cg-name').value.trim(),
        description: document.getElementById('cg-desc').value.trim() || undefined,
        createdBy: userId,
        currency: document.getElementById('cg-currency').value.trim().toUpperCase(),
      });
      toast('Group created', 'success');
      if (group?.id) loadGroupDetail(group.id, userId);
      else loadGroups(userId);
    }
  });
}

function addMemberModal(groupId, userId, members) {
  const existing = new Map(members.map(member => [String(member.userId), member]));
  const selected = new Map();
  const { overlay } = openModal('Add members', `
    <form id="am-form">
      <p class="modal-lead">Search for Varavu accounts and select everyone you want to invite.</p>
      <div class="form-group">
        <label for="am-search">Username or email</label>
        <input class="form-input" id="am-search" placeholder="Search username or email" autocomplete="off" aria-describedby="am-status">
        <p id="am-status" class="meta" role="status">Enter at least 2 characters.</p>
        <div id="am-results" class="user-search-results" hidden></div>
      </div>
      <ul class="invite-selection" id="am-selection" aria-label="People to invite" hidden></ul>
      ${modalActions('Cancel', 'Send invitations')}
    </form>`, {
    onSubmit: async () => {
      if (!selected.size) return;
      ++searchRequest;
      input.disabled = true;
      results.hidden = true;
      selection.hidden = true;
      status.textContent = 'Sending invitations…';
      const path = `/command/groups/${groupId}/members`;
      let sent = 0;
      let failure;

      try {
        for (const [id, user] of selected) {
          try {
            await api.post(path, { userId: user.userId, name: user.username });
            existing.set(id, { status: 'PENDING' });
            selected.delete(id);
            sent++;
          } catch (err) {
            failure ||= err.message;
          }
        }
      } finally {
        input.disabled = false;
        renderSelection();
        if (sent) {
          toast(sent === 1 ? 'Invitation sent' : `${sent} invitations sent`, 'success');
          if (currentGroupId === groupId && document.getElementById('sp-content')) {
            loadGroupDetail(groupId, userId, { preserveView: true });
          }
        }
      }
      if (selected.size) {
        status.textContent = `${selected.size} invitation${selected.size === 1 ? '' : 's'} still to send.`;
        throw new Error(failure || 'Could not send every invitation.');
      }
    },
  });

  const input = overlay.querySelector('#am-search');
  const results = overlay.querySelector('#am-results');
  const status = overlay.querySelector('#am-status');
  const submit = overlay.querySelector('[type="submit"]');
  const selection = overlay.querySelector('#am-selection');
  let debounceTimer;
  let searchRequest = 0;
  submit.disabled = true;

  function renderSelection() {
    selection.hidden = !selected.size;
    selection.replaceChildren();
    for (const [id, user] of selected) {
      const row = document.createElement('li');
      const name = displayName(user.username);
      row.innerHTML = `<span>${esc(name)}</span><button class="btn btn-ghost btn-icon" type="button" aria-label="Remove ${escAttr(name)} from invitations">${icon('close', 'xs')}</button>`;
      row.querySelector('button').onclick = () => {
        selected.delete(id);
        renderSelection();
        input.focus();
      };
      selection.append(row);
    }
    submit.disabled = !selected.size;
  }

  async function search(query, page, requestId) {
    const isCurrent = () => overlay.isConnected && requestId === searchRequest;
    if (!isCurrent()) return;
    status.textContent = 'Searching…';
    try {
      const limit = 8;
      const users = await api.get('/auth/users/search', { q: query, limit, page });
      if (!isCurrent()) return;
      status.textContent = !users.length && page === 0 ? 'No matching accounts.' : '';
      for (const user of users) {
        const member = existing.get(String(user.userId));
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'user-search-item';
        const chosen = selected.has(String(user.userId));
        item.disabled = user.userId === userId || Boolean(member) || chosen;
        const name = displayName(user.username);
        const detail = user.userId === userId ? 'Your account'
          : member ? (member.status === 'PENDING' ? 'Invitation pending' : 'Already in this group')
          : chosen ? 'Selected' : user.email;
        item.innerHTML = `<strong>${esc(name)}</strong><span>${esc(detail)}</span>`;
        item.onclick = () => {
          ++searchRequest;
          selected.set(String(user.userId), user);
          input.value = '';
          status.textContent = `Selected ${name}. You can search for another person.`;
          results.hidden = true;
          renderSelection();
          input.focus();
        };
        results.append(item);
      }
      if (users.length === limit) {
        const more = document.createElement('button');
        more.type = 'button';
        more.className = 'user-search-item';
        more.textContent = 'Load more accounts';
        more.onclick = () => {
          more.remove();
          search(query, page + 1, requestId);
        };
        results.append(more);
      }
      results.hidden = !results.childElementCount;
    } catch (err) {
      if (isCurrent()) status.textContent = err.message || 'Could not search accounts.';
    }
  }

  input.oninput = () => {
    clearTimeout(debounceTimer);
    const requestId = ++searchRequest;
    const query = input.value.trim();
    results.replaceChildren();
    results.hidden = true;
    status.textContent = query.length < 2 ? 'Enter at least 2 characters.' : 'Searching…';
    if (query.length >= 2) debounceTimer = setTimeout(() => search(query, 0, requestId), 250);
  };
}

function splitTypeLabel(type) {
  const map = { EQUAL: 'Equal', PERCENTAGE: 'Percentage', EXACT: 'By amount', SETTLEMENT: 'Payment' };
  return map[(type || 'EQUAL').toUpperCase()] || 'Equal';
}

function activityTypeLabel(type) {
  const map = {
    GROUP_CREATED: 'Group created',
    MEMBER_ADDED: 'Member added',
    MEMBER_REMOVED: 'Member removed',
    ADMIN_CHANGED: 'Admin changed',
    EXPENSE_ADDED: 'Expense added',
    EXPENSE_UPDATED: 'Expense updated',
    EXPENSE_DELETED: 'Expense deleted',
    SETTLEMENT_RECORDED: 'Settlement',
  };
  return map[(type || '').toUpperCase()] || type || 'Activity';
}

export function addExpenseModal(groupId, members, userId, initialData = null, groupCurrency = null, groupName = '', onSaved) {
  if (!members.length) {
    toast('Add a member before creating an expense', 'error');
    return;
  }

  const isEdit = !!(initialData && initialData.id);
  const key = initialData?.receiptId ? `ocr-confirm:${initialData.receiptId}` : crypto.randomUUID();
  const defaultDesc = initialData ? esc(initialData.description) : '';
  const defaultAmt = initialData && initialData.amount ? initialData.amount : '';
  const defaultCur = groupCurrency || initialData?.currency || Auth.getDefaultCurrency();
  if (!isEdit && initialData?.currency && initialData.currency !== defaultCur) {
    toast(`Receipt currency ${initialData.currency} differs from group currency ${defaultCur}.`, 'error');
    return;
  }
  const defaultDate = initialData && (initialData.expenseDate || initialData.createdAt)
    ? localDate(initialData.expenseDate || initialData.createdAt) : localDate();
  let capturedDate;
  let capturedTime;
  const defaultReceipt = initialData && initialData.receiptUrl ? escAttr(initialData.receiptUrl) : '';
  const hasReceipt = !!defaultReceipt;
  const payerOptions = [...members].sort((a, b) =>
    Number(String(b.userId) === String(userId)) - Number(String(a.userId) === String(userId)));
  const defaultPaidBy = initialData?.paidBy || payerOptions[0].userId;
  const defaultSplitType = initialData && initialData.splitType ? initialData.splitType : 'EQUAL';
  const defaultCategory = SPENDING_CATS.includes(initialData?.expenseCategory) ? initialData.expenseCategory : 'OTHERS';
  const savedShares = new Map((initialData?.splits || []).map(split => [String(split.userId), Number(split.amount)]));
  // Splitwise-style participation: the cost is shared only between the checked
  // members. Saved zero-share rows mean that member sat this expense out.
  const included = new Set(initialData?.splits?.length
    ? initialData.splits.filter(split => Number(split.amount) > 0).map(split => String(split.userId))
    : members.map(member => String(member.userId)));
  if (!included.size) members.forEach(member => included.add(String(member.userId)));

  const otherFieldValues = form => JSON.stringify(
    [...form.querySelectorAll('input[id], select[id]')]
      .filter(field => field.id !== 'ae-cat' && !field.closest('.ts-wrapper'))
      .map(field => [field.id, field.type === 'checkbox' ? String(field.checked) : field.value])
  );
  let initialFields;
  const refreshAfterSave = () => {
    if (currentGroupId === groupId && document.getElementById('sp-content')) {
      loadGroupDetail(groupId, userId, { preserveView: true });
    }
    onSaved?.();
  };

  const { overlay } = openModal(isEdit ? 'Edit shared expense' : 'Add shared expense', `
    <form id="ae-form" class="expense-form">
      ${groupName ? `<p class="modal-lead">Group <strong>${esc(groupName)}</strong></p>` : ''}
      <div class="form-row expense-form-pair">
        <div class="form-group"><label for="ae-desc">Description</label><input class="form-input" id="ae-desc" required maxlength="100" value="${defaultDesc}" placeholder="e.g. Dinner, groceries"></div>
        <div class="form-group"><label for="ae-amt">Amount</label><input class="form-input" id="ae-amt" type="text" inputmode="decimal" required value="${defaultAmt}" placeholder="0.00"></div>
      </div>
      <div class="form-row expense-form-pair">
        <div class="form-group"><label for="ae-paid">Who paid?</label>
          <select class="form-select" id="ae-paid" required>
            ${payerOptions.map(member => {
              const name = member.displayName || displayName(member.name);
              const label = String(member.userId) === String(userId) ? `Me (${name})` : name;
              return `<option value="${escAttr(member.userId)}" ${String(defaultPaidBy) === String(member.userId) ? 'selected' : ''}>${esc(label)}</option>`;
            }).join('')}
          </select>
        </div>
        <div class="form-group"><label for="ae-split-type">How to split?</label>
          <select class="form-select" id="ae-split-type">
            <option value="EQUAL" ${defaultSplitType === 'EQUAL' ? 'selected' : ''}>Split equally</option>
            <option value="PERCENTAGE" ${defaultSplitType === 'PERCENTAGE' ? 'selected' : ''}>By percentage</option>
            <option value="EXACT" ${defaultSplitType === 'EXACT' ? 'selected' : ''}>By exact amount</option>
          </select>
        </div>
      </div>
      <p id="ae-payer-summary" class="meta expense-split-hint" aria-live="polite"></p>
      <div id="ae-split-details" hidden></div>
      <div class="form-group"><label for="ae-cat">Category</label>
        <select class="form-select" id="ae-cat" data-searchable-category>${categoryOptions(SPENDING_CATS, defaultCategory)}</select>
      </div>
      <details class="expense-options" ${hasReceipt ? 'open' : ''}>
        <summary>Date, currency and receipt <span class="meta" id="ae-currency-summary">(${esc(defaultCur)})</span></summary>
        <div class="form-row">
          <div class="form-group"><label for="ae-date">Date</label><input class="form-input" id="ae-date" type="date" value="${defaultDate}"></div>
          <div class="form-group"><label for="ae-currency">Currency</label><select class="form-select" id="ae-currency" required disabled><option value="${escAttr(defaultCur)}">${esc(defaultCur)}</option></select></div>
        </div>
        <div class="form-group">
          <label>Receipt or bill</label>
          <div id="ae-receipt-preview" class="receipt-preview-wrap" style="display:${hasReceipt ? 'block' : 'none'}">
            ${hasReceipt ? `<img src="${defaultReceipt}" alt="Receipt"><button type="button" class="receipt-remove" id="ae-receipt-remove" aria-label="Remove receipt">×</button>` : ''}
          </div>
          <label id="ae-receipt-upload" class="receipt-upload-zone" style="display:${hasReceipt ? 'none' : 'flex'}" for="ae-receipt-file">
            ${icon('upload', 'sm')}
            <span class="upload-label">Choose a receipt</span>
            <span class="upload-hint">Image or PDF, up to 10 MB</span>
            <input type="file" id="ae-receipt-file" accept="image/*,application/pdf">
          </label>
          <input type="hidden" id="ae-receipt-url" value="${defaultReceipt}">
        </div>
      </details>
      <div id="ae-conflict-banner" class="conflict-banner" role="alert" hidden></div>
      ${modalActions('Cancel', isEdit ? 'Save changes' : 'Add expense')}
    </form>`, {
    onSubmit: async (form) => {
      const fieldValue = (id) => form.querySelector(`#${id}`)?.value ?? '';
      const category = fieldValue('ae-cat') || 'OTHERS';
      try {
      if (isEdit && otherFieldValues(form) === initialFields) {
        if (category !== defaultCategory) {
          const result = await api.put(`/command/groups/${groupId}/expenses/${initialData.id}`, { expenseCategory: category, ...(initialData.revision != null ? { revision: initialData.revision } : {}) });
          toast(result?.pendingSync ? 'Saved on this device. Syncs when the server is reachable.' : 'Saved', 'success');
          refreshAfterSave();
        }
        return;
      }
      const splitType = fieldValue('ae-split-type');
      const amount = Number(fieldValue('ae-amt'));
      if (!Number.isFinite(amount) || amount <= 0) throw new Error('Enter an amount greater than zero.');
      const description = fieldValue('ae-desc').trim();
      if (!description) throw new Error('Enter a description.');
      const expenseDate = fieldValue('ae-date');

      const payload = {
        description,
        amount,
        currency: fieldValue('ae-currency').trim().toUpperCase(),
        paidBy: fieldValue('ae-paid'),
        splitType,
        expenseCategory: category,
        receiptUrl: fieldValue('ae-receipt-url') || null,
      };

      if (capturedDate !== expenseDate) {
        capturedTime = transactionTime(expenseDate || defaultDate,
          initialData?.expenseDate || initialData?.createdAt, new Date(), !!initialData?.receiptId);
        capturedDate = expenseDate;
      }
      payload.expenseDate = capturedTime;
      if (isEdit && initialData.revision != null) payload.revision = initialData.revision;

      const participants = members.filter(m => included.has(String(m.userId)));
      if (!participants.length) throw new Error('Select at least one member to split with.');
      if (splitType === 'PERCENTAGE' || splitType === 'EXACT') {
        const splitDetails = participants.map(m => ({
          userId: m.userId,
          userName: m.name,
          value: Number(fieldValue(`ae-split-${m.userId}`)),
        }));
        if (splitDetails.some(d => !Number.isFinite(d.value) || d.value < 0)) {
          throw new Error('Enter a valid share for each member.');
        }
        const total = splitDetails.reduce((sum, d) => sum + d.value, 0);
        if (splitType === 'PERCENTAGE' && Math.abs(total - 100) > 0.0001) {
          throw new Error('Percentages must add up to 100%');
        }
        if (splitType === 'EXACT' && Math.abs(total - amount) > 0.0001) {
          throw new Error(`Exact amounts must add up to ${formatMoney(amount, payload.currency)}`);
        }
        payload.splitDetails = splitDetails;
      } else if (participants.length < members.length) {
        payload.participants = participants.map(m => m.userId);
      }

      const fileInput = form.querySelector('#ae-receipt-file');
      const receiptUrl = form.querySelector('#ae-receipt-url');
      if (fileInput.files.length && !receiptUrl.value) {
        const fd = new FormData();
        fd.append('file', fileInput.files[0]);
        const uploaded = await api.upload(`/receipt/upload/${userId}`, fd);
        if (!uploaded?.url) throw new Error('Could not upload the receipt.');
        receiptUrl.value = uploaded.url;
        payload.receiptUrl = uploaded.url;
      }

      if (isEdit) {
        payload.id = initialData.id;
        const result = await api.put(`/command/groups/${groupId}/expenses/${initialData.id}`, payload);
        toast(result?.pendingSync ? 'Saved on this device. Syncs when the server is reachable.' : 'Saved', 'success');
      } else {
        const result = await api.post(`/command/groups/${groupId}/expenses`, payload, {
          headers: { 'X-Idempotency-Key': key },
        });
        toast(result?.pendingSync ? 'Expense saved on this device. Syncs when the server is reachable.' : 'Expense added', 'success');
      }
      refreshAfterSave();
      } catch (err) {
        if (isEdit && (err?.status === 409 || /conflict|revision/i.test(String(err?.message || '')))) {
          showExpenseConflict('updated', 'Someone');
        }
        throw err;
      }
    }
  });

  const field = (id) => overlay.querySelector(`#${id}`);
  const payerSelect = field('ae-paid');
  const payerSummary = field('ae-payer-summary');
  const splitTypeSelect = field('ae-split-type');
  const updatePayerSummary = () => {
    const member = payerOptions.find(payer => String(payer.userId) === payerSelect.value);
    const payer = payerSelect.value === String(userId) ? 'You paid' : `${member?.displayName || displayName(member?.name)} paid`;
    const split = splitTypeSelect.value === 'EQUAL'
      ? `Split equally among ${included.size} member${included.size === 1 ? '' : 's'}`
      : splitTypeSelect.selectedOptions[0].textContent;
    payerSummary.textContent = `${payer} · ${split}`;
  };
  payerSelect.addEventListener('change', updatePayerSummary);
  updatePayerSummary();
  const splitDetailsEl = field('ae-split-details');
  const amountInput = field('ae-amt');
  const currencyInput = field('ae-currency');

  field('ae-receipt-remove')?.addEventListener('click', () => {
    field('ae-receipt-preview').style.display = 'none';
    field('ae-receipt-upload').style.display = 'flex';
    field('ae-receipt-url').value = '';
    const fileInput = field('ae-receipt-file');
    if (fileInput) fileInput.value = '';
  });

  const receiptFile = field('ae-receipt-file');
  if (receiptFile) {
    receiptFile.addEventListener('change', () => {
      const file = receiptFile.files[0];
      if (!file) return;
      const preview = field('ae-receipt-preview');
      const uploadZone = field('ae-receipt-upload');
      const isPdf = file.type === 'application/pdf';
      const isImage = file.type.startsWith('image/');

      let previewContent = '';
      let objectUrl = null;

      if (isImage) {
        objectUrl = URL.createObjectURL(file);
        previewContent = `<img src="${escAttr(objectUrl)}" alt="Receipt preview">`;
      } else if (isPdf) {
        previewContent = `<div class="receipt-pdf-preview">${icon('document', 'lg')}<span>${esc(file.name)}</span><small>PDF document</small></div>`;
      } else {
        previewContent = `<div class="receipt-file-preview">${icon('file', 'lg')}<span>${esc(file.name)}</span><small>${esc(file.type || 'File')}</small></div>`;
      }

      preview.innerHTML = `${previewContent}<button type="button" class="receipt-remove" id="ae-receipt-remove" aria-label="Remove receipt">×</button>`;
      preview.style.display = 'block';
      uploadZone.style.display = 'none';
      field('ae-receipt-url').value = '';

      field('ae-receipt-remove').onclick = () => {
        receiptFile.value = '';
        if (objectUrl) URL.revokeObjectURL(objectUrl);
        field('ae-receipt-preview').style.display = 'none';
        field('ae-receipt-upload').style.display = 'flex';
        field('ae-receipt-url').value = '';
      };
    });
  }


  function updateSplitSummary() {
    const summary = field('ae-split-summary');
    if (!summary) return;
    const type = splitTypeSelect.value;
    if (type === 'EQUAL') {
      summary.textContent = `${included.size} of ${members.length} member${members.length === 1 ? '' : 's'} share this expense`;
      summary.style.color = '';
      return;
    }
    const total = members.reduce((sum, m) =>
      (included.has(String(m.userId)) ? sum + (parseFloat(field(`ae-split-${m.userId}`)?.value) || 0) : sum), 0);
    const amount = parseFloat(amountInput.value) || 0;
    if (type === 'PERCENTAGE') {
      const ok = Math.abs(total - 100) <= 0.0001;
      summary.textContent = `Total: ${total.toFixed(2)}% ${ok ? '' : '(must equal 100%)'}`;
      summary.style.color = ok ? 'var(--pos)' : 'var(--neg)';
    } else {
      const ok = Math.abs(total - amount) <= 0.0001;
      summary.textContent = `Total: ${formatMoney(total, currencyInput.value)} ${ok ? '' : `(must equal ${formatMoney(amount, currencyInput.value)})`}`;
      summary.style.color = ok ? 'var(--pos)' : 'var(--neg)';
    }
  }

  function renderSplitDetails() {
    const type = splitTypeSelect.value;
    const isPct = type === 'PERCENTAGE';
    // Percentages are hundredths of a percent: the backend only accepts two
    // decimal places, so 100% is distributed exactly across the participants
    // (e.g. 33.33 + 33.33 + 33.34 rather than 33.3333 each).
    const precision = 100;
    const useSaved = type === defaultSplitType && savedShares.size > 0;
    const weights = new Map(members.map(member => [String(member.userId),
      useSaved ? (savedShares.get(String(member.userId)) || 0) : 1]));
    const dirtyFlags = {};

    splitDetailsEl.hidden = false;
    splitDetailsEl.innerHTML = `
      <div class="form-group split-details-panel">
        <label>Split between</label>
        ${members.map(m => {
          const id = String(m.userId);
          const checked = included.has(id);
          return `
          <div class="split-detail-row">
            <label class="split-member-toggle" for="ae-include-${id}">
              <input type="checkbox" class="split-member-check" id="ae-include-${id}"
                data-member="${escAttr(id)}" ${checked ? 'checked' : ''}>
              <span>${esc(m.displayName || displayName(m.name))}</span>
            </label>
            ${type === 'EQUAL' ? '' : `
            <div class="split-detail-input-wrap">
              <input class="form-input split-detail-input" id="ae-split-${id}"
                type="text" inputmode="decimal" ${checked ? '' : 'disabled'}>
              ${isPct ? '<span class="split-detail-suffix">%</span>' : ''}
            </div>`}
          </div>`;
        }).join('')}
        <p id="ae-split-summary" class="split-summary"></p>
      </div>`;

    const weightOf = (member) => {
      const saved = weights.get(String(member.userId));
      return Number.isFinite(saved) && saved > 0 ? saved : 1;
    };

    function runAdjustment() {
      if (type === 'EQUAL') { updateSplitSummary(); return; }
      const selected = members.filter(m => included.has(String(m.userId)));
      const target = isPct ? 100 : (parseFloat(amountInput.value) || 0);
      const clean = selected.filter(member => !dirtyFlags[member.userId]);
      const dirtySum = selected.reduce((sum, member) =>
        sum + (dirtyFlags[member.userId] ? (parseFloat(field(`ae-split-${member.userId}`)?.value) || 0) : 0), 0);
      const totalWeight = clean.reduce((sum, member) => sum + weightOf(member), 0);
      let remainder = Math.max(0, Math.round((target - dirtySum) * precision));
      let accumulated = 0;
      const available = remainder;
      for (const [index, member] of clean.entries()) {
        accumulated += totalWeight ? weightOf(member) / totalWeight : 1 / clean.length;
        const units = index === clean.length - 1 ? remainder
          : Math.min(remainder, Math.round(available * accumulated) - (available - remainder));
        const input = field(`ae-split-${member.userId}`);
        if (input) input.value = units / precision;
        remainder -= units;
      }
      updateSplitSummary();
    }

    members.forEach(m => {
      const id = String(m.userId);
      const check = field(`ae-include-${id}`);
      const inputEl = field(`ae-split-${id}`);
      check.addEventListener('change', () => {
        if (check.checked) included.add(id);
        else included.delete(id);
        if (inputEl) inputEl.disabled = !check.checked;
        delete dirtyFlags[m.userId];
        updatePayerSummary();
        runAdjustment();
      });
      inputEl?.addEventListener('input', () => { dirtyFlags[m.userId] = true; runAdjustment(); });
    });

    runAdjustment();

    amountInput.oninput = () => {
      if (splitTypeSelect.value === 'EXACT') runAdjustment();
    };
  }

  splitTypeSelect.onchange = () => {
    updatePayerSummary();
    renderSplitDetails();
  };
  renderSplitDetails();
  initialFields = otherFieldValues(overlay.querySelector('form'));

  const conflictBanner = overlay.querySelector('#ae-conflict-banner');
  const submitBtn = overlay.querySelector('#ae-form [type="submit"]');

  function buildDraftSummary() {
    return [
      field('ae-desc')?.value?.trim(),
      field('ae-amt')?.value?.trim(),
      field('ae-date')?.value?.trim(),
    ].filter(Boolean).join(' · ');
  }

  let deletedRemotely = false;
  function showExpenseConflict(kind, actor = 'Someone') {
    if (deletedRemotely) return;
    deletedRemotely = kind === 'deleted';
    if (!conflictBanner || !overlay.isConnected) return;
    conflictBanner.hidden = false;
    if (kind === 'deleted') {
      if (submitBtn) submitBtn.disabled = true;
      conflictBanner.innerHTML = `
        <p class="conflict-banner-text">${esc(actor)} deleted this expense while you were editing.</p>
        <div class="conflict-banner-actions">
          <button type="button" class="btn btn-secondary btn-sm" id="ae-copy-draft">Copy draft</button>
          <button type="button" class="btn btn-ghost btn-sm" id="ae-close-conflict">Close</button>
        </div>`;
      conflictBanner.querySelector('#ae-copy-draft')?.addEventListener('click', async () => {
        const draft = buildDraftSummary();
        try { await navigator.clipboard?.writeText?.(draft); } catch { /* clipboard optional */ }
        toast('Draft copied', 'info');
      });
      conflictBanner.querySelector('#ae-close-conflict')?.addEventListener('click', () => {
        overlay.querySelector('.modal-close')?.click();
      });
      return;
    }

    conflictBanner.innerHTML = `
      <p class="conflict-banner-text">${esc(actor)} updated this expense</p>
      <div class="conflict-banner-actions">
        <button type="button" class="btn btn-secondary btn-sm" id="ae-review-changes">Review changes</button>
        <button type="button" class="btn btn-ghost btn-sm" id="ae-keep-editing">Keep editing</button>
      </div>`;
    conflictBanner.querySelector('#ae-keep-editing')?.addEventListener('click', () => {
      conflictBanner.hidden = true;
    });
    conflictBanner.querySelector('#ae-review-changes')?.addEventListener('click', async () => {
      const latest = await api.get(`/query/groups/${groupId}/expenses/${initialData.id}`, { userId }).catch(() => null);
      if (!overlay.isConnected) return;
      if (!latest) {
        showExpenseConflict('deleted', actor);
        return;
      }
      conflictBanner.innerHTML = `
        <p class="conflict-banner-text">Latest saved version: <strong>${esc(latest.description || '')}</strong> · ${esc(formatMoney(latest.amount, latest.currency || defaultCur))} (rev ${esc(String(latest.revision ?? '—'))})</p>
        <div class="conflict-banner-actions">
          <button type="button" class="btn btn-primary btn-sm" id="ae-load-latest">Load latest</button>
          <button type="button" class="btn btn-ghost btn-sm" id="ae-keep-editing">Keep editing</button>
        </div>`;
      conflictBanner.querySelector('#ae-keep-editing')?.addEventListener('click', () => {
        conflictBanner.hidden = true;
      });
      conflictBanner.querySelector('#ae-load-latest')?.addEventListener('click', () => {
        overlay.querySelector('.modal-close')?.click();
        addExpenseModal(groupId, members, userId, latest, groupCurrency, groupName, onSaved);
      });
    });
  }

  if (isEdit && initialData?.id != null) {
    const onExpenseLiveUpdate = (event) => {
      const detail = event?.detail || {};
      if (!overlay.isConnected || detail.owner !== userId) return;
      const matches = (detail.events || []).filter(item =>
        (item?.entity === 'group-expense' || item?.entity === 'group-settlement')
        && String(item.entityId) === String(initialData.id)
        && (!item.groupId || String(item.groupId) === String(groupId)));
      // A single batch can contain create, edit and delete for the same ID.
      const hit = matches.find(item => item.operation === 'delete')
        || matches.findLast(item => ['update', 'edit', 'upsert'].includes(item.operation));
      if (!hit) return;
      const actor = hit.payload?.actorName || hit.payload?.actor || 'Someone';
      if (hit.operation === 'delete') {
        showExpenseConflict('deleted', actor);
      } else if (hit.operation === 'update' || hit.operation === 'edit' || hit.operation === 'upsert') {
        showExpenseConflict('updated', actor);
      }
    };
    window.addEventListener('varavu-live-update', onExpenseLiveUpdate);
    overlay.addEventListener('overlay-close', () => {
      window.removeEventListener('varavu-live-update', onExpenseLiveUpdate);
    }, { once: true });
  }
}
