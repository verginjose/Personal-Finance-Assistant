import { describe, it, expect, beforeEach } from 'vitest';
import { Auth, api, invalidateReadCache } from '../js/utils/api.js';

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
const json = data => ({ status: 200, ok: true, text: async () => JSON.stringify(data) });
const calls = path => global.fetch.mock.calls.filter(([url]) => new URL(url).pathname.endsWith(path));

describe('in-flight GET sharing', () => {
  beforeEach(() => {
    Auth.save({ token: 't', refreshToken: 'r', userId: 'user-a', email: 'a@example.test' });
    invalidateReadCache();
  });

  it('shares one request for identical reads regardless of parameter order', async () => {
    const gate = deferred();
    global.fetch.mockImplementation(() => gate.promise);
    const first = api.get('/query/groups/9/balances', { a: 1, b: 2 });
    const second = api.get('/query/groups/9/balances', { b: 2, a: 1 });
    gate.resolve(json({ total: 5 }));
    await expect(first).resolves.toEqual({ total: 5 });
    await expect(second).resolves.toEqual({ total: 5 });
    expect(calls('/query/groups/9/balances')).toHaveLength(1);
  });

  it('keeps different parameters and different accounts separate', async () => {
    global.fetch.mockImplementation(async () => json({ ok: true }));
    await Promise.all([
      api.get('/query/groups/9/expenses', { page: 0 }),
      api.get('/query/groups/9/expenses', { page: 1 }),
    ]);
    Auth.save({ token: 't2', refreshToken: 'r', userId: 'user-b', email: 'b@example.test' });
    await api.get('/query/groups/9/expenses', { page: 0 });
    expect(calls('/query/groups/9/expenses')).toHaveLength(3);
  });

  it('lets one caller abort without cancelling the other', async () => {
    const gate = deferred();
    global.fetch.mockImplementation(() => gate.promise);
    const controller = new AbortController();
    const aborted = api.get('/query/groups/9/activity', {}, { signal: controller.signal });
    const kept = api.get('/query/groups/9/activity', {});
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
    gate.resolve(json({ content: [] }));
    await expect(kept).resolves.toEqual({ content: [] });
  });

  it('drops failed promises so the next read retries', async () => {
    global.fetch.mockRejectedValueOnce(new Error('offline'));
    await expect(api.get('/query/groups/9/members')).rejects.toThrow();
    global.fetch.mockImplementation(async () => json([{ userId: 'user-a' }]));
    await expect(api.get('/query/groups/9/members')).resolves.toEqual([{ userId: 'user-a' }]);
    expect(calls('/query/groups/9/members')).toHaveLength(2);
  });

  it('serves the short private group cache until a live change invalidates it', async () => {
    let name = 'Goa Trip';
    global.fetch.mockImplementation(async () => json([{ id: 9, name }]));
    await api.get('/query/groups');
    name = 'Goa Trip 2';
    expect((await api.get('/query/groups'))[0].name).toBe('Goa Trip');
    expect(calls('/query/groups')).toHaveLength(1);
    invalidateReadCache(['/query/groups']);
    expect((await api.get('/query/groups'))[0].name).toBe('Goa Trip 2');
  });

  it('does not share writes', async () => {
    global.fetch.mockImplementation(async () => json({}));
    await Promise.all([
      api.post('/command/groups/9/expenses', { amount: 500 }),
      api.post('/command/groups/9/expenses', { amount: 500 }),
    ]);
    expect(calls('/command/groups/9/expenses')).toHaveLength(2);
  });
});
