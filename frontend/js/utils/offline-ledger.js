import { ledgerSummary, reportType } from './ledger-summary.js';
import { instant } from './ledger-time.js';
import { localAnalytics } from './offline/analytics.js';
import {
  fetchGroupExpense, groupExpenseMatches, hasGroupExpenseConflict,
  isAlreadyDeletedError, isConflictError, mergeGroupExpense, mergePersonalEntry, personalEntryMatches,
} from './offline/merge.js';
const KEY_PREFIX = 'varavu-offline:';
const REFRESH_INTERVAL = 60_000;

const schema = `
  CREATE TABLE IF NOT EXISTS ledger_entries (
    owner TEXT NOT NULL, id INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (owner, id)
  );
  CREATE TABLE IF NOT EXISTS ledger_pending (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, key TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL, target INTEGER NOT NULL, body TEXT, version TEXT NOT NULL, error TEXT
  );
  CREATE INDEX IF NOT EXISTS ledger_pending_owner ON ledger_pending (owner, seq);
  CREATE TABLE IF NOT EXISTS ledger_aliases (
    owner TEXT NOT NULL, temporary INTEGER NOT NULL, id INTEGER NOT NULL, version TEXT NOT NULL,
    PRIMARY KEY (owner, temporary)
  );
  CREATE TABLE IF NOT EXISTS ledger_snapshots (owner TEXT PRIMARY KEY, token TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS ledger_state (owner TEXT PRIMARY KEY, synced_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS group_pending (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT NOT NULL, group_id INTEGER NOT NULL,
    key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, target INTEGER NOT NULL, body TEXT, error TEXT
  );
  CREATE INDEX IF NOT EXISTS group_pending_owner ON group_pending (owner, seq);
  CREATE TABLE IF NOT EXISTS group_aliases (
    owner TEXT NOT NULL, group_id INTEGER NOT NULL, temporary INTEGER NOT NULL, id INTEGER NOT NULL,
    PRIMARY KEY (owner, group_id, temporary)
  );
  CREATE TABLE IF NOT EXISTS ledger_operations (
    owner TEXT NOT NULL, key TEXT NOT NULL, state TEXT NOT NULL,
    request TEXT, protocol INTEGER NOT NULL, PRIMARY KEY (owner, key)
  );
  CREATE TABLE IF NOT EXISTS ledger_ids (owner TEXT PRIMARY KEY, last_id INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS ledger_local_ids (
    owner TEXT NOT NULL, key TEXT NOT NULL, id INTEGER NOT NULL,
    PRIMARY KEY (owner,key), UNIQUE (owner,id)
  );
  CREATE TABLE IF NOT EXISTS ledger_results (
    owner TEXT NOT NULL, key TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (owner,key)
  );
  CREATE TABLE IF NOT EXISTS cached_reads (
    owner TEXT NOT NULL, request TEXT NOT NULL, body TEXT NOT NULL, saved_at INTEGER NOT NULL,
    PRIMARY KEY (owner, request)
  );
  CREATE TABLE IF NOT EXISTS offline_state (
    owner TEXT NOT NULL, domain TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (owner, domain)
  );
  CREATE INDEX IF NOT EXISTS cached_reads_owner_time ON cached_reads (owner, saved_at);
`;

async function openDatabase() {
  const plugin = window.Capacitor?.Plugins?.VaravuLedger;
  if (!plugin) throw new Error('Encrypted SQLite is unavailable in this Android build.');
  await plugin.open();
  const write = (statements) => plugin.write({ statements });
  await write(schema.split(';').map((statement) => statement.trim()).filter(Boolean)
    .map((statement) => ({ statement })));
  const db = {
    query: async (statement, values = []) => (await plugin.query({ statement, values })).values || [],
    write,
  };
  // Additive v2 migration. Missing lifecycle metadata means possibly attempted.
  // Old group payloads may already have been compacted after transmission.
  await db.write([
    sql(`INSERT OR IGNORE INTO ledger_operations (owner,key,state,protocol)
         SELECT owner,key,'attempted',0 FROM ledger_pending`),
    sql(`UPDATE group_pending SET error = COALESCE(error, ?)
         WHERE NOT EXISTS (SELECT 1 FROM ledger_operations o WHERE o.owner=group_pending.owner AND o.key=group_pending.key)`,
      'Review this legacy shared expense against the server before discarding or reapplying; its original request may have committed.'),
    sql(`INSERT OR IGNORE INTO ledger_operations (owner,key,state,protocol)
         SELECT owner,key,'attempted',0 FROM group_pending`),
  ]);
  await db.write([
    sql(`UPDATE ledger_pending SET error=COALESCE(error,'Review this legacy dependent draft after its create is reconciled.')
      WHERE target<0 AND kind<>'create' AND key IN (SELECT key FROM ledger_operations WHERE protocol=0)`),
  ]);
  return db;
}

const sql = (statement, ...values) => ({ statement, values });
const saveEntry = (owner, entry) => sql(
  'INSERT OR REPLACE INTO ledger_entries (owner, id, body) VALUES (?, ?, ?)',
  owner, entry.id, JSON.stringify(entry),
);
const versionOf = (entry) => entry.updatedAt ?? 'none';
const parseRevision = (value) => {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};
const timestampOf = (entry) => {
  try { return instant(entry.createdAt).getTime(); } catch { return 0; }
};
const storedEntry = (body) => JSON.parse(body);
const queueRows = (db, owner) => db.query('SELECT p.*,o.state,o.request,o.protocol FROM ledger_pending p JOIN ledger_operations o ON o.owner=p.owner AND o.key=p.key WHERE p.owner = ? ORDER BY p.seq', [owner]);
const groupQueueRows = (db, owner) => db.query('SELECT p.*,o.state,o.request,o.protocol FROM group_pending p JOIN ledger_operations o ON o.owner=p.owner AND o.key=p.key WHERE p.owner = ? ORDER BY p.seq', [owner]);
const GROUP_KINDS = { create: 'group-create', update: 'group-update', delete: 'group-delete' };

export function project(rows, pending) {
  const entries = new Map(rows.map(({ id, body }) => [id, storedEntry(body)]));
  const blocked = new Set();
  for (const op of pending) {
    if (op.error) blocked.add(op.target);
    if (blocked.has(op.target)) continue;
    // A rejected mutation stays queued for review, but the displayed ledger
    // remains the last server-confirmed copy.
    if (op.kind === 'delete') {
      entries.delete(op.target);
    } else if (op.kind !== 'delete') {
      const entry = { ...entries.get(op.target), ...storedEntry(op.body), id: op.target, pendingSync: true };
      // Server conversions belong to the previous confirmed amount/currency.
      delete entry.amountDecimal;
      delete entry.amountDefault;
      delete entry.convertedAmount;
      entries.set(op.target, entry);
    }
  }
  return entries;
}

export function pageOf(entries, params) {
  const type = params.type ?? params.transactionType;
  const category = params.category ?? params.categoryName;
  const reportable = String(params.reportable) === 'true';
  const offset = Number(params.tzOffsetMinutes || 0) * 60_000;
  const boundary = (value, end = false) => {
    if (!value) return null;
    if (value.length === 10) {
      const date = instant(`${value}T00:00:00Z`);
      if (end) date.setUTCDate(date.getUTCDate() + 1);
      return date.getTime() - offset;
    }
    const explicit = /(?:Z|[+-]\d{2}:\d{2})$/.test(value);
    return instant(value).getTime() - (explicit ? 0 : offset) + (end ? 1 : 0);
  };
  const start = params.startUtc ? instant(params.startUtc).getTime() : boundary(params.startDate);
  const end = params.endUtc ? instant(params.endUtc).getTime() : boundary(params.endDate, true);
  const search = String(params.q || '').toLowerCase();
  const matching = [...entries.values()].filter((entry) => {
    const date = timestampOf(entry);
    const entryType = reportable ? reportType(entry) : entry.type;
    return (!reportable || !!entryType) && (!type || entryType === type)
      && (!category || entry.category === category) && (!params.currency || entry.currency === params.currency)
      && (!params.groupId || String(entry.groupId) === String(params.groupId))
      && (start == null || date >= start) && (end == null || date < end)
      && (!search || [entry.name, entry.description].some((value) => String(value || '').toLowerCase().includes(search)));
  });
  matching.sort((a, b) => timestampOf(b) - timestampOf(a) || b.id - a.id);
  const page = Number(params.page ?? 0);
  const size = Number(params.size ?? 20);
  return {
    content: matching.slice(page * size, (page + 1) * size),
    totalElements: matching.length, totalPages: Math.ceil(matching.length / size), number: page, size,
  };
}

export function createOfflineLedger({ transport, currentOwner, onChange }) {
  let database;
  let serial = Promise.resolve();
  let writes = Promise.resolve();
  let running = false;
  let rerun = false;
  let timer;
  let retryDelay = 5_000;
  let phase = 'waiting';
  let cacheEpoch = 0;
  const metrics = { syncs: 0, pulls: 0, pullRows: 0, pullBytes: 0, pullMs: 0, localReadMs: 0 };
  const lifecycle = (owner, key, protocol = 1) => sql(
    "INSERT INTO ledger_operations (owner,key,state,protocol) VALUES (?,?,'queued',?)", owner, key, protocol,
  );

  async function temporaryId(db, owner, key) {
    // Seed below every identity ever allocated by older versions. Gaps after a
    // crash are intentional: an ID must never be reused, even after dequeue.
    await db.write([sql(`INSERT OR IGNORE INTO ledger_ids (owner,last_id)
      SELECT ?, MIN(id) FROM (SELECT 0 AS id
        UNION ALL SELECT target FROM ledger_pending WHERE owner=?
        UNION ALL SELECT target FROM group_pending WHERE owner=?
        UNION ALL SELECT temporary FROM ledger_aliases WHERE owner=?
        UNION ALL SELECT temporary FROM group_aliases WHERE owner=?)`, owner, owner, owner, owner, owner),
      sql('UPDATE ledger_ids SET last_id=last_id-1 WHERE owner=?', owner),
      sql('INSERT OR IGNORE INTO ledger_local_ids (owner,key,id) SELECT owner,?,last_id FROM ledger_ids WHERE owner=?', key, owner)]);
    const [row] = await db.query('SELECT id FROM ledger_local_ids WHERE owner=? AND key=?', [owner, key]);
    if (!Number.isSafeInteger(row.id)) throw new Error('Local transaction IDs exhausted.');
    return row.id;
  }

  function local(task) {
    const result = serial.then(async () => {
      database ||= openDatabase().catch((error) => {
        database = null;
        throw error;
      });
      return task(await database);
    });
    serial = result.catch(() => {});
    return result;
  }

  function assertOwner(owner) {
    if (owner !== currentOwner()) throw new Error('The active account changed.');
  }

  async function alias(db, owner, id) {
    if (id >= 0) return null;
    const [row] = await db.query('SELECT id, version FROM ledger_aliases WHERE owner = ? AND temporary = ?', [owner, id]);
    return row;
  }

  async function groupAlias(db, owner, groupId, id) {
    if (id >= 0) return null;
    const [row] = await db.query(
      'SELECT id FROM group_aliases WHERE owner = ? AND group_id = ? AND temporary = ?',
      [owner, groupId, id],
    );
    return row;
  }

  async function status(owner) {
    return local(async (db) => {
      const [state] = await db.query('SELECT synced_at FROM ledger_state WHERE owner = ?', [owner]);
      const rows = await queueRows(db, owner);
      const groups = await groupQueueRows(db, owner);
      const failure = rows.find(({ error }) => error) || groups.find(({ error }) => error);
      return {
        phase, metrics: { ...metrics }, lastSync: state?.synced_at, pending: rows.length + groups.length,
        failure: failure && {
          drafts: (failure.group_id ? groups : rows).filter((op) => op.target === failure.target && op.group_id === failure.group_id)
            .map((op) => ({ kind: op.kind, draft: op.body && storedEntry(op.body) })),
          target: failure.target, groupId: failure.group_id ?? null, message: failure.error,
          name: failure.body
            && (storedEntry(failure.body).name || storedEntry(failure.body).description),
        },
      };
    });
  }

  async function read(owner, path, params = {}) {
    return local(async (db) => {
      assertOwner(owner);
      const started = performance.now();
      const rows = await db.query('SELECT id, body FROM ledger_entries WHERE owner = ?', [owner]);
      const entries = project(rows, await queueRows(db, owner));
      assertOwner(owner);
      const single = path.match(/^\/query\/entries\/(-?\d+)$/);
      if (!single) {
        const result = pageOf(entries, params);
        metrics.localReadMs += performance.now() - started;
        return result;
      }
      const id = Number(single[1]);
      const resolved = await alias(db, owner, id);
      assertOwner(owner);
      const entry = entries.get(resolved?.id ?? id);
      if (!entry) throw new Error('This transaction is unavailable on this device.');
      return entry;
    });
  }

  async function summary(owner, params, currency) {
    const result = await read(owner, '/query/entries', { ...params, page: 0, size: Number.MAX_SAFE_INTEGER });
    return ledgerSummary(result.content, params.currency || currency);
  }

  async function hasSnapshot(owner) {
    return local(async (db) => {
      assertOwner(owner);
      const [row] = await db.query('SELECT synced_at FROM ledger_state WHERE owner = ?', [owner]);
      return !!row?.synced_at;
    });
  }

  async function analytics(owner, path, params = {}, currency) {
    if (!await hasSnapshot(owner)) return undefined;
    const result = await read(owner, '/query/entries', {
      startDate: params.startDate,
      endDate: params.endDate,
      startUtc: params.startUtc,
      endUtc: params.endUtc,
      tzOffsetMinutes: params.tzOffsetMinutes,
      page: 0,
      size: Number.MAX_SAFE_INTEGER,
    });
    return localAnalytics(path, result.content, params, currency);
  }

  async function readThrough(owner, key, fetchValue, { cacheFallback = true } = {}) {
    // A write acknowledgement can invalidate a read while the request is in
    // flight. Retry the network read instead of treating that race as offline.
    const changed = () => Object.assign(new Error('Ledger changed during read. Retry the page.'), {
      transient: true, cacheEpochChanged: true,
    });
    for (let attempt = 0; ; attempt++) {
      try {
        assertOwner(owner);
        const epoch = cacheEpoch;
        const value = await fetchValue();
        if (epoch !== cacheEpoch) throw changed();
        assertOwner(owner);
        await local((db) => {
          assertOwner(owner);
          if (epoch !== cacheEpoch) throw changed();
          return db.write([
            sql('INSERT OR REPLACE INTO cached_reads (owner, request, body, saved_at) VALUES (?, ?, ?, ?)',
              owner, key, JSON.stringify(value), Date.now()),
            sql(`DELETE FROM cached_reads WHERE owner = ? AND request IN (
              SELECT request FROM cached_reads WHERE owner = ? ORDER BY saved_at DESC, request LIMIT -1 OFFSET 1000
            )`, owner, owner),
          ]);
        });
        assertOwner(owner);
        if (epoch !== cacheEpoch) throw changed();
        return value;
      } catch (error) {
        assertOwner(owner);
        if (error.cacheEpochChanged && attempt < 2) continue;
        if (!error.transient) {
          if ([401, 403, 404, 410].includes(error.status)) {
            await local((db) => db.write([sql(
              'DELETE FROM cached_reads WHERE owner = ? AND request = ?', owner, key,
            )])).catch(() => {});
          }
          throw error;
        }
        if (!cacheFallback) throw error;
        const [saved] = await local((db) => db.query(
          'SELECT body FROM cached_reads WHERE owner = ? AND request = ?', [owner, key],
        ));
        assertOwner(owner);
        if (saved) return JSON.parse(saved.body);
        // Preserve the cause for views that can recover a failed refresh.
        throw Object.assign(new Error('This page has not been saved for offline use yet.'), {
          transient: true, cause: error, code: 'OFFLINE_CACHE_MISS',
        });
      }
    }
  }

  async function enqueue(owner, kind, input, receiptId, attempted) {
    const entry = await local(async (db) => {
      assertOwner(owner);
      const idFromReceipt = kind === 'create' && typeof receiptId === 'string'
        && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(receiptId);
      const uuid = idFromReceipt ? receiptId : crypto.randomUUID();
      const key = attempted?.options.headers['X-Idempotency-Key']
        ?? (idFromReceipt ? `ocr-confirm:${uuid}` : `${KEY_PREFIX}${kind}:${uuid}`);
      const supplied = Number(input.id);
      const resolved = kind === 'create' ? null : await alias(db, owner, supplied);
      const [acknowledged] = await db.query('SELECT body FROM ledger_results WHERE owner=? AND key=?', [owner, key]);
      if (acknowledged) {
        const [operation] = await db.query('SELECT request FROM ledger_operations WHERE owner=? AND key=?', [owner, key]);
        const prior = operation?.request && JSON.parse(operation.request).options.body;
        for (const [field, value] of Object.entries(input)) {
          if (value !== undefined && !['id', 'updatedAt', 'pendingSync'].includes(field)
              && JSON.stringify(value) !== JSON.stringify(prior?.[field])) {
            throw new Error('This receipt was already confirmed with different values. Review the server transaction.');
          }
        }
        return storedEntry(acknowledged.body);
      }
      const target = kind === 'create' ? await temporaryId(db, owner, key) : resolved?.id ?? supplied;
      const pending = await queueRows(db, owner);
      const related = pending.filter((op) => op.target === target);
      if (related.some((op) => op.error)) throw new Error('Review the failed sync for this transaction first.');
      const rows = await db.query('SELECT id, body FROM ledger_entries WHERE owner = ? AND id = ?', [owner, target]);
      const current = project(rows, related).get(target);
      if (kind !== 'create' && !current && !attempted) throw new Error('This transaction is unavailable on this device.');
      if (current?.groupId || current?.groupName) throw new Error('Edit this transaction from its group.');
      // A delete keeps only a label so the sync-review dialog can name the
      // transaction that failed; the body is ignored by projection and push.
      const label = current?.name || input.name || input.description;
      let body;
      if (kind === 'delete') {
        body = label ? { name: label } : null;
      } else if (kind === 'amount') {
        const amount = String(input.amount);
        if (!/^[0-9]+(?:\.[0-9]{1,2})?$/.test(amount)
            || Number(amount) <= 0 || Number(amount) > 9_999_999_999.99) {
          throw new Error('Enter a positive amount up to 9,999,999,999.99 with at most two decimal places.');
        }
        body = { amount };
      } else {
        body = { ...input, userId: owner, createdAt: input.createdAt ?? current?.createdAt ?? new Date().toISOString() };
      }
      if (body?.originalTransactionId < 0) {
        const original = await alias(db, owner, Number(body.originalTransactionId));
        if (!original) throw new Error('Wait for the original transaction to sync before linking a refund or reimbursement.');
        body.originalTransactionId = original.id;
      }
      const previous = pending.find((op) => op.key === key);
      if (previous) {
        const previousBody = storedEntry(previous.body);
        if (JSON.stringify({ ...body, createdAt: input.createdAt || previousBody.createdAt }) !== previous.body) {
          throw new Error('This receipt already has a pending confirmation. Review the queued transaction.');
        }
        return { ...previousBody, id: previous.target, pendingSync: true };
      }
      const version = Object.hasOwn(input, 'updatedAt') && supplied > 0
        ? versionOf(input) : versionOf(current || {});
      if (body?.createdAt) instant(body.createdAt);
      const create = related.find((op) => op.kind === 'create' && op.state === 'queued');
      const original = create && storedEntry(create.body);
      // Receipt keys and recurring/recovery/goal side effects are not compacted.
      if (create && !create.key.startsWith('ocr-') && !original.recurring
          && (!original.transactionKind || original.transactionKind === 'STANDARD')
          && original.category !== 'GOAL' && !original.receiptUrl
          && related.length === 1 && (kind === 'delete' || kind === 'amount' || (!body.recurring
            && (!body.transactionKind || body.transactionKind === 'STANDARD')
            && body.category !== 'GOAL' && !body.receiptUrl))) {
        if (kind === 'delete') {
          await db.write([sql('DELETE FROM ledger_pending WHERE owner=? AND seq=?', owner, create.seq),
            sql('DELETE FROM ledger_operations WHERE owner=? AND key=?', owner, create.key)]);
          return { pendingSync: true, discarded: true };
        }
        const merged = { ...original, ...body };
        delete merged.id;
        await db.write([sql('UPDATE ledger_pending SET body=? WHERE owner=? AND seq=?', JSON.stringify(merged), owner, create.seq)]);
        return { ...merged, id: target, pendingSync: true };
      }
      assertOwner(owner);
      await db.write([attempted
        ? sql("INSERT INTO ledger_operations (owner,key,state,request,protocol) VALUES (?,?,'attempted',?,1)",
          owner, key, JSON.stringify(attempted))
        : lifecycle(owner, key, ['update', 'delete'].includes(kind) ? 2 : 1), sql(
        'INSERT INTO ledger_pending (owner, key, kind, target, body, version) VALUES (?, ?, ?, ?, ?, ?)',
        owner, key, kind, target, body ? JSON.stringify(body) : null, version,
      )]);
      if (kind === 'amount') return project(rows, [...related, { target, kind, body: JSON.stringify(body) }]).get(target);
      return body ? { ...body, id: target, pendingSync: true } : { pendingSync: true };
    });
    onChange(owner, true);
    kick();
    return entry;
  }

  function write(owner, kind, input, receiptId) {
    const result = writes.then(async () => {
      assertOwner(owner);
      if (receiptId || globalThis.navigator?.onLine === false) return enqueue(owner, kind, input, receiptId);
      const supplied = Number(input.id);
      const target = kind === 'create' ? null : await local(async db => (await alias(db, owner, supplied))?.id ?? supplied);
      const pending = await local(db => queueRows(db, owner));
      if (target < 0 || input.originalTransactionId < 0 || (target != null && pending.some(op => op.target === target))) {
        return enqueue(owner, kind, input);
      }
      const body = kind === 'create' ? { ...input, createdAt: input.createdAt ?? new Date().toISOString() } : input;
      const key = `${KEY_PREFIX}${kind}:${crypto.randomUUID()}`;
      const version = target > 0 && Object.hasOwn(input, 'updatedAt') ? versionOf(input) : null;
      const request = requestFor(owner, { kind, target, key, version, protocol: 2, body: JSON.stringify(body) });
      let response;
      try {
        assertOwner(owner);
        response = await transport(owner, request.method, request.path, request.options);
        if (kind !== 'delete' && (!Number.isSafeInteger(response?.id) || response.id <= 0
            || response.userId !== owner || (kind === 'update' && response.id !== target))) {
          throw Object.assign(new Error('The server did not confirm the transaction.'), { transient: true });
        }
      } catch (error) {
        if (!error.transient) throw error;
        return enqueue(owner, kind, body, undefined, request);
      }
      await acknowledgeEntry(owner, { kind, target }, response);
      kick();
      return response;
    });
    writes = result.catch(() => {});
    return result;
  }

  async function findCachedGroupExpense(db, owner, groupId, target) {
    if (!Number.isSafeInteger(target) || target <= 0) return null;
    const rows = await db.query('SELECT request, body FROM cached_reads WHERE owner=?', [owner]);
    const prefix = `/query/groups/${groupId}/expenses?`;
    for (const row of rows) {
      if (!row.request.startsWith(prefix)) continue;
      const page = storedEntry(row.body);
      const match = Array.isArray(page?.content) && page.content.find((e) => e.id === target);
      if (match) return match;
    }
    return null;
  }

  function writeGroup(owner, kind, groupId, input, key) {
    const result = writes.then(async () => {
      assertOwner(owner);
      const group = Number(groupId);
      let body = kind === 'create' ? { ...input, expenseDate: input.expenseDate ?? new Date().toISOString() } : { ...input };
      const target = kind === 'create' ? null : await local(async db => {
        const id = Number(input.id);
        return (await groupAlias(db, owner, group, id))?.id ?? id;
      });
      if (kind !== 'create' && target > 0 && parseRevision(body.revision) === null) {
        const cached = await local(db => findCachedGroupExpense(db, owner, group, target));
        const rev = parseRevision(cached?.revision);
        if (rev !== null) body.revision = rev;
      }
      const pending = await local(db => groupQueueRows(db, owner));
      if (key.startsWith('ocr-') || globalThis.navigator?.onLine === false || target < 0
          || pending.some(op => op.key === key)
          || (target != null && pending.some(op => op.group_id === group && op.target === target))) {
        return enqueueGroup(owner, kind, group, body, key);
      }
      const op = { kind: GROUP_KINDS[kind], group_id: group, target, key, body: JSON.stringify(body) };
      const request = requestFor(owner, op);
      let response;
      try {
        assertOwner(owner);
        response = await transport(owner, request.method, request.path, request.options);
        if (kind !== 'delete' && (!Number.isSafeInteger(response?.id) || response.id <= 0
            || (kind === 'update' && response.id !== target))) {
          throw Object.assign(new Error('The server did not confirm the shared expense.'), { transient: true });
        }
      } catch (error) {
        if (!error.transient) throw error;
        return enqueueGroup(owner, kind, group, body, key, request);
      }
      await acknowledgeGroup(owner, op, response);
      kick();
      return response;
    });
    writes = result.catch(() => {});
    return result;
  }

  async function enqueueGroup(owner, kind, groupId, input, idempotencyKey, attempted) {
    const group = Number(groupId);
    const entry = await local(async (db) => {
      assertOwner(owner);
      const uuid = crypto.randomUUID();
      // Group endpoints reject keys prefixed with `varavu-offline:`; the API
      // supplies its own `varavu-group:` key, so this fallback must match.
      const key = idempotencyKey || `varavu-group:${kind}:${uuid}`;
      const [acknowledged] = await db.query('SELECT body FROM ledger_results WHERE owner=? AND key=?', [owner, key]);
      if (acknowledged) {
        const [operation] = await db.query('SELECT request FROM ledger_operations WHERE owner=? AND key=?', [owner, key]);
        const prior = operation?.request && JSON.parse(operation.request).options.body;
        for (const [field, value] of Object.entries(input)) {
          if (value !== undefined && !['id', 'updatedAt', 'pendingSync'].includes(field)
              && JSON.stringify(value) !== JSON.stringify(prior?.[field])) {
            throw new Error('This receipt was already confirmed with different values. Review the server transaction.');
          }
        }
        return storedEntry(acknowledged.body);
      }
      let target;
      if (kind === 'create') {
        target = await temporaryId(db, owner, key);
      } else {
        const supplied = Number(input.id);
        if (!Number.isSafeInteger(supplied) || supplied === 0) {
          throw new Error('This shared expense is unavailable on this device.');
        }
        const resolved = await groupAlias(db, owner, group, supplied);
        target = resolved?.id ?? supplied;
      }
      const pending = (await groupQueueRows(db, owner)).filter((op) => op.group_id === group);
      const related = pending.filter((op) => op.target === target);
      if (related.some((op) => op.error)) throw new Error('Review the failed sync for this shared expense first.');

      // A create that has not reached the server is still editable/removable
      // locally; coalesce instead of queueing dependent operations.
      const unsyncedCreate = related.length === 1 && related.find((op) => op.kind === 'group-create' && op.state === 'queued' && !op.key.startsWith('ocr-'));
      if (unsyncedCreate) {
        if (kind === 'delete') {
          await db.write([
            sql('DELETE FROM group_pending WHERE owner = ? AND seq = ?', owner, unsyncedCreate.seq),
            sql('DELETE FROM ledger_operations WHERE owner=? AND key=?', owner, unsyncedCreate.key),
            sql('DELETE FROM group_aliases WHERE owner = ? AND group_id = ? AND temporary = ?',
              owner, group, target),
          ]);
          return { pendingSync: true, discarded: true };
        }
        const body = { ...storedEntry(unsyncedCreate.body), ...input };
        delete body.id;
        assertOwner(owner);
        await db.write([sql(
          'UPDATE group_pending SET body = ? WHERE owner = ? AND seq = ?',
          JSON.stringify(body), owner, unsyncedCreate.seq,
        )]);
        return { ...body, id: target, pendingSync: true };
      }

      const label = input.description || input.name;
      let revision = kind !== 'create' ? parseRevision(input.revision) : null;
      if (kind !== 'create' && revision === null && target > 0) {
        const cached = await findCachedGroupExpense(db, owner, group, target);
        revision = parseRevision(cached?.revision);
      }
      const body = kind === 'delete'
        ? { description: label || '', ...(revision !== null ? { revision } : {}) }
        : { ...input, ...(revision !== null ? { revision } : {}) };
      if (body && kind !== 'delete') {
        delete body.id;
        if (kind === 'create') body.expenseDate ??= new Date().toISOString();
        if (body.expenseDate) instant(body.expenseDate);
      }
      const previous = pending.find((op) => op.key === key);
      if (previous) {
        const prior = storedEntry(previous.body);
        const compare = { ...body, expenseDate: input.expenseDate || prior.expenseDate };
        if (JSON.stringify(compare) !== previous.body) throw new Error('This receipt already has a pending confirmation.');
        return { ...prior, id: previous.target, pendingSync: true };
      }
      assertOwner(owner);
      await db.write([attempted
        ? sql("INSERT INTO ledger_operations (owner,key,state,request,protocol) VALUES (?,?,'attempted',?,1)",
          owner, key, JSON.stringify(attempted))
        : lifecycle(owner, key), sql(
        'INSERT INTO group_pending (owner, group_id, key, kind, target, body) VALUES (?, ?, ?, ?, ?, ?)',
        owner, group, key, GROUP_KINDS[kind], target, body ? JSON.stringify(body) : null,
      )]);
      if (kind === 'amount') return project(rows, [...related, { target, kind, body: JSON.stringify(body) }]).get(target);
      return body ? { ...body, id: target, pendingSync: true } : { pendingSync: true };
    });
    onChange(owner, true);
    kick();
    return entry;
  }

  /**
   * Overlay queued shared-expense changes on a cached group page so the feed
   * reflects offline edits before the server acknowledges them.
   */
  async function projectGroup(owner, groupId, value, params = {}) {
    if (!value || !Array.isArray(value.content)) return value;
    return local(async (db) => {
      assertOwner(owner);
      const pending = (await groupQueueRows(db, owner)).filter((op) => op.group_id === Number(groupId));
      if (!pending.length) return value;
      const blocked = new Set();
      const page = Number(params.page ?? 0);
      const entries = new Map(value.content.map((entry) => [entry.id, entry]));
      const creates = new Set();
      const deletes = new Set();
      for (const op of pending) {
        if (op.error) blocked.add(op.target);
        if (blocked.has(op.target)) continue;
        if (op.kind === 'group-delete') {
          entries.delete(op.target);
          if (creates.has(op.target)) creates.delete(op.target);
          else deletes.add(op.target);
        } else if (op.kind === 'group-update') {
          const current = entries.get(op.target);
          if (current) entries.set(op.target, { ...current, ...storedEntry(op.body), id: op.target, pendingSync: true });
        } else {
          creates.add(op.target);
          if (page === 0) entries.set(op.target, { ...storedEntry(op.body), id: op.target, pendingSync: true });
        }
      }
      assertOwner(owner);
      const content = [...entries.values()];
      content.sort((a, b) => timestampOf({ createdAt: b.expenseDate || b.createdAt })
        - timestampOf({ createdAt: a.expenseDate || a.createdAt }) || b.id - a.id);
      const totalElements = Math.max(0, (value.totalElements ?? value.content.length) + creates.size - deletes.size);
      return { ...value, content, totalElements,
        totalPages: Math.ceil(totalElements / Number(params.size || value.size || 20)),
        pendingChanges: pending.length > 0, balancesServerConfirmed: true };

    });
  }

  async function discard(owner, target, groupId = null) {
    await local(async (db) => {
      assertOwner(owner);
      if (groupId != null) {
        await db.write([sql(
          `DELETE FROM group_pending WHERE owner = ? AND group_id = ? AND target = ?
           AND EXISTS (SELECT 1 FROM group_pending
                       WHERE owner = ? AND group_id = ? AND target = ? AND error IS NOT NULL)`,
          owner, Number(groupId), target, owner, Number(groupId), target,
        )]);
        return;
      }
      await db.write([sql(
        `DELETE FROM ledger_pending WHERE owner = ? AND target = ?
         AND EXISTS (SELECT 1 FROM ledger_pending WHERE owner = ? AND target = ? AND error IS NOT NULL)`,
        owner, target, owner, target,
      )]);
    });
    onChange(owner, true);
    kick();
  }

  function requestFor(owner, op) {
    const headers = { 'X-Idempotency-Key': op.key };
    if ((op.protocol === 1 && op.kind === 'amount')
        || (op.protocol === 2 && ['update', 'delete'].includes(op.kind) && op.version != null)) {
      headers['X-Entry-Version'] = op.version;
    }
    if (op.kind === 'amount') return {
      method: 'PATCH',
      path: `/command/entries/${op.target}/amount`,
      options: { headers, params: { userId: owner }, body: storedEntry(op.body) },
    };
    const group = op.kind.startsWith('group-');
    const kind = op.kind.replace('group-', '');
    const parsedBody = op.body ? storedEntry(op.body) : {};
    const revision = group ? parseRevision(parsedBody.revision) : null;
    if (group && ['update', 'delete'].includes(kind) && revision !== null) {
      headers['X-Expense-Revision'] = String(revision);
    }
    const path = group ? `/command/groups/${op.group_id}/expenses${kind === 'create' ? '' : `/${op.target}`}`
      : kind === 'delete' ? `/command/delete/${op.target}` : `/command/${kind}`;
    const options = { headers };
    if (kind === 'delete') options.params = { userId: owner };
    else {
      options.body = { ...parsedBody };
      if (group) delete options.body.revision;
      if (kind === 'create') delete options.body.id;
      else options.body.id = op.target;
    }
    return { method: { create: 'POST', update: 'PUT', delete: 'DELETE' }[kind], path, options };
  }

  async function push(owner, queued) {
    let op;
    let response;
    let resolvedAsDeleted = false;
    const isGroupOp = queued.kind.startsWith('group-');

    // Keep the local operation identity stable across revised wire requests.
    const persistRetry = request => local(async db => {
      assertOwner(owner);
      await db.write([sql("UPDATE ledger_operations SET request=? WHERE owner=? AND key=? AND state='attempted'",
        JSON.stringify(request), owner, op.key)]);
    });

    const sendAndVerify = async (currentOp, req) => {
      const res = await transport(owner, req.method, req.path, req.options);
      if (currentOp.kind === 'create'
          && (!Number.isSafeInteger(res?.id) || res.id <= 0 || res.userId !== owner)) {
        throw new Error('The server did not confirm the transaction.');
      }
      if (currentOp.kind === 'amount' && (res?.id !== currentOp.target || res?.userId !== owner
          || typeof res.offlineAppliedVersion !== 'string')) {
        throw new Error('The server did not confirm the amount edit.');
      }
      if (currentOp.kind === 'group-create'
          && (!Number.isSafeInteger(res?.id) || res.id <= 0)) {
        throw new Error('The server did not confirm the shared expense.');
      }
      return res;
    };

    const loadLocalBase = async (currentOp) => local(async (db) => {
      assertOwner(owner);
      if (!currentOp.kind.startsWith('group-')) {
        const [row] = await db.query('SELECT body FROM ledger_entries WHERE owner=? AND id=?', [owner, currentOp.target]);
        return row ? storedEntry(row.body) : null;
      }
      const rows = await db.query('SELECT request, body FROM cached_reads WHERE owner=?', [owner]);
      const prefix = `/query/groups/${currentOp.group_id}/expenses?`;
      for (const row of rows) {
        if (!row.request.startsWith(prefix)) continue;
        const page = storedEntry(row.body);
        const match = Array.isArray(page?.content) && page.content.find((e) => e.id === currentOp.target);
        if (match) return match;
      }
      return null;
    });

    try {
      op = await local(async (db) => {
        assertOwner(owner);
        const rows = isGroupOp ? await groupQueueRows(db, owner) : await queueRows(db, owner);
        const current = rows.find(({ seq }) => seq === queued.seq);
        if (!current || current.error) return null;
        if (current.target < 0 && !['create', 'group-create'].includes(current.kind)) return null;
        // Retries must keep the original request, including any legacy headers.
        const request = current.request || JSON.stringify(requestFor(owner, current));
        await db.write([sql("UPDATE ledger_operations SET state='attempted',request=? WHERE owner=? AND key=?", request, owner, current.key)]);
        return { ...current, request };
      });
      if (!op) return true;
      const request = JSON.parse(op.request);
      response = await sendAndVerify(op, request);
    } catch (error) {
      if (!error.rejected || !op) throw error;
      if (op.kind === 'amount' && error.status === 400
          && error.message === 'Offline ledger keys cannot be used for this operation') {
        // Query may have upgraded before Command. Preserve the immutable request.
        return 'deferred';
      }

      let resolved = false;
      const mutatesExisting = op.target > 0 && ['update', 'amount', 'delete', 'group-update', 'group-delete'].includes(op.kind);
      if (mutatesExisting && isAlreadyDeletedError(error)) {
        resolvedAsDeleted = true;
        resolved = true;
      } else if (mutatesExisting && isConflictError(error)) {
        const base = await loadLocalBase(op).catch(() => null);
        let lastError = error;
        for (let retry = 0; retry < 2 && !resolved; retry++) {
          if (op.kind.startsWith('group-')) {
            let server;
            try {
              server = await fetchGroupExpense(transport, owner, op.group_id, op.target);
            } catch (fetchError) {
              if (isAlreadyDeletedError(fetchError)) {
                resolvedAsDeleted = true;
                resolved = true;
                break;
              }
              throw fetchError;
            }
            const draft = storedEntry(op.body);
            if (op.kind === 'group-update' && groupExpenseMatches(draft, server)) {
              response = server;
              resolved = true;
              break;
            }
            // Never silently adopt a newer server revision for a destructive delete
            // or an overlapping/unbased edit: surface the conflict for user review.
            if (op.kind === 'group-delete') {
              lastError = Object.assign(
                new Error('This shared expense changed on the server before your deletion synced. Review the latest expense before deleting.'),
                { rejected: true, status: 409 },
              );
              break;
            }
            if (hasGroupExpenseConflict(base, draft, server)) {
              lastError = Object.assign(
                new Error('This shared expense changed on the server. Review changes before applying your draft.'),
                { rejected: true, status: 409 },
              );
              break;
            }
            const kind = op.kind.replace('group-', '');
            const freshKey = `varavu-group:${kind}:${crypto.randomUUID()}`;
            const headers = { 'X-Idempotency-Key': freshKey };
            if (server.revision != null) headers['X-Expense-Revision'] = String(server.revision);
            const path = `/command/groups/${op.group_id}/expenses/${op.target}`;
            const merged = mergeGroupExpense(base, draft, server);
            delete merged.revision;
            const retryReq = { method: 'PUT', path, options: { headers, body: { ...merged, id: op.target } } };
            await persistRetry(retryReq);
            try {
              response = await sendAndVerify(op, retryReq);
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
          } else {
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
            const draft = storedEntry(op.body);
            if (op.kind === 'update' && personalEntryMatches(draft, server)) {
              response = { ...server, offlineAppliedVersion: versionOf(server) };
              resolved = true;
              break;
            }
            const freshKey = `${KEY_PREFIX}${op.kind}:${crypto.randomUUID()}`;
            const headers = { 'X-Idempotency-Key': freshKey, 'X-Entry-Version': versionOf(server) };
            let retryReq;
            if (op.kind === 'delete') {
              retryReq = { method: 'DELETE', path: `/command/delete/${op.target}`, options: { headers, params: { userId: owner } } };
            } else if (op.kind === 'amount') {
              retryReq = { method: 'PATCH', path: `/command/entries/${op.target}/amount`, options: { headers, params: { userId: owner }, body: draft } };
            } else {
              const merged = mergePersonalEntry(base, draft, server);
              retryReq = { method: 'PUT', path: '/command/update', options: { headers, body: { ...merged, id: op.target } } };
            }
            await persistRetry(retryReq);
            try {
              response = await sendAndVerify(op, retryReq);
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
        }
        if (!resolved) error = lastError;
      }

      if (!resolved) {
        const ambiguous = error.status === 409 && /original result has expired|operation key/i.test(error.message);
        await local((db) => db.write([sql('UPDATE ledger_operations SET state=? WHERE owner=? AND key=?', ambiguous ? 'attempted' : 'failed', owner, op.key), sql(
          op.kind.startsWith('group-')
            ? 'UPDATE group_pending SET error = ? WHERE owner = ? AND seq = ?'
            : 'UPDATE ledger_pending SET error = ? WHERE owner = ? AND seq = ?',
          error.message, owner, op.seq,
        )]));
        onChange(owner, true);
        return false;
      }
    }

    if (op.kind.startsWith('group-')) {
      await acknowledgeGroup(owner, resolvedAsDeleted ? { ...op, kind: 'group-delete' } : op, response);
      return true;
    }

    await acknowledgeEntry(owner, resolvedAsDeleted ? { ...op, kind: 'delete' } : op, response);
    return true;
  }

  async function acknowledgeGroup(owner, op, response) {
    await local(async (db) => {
      assertOwner(owner);
      const writes = [sql('DELETE FROM ledger_snapshots WHERE owner=?', owner)];
      if (op.seq != null) writes.push(
        sql('DELETE FROM group_pending WHERE owner = ? AND seq = ?', owner, op.seq),
        sql("UPDATE ledger_operations SET state='acknowledged' WHERE owner=? AND key=?", owner, op.key),
        sql('INSERT OR REPLACE INTO ledger_results (owner,key,body) VALUES (?,?,?)',
          owner, op.key, JSON.stringify(response || { deleted: true })),
      );
      // Apply authoritative expense acknowledgements to every saved page in
      // the same SQLCipher transaction. Other group-derived reads must refetch.
      const cached = await db.query('SELECT request,body FROM cached_reads WHERE owner=?', [owner]);
      const prefix = `/query/groups/${op.group_id}/expenses?`;
      for (const row of cached) {
        if (!row.request.startsWith(prefix)) {
          // Expense acknowledgements do not change the membership roster.
          // Keep it available even if connectivity drops before the refresh.
          if ((row.request.startsWith(`/query/groups/${op.group_id}/`)
              && !row.request.startsWith(`/query/groups/${op.group_id}/members?`)) || row.request.startsWith('/query/groups?')
              || row.request.startsWith('/query/groups/friends?') || row.request.startsWith('/query/groups/shared-people?')
              || row.request.startsWith('/query/analytics/')) {
            writes.push(sql('DELETE FROM cached_reads WHERE owner=? AND request=?', owner, row.request));
          }
          continue;
        }
        const page = storedEntry(row.body);
        if (!Array.isArray(page.content)) continue;
        const params = new URLSearchParams(row.request.slice(prefix.length));
        const index = page.content.findIndex((entry) => entry.id === op.target);
        if (op.kind === 'group-delete') {
          if (index >= 0) page.content.splice(index, 1);
          page.totalElements = Math.max(0, page.totalElements - 1);
        } else if (op.kind === 'group-create') {
          if (!page.content.some(entry => entry.id === response.id)) {
            if (Number(params.get('page') || 0) === 0) page.content.unshift(response);
            page.totalElements++;
          }
        } else if (index >= 0) page.content[index] = { ...page.content[index], ...response };
        page.totalPages = Math.ceil(page.totalElements / Number(params.get('size') || page.size || 20));
        page.reconciliationPending = true;
        writes.push(sql('UPDATE cached_reads SET body=? WHERE owner=? AND request=?', JSON.stringify(page), owner, row.request));
      }
      const nextRevision = parseRevision(response?.revision);
      if ((op.kind === 'group-create' || op.kind === 'group-update') && nextRevision !== null && op.target != null) {
        const [nextOp] = await db.query(
          `SELECT p.seq, p.body FROM group_pending p
           JOIN ledger_operations o ON o.owner = p.owner AND o.key = p.key
           WHERE p.owner = ? AND p.group_id = ? AND p.target = ? AND o.state = 'queued'
           ${op.seq != null ? 'AND p.seq <> ?' : ''}
           ORDER BY p.seq LIMIT 1`,
          op.seq != null ? [owner, op.group_id, op.target, op.seq] : [owner, op.group_id, op.target],
        );
        if (nextOp) {
          const nextBody = nextOp.body ? storedEntry(nextOp.body) : {};
          nextBody.revision = nextRevision;
          writes.push(sql(
            'UPDATE group_pending SET body = ? WHERE owner = ? AND seq = ?',
            JSON.stringify(nextBody), owner, nextOp.seq,
          ));
        }
      }
      if (op.kind === 'group-create' && op.seq != null) {
        writes.push(sql(
          'INSERT OR REPLACE INTO group_aliases (owner, group_id, temporary, id) VALUES (?, ?, ?, ?)',
          owner, op.group_id, op.target, response.id,
        ));
        writes.push(sql(
          `UPDATE group_pending SET target = ? WHERE owner = ? AND group_id = ? AND target = ?
           AND key IN (SELECT key FROM ledger_operations WHERE owner=? AND state='queued')`,
          response.id, owner, op.group_id, op.target, owner,
        ));
      }
      await db.write(writes);
      cacheEpoch++;
    });
    onChange(owner, true);
  }

  async function acknowledgeEntry(owner, op, response) {
    await local(async (db) => {
      assertOwner(owner);
      const writes = [sql('DELETE FROM ledger_snapshots WHERE owner=?', owner)];
      if (op.seq != null) writes.push(
        sql('DELETE FROM ledger_pending WHERE owner = ? AND seq = ?', owner, op.seq),
        sql("UPDATE ledger_operations SET state='acknowledged' WHERE owner=? AND key=?", owner, op.key),
        sql('INSERT OR REPLACE INTO ledger_results (owner,key,body) VALUES (?,?,?)',
          owner, op.key, JSON.stringify(response || { deleted: true })),
      );
      if (op.kind === 'delete') {
        writes.push(sql('DELETE FROM ledger_entries WHERE owner = ? AND id = ?', owner, op.target));
      } else {
        const { offlineAppliedVersion, ...confirmed } = response;
        const version = offlineAppliedVersion || versionOf(confirmed);
        writes.push(saveEntry(owner, confirmed));
        if (op.kind === 'create' && op.seq != null) {
          writes.push(sql(
            'INSERT INTO ledger_aliases (owner, temporary, id, version) VALUES (?, ?, ?, ?)',
            owner, op.target, confirmed.id, version,
          ));
        }
        // Only advance the immediate dependent draft. It will advance the next on acknowledgement.
        writes.push(sql(
          `UPDATE ledger_pending SET version = ? WHERE seq = (
             SELECT MIN(seq) FROM ledger_pending WHERE owner = ? AND target = ?
             AND key IN (SELECT key FROM ledger_operations WHERE owner=? AND state='queued' AND protocol IN (1,2))
           )`,
          version, owner, op.target, owner,
        ));
        if (op.kind === 'create' && op.seq != null) {
          writes.push(sql(
            `UPDATE ledger_pending SET target = ? WHERE owner = ? AND target = ?
             AND key IN (SELECT key FROM ledger_operations WHERE owner=? AND state='queued')`,
            confirmed.id, owner, op.target, owner,
          ));
        }
      }
      await db.write(writes);
      cacheEpoch++;
    });
    onChange(owner, true);
  }

  async function pull(owner) {
    const entries = new Map();
    const started = performance.now();
    const epoch = cacheEpoch;
    const probe = await transport(owner, 'GET', '/query/ledger/snapshot', { params: { userId: owner, probe: true } });
    if (probe?.outboxProtocol !== 1 || typeof probe.snapshot !== 'string') throw new Error('A consistent server ledger is unavailable.');
    const [saved] = await local((db) => db.query('SELECT token FROM ledger_snapshots WHERE owner=?', [owner]));
    if (saved?.token === probe.snapshot) return false;
    let snapshot = probe.snapshot;
    let after = 0;
    metrics.pulls++;
    do {
      assertOwner(owner);
      const result = await transport(owner, 'GET', '/query/ledger/snapshot', {
        params: { userId: owner, after, snapshot },
      });
      if (result?.outboxProtocol !== 1 || typeof result.snapshot !== 'string'
          || (snapshot && snapshot !== result.snapshot) || !Array.isArray(result.content)) {
        throw new Error('A consistent server ledger is unavailable.');
      }
      snapshot = result.snapshot;
      metrics.pullBytes += JSON.stringify(result).length;
      metrics.pullRows += result.content.length;
      for (const entry of result.content) {
        if (!Number.isSafeInteger(entry?.id) || entry.id <= after || entry.userId !== owner) {
          throw new Error('Unexpected transaction response.');
        }
        entries.set(entry.id, entry);
        after = entry.id;
      }
      if (result.next == null) break;
      if (result.next !== after || !result.content.length) throw new Error('Invalid snapshot page.');
    } while (true);
    metrics.pullMs += performance.now() - started;
    const changed = await local(async (db) => {
      assertOwner(owner);
      if (epoch !== cacheEpoch) throw new Error('Ledger changed during refresh.');
      const previous = await db.query('SELECT id, body FROM ledger_entries WHERE owner = ?', [owner]);
      const writes = previous.filter(({ id }) => !entries.has(id))
        .map(({ id }) => sql('DELETE FROM ledger_entries WHERE owner = ? AND id = ?', owner, id));
      const old = new Map(previous.map(({ id, body }) => [id, body]));
      for (const entry of entries.values()) {
        if (old.get(entry.id) !== JSON.stringify(entry)) writes.push(saveEntry(owner, entry));
      }
      const [previousState] = await db.query('SELECT synced_at FROM ledger_state WHERE owner = ?', [owner]);
      const changed = !previousState || writes.length > 0;
      writes.push(sql('INSERT OR REPLACE INTO ledger_snapshots (owner,token) VALUES (?,?)', owner, snapshot));
      writes.push(sql('INSERT OR REPLACE INTO ledger_state (owner, synced_at) VALUES (?, ?)', owner, Date.now()));
      await db.write(writes);
      return changed;
    });
    return changed;
  }

  async function sync() {
    const owner = currentOwner();
    if (!owner || globalThis.navigator?.onLine === false || globalThis.document?.visibilityState === 'hidden') return;
    if (running) {
      rerun = true;
      return;
    }
    running = true;
    metrics.syncs++;
    phase = 'syncing';
    onChange(owner);
    let delay = REFRESH_INTERVAL;
    let changed = false;
    try {
      const queue = await local((db) => queueRows(db, owner));
      const groups = await local((db) => groupQueueRows(db, owner));
      let amountPatch = false;
      let deferred = false;
      if (queue.length || groups.length) {
        // Backend-first rollout: do not send v2 requests to a backend which
        // still deletes group deduplication records or lacks consistent reads.
        const capability = await transport(owner, 'GET', '/query/ledger/snapshot', { params: { userId: owner, probe: true } });
        if (capability?.outboxProtocol !== 1) throw new Error('Server upgrade required for safe replay.');
        amountPatch = capability.amountPatchProtocol === 1;
      }
      const blocked = new Set(queue.filter(({ error }) => error).map(({ target }) => target));
      for (const { seq } of queue) {
        assertOwner(owner);
        // The preceding create may have resolved this operation's temporary ID.
        const [op] = await local((db) => queueRows(db, owner).then((rows) => rows.filter((op) => op.seq === seq)));
        if (!op || op.error || blocked.has(op.target)) continue;
        const result = op.kind === 'amount' && !amountPatch ? 'deferred' : await push(owner, op);
        if (result !== true) blocked.add(op.target);
        if (result === 'deferred') deferred = true;
      }
      const groupQueue = await local((db) => groupQueueRows(db, owner));
      const blockedGroups = new Set(groupQueue.filter(({ error }) => error)
        .map(({ group_id, target }) => `${group_id}:${target}`));
      for (const { seq } of groupQueue) {
        assertOwner(owner);
        const [op] = await local((db) => groupQueueRows(db, owner).then((rows) => rows.filter((op) => op.seq === seq)));
        if (!op || op.error || blockedGroups.has(`${op.group_id}:${op.target}`)) continue;
        if (!await push(owner, op)) blockedGroups.add(`${op.group_id}:${op.target}`);
      }
      changed = await pull(owner);
      phase = deferred ? 'waiting' : 'ready';
      retryDelay = 5_000;
    } catch {
      phase = 'waiting';
      delay = retryDelay * (0.8 + Math.random() * 0.4);
      retryDelay = Math.min(retryDelay * 2, REFRESH_INTERVAL);
    } finally {
      running = false;
      if (owner === currentOwner()) onChange(owner, changed);
      const immediate = rerun || owner !== currentOwner();
      rerun = false;
      schedule(immediate ? 0 : delay);
    }
  }

  function schedule(delay) {
    clearTimeout(timer);
    if (currentOwner() && globalThis.navigator?.onLine !== false && globalThis.document?.visibilityState !== 'hidden') timer = setTimeout(sync, delay);
  }
  function kick() {
    if (running) { rerun = true; return; }
    schedule(0);
  }

  async function state(owner, domain, apply) {
    return local(async (db) => {
      assertOwner(owner);
      const [row] = await db.query('SELECT body FROM offline_state WHERE owner=? AND domain=?', [owner, domain]);
      const value = row ? storedEntry(row.body) : null;
      assertOwner(owner);
      if (!apply) return value;
      const result = apply(value);
      await db.write([sql('INSERT OR REPLACE INTO offline_state (owner,domain,body) VALUES (?,?,?)',
        owner, domain, JSON.stringify(result.state))]);
      return result.value;
    });
  }

  return { read, summary, hasSnapshot, analytics, readThrough, write, enqueue, writeGroup, enqueueGroup, projectGroup, status, discard, kick, state };
}

/** Queue a delete from the encrypted cache when its caller has only the ID. */
export async function deleteOfflineEntry(ledger, owner, id, entry) {
  const record = entry ?? await ledger.read(owner, `/query/entries/${id}`, { userId: owner });
  return ledger.enqueue(owner, 'delete', { ...record, id: Number(id) });
}
