import { describe, expect, it, vi } from 'vitest';
import {
  groupExpenseMatches, mergeGroupExpense, mergePersonalEntry, personalEntryMatches,
} from '../js/utils/offline/merge.js';
import { createWebLedger } from '../js/utils/offline/web-ledger.js';
import { createWebGroups } from '../js/utils/offline/web-groups.js';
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
      if (path === '/upsert/ledger/snapshot' && opts?.params?.probe) {
        return { outboxProtocol: 1, snapshot: putCount > 1 ? 's2' : 's1' };
      }
      if (path === '/upsert/ledger/snapshot') {
        return { outboxProtocol: 1, snapshot: opts.params.snapshot, content: [savedOnServer], next: null };
      }
      if (method === 'GET' && path === '/upsert/entries/10') return serverLatest;
      if (method === 'PUT' && path === '/upsert/update') {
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
      if (path === '/upsert/ledger/snapshot' && opts?.params?.probe) {
        return { outboxProtocol: 1, snapshot: deleted ? 's2' : 's1' };
      }
      if (path === '/upsert/ledger/snapshot') {
        return { outboxProtocol: 1, snapshot: opts.params.snapshot, content: deleted ? [] : [base], next: null };
      }
      if (method === 'DELETE' && path === '/upsert/delete/11') {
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
      if (method === 'GET' && path === '/upsert/groups/5/expenses') {
        return { content: [serverLatest], totalPages: 1, totalElements: 1 };
      }
      if (method === 'PUT' && path === '/upsert/groups/5/expenses/30') {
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
    await groups.read(owner, 5, '/upsert/groups/5/expenses?page=0', { page: 0 },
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
    expect(await planning.failures(owner)).toEqual([]);
  });
});
