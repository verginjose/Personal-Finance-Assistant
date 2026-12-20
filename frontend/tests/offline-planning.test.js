import { describe, expect, it, vi } from 'vitest';
import { createOfflinePlanning } from '../js/utils/offline/planning.js';

const owner = 'owner';
const goal = { id: 7, name: 'Emergency fund', currency: 'INR', savedAmount: 0, targetAmount: 100 };
const reject = (message, status) => Object.assign(new Error(message), { status, rejected: true });

function setup() {
  let state = null;
  const stored = () => structuredClone(state);
  const transport = vi.fn();
  const planning = createOfflinePlanning({
    store: async (_owner, _domain, apply) => {
      if (!apply) return stored();
      const result = apply(stored());
      state = result.state;
      return result.value;
    },
    transport,
    onChange: vi.fn(),
  });
  return { planning, transport };
}

describe('planning sync recovery', () => {
  it('discards unsent goals locally and retries a confirmed goal deletion on reconnect', async () => {
    const { planning, transport } = setup();
    const offline = async () => { throw Object.assign(new Error('Offline'), { transient: true }); };
    await planning.read(owner, 'goals', async () => [goal]);
    await planning.enqueue(owner, 'create_goal', { ...goal, name: 'Draft' });
    const draft = (await planning.read(owner, 'goals', offline)).find(row => row.id < 0);
    await planning.enqueue(owner, 'contribute', { amount: 2 }, draft.id);
    await planning.enqueue(owner, 'delete_goal', {}, draft.id);
    expect(await planning.read(owner, 'goals', offline)).toEqual([goal]);

    await planning.enqueue(owner, 'delete_goal', {}, goal.id);
    expect(await planning.read(owner, 'goals', offline)).toEqual([]);
    transport.mockRejectedValueOnce(new Error('Response lost')).mockResolvedValueOnce('');
    await expect(planning.sync(owner)).rejects.toThrow('Response lost');
    expect(await planning.read(owner, 'goals', offline)).toEqual([]);
    await planning.sync(owner);
    expect(transport.mock.calls).toEqual(Array(2).fill([
      owner, 'DELETE', '/command/goals/7', { params: { userId: owner } },
    ]));
    expect(await planning.read(owner, 'goals', offline)).toEqual([]);
  });

  it('keeps a rejected contribution visible after refreshing a deleted goal', async () => {
    const { planning, transport } = setup();
    await planning.read(owner, 'goals', async () => [goal]);
    await planning.enqueue(owner, 'contribute', { amount: 5 }, goal.id);
    transport.mockRejectedValueOnce(reject('Goal not found: 7', 404));
    await planning.sync(owner);

    expect(await planning.read(owner, 'goals', async () => [])).toEqual([]);
    const [failure] = await planning.failures(owner);
    expect(failure).toMatchObject({ type: 'contribute', goal: { name: goal.name }, ambiguous: false });
    await planning.discard(owner, failure.key);
    expect(await planning.failures(owner)).toEqual([]);
    await planning.sync(owner);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('drops queued contributions to a rejected new goal and preserves unrelated drafts', async () => {
    const { planning, transport } = setup();
    await planning.enqueue(owner, 'create_goal', goal);
    const [draft] = await planning.read(owner, 'goals', async () => []);
    await planning.enqueue(owner, 'contribute', { amount: 2 }, draft.id);
    transport.mockRejectedValueOnce(reject('The original result has expired.', 409));
    await planning.sync(owner);

    const [failure] = await planning.failures(owner);
    expect(failure).toMatchObject({ type: 'create_goal', dependents: 1, ambiguous: true });
    await planning.enqueue(owner, 'create_budget', { budgetAmount: 30 });
    await planning.discard(owner, failure.key);
    expect(await planning.read(owner, 'goals', async () => [])).toEqual([]);
    transport.mockResolvedValueOnce({ budgetId: 1, budgetAmount: 30 });
    await planning.sync(owner);
    expect(transport.mock.calls.map(([, , , options]) => options.body.type)).toEqual(['create_goal', 'create_budget']);
  });

  it('replays a recovered goal creation with the supplied operation key', async () => {
    const { planning, transport } = setup();
    const key = 'varavu-planning:11111111-1111-4111-8111-111111111111';
    transport.mockResolvedValueOnce({ id: 9, name: 'Draft', currency: 'INR', targetAmount: 10, savedAmount: 0 });
    await planning.enqueue(owner, 'create_goal',
      { name: 'Draft', targetAmount: '10.00', currency: 'INR' }, undefined, { key });
    await planning.sync(owner);
    expect(transport.mock.calls[0][3]).toMatchObject({
      headers: { 'X-Idempotency-Key': key },
      body: { type: 'create_goal', body: { name: 'Draft' } },
    });
  });

  it('replays a recovered contribution with its original null date', async () => {
    const { planning, transport } = setup();
    await planning.read(owner, 'goals', async () => [goal]);
    transport.mockResolvedValueOnce({ ...goal, savedAmount: 2 });
    await planning.enqueue(owner, 'contribute', { amount: 2, createdAt: null }, goal.id,
      { key: 'varavu-planning:11111111-1111-4111-8111-111111111111' });
    await planning.sync(owner);
    expect(transport.mock.calls[0][3].body).toEqual({
      type: 'contribute', goal: goal.id, body: { amount: 2, createdAt: null },
    });
  });

  it('keeps later contributions queued until the rejected contribution is dismissed', async () => {
    const { planning, transport } = setup();
    await planning.read(owner, 'goals', async () => [goal]);
    await planning.enqueue(owner, 'contribute', { amount: 5 }, goal.id);
    await planning.enqueue(owner, 'contribute', { amount: 2 }, goal.id);
    transport.mockRejectedValueOnce(reject('Contribution rejected', 400));
    await planning.sync(owner);
    expect(transport).toHaveBeenCalledTimes(1);

    const [failure] = await planning.failures(owner);
    await planning.discard(owner, failure.key);
    transport.mockResolvedValueOnce({ ...goal, savedAmount: 2 });
    await planning.sync(owner);
    expect(transport.mock.lastCall[3].body.body.amount).toBe(2);
    expect(await planning.failures(owner)).toEqual([]);
  });
});
