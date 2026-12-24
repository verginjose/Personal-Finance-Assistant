import { describe, it, expect, beforeEach, beforeAll, vi } from 'vitest';
import { Auth, SseManager } from '../js/utils/api.js';
import { initLiveSync, catchUp, getSyncState } from '../js/utils/live-sync.js';

const json = data => ({ status: 200, ok: true, text: async () => JSON.stringify(data) });

beforeAll(() => {
  global.EventSource = class { constructor() { this.addEventListener = vi.fn(); this.close = vi.fn(); } };
  initLiveSync();
});

function collectUpdates() {
  const seen = [];
  const handler = e => seen.push(e.detail);
  window.addEventListener('varavu-live-update', handler);
  return { seen, stop: () => window.removeEventListener('varavu-live-update', handler) };
}

describe('shared live change handler', () => {
  beforeEach(() => {
    Auth.save({ token: 't', refreshToken: 'r', userId: 'user-a', email: 'a@example.test' });
    window.dispatchEvent(new Event('auth-change'));
  });

  it('batches a burst of silent change events into one scoped update', async () => {
    const { seen, stop } = collectUpdates();
    for (const operation of ['create', 'update', 'delete']) {
      window.dispatchEvent(new CustomEvent('app-change', {
        detail: { schemaVersion: 1, eventId: `evt-${operation}`, entity: 'group-expense', operation, entityId: '456', groupId: '42', revision: 8 },
      }));
    }
    await vi.waitFor(() => expect(seen).toHaveLength(1), { timeout: 1000 });
    stop();
    expect(seen[0].owner).toBe('user-a');
    expect([...seen[0].groupIds]).toEqual(['42']);
    expect([...seen[0].operations].sort()).toEqual(['create', 'delete', 'update']);
    expect(seen[0].events).toHaveLength(3);
  });

  it('catches up across cursor pages and only reports Live after catch-up', async () => {
    SseManager.setCursor('user-a', 'c0');
    global.fetch.mockImplementation(async url => {
      const u = new URL(url);
      if (u.pathname.endsWith('/notifications/changes')) {
        return u.searchParams.get('cursor') === 'c0'
          ? json({ events: [{ entity: 'transaction', operation: 'update', entityId: '1' }], nextCursor: 'c1', hasMore: true })
          : json({ events: [{ entity: 'transaction', operation: 'delete', entityId: '1' }], nextCursor: 'c2', hasMore: false });
      }
      return json({});
    });
    const { seen, stop } = collectUpdates();
    await catchUp({ force: true });
    stop();
    expect(seen.at(-1).events.map(e => e.operation)).toEqual(['update', 'delete']);
    expect(SseManager.getCursor('user-a')).toBe('c2');
    expect(getSyncState().caughtUp).toBe(true);
    expect(getSyncState().lastSyncAt).toBeTypeOf('number');
  });

  it('keeps a missed change recoverable when a newer live event arrives first', async () => {
    SseManager.setCursor('user-a', 'v1:4');
    const { seen, stop } = collectUpdates();
    window.dispatchEvent(new CustomEvent('app-change', {
      detail: { entity: 'transaction', operation: 'update', cursor: 'v1:6' },
    }));
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(SseManager.getCursor('user-a')).toBe('v1:4');
    global.fetch.mockImplementation(async () => json({
      events: [{ entity: 'transaction', operation: 'delete', cursor: 'v1:5' }],
      nextCursor: 'v1:6', hasMore: false,
    }));
    await catchUp({ force: true });
    stop();
    expect(seen.at(-1).events[0].operation).toBe('delete');
    expect(SseManager.getCursor('user-a')).toBe('v1:6');
  });

  it('ignores a superseded replay response', async () => {
    SseManager.setCursor('user-a', 'v1:1');
    let release;
    global.fetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
      .mockImplementationOnce(async () => json({ events: [], nextCursor: 'v1:3' }));
    const older = catchUp({ force: true });
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    await catchUp({ force: true });
    release(json({ events: [], nextCursor: 'v1:2' }));
    await older;
    expect(SseManager.getCursor('user-a')).toBe('v1:3');
  });

  it('invalidates all views when replay exceeds the page budget', async () => {
    SseManager.setCursor('user-a', 'v1:0');
    let pages = 0;
    global.fetch.mockImplementation(async url => new URL(url).searchParams.has('cursor')
      ? json({ events: [], hasMore: true, nextCursor: `v1:${++pages * 200}` })
      : json({ events: [], nextCursor: 'v1:1042' }));
    const { seen, stop } = collectUpdates();
    await catchUp({ force: true });
    stop();
    expect(pages).toBe(5);
    expect(seen.at(-1).resync).toBe(true);
    expect(SseManager.getCursor('user-a')).toBe('v1:1042');
  });

  it('marks sync failed and keeps the cursor when catch-up fails', async () => {
    SseManager.setCursor('user-a', 'keep-me');
    global.fetch.mockRejectedValue(new Error('offline'));
    await catchUp({ force: true });
    expect(getSyncState().status).toBe('failed');
    expect(SseManager.getCursor('user-a')).toBe('keep-me');
  });

  it('requests a scoped resync when the server cursor has expired', async () => {
    SseManager.setCursor('user-a', 'expired');
    global.fetch.mockImplementation(async () => json({ events: [], resyncRequired: true, nextCursor: 'fresh', hasMore: false }));
    const { seen, stop } = collectUpdates();
    await catchUp({ force: true });
    stop();
    expect(seen.at(-1).resync).toBe(true);
    expect(SseManager.getCursor('user-a')).toBe('fresh');
  });
});
