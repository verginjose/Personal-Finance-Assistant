import { instant } from '../ledger-time.js';
import {
  fetchGroupExpense, groupExpenseMatches, hasGroupExpenseConflict,
  isAlreadyDeletedError, isConflictError, mergeGroupExpense,
} from './merge.js';

const empty = () => ({ pending: [], pages: {}, nextId: -1, epoch: 0 });
const expensePath = group => `/command/groups/${group}/expenses`;
const sameExpense = (left, right) => left.group === right.group && left.target === right.target;
const parseRevision = (value) => {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};

export function groupExpenseRequest(owner, { kind, group, target, body, key }) {
  const headers = { 'X-Idempotency-Key': key };
  const revision = parseRevision(body?.revision);
  if (revision !== null && kind !== 'create') headers['X-Expense-Revision'] = String(revision);
  const creating = kind === 'create';
  const path = expensePath(group) + (creating ? '' : '/' + target);
  const method = { create: 'POST', update: 'PUT', delete: 'DELETE' }[kind];
  let options;
  if (kind === 'delete') {
    options = { headers, params: { userId: owner } };
  } else {
    const clean = { ...(body || {}) };
    delete clean.revision;
    options = { headers, body: creating ? clean : { ...clean, id: target } };
  }
  return { method, path, options };
}

function applyChange(page, op, firstPage, confirmed) {
  const content = page.content.slice();
  const index = content.findIndex(entry => entry.id === op.target);
  let count = page.totalElements ?? content.length;
  if (op.kind === 'delete') {
    if (index >= 0) {
      content.splice(index, 1);
      count--;
    }
  } else {
    const entry = { ...content[index], ...op.body, id: op.target };
    if (!confirmed) entry.pendingSync = true;
    if (index >= 0) content[index] = entry;
    else if (op.kind === 'create') {
      count++;
      if (firstPage) content.unshift(entry);
    }
    content.sort((a, b) => Date.parse(b.expenseDate || b.createdAt) - Date.parse(a.expenseDate || a.createdAt) || b.id - a.id);
  }
  return { ...page, content, totalElements: count };
}

// Keep the first expense page of each group ahead of historical pages.
// A larger first-page budget accommodates groups with many split members.
const PAGE_LIMIT = 200;
function cachePage(state, key, group, params, page) {
  const firstPage = Number(params?.page || 0) === 0;
  const limit = firstPage ? 48_000 : 24_000;
  if (new TextEncoder().encode(JSON.stringify(page)).length > limit) return;
  delete state.pages[key];
  state.pages[key] = { group, firstPage, page };
  const keys = Object.keys(state.pages);
  if (keys.length > PAGE_LIMIT) {
    const oldestHistory = keys.find(k => !state.pages[k].firstPage);
    delete state.pages[oldestHistory || keys[0]];
  }
}

export function createWebGroups({ store, transport, onChange }) {
  const access = (owner, apply) => store(owner, 'shared-expenses', apply && (state => apply(state || empty())));
  const load = async owner => (await access(owner)) || empty();

  async function read(owner, group, key, params, fetchPage, readLegacy, cacheFallback) {
    const previous = await load(owner);
    let fallback;
    try {
      const page = await fetchPage();
      if (!Array.isArray(page?.content)) throw new Error('The server did not provide a shared expense page.');
      fallback = page;
      await access(owner, state => {
        if (previous.epoch === state.epoch) {
          // Bound the encrypted page cache independently of pending changes.
          delete state.pages[key];
          cachePage(state, key, group, params, page);
        }
        return { state };
      });
    } catch (error) {
      if (!error.transient && [403, 404].includes(error.status)) {
        await access(owner, state => {
          state.epoch++;
          for (const [pageKey, saved] of Object.entries(state.pages)) {
            if (saved.group === group) delete state.pages[pageKey];
          }
          return { state };
        });
      }
      if (!error.transient || !cacheFallback) throw error;
      if (!previous.pages[key] && !previous.restricted?.[group] &&
          (!previous.directory || previous.directory.includes(group))) {
        fallback = await readLegacy();
        if (fallback) {
          await access(owner, state => {
            if (previous.epoch === state.epoch && !state.pages[key]) {
              cachePage(state, key, group, params, fallback);
            }
            return { state };
          });
        }
      }
    }
    const state = await load(owner);
    let page = state.pages[key]?.page ?? fallback;
    if (!page) throw Object.assign(new Error('This expense page has not been downloaded for offline use.'), {
      transient: true, code: 'OFFLINE_CACHE_MISS',
    });
    const pending = state.pending.filter(op => op.group === group);
    const blocked = pending.filter(op => op.error);
    for (const op of pending) {
      if (!blocked.some(failure => sameExpense(failure, op))) {
        page = applyChange(page, op, Number(params?.page || 0) === 0, false);
      }
    }
    return { ...page, totalPages: Math.ceil((page.totalElements ?? page.content.length) / Number(params?.size || page.size || 20)),
      pendingChanges: pending.length > 0 };
  }

  async function acceptDownload(owner, records, capturedAt) {
    await store(owner, 'shared-expenses', raw => {
      const state = raw || empty();
      const pendingGroups = new Set(state.pending.filter(op => op.request).map(op => op.group));
      const directory = records.find(record => record.path === '/query/groups' && Array.isArray(record.value));
      const allowed = directory && new Set(directory.value
        .filter(group => group.currentUserStatus === 'ACCEPTED').map(group => Number(group.id)));
      const denied = new Set();
      const limits = new Map();
      state.restricted ??= {};
      for (const record of records) {
        const match = record.path.match(/^\/query\/groups\/(\d+)(?:\/expenses)?$/);
        if (!match) continue;
        const group = Number(match[1]);
        if (record.denied) denied.add(group);
        if (record.path.endsWith('/expenses') && Number(record.params?.page || 0) === 0 &&
            Number.isInteger(record.value?.totalPages)) limits.set(group, record.value.totalPages);
      }
      // A legacy exact-query fallback must never restore a removed page.
      for (const group of [...denied, ...limits.keys()]) state.restricted[group] = true;
      if (allowed) state.directory = [...allowed];
      const excluded = group => denied.has(group) || (allowed && !allowed.has(group));
      const stale = (group, page) => !pendingGroups.has(group) && page > 0 && page >= limits.get(group);
      for (const [key, saved] of Object.entries(state.pages)) {
        const page = Number(new URLSearchParams(key.split('?')[1]).get('page') || saved.page?.number || 0);
        if (excluded(saved.group) || stale(saved.group, page)) delete state.pages[key];
      }
      for (const record of records) {
        const match = record.path.match(/^\/query\/groups\/(\d+)\/expenses$/);
        if (!match || !Array.isArray(record.value?.content)) continue;
        const group = Number(match[1]);
        if (excluded(group) || pendingGroups.has(group) || stale(group, Number(record.params?.page))) continue;
        cachePage(state, record.key, group, record.params, record.value);
      }
      state.epoch++;
      return { state };
    }, capturedAt);
  }

  async function enqueue(owner, kind, group, input, key, request) {
    const result = await access(owner, state => {
      const body = { ...input };
      let target = kind === 'create' ? state.nextId-- : Number(body.id);
      delete body.id;
      if (!Number.isSafeInteger(target) || target === 0) throw new Error('This shared expense is unavailable on this device.');
      if (kind === 'create') body.expenseDate ??= new Date().toISOString();
      if (body.expenseDate) instant(body.expenseDate);
      let saved;
      if (kind !== 'create' && target > 0) {
        saved = Object.values(state.pages).filter(page => page.group === group)
          .flatMap(page => page.page.content).find(entry => entry.id === target);
        if (!request && body.revision == null && saved?.revision != null) body.revision = saved.revision;
      }
      const related = state.pending.filter(op => sameExpense(op, { group, target }));
      if (related.some(op => op.error)) throw new Error('Review the failed sync for this shared expense first.');
      const draft = !request && related.length === 1 && related[0].kind === 'create' && !related[0].request && !related[0].key.startsWith('ocr-')
        ? related[0] : null;
      if (draft && kind === 'delete') state.pending = state.pending.filter(op => op !== draft);
      else if (draft) draft.body = { ...draft.body, ...body };
      else {
        const duplicate = state.pending.find(op => op.key === key);
        if (duplicate) {
          if (duplicate.group !== group || duplicate.kind !== kind || JSON.stringify(duplicate.body) !== JSON.stringify(body)) {
            throw new Error('This operation already has a pending confirmation.');
          }
          target = duplicate.target;
        } else {
          if (target < 0 && !related.length && kind !== 'create') throw new Error('This shared expense has already changed. Reopen the group.');
          if (state.pending.length >= 200) throw new Error('Sync existing group changes before adding more.');
          state.pending.push({
            key, kind, group, target, body, request,
            ...(kind === 'update' && saved ? { base: saved } : {}),
          });
        }
      }
      return { state, value: { ...body, id: target, pendingSync: true } };
    });
    onChange(owner);
    return result;
  }

  async function sync(owner) {
    for (let count = 0; count < 10; count++) {
      const op = await access(owner, state => {
        const next = state.pending.find(candidate => !state.pending.some(failure => failure.error && sameExpense(candidate, failure)));
        if (!next) return { state };
        next.request ||= groupExpenseRequest(owner, next);
        return { state, value: next };
      });
      if (!op) return;
      let response;
      let resolvedAsDeleted = false;
      const attemptReplay = async (req) => {
        const res = await transport(owner, req.method, req.path, req.options);
        if (op.kind !== 'delete' && (!Number.isSafeInteger(res?.id) || res.id <= 0
            || (op.kind === 'update' && res.id !== op.target))) {
          throw new Error('The server did not confirm this shared expense.');
        }
        return res;
      };
      try {
        response = await attemptReplay(op.request);
      } catch (error) {
        let resolved = false;
        if (error.rejected && isAlreadyDeletedError(error) && ['delete', 'update'].includes(op.kind)) {
          resolvedAsDeleted = true;
          resolved = true;
        } else if (error.rejected && isConflictError(error) && ['update', 'delete'].includes(op.kind) && op.target > 0) {
          let lastError = error;
          for (let retry = 0; retry < 2 && !resolved; retry++) {
            let server;
            try {
              server = await fetchGroupExpense(transport, owner, op.group, op.target);
            } catch (fetchError) {
              if (isAlreadyDeletedError(fetchError)) {
                resolvedAsDeleted = true;
                resolved = true;
                break;
              }
              throw fetchError;
            }
            if (op.kind === 'update' && groupExpenseMatches(op.body, server)) {
              response = server;
              resolved = true;
              break;
            }
            if (op.kind === 'delete') {
              lastError = Object.assign(
                new Error('This shared expense changed on the server before your deletion synced. Review the latest expense before deleting.'),
                { rejected: true, status: 409 },
              );
              break;
            }
            if (hasGroupExpenseConflict(op.base, op.body, server)) {
              lastError = Object.assign(
                new Error('This shared expense changed on the server. Review changes before applying your draft.'),
                { rejected: true, status: 409 },
              );
              break;
            }
            const freshKey = `varavu-group:${op.kind}:${crypto.randomUUID()}`;
            const mergedBody = mergeGroupExpense(op.base, op.body, server);
            const retryReq = groupExpenseRequest(owner, {
              kind: op.kind,
              group: op.group,
              target: op.target,
              body: mergedBody,
              key: freshKey,
            });
            // Persist the new wire key and body before a possibly ambiguous send.
            await access(owner, state => {
              const pending = state.pending.find(item => item.key === op.key);
              if (!pending) throw new Error('Pending change no longer exists.');
              pending.request = retryReq;
              return { state };
            });
            try {
              response = await attemptReplay(retryReq);
              resolved = true;
            } catch (retryError) {
              lastError = retryError;
              if (isAlreadyDeletedError(retryError)) {
                resolvedAsDeleted = true;
                resolved = true;
                break;
              }
              if (!retryError.rejected) throw retryError;
              if (!isConflictError(retryError)) break;
            }
          }
          if (!resolved) {
            error = lastError;
          }
        }
        if (!resolved) {
          if (!error.rejected) throw error;
          await access(owner, state => {
            const current = state.pending.find(item => item.key === op.key);
            if (current) {
              current.error = error.message;
              current.ambiguous = error.status === 409 && /expired|operation key/i.test(error.message);
            }
            return { state };
          });
          onChange(owner);
          continue;
        }
      }
      await access(owner, state => {
        state.epoch++;
        state.pending = state.pending.filter(item => item.key !== op.key);
        const dependent = state.pending.find(item => sameExpense(item, op));
        if (dependent && parseRevision(response?.revision) !== null) {
          dependent.body.revision = parseRevision(response.revision);
          if (dependent.request?.options?.headers && ['update', 'delete'].includes(dependent.kind)) {
            dependent.request.options.headers['X-Expense-Revision'] = String(dependent.body.revision);
          }
        }
        if (op.kind === 'create') {
          for (const item of state.pending.filter(item => sameExpense(item, op))) item.target = response.id;
        }
        const confirmed = {
          ...op,
          kind: resolvedAsDeleted ? 'delete' : op.kind,
          target: response?.id ?? op.target,
          body: response,
        };
        for (const saved of Object.values(state.pages)) {
          if (saved.group === op.group) saved.page = applyChange(saved.page, confirmed, saved.firstPage, true);
        }
        return { state };
      });
      onChange(owner);
    }
  }

  async function status(owner) {
    const state = await load(owner);
    const failed = state.pending.find(op => op.error);
    return { pending: state.pending.length, failure: failed && {
      target: failed.target, groupId: failed.group, message: failed.error, ambiguous: failed.ambiguous,
      name: failed.body.description,
      drafts: state.pending.filter(op => sameExpense(op, failed)).map(op => ({ kind: op.kind, draft: op.body })),
    } };
  }

  async function discard(owner, target, group) {
    await access(owner, state => {
      if (state.pending.some(op => sameExpense(op, { target, group }) && op.error && !op.ambiguous)) {
        state.pending = state.pending.filter(op => !sameExpense(op, { target, group }));
      }
      return { state };
    });
    onChange(owner);
  }

  return { read, enqueue, sync, status, discard, acceptDownload };
}
