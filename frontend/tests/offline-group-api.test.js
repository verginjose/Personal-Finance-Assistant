// @vitest-environment node
import { DatabaseSync } from 'node:sqlite';
import { beforeAll, expect, it, vi } from 'vitest';

const owner = 'user-42';
const groupPath = '/query/groups/5/expenses';
const groupWritePath = '/command/groups/5/expenses';
let api;
let Auth;
let mobileLedgerStatus;
let startMobileLedgerSync;
let readLocalFirst;
const network = { onLine: true };

const storage = new Map();
global.localStorage = {
  getItem: (key) => (storage.has(key) ? storage.get(key) : null),
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: (key) => storage.delete(key),
  clear: () => storage.clear(),
};
global.location = { origin: 'https://mobile.verginjose.cloud' };
global.document = {
  visibilityState: 'visible', body: {}, head: {},
  addEventListener() {}, dispatchEvent() {},
};
Object.defineProperty(global, 'navigator', { configurable: true, value: network });
global.atob = (text) => Buffer.from(text, 'base64').toString('binary');

function ledgerPlugin() {
  const db = new DatabaseSync(':memory:');
  return {
    open: async () => {},
    query: async ({ statement, values = [] }) => ({ values: db.prepare(statement).all(...values) }),
    write: async ({ statements }) => {
      for (const { statement, values = [] } of statements) db.prepare(statement).run(...values);
    },
  };
}

const page = {
  content: [
    { id: 41, description: 'Taxi', amount: 120, paidBy: owner, splitType: 'EQUAL' },
    { id: 42, description: 'Lunch', amount: 80, paidBy: owner, splitType: 'EQUAL' },
  ],
  totalElements: 2, totalPages: 1,
};

function onlineFetch() {
  return async (url, opts = {}) => {
    const path = new URL(String(url)).pathname.replace(/^\/api/, '');
    if ((opts.method || 'GET') === 'GET' && path === groupPath) {
      return { status: 200, ok: true, text: async () => JSON.stringify(page) };
    }
    throw new Error(`Unexpected request ${opts.method || 'GET'} ${path}`);
  };
}

beforeAll(async () => {
  global.window = {
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => 'android',
      Plugins: { VaravuLedger: ledgerPlugin() },
    },
    addEventListener() {}, dispatchEvent() {}, focus() {},
  };
  const mod = await import('../js/utils/api.js');
  api = mod.api;
  Auth = mod.Auth;
  mobileLedgerStatus = mod.mobileLedgerStatus;
  startMobileLedgerSync = mod.startMobileLedgerSync;
  readLocalFirst = mod.readLocalFirst;
});

function signIn(id = owner) {
  storage.clear();
  Auth.save({ token: `x.${Buffer.from(JSON.stringify({ userId: id })).toString('base64url')}.x`, userId: id, email: 'a@b.test', name: 'Test' });
}

it('paints native SQLite group data before the online refresh finishes and never paints another account', async () => {
  signIn('warm-native');
  network.onLine = true;
  const path = '/query/groups/5';
  const response = value => ({ status: 200, ok: true, text: async () => JSON.stringify(value) });
  const groupRequest = url => new URL(String(url)).pathname === '/api/query/groups/5';
  global.fetch = vi.fn(async url => groupRequest(url)
    ? response({ id: 5, name: 'Saved group' })
    : response({ outboxProtocol: 1, snapshot: 'native-warm-test', content: [], next: null }));
  await api.get(path);
  global.fetch.mockClear();
  await expect(api.get(path, {}, { cacheOnly: true })).resolves.toMatchObject({ name: 'Saved group' });
  expect(global.fetch.mock.calls.filter(([url]) => groupRequest(url))).toHaveLength(0);

  let release;
  global.fetch.mockImplementation(url => groupRequest(url)
    ? new Promise(resolve => { release = resolve; })
    : Promise.resolve(response({ outboxProtocol: 1, snapshot: 'native-warm-test', content: [], next: null })));
  const painted = [];
  const loading = readLocalFirst(path, {}, (data, state) => painted.push([data.name, state.cached]));
  await vi.waitFor(() => expect(painted).toEqual([['Saved group', true]]));
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  release(response({ id: 5, name: 'Fresh group' }));
  await loading;
  expect(painted).toEqual([['Saved group', true], ['Fresh group', false]]);

  release = undefined;
  const afterSwitch = [];
  const stale = readLocalFirst(path, {}, data => afterSwitch.push(data.name));
  await vi.waitFor(() => expect(afterSwitch).toEqual(['Fresh group']));
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  signIn('other-account');
  release(response({ id: 5, name: 'Do not paint' }));
  await stale;
  expect(afterSwitch).toEqual(['Fresh group']);
});

it('queues group create, edit and delete instead of throwing Failed to fetch', async () => {
  signIn();
  network.onLine = true;
  global.fetch = onlineFetch();
  // Cache the page so the offline read has something to project onto.
  const cached = await api.get(groupPath, { userId: owner, page: 0, size: 8 });
  expect(cached.totalElements).toBe(2);

  // From here the device is offline.
  network.onLine = false;
  global.fetch = async () => { throw new TypeError('Failed to fetch'); };

  const created = await api.post(groupWritePath,
    { description: 'Dinner', amount: 300, paidBy: owner, splitType: 'EQUAL', currency: 'INR' },
    { headers: { 'X-Idempotency-Key': 'group-key-1' } });
  expect(created.pendingSync).toBe(true);
  expect(created.id).toBeLessThan(0);

  // A create that has not synced can still be edited by its temporary ID.
  const editedDraft = await api.put(`${groupWritePath}/${created.id}`, { description: 'Dinner edited', amount: 300 });
  expect(editedDraft).toMatchObject({ id: created.id, description: 'Dinner edited', pendingSync: true });

  const edited = await api.put(`${groupWritePath}/41`, { description: 'Taxi ride', amount: 120 });
  expect(edited.pendingSync).toBe(true);

  const deleted = await api.delete(`${groupWritePath}/42`, { userId: owner });
  expect(deleted.pendingSync).toBe(true);

  const projected = await api.get(groupPath, { userId: owner, page: 0, size: 8 });
  const descriptions = projected.content.map((row) => row.description);
  expect(descriptions).toContain('Dinner edited');
  expect(descriptions).toContain('Taxi ride');
  expect(descriptions).not.toContain('Lunch');
  expect(projected.content.find((row) => row.description === 'Dinner edited').pendingSync).toBe(true);

  // Cancelling the unsynced create removes it without a server round trip.
  const cancelled = await api.delete(`${groupWritePath}/${created.id}`, { userId: owner });
  expect(cancelled.discarded).toBe(true);
  const afterCancel = await api.get(groupPath, { userId: owner, page: 0, size: 8 });
  expect(afterCancel.content.map((row) => row.description)).not.toContain('Dinner edited');
});

it('retains a definitive rejection when replaying a change queued offline', async () => {
  signIn();
  network.onLine = false;
  global.fetch = async (_url, opts) => ({
    status: opts.method === 'POST' ? 403 : 200,
    ok: opts.method !== 'POST',
    text: async () => JSON.stringify(opts.method === 'POST'
      ? { error: 'Forbidden', message: 'Not a member' }
      : { outboxProtocol: 1, snapshot: 'stable', content: [], next: null }),
  });
  const queued = await api.post(groupWritePath,
    { description: 'Nope', amount: 10, paidBy: owner, splitType: 'EQUAL' });
  expect(queued.pendingSync).toBe(true);
  network.onLine = true;
  startMobileLedgerSync();
  await vi.waitFor(async () => expect((await mobileLedgerStatus()).failure).toMatchObject({ message: 'Not a member' }));
});


it('saves a notification read in Android offline storage and replays the exact observed ID on reconnect', async () => {
  signIn();
  const path = '/command/notifications';
  const params = { page: 0, size: 25 };
  const items = [{ id: 91, readAt: null }, { id: 92, readAt: null }];
  let marked = 0;
  global.fetch = async (url, opts = {}) => {
    const parsed = new URL(String(url));
    const pathname = parsed.pathname.replace(/^\/api/, '');
    if (pathname === path) {
      return { status: 200, ok: true, text: async () => JSON.stringify({ items, unread: Number(!marked) + 1 }) };
    }
    if (pathname === path + '/91/read' && opts.method === 'POST') {
      marked++;
      items[0].readAt ||= '2026-12-06T12:00:00Z';
      return { status: 200, ok: true, text: async () => JSON.stringify({ message: 'Notification marked read' }) };
    }
    throw new Error('Unexpected request ' + pathname);
  };
  network.onLine = true;
  expect((await api.get(path, params)).unread).toBe(2);
  network.onLine = false;
  expect(await api.post(path + '/91/read', null)).toEqual({ pendingSync: true });
  expect((await api.get(path, params))).toMatchObject({
    unread: 1, items: [{ id: 91, readAt: expect.any(String) }, { id: 92, readAt: null }],
  });
  expect(marked).toBe(0);
  network.onLine = true;
  startMobileLedgerSync();
  await vi.waitFor(() => expect(marked).toBe(1));
  expect((await api.get(path, params)).unread).toBe(1);
});

it('queues goals, contributions to an unsynced goal, and budgets in Android offline storage', async () => {
  signIn();
  const results = [];
  global.fetch = async (url, opts = {}) => {
    const path = new URL(String(url)).pathname;
    if (!path.endsWith('/planning/replay')) throw new Error('Unexpected request ' + path);
    const intent = JSON.parse(opts.body);
    results.push(intent);
    const response = intent.type === 'create_budget' ? { ...intent.body, budgetId: 73, spentAmount: 0 }
      : { ...intent.body, id: 744, savedAmount: intent.type === 'contribute' ? 1.25 : 0 };
    return { status: 200, ok: true, text: async () => JSON.stringify(response) };
  };
  network.onLine = false;
  expect(await api.post('/command/goals', { userId: owner, name: 'Rainy day', targetAmount: 500, currency: 'INR' }))
    .toEqual({ pendingSync: true });
  const [goal] = await api.get('/query/goals', { userId: owner });
  expect(goal.id).toBeLessThan(0);
  await api.patch(`/command/goals/${goal.id}/contribute?userId=${owner}`, { amount: 1.25, currency: 'INR' });
  await api.post('/command/budgets', { userId: owner, expenseCategory: 'GROCERIES', budgetAmount: 500, currency: 'INR' });
  expect(await api.get('/query/goals')).toMatchObject([{ id: goal.id, savedAmount: 1.25, pendingSync: true }]);
  expect(await api.get('/query/budgets')).toMatchObject([{ budgetAmount: 500, spentAmount: null, pendingSync: true }]);
  expect(results).toEqual([]);
  network.onLine = true;
  startMobileLedgerSync();
  await vi.waitFor(() => expect(results.map(op => op.type)).toEqual(['create_goal', 'contribute', 'create_budget']));
  expect(results[1].goal).toBe(744);
});

it('sends X-Expense-Revision on initial PUT/DELETE including 0 and blocks silent overwrite or delete on revision 7->8 conflict', async () => {
  const revOwner = 'user-43';
  signIn(revOwner);
  const revPage = {
    content: [
      { id: 70, description: 'Dinner', amount: 500, paidBy: revOwner, splitType: 'EQUAL', currency: 'INR', revision: 7 },
      { id: 71, description: 'Snacks', amount: 100, paidBy: revOwner, splitType: 'EQUAL', currency: 'INR', revision: 0 },
    ],
    totalElements: 2, totalPages: 1,
  };
  const seenHeaders = [];
  let current70 = { ...revPage.content[0], amount: 700, revision: 8 };

  network.onLine = true;
  global.fetch = async (url, opts = {}) => {
    const path = new URL(String(url)).pathname.replace(/^\/api/, '');
    if ((opts.method || 'GET') === 'GET' && path === groupPath) {
      return { status: 200, ok: true, text: async () => JSON.stringify({ ...revPage, content: [current70, revPage.content[1]] }) };
    }
    if ((opts.method || 'GET') === 'GET' && path === `${groupPath}/70`) {
      expect(new URL(String(url)).searchParams.get('consistency')).toBe('primary');
      return { status: 200, ok: true, text: async () => JSON.stringify(current70) };
    }
    if (path === `${groupWritePath}/71` && opts.method === 'PUT') {
      seenHeaders.push({ method: 'PUT', rev: opts.headers['X-Expense-Revision'], bodyRev: JSON.parse(opts.body).revision });
      return { status: 200, ok: true, text: async () => JSON.stringify({ ...revPage.content[1], expenseCategory: 'FOOD', revision: 1 }) };
    }
    if (path === `${groupWritePath}/70` && (opts.method === 'PUT' || opts.method === 'DELETE')) {
      seenHeaders.push({ method: opts.method, rev: opts.headers['X-Expense-Revision'], bodyRev: opts.body ? JSON.parse(opts.body).revision : undefined });
      return {
        status: 409, ok: false,
        text: async () => JSON.stringify({ error: 'Conflict', message: 'This shared expense changed on the server.' }),
      };
    }
    if (path.endsWith('/ledger/snapshot')) {
      return { status: 200, ok: true, text: async () => JSON.stringify({ outboxProtocol: 1, snapshot: 's1', content: [], next: null }) };
    }
    throw new Error(`Unexpected ${opts.method || 'GET'} ${path}`);
  };

  // Seed cache while offline-capable page is fetched, and check online rev=0 PUT strips body.revision.
  await api.put(`${groupWritePath}/71`, { expenseCategory: 'FOOD', revision: 0 });
  expect(seenHeaders[0]).toEqual({ method: 'PUT', rev: '0', bodyRev: undefined });

  // Online stale edit (rev 7 vs server rev 8) must fail with 409 immediately without silently succeeding.
  await expect(api.put(`${groupWritePath}/70`, {
    description: 'Dinner', amount: 650, paidBy: revOwner, splitType: 'EQUAL', currency: 'INR', revision: 7,
  })).rejects.toMatchObject({ status: 409 });
  expect(seenHeaders[1]).toEqual({ method: 'PUT', rev: '7', bodyRev: undefined });

  // Offline stale delete (rev 7 vs server rev 8) must queue rev 7 and stop in failure review without adopting rev 8.
  network.onLine = false;
  await api.delete(`${groupWritePath}/70`, { userId: revOwner }, { id: 70, description: 'Dinner', revision: 7 });
  network.onLine = true;
  startMobileLedgerSync();
  await vi.waitFor(async () => expect((await mobileLedgerStatus()).failure).toMatchObject({ target: 70 }));
  const deleteAttempts = seenHeaders.filter((entry) => entry.method === 'DELETE');
  expect(deleteAttempts).toEqual([{ method: 'DELETE', rev: '7', bodyRev: undefined }]);
});
