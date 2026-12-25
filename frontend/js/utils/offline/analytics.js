/* ═══════════════════════════════════════════════════════════════════════════
   offline/analytics.js — Local personal analytics matching query-service/analytics.rs
   Computes category pie charts, timelines (DAILY/WEEKLY/MONTHLY/YEARLY), and
   comprehensive summaries from the synced offline ledger + pending edits.
   ═══════════════════════════════════════════════════════════════════════════ */
import { formatCents, isRecovery, ledgerSummary, parseCents, reportType } from '../ledger-summary.js';
import { instant } from '../ledger-time.js';

export const LOCAL_ANALYTICS_PATHS = new Set([
  '/query/analytics/category-pie-chart',
  '/query/analytics/timeline-chart',
  '/query/analytics/comprehensive',
]);

function dataset(label, data) {
  return { label, data, backgroundColor: null, borderColor: null, borderWidth: 1 };
}

function centsToNumber(cents) {
  return Number(formatCents(cents));
}

function isoWeekLabel(shiftedUtc) {
  // ISO 8601 week numbering matching PostgreSQL IYYY-"W"IW.
  const date = new Date(Date.UTC(
    shiftedUtc.getUTCFullYear(), shiftedUtc.getUTCMonth(), shiftedUtc.getUTCDate(),
  ));
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((date - yearStart) / 86_400_000) + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

function bucketLabel(createdAt, timelineType, tzOffsetMinutes, formatter) {
  const instantDate = instant(createdAt);
  const offset = Math.max(-1080, Math.min(1080, Number(tzOffsetMinutes || 0)));
  let shifted = new Date(instantDate.getTime() + offset * 60_000);
  if (formatter) {
    // Use the actual offset at the instant of each entry (including DST),
    // matching Query's timezone(zone, created_at AT TIME ZONE 'UTC').
    const parts = Object.fromEntries(formatter.formatToParts(instantDate)
      .filter(part => part.type !== 'literal').map(part => [part.type, Number(part.value)]));
    shifted = new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
  }
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  switch (timelineType) {
    case 'DAILY': return `${year}-${month}-${day}`;
    case 'WEEKLY': return isoWeekLabel(shifted);
    case 'YEARLY': return String(year);
    default: return `${year}-${month}`;
  }
}

export function categoryPieChart(entries, params = {}, defaultCurrency = 'INR') {
  const currency = String(params.currency || defaultCurrency || 'INR').toUpperCase();
  const filter = params.transactionFilter ? String(params.transactionFilter).toUpperCase() : 'EXPENSE';
  const totals = new Map();
  for (const entry of entries) {
    if (String(entry.currency || '').toUpperCase() !== currency) continue;
    const type = reportType(entry);
    if (!type || type !== filter) continue;
    const cents = parseCents(entry);
    const delta = isRecovery(entry) ? -cents : cents;
    totals.set(entry.category, (totals.get(entry.category) || 0n) + delta);
  }
  const rows = [...totals.entries()].sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : a[0].localeCompare(b[0])));
  const hasNegative = rows.some(([, amount]) => amount < 0n);
  const labels = rows.map(([category]) => category);
  const data = rows.map(([, amount]) => centsToNumber(amount));
  const title = params.transactionFilter ? `${filter} Category Distribution` : 'Category Distribution';
  return {
    chartType: hasNegative ? 'bar' : 'pie',
    title,
    currency,
    labels,
    datasets: [dataset('Amount', data)],
    localProjection: true,
  };
}

export function timelineChart(entries, params = {}, defaultCurrency = 'INR') {
  const currency = String(params.currency || defaultCurrency || 'INR').toUpperCase();
  const kind = String(params.timelineType || 'MONTHLY').toUpperCase();
  const names = { DAILY: 'Daily', WEEKLY: 'Weekly', YEARLY: 'Yearly', MONTHLY: 'Monthly' };
  const name = names[kind] || 'Monthly';
  const tzOffsetMinutes = params.tzOffsetMinutes ?? 0;
  const formatter = params.timeZone ? new Intl.DateTimeFormat('en-US', {
    timeZone: params.timeZone, calendar: 'gregory', numberingSystem: 'latn',
    year: 'numeric', month: '2-digit', day: '2-digit',
  }) : null;
  const buckets = new Map();

  for (const entry of entries) {
    if (String(entry.currency || '').toUpperCase() !== currency) continue;
    const type = reportType(entry);
    if (!type || !entry.createdAt) continue;
    const label = bucketLabel(entry.createdAt, kind, tzOffsetMinutes, formatter);
    const cents = parseCents(entry);
    const bucket = buckets.get(label) || { income: 0n, expense: 0n };
    if (isRecovery(entry)) bucket.expense -= cents;
    else if (type === 'INCOME') bucket.income += cents;
    else bucket.expense += cents;
    buckets.set(label, bucket);
  }

  const ordered = [...buckets.entries()].sort(([a], [b]) => a.localeCompare(b));
  const labels = ordered.map(([label]) => label);
  const filter = params.transactionFilter ? String(params.transactionFilter).toUpperCase() : null;
  const datasets = [];
  if (!filter || filter === 'INCOME') {
    datasets.push(dataset('Income', ordered.map(([, b]) => centsToNumber(b.income))));
  }
  if (!filter || filter === 'EXPENSE') {
    datasets.push(dataset('Expense', ordered.map(([, b]) => centsToNumber(b.expense))));
  }
  return {
    chartType: 'line',
    title: `${filter ? `${filter} ` : ''}${name} Transaction Trends`,
    currency,
    labels,
    datasets,
    localProjection: true,
  };
}

export function comprehensiveAnalytics(entries, params = {}, defaultCurrency = 'INR') {
  const currency = String(params.currency || defaultCurrency || 'INR').toUpperCase();
  const baseParams = { ...params, currency };
  delete baseParams.transactionFilter;
  const totals = ledgerSummary(entries, currency);
  return {
    totalIncome: totals.totalIncome,
    totalExpense: totals.totalExpense,
    netAmount: totals.netBalance,
    currency: totals.currency,
    byCurrency: totals.byCurrency,
    incomeByCategory: categoryPieChart(entries, { ...baseParams, transactionFilter: 'INCOME' }, currency),
    expenseByCategory: categoryPieChart(entries, { ...baseParams, transactionFilter: 'EXPENSE' }, currency),
    timelineTrends: timelineChart(entries, baseParams, currency),
    recentTransactions: entries.slice(0, 10),
    transactionCount: totals.totalCount,
    localProjection: true,
  };
}

export function localAnalytics(path, entries, params = {}, defaultCurrency = 'INR') {
  if (path === '/query/analytics/category-pie-chart') return categoryPieChart(entries, params, defaultCurrency);
  if (path === '/query/analytics/timeline-chart') return timelineChart(entries, params, defaultCurrency);
  if (path === '/query/analytics/comprehensive') return comprehensiveAnalytics(entries, params, defaultCurrency);
  return undefined;
}
