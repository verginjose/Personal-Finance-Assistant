import { CURRENCY_OPTIONS, currencyLabel, currencyOptionHtml, createSearchableSelect, syncFlatpickrA11y } from '../utils/ui.js';
import { destroyOverlayPickers } from '../utils/overlays.js';
import { api, Auth, toast, startMobileLedgerSync, localViewAvailable, hasLocalLedgerSnapshot, beginViewRefresh } from '../utils/api.js';
import { icon } from '../utils/icons.js';
import { createBarChart, destroyChart } from '../utils/charts.js';
import { analyticsPreset, getTotals, normalizeTotals } from '../utils/totals.js';
import {
  pageHeader, skeletonChart, formatMoney, formatCompact, formatCategory, formatMonth,
  formatDate, esc,
} from '../utils/ui.js';

let charts = [];
let loadToken = 0;
let showIncome = true;
let showExpense = true;
let showNet = false;
let lastTimeline = null;
/** Latest KPI figures, so a width change (rotation) re-checks compaction. */
let lastKpis = null;
let kpiObserver = null;

const DEFAULT_FILTERS = { preset: 'ALL', timeline: 'YEARLY' };

new MutationObserver(() => {
  if (lastTimeline && document.getElementById('a-timeline-wrap')) redrawTimeline();
}).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

export async function renderAnalytics(container) {
  charts.forEach(c => destroyChart(c));
  charts = [];
  if (kpiObserver) { kpiObserver.disconnect(); kpiObserver = null; }
  lastKpis = null;
  showIncome = true; showExpense = true; showNet = false;
  lastTimeline = null;
  clearTimeout(debounceTimer);

  const userId = Auth.getUserId();
  const preferredCurrency = Auth.getDefaultCurrency();
  const currencies = [preferredCurrency, ...CURRENCY_OPTIONS.filter(code => code !== preferredCurrency)];

  container.innerHTML = `
    ${pageHeader('Spending breakdown', '', `<button class="btn btn-ghost btn-sm" id="a-export">${icon('download', 'sm')} Export CSV</button>`)}
    <div class="analytics-toolbar" role="search" aria-label="Spending breakdown filters">
      <div class="analytics-field analytics-field--period">
        <label for="a-preset">Period</label>
        <select class="form-select" id="a-preset" aria-label="Date preset">
          <option value="ALL">All time</option>
          <option value="LAST7">Last 7 days</option>
          <option value="MONTH">This month</option>
          <option value="LASTMONTH">Last month</option>
          <option value="QUARTER">Last 3 months</option>
          <option value="HALF_YEAR">Last 6 months</option>
          <option value="YEAR">This year</option>
          <option value="CUSTOM">Custom range</option>
        </select>
      </div>
      <div>
        <label for="a-timeline">Group by</label>
        <select class="form-select" id="a-timeline" aria-label="Timeline granularity">
          <option value="MONTHLY">Monthly</option>
          <option value="WEEKLY">Weekly</option>
          <option value="DAILY">Daily</option>
          <option value="YEARLY" selected>Yearly</option>
        </select>
      </div>
      <div>
        <label for="a-currency">Currency</label>
        <select class="form-select" id="a-currency">${currencyOptionHtml(preferredCurrency, currencies)}</select>
      </div>
      <div class="analytics-field analytics-field--range" id="a-custom-range" hidden>
        <label for="a-range">Date range</label>
        <div class="analytics-range-wrap">
          <input class="form-input" id="a-range" type="text" placeholder="All time" aria-label="Date range" autocomplete="off">
          <span class="analytics-range-icon" aria-hidden="true">${icon('calendar', 'sm')}</span>
        </div>
      </div>
      <button type="button" class="analytics-reset" id="a-clear" hidden>Reset</button>
    </div>

    <div class="figures figures--kpi" id="a-kpis" aria-live="polite">
      <div class="figure figure--net">
        <div class="figure-label">What’s left</div>
        <p class="meta">Income minus spending</p>
        <div class="figure-value figure-value--net" id="a-net">—</div>
      </div>
      <div class="figure">
        <div class="figure-label">Money in</div>
        <div class="figure-value" id="a-income">—</div>
      </div>
      <div class="figure">
        <div class="figure-label">Money out <span class="figure-note figure-note--inline" title="Payments between group members are not counted as spending.">Settlements excluded</span></div>
        <div class="figure-value" id="a-expense">—</div>
        <div class="figure-note figure-note--caption" title="Payments between group members are not counted as spending.">Settlements excluded</div>
      </div>
      <div class="figure figure--count">
        <div class="figure-label">Entries <span class="figure-hint-inline" id="a-count-scope"></span></div>
        <div class="figure-value" id="a-count">—</div>
      </div>
    </div>

    <section class="section-card analytics-card">
      <div class="section-card-header">
        <h2>Money in and out</h2>
        <span class="card-subtitle" id="a-timeline-caption"></span>
      </div>
      <div class="section-card-body">
        <div class="chart-legend" id="a-legend">
          <button type="button" class="chart-toggle is-on" data-series="income" aria-pressed="true"><span class="chart-toggle-swatch chart-swatch-income"></span>Money in</button>
          <button type="button" class="chart-toggle is-on" data-series="expense" aria-pressed="true"><span class="chart-toggle-swatch chart-swatch-spending"></span>Money out</button>
          <button type="button" class="chart-toggle" data-series="net" aria-pressed="false"><span class="chart-toggle-swatch chart-swatch-net"></span>Net line</button>
        </div>
        <div class="chart-container chart-container--tall" id="a-timeline-wrap">${skeletonChart(340)}</div>
      </div>
    </section>

    <div class="card-grid card-grid-2" style="margin-top:var(--s6)">
      <section class="section-card analytics-card">
        <div class="section-card-header"><h2>Money out by category</h2></div>
        <div class="section-card-body" id="a-expense-wrap">${skeletonChart(220)}</div>
      </section>
      <section class="section-card analytics-card">
        <div class="section-card-header"><h2>Money in by category</h2></div>
        <div class="section-card-body" id="a-income-wrap">${skeletonChart(220)}</div>
      </section>
    </div>`;

  if (window.TomSelect) {
    ['#a-timeline', '#a-preset', '#a-currency'].forEach(sel => {
      const el = container.querySelector(sel);
      createSearchableSelect(el, {
        searchable: sel === '#a-currency',
        searchLabel: 'Search currencies',
        searchPlaceholder: 'Search currencies…',
      });
    });
  }
  if (window.flatpickr) {
    flatpickr('#a-range', {
      mode: 'range',
      dateFormat: 'Y-m-d',
      altInput: true,
      altFormat: 'j M Y',
      altInputClass: 'form-input analytics-range-input',
      disableMobile: true,
      position: 'below',
      onChange: () => {
        const { start, end } = readRange();
        if (start || end) {
          const preset = document.getElementById('a-preset');
          if (preset) {
            if (preset.tomselect) preset.tomselect.setValue('CUSTOM', true);
            else preset.value = 'CUSTOM';
          }
        }
        updateResetVisibility();
        scheduleLoad();
      },
      onReady: (_, __, fp) => {
        if (fp) {
          syncFlatpickrA11y(fp);
          if (fp.altInput) {
            fp.altInput.setAttribute('aria-label', 'Date range');
            fp.altInput.placeholder = 'All time';
          }
        }
      },
    });
  } else {
    setRangeDisplayEmpty();
  }

  const presetEl = document.getElementById('a-preset');
  const timelineEl = document.getElementById('a-timeline');

  const onFilterChange = () => {
    updateResetVisibility();
    scheduleLoad();
  };

  presetEl?.addEventListener('change', () => {
    document.getElementById('a-custom-range').hidden = presetEl.value !== 'CUSTOM';
    applyPreset(presetEl.value);
    if (presetEl.value === 'CUSTOM') {
      const range = document.getElementById('a-range');
      if (range._flatpickr) range._flatpickr.open();
      else range.focus();
      updateResetVisibility();
      return;
    }
    setSelect('a-timeline', analyticsPreset(presetEl.value).timelineType);
    onFilterChange();
  });
  timelineEl?.addEventListener('change', onFilterChange);
  document.getElementById('a-currency')?.addEventListener('change', onFilterChange);
  document.getElementById('a-range')?.addEventListener('change', () => {
    if (presetEl) setSelect('a-preset', 'CUSTOM');
    onFilterChange();
  });

  document.getElementById('a-clear').onclick = () => {
    setSelect('a-preset', DEFAULT_FILTERS.preset);
    document.getElementById('a-custom-range').hidden = true;
    setSelect('a-timeline', DEFAULT_FILTERS.timeline);
    setSelect('a-currency', preferredCurrency);
    setRangeDisplayEmpty();
    updateResetVisibility();
    loadAnalytics(userId);
  };

  document.getElementById('a-export').onclick = async () => {
    try {
      const res = await api.raw('GET', '/query/entries/export', { params: { userId } });
      if (!res.ok) throw new Error(`Request failed (${res.status})`);
      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'transactions.csv';
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
    } catch (err) {
      toast('Export failed: ' + err.message, 'error');
    }
  };

  wireLegend();
  // Remote changes refresh the selected filters in place (debounced through
  // scheduleLoad) instead of resetting the range or currency.
  const onLive = ({ detail }) => {
    if (detail?.owner !== userId) return;
    const entities = detail.entities;
    if (!detail.resync && entities && !['transaction', 'group-expense', 'group-settlement', 'goal', 'budget'].some(name => entities.has(name))) return;
    startMobileLedgerSync();
    scheduleLoad();
  };
  const onLedgerChange = ({ detail }) => {
    if (Auth.getUserId() === userId && detail?.entriesChanged) scheduleLoad();
  };
  window.addEventListener('varavu-live-update', onLive);
  window.addEventListener('mobile-ledger-change', onLedgerChange);
  window.addEventListener('online', scheduleLoad);
  window.addEventListener('offline', scheduleLoad);
  window.addEventListener('view-unmount', () => {
    clearTimeout(debounceTimer);
    loadToken++;
    destroyOverlayPickers(container);
    window.removeEventListener('varavu-live-update', onLive);
    window.removeEventListener('mobile-ledger-change', onLedgerChange);
    window.removeEventListener('online', scheduleLoad);
    window.removeEventListener('offline', scheduleLoad);
  }, { once: true });
  updateResetVisibility();
  // Rotation or a window resize changes the KPI column width; re-check whether
  // the full figures still fit instead of leaving a stale compact form.
  if (kpiObserver) kpiObserver.disconnect();
  if (typeof ResizeObserver !== 'undefined') {
    const kpis = document.getElementById('a-kpis');
    if (kpis) {
      kpiObserver = new ResizeObserver(() => {
        if (!lastKpis) return;
        const { income, expense, count, net } = lastKpis;
        renderKpis(income, expense, count, net);
      });
      kpiObserver.observe(kpis);
    }
  }
  // The range control must not look focused before the user touches it.
  requestAnimationFrame(() => {
    const range = document.getElementById('a-range');
    if (!range) return;
    range.blur();
    range._flatpickr?.altInput?.blur();
  });
  loadAnalytics(userId);
}

let debounceTimer;
function scheduleLoad() {
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => loadAnalytics(Auth.getUserId()), 300);
}

function setSelect(id, value) {
  const el = document.getElementById(id);
  if (!el) return;
  if (el.tomselect) el.tomselect.setValue(value, true);
  else el.value = value;
}

function applyPreset(value) {
  const range = document.getElementById('a-range');
  if (!range || value === 'CUSTOM') return;
  const { startDate: start = '', endDate: end = '' } = analyticsPreset(value).range;

  if (range._flatpickr) {
    if (start && end) range._flatpickr.setDate([start, end], false);
    else setRangeDisplayEmpty();
  } else {
    range.value = start && end ? `${start} to ${end}` : '';
    if (!start || !end) setRangeDisplayEmpty();
  }
}

/** The empty range control says "All time"; it is a value, not a placeholder. */
function setRangeDisplayEmpty() {
  const range = document.getElementById('a-range');
  if (!range) return;
  const fp = range._flatpickr;
  if (fp) {
    fp.clear(false);
  } else {
    // Before flatpickr attaches: the control reads "All time", not a placeholder.
    range.value = 'All time';
  }
}

function readRange() {
  const raw = document.getElementById('a-range')?.value || '';
  const match = /^(\d{4}-\d{2}-\d{2})\s*(?:to|–|-)\s*(\d{4}-\d{2}-\d{2})$/.exec(raw.trim());
  if (!match) return { start: '', end: '' };
  return { start: match[1], end: match[2] };
}

function browserTzOffsetMinutes() {
  return -new Date().getTimezoneOffset();
}

function reportCurrency() {
  return document.getElementById('a-currency')?.value || Auth.getDefaultCurrency();
}

function buildParams() {
  const timelineType = document.getElementById('a-timeline')?.value || DEFAULT_FILTERS.timeline;
  const { start, end } = readRange();
  const params = { userId: Auth.getUserId(), timelineType, currency: reportCurrency(), tzOffsetMinutes: browserTzOffsetMinutes() };
  if (start) params.startDate = start + 'T00:00:00';
  if (end) params.endDate = end + 'T23:59:59.999';
  return params;
}

function describeRange() {
  const { start, end } = readRange();
  if (!start && !end) return 'All time';
  if (start && end) return `${formatDate(start + 'T00:00:00')} – ${formatDate(end + 'T00:00:00')}`;
  return start ? `Since ${formatDate(start + 'T00:00:00')}` : `Until ${formatDate(end + 'T00:00:00')}`;
}

function updateResetVisibility() {
  const clear = document.getElementById('a-clear');
  if (!clear) return;
  const differs = (document.getElementById('a-preset')?.value || 'ALL') !== DEFAULT_FILTERS.preset
    || (document.getElementById('a-timeline')?.value || DEFAULT_FILTERS.timeline) !== DEFAULT_FILTERS.timeline
    || reportCurrency() !== Auth.getDefaultCurrency()
    || !!readRange().start;
  clear.hidden = !differs;
}

function sum(values) {
  return (values || []).reduce((total, value) => total + (Number(value) || 0), 0);
}

/**
 * Set a KPI figure, falling back to compact notation (₹9.5L) when the full
 * amount cannot fit its column at phone widths. The full figure stays in the
 * tooltip and aria-label.
 */
function setFigureValue(el, value, currency) {
  if (!el) return;
  const full = formatMoney(value, currency);
  el.textContent = full;
  el.title = '';
  el.removeAttribute('aria-label');
  if (el.scrollWidth > el.clientWidth + 1) {
    el.textContent = formatCompact(value, currency);
    el.title = full;
    el.setAttribute('aria-label', full);
  }
}

function renderKpis(income, expense, count, netValue = null) {
  const currency = reportCurrency();
  const net = netValue != null && Number.isFinite(netValue) ? netValue : income - expense;
  lastKpis = { income, expense, count, net };
  const netEl = document.getElementById('a-net');
  if (netEl) {
    setFigureValue(netEl, net, currency);
    netEl.style.color = net >= 0 ? 'var(--pos)' : 'var(--neg)';
  }
  const incomeEl = document.getElementById('a-income');
  setFigureValue(incomeEl, income, currency);
  incomeEl?.classList.toggle('is-neg', income < 0);
  const expEl = document.getElementById('a-expense');
  setFigureValue(expEl, expense, currency);
  const countEl = document.getElementById('a-count');
  if (countEl) countEl.textContent = count == null ? '—' : String(count);
  const scopeEl = document.getElementById('a-count-scope');
  if (scopeEl) scopeEl.textContent = describeRange();
}

async function loadAnalytics(userId) {
  const token = ++loadToken;
  lastTimeline = null;
  charts.forEach(c => destroyChart(c));
  charts = [];

  const params = buildParams();
  const caption = document.getElementById('a-timeline-caption');
  const granularity = params.timelineType.charAt(0) + params.timelineType.slice(1).toLowerCase();
  if (caption) caption.textContent = `${granularity} · ${params.currency} · ${describeRange()}`;

  const rangeForTotals = {
    currency: params.currency,
    startDate: params.startDate ? params.startDate.slice(0, 10) : null,
    endDate: params.endDate ? params.endDate.slice(0, 10) : null,
  };

  const owner = Auth.getUserId();
  const current = () => token === loadToken && !!document.getElementById('a-kpis') && Auth.getUserId() === owner;
  const requestResults = (options = {}) => Promise.allSettled([
    api.get('/query/analytics/category-pie-chart', { ...params, transactionFilter: 'EXPENSE' }, options),
    api.get('/query/analytics/category-pie-chart', { ...params, transactionFilter: 'INCOME' }, options),
    options.cacheOnly
      ? api.get('/query/summary', { ...rangeForTotals, userId, tzOffsetMinutes: -new Date().getTimezoneOffset() }, options).then(normalizeTotals)
      : getTotals(rangeForTotals),
    api.get('/query/analytics/timeline-chart', params, options),
  ]);
  // A complete personal ledger is already local-first. Only probe saved
  // chart snapshots while the initial ledger download is incomplete.
  let saved;
  if (navigator.onLine !== false && localViewAvailable() && !await hasLocalLedgerSnapshot().catch(() => false)) {
    saved = await requestResults({ cacheOnly: true });
    if (!current()) return;
    if (saved.some(result => result.status === 'fulfilled')) renderResults(saved);
    else saved = null;
  }
  if (!current()) return;
  const finish = saved ? beginViewRefresh() : () => {};
  try {
    let results = await requestResults(saved ? { cacheFallback: false } : {});
    if (!current()) return;
    if (saved) results = results.map((result, index) =>
      result.status === 'rejected' && result.reason?.transient && saved[index].status === 'fulfilled' ? saved[index] : result);
    renderResults(results);
  } finally { finish(); }

  function renderResults([expResult, incResult, totalsResult, timelineResult]) {
    if (!current()) return;

    const expPie = expResult.status === 'fulfilled' ? expResult.value : null;
    const incPie = incResult.status === 'fulfilled' ? incResult.value : null;

    if (expPie) mountCategoryList('a-expense-wrap', expPie, 'Smaller categories', 'EXPENSE', rangeForTotals);
    else showError('a-expense-wrap', expResult.reason?.message);

    if (incPie) mountCategoryList('a-income-wrap', incPie, null, 'INCOME', rangeForTotals);
    else showError('a-income-wrap', incResult.reason?.message);

    // The shared totals selector is the single source of truth, so the KPI strip
    // and the Dashboard agree. Pie sums are only a fallback when it is unavailable.
    const totals = totalsResult.status === 'fulfilled' ? totalsResult.value : null;
    const available = !!totals?.available;
    const selector = document.getElementById('a-currency');
    for (const row of totals?.byCurrency || []) {
      if (/^[A-Z]{3}$/.test(row.currency) && !Object.hasOwn(selector.tomselect?.options || {}, row.currency)
        && ![...selector.options].some(option => option.value === row.currency)) {
        const label = currencyLabel(row.currency);
        if (selector.tomselect) selector.tomselect.addOption({ value: row.currency, text: label });
        else selector.add(new Option(label, row.currency));
      }
    }
    if (available || (expPie && incPie)) {
      const incomeTotal = available ? totals.income : sum(incPie.datasets?.[0]?.data);
      const expenseTotal = available ? totals.expense : sum(expPie.datasets?.[0]?.data);
      const netTotal = available ? totals.net : incomeTotal - expenseTotal;
      renderKpis(incomeTotal, expenseTotal, available ? totals.count : null, netTotal);
    } else {
      lastKpis = null;
      for (const id of ['a-net', 'a-income', 'a-expense', 'a-count']) {
        const el = document.getElementById(id);
        if (el) { el.textContent = '—'; el.title = ''; el.removeAttribute('aria-label'); }
      }
    }

    if (timelineResult.status === 'fulfilled') {
      lastTimeline = { timeline: timelineResult.value, timelineType: params.timelineType };
      redrawTimeline();
    } else {
      showError('a-timeline-wrap', timelineResult.reason?.message);
    }
  }
}

function showError(wrapId, message) {
  const wrap = document.getElementById(wrapId);
  if (wrap) wrap.innerHTML = `<p style="color:var(--neg)">${esc(message || 'Could not load this chart.')}</p>`;
}

/**
 * A fixed grid of label / bar / amount / percent. Bar width is the share of the
 * largest category; the percentage is the share of the total.
 */
function mountCategoryList(wrapId, data, foldLabel, kind, filters) {
  const wrap = document.getElementById(wrapId);
  if (!wrap) return;
  const currency = filters.currency;
  const openCategory = category => {
    const query = new URLSearchParams({ category, type: kind, currency, reportable: 'true' });
    if (filters.startDate) query.set('startDate', filters.startDate);
    if (filters.endDate) query.set('endDate', filters.endDate);
    window.navigateTo('transactions', { query: `?${query}` });
  };
  const labels = data?.labels || [];
  const values = data?.datasets?.[0]?.data || [];

  const rows = labels
    .map((label, i) => ({
      label: formatCategory(label),
      raw: label,
      value: Number(values[i]) || 0,
    }))
    .filter(r => r.value !== 0)
    .sort((a, b) => b.value - a.value);

  const total = rows.reduce((sum, r) => sum + r.value, 0);
  if (!rows.length) {
    wrap.innerHTML = `<div class="empty-state" style="padding:32px 0"><p>No activity in this period.</p></div>`;
    return;
  }

  const hasRecoveries = rows.some(r => r.value < 0);
  const hasFractional = rows.some(r => Math.abs(r.value - Math.round(r.value)) >= 0.005);
  const decimals = hasFractional ? 2 : 0;
  const max = Math.max(...rows.map(r => Math.abs(r.value)));
  const top = rows.slice(0, 6);
  const rest = rows.slice(6);
  // Phones show the first five and reveal the rest through "Show all".
  const mobileExtra = rows.slice(5);
  const isIncome = kind === 'INCOME';

  const pctLabel = (pct) => (pct > 0 && pct < 1 ? '<1%' : `${Math.round(pct)}%`);

  const rowHtml = (r, { folded = false } = {}) => {
    const pct = total > 0 ? (r.value / total) * 100 : 0;
    const scale = hasRecoveries ? max : total;
    const width = scale > 0 ? Math.min(100, (Math.abs(r.value) / scale) * 100) : 0;
    const share = r.value < 0 ? 'Recovered' : hasRecoveries ? '—' : pctLabel(pct);
    const description = hasRecoveries ? (r.value < 0 ? ', Recovered' : '') : `, ${share} of total`;
    return `
      <div class="barlist-row ${folded ? 'is-folded' : ''}" ${folded ? 'data-fold' : `data-category="${esc(r.raw)}"`} role="button" tabindex="0" aria-label="${esc(`${r.label}, ${formatMoney(r.value, currency)}${description}`)}">
        <div class="barlist-label"><span>${esc(r.label)}</span></div>
        <div class="barlist-track"><div class="barlist-fill${r.value < 0 ? ' barlist-recovered' : ''}" style="width:${width.toFixed(1)}%"></div></div>
        <div class="barlist-value">${formatMoney(r.value, currency, { decimals })}</div>
        <div class="barlist-pct">${esc(share)}</div>
      </div>`;
  };

  // A dominant "Others" bar is a useless chart. Say what it is and make the
  // fix one click away, rather than leaving a 96% empty column.
  const uncat = rows.find(r => String(r.raw).toUpperCase() === 'OTHERS');
  const uncatShare = uncat && !hasRecoveries && total > 0 ? (uncat.value / total) * 100 : 0;
  const uncatNote = !isIncome && uncatShare >= 40
    ? `<div class="uncat-note">
        <div>
          <strong>${pctLabel(uncatShare)} of spending is in Others.</strong>
          Sort these entries to get a useful breakdown.
          <button type="button" id="a-uncat-btn">Review Others</button>
        </div>
      </div>`
    : '';

  wrap.innerHTML = `
    <div class="barlist ${isIncome ? 'barlist-income' : 'barlist-spending'}">
      ${top.map(r => rowHtml(r)).join('')}
      ${rest.length ? rowHtml({ label: foldLabel || 'Other', value: rest.reduce((s, r) => s + r.value, 0) }, { folded: true }) : ''}
    </div>
    <button type="button" class="barlist-showall" ${rows.length > 5 ? '' : 'hidden'}>Show all ${rows.length} categories</button>
    <div class="barlist-extra ${isIncome ? 'barlist-income' : 'barlist-spending'}" hidden>${mobileExtra.map(r => rowHtml(r)).join('')}</div>
    <div class="barlist-total">Total ${formatMoney(total, currency)}</div>
    <details class="category-values">
      <summary>View full values</summary>
      <div class="table-wrap"><table>
        <caption class="sr-only">${isIncome ? 'Income' : 'Spending'} by category</caption>
        <thead><tr><th scope="col">Category</th><th scope="col">Amount</th></tr></thead>
        <tbody>${rows.map(row => `<tr><th scope="row"><button type="button" class="btn btn-ghost btn-sm" data-category="${esc(row.raw)}">${esc(row.label)}${row.value < 0 ? ' · Recovered' : ''}</button></th><td>${formatMoney(row.value, currency)}</td></tr>`).join('')}</tbody>
      </table></div>
    </details>
    ${uncatNote}`;

  wrap.querySelector('#a-uncat-btn')?.addEventListener('click', () => openCategory('OTHERS'));

  const moreBtn = wrap.querySelector('.barlist-showall');
  const extra = wrap.querySelector('.barlist-extra');
  if (moreBtn && extra) {
    moreBtn.onclick = () => {
      const open = extra.hidden;
      extra.hidden = !open;
      moreBtn.textContent = open ? 'Show less' : `Show all ${rows.length} categories`;
    };
  }

  const openCategoryRow = event => {
    const row = event.target.closest('[data-category]');
    if (!row || (event.type === 'keydown' && (row.matches('button') || !['Enter', ' '].includes(event.key)))) return;
    event.preventDefault();
    openCategory(row.dataset.category);
  };
  wrap.onclick = openCategoryRow;
  wrap.onkeydown = openCategoryRow;

  const folded = wrap.querySelector('[data-fold]');
  if (folded) {
    let expanded = false;
    folded.onclick = () => {
      expanded = !expanded;
      const existing = wrap.querySelector('.barlist-sublist');
      if (existing) { existing.remove(); return; }
      const sub = document.createElement('div');
      sub.className = 'barlist-sublist';
      sub.innerHTML = rest.map(r => rowHtml(r)).join('');
      folded.insertAdjacentElement('afterend', sub);
    };
    folded.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); folded.click(); } };
  }
}

function fillMonthlyGaps(labels, datasets) {
  const months = labels.map(l => /^\d{4}-\d{2}$/.test(String(l)) ? String(l) : null);
  if (months.some(m => m === null)) return { labels, datasets };

  const parse = (m) => { const [y, mo] = m.split('-').map(Number); return y * 12 + (mo - 1); };
  const format = (n) => `${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, '0')}`;
  const points = labels.map((l, i) => ({ idx: parse(l), i })).sort((a, b) => a.idx - b.idx);
  const first = points[0].idx;
  const last = points[points.length - 1].idx;
  if (last - first > 240) return { labels, datasets };

  const denseLabels = [];
  for (let n = first; n <= last; n++) denseLabels.push(format(n));

  const filled = datasets.map(ds => ({
    ...ds,
    data: denseLabels.map(label => {
      const found = points.find(p => format(p.idx) === label);
      return found ? ds.data[found.i] : 0;
    }),
  }));
  return { labels: denseLabels, datasets: filled };
}

function seriesByName(datasets, name) {
  const found = (datasets || []).find(ds => String(ds.label || '').toLowerCase().includes(name));
  return found ? found.data.map(v => Number(v) || 0) : null;
}

function mountTimeline(wrapId, canvasId, timeline, timelineType) {
  const wrap = document.getElementById(wrapId);
  if (!wrap) return;
  if (!timeline?.labels?.length || !timeline.datasets) {
    wrap.innerHTML = `<div class="empty-state" style="padding:40px 0"><p>No timeline data for this period.</p></div>`;
    return;
  }

  const filled = timelineType === 'MONTHLY'
    ? fillMonthlyGaps(timeline.labels, timeline.datasets)
    : { labels: timeline.labels, datasets: timeline.datasets };

  const income = seriesByName(filled.datasets, 'income') || filled.labels.map(() => 0);
  const expense = seriesByName(filled.datasets, 'expense') || filled.labels.map(() => 0);
  const rawLabels = filled.labels;
  if (!income.some(Boolean) && !expense.some(Boolean)) {
    wrap.innerHTML = '<div class="empty-state"><p>No income or spending in this period.</p></div>';
    return;
  }

  const net = rawLabels.map((_, i) => (income[i] || 0) - (expense[i] || 0));
  const labels = timelineType === 'MONTHLY' ? rawLabels.map(formatMonth) : rawLabels;

  const summaryText = labels.map((label, i) =>
    `${label}: income ${formatMoney(income[i] || 0, reportCurrency())}, expenses ${formatMoney(expense[i] || 0, reportCurrency())}, net ${formatMoney(net[i] || 0, reportCurrency())}`
  ).join('. ');
  wrap.innerHTML = `
    <canvas id="${canvasId}" role="img" aria-describedby="a-timeline-summary" aria-label="Grouped bars of income and expenses over time"></canvas>
    <p class="sr-only" id="a-timeline-summary">${esc(summaryText)}</p>`;
  const chart = createBarChart(document.getElementById(canvasId), {
    labels, income, expense, net,
    currency: reportCurrency(),
    mobile: window.matchMedia?.('(max-width: 880px)').matches,
    showIncome, showExpense, showNet,
  });
  charts.push(chart);
}

function redrawTimeline() {
  if (!lastTimeline) return;
  charts.forEach(destroyChart);
  charts = [];
  const { timeline, timelineType } = lastTimeline;
  mountTimeline('a-timeline-wrap', 'a-timeline-chart', timeline, timelineType);
}

function wireLegend() {
  const legend = document.getElementById('a-legend');
  legend.querySelectorAll('[data-series]').forEach(btn => {
    btn.onclick = () => {
      const enabled = btn.getAttribute('aria-pressed') !== 'true';
      if (!enabled && legend.querySelectorAll('[aria-pressed="true"]').length === 1) return;
      if (btn.dataset.series === 'income') showIncome = enabled;
      else if (btn.dataset.series === 'expense') showExpense = enabled;
      else showNet = enabled;
      btn.classList.toggle('is-on', enabled);
      btn.setAttribute('aria-pressed', String(enabled));
      redrawTimeline();
    };
  });
}
