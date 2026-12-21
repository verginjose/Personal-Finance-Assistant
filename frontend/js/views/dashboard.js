import { localDate } from '../utils/ledger-time.js';
import { api, Auth, toast } from '../utils/api.js';
import { icon } from '../utils/icons.js';
import {
  transactionKindLabel, aiPanelHtml, renderAiData, categoryIconHtml,
  formatMoney, formatNativeTotals, formatCategory, formatDayLabel, formatDue, dateTooltip, daysUntilDate, esc,
  segmentedControl, wireSegmented, skeletonRows,
  displayAmountFor, displayName, humanizeNamesIn, openModal, modalActions, setupGroupSearch,
} from '../utils/ui.js';
import {
  PERIODS, periodRange, periodRangeDateTime, previousRange, periodHeading, periodScopeLabel,
  comparisonLabel, getTotals,
} from '../utils/totals.js';

import { addPersonalTransaction, openTransactionDetailsModal } from './transactions.js';
import { addExpenseModal } from './split.js';

let openingTransaction = false;

export async function openDashboardTransaction(onSaved) {
  if (openingTransaction) return;
  openingTransaction = true;
  const userId = Auth.getUserId();
  let activeGroups = [];
  try {
    const result = await api.get('/query/groups', { userId });
    activeGroups = (result || []).filter(group => !group.isArchived && group.currentUserStatus === 'ACCEPTED');
  } catch {
    activeGroups = [];
  } finally {
    openingTransaction = false;
  }

  if (!activeGroups.length) {
    addPersonalTransaction(userId, onSaved);
    return;
  }

  const { overlay, close } = openModal('Add entry', `
    <form>
      <div class="form-group">
        <label for="transaction-destination">Add to</label>
        <select id="transaction-destination" class="form-select" data-searchable-group>
          <option value="">Personal entries</option>
        </select>
        <p class="meta" role="status"></p>
      </div>
      ${modalActions('Cancel', 'Continue')}
    </form>`, { variant: 'centered' });
  const form = overlay.querySelector('form');
  const destination = form.querySelector('select');
  const submit = form.querySelector('[type="submit"]');
  const status = form.querySelector('[role="status"]');
  const groups = new Map();

  for (const group of activeGroups) {
    const value = String(group.id);
    groups.set(value, group);
    destination.add(new Option(group.name, value));
  }
  setupGroupSearch(destination);

  form.onsubmit = async event => {
    event.preventDefault();
    const group = groups.get(destination.value);
    if (!group) {
      close();
      addPersonalTransaction(userId, onSaved);
      return;
    }

    submit.disabled = true;
    status.textContent = 'Loading group members…';
    try {
      const members = await api.get(`/query/groups/${group.id}/members`);
      if (!overlay.isConnected) return;
      const accepted = members.filter(member => member.status === 'ACCEPTED');
      if (!accepted.length) throw new Error('This group has no active members.');
      close();
      addExpenseModal(group.id, accepted, userId, null, group.currency, group.name, onSaved);
    } catch (err) {
      status.textContent = err.message || 'Could not load group members.';
    } finally {
      submit.disabled = false;
    }
  };
}

function loadRecentTransactions(userId) {
  const container = document.getElementById('d-recent');
  const request = ++recentRequest;
  const current = () => container?.isConnected && request === recentRequest;
  const range = periodRange(currentPeriod);
  api.get('/query/entries', {
    userId, page: 0, size: RECENT_LIMIT, ...range,
    tzOffsetMinutes: -new Date().getTimezoneOffset(),
  })
    .then(result => { if (current()) renderRecent(result); })
    .catch(() => { if (current()) renderRecent(null); });
}

let summaryReload = null;
let lastLedgerReloadAt = 0;

window.addEventListener('mobile-ledger-change', ({ detail }) => {
  if (!detail.entriesChanged || !document.getElementById('d-recent')) return;
  lastLedgerReloadAt = Date.now();
  summaryReload?.();
});

let currentPeriod = 'month';
let periodRevision = 0;
let recentRequest = 0;
/** Recent activity is a glance, not a ledger. */
const RECENT_LIMIT = 3;
/** Latest totals and top category, so the sentence can update from either. */
let lastTotals = null;
let lastTopCategory = null;

export async function renderDashboard(container) {
  const userId = Auth.getUserId();
  lastTotals = null;
  lastTopCategory = null;

  container.innerHTML = `
    <header class="page-header dashboard-heading">
      <div class="page-header-text"><h1>Home</h1></div>
      <div class="page-header-actions">
        <button type="button" class="btn btn-primary" id="d-add-transaction">${icon('plus', 'sm')} Add entry</button>
      </div>
    </header>
    <div class="period-header">
      <h2 id="d-period-label">${esc(periodHeading(currentPeriod))}</h2>
      ${segmentedControl('dashboard-period', PERIODS, currentPeriod, 'Reporting period')}
    </div>

    <div class="dash-columns">
      <div class="dash-col dash-col--main">
        <section class="statement" id="d-kpis" aria-live="polite">
          <div class="statement-figure">
            <div class="statement-label">What’s left · Income minus spending</div>
            <div class="dash-hero-top">
              <span class="hero-number" id="d-net">—</span>
              <span class="dash-delta" id="d-delta"></span>
            </div>
          </div>

          <dl class="statement-amounts">
            <div class="statement-amount"><dt>Money in</dt><dd id="d-earned">—</dd></div>
            <div class="statement-amount"><dt>Money out</dt><dd id="d-spent">—</dd></div>
          </dl>

          <p class="statement-sentence" id="d-sentence"></p>
          <div class="dash-pace" id="d-pace"></div>
          <div id="d-currencies"></div>

        </section>

        <section aria-labelledby="d-recent-title">
          <div class="ledger-head">
            <h2 id="d-recent-title">Recent activity</h2>
            <button type="button" class="btn btn-ghost btn-sm" data-nav="transactions">View all</button>
          </div>
          <div id="d-recent" aria-live="polite">
            ${skeletonRows(3)}
          </div>
        </section>
      </div>

      <aside class="dash-col dash-col--side">
        <section class="dash-card" id="d-comingup-section" aria-labelledby="d-comingup-title" hidden>
          <div class="ledger-head">
            <h2 id="d-comingup-title">Coming up</h2>
            <button type="button" class="btn btn-ghost btn-sm" data-nav="subscriptions">View recurring bills</button>
          </div>
          <div id="d-comingup"></div>
          <p class="dash-comingup-foot" id="d-comingup-foot"></p>
        </section>
        ${aiPanelHtml('d')}
      </aside>
    </div>`;

  container.querySelector('#d-add-transaction').onclick = () => window.openAddTransaction();

  const netElement = container.querySelector('#d-net');
  const isCurrentPeriod = (revision) => netElement.isConnected && revision === periodRevision;

  wireSegmented(container, (period) => {
    currentPeriod = period;
    periodRevision++;
    const label = document.getElementById('d-period-label');
    if (label) label.textContent = periodHeading(currentPeriod);
    lastTotals = null;
    lastTopCategory = null;
    loadSummary();
    loadComposition();
  });

  container.querySelectorAll('[data-nav]').forEach(btn => {
    btn.onclick = () => window.navigateTo(btn.dataset.nav);
  });

  const loadSummary = (refresh = false) => {
    const revision = periodRevision;
    const range = periodRange(currentPeriod);
    const prev = previousRange(currentPeriod);

    const totals = getTotals({ ...range, force: true });
    totals
      .then(summary => {
        if (!isCurrentPeriod(revision)) return;
        if (!prev) { renderFigures(summary, null); return; }
        getTotals({ ...prev, force: true })
          .then(previous => { if (isCurrentPeriod(revision)) renderFigures(summary, previous); })
          .catch(() => { if (isCurrentPeriod(revision)) renderFigures(summary, null); });
      })
      .catch(() => { if (isCurrentPeriod(revision)) renderFigures(null, null); });

    loadRecentTransactions(userId);
    return loadInsights(totals, range, refresh);
  };

  // The top expense category lets the statement say "most of it went to X"
  // without guessing. It is decoration on top of the totals, never a blocker.
  const loadComposition = () => {
    // AnalyticsRequest binds startDate/endDate as LocalDateTime, so this call
    // needs full timestamps even though the other period-scoped endpoints
    // take bare dates.
    const revision = periodRevision;
    const range = periodRangeDateTime(currentPeriod);
    api.get('/query/analytics/category-pie-chart', {
      userId,
      ...range,
      timelineType: 'MONTHLY',
      tzOffsetMinutes: -new Date().getTimezoneOffset(),
      transactionFilter: 'EXPENSE',
    }).then((pie) => {
      if (!isCurrentPeriod(revision)) return;
      const labels = pie?.labels || [];
      const values = pie?.datasets?.[0]?.data || [];
      let best = null;
      labels.forEach((label, i) => {
        const value = Number(values[i]) || 0;
        if (!best || value > best.value) best = { label, value };
      });
      lastTopCategory = best && best.value > 0 ? best.label : null;
      updateSentence();
    }).catch(() => { /* the sentence simply omits the category */ });
  };

  let notesRequest = 0;
  const refreshAdvisor = () => loadSummary(true);
  const loadInsights = async (totals, range, refresh) => {
    const revision = periodRevision;
    const request = ++notesRequest;
    const button = container.querySelector('#d-ai-refresh');
    button.disabled = refresh;
    const [summary, planning] = await Promise.allSettled([
      totals,
      api.get('/query/analytics/ai-insights', {
        userId, ...range, tzOffsetMinutes: -new Date().getTimezoneOffset(),
        ...(refresh ? { refresh: true } : {}),
      }),
    ]);
    if (!isCurrentPeriod(revision) || request !== notesRequest) return;
    button.disabled = false;

    const figures = summary.value;
    const advice = planning.value;
    const notes = dashboardNotes(figures, advice);
    renderAiData('d', notes, refreshAdvisor, { scopeLabel: periodScopeLabel(currentPeriod) });
    if (refresh) {
      const updated = figures?.available || advice;
      toast(updated ? 'Money notes refreshed' : 'Could not refresh money notes', updated ? 'success' : 'error');
    }
  };

  loadSummary();
  summaryReload = loadSummary;
  loadComposition();

  window.addEventListener('view-unmount', () => {
    periodRevision++;
    recentRequest++;
    summaryReload = null;
  }, { once: true });

  try {
    const subscriptions = await api.get('/query/subscriptions', {
      userId,
      tzOffsetMinutes: -new Date().getTimezoneOffset(),
    }).catch(() => []);
    if (!document.getElementById('d-comingup')) return; // navigated away
    renderComingUp(subscriptions);
  } catch (err) {
    toast('Failed to load dashboard: ' + err.message, 'error');
  }
}

function renderFigures(totals, previous) {
  const wrap = document.getElementById('d-kpis');
  if (!wrap) return;

  const currency = totals?.currency || Auth.getDefaultCurrency();
  const income = Number(totals?.income) || 0;
  const expense = Number(totals?.expense) || 0;
  const net = Number(totals?.net) || 0;
  lastTotals = { totals, currency, income, expense, net };

  const netValue = document.getElementById('d-net');
  const earnedEl = document.getElementById('d-earned');
  const spentEl = document.getElementById('d-spent');
  const exact = totals?.byCurrency?.find(row => row.currency === currency);
  const available = totals?.available;
  if (netValue) {
    netValue.textContent = available ? formatMoney(exact?.netBalance ?? net, currency) : '—';
    netValue.className = `hero-number ${netValue.textContent.length > 13 ? 'hero-number--long' : ''} ${available && net !== 0 ? (net > 0 ? 'is-pos' : 'is-neg') : ''}`;
  }
  if (earnedEl) {
    earnedEl.textContent = available ? formatMoney(exact?.totalIncome ?? income, currency) : '—';
    earnedEl.classList.toggle('is-neg', available && income < 0);
  }
  if (spentEl) spentEl.textContent = available ? formatMoney(exact?.totalExpense ?? expense, currency) : '—';
  const otherCurrencies = document.getElementById('d-currencies');
  const breakdown = (totals?.byCurrency || []).filter(row => row.currency !== currency);
  if (otherCurrencies) {
    otherCurrencies.replaceChildren(...breakdown.map(row => {
      const line = document.createElement('p');
      line.className = 'meta';
      line.textContent = `${row.currency} · Income ${formatMoney(row.totalIncome, row.currency)} · Spending ${formatMoney(row.totalExpense, row.currency)} · Net ${formatMoney(row.netBalance, row.currency)}`;
      return line;
    }));
  }

  // Like-for-like comparison: the same days of the previous month, short of
  // comparing four days of spending against a whole month.
  const delta = document.getElementById('d-delta');
  const pace = document.getElementById('d-pace');
  if (delta) {
    delta.className = 'dash-delta';
    if (!previous || !previous.count) {
      delta.textContent = '';
    } else {
      const diff = expense - (Number(previous.expense) || 0);
      const label = comparisonLabel(currentPeriod);
      if (Math.abs(diff) < 0.005) delta.textContent = `Spending is unchanged vs ${label}`;
      else delta.textContent = `${formatMoney(Math.abs(diff), currency)} ${diff > 0 ? 'more' : 'less'} than ${label}`;
    }
  }
  if (pace) {
    pace.textContent = '';
    if (currentPeriod === 'month' && expense > 0) {
      const now = new Date();
      const daysElapsed = now.getDate();
      const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
      if (daysElapsed >= 7) {
        const paceValue = (expense / daysElapsed) * daysInMonth;
        pace.textContent = `At this pace, ${formatMoney(paceValue, currency)} spent by the end of ${now.toLocaleDateString('en-IN', { month: 'long' })}.`;
      }
    }
  }

  updateSentence();
}

/** One plain sentence that answers "am I okay?" from the real numbers. */
function updateSentence() {
  const el = document.getElementById('d-sentence');
  if (!el || !lastTotals) return;
  const { totals, currency, income, expense, net } = lastTotals;
  if (!totals?.available) {
    el.textContent = 'Totals are unavailable for this period.';
    return;
  }
  const top = lastTopCategory
    ? (String(lastTopCategory).toUpperCase() === 'OTHERS'
      ? 'uncategorized spending'
      : formatCategory(lastTopCategory).toLowerCase())
    : '';

  if (expense === 0) {
    el.textContent = income > 0
      ? `You earned ${formatMoney(income, currency)} and have not spent any of it yet.`
      : (totals.byCurrency?.length
        ? `No earnings or spending in ${currency} for this period.`
        : 'Nothing recorded for this period yet. Add a transaction to start the ledger.');
    return;
  }

  if (expense < 0) {
    el.textContent = 'Refunds and reimbursements were higher than spending this period.';
    return;
  }

  if (income <= 0) {
    el.textContent = 'No income was recorded this period.';
    return;
  }

  if (net < 0) {
    const over = formatMoney(Math.abs(net), currency);
    el.innerHTML = `You spent <strong>${esc(over)}</strong> more than you earned this period.`
      + (top ? ` Most of it went to ${esc(top.toLowerCase())}.` : '');
    return;
  }

  const saved = (net / income) * 100;
  el.innerHTML = `You kept <strong class="is-pos">${saved.toFixed(0)}% of your income</strong> this period.`
    + (top ? ` The largest expense was ${esc(top.toLowerCase())}.` : '');
}

function settlementTitle(t, userId) {
  const cat = String(t.expenseCategory || t.incomeCategory || t.category || '').toUpperCase();
  if (cat !== 'SETTLEMENT') return humanizeNamesIn(t.name || 'Entry');
  const raw = String(t.name || t.description || '').trim();
  let m = /^paid\s+(.+)$/i.exec(raw);
  if (m) return `You paid ${displayName(m[1])}`;
  m = /^received from\s+(.+)$/i.exec(raw);
  if (m) return `${displayName(m[1])} paid you`;
  m = /^payment from\s+(.+?)\s+to\s+(.+)$/i.exec(raw);
  if (m) {
    const from = displayName(m[1]);
    const to = displayName(m[2]);
    return from === displayName(Auth.getName() || Auth.getEmail() || '') ? `You paid ${to}` : `${from} paid ${to}`;
  }
  return 'Settlement recorded';
}

/** Group name from a settlement note ("Settlement · Office lunch crew"). */
function settlementGroup(t) {
  const m = /^settlement\s*[·:-]\s*(.+)$/i.exec(String(t.description || ''));
  return m ? m[1].trim() : '';
}

function renderRecent(result) {
  const wrap = document.getElementById('d-recent');
  if (!wrap) return;
  // At most three rows, whatever the API sends back.
  const items = (result?.content || []).slice(0, RECENT_LIMIT);
  const currency = Auth.getDefaultCurrency();

  if (!items.length) {
    wrap.innerHTML = `<p class="meta" style="padding:20px 0">No entries in this period. <button type="button" class="insight-action" id="d-empty-add">Add one</button></p>`;
    document.getElementById('d-empty-add')?.addEventListener('click', () => window.openAddTransaction?.());
    return;
  }

  const groups = new Map();
  for (const t of items) {
    const key = t.createdAt ? localDate(t.createdAt) : '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }

  wrap.innerHTML = [...groups.entries()].map(([key, rows]) => {
    const dayTotal = formatNativeTotals(rows, currency);
    const rowsHtml = rows.map(t => {
      const isIncome = t.type === 'INCOME';
      const cat = t.expenseCategory || t.incomeCategory || t.category || '';
      const shown = displayAmountFor(t, currency);
      const signedAmount = isIncome ? shown.amount : -shown.amount;
      const amount = formatMoney(signedAmount, shown.currency);
      const tags = [
        t.recurring ? `<span class="txn-tag">${icon('repeat', 'xs')} ${esc(titleCase(t.recurringPeriod || 'Recurring'))}</span>` : '',
      ].join('');
      const receipt = t.receiptUrl
        ? `<button type="button" class="attach-btn" data-receipt="${esc(t.receiptUrl)}" aria-label="Open receipt" title="Open receipt">${icon('paperclip', 'sm')}</button>`
        : '';
      const isSettlement = String(cat).toUpperCase() === 'SETTLEMENT';
      const marker = isSettlement
        ? `<span class="row-icon">${icon('arrow-right', 'sm')}</span>`
        : categoryIconHtml(cat);
      return `
        <div class="ledger-row" data-txn="${esc(String(t.id || ''))}">
          ${marker}
          <div class="ledger-name">
            <button type="button" class="ledger-detail">${esc(settlementTitle(t))}</button>
            <div class="txn-sub">${esc(isSettlement ? (settlementGroup(t) || formatCategory(cat)) : formatCategory(cat))}${t.subcategory ? ` · ${esc(t.subcategory)}` : ''}${transactionKindLabel(t) ? ` · ${esc(transactionKindLabel(t))}` : ''}${shown.secondary ? ` · ${esc(shown.secondary)}` : ''}${tags}</div>
          </div>
          ${receipt}
          <span class="ledger-amount ${signedAmount < 0 ? 'is-neg' : isIncome ? 'is-pos' : ''}">${amount}</span>
        </div>`;
    }).join('');

    return `
      <div class="ledger-day"><span title="${esc(dateTooltip(`${key}T00:00:00`))}">${esc(formatDayLabel(key))}</span><span class="day-total">${esc(dayTotal)}</span></div>
      ${rowsHtml}`;
  }).join('');

  const entries = new Map(items.map(entry => [String(entry.id), entry]));
  wrap.querySelectorAll('.ledger-row').forEach(row => {
    const button = row.querySelector('.ledger-detail');
    button.onclick = () => openTransactionDetailsModal(entries.get(row.dataset.txn), Auth.getUserId(), {
      trigger: button,
      onChanged: () => {
        if (Date.now() - lastLedgerReloadAt < 50) return;
        const root = wrap.closest('#view-root');
        if (root?.isConnected) renderDashboard(root);
      },
    });
    row.onclick = event => {
      if (!event.defaultPrevented && !event.target.closest('button, a')) button.click();
    };
  });
  wrap.querySelectorAll('[data-receipt]').forEach(btn => {
    btn.onclick = (e) => {
      e.stopPropagation();
      window.openReceiptLightbox(btn.dataset.receipt);
    };
  });
}

function titleCase(value) {
  return String(value || '').toLowerCase().replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
}

/* ── Coming up ───────────────────────────────────────────────────────────── */
function renderComingUp(subs) {
  const section = document.getElementById('d-comingup-section');
  const list = document.getElementById('d-comingup');
  const foot = document.getElementById('d-comingup-foot');
  if (!section || !list || !foot) return;

  const charges = (subs || []).filter(s => s.nextChargeDate);
  if (!charges.length) { section.hidden = true; return; }

  // Derive the countdown from the date; daysUntilCharge is a nightly snapshot
  // and reads as "tomorrow" for days after the job stopped advancing a row.
  const withDays = charges.map(s => ({ sub: s, days: daysUntilDate(s.nextChargeDate) }));
  const due = withDays
    .filter(x => x.days != null && x.days >= 0 && x.days <= 7)
    .sort((a, b) => a.days - b.days)
    .map(x => x.sub);
  const shown = due.length ? due : [...charges]
    .sort((a, b) => new Date(a.nextChargeDate) - new Date(b.nextChargeDate))
    .slice(0, 3);

  const currency = Auth.getDefaultCurrency();
  list.innerHTML = shown.map(s => `
    <div class="comingup-row">
      <div class="comingup-main">
        <div class="comingup-name">${esc(s.name)}</div>
        <div class="comingup-when" title="${esc(dateTooltip(s.nextChargeDate))}">${esc(formatDue(s.nextChargeDate, daysUntilDate(s.nextChargeDate)))}</div>
      </div>
      <span class="comingup-amount">${formatMoney(Number(s.amount) || 0, s.currency || currency)}</span>
    </div>`).join('');

  if (due.length) {
    const total = formatNativeTotals(due, currency, false);
    foot.textContent = total ? `${total} due this week` : '';
  } else {
    foot.textContent = 'No charges in the next 7 days.';
  }
  section.hidden = false;
}

function dashboardNotes(totals, advice) {
  if (!totals?.available && !advice) return null;

  // Server totals can lag the ledger used by the dashboard. Keep planning
  // notes and calculate period notes from the same figures as the balance.
  const insights = (advice?.insights || []).filter(note =>
    !note.message?.startsWith('Net spending exceeded income in ') &&
    !note.message?.startsWith('Your savings rate for the selected dates was ') &&
    note.title !== 'No spending or savings alerts');

  if (totals?.available) {
    if (totals.expense > totals.income) {
      insights.unshift({
        title: 'Spending exceeds income',
        message: `Net spending exceeded income in ${totals.currency} for the selected dates.`,
        type: 'WARNING',
        priority: 1,
      });
    }
    if (totals.income > 0) {
      const rate = ((totals.net / totals.income) * 100).toFixed(1);
      insights.push({
        title: 'Savings rate',
        message: `Your savings rate was ${rate}% in ${totals.currency} for the selected dates.`,
        type: 'INFO',
        priority: 2,
      });
    }
  }
  return { insights, generatedAt: new Date().toISOString() };
}
