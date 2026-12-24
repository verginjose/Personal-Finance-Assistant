import { describe, expect, it, vi } from 'vitest';
import { createNotificationReads } from '../js/utils/offline/notification-reads.js';

function memoryStore(initial) {
  let current = initial ? structuredClone(initial) : null;
  return async (_owner, _domain, apply) => {
    if (!apply) return current ? structuredClone(current) : null;
    const { state, value } = await apply(current ? structuredClone(current) : null);
    current = structuredClone(state);
    return value;
  };
}

describe('offline notification reads', () => {
  it('prunes acknowledged IDs beyond 200 so 1,000+ historical clears never block new marks', async () => {
    const legacy = {};
    for (let i = 1; i <= 1005; i++) {
      legacy[String(i)] = { readAt: `2026-12-01T00:00:${String(i % 60).padStart(2, '0')}Z`, pending: false };
    }
    const store = memoryStore(legacy);
    const transport = vi.fn(async () => ({ message: 'Notification marked read' }));
    const onChange = vi.fn();
    const reads = createNotificationReads({ store, transport, onChange });

    await expect(reads.mark('u1', 5001)).resolves.toEqual({ pendingSync: true });
    await reads.sync('u1');
    expect(transport).toHaveBeenCalledWith('u1', 'POST', '/command/notifications/5001/read');
    await expect(reads.mark('u1', 5002)).resolves.toEqual({ pendingSync: true });

    const stored = await store('u1', 'notification-reads');
    expect(Object.keys(stored.reads).length).toBeLessThanOrEqual(202);
    expect(stored.reads['5002'].pending).toBe(true);
  });

  it('never drops pending reads when pruning acknowledged history', async () => {
    const seed = { reads: {}, actions: [] };
    for (let i = 1; i <= 300; i++) {
      seed.reads[String(i)] = { readAt: '2026-12-01T00:00:00Z', pending: false, ackedAt: '2026-12-01T00:01:00Z' };
    }
    seed.reads['9001'] = { readAt: '2026-12-20T00:00:00Z', pending: true };
    const store = memoryStore(seed);
    const reads = createNotificationReads({ store, transport: vi.fn(), onChange: vi.fn() });

    await reads.mark('u1', 9002);
    const stored = await store('u1', 'notification-reads');
    expect(stored.reads['9001']?.pending).toBe(true);
    expect(stored.reads['9002']?.pending).toBe(true);
  });

  it('projects observed clear actions without hiding newer arrivals and replays chunks of 100', async () => {
    const store = memoryStore();
    const transport = vi.fn(async (_o, _m, _p, opts) => ({ affected: opts.body.ids.length }));
    const reads = createNotificationReads({ store, transport, onChange: vi.fn() });

    const observedIds = Array.from({ length: 120 }, (_, i) => i + 1);
    await reads.markObserved('u1', 'clear', observedIds);

    const projected = await reads.project('u1', {
      items: [
        { id: 120, message: 'Old observed', readAt: null },
        { id: 999, message: 'Arrived while offline', readAt: null },
      ],
      unread: 2,
    }, false);

    expect(projected.items.map((item) => item.id)).toEqual([999]);
    expect(projected.unread).toBe(1);

    await reads.sync('u1');
    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls[0][3].body.ids).toHaveLength(100);
    expect(transport.mock.calls[1][3].body.ids).toHaveLength(20);
    expect(transport.mock.calls[0][3].headers['X-Idempotency-Key']).toMatch(/^varavu-notifications:clear:/);
  });
});
