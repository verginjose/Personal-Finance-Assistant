import { pageOf, project } from '../offline-ledger.js';
import { ledgerSummary } from '../ledger-summary.js';
import { instant } from '../ledger-time.js';
import { LOCAL_ANALYTICS_PATHS, localAnalytics } from './analytics.js';
import {
  isAlreadyDeletedError, isConflictError, mergePersonalEntry, personalEntryMatches,
} from './merge.js';

const DOMAIN = 'personal-ledger';
const empty = () => ({ entries: [], pending: [], aliases: {}, nextId: -1, snapshot: null, complete: false });
const versionOf = entry => entry.updatedAt ?? 'none';
const detailPath = /^\/query\/entries\/(-?\d+)$/;
const projected = state => project(
  state.entries.map(entry => ({ id: entry.id, body: JSON.stringify(entry) })),
  state.pending.map(op => ({ ...op, body: JSON.stringify(op.body) })),
);

export function ledgerRequest(owner, { kind, body, target, key, version }) {
  const headers = { 'X-Idempotency-Key': key };
  if (kind === 'create') return ['POST', '/command/create', { headers, body }];
  if (version != null) headers['X-Entry-Version'] = version;
  if (kind === 'update') return ['PUT', '/command/update', { headers, body: { ...body, id: target } }];
  return ['DELETE', '/command/delete/' + target, { headers, params: { userId: owner } }];
}

function requestFor(owner, op) {
  return ledgerRequest(owner, op);
}

function safeEntry(entry) {
  const receipt = entry.receiptUrl;
  return receipt && !/^\/api\/storage\/receipts\/[A-Za-z0-9._/-]+$/.test(receipt)
    ? { ...entry, receiptUrl: null } : entry;
}

export async function downloadLedgerSnapshot(owner, transport, probe) {
  if (probe?.outboxProtocol !== 1 || typeof probe.snapshot !== 'string') throw new Error('Safe ledger snapshot is unavailable.');
  const entries = [];
  let after = 0;
  while (true) {
    const page = await transport(owner, 'GET', '/query/ledger/snapshot', {
      params: { userId: owner, after, snapshot: probe.snapshot },
    });
    if (page?.snapshot !== probe.snapshot || page.outboxProtocol !== 1 || !Array.isArray(page.content)) {
      throw new Error('A consistent server ledger is unavailable.');
    }
    for (const row of page.content) {
      if (!Number.isSafeInteger(row?.id) || row.id <= after || row.userId !== owner) {
        throw new Error('Unexpected ledger record.');
      }
      after = row.id;
      entries.push(safeEntry(row));
      if (entries.length > 25_000) throw new Error('The browser offline ledger limit was reached.');
    }
    if (page.next == null) break;
    if (!page.content.length || page.next !== after) throw new Error('Invalid ledger page.');
  }
  return { entries, snapshot: probe.snapshot };
}

export function createWebLedger({ store, transport, onChange }) {
  const access = (owner, apply) => store(owner, DOMAIN, apply && (state => apply(state || empty())));
  const load = async owner => (await access(owner)) || empty();

  async function read(owner, path, params, currency) {
    const state = await load(owner);
    const entries = projected(state);
    const match = path.match(detailPath);
    if (match) {
      const id = Number(match[1]);
      if (entries.has(state.aliases[id] ?? id)) return entries.get(state.aliases[id] ?? id);
      if (state.complete || id < 0) throw new Error('This transaction is unavailable on this device.');
      return undefined;
    }
    if (!state.complete) return undefined;
    if (path === '/query/summary') {
      const { content } = pageOf(entries, { ...params, page: 0, size: Number.MAX_SAFE_INTEGER });
      return ledgerSummary(content, params.currency || currency);
    }
    if (LOCAL_ANALYTICS_PATHS.has(path)) {
      const rangeParams = {
        startDate: params.startDate,
        endDate: params.endDate,
        startUtc: params.startUtc,
        endUtc: params.endUtc,
        tzOffsetMinutes: params.tzOffsetMinutes,
        page: 0,
        size: Number.MAX_SAFE_INTEGER,
      };
      const { content } = pageOf(entries, rangeParams);
      return localAnalytics(path, content, params, currency);
    }
    return pageOf(entries, params);
  }

  async function projectContributionHistory(owner, page) {
    if (!Array.isArray(page?.content)) return page;
    const state = await load(owner);
    const deleted = new Set(state.pending.filter(op => op.kind === 'delete' && !op.error).map(op => op.target));
    return { ...page, content: page.content.filter(entry => !deleted.has(entry.id)) };
  }

  async function enqueue(owner, kind, input, base, {
    key: suppliedKey, version: suppliedVersion, request, exact = false,
  } = {}) {
    const result = await access(owner, state => {
      if (!state.complete) throw new Error('Connect to finish downloading your ledger before editing offline.');
      if (state.pending.length >= 500) throw new Error('Reconnect to sync your pending transaction changes.');
      const supplied = Number(input.id);
      const target = kind === 'create' ? state.nextId-- : state.aliases[supplied] ?? supplied;
      const related = state.pending.filter(op => op.target === target);
      if (related.some(op => op.error)) throw new Error('Review the pending sync conflict for this transaction first.');
      const current = projected(state).get(target);
      if (kind !== 'create' && !current) throw new Error('This transaction is unavailable on this device.');
      if (current?.groupId || current?.groupName) throw new Error('Edit this transaction from its group.');
      let body;
      if (kind !== 'delete') {
        // `exact` keeps the recovered body identical to the request that just
        // failed, so the queued replay matches its idempotency fingerprint.
        body = exact
          ? { ...input }
          : safeEntry({ ...input, userId: owner, createdAt: input.createdAt ?? current?.createdAt ?? new Date().toISOString() });
        delete body.id;
        delete body.updatedAt;
        delete body.pendingSync;
        if (!exact) {
          instant(body.createdAt);
          if (body.originalTransactionId < 0) {
            body.originalTransactionId = state.aliases[body.originalTransactionId];
            if (!body.originalTransactionId) throw new Error('Wait for the original transaction to sync before linking a refund.');
          }
        }
      }
      const draft = related.find(op => op.kind === 'create' && !op.request);
      const compactable = draft && related.length === 1 && !draft.body.recurring && !draft.body.receiptUrl
        && !draft.body.originalTransactionId && draft.body.category !== 'GOAL'
        && !body?.recurring && !body?.receiptUrl && !body?.originalTransactionId && body?.category !== 'GOAL';
      if (compactable && kind === 'delete') {
        state.pending = state.pending.filter(op => op !== draft);
      } else if (compactable) {
        draft.body = { ...draft.body, ...body };
      } else {
        const key = suppliedKey || `varavu-offline:${kind}:${crypto.randomUUID()}`;
        const version = kind === 'create' ? 'none'
          : suppliedVersion !== undefined ? suppliedVersion
            : Object.hasOwn(base || input, 'updatedAt') && supplied > 0 ? versionOf(base || input) : versionOf(current);
        // The edit payload holds new values. Only the pre-edit row is a merge base.
        const baseSnapshot = kind === 'update' ? (base || current) : undefined;
        state.pending.push({
          key, kind, target, body, version, name: current?.name ?? body?.name,
          ...(baseSnapshot ? { base: baseSnapshot } : {}),
          ...(request ? { request } : {}),
        });
      }
      return { state, value: kind === 'delete' ? { pendingSync: true }
        : { ...current, ...body, id: target, pendingSync: true } };
    });
    onChange(owner, true);
    return result;
  }

  async function pull(owner, probe) {
    const saved = await load(owner);
    if (saved.snapshot === probe.snapshot) return;
    const { entries, snapshot } = await downloadLedgerSnapshot(owner, transport, probe);
    await access(owner, state => ({ state: { ...state, entries, snapshot, complete: true } }));
    onChange(owner, true);
  }

  async function acceptDownload(owner, snapshot, capturedAt) {
    if (typeof snapshot?.snapshot !== 'string' || !Array.isArray(snapshot.entries) ||
        snapshot.entries.length > 25_000 || snapshot.entries.some((entry, i) =>
          entry?.userId !== owner || !Number.isSafeInteger(entry.id) || entry.id <= (snapshot.entries[i-1]?.id ?? 0))) return;
    // An attempted write may already be reflected in the new server snapshot,
    // but we don't have its ACK. Keep the original projection and replay it
    // normally rather than double-counting an ambiguous operation.
    await store(owner, DOMAIN, raw => {
      const state = raw || empty();
      if (state.pending.some(op => op.request)) return { skip: true };
      return { state: { ...state, entries: snapshot.entries.map(safeEntry),
        snapshot: snapshot.snapshot, complete: true } };
    }, capturedAt);
  }

  async function sync(owner) {
    await navigator.locks.request('varavu-ledger-replay:' + owner, { ifAvailable: true }, async lock => {
      if (!lock) return;
      const probe = await transport(owner, 'GET', '/query/ledger/snapshot', { params: { userId: owner, probe: true } });
      if (probe?.outboxProtocol !== 1 || typeof probe.snapshot !== 'string') throw new Error('Safe ledger replay is unavailable.');
      let acknowledged = false;
      for (let index = 0; index < 10; index++) {
        const pending = (await load(owner)).pending;
        const blocked = new Set(pending.filter(op => op.error).map(op => op.target));
        const next = pending.find(op => !blocked.has(op.target));
        if (!next) break;
        const op = await access(owner, state => {
          const current = state.pending.find(op => op.key === next.key);
          if (!current || (current.target < 0 && current.kind !== 'create')) return { state };
          current.request ||= requestFor(owner, current);
          return { state, value: current };
        });
        if (!op) break;
        let confirmed;
        let resolvedAsDeleted = false;
        const attemptReplay = async (req) => {
          const res = await transport(owner, ...req);
          if (op.kind === 'delete' && res?.message !== 'Entry deleted successfully') {
            throw new Error('The server did not confirm the deletion.');
          }
          if (op.kind !== 'delete' && (res?.userId !== owner || !Number.isSafeInteger(res.id)
              || res.id <= 0 || (op.kind !== 'create' && res.id !== op.target)
              || typeof res.offlineAppliedVersion !== 'string')) {
            throw new Error('The server did not confirm this transaction change.');
          }
          return res;
        };
        try {
          confirmed = await attemptReplay(op.request);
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
                server = await transport(owner, 'GET', `/query/entries/${op.target}`, {
                  params: { userId: owner, consistency: 'primary' },
                });
              } catch (fetchError) {
                if (isAlreadyDeletedError(fetchError)) {
                  resolvedAsDeleted = true;
                  resolved = true;
                  break;
                }
                throw fetchError;
              }
              if (op.kind === 'update' && personalEntryMatches(op.body, server)) {
                confirmed = { ...server, offlineAppliedVersion: versionOf(server) };
                resolved = true;
                break;
              }
              const freshKey = `varavu-offline:${op.kind}:${crypto.randomUUID()}`;
              const mergedBody = op.kind === 'update'
                ? mergePersonalEntry(op.base, op.body, server)
                : undefined;
              const retryReq = ledgerRequest(owner, {
                kind: op.kind,
                target: op.target,
                body: mergedBody,
                key: freshKey,
                version: versionOf(server),
              });
              // Persist the new wire key and body before a possibly ambiguous send.
              await access(owner, state => {
                const pending = state.pending.find(item => item.key === op.key);
                if (!pending) throw new Error('Pending change no longer exists.');
                pending.request = retryReq;
                return { state };
              });
              try {
                confirmed = await attemptReplay(retryReq);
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
              const current = state.pending.find(value => value.key === op.key);
              if (current) {
                current.error = error.message;
                current.ambiguous = error.status === 409 && /expired|operation key/i.test(error.message);
              }
              return { state };
            });
            onChange(owner, true);
            continue;
          }
        }
        const goalChanged = await access(owner, state => {
          const effectiveDelete = op.kind === 'delete' || resolvedAsDeleted;
          const contributionDeleted = effectiveDelete
            && state.entries.some(entry => entry.id === op.target && entry.category === 'GOAL');
          state.pending = state.pending.filter(value => value.key !== op.key);
          state.entries = state.entries.filter(entry => entry.id !== op.target && entry.id !== confirmed?.id);
          if (!effectiveDelete) {
            const { offlineAppliedVersion, ...entry } = confirmed;
            state.entries.push(safeEntry(entry));
            const dependent = state.pending.filter(value => value.target === op.target && !value.request);
            if (dependent.length) dependent[0].version = offlineAppliedVersion;
            if (op.kind === 'create') {
              state.aliases[op.target] = entry.id;
              for (const value of dependent) value.target = entry.id;
            }
          }
          state.snapshot = null;
          return { state, value: contributionDeleted };
        });
        acknowledged = true;
        onChange(owner, true, goalChanged);
      }
      // A probe from before a replay cannot describe its committed result.
      const latest = acknowledged ? await transport(owner, 'GET', '/query/ledger/snapshot',
        { params: { userId: owner, probe: true } }) : probe;
      if (latest?.outboxProtocol === 1 && typeof latest.snapshot === 'string') await pull(owner, latest);
    });
  }

  async function status(owner) {
    const state = await load(owner);
    const failure = state.pending.find(op => op.error);
    return {
      pending: state.pending.length, complete: state.complete,
      failure: failure && {
        target: failure.target, name: failure.name, message: failure.error, ambiguous: failure.ambiguous,
        drafts: state.pending.filter(op => op.target === failure.target).map(op => ({ kind: op.kind, draft: op.body })),
      },
    };
  }

  async function discard(owner, target) {
    await access(owner, state => {
      const failure = state.pending.find(op => op.target === target && op.error);
      if (!failure || failure.ambiguous) throw new Error('Reconcile the operation with the server before discarding it.');
      state.pending = state.pending.filter(op => op.target !== target);
      return { state };
    });
    onChange(owner, true);
  }

  return { read, projectContributionHistory, enqueue, sync, status, discard, acceptDownload };
}
