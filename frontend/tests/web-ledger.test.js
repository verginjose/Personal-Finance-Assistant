// @vitest-environment node
import { afterEach, expect, it, vi } from 'vitest';
import { createWebLedger, ledgerRequest } from '../js/utils/offline/web-ledger.js';

afterEach(() => vi.unstubAllGlobals());

it('builds a recovered update request without a version it cannot trust', () => {
  expect(ledgerRequest('owner', {
    kind: 'update', target: 5, key: 'varavu-offline:update:fixed',
    body: { id: 5, name: 'Edited during outage' }, version: null,
  })).toEqual([
    'PUT', '/command/update',
    { headers: { 'X-Idempotency-Key': 'varavu-offline:update:fixed' }, body: { id: 5, name: 'Edited during outage' } },
  ]);
});

it('replays a recovered update with its supplied key and no version header', async () => {
  vi.stubGlobal('navigator', { locks: { request: async (_name, _opts, run) => run({}) } });
  const owner = 'test-account';
  let state;
  const saved = { id: 9, userId: owner, name: 'Old', amount: 10, updatedAt: '2026-12-01T00:00:00Z' };
  const transport = vi.fn(async (_owner, method, _path, options) => {
    if (method === 'GET') return { outboxProtocol: 1, snapshot: '1', content: [saved], next: null };
    expect(options.headers['X-Idempotency-Key']).toBe('varavu-offline:update:fixed');
    expect(options.headers['X-Entry-Version']).toBeUndefined();
    expect(options.body).toMatchObject({ id: 9, name: 'Edited during outage' });
    return { ...saved, name: 'Edited during outage', offlineAppliedVersion: '2026-12-02T00:00:00Z' };
  });
  const ledger = createWebLedger({
    store: async (_owner, _domain, apply) => {
      if (!apply) return structuredClone(state);
      const result = apply(structuredClone(state));
      state = structuredClone(result.state);
      return structuredClone(result.value);
    },
    transport,
    onChange() {},
  });
  await ledger.sync(owner);
  await ledger.enqueue(owner, 'update', { ...saved, name: 'Edited during outage' }, undefined,
    { key: 'varavu-offline:update:fixed', version: null });
  await ledger.sync(owner);
  expect(transport.mock.calls.filter(([, method]) => method === 'PUT')).toHaveLength(1);
  expect(await ledger.status(owner)).toMatchObject({ pending: 0 });
});

it('replays the recovered body unchanged so its idempotency fingerprint matches', async () => {
  vi.stubGlobal('navigator', { locks: { request: async (_name, _opts, run) => run({}) } });
  const owner = 'test-account';
  let state;
  const saved = { id: 9, userId: owner, name: 'Old', amount: 10, updatedAt: '2026-12-01T00:00:00Z' };
  let putOptions;
  const transport = vi.fn(async (_owner, method, _path, options) => {
    if (method === 'GET') return { outboxProtocol: 1, snapshot: '1', content: [saved], next: null };
    putOptions = options;
    return { ...saved, name: 'Edited during outage', offlineAppliedVersion: '2026-12-02T00:00:00Z' };
  });
  const ledger = createWebLedger({
    store: async (_owner, _domain, apply) => {
      if (!apply) return structuredClone(state);
      const result = apply(structuredClone(state));
      state = structuredClone(result.state);
      return structuredClone(result.value);
    },
    transport,
    onChange() {},
  });
  await ledger.sync(owner);
  const recovered = {
    id: 9, userId: owner, name: 'Edited during outage', amount: 10,
    createdAt: '2026-12-01T00:00:00Z', receiptUrl: '/api/storage/receipts/kept.jpg',
    updatedAt: '2026-12-01T00:00:00Z', pendingSync: false,
  };
  await ledger.enqueue(owner, 'update', recovered, undefined,
    { key: 'varavu-offline:update:fixed', version: null, exact: true });
  await ledger.sync(owner);
  expect(putOptions.body).toEqual({
    id: 9, userId: owner, name: 'Edited during outage', amount: 10,
    createdAt: '2026-12-01T00:00:00Z', receiptUrl: '/api/storage/receipts/kept.jpg',
  });
});

it('replays an immutable create after a lost acknowledgement and uses the canonical ID for dependent edits', async () => {
  vi.stubGlobal('navigator', { locks: { request: async (_name, _opts, run) => run({}) } });
  const owner = 'test-account';
  const entry = { userId: owner, name: 'Coffee', amount: 12, type: 'EXPENSE', currency: 'INR', category: 'GROCERIES' };
  let state;
  const store = async (_owner, _domain, apply) => {
    if (!apply) return structuredClone(state);
    const result = apply(structuredClone(state));
    state = structuredClone(result.state);
    return structuredClone(result.value);
  };
  const revision = '2026-12-06T10:00:00Z';
  let snapshot = '1';
  let rows = [];
  let createEnvelope;
  let commits = 0;
  const transport = async (_owner, method, path, options) => {
    if (method === 'GET') return { outboxProtocol: 1, snapshot, content: rows, next: null };
    if (method === 'POST') {
      if (!createEnvelope) {
        createEnvelope = structuredClone(options);
        commits++;
        rows = [{ ...options.body, id: 23, updatedAt: revision }];
        snapshot = '2';
        throw new Error('Response lost after commit');
      }
      expect(options).toEqual(createEnvelope);
      return { ...rows[0], offlineAppliedVersion: revision };
    }
    expect(path).toBe('/command/update');
    expect(options.headers['X-Entry-Version']).toBe(revision);
    expect(options.body).toMatchObject({ id: 23, name: 'Coffee and milk' });
    rows = [{ ...options.body, updatedAt: '2026-12-06T11:00:00Z' }];
    snapshot = '3';
    return { ...rows[0], offlineAppliedVersion: rows[0].updatedAt };
  };
  const configure = () => createWebLedger({ store, transport, onChange() {} });
  const ledger = configure();
  await ledger.sync(owner);
  const saved = await ledger.enqueue(owner, 'create', entry);
  await expect(ledger.sync(owner)).rejects.toThrow('Response lost');
  const reopened = configure();
  await reopened.enqueue(owner, 'update', { ...saved, name: 'Coffee and milk' });
  await reopened.sync(owner);
  expect(await reopened.status(owner)).toMatchObject({ pending: 0, complete: true });
  expect(await reopened.read(owner, '/query/entries/' + saved.id, {}, 'INR')).toMatchObject({ id: 23, name: 'Coffee and milk' });
  expect(commits).toBe(1);
});

it('hides a queued contribution deletion from cached history and refreshes goals after acknowledgement', async () => {
  vi.stubGlobal('navigator', { locks: { request: async (_name, _opts, run) => run({}) } });
  const owner = 'test-account';
  const contribution = { id: 5, userId: owner, amount: 12, type: 'EXPENSE', category: 'GOAL' };
  const history = { content: [contribution] };
  let state;
  let deleted = false;
  const onChange = vi.fn();
  const ledger = createWebLedger({
    store: async (_owner, _domain, apply) => {
      if (!apply) return structuredClone(state);
      const result = apply(structuredClone(state));
      state = structuredClone(result.state);
      return structuredClone(result.value);
    },
    transport: async (_owner, method, path) => {
      if (method === 'GET') return {
        outboxProtocol: 1, snapshot: deleted ? '2' : '1', content: deleted ? [] : [contribution], next: null,
      };
      expect(method).toBe('DELETE');
      expect(path).toBe('/command/delete/5');
      deleted = true;
      return { message: 'Entry deleted successfully' };
    },
    onChange,
  });
  await ledger.sync(owner);
  await ledger.enqueue(owner, 'delete', contribution);
  expect(await ledger.projectContributionHistory(owner, history)).toEqual({ content: [] });
  await ledger.sync(owner);
  expect(onChange).toHaveBeenCalledWith(owner, true, true);
  expect(await ledger.status(owner)).toMatchObject({ pending: 0 });
});

it('imports a sealed server snapshot without dropping an offline draft or double-counting an uncertain write', async () => {
  const owner = 'account';
  const draft = { key: 'offline-draft', kind: 'create', target: -1, body: { amount: 25 } };
  let state = { entries: [{ id: 1, userId: owner, amount: 10 }], pending: [draft], aliases: {}, nextId: -2, complete: true, snapshot: '1' };
  const transport = vi.fn();
  const ledger = createWebLedger({
    store: async (_owner, _domain, apply) => {
      if (!apply) return structuredClone(state);
      const result = apply(structuredClone(state));
      if (!result.skip) state = structuredClone(result.state);
      return result.value;
    }, transport, onChange() {},
  });
  await ledger.acceptDownload(owner, { snapshot: '2', entries: [{ id: 1, userId: owner, amount: 30 }] }, 100);
  expect(state.entries[0].amount).toBe(30);
  expect(state.pending).toEqual([draft]);
  state.pending[0].request = ['POST', '/command/create', {}];
  await ledger.acceptDownload(owner, { snapshot: '3', entries: [{ id: 1, userId: owner, amount: 35 }] }, 200);
  expect(state.snapshot).toBe('2');
  expect(state.pending[0].key).toBe(draft.key);
  expect(transport).not.toHaveBeenCalled();
  await ledger.acceptDownload(owner, { snapshot: 'bad', entries: [{ id: 1, userId: 'other', amount: 999 }] }, 300);
  expect(state.snapshot).toBe('2');
});

function replayFixture(saved, send) {
  vi.stubGlobal('navigator', { locks: { request: (_name, _opts, run) => run({}) } });
  let state = { complete: true, entries: saved, pending: [], aliases: {}, nextId: -1 };
  return () => createWebLedger({
    store: async (_owner, _domain, apply) => {
      if (!apply) return structuredClone(state);
      const result = apply(structuredClone(state));
      state = structuredClone(result.state);
      return structuredClone(result.value);
    },
    transport: async (_owner, method, path, options) => path === '/query/ledger/snapshot'
      ? { outboxProtocol: 1, snapshot: 's', content: saved } : send(method, path, options),
    onChange() {},
  });
}

it('merges from the cached row and reuses the revised request after response loss', async () => {
  const base = { userId: 'u', id: 10, amount: 100, name: 'Lunch', description: 'Old',
    subcategory: 'Cafe', updatedAt: 'v1', createdAt: '2026-12-01T00:00:00Z' };
  const puts = [];
  const open = replayFixture([base], (method, _path, options) => {
    if (method === 'GET') return { ...base, name: 'Dinner', updatedAt: 'v2' };
    puts.push(options);
    if (puts.length === 1) throw Object.assign(new Error('Changed'), { status: 409, rejected: true });
    if (puts.length === 2) throw new Error('Lost reply');
    return { ...options.body, offlineAppliedVersion: 'v3' };
  });
  const ledger = open();
  await ledger.enqueue('u', 'update', { ...base, amount: 120, description: 'New', subcategory: null }, null);
  await expect(ledger.sync('u')).rejects.toThrow('Lost reply');
  await open().sync('u');
  expect(puts[1].body).toMatchObject({ amount: 120, name: 'Dinner', description: 'New', subcategory: null });
  expect(puts[1].headers['X-Entry-Version']).toBe('v2');
  expect(puts[2]).toEqual(puts[1]);
  expect((await ledger.status('u')).pending).toBe(0);
});

it('retains a delete after an attempted create even before the first queue drain', async () => {
  const body = { userId: 'u', name: 'Lunch', amount: 100 };
  const key = 'varavu-offline:create:attempted';
  const request = ledgerRequest('u', { kind: 'create', key, body });
  const calls = [];
  const open = replayFixture([], (method, path, options) => {
    calls.push([method, path, options]);
    return method === 'POST' ? { ...body, id: 456, offlineAppliedVersion: 'v1' }
      : { message: 'Entry deleted successfully' };
  });
  const ledger = open();
  const saved = await ledger.enqueue('u', 'create', body, null, { key, exact: true, request });
  await ledger.enqueue('u', 'delete', saved);
  expect((await ledger.status('u')).pending).toBe(2);
  await open().sync('u');
  expect(calls[0]).toEqual(request);
  expect(calls[1].slice(0, 2)).toEqual(['DELETE', '/command/delete/456']);
  expect((await ledger.status('u')).pending).toBe(0);
});

it('keeps an expired idempotency outcome for review without issuing a new delete', async () => {
  const entry = { userId: 'u', id: 10, name: 'Lunch', updatedAt: 'v1' };
  const send = vi.fn().mockRejectedValue(Object.assign(new Error('The original result has expired.'), {
    status: 409, rejected: true,
  }));
  const ledger = replayFixture([entry], send)();
  await ledger.enqueue('u', 'delete', entry);
  await ledger.sync('u');
  expect(send).toHaveBeenCalledTimes(1);
  expect(await ledger.status('u')).toMatchObject({ pending: 1, failure: { ambiguous: true } });
});
