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
  CREATE TABLE IF NOT EXISTS ledger_state (owner TEXT PRIMARY KEY, synced_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS cached_reads (
    owner TEXT NOT NULL, request TEXT NOT NULL, body TEXT NOT NULL, saved_at INTEGER NOT NULL,
    PRIMARY KEY (owner, request)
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
  return {
    query: async (statement, values = []) => (await plugin.query({ statement, values })).values || [],
    write,
  };
}

const sql = (statement, ...values) => ({ statement, values });
const saveEntry = (owner, entry) => sql(
  'INSERT OR REPLACE INTO ledger_entries (owner, id, body) VALUES (?, ?, ?)',
  owner, entry.id, JSON.stringify(entry),
);
const versionOf = (entry) => entry.updatedAt ?? 'none';
const timestampOf = (entry) => String(entry.createdAt || '').slice(0, 19);
const storedEntry = (body) => JSON.parse(body);
const queueRows = (db, owner) => db.query('SELECT * FROM ledger_pending WHERE owner = ? ORDER BY seq', [owner]);

function project(rows, pending) {
  const entries = new Map(rows.map(({ id, body }) => [id, storedEntry(body)]));
  for (const op of pending) {
    // A rejected mutation stays queued for review, but the displayed ledger
    // remains the last server-confirmed copy.
    if (op.error) continue;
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

function pageOf(entries, params) {
  const type = params.type ?? params.transactionType;
  const category = params.category ?? params.categoryName;
  const start = params.startDate?.slice(0, 19);
  const end = params.endDate?.length === 10 ? `${params.endDate}T23:59:59` : params.endDate?.slice(0, 19);
  const search = String(params.q || '').toLowerCase();
  const matching = [...entries.values()].filter((entry) => {
    const date = timestampOf(entry);
    return (!type || entry.type === type) && (!category || entry.category === category)
      && (!params.groupId || String(entry.groupId) === String(params.groupId))
      && (!start || date.slice(0, start.length) >= start) && (!end || date <= end)
      && (!search || [entry.name, entry.description].some((value) => String(value || '').toLowerCase().includes(search)));
  });
  matching.sort((a, b) => timestampOf(b).localeCompare(timestampOf(a)) || b.id - a.id);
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
  let running = false;
  let rerun = false;
  let timer;
  let retryDelay = 5_000;
  let phase = 'waiting';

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

  async function status(owner) {
    return local(async (db) => {
      const [state] = await db.query('SELECT synced_at FROM ledger_state WHERE owner = ?', [owner]);
      const rows = await queueRows(db, owner);
      const failure = rows.find(({ error }) => error);
      return {
        phase, lastSync: state?.synced_at, pending: rows.length,
        failure: failure && {
          target: failure.target, message: failure.error, name: failure.body && storedEntry(failure.body).name,
        },
      };
    });
  }

  async function read(owner, path, params = {}) {
    return local(async (db) => {
      assertOwner(owner);
      const rows = await db.query('SELECT id, body FROM ledger_entries WHERE owner = ?', [owner]);
      const entries = project(rows, await queueRows(db, owner));
      assertOwner(owner);
      const single = path.match(/^\/upsert\/entries\/(-?\d+)$/);
      if (!single) return pageOf(entries, params);
      const id = Number(single[1]);
      const resolved = await alias(db, owner, id);
      assertOwner(owner);
      const entry = entries.get(resolved?.id ?? id);
      if (!entry) throw new Error('This transaction is unavailable on this device.');
      return entry;
    });
  }

  async function readThrough(owner, key, fetchValue, { cacheFallback = true } = {}) {
    try {
      assertOwner(owner);
      const value = await fetchValue();
      assertOwner(owner);
      // Online reads remain available even if Android cannot save the snapshot.
      await local((db) => db.write([
        sql('INSERT OR REPLACE INTO cached_reads (owner, request, body, saved_at) VALUES (?, ?, ?, ?)',
          owner, key, JSON.stringify(value), Date.now()),
        sql(`DELETE FROM cached_reads WHERE owner = ? AND request IN (
          SELECT request FROM cached_reads WHERE owner = ? ORDER BY saved_at DESC, request LIMIT -1 OFFSET 1000
        )`, owner, owner),
      ])).catch(() => {});
      assertOwner(owner);
      return value;
    } catch (error) {
      assertOwner(owner);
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
      throw new Error('This page has not been saved for offline use yet.');
    }
  }

  async function enqueue(owner, kind, input, receiptId) {
    const entry = await local(async (db) => {
      assertOwner(owner);
      const idFromReceipt = kind === 'create' && typeof receiptId === 'string'
        && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(receiptId);
      const uuid = idFromReceipt ? receiptId : crypto.randomUUID();
      const key = idFromReceipt ? `ocr-confirm:${uuid}` : `${KEY_PREFIX}${kind}:${uuid}`;
      const supplied = Number(input.id);
      const resolved = kind === 'create' ? null : await alias(db, owner, supplied);
      const target = kind === 'create' ? -parseInt(uuid.replaceAll('-', '').slice(0, 12), 16) - 1 : resolved?.id ?? supplied;
      const pending = await queueRows(db, owner);
      const related = pending.filter((op) => op.target === target);
      if (related.some((op) => op.error)) throw new Error('Review the failed sync for this transaction first.');
      const rows = await db.query('SELECT id, body FROM ledger_entries WHERE owner = ? AND id = ?', [owner, target]);
      const current = project(rows, related).get(target);
      if (kind !== 'create' && !current) throw new Error('This transaction is unavailable on this device.');
      if (current?.groupId || current?.groupName) throw new Error('Edit this transaction from its group.');
      const body = kind === 'delete' ? null : {
        ...input, userId: owner, createdAt: input.createdAt || current?.createdAt || new Date().toISOString(),
      };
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
      const version = resolved?.version ?? (Object.hasOwn(input, 'updatedAt') && supplied > 0
        ? versionOf(input) : versionOf(current || {}));
      assertOwner(owner);
      await db.write([sql(
        'INSERT INTO ledger_pending (owner, key, kind, target, body, version) VALUES (?, ?, ?, ?, ?, ?)',
        owner, key, kind, target, body ? JSON.stringify(body) : null, version,
      )]);
      return body ? { ...body, id: target, pendingSync: true } : { pendingSync: true };
    });
    onChange(owner, true);
    kick();
    return entry;
  }

  async function discard(owner, target) {
    await local(async (db) => {
      assertOwner(owner);
      await db.write([sql(
        `DELETE FROM ledger_pending WHERE owner = ? AND target = ?
         AND EXISTS (SELECT 1 FROM ledger_pending WHERE owner = ? AND target = ? AND error IS NOT NULL)`,
        owner, target, owner, target,
      )]);
    });
    onChange(owner, true);
    kick();
  }

  async function push(owner, op) {
    const headers = { 'X-Idempotency-Key': op.key };
    let response;
    try {
      if (op.kind === 'create') {
        const body = storedEntry(op.body);
        delete body.id;
        response = await transport(owner, 'POST', '/upsert/create', { body, headers });
      } else if (op.kind === 'update') {
        const body = { ...storedEntry(op.body), id: op.target };
        response = await transport(owner, 'PUT', '/upsert/update', { body, headers });
      } else {
        await transport(owner, 'DELETE', `/upsert/delete/${op.target}`, { params: { userId: owner }, headers });
      }
      if (op.kind !== 'delete' && (!Number.isSafeInteger(response?.id) || response.id <= 0 || response.userId !== owner)) {
        throw new Error('The server did not confirm the transaction.');
      }
    } catch (error) {
      if (!error.rejected) throw error;
      await local((db) => db.write([sql(
        'UPDATE ledger_pending SET error = ? WHERE owner = ? AND seq = ?', error.message, owner, op.seq,
      )]));
      onChange(owner, true);
      return false;
    }

    await local(async (db) => {
      const writes = [sql('DELETE FROM ledger_pending WHERE owner = ? AND seq = ?', owner, op.seq)];
      if (op.kind === 'delete') {
        writes.push(sql('DELETE FROM ledger_entries WHERE owner = ? AND id = ?', owner, op.target));
      } else {
        const { offlineAppliedVersion, ...confirmed } = response;
        const version = offlineAppliedVersion || versionOf(confirmed);
        writes.push(saveEntry(owner, confirmed));
        if (op.kind === 'create') {
          writes.push(sql(
            'INSERT INTO ledger_aliases (owner, temporary, id, version) VALUES (?, ?, ?, ?)',
            owner, op.target, confirmed.id, version,
          ));
        }
        // Only advance the immediate dependent draft. It will advance the next on acknowledgement.
        writes.push(sql(
          `UPDATE ledger_pending SET version = ? WHERE seq = (
             SELECT MIN(seq) FROM ledger_pending WHERE owner = ? AND target = ?
           )`,
          version, owner, op.target,
        ));
        if (op.kind === 'create') {
          writes.push(sql(
            'UPDATE ledger_pending SET target = ? WHERE owner = ? AND target = ?',
            confirmed.id, owner, op.target,
          ));
        }
      }
      await db.write(writes);
    });
    onChange(owner, true);
    return true;
  }

  async function pull(owner) {
    const entries = new Map();
    const size = 200;
    let total;
    for (let page = 0; total === undefined || page * size < total; page++) {
      assertOwner(owner);
      const result = await transport(owner, 'GET', '/upsert/entries', { params: { userId: owner, page, size } });
      if (!Number.isSafeInteger(result?.totalElements) || result.totalElements < 0
          || !Array.isArray(result.content) || (total !== undefined && total !== result.totalElements)) {
        throw new Error('The server ledger changed during refresh.');
      }
      total = result.totalElements;
      for (const entry of result.content) {
        if (!Number.isSafeInteger(entry?.id) || entry.id <= 0 || entry.userId !== owner) {
          throw new Error('Unexpected transaction response.');
        }
        entries.set(entry.id, entry);
      }
    }
    if (entries.size !== total) throw new Error('The server ledger changed during refresh.');
    const changed = await local(async (db) => {
      assertOwner(owner);
      const previous = await db.query('SELECT id, body FROM ledger_entries WHERE owner = ?', [owner]);
      const writes = previous.filter(({ id }) => !entries.has(id))
        .map(({ id }) => sql('DELETE FROM ledger_entries WHERE owner = ? AND id = ?', owner, id));
      const old = new Map(previous.map(({ id, body }) => [id, body]));
      for (const entry of entries.values()) {
        if (old.get(entry.id) !== JSON.stringify(entry)) writes.push(saveEntry(owner, entry));
      }
      const changed = writes.length > 0;
      writes.push(sql('INSERT OR REPLACE INTO ledger_state (owner, synced_at) VALUES (?, ?)', owner, Date.now()));
      await db.write(writes);
      return changed;
    });
    return changed;
  }

  async function sync() {
    const owner = currentOwner();
    if (!owner) return;
    if (running) {
      rerun = true;
      return;
    }
    running = true;
    phase = 'syncing';
    onChange(owner);
    let delay = REFRESH_INTERVAL;
    let changed = false;
    try {
      const queue = await local((db) => queueRows(db, owner));
      const blocked = new Set(queue.filter(({ error }) => error).map(({ target }) => target));
      for (const { seq } of queue) {
        assertOwner(owner);
        // The preceding create may have resolved this operation's temporary ID.
        const [op] = await local((db) => db.query('SELECT * FROM ledger_pending WHERE owner = ? AND seq = ?', [owner, seq]));
        if (!op || op.error || blocked.has(op.target)) continue;
        if (!await push(owner, op)) blocked.add(op.target);
      }
      changed = await pull(owner);
      phase = 'ready';
      retryDelay = 5_000;
    } catch {
      phase = 'waiting';
      delay = retryDelay;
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
    if (currentOwner()) timer = setTimeout(sync, delay);
  }
  function kick() { schedule(0); }

  return { read, readThrough, enqueue, status, discard, kick };
}

/** Queue a delete from the encrypted cache when its caller has only the ID. */
export async function deleteOfflineEntry(ledger, owner, id, entry) {
  const record = entry ?? await ledger.read(owner, `/upsert/entries/${id}`, { userId: owner });
  return ledger.enqueue(owner, 'delete', { ...record, id: Number(id) });
}
