/* ═══════════════════════════════════════════════════════════════════════════
   totals.js — One source of truth for Earned / Spent / Net.
   Every screen that shows a total asks this module, so the Dashboard,
   Analytics and Insights copy cannot drift apart. The backend summary
   excludes money movements and subtracts linked expense recoveries, so every
   screen uses the same reporting policy.
   ═══════════════════════════════════════════════════════════════════════════ */
import { api, Auth } from './api.js';

const CACHE_TTL_MS = 60_000;
const cache = new Map();
let cacheGeneration = 0;

export const PERIODS = [
  { id: 'month', label: 'This month' },
  { id: 'last', label: 'Last month' },
  { id: 'quarter', label: 'Last 3 months' },
  { id: 'halfyear', label: 'Last 6 months' },
  { id: 'all', label: 'All time' },
];

function isoDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function startOfMonth(now, offset = 0) {
  return new Date(now.getFullYear(), now.getMonth() + offset, 1);
}

function endOfMonth(now, offset = 0) {
  return new Date(now.getFullYear(), now.getMonth() + offset + 1, 0);
}

/** Resolved date range for a dashboard/analytics period. */
export function periodRange(period) {
  const now = new Date();
  if (period === 'all' || !period) return {};
  if (period === 'month') {
    return { startDate: isoDate(startOfMonth(now)), endDate: isoDate(endOfMonth(now)) };
  }
  if (period === 'last') {
    return { startDate: isoDate(startOfMonth(now, -1)), endDate: isoDate(endOfMonth(now, -1)) };
  }
  if (period === 'halfyear') {
    return { startDate: isoDate(startOfMonth(now, -5)), endDate: isoDate(endOfMonth(now, 0)) };
  }
  return { startDate: isoDate(startOfMonth(now, -2)), endDate: isoDate(endOfMonth(now, 0)) };
}

// Keep the Analytics screen and fallback download on the same date presets.
export const ANALYTICS_PRESETS = ['ALL', 'LAST7', 'MONTH', 'LASTMONTH', 'QUARTER', 'HALF_YEAR', 'YEAR'];
export function analyticsPreset(preset, now = new Date()) {
  const granularity = { ALL: 'YEARLY', LAST7: 'DAILY', MONTH: 'DAILY', LASTMONTH: 'DAILY' };
  const monthOffsets = { MONTH: 0, LASTMONTH: -1, QUARTER: -2, HALF_YEAR: -5 };
  let range = {};
  if (preset === 'LAST7') {
    range = {
      startDate: isoDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6)),
      endDate: isoDate(now),
    };
  } else if (preset === 'YEAR') {
    range = { startDate: isoDate(new Date(now.getFullYear(), 0, 1)), endDate: isoDate(new Date(now.getFullYear(), 11, 31)) };
  } else if (Object.hasOwn(monthOffsets, preset)) {
    range = {
      startDate: isoDate(startOfMonth(now, monthOffsets[preset])),
      endDate: isoDate(endOfMonth(now, preset === 'LASTMONTH' ? -1 : 0)),
    };
  }
  return { range, timelineType: granularity[preset] || 'MONTHLY' };
}

/**
 * The same range, formatted for endpoints that bind LocalDateTime (for
 * example /query/analytics/category-pie-chart). periodRange() returns bare dates,
 * which those endpoints reject with 400.
 */
export function periodRangeDateTime(period) {
  const { startDate, endDate } = periodRange(period);
  const range = {};
  if (startDate) range.startDate = `${startDate}T00:00:00`;
  if (endDate) range.endDate = `${endDate}T23:59:59.999`;
  return range;
}

/**
 * The period a comparison is measured against.
 * The current month is compared like-for-like: day 1 to today against day 1
 * to the same day of the previous month, never a full month.
 */
export function previousRange(period) {
  const now = new Date();
  if (period === 'all' || !period) return null;
  if (period === 'month') {
    const prevEnd = endOfMonth(now, -1);
    const sameDay = Math.min(now.getDate(), prevEnd.getDate());
    return {
      startDate: isoDate(startOfMonth(now, -1)),
      endDate: isoDate(new Date(prevEnd.getFullYear(), prevEnd.getMonth(), sameDay)),
    };
  }
  if (period === 'last') {
    return { startDate: isoDate(startOfMonth(now, -2)), endDate: isoDate(endOfMonth(now, -2)) };
  }
  if (period === 'halfyear') {
    return { startDate: isoDate(startOfMonth(now, -11)), endDate: isoDate(endOfMonth(now, -6)) };
  }
  return { startDate: isoDate(startOfMonth(now, -5)), endDate: isoDate(endOfMonth(now, -2)) };
}

export function periodHeading(period) {
  const now = new Date();
  if (period === 'month') return now.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
  if (period === 'last') {
    return new Date(now.getFullYear(), now.getMonth() - 1, 1)
      .toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
  }
  if (period === 'quarter') return 'Last 3 months';
  if (period === 'halfyear') return 'Last 6 months';
  return 'All time';
}

/** Scope label used under generated panels. */
export function periodScopeLabel(period) {
  if (period === 'month') {
    return new Date().toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
  }
  if (period === 'last') {
    return new Date(new Date().getFullYear(), new Date().getMonth() - 1, 1)
      .toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
  }
  if (period === 'quarter') return 'the last 3 months';
  if (period === 'halfyear') return 'the last 6 months';
  return 'all time';
}

/** The period the comparison names, e.g. "the same days in October". */
export function comparisonLabel(period) {
  const now = new Date();
  if (period === 'month') {
    return `the same days in ${new Date(now.getFullYear(), now.getMonth() - 1, 1)
      .toLocaleDateString('en-IN', { month: 'long' })}`;
  }
  if (period === 'last') {
    return new Date(now.getFullYear(), now.getMonth() - 2, 1)
      .toLocaleDateString('en-IN', { month: 'long' });
  }
  if (period === 'quarter') return 'the previous 3 months';
  if (period === 'halfyear') return 'the previous 6 months';
  return 'the previous period';
}

export function normalizeTotals(summary, currency = Auth.getDefaultCurrency()) {
  const available = summary
    && !Array.isArray(summary)
    && (summary.totalIncome != null || summary.totalExpense != null || summary.netBalance != null);
  const income = Number(summary?.totalIncome) || 0;
  const expense = Number(summary?.totalExpense) || 0;
  const net = summary?.netBalance != null ? Number(summary.netBalance) : income - expense;
  return {
    income,
    expense,
    net,
    count: Number(summary?.totalCount) || 0,
    currency: String(summary?.currency || currency || 'INR').toUpperCase(),
    ...(Array.isArray(summary?.byCurrency) ? { byCurrency: summary.byCurrency } : {}),
    available,
  };
}

export function emptyTotals(currency = Auth.getDefaultCurrency()) {
  return {
    income: 0, expense: 0, net: 0, count: 0,
    currency: String(currency || 'INR').toUpperCase(), available: false,
  };
}

function rangeKey({ startDate, endDate }) {
  return `${startDate || 'MIN'}:${endDate || 'MAX'}`;
}

/**
 * Fetch the shared totals for a period id or an explicit date range.
 * Identical ranges share a short-lived cache and in-flight request, guarded
 * by cacheGeneration so late responses from before an invalidation cannot stick.
 */
export async function getTotals({ period = null, startDate = null, endDate = null, currency = null, force = false } = {}) {
  const userId = Auth.getUserId();
  if (!userId) return emptyTotals();
  let start = startDate;
  let end = endDate;
  if (period) ({ startDate: start, endDate: end } = periodRange(period));
  const tzOffsetMinutes = -new Date().getTimezoneOffset();
  const key = `${userId}:${currency || Auth.getDefaultCurrency()}:${tzOffsetMinutes}:${rangeKey({ startDate: start, endDate: end })}`;
  const now = Date.now();
  const hit = cache.get(key);
  if (!force && hit && hit.generation === cacheGeneration && now - hit.at < CACHE_TTL_MS) {
    return hit.promise;
  }

  const generation = cacheGeneration;
  const params = { userId, tzOffsetMinutes };
  if (currency) params.currency = currency;
  if (start) params.startDate = start;
  if (end) params.endDate = end;
  const promise = api.get('/query/summary', params)
    .then(summary => {
      if (generation !== cacheGeneration) cache.delete(key);
      return normalizeTotals(summary);
    })
    .catch(err => {
      cache.delete(key);
      throw err;
    });
  cache.set(key, { at: now, generation, promise });
  return promise;
}

export function clearTotalsCache() {
  cacheGeneration++;
  cache.clear();
}

window.addEventListener('mobile-ledger-change', clearTotalsCache);
window.addEventListener('varavu-live-update', clearTotalsCache);
window.addEventListener('auth-change', clearTotalsCache);
