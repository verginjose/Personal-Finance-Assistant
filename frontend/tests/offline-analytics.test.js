import { describe, expect, it, vi } from 'vitest';
import {
  categoryPieChart, comprehensiveAnalytics, timelineChart,
} from '../js/utils/offline/analytics.js';
import { createWebLedger } from '../js/utils/offline/web-ledger.js';
import { PERIODS, periodRange, previousRange } from '../js/utils/totals.js';

const owner = 'u-1';

function memoryStore() {
  const domains = new Map();
  return async (_owner, domain, apply) => {
    const current = domains.get(domain) ?? null;
    if (!apply) return current;
    const { state, value } = await apply(current);
    domains.set(domain, state);
    return value;
  };
}

const sixMonthEntries = [
  { id: 1, userId: owner, name: 'Salary Jul', amount: '50000.00', currency: 'INR', type: 'INCOME', category: 'SALARY', createdAt: '2026-07-05T04:00:00Z' },
  { id: 2, userId: owner, name: 'Rent Jul', amount: '15000.00', currency: 'INR', type: 'EXPENSE', category: 'HOUSING', createdAt: '2026-07-06T04:00:00Z' },
  { id: 3, userId: owner, name: 'Groceries Aug', amount: '4200.50', currency: 'INR', type: 'EXPENSE', category: 'FOOD', createdAt: '2026-08-12T10:00:00Z' },
  { id: 4, userId: owner, name: 'Refund Aug', amount: '200.50', currency: 'INR', type: 'INCOME', transactionKind: 'REFUND', category: 'FOOD', createdAt: '2026-08-14T10:00:00Z' },
  { id: 5, userId: owner, name: 'Transfer Sep', amount: '10000.00', currency: 'INR', type: 'EXPENSE', transactionKind: 'TRANSFER', category: 'OWN_ACCOUNT_TRANSFER', createdAt: '2026-09-01T10:00:00Z' },
  { id: 6, userId: owner, name: 'Flights Oct', amount: '8500.00', currency: 'INR', type: 'EXPENSE', category: 'TRAVEL', createdAt: '2026-10-18T12:00:00Z' },
  { id: 7, userId: owner, name: 'Dinner Nov', amount: '1800.00', currency: 'INR', type: 'EXPENSE', category: 'FOOD', createdAt: '2026-11-30T19:00:00Z' }, // 2026-12-01 00:30 IST
  { id: 8, userId: owner, name: 'Salary Dec', amount: '52000.00', currency: 'INR', type: 'INCOME', category: 'SALARY', createdAt: '2026-12-05T04:00:00Z' },
  { id: 9, userId: owner, name: 'USD SaaS', amount: '20.00', currency: 'USD', type: 'EXPENSE', category: 'UTILITIES', createdAt: '2026-12-10T04:00:00Z' },
];

describe('local offline analytics engine', () => {
  it('computes category distributions matching reporting rules (refunds subtract, transfers excluded)', () => {
    const pie = categoryPieChart(sixMonthEntries, { currency: 'INR', transactionFilter: 'EXPENSE' }, 'INR');
    expect(pie.chartType).toBe('pie');
    expect(pie.currency).toBe('INR');
    expect(pie.labels).toEqual(['HOUSING', 'TRAVEL', 'FOOD']);
    expect(pie.datasets[0].data).toEqual([15000, 8500, 5800]);
  });

  it('buckets monthly timelines in the user local timezone across 6 months', () => {
    const chart = timelineChart(sixMonthEntries, {
      currency: 'INR', timelineType: 'MONTHLY', tzOffsetMinutes: 330,
    }, 'INR');
    // Entry 7 (2026-11-30T19:00:00Z) shifts to 2026-12-01 in IST (+05:30).
    expect(chart.labels).toEqual(['2026-07', '2026-08', '2026-10', '2026-12']);
    expect(chart.datasets[0]).toMatchObject({ label: 'Income', data: [50000, 0, 0, 52000] });
    expect(chart.datasets[1]).toMatchObject({ label: 'Expense', data: [15000, 4000, 8500, 1800] });
  });

  it('uses the actual IANA time zone for historical entries across DST', () => {
    const entries = [
      { ...sixMonthEntries[0], id: 100, amount: '20.00', createdAt: '2026-07-01T04:30:00Z' },
      { ...sixMonthEntries[1], id: 101, amount: '10.00', createdAt: '2026-12-01T04:30:00Z' },
    ];
    const params = { currency: 'INR', timeZone: 'America/New_York', tzOffsetMinutes: -300 };
    const daily = timelineChart(entries, { ...params, timelineType: 'DAILY' });
    expect(daily.labels).toEqual(['2026-07-01', '2026-11-30']);
    expect(daily.datasets.map(ds => ds.data)).toEqual([[20, 0], [0, 10]]);
    const monthly = timelineChart(entries, { ...params, timelineType: 'MONTHLY' });
    expect(monthly.labels).toEqual(['2026-07', '2026-11']);
    const weekly = timelineChart(entries, { ...params, timelineType: 'WEEKLY' });
    expect(weekly.labels).toEqual(['2026-W27', '2026-W49']);
  });

  it('supports WEEKLY, DAILY, and YEARLY timelines and comprehensive analytics', () => {
    const weekly = timelineChart(sixMonthEntries, { currency: 'INR', timelineType: 'WEEKLY', tzOffsetMinutes: 0 }, 'INR');
    expect(weekly.labels.every((l) => /^\d{4}-W\d{2}$/.test(l))).toBe(true);
    const yearly = timelineChart(sixMonthEntries, { currency: 'INR', timelineType: 'YEARLY', tzOffsetMinutes: 0 }, 'INR');
    expect(yearly.labels).toEqual(['2026']);

    const full = comprehensiveAnalytics(sixMonthEntries, { currency: 'INR', timelineType: 'MONTHLY', tzOffsetMinutes: 330 }, 'INR');
    expect(full.totalIncome).toBe('102000.00');
    expect(full.totalExpense).toBe('29300.00');
    expect(full.netAmount).toBe('72700.00');
    expect(full.expenseByCategory.labels).toEqual(['HOUSING', 'TRAVEL', 'FOOD']);
    expect(full.incomeByCategory.labels).toEqual(['SALARY']);
  });

  it('exposes Last 6 months period with a 6-month range and previous 6-month comparison', () => {
    expect(PERIODS.some((p) => p.id === 'halfyear')).toBe(true);
    const cur = periodRange('halfyear');
    const prev = previousRange('halfyear');
    const start = new Date(`${cur.startDate}T00:00:00`);
    const end = new Date(`${cur.endDate}T00:00:00`);
    const monthSpan = (end.getFullYear() - start.getFullYear()) * 12 + (end.getMonth() - start.getMonth()) + 1;
    expect(monthSpan).toBe(6);
    expect(prev.endDate < cur.startDate).toBe(true);
  });

  it('serves offline analytics from web ledger including unsynced offline edits', async () => {
    const store = memoryStore();
    const transport = vi.fn(async (_o, _m, path, opts) => {
      if (path === '/query/ledger/snapshot' && opts?.params?.probe) {
        return { outboxProtocol: 1, snapshot: 'snap-6m' };
      }
      return { outboxProtocol: 1, snapshot: 'snap-6m', content: sixMonthEntries, next: null };
    });
    const originalLocks = navigator.locks;
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: { request: (_name, _opts, fn) => fn({}) },
    });
    try {
      const ledger = createWebLedger({ store, transport, onChange: vi.fn() });
      await ledger.sync(owner);
      const callsBefore = transport.mock.calls.length;

      // Add an offline expense in December and verify analytics immediately reflects it with zero network calls.
      await ledger.enqueue(owner, 'create', {
        name: 'Offline snack', amount: '200.00', currency: 'INR', type: 'EXPENSE',
        category: 'FOOD', createdAt: '2026-12-12T10:00:00Z',
      });
      const pie = await ledger.read(owner, '/query/analytics/category-pie-chart', {
        startDate: '2026-07-01T00:00:00', endDate: '2026-12-31T23:59:59.999',
        currency: 'INR', transactionFilter: 'EXPENSE', tzOffsetMinutes: 330,
      }, 'INR');
      expect(transport.mock.calls.length).toBe(callsBefore);
      expect(pie.labels).toEqual(['HOUSING', 'TRAVEL', 'FOOD']);
      expect(pie.datasets[0].data).toEqual([15000, 8500, 6000]);

      const timeline = await ledger.read(owner, '/query/analytics/timeline-chart', {
        startDate: '2026-07-01T00:00:00', endDate: '2026-12-31T23:59:59.999',
        currency: 'INR', timelineType: 'MONTHLY', tzOffsetMinutes: 330,
      }, 'INR');
      expect(timeline.labels).toEqual(['2026-07', '2026-08', '2026-10', '2026-12']);
      expect(timeline.datasets[1].data).toEqual([15000, 4000, 8500, 2000]);
      const december = {
        startDate: '2026-12-01T00:00:00', endDate: '2026-12-31T23:59:59.999',
        startUtc: '2026-11-30T18:30:00Z', endUtc: '2026-12-31T18:30:00Z',
        currency: 'INR', timelineType: 'DAILY', timeZone: 'Asia/Kolkata', tzOffsetMinutes: 330,
      };
      const [income, expense, daily] = await Promise.all([
        ledger.read(owner, '/query/analytics/category-pie-chart', { ...december, transactionFilter: 'INCOME' }),
        ledger.read(owner, '/query/analytics/category-pie-chart', { ...december, transactionFilter: 'EXPENSE' }),
        ledger.read(owner, '/query/analytics/timeline-chart', december),
      ]);
      expect(income.datasets[0].data).toEqual([52000]);
      expect(expense.datasets[0].data).toEqual([2000]);
      expect(daily.labels).toEqual(['2026-12-01', '2026-12-05', '2026-12-12']);
      expect(transport.mock.calls.length).toBe(callsBefore);
    } finally {
      Object.defineProperty(navigator, 'locks', { configurable: true, value: originalLocks });
    }
  });
});
