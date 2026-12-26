import { isAlreadyDeletedError, isConflictError } from './merge.js';

const DOMAIN = 'planning';
const empty = () => ({ goals: null, budgets: null, pending: [], receipts: { goals: {}, budgets: {} }, aliases: {}, nextId: -1, epochs: { goals: 0, budgets: 0 } });
const field = { create_goal: 'goals', contribute: 'goals', delete_goal: 'goals', create_budget: 'budgets', delete_budget: 'budgets' };
const isDelete = type => type === 'delete_goal' || type === 'delete_budget';
const money = (value) => {
  const text = String(value);
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) throw new Error('Enter an amount with at most two decimal places.');
  const [units, fraction = ''] = text.split('.');
  return BigInt(units) * 100n + BigInt(fraction.padEnd(2, '0'));
};
const amountOf = value => {
  const cents = money(value);
  if (cents <= 0n || cents > 999999999999n) throw new Error('The amount is outside the supported range.');
  return cents;
};

function project(state, domain, fallback = []) {
  const id = domain === 'goals' ? 'id' : 'budgetId';
  const entities = new Map((state[domain] || fallback).map(row => [row[id], { ...row }]));
  for (const [target, row] of Object.entries(state.receipts[domain])) {
    const key = Number(target);
    if (!entities.has(key) || domain === 'budgets' || money(entities.get(key).savedAmount) < money(row.savedAmount)) {
      entities.set(key, row);
    }
  }
  for (const op of state.pending) {
    if (field[op.type] !== domain) continue;
    const { body, target } = op;
    const pendingSync = !op.error;
    const syncError = op.error;
    const current = entities.get(target);
    if (isDelete(op.type)) {
      if (!op.error) entities.delete(target);
    } else if (op.type === 'create_goal') {
      entities.set(target, { ...body, id: target, createdAt: op.capturedAt, savedAmount: 0,
        progressPercentage: 0, completed: false, pendingSync, syncError });
    } else if (op.type === 'create_budget') {
      entities.set(target, { ...body, budgetId: target, pendingSync, syncError, spentAmount: null });
    } else if (current && !current.syncError) {
      const cents = money(current.savedAmount) + (op.error ? 0n : money(body.amount));
      const progressPercentage = Math.min(100, Number(cents) / Number(money(current.targetAmount)) * 100);
      entities.set(target, { ...current, savedAmount: Number(cents) / 100, progressPercentage,
        completed: progressPercentage >= 100, pendingSync, syncError });
    }
  }
  return [...entities.values()];
}

export function createOfflinePlanning({ store, transport, onChange }) {
  const use = (owner, fn) => store(owner, DOMAIN, fn && (value => fn(value || empty())));
  const load = async owner => (await use(owner)) || empty();

  async function read(owner, domain, fetchList, cachedList = async () => undefined) {
    const before = await load(owner);
    const unresolved = state => state.pending.some(op => field[op.type] === domain && op.envelope && !op.error);
    if (unresolved(before)) return project(before, domain);
    let fallback;
    try {
      const response = await fetchList();
      if (!Array.isArray(response)) throw new Error('The server did not provide a planning list.');
      fallback = response;
    } catch (error) {
      if (!error.transient) throw error;
      if (before[domain]) return project(await load(owner), domain);
      const cached = await cachedList();
      return use(owner, state => {
        if (!state[domain] && Array.isArray(cached)) state[domain] = cached;
        if (!state[domain] && !state.pending.some(op => field[op.type] === domain) && !Object.keys(state.receipts[domain]).length) {
          throw new Error('Open this page online to download its confirmed data.');
        }
        return { state, value: project(state, domain) };
      });
    }
    return use(owner, state => {
      if (state.epochs[domain] === before.epochs[domain]) {
        state[domain] = fallback;
        state.receipts[domain] = {};
        state.epochs[domain]++;
      }
      return { state, value: project(state, domain, unresolved(state) ? [] : fallback) };
    });
  }

  async function acceptDownload(owner, records, capturedAt) {
    await store(owner, DOMAIN, raw => {
      const state = raw || empty();
      let changed = false;
      for (const domain of ['goals', 'budgets']) {
        const record = records.find(item => item.path === '/query/' + domain);
        if (!Array.isArray(record?.value)) continue;
        // Never erase a pending/ambiguous server acknowledgement.
        if (state.pending.some(op => field[op.type] === domain && op.envelope)) continue;
        state[domain] = record.value;
        state.receipts[domain] = {};
        state.epochs[domain]++;
        changed = true;
      }
      return changed ? { state } : { skip: true };
    }, capturedAt);
  }

  async function enqueue(owner, type, input, goalId, { key } = {}) {
    const capturedAt = new Date().toISOString();
    const result = await use(owner, state => {
      if (state.pending.length >= 200) throw new Error('Sync existing planning changes before adding more.');
      const domain = field[type];
      const body = { ...input };
      let target;
      let goalContext;
      if (type === 'contribute') {
        target = state.aliases[goalId] ?? goalId;
        const goal = project(state, domain).find(row => row.id === target);
        if (!goal || goal.syncError) throw new Error('This goal is unavailable for offline contributions.');
        if (body.currency && body.currency !== goal.currency) throw new Error('Use the goal currency.');
        if (money(goal.savedAmount) + amountOf(body.amount) > 999999999999n) throw new Error('This contribution is too large.');
        // Keep createdAt exactly as the online request sent it. Rewriting a
        // null date would change the replay's idempotency fingerprint.
        goalContext = { name: goal.name, currency: goal.currency };
      } else if (isDelete(type)) {
        target = state.aliases[goalId] ?? goalId;
        const id = domain === 'goals' ? 'id' : 'budgetId';
        if (!project(state, domain).some(row => row[id] === target)) throw new Error('This item is unavailable for offline deletion.');
        const create = state.pending.find(op => op.target === target && field[op.type] === domain);
        if (target < 0 && create && !create.envelope && !create.error) {
          state.pending = state.pending.filter(op => op.target !== target || field[op.type] !== domain);
          return { state, value: { pendingSync: true } };
        }
      } else {
        amountOf(type === 'create_goal' ? body.targetAmount : body.budgetAmount);
        if (type === 'create_goal' && !body.name?.trim()) throw new Error('Enter a goal name.');
        target = state.nextId--;
      }
      state.pending.push({ key: key || 'varavu-planning:' + crypto.randomUUID(), type, target, body, capturedAt, goalContext });
      return { state, value: { pendingSync: true } };
    });
    onChange(owner);
    return result;
  }

  async function sync(owner) {
    for (let i = 0; i < 10; i++) {
      const state = await load(owner);
      const blocked = new Set(state.pending.filter(op => op.error).map(op => field[op.type] + ':' + op.target));
      const next = state.pending.find(op => !op.error
        && ((op.type !== 'contribute' && !isDelete(op.type)) || (op.target > 0 && !blocked.has(field[op.type] + ':' + op.target))));
      if (!next) return;
      const op = await use(owner, current => {
        const value = current.pending.find(op => op.key === next.key);
        if (!value) return { state: current };
        if (!value.envelope) {
          value.envelope = { type: value.type, body: value.body,
            ...(value.type === 'contribute' ? { goal: value.target } : {}) };
          current.epochs[field[value.type]]++;
        }
        return { state: current, value };
      });
      if (!op) continue;
      const domain = field[op.type];
      let response;
      let id;
      let alreadyConverged = false;
      try {
        if (isDelete(op.type)) {
          await transport(owner, 'DELETE', `/command/${domain}/${op.target}`, { params: { userId: owner } });
        } else response = await transport(owner, 'POST', '/command/planning/replay', {
          headers: { 'X-Idempotency-Key': op.key }, body: op.envelope,
        });
        id = domain === 'goals' ? response?.id : response?.budgetId;
        if (!isDelete(op.type) && (!Number.isSafeInteger(id) || id <= 0 || (op.type === 'contribute' && id !== op.target))) {
          throw new Error('The server did not confirm this planning change.');
        }
      } catch (error) {
        if (error.rejected && isDelete(op.type) && isAlreadyDeletedError(error)) {
          alreadyConverged = true;
        } else if (error.rejected && op.type === 'create_budget' && isConflictError(error)
            && !/expired|operation key/i.test(error.message || '')) {
          alreadyConverged = true;
        } else {
          // Older Command versions don't serve this route. Keep the same intent.
          if (!error.rejected) throw error;
          await use(owner, current => {
            const operation = current.pending.find(value => value.key === op.key);
            if (operation) {
              operation.error = error.message;
              operation.ambiguous = error.status === 409 && /expired|operation key/i.test(error.message);
            }
            return { state: current };
          });
          onChange(owner);
          continue;
        }
      }
      await use(owner, current => {
        current.pending = current.pending.filter(value => value.key !== op.key);
        if (isDelete(op.type)) {
          const key = domain === 'goals' ? 'id' : 'budgetId';
          current[domain] = (current[domain] || []).filter(row => row[key] !== op.target);
          delete current.receipts[domain][op.target];
        } else if (!alreadyConverged) current.receipts[domain][id] = response;
        current.epochs[domain]++;
        if (!alreadyConverged && (op.type === 'create_goal' || op.type === 'create_budget')) {
          current.aliases[op.target] = id;
          for (const value of current.pending) {
            if (field[value.type] === domain && value.target === op.target) value.target = id;
          }
        }
        return { state: current };
      });
      onChange(owner);
    }
  }

  function dependsOn(op, failure) {
    return op.key !== failure.key && failure.type.startsWith('create_')
      && field[op.type] === field[failure.type] && op.target === failure.target;
  }

  async function failures(owner) {
    const state = await load(owner);
    return state.pending.filter(op => op.error).map(op => {
      const goal = op.goalContext || state.goals?.find(row => row.id === op.target);
      return {
        key: op.key, type: op.type, target: op.target, body: op.body, goal,
        capturedAt: op.capturedAt, error: op.error,
        ambiguous: op.ambiguous ?? /original result has expired|operation key is already in use/i.test(op.error),
        dependents: state.pending.filter(value => dependsOn(value, op)).length,
      };
    });
  }

  async function discard(owner, key) {
    await use(owner, state => {
      const failure = state.pending.find(op => op.key === key && op.error);
      if (failure) {
        state.pending = state.pending.filter(op => op.key !== key && !dependsOn(op, failure));
      }
      return { state };
    });
    onChange(owner);
  }

  return { read, enqueue, sync, failures, discard, acceptDownload };
}
