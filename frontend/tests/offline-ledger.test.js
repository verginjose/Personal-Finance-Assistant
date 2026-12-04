// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { createOfflineLedger, deleteOfflineEntry } from '../js/utils/offline-ledger.js';

const user = 'test-account';
const entriesPath = '/upsert/entries';
const version = '2026-12-04T12:00:00Z';
const testEntry = { userId: user, name: 'Coffee', description: 'Decaf', amount: 42, type: 'EXPENSE', currency: 'INR' };
const page = (...entries) => ({ content: entries, totalElements: entries.length });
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
        for (const { statement, values = [] } of statements) db.prepare(statement).run(...values);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
  vi.stubGlobal('window', { Capacitor: { Plugins: { VaravuLedger: sqlite } } });
  const transport = vi.fn();
  const makeLedger = () => createOfflineLedger({ transport, currentOwner: () => owner, onChange: () => {} });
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
    setOwner: (id) => { owner = id; },
    restart: () => {
      ledger.kick();
      db.close();
      return makeLedger();
    },
  };
}

afterEach(() => cleanup?.());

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
  expect((await reopened.read(user, '/upsert/search', { q: 'decaf' })).content).toMatchObject([draft]);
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
      expect(opts.headers['X-Entry-Version']).toBeUndefined();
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
      expect(opts.headers['X-Entry-Version']).toBeUndefined();
      throw Object.assign(new Error('Changed on the server'), { rejected: true });
    }
    if (method === 'DELETE') {
      expect(opts.headers['X-Entry-Version']).toBeUndefined();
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


it('retains group reads across process restarts and uses them only for transient errors', async () => {
  const { ledger, restart, setOwner } = setup();
  const key = '/upsert/groups?';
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
