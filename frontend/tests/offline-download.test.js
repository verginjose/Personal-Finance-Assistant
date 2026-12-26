import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ owner: 'one', native: false, unlocked: true, get: vi.fn(), prepare: vi.fn() }));
vi.mock('../js/utils/api.js', () => ({
  api: { get: state.get },
  Auth: { getUserId: () => state.owner, getDefaultCurrency: () => 'INR' },
  isNativeMobile: () => state.native,
  webOfflineUnlocked: () => state.unlocked,
  mobileLedgerStatus: async () => ({ complete: true, lastSync: 1 }),
  prepareLockedWebDownload: state.prepare,
}));
let download;
let online;
let visible;
const groups = [
  { id: 5, currentUserStatus: 'ACCEPTED' },
  { id: 6, currentUserStatus: 'ACCEPTED' },
];
const ok = (path, params) => path === '/query/groups' ? groups
  : path === '/query/goals' ? []
  : path.endsWith('/expenses') ? { totalPages: 3, content: [] }
  : { totalPages: 1 };
const miss = () => Object.assign(new Error('Network lost'), { transient: true });

beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  Object.assign(state, { owner: 'one', native: false, unlocked: true });
  online = true;
  visible = true;
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online);
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visible ? 'visible' : 'hidden');
  state.prepare.mockReset().mockResolvedValue(null);
  state.get.mockReset().mockImplementation(async (path, params) => ok(path, params));
  ({ downloadOfflineData: download } = await import('../js/utils/offline-download.js'));
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe.each(['web', 'android'])('%s offline downloads', platform => {
  it('downloads core group screens first and resumes a failed request without redownloading the list', async () => {
    state.native = platform === 'android';
    state.unlocked = !state.native;
    let failed = false;
    state.get.mockImplementation(async (path, params, options) => {
      expect(options.cacheFallback).toBe(false);
      if (path === '/query/groups/5/balances' && !failed) {
        failed = true;
        throw miss();
      }
      return ok(path, params);
    });

    await download();
    expect(state.get.mock.calls[0][0]).toBe('/query/groups');
    expect(state.get.mock.calls.some(([path]) => path === '/query/groups/5/balances')).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    const requests = state.get.mock.calls;
    expect(requests.filter(([path]) => path === '/query/groups')).toHaveLength(1);
    expect(requests.filter(([path]) => path === '/query/groups/5/balances')).toHaveLength(2);
    expect(requests.findIndex(([path, params]) => path === '/query/groups/6/expenses' && params.page === 0))
      .toBeLessThan(requests.findIndex(([path, params]) => path === '/query/groups/5/expenses' && params.page === 1));
    expect(requests.some(([path, params]) => path === '/query/groups/6/expenses' && params.page === 2)).toBe(true);
  });
});

it('pauses while hidden and resumes the same queue when visible', async () => {
  state.get.mockImplementation(async (path, params) => {
    if (path === '/query/groups/5/members') visible = false;
    return ok(path, params);
  });
  await download();
  const count = state.get.mock.calls.length;
  await vi.advanceTimersByTimeAsync(120_000);
  expect(state.get).toHaveBeenCalledTimes(count);
  visible = true;
  await download();
  expect(state.get.mock.calls.filter(([path]) => path === '/query/groups')).toHaveLength(1);
  expect(state.get.mock.calls.some(([path, params]) => path === '/query/groups/6/expenses' && params.page === 2)).toBe(true);
});

it('never resumes another account’s queued requests', async () => {
  state.get.mockImplementation(async (path, params) => {
    if (path === '/query/groups/5/balances' && params.userId === 'one') {
      online = false;
      throw miss();
    }
    return ok(path, params);
  });
  await download();
  state.owner = 'two';
  online = true;
  state.get.mockClear();
  await download({ force: true });
  expect(state.get.mock.calls[0]).toEqual(['/query/groups', { userId: 'two' }, { cacheFallback: false }]);
  expect(state.get.mock.calls.every(([, params]) => params.userId === 'two')).toBe(true);
});

it('continues after the bounded request budget instead of restarting a big group history', async () => {
  state.get.mockImplementation(async (path, params) => path === '/query/groups' ? [groups[0]]
    : path.endsWith('/expenses') ? { totalPages: 310, content: [] } : ok(path, params));
  await download();
  expect(state.get).toHaveBeenCalledTimes(300);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(state.get.mock.calls.filter(([path]) => path === '/query/groups')).toHaveLength(1);
  expect(state.get.mock.calls.some(([path, params]) => path === '/query/groups/5/expenses' && params.page === 309)).toBe(true);
});

it('downloads and seals confirmed data without opening the locked vault, then refreshes periodically', async () => {
  state.unlocked = false;
  const read = vi.fn(async (path, params) => ok(path, params));
  const ledger = vi.fn(async () => {});
  const stage = vi.fn(async () => {});
  state.prepare.mockResolvedValue({
    read, ledger, stage,
    record: (path, params, capturedAt, value) => ({ path, params, capturedAt, value, key: path + JSON.stringify(params) }),
  });
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: async (_key, _options, run) => run({}) } });
  try {
    await download();
    expect(state.unlocked).toBe(false);
    expect(state.get).not.toHaveBeenCalled();
    expect(ledger).toHaveBeenCalledOnce();
    expect(stage.mock.calls.some(([slot, records]) => slot === 'views' &&
      records.some(record => record.path === '/query/groups/5/expenses'))).toBe(true);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(ledger).toHaveBeenCalledTimes(2);
  } finally { delete navigator.locks; }
});
