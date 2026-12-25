import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// Model the encrypted native bridge at the API boundary; the real SQLite
// projection/restart test lives in offline-ledger.test.js.
const ledger = vi.hoisted(() => ({
  analytics: vi.fn(), readThrough: vi.fn(), hasSnapshot: vi.fn(), summary: vi.fn(), kick: vi.fn(),
}));
vi.mock('../js/utils/offline-ledger.js', async importOriginal => ({
  ...await importOriginal(), createOfflineLedger: () => ledger,
}));
let api, Auth;
beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android', Plugins: {} };
  ({ api, Auth } = await import('../js/utils/api.js'));
  Auth.save({ token: 'test-token', userId: 'owner', email: 'owner@example.test' });
});
afterEach(() => {
  Auth.clear();
  delete window.Capacitor;
});

it('uses the downloaded native ledger for every chart with the device IANA zone', async () => {
  const params = {
    userId: 'owner', currency: 'INR', timelineType: 'DAILY',
    tzOffsetMinutes: -new Date().getTimezoneOffset(),
    startDate: '2026-12-01T00:00:00', endDate: '2026-12-08T23:59:59.999',
  };
  const projected = { localProjection: true };
  ledger.analytics.mockResolvedValue(projected);
  for (const [path, extra] of [
    ['/query/analytics/timeline-chart', {}],
    ['/query/analytics/category-pie-chart', { transactionFilter: 'INCOME' }],
    ['/query/analytics/category-pie-chart', { transactionFilter: 'EXPENSE' }],
    ['/query/analytics/comprehensive', {}],
  ]) {
    await expect(api.get(path, { ...params, ...extra })).resolves.toEqual(projected);
    expect(ledger.analytics).toHaveBeenLastCalledWith('owner', path, expect.objectContaining({
      ...params, ...extra, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      startUtc: expect.stringMatching(/Z$/), endUtc: expect.stringMatching(/Z$/),
    }), 'INR');
  }
  expect(ledger.readThrough).not.toHaveBeenCalled();
  expect(global.fetch).not.toHaveBeenCalled();
});

it('falls back to exact native snapshots when the first complete ledger is missing', async () => {
  const savedChart = { labels: ['SALARY'], datasets: [{ data: [123] }] };
  ledger.analytics.mockResolvedValue(undefined);
  ledger.readThrough.mockResolvedValue(savedChart);
  await expect(api.get('/query/analytics/category-pie-chart', { transactionFilter: 'INCOME' })).resolves.toEqual(savedChart);
  expect(ledger.readThrough).toHaveBeenCalledWith('owner', expect.stringContaining('transactionFilter=INCOME'), expect.any(Function), { cacheFallback: true });
  ledger.hasSnapshot.mockResolvedValue(false);
  await expect(api.get('/query/summary')).resolves.toEqual(savedChart);
  expect(ledger.summary).not.toHaveBeenCalled();
});
