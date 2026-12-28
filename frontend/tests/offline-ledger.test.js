// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { createOfflineLedger, deleteOfflineEntry } from '../js/utils/offline-ledger.js';

const user = 'test-account';
const entriesPath = '/query/entries';
const version = '2026-12-04T12:00:00Z';
const testEntry = { userId: user, name: 'Coffee', description: 'Decaf', amount: 42, type: 'EXPENSE', category: 'OTHERS', currency: 'INR' };
const page = (...entries) => ({ content: entries.sort((a, b) => a.id - b.id), totalElements: entries.length, outboxProtocol: 1, snapshot: 'stable', next: null });
let cleanup;

function setup() {
  const directory = mkdtempSync(join(tmpdir(), 'varavu-ledger-test-'));
  const path = join(directory, 'ledger.sqlite');
  let db;
  let owner = user;
  const sqlite = {
    open: async () => { db = new DatabaseSync(path); },
    query: async ({ statement, values }) => ({ values: db.prepare(statement).all(...values) }),
    write: async ({ statements }) => {
      db.exec('BEGIN');
      try {
        for (const { statement, values = [] } of statements) {
          // VaravuLedgerPlugin rejects every semicolon in statement text.
          if (statement.includes(';')) throw new Error('Invalid ledger statement');
          db.prepare(statement).run(...values);
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  vi.stubGlobal('window', { Capacitor: { Plugins: { VaravuLedger: sqlite } } });
  const transport = vi.fn();
  let amountPatchProtocol = 1;
  const makeLedger = () => createOfflineLedger({ transport: (...args) => args[3]?.params?.probe
    ? Promise.resolve({ outboxProtocol: 1, snapshot: 'stable', amountPatchProtocol }) : transport(...args), currentOwner: () => owner, onChange: () => {} });
  const ledger = makeLedger();
  cleanup = () => {
    owner = null;
    ledger.kick();
    db?.close();
    rmSync(directory, { recursive: true, force: true });
    vi.unstubAllGlobals();
  };
  return {
    transport, ledger,
    setAmountPatchProtocol: (value) => { amountPatchProtocol = value; },
    db: () => db,
    sqlite,
    setOwner: (id) => { owner = id; },
    restart: () => {
      ledger.kick();
      db.close();
      return makeLedger();
    },
  };
}

afterEach(() => cleanup?.());

it('sends online edits directly and replays later edits in order after response loss', async () => {
  const { ledger, transport } = setup();
  const network = { onLine: true };
  vi.stubGlobal('navigator', network);
  let entry = { ...testEntry, id: 10, createdAt: '2026-12-04T10:00:00Z', updatedAt: version };
  const attempts = [];
  transport.mockImplementation(async (_owner, method, _path, options) => {
    if (method !== 'PUT') return page(entry);
    const { body, headers } = options;
    expect(headers['X-Entry-Version']).toBe(version);
    attempts.push([body.name, headers['X-Idempotency-Key'], headers['X-Entry-Version']]);
    entry = { ...entry, name: body.name };
    if (attempts.length === 2) {
      network.onLine = false;
      throw Object.assign(new Error('Connection lost'), { transient: true });
    }
    return entry;
  });

  expect(await ledger.write(user, 'update', { ...entry, name: 'Online' })).toMatchObject({ name: 'Online' });
  expect((await ledger.status(user)).pending).toBe(0);
  expect(await ledger.read(user, entriesPath + '/10')).toMatchObject({ name: 'Online' });

  const second = ledger.write(user, 'update', { ...entry, name: 'Second' });
  const third = ledger.write(user, 'update', { ...entry, name: 'Third' });
  expect(await second).toMatchObject({ pendingSync: true });
  expect(await third).toMatchObject({ pendingSync: true });
  expect(await ledger.read(user, entriesPath + '/10')).toMatchObject({ name: 'Third', pendingSync: true });

  network.onLine = true;
  ledger.kick();
  await vi.waitFor(async () => expect((await ledger.status(user)).pending).toBe(0));
  expect(attempts.map(([name]) => name)).toEqual(['Online', 'Second', 'Second', 'Third']);
  expect(attempts[1]).toEqual(attempts[2]);
  expect(await ledger.read(user, entriesPath + '/10')).toMatchObject({ name: 'Third' });
});

it('persists a draft, replays the same create key after response loss, and resolves the ID before sending edits', async () => {
  const { ledger, transport, restart, setOwner } = setup();
  transport.mockRejectedValue(new Error('Gateway unavailable'));
  const draft = await ledger.enqueue(user, 'create', testEntry);
  expect(draft.id).toBeLessThan(0);
  await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
  await vi.waitFor(async () => expect((await ledger.status(user)).phase).toBe('waiting'));
  const key = transport.mock.calls[0][3].headers['X-Idempotency-Key'];

  setOwner(null);
  const reopened = restart();
  setOwner(user);
  expect((await reopened.read(user, '/query/search', { q: 'decaf' })).content).toMatchObject([draft]);
  await reopened.enqueue(user, 'update', { ...draft, amount: 45 });
  const server = { ...testEntry, id: 10, amount: 45, updatedAt: version };
  transport.mockImplementation(async (_owner, method, _path, opts) => {
    if (method === 'POST') {
      expect(opts.headers['X-Idempotency-Key']).toBe(key);
      expect(opts.body.id).toBeUndefined();
      return { ...server, amount: 42, offlineAppliedVersion: version };
    }
    if (method === 'PUT') {
      expect(opts.body.id).toBe(10);
      expect(opts.body.amount).toBe(45);
      expect(opts.headers['X-Entry-Version']).toBe(version);
      return server;
    }
    return page(server);
  });

  await vi.waitFor(async () => expect(await reopened.status(user)).toMatchObject({ pending: 0, phase: 'ready' }));
  expect((await reopened.read(user, entriesPath, {})).content).toEqual([server]);
  expect(await reopened.read(user, `${entriesPath}/${draft.id}`, {})).toEqual(server);
  setOwner(null);
  reopened.kick();
});

it('keeps rejected changes for review, syncs unrelated deletes and protects the other account', async () => {
  const { ledger, transport, setOwner } = setup();
  const first = { ...testEntry, id: 10, updatedAt: version };
  const second = { ...testEntry, id: 11, name: 'Lunch', updatedAt: version };
  const newer = { ...first, name: 'Online edit', updatedAt: '2026-12-04T12:05:00Z' };
  transport.mockResolvedValue(page(first, second));
  ledger.kick();
  await vi.waitFor(async () => expect((await ledger.status(user)).phase).toBe('ready'));

  transport.mockImplementation(async (_owner, method, _path, opts) => {
    if (method === 'PUT') {
      expect(opts.headers['X-Entry-Version']).toBe(version);
      throw Object.assign(new Error('Changed on the server'), { rejected: true });
    }
    if (method === 'DELETE') {
      expect(opts.headers['X-Entry-Version']).toBe(version);
      return null;
    }
    return page(newer);
  });
  await ledger.enqueue(user, 'update', { ...first, name: 'Offline edit' });
  // The goal contribution action supplies only the transaction ID. Resolve it
  // from the encrypted cache and queue the delete instead of attempting fetch.
  await deleteOfflineEntry(ledger, user, second.id);
  await vi.waitFor(async () => expect(await ledger.status(user)).toMatchObject({
    pending: 1, phase: 'ready', failure: { target: 10, message: 'Changed on the server' },
  }));
  // The rejected draft remains queued for review, while the visible ledger
  // stays on the last backend-confirmed copy.
  expect((await ledger.read(user, entriesPath, {})).content.map(({ name }) => name)).toEqual(['Online edit']);
  setOwner('another-account');
  await expect(ledger.read(user, entriesPath, {})).rejects.toThrow('The active account changed');
  expect((await ledger.read('another-account', entriesPath, {})).content).toEqual([]);
  setOwner(user);
  await ledger.discard(user, 10);
  expect((await ledger.read(user, entriesPath, {})).content).toEqual([newer]);
  setOwner(null);
  ledger.kick();
});


it('reopens persisted native charts with named time zone, exact range, and pending edits without network', async () => {
  const { ledger, transport, restart, setOwner } = setup();
  const network = { onLine: true };
  vi.stubGlobal('navigator', network);
  const income = { ...testEntry, id: 10, type: 'INCOME', category: 'SALARY', amount: '500.00',
    createdAt: '2026-12-01T01:00:00Z', updatedAt: version };
  const expense = { ...testEntry, id: 11, category: 'GROCERIES', amount: '40.00',
    createdAt: '2026-12-02T01:00:00Z', updatedAt: version };
  transport.mockResolvedValue(page(income, expense));
  const params = { currency: 'INR', timeZone: 'Asia/Kolkata', tzOffsetMinutes: 330,
    timelineType: 'DAILY', startUtc: '2026-11-30T18:30:00Z', endUtc: '2026-12-02T18:30:00Z' };
  expect(await ledger.analytics(user, '/query/analytics/timeline-chart', params)).toBeUndefined();
  ledger.kick();
  await vi.waitFor(async () => expect(await ledger.hasSnapshot(user)).toBe(true));
  network.onLine = false;
  await ledger.enqueue(user, 'create', { ...testEntry, category: 'GROCERIES', amount: '5.50',
    createdAt: '2026-12-02T02:00:00Z' });
  const calls = transport.mock.calls.length;
  setOwner(null);
  const reopened = restart();
  setOwner(user);
  const [moneyIn, moneyOut, timeline] = await Promise.all([
    reopened.analytics(user, '/query/analytics/category-pie-chart', { ...params, transactionFilter: 'INCOME' }),
    reopened.analytics(user, '/query/analytics/category-pie-chart', { ...params, transactionFilter: 'EXPENSE' }),
    reopened.analytics(user, '/query/analytics/timeline-chart', params),
  ]);
  expect(moneyIn.labels).toEqual(['SALARY']);
  expect(moneyIn.datasets[0].data).toEqual([500]);
  expect(moneyOut.labels).toEqual(['GROCERIES']);
  expect(moneyOut.datasets[0].data).toEqual([45.5]);
  expect(timeline.labels).toEqual(['2026-12-01', '2026-12-02']);
  expect(timeline.datasets.map(ds => ds.data)).toEqual([[500, 0], [0, 45.5]]);
  expect(transport.mock.calls.length).toBe(calls);
  setOwner(null);
  reopened.kick();
});

it('retains group reads across process restarts and uses them only for transient errors', async () => {
  const { ledger, restart, setOwner } = setup();
  const key = '/query/groups?';
  const saved = [{ id: 41, name: 'Shared account' }];
  await expect(ledger.readThrough(user, key, async () => saved)).resolves.toEqual(saved);

  setOwner(null);
  const reopened = restart();
  setOwner(user);
  const outage = async () => { throw Object.assign(new Error('Offline'), { transient: true }); };
  await expect(reopened.readThrough(user, key, outage)).resolves.toEqual(saved);

  setOwner('another-account');
  await expect(reopened.readThrough('another-account', key, outage)).rejects.toThrow('not been saved');
  setOwner(user);

  const denied = async () => { throw Object.assign(new Error('Access denied'), { status: 403 }); };
  await expect(reopened.readThrough(user, key, denied)).rejects.toThrow('Access denied');
  await expect(reopened.readThrough(user, key, outage)).rejects.toThrow('not been saved');
  setOwner(null);
  reopened.kick();
});

it('projects queued shared-expense changes over a cached group page', async () => {
  const { ledger, transport } = setup();
  transport.mockRejectedValue(new Error('offline'));
  const cached = {
    content: [
      { id: 41, description: 'Taxi', amount: 120, paidBy: user, splitType: 'EQUAL' },
      { id: 42, description: 'Lunch', amount: 80, paidBy: user, splitType: 'EQUAL' },
    ],
    totalElements: 2, totalPages: 1,
  };

  const draft = await ledger.enqueueGroup(user, 'create', 5, {
    description: 'Dinner', amount: 300, paidBy: user, splitType: 'EQUAL', groupId: 5,
  });
  expect(draft.pendingSync).toBe(true);
  expect(draft.id).toBeLessThan(0);
  await ledger.enqueueGroup(user, 'delete', 5, { id: 42 });

  const projected = await ledger.projectGroup(user, 5, cached, { page: 0, size: 8 });
  expect(projected.content.map((row) => row.description)).toEqual(['Dinner', 'Taxi']);
  expect(projected.content[0]).toMatchObject({ pendingSync: true, amount: 300 });
  expect(projected.content[1].pendingSync).toBeUndefined();

  // Another group and another page never receive the pending create.
  const otherGroup = await ledger.projectGroup(user, 6, cached, { page: 0, size: 8 });
  expect(otherGroup.content.map((row) => row.id)).toEqual([41, 42]);
  const laterPage = await ledger.projectGroup(user, 5, { ...cached, content: [] }, { page: 1, size: 8 });
  expect(laterPage.content).toEqual([]);
});

it('syncs a queued shared expense and remaps its temporary ID', async () => {
  const { ledger, transport } = setup();
  transport.mockRejectedValue(new Error('offline'));
  const draft = await ledger.enqueueGroup(user, 'create', 5, {
    description: 'Dinner', amount: 300, paidBy: user, splitType: 'EQUAL', groupId: 5,
  });
  expect((await ledger.status(user)).pending).toBe(1);
  await ledger.enqueueGroup(user, 'update', 5, { id: draft.id, description: 'Dinner for two' });

  const posts = [];
  transport.mockImplementation(async (_owner, method, path, opts) => {
    if (method === 'POST' && path === '/command/groups/5/expenses') {
      posts.push(opts);
      return { id: 77, description: opts.body.description, amount: 300, paidBy: user, splitType: 'EQUAL' };
    }
    if (method === 'PUT' && path === '/command/groups/5/expenses/77') {
      expect(opts.headers['X-Idempotency-Key']).toBeTruthy();
      expect(opts.body.id).toBe(77);
      return { id: 77, description: opts.body.description, amount: 300, paidBy: user, splitType: 'EQUAL' };
    }
    if (method === 'GET' && path === '/query/ledger/snapshot') {
      return page();
    }
    throw new Error(`Unexpected ${method} ${path}`);
  });
  ledger.kick();

  await vi.waitFor(async () => expect((await ledger.status(user)).pending).toBe(0));
  expect(posts).toHaveLength(1);
  // The queued update followed the create's temporary ID to the server ID.
  expect(posts[0].body.id).toBeUndefined();
  expect(posts[0].headers['X-Idempotency-Key']).toMatch(/^varavu-.*create/);
});

it('coalesces edit and delete of an unsynced shared expense', async () => {
  const { ledger, transport } = setup();
  transport.mockRejectedValue(new Error('offline'));
  const draft = await ledger.enqueueGroup(user, 'create', 5, {
    description: 'Dinner', amount: 300, paidBy: user, splitType: 'EQUAL', groupId: 5,
  });
  const edited = await ledger.enqueueGroup(user, 'update', 5, { id: draft.id, description: 'Lunch' });
  expect(edited).toMatchObject({ id: draft.id, description: 'Lunch', pendingSync: true });

  const deleted = await ledger.enqueueGroup(user, 'delete', 5, { id: draft.id });
  expect(deleted.discarded).toBe(true);
  expect((await ledger.status(user)).pending).toBe(0);
  const projected = await ledger.projectGroup(user, 5, { content: [], totalElements: 0 }, { page: 0 });
  expect(projected.content).toEqual([]);
});

it('filters cached dates in the user local timezone', async () => {
  const { ledger, transport } = setup();
  const salary = {
    id: 10, userId: user, name: 'Salary', type: 'INCOME', amount: 143000, currency: 'INR',
    // 1 Dec 2026 00:00 IST, stored as UTC.
    createdAt: '2026-11-30T18:30:00Z',
  };
  transport.mockImplementation(async (_owner, method, path) => {
    if (method === 'GET' && path === '/query/ledger/snapshot') {
      return page(salary);
    }
    throw new Error(`Unexpected ${method} ${path}`);
  });
  ledger.kick();
  await vi.waitFor(async () => expect((await ledger.status(user)).phase).toBe('ready'));

  const local = await ledger.read(user, '/query/entries', {
    startDate: '2026-12-01', endDate: '2026-12-31', tzOffsetMinutes: 330,
  });
  expect(local.content.map((row) => row.name)).toEqual(['Salary']);

  // Without the offset the same filter is UTC and the entry is November.
  const utc = await ledger.read(user, '/query/entries', {
    startDate: '2026-12-01', endDate: '2026-12-31',
  });
  expect(utc.content).toEqual([]);
});

it('freezes an attempted group create through response loss, dependent edits/delete and restart', async () => {
  const { ledger, transport, db, restart, setOwner } = setup();
  let original;
  transport.mockImplementation(async (_owner, method, _path, opts) => {
    if (method === 'POST') {
      original = JSON.stringify(opts);
      expect(db().prepare('SELECT state FROM ledger_operations WHERE key=?').get(opts.headers['X-Idempotency-Key']).state).toBe('attempted');
      throw new Error('Committed, response lost');
    }
    return page();
  });
  const draft = await ledger.enqueueGroup(user, 'create', 5, { description: 'Dinner', amount: '30.00', expenseDate: '2026-12-04T23:58:00+05:30' });
  await vi.waitFor(() => expect(original).toBeTruthy());
  await vi.waitFor(async () => expect((await ledger.status(user)).phase).toBe('waiting'));
  await ledger.enqueueGroup(user, 'update', 5, { id: draft.id, description: 'Dinner edited' });
  await ledger.enqueueGroup(user, 'delete', 5, { id: draft.id });
  expect((await ledger.projectGroup(user, 5, { content: [], totalElements: 0 })).content).toEqual([]);
  expect((await ledger.status(user)).pending).toBe(3);
  setOwner(null);
  const reopened = restart();
  setOwner(user);
  const sent = [];
  transport.mockImplementation(async (_owner, method, path, opts) => {
    if (method === 'POST') {
      expect(JSON.stringify(opts)).toBe(original);
      return { id: 77, revision: 0, ...opts.body };
    }
    if (method === 'PUT' || method === 'DELETE') {
      expect(path).toBe('/command/groups/5/expenses/77');
      expect(opts.headers['X-Expense-Revision']).toBe(method === 'PUT' ? '0' : '1');
      sent.push(opts.headers['X-Idempotency-Key']);
      return { id: 77, revision: 1, description: 'Dinner edited' };
    }
    return page();
  });
  reopened.kick();
  await vi.waitFor(async () => expect((await reopened.status(user)).pending).toBe(0));
  expect(new Set(sent).size).toBe(2);
  setOwner(null);
  reopened.kick();
});

it('retries the identical personal request after interrupted local acknowledgement', async () => {
  const { ledger, transport, sqlite, db } = setup();
  const write = sqlite.write;
  let fail = true;
  sqlite.write = async (batch) => {
    if (fail && batch.statements.some(({ statement }) => statement.includes("state='acknowledged'"))) {
      fail = false;
      throw new Error('Process killed before local commit');
    }
    return write(batch);
  };
  const requests = [];
  const createdAt = '2026-12-04T18:28:00Z';
  transport.mockImplementation(async (_owner, method, _path, opts) => {
    if (method === 'POST') {
      requests.push(JSON.stringify(opts));
      return { ...testEntry, id: 50, createdAt: opts.body.createdAt, updatedAt: version };
    }
    return page({ ...testEntry, id: 50, createdAt, updatedAt: version });
  });
  await ledger.enqueue(user, 'create', { ...testEntry, createdAt });
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  await vi.waitFor(async () => expect((await ledger.status(user)).phase).toBe('waiting'));
  expect((await ledger.read(user, entriesPath)).content[0].createdAt).toBe(createdAt);
  expect(db().prepare('SELECT state FROM ledger_operations').get().state).toBe('attempted');
  ledger.kick();
  await vi.waitFor(async () => expect((await ledger.status(user)).pending).toBe(0));
  expect(requests).toHaveLength(2);
  expect(requests[1]).toBe(requests[0]);
});

it('does not let a stale or torn snapshot undo an acknowledged delete', async () => {
  const { ledger, transport } = setup();
  const first = { ...testEntry, id: 10, createdAt: '2026-12-04T18:28:00Z', updatedAt: version };
  transport.mockResolvedValue(page(first));
  ledger.kick();
  await vi.waitFor(async () => expect((await ledger.status(user)).phase).toBe('ready'));
  transport.mockImplementation(async (_owner, method) => method === 'DELETE'
    ? { deleted: true } : { ...page(first), snapshot: 'stale' });
  await ledger.enqueue(user, 'delete', first);
  await vi.waitFor(async () => expect((await ledger.status(user)).phase).toBe('waiting'));
  expect((await ledger.read(user, entriesPath)).content).toEqual([]);
});

it('never reuses temporary IDs, including colliding UUID prefixes', async () => {
  const { ledger } = setup();
  const uuid = vi.spyOn(crypto, 'randomUUID');
  uuid.mockReturnValueOnce('12345678-1234-4000-a000-000000000001');
  uuid.mockReturnValueOnce('12345678-1234-4000-a000-000000000002');
  const first = await ledger.enqueue(user, 'create', testEntry);
  const second = await ledger.enqueueGroup(user, 'create', 5, { description: 'Group' });
  expect(first.id).not.toBe(second.id);
  await ledger.enqueue(user, 'delete', first);
  const third = await ledger.enqueue(user, 'create', testEntry);
  expect(third.id).toBeLessThan(second.id);
  uuid.mockRestore();
});

it('migrates old pending rows without wiping keys or retrofitting headers', async () => {
  const { ledger, db, restart, setOwner, transport } = setup();
  await ledger.status(user);
  const body = JSON.stringify({ ...testEntry, id: 50, createdAt: '2026-12-01T10:00:00Z' });
  db().prepare('INSERT INTO ledger_pending(owner,key,kind,target,body,version) VALUES (?,?,?,?,?,?)')
    .run(user, 'varavu-offline:update:legacy', 'update', 50, body, version);
  db().prepare('INSERT INTO group_pending(owner,group_id,key,kind,target,body) VALUES (?,?,?,?,?,?)')
    .run(user, 5, 'varavu-group:create:legacy', 'group-create', -123, JSON.stringify({ description: 'Possibly compacted' }));
  setOwner(null);
  const reopened = restart();
  setOwner(user);
  await reopened.status(user);
  expect(db().prepare('SELECT state,protocol FROM ledger_operations WHERE key=?').get('varavu-offline:update:legacy'))
    .toMatchObject({ state: 'attempted', protocol: 0 });
  expect((await reopened.status(user)).failure.message).toContain('legacy shared expense');
  transport.mockImplementation(async (_owner, method, _path, opts) => {
    if (method === 'PUT') {
      expect(opts.headers).toEqual({ 'X-Idempotency-Key': 'varavu-offline:update:legacy' });
      return { ...testEntry, id: 50, updatedAt: version };
    }
    if (method === 'POST') throw new Error('Legacy group must not replay');
    return page();
  });
  reopened.kick();
  await vi.waitFor(async () => expect((await reopened.status(user)).pending).toBe(1));
  setOwner(null);
  reopened.kick();
});

it('hides dependent drafts after a version conflict', async () => {
  const { ledger, transport } = setup();
  const first = { ...testEntry, id: 10, createdAt: '2026-12-04T10:00:00Z', updatedAt: version };
  transport.mockResolvedValue(page(first));
  ledger.kick();
  await vi.waitFor(async () => expect((await ledger.status(user)).phase).toBe('ready'));
  let reject;
  transport.mockImplementation(async (_owner, method) => {
    if (method === 'PUT') await new Promise((_, fail) => { reject = fail; });
    return page(first);
  });
  await ledger.enqueue(user, 'update', { ...first, name: 'First draft' });
  await vi.waitFor(() => expect(reject).toBeTruthy());
  await ledger.enqueue(user, 'update', { ...first, name: 'Dependent draft' });
  reject(Object.assign(new Error('Changed on the server'), { rejected: true }));
  await vi.waitFor(async () => expect((await ledger.status(user)).failure).toBeTruthy());
  expect((await ledger.read(user, entriesPath)).content.map(({ name }) => name)).toEqual(['Coffee']);
  expect((await ledger.status(user)).pending).toBe(2);
});

it('uses half-open local ranges and exact decimal offline totals', async () => {
  const { ledger } = setup();
  for (const [amount, createdAt] of [['0.10', '2026-12-04T23:58:00+05:30'], ['0.20', '2026-12-04T18:29:59.999999Z'], ['5.00', '2026-12-04T18:30:00Z']]) {
    await ledger.enqueue(user, 'create', { ...testEntry, amount, createdAt });
  }
  const params = { startDate: '2026-12-04', endDate: '2026-12-04', tzOffsetMinutes: 330 };
  expect((await ledger.read(user, entriesPath, params)).totalElements).toBe(2);
  expect(await ledger.summary(user, params, 'INR')).toMatchObject({ totalExpense: '0.30', netBalance: '-0.30', totalCount: 2 });
});

it('enforces local identity uniqueness in SQLite and retains reservations after cancellation', async () => {
  const { ledger, db } = setup();
  const first = await ledger.enqueue(user, 'create', testEntry);
  await ledger.enqueue(user, 'delete', first);
  expect(db().prepare('SELECT id FROM ledger_local_ids WHERE owner=?').get(user).id).toBe(first.id);
  expect(() => db().prepare('INSERT INTO ledger_local_ids(owner,key,id) VALUES (?,?,?)').run(user,'collision',first.id)).toThrow();
  expect(() => db().prepare('INSERT INTO ledger_local_ids(owner,key,id) VALUES (?,?,?)').run('another-account','independent',first.id)).not.toThrow();
});

it('holds a queued amount edit until the capability is available and replays its original patch', async () => {
  const { ledger, transport, setAmountPatchProtocol } = setup();
  const original = { ...testEntry, id: 24, updatedAt: version };
  transport.mockResolvedValue(page(original));
  ledger.kick();
  await vi.waitFor(async () => expect((await ledger.status(user)).phase).toBe('ready'));
  setAmountPatchProtocol(undefined);
  const local = await ledger.enqueue(user, 'amount', { id: original.id, amount: '13.25' });
  expect(local).toMatchObject({ id: original.id, name: original.name, amount: '13.25', pendingSync: true });
  await vi.waitFor(async () => expect((await ledger.status(user)).phase).toBe('waiting'));
  expect(transport.mock.calls.some(([, method]) => method === 'PATCH')).toBe(false);

  setAmountPatchProtocol(1);
  const updated = { ...original, amount: 13.25, updatedAt: '2026-12-04T12:30:00Z' };
  transport.mockImplementation(async (_, method) => method === 'PATCH'
    ? { ...updated, offlineAppliedVersion: updated.updatedAt } : page(updated));
  ledger.kick();
  await vi.waitFor(async () => expect((await ledger.status(user)).pending).toBe(0));
  const [, , path, options] = transport.mock.calls.find(([, method]) => method === 'PATCH');
  expect(path).toBe('/command/entries/24/amount');
  expect(options.body).toEqual({ amount: '13.25' });
  expect(options.headers).toMatchObject({
    'X-Entry-Version': version,
    'X-Idempotency-Key': expect.stringMatching(/^varavu-offline:amount:/),
  });
});


it('retries a cold group read that overlaps an acknowledged expense instead of reporting offline', async () => {
  const { ledger, transport } = setup();
  vi.stubGlobal('navigator', { onLine: true });
  const expense = { id: 71, description: 'Lunch', amount: 50, currency: 'INR' };
  transport.mockImplementation(async (_owner, method) => method === 'POST' ? expense : page());
  let release;
  const first = new Promise(resolve => { release = resolve; });
  const latest = { simplifiedDebts: [], memberBalances: [{ userId: user, totalPaid: 50 }] };
  const fetchValue = vi.fn().mockReturnValueOnce(first).mockResolvedValue(latest);
  const key = '/query/groups/5/balances?';
  const reading = ledger.readThrough(user, key, fetchValue);
  await vi.waitFor(() => expect(fetchValue).toHaveBeenCalledTimes(1));
  await ledger.writeGroup(user, 'create', 5, { description: 'Lunch', amount: 50, currency: 'INR',
    paidBy: user, splitType: 'EQUAL' }, 'varavu-group:create:race-test');
  release({ simplifiedDebts: [], memberBalances: [] });
  await expect(reading).resolves.toEqual(latest);
  expect(fetchValue).toHaveBeenCalledTimes(2);
  const offline = async () => { throw Object.assign(new Error('Offline'), { transient: true }); };
  await expect(ledger.readThrough(user, key, offline)).resolves.toEqual(latest);
});

it('keeps a genuine cold offline cache miss distinguishable from access denial', async () => {
  const { ledger } = setup();
  const key = '/query/groups/5/balances?';
  await expect(ledger.readThrough(user, key, async () => {
    throw Object.assign(new Error('Offline'), { transient: true });
  })).rejects.toMatchObject({ transient: true, code: 'OFFLINE_CACHE_MISS' });
  await expect(ledger.readThrough(user, key, async () => {
    throw Object.assign(new Error('Denied'), { status: 403 });
  })).rejects.toMatchObject({ status: 403 });
});

it('persists the conflict retry in SQLite before sending and replays it after restart', async () => {
  const { ledger, transport, restart, setOwner } = setup();
  const base = { ...testEntry, id: 10, updatedAt: version, createdAt: version };
  const latest = { ...base, name: 'Tea', updatedAt: '2026-12-04T12:01:00Z' };
  transport.mockResolvedValue(page(base));
  ledger.kick();
  await vi.waitFor(async () => expect((await ledger.status(user)).phase).toBe('ready'));
  const puts = [];
  transport.mockImplementation(async (_owner, method, path, opts) => {
    if (method === 'GET') return path === '/query/entries/10' ? latest : page(latest);
    puts.push(opts);
    if (puts.length === 1) throw Object.assign(new Error('Changed'), { status: 409, rejected: true });
    if (puts.length === 2) throw new Error('Lost reply');
    return { ...opts.body, offlineAppliedVersion: latest.updatedAt };
  });
  await ledger.enqueue(user, 'update', { ...base, amount: 60, description: 'Milk' });
  await vi.waitFor(() => expect(puts).toHaveLength(2));
  setOwner(null);
  const reopened = restart();
  setOwner(user);
  reopened.kick();
  await vi.waitFor(async () => expect((await reopened.status(user)).pending).toBe(0));
  expect(puts[1].body).toMatchObject({ amount: 60, name: 'Tea', description: 'Milk' });
  expect(puts[2]).toEqual(puts[1]);
  setOwner(null);
  reopened.kick();
});
