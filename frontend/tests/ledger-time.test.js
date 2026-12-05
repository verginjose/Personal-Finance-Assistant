// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { instant, localDate, transactionTime, reportBounds } from '../js/utils/ledger-time.js';

afterEach(() => { vi.unstubAllEnvs(); });
it('keeps legacy UTC instants and original edit timestamps', () => {
  expect(instant('2026-12-04T18:28:00').toISOString()).toBe('2026-12-04T18:28:00.000Z');
  const original = '2026-12-04T18:28:00.123456Z';
  expect(transactionTime(localDate(original), original, new Date('2099-01-01'))).toBe(original);
  expect(() => instant('not a timestamp')).toThrow('Invalid');
});
it('uses local calendar dates in IST and captures backdated midnight', () => {
  vi.stubEnv('TZ', 'Asia/Kolkata');
  const now = new Date('2026-12-04T18:31:00Z');
  expect(localDate(now)).toBe('2026-12-05');
  expect(transactionTime('2026-12-04', null, now)).toBe('2026-12-03T18:30:00.000Z');
});
it('resolves DST day boundaries independently and supports negative offsets', () => {
  vi.stubEnv('TZ', 'America/New_York');
  expect(localDate('2026-12-05T00:01:00Z')).toBe('2026-12-04');
  const range = reportBounds({ startDate:'2026-03-08',endDate:'2026-03-08',tzOffsetMinutes:-new Date().getTimezoneOffset() });
  expect(instant(range.endUtc)-instant(range.startUtc)).toBe(23*3600000);
});
it('keeps a receipt calendar date in a negative UTC zone', () => {
  vi.stubEnv('TZ', 'America/Los_Angeles');
  expect(localDate('2026-12-04')).toBe('2026-12-04');
  expect(transactionTime('2026-12-04','2026-12-04',new Date('2026-12-05'),true)).toBe('2026-12-04T08:00:00.000Z');
});
