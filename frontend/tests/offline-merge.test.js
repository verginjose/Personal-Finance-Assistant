import { describe, expect, it, vi } from 'vitest';
import {
  fetchGroupExpense, groupExpenseMatches, hasGroupExpenseConflict, mergeGroupExpense, mergePersonalEntry, personalEntryMatches,
} from '../js/utils/offline/merge.js';
import { createWebLedger } from '../js/utils/offline/web-ledger.js';
import { createWebGroups, groupExpenseRequest } from '../js/utils/offline/web-groups.js';
import { createOfflinePlanning } from '../js/utils/offline/planning.js';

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

function reject(message, status) {
  return Object.assign(new Error(message), { rejected: true, status });
}

describe('offline 3-way merge helpers', () => {
  it('merges disjoint personal entry edits and lets user changes win on overlap', () => {
    const base = { id: 10, name: 'Coffee', amount: 120, currency: 'INR', category: 'FOOD', note: 'Morning', type: 'EXPENSE' };
    const draft = { ...base, note: 'Oat latte', category: 'DINING' };
    const server = { ...base, amount: 150, name: 'Iced Coffee', updatedAt: '2026-12-19T10:00:00Z' };
    const merged = mergePersonalEntry(base, draft, server);
    expect(merged).toMatchObject({
      name: 'Iced Coffee',
      amount: 150,
      category: 'DINING',
      note: 'Oat latte',
    });
    expect(personalEntryMatches(merged, { ...server, ...merged })).toBe(true);
  });

  it('merges group expense fields and carries the latest server revision', () => {
    const base = {
      id: 22, description: 'Dinner', amount: 600, currency: 'INR', paidBy: 'u-1',
      splitType: 'EQUAL', expenseCategory: 'FOOD', revision: 1,
      splits: [{ userId: 'u-1', amount: 300 }, { userId: 'u-2', amount: 300 }],
    };
    const draft = { ...base, description: 'Team Dinner' };
    const server = { ...base, amount: 800, revision: 4, splits: [{ userId: 'u-1', amount: 400 }, { userId: 'u-2', amount: 400 }] };
    const merged = mergeGroupExpense(base, draft, server);
    expect(merged.description).toBe('Team Dinner');
    expect(merged.amount).toBe(800);
    expect(merged.revision).toBe(4);
    expect(groupExpenseMatches({ description: 'Team Dinner', amount: 800 }, { ...server, description: 'Team Dinner' })).toBe(true);
  });
});

describe('automatic conflict resolution without user prompts', () => {
  it('auto-merges personal entry 409 version conflicts in web ledger', async () => {
    const store = memoryStore();
    const base = {
      id: 10, userId: owner, name: 'Coffee', amount: 100, currency: 'INR', type: 'EXPENSE',
      category: 'FOOD', note: 'Old note', createdAt: '2026-12-19T09:00:00Z', updatedAt: '2026-12-19T09:00:00Z',
    };
    const serverLatest = { ...base, amount: 140, updatedAt: '2026-12-19T09:05:00Z' };
    let putCount = 0;
    let savedOnServer = serverLatest;
    const transport = vi.fn(async (_o, method, path, opts) => {
      if (path === '/query/ledger/snapshot' && opts?.params?.probe) {
        return { outboxProtocol: 1, snapshot: putCount > 1 ? 's2' : 's1' };
      }
      if (path === '/query/ledger/snapshot') {
        return { outboxProtocol: 1, snapshot: opts.params.snapshot, content: [savedOnServer], next: null };
      }
      if (method === 'GET' && path === '/query/entries/10') return serverLatest;
      if (method === 'PUT' && path === '/command/update') {
        putCount++;
        if (putCount === 1) throw reject('This transaction changed on the server.', 409);
        expect(opts.headers['X-Entry-Version']).toBe('2026-12-19T09:05:00Z');
        expect(opts.body.amount).toBe(140);
        expect(opts.body.note).toBe('Updated offline');
        savedOnServer = { ...opts.body, id: 10, userId: owner, updatedAt: '2026-12-19T09:06:00Z' };
        return { ...savedOnServer, offlineAppliedVersion: '2026-12-19T09:06:00Z' };
      }
      throw new Error(`Unexpected ${method} ${path}`);
    });
    const originalLocks = navigator.locks;
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: { request: (_name, _opts, fn) => fn({}) },
    });
    try {
      const ledger = createWebLedger({ store, transport, onChange: vi.fn() });
      savedOnServer = base;
      await ledger.sync(owner);
      savedOnServer = serverLatest;
      await ledger.enqueue(owner, 'update', { ...base, note: 'Updated offline' }, base);
      await ledger.sync(owner);

      const st = await ledger.status(owner);
      expect(st.pending).toBe(0);
      expect(st.failure).toBeUndefined();
      expect(putCount).toBe(2);
    } finally {
      Object.defineProperty(navigator, 'locks', { configurable: true, value: originalLocks });
    }
  });

  it('converges silently when deleting an already-deleted entry', async () => {
    const store = memoryStore();
    const base = {
      id: 11, userId: owner, name: 'Tea', amount: 20, currency: 'INR', type: 'EXPENSE',
      category: 'FOOD', createdAt: '2026-12-19T09:00:00Z', updatedAt: '2026-12-19T09:00:00Z',
    };
    let deleted = false;
    const transport = vi.fn(async (_o, method, path, opts) => {
      if (path === '/query/ledger/snapshot' && opts?.params?.probe) {
        return { outboxProtocol: 1, snapshot: deleted ? 's2' : 's1' };
      }
      if (path === '/query/ledger/snapshot') {
        return { outboxProtocol: 1, snapshot: opts.params.snapshot, content: deleted ? [] : [base], next: null };
      }
      if (method === 'DELETE' && path === '/command/delete/11') {
        deleted = true;
        throw reject('Entry not found', 404);
      }
      throw new Error(`Unexpected ${method} ${path}`);
    });
    const originalLocks = navigator.locks;
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: { request: (_name, _opts, fn) => fn({}) },
    });
    try {
      const ledger = createWebLedger({ store, transport, onChange: vi.fn() });
      await ledger.sync(owner);
      await ledger.enqueue(owner, 'delete', { id: 11 }, base);
      await ledger.sync(owner);
      const st = await ledger.status(owner);
      expect(st.pending).toBe(0);
      expect(st.failure).toBeUndefined();
    } finally {
      Object.defineProperty(navigator, 'locks', { configurable: true, value: originalLocks });
    }
  });

  it('retains the first group expense page when long history fills the cache', async () => {
    const groups = createWebGroups({ store: memoryStore(), transport: vi.fn(), onChange: vi.fn() });
    const read = (page, fallback = true) => groups.read(owner, 5, `page-${page}`, { page, size: 8 },
      async () => ({ content: [{ id: page, description: page ? 'History' : 'First expense' }], totalElements: 2000 }),
      async () => null, fallback);
    for (let page = 0; page < 205; page++) await read(page);
    const offline = () => { throw Object.assign(new Error('Offline'), { transient: true }); };
    await expect(groups.read(owner, 5, 'page-0', { page: 0, size: 8 }, offline, async () => null, true))
      .resolves.toMatchObject({ content: [{ description: 'First expense' }] });
    await expect(groups.read(owner, 5, 'page-1', { page: 1, size: 8 }, offline, async () => null, true))
      .rejects.toMatchObject({ code: 'OFFLINE_CACHE_MISS', transient: true });
  });

  it('auto-merges group expense 409 revision conflicts in web groups', async () => {
    const store = memoryStore();
    const base = {
      id: 30, description: 'Cab', amount: 300, currency: 'INR', paidBy: owner,
      splitType: 'EQUAL', expenseCategory: 'TRAVEL', revision: 1,
      expenseDate: '2026-12-19T10:00:00Z',
    };
    const serverLatest = { ...base, amount: 420, revision: 3 };
    let putCount = 0;
    const transport = vi.fn(async (_o, method, path, opts) => {
      if (method === 'GET' && path === '/query/groups/5/expenses/30') {
        return serverLatest;
      }
      if (method === 'PUT' && path === '/command/groups/5/expenses/30') {
        putCount++;
        if (putCount === 1) throw reject('This shared expense changed on the server.', 409);
        expect(opts.headers['X-Expense-Revision']).toBe('3');
        expect(opts.body.description).toBe('Airport Cab');
        expect(opts.body.amount).toBe(420);
        return { ...opts.body, id: 30, revision: 4 };
      }
      throw new Error(`Unexpected ${method} ${path}`);
    });
    const groups = createWebGroups({ store, transport, onChange: vi.fn() });
    await groups.read(owner, 5, '/query/groups/5/expenses?page=0', { page: 0 },
      async () => ({ content: [base], totalPages: 1, totalElements: 1 }), async () => null, true);
    await groups.enqueue(owner, 'update', 5, { ...base, description: 'Airport Cab' }, 'varavu-group:update:1');
    await groups.sync(owner);

    const st = await groups.status(owner);
    expect(st.pending).toBe(0);
    expect(st.failure).toBeUndefined();
    expect(putCount).toBe(2);
  });

  it('converges silently on 404 planning deletes and duplicate 409 budgets', async () => {
    const store = memoryStore();
    const transport = vi.fn(async (_o, method) => {
      if (method === 'DELETE') throw reject('Budget not found: 9', 404);
      throw reject('A budget already exists for this category, currency and period.', 409);
    });
    const planning = createOfflinePlanning({ store, transport, onChange: vi.fn() });
    await planning.read(owner, 'budgets', async () => [{ budgetId: 9, expenseCategory: 'FOOD', budgetAmount: 500, currency: 'INR' }]);
    await planning.enqueue(owner, 'delete_budget', null, 9);
    await planning.enqueue(owner, 'create_budget', { expenseCategory: 'FOOD', budgetAmount: 500, currency: 'INR', period: 'MONTHLY' });
    await planning.sync(owner);
    const st = await planning.failures(owner);
    expect(st).toEqual([]);
  });

  it('sends X-Expense-Revision including 0 and never silently overwrites overlapping group edits or deletes', async () => {
    const req0 = groupExpenseRequest(owner, {
      kind: 'update',
      group: 5,
      target: 31,
      body: { description: 'Dinner', amount: 500, revision: 0 },
      key: 'varavu-group:update:zero',
    });
    expect(req0.options.headers['X-Expense-Revision']).toBe('0');
    expect(req0.options.body.revision).toBeUndefined();

    const store = memoryStore();
    const base = {
      id: 31, description: 'Dinner', amount: 500, currency: 'INR', paidBy: owner,
      splitType: 'EQUAL', expenseCategory: 'FOOD', revision: 7,
      expenseDate: '2026-12-19T10:00:00Z',
    };
    const serverLatest = { ...base, amount: 700, revision: 8 };
    let deleteAttempts = 0;
    const transport = vi.fn(async (_o, method, path, opts) => {
      if (method === 'GET' && path === '/query/groups/5/expenses/31') {
        return serverLatest;
      }
      if (method === 'PUT' && path === '/command/groups/5/expenses/31') {
        expect(opts.headers['X-Expense-Revision']).toBe('7');
        expect(opts.body.revision).toBeUndefined();
        throw reject('This shared expense changed on the server.', 409);
      }
      if (method === 'DELETE' && path === '/command/groups/5/expenses/31') {
        deleteAttempts++;
        expect(opts.headers['X-Expense-Revision']).toBe('7');
        throw reject('This shared expense changed on the server.', 409);
      }
      throw new Error(`Unexpected ${method} ${path}`);
    });
    const groups = createWebGroups({ store, transport, onChange: vi.fn() });
    await groups.read(owner, 5, '/query/groups/5/expenses?page=0', { page: 0 },
      async () => ({ content: [base], totalPages: 1, totalElements: 1 }), async () => null, true);

    expect(hasGroupExpenseConflict(base, { ...base, amount: 650 }, serverLatest)).toBe(true);
    await groups.enqueue(owner, 'update', 5, { ...base, amount: 650 }, 'varavu-group:update:overlap');
    await groups.sync(owner);
    const updateStatus = await groups.status(owner);
    expect(updateStatus.failure?.message).toContain('changed on the server');
    await groups.discard(owner, 31, 5);

    await groups.enqueue(owner, 'delete', 5, { id: 31, description: 'Dinner', revision: 7 }, 'varavu-group:delete:stale');
    await groups.sync(owner);
    const deleteStatus = await groups.status(owner);
    expect(deleteAttempts).toBe(1);
    expect(deleteStatus.failure?.message).toContain('changed on the server');
  });
});

it('compares individual shares independent of display names and order', () => {
  const server = { amount: 100, splitType: 'EXACT', splits: [
    { userId: 'a', amount: 50 }, { userId: 'b', amount: 50 },
  ] };
  const draft = { amount: 100, splitType: 'EXACT', splitDetails: [
    { userId: 'b', userName: 'B', value: 20 }, { userId: 'a', value: 80 },
  ] };
  expect(groupExpenseMatches(draft, server)).toBe(false);
  expect(mergeGroupExpense(server, draft, { ...server, revision: 2 }).splitDetails).toEqual(draft.splitDetails);
  const same = { ...draft, splitDetails: draft.splitDetails.map(s => ({ ...s, value: '50.00' })) };
  expect(groupExpenseMatches(same, server)).toBe(true);
  expect(groupExpenseMatches({ ...same, receiptUrl: '/new' }, server)).toBe(false);
  expect(groupExpenseMatches({ ...same, expenseDate: '2026-12-28' }, server)).toBe(false);
  const percentage = { ...server, splitType: 'PERCENTAGE' };
  expect(groupExpenseMatches({ ...same, splitType: 'PERCENTAGE' }, percentage)).toBe(false);
  expect(hasGroupExpenseConflict(percentage, same, percentage)).toBe(true);
  const equal = { ...server, splitType: 'EQUAL' };
  const subset = { amount: 100, splitType: 'EQUAL', participants: ['a'] };
  expect(groupExpenseMatches(subset, equal)).toBe(false);
  const merged = mergeGroupExpense(equal, subset, equal);
  expect(merged.participants).toEqual(['a']);
  expect(merged.splitDetails).toBeUndefined();
});

it('looks up an old expense directly and never interprets malformed data as deletion', async () => {
  const transport = vi.fn().mockResolvedValue({ id: 251, revision: 0 });
  expect(await fetchGroupExpense(transport, owner, 5, 251)).toEqual({ id: 251, revision: 0 });
  expect(transport).toHaveBeenCalledWith(owner, 'GET', '/query/groups/5/expenses/251',
    { params: { userId: owner, consistency: 'primary' } });
  transport.mockResolvedValue({ content: [] });
  await expect(fetchGroupExpense(transport, owner, 5, 251)).rejects.toThrow('Could not verify');
});

it('persists the revised group request before attempting delivery', async () => {
  const store = memoryStore();
  const base = { id: 30, description: 'Cab', amount: 300, splitType: 'EQUAL', revision: 1 };
  const puts = [];
  const transport = async (_owner, method, _path, options) => {
    if (method === 'GET') return { ...base, amount: 420, revision: 2 };
    puts.push(options);
    if (puts.length === 1) throw reject('Changed', 409);
    if (puts.length === 2) throw new Error('Lost reply');
    return { ...options.body, revision: 3 };
  };
  const open = () => createWebGroups({ store, transport, onChange() {} });
  const groups = open();
  await groups.read(owner, 5, '/query/groups/5/expenses?page=0', { page: 0 },
    async () => ({ content: [base], totalElements: 1 }), async () => null, true);
  await groups.enqueue(owner, 'update', 5, { ...base, description: 'Taxi' }, 'varavu-group:update:1');
  await expect(groups.sync(owner)).rejects.toThrow('Lost reply');
  await open().sync(owner);
  expect(puts[1].headers['X-Expense-Revision']).toBe('2');
  expect(puts[2]).toEqual(puts[1]);
});
