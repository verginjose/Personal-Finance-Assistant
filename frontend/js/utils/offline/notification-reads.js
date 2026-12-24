const DOMAIN = 'notification-reads';
const MAX_PENDING_READS = 1000;
const MAX_ACKED_READS = 200;
const MAX_PENDING_ACTIONS = 200;

function normalizeState(raw) {
  if (!raw || typeof raw !== 'object') return { reads: {}, actions: [] };
  if (raw.reads && typeof raw.reads === 'object') {
    return {
      reads: { ...raw.reads },
      actions: Array.isArray(raw.actions) ? raw.actions.map((a) => ({ ...a })) : [],
    };
  }
  // Migrate legacy flat { [id]: { readAt, pending } } map transparently.
  const reads = {};
  for (const [key, value] of Object.entries(raw)) {
    if (/^\d+$/.test(key) && value && typeof value === 'object') {
      reads[key] = { ...value };
    }
  }
  return { reads, actions: [] };
}

function pruneAcknowledged(reads) {
  const acked = [];
  for (const [id, entry] of Object.entries(reads)) {
    if (!entry?.pending) {
      acked.push([id, Date.parse(entry?.ackedAt || entry?.readAt || '') || 0]);
    }
  }
  if (acked.length <= MAX_ACKED_READS) return;
  acked.sort((a, b) => a[1] - b[1]);
  const excess = acked.length - MAX_ACKED_READS;
  for (let i = 0; i < excess; i++) {
    delete reads[acked[i][0]];
  }
}

function normalizeIds(ids) {
  const unique = new Set();
  for (const raw of ids || []) {
    const id = Number(raw);
    if (Number.isSafeInteger(id) && id > 0) unique.add(id);
  }
  return [...unique].sort((a, b) => a - b);
}

export function createNotificationReads({ store, transport, onChange }) {
  // Single-ID reads only set read_at from NULL and are safe to repeat after a lost response.
  async function mark(owner, id) {
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Invalid notification.');
    await store(owner, DOMAIN, (raw) => {
      const state = normalizeState(raw);
      pruneAcknowledged(state.reads);
      const pendingCount = Object.values(state.reads).filter((entry) => entry?.pending).length;
      if (!state.reads[id] && pendingCount >= MAX_PENDING_READS) {
        throw new Error('Reconnect to sync your notification changes.');
      }
      if (!state.reads[id]) {
        state.reads[id] = { readAt: new Date().toISOString(), pending: true };
      } else if (!state.reads[id].pending) {
        state.reads[id] = { ...state.reads[id], pending: true };
      }
      return { state };
    });
    return { pendingSync: true };
  }

  async function markObserved(owner, action, ids) {
    if (action !== 'read' && action !== 'clear') throw new Error('Invalid notification action.');
    const normalized = normalizeIds(ids);
    if (!normalized.length) return { affected: 0 };
    const now = new Date().toISOString();
    await store(owner, DOMAIN, (raw) => {
      const state = normalizeState(raw);
      pruneAcknowledged(state.reads);
      const activeActions = state.actions.filter((entry) => !entry.error);
      if (activeActions.length >= MAX_PENDING_ACTIONS) {
        throw new Error('Reconnect to sync your notification changes.');
      }
      for (let i = 0; i < normalized.length; i += 100) {
        const chunk = normalized.slice(i, i + 100);
        state.actions.push({
          key: `varavu-notifications:${action}:${crypto.randomUUID()}`,
          action,
          ids: chunk,
          createdAt: now,
        });
      }
      return { state };
    });
    return { pendingSync: true, count: normalized.length };
  }

  async function project(owner, inbox, fresh) {
    if (!Array.isArray(inbox?.items)) return inbox;
    const raw = await store(owner, DOMAIN);
    if (!raw) return inbox;
    const state = normalizeState(raw);
    if (fresh && inbox.items.some((item) => item.readAt && state.reads[item.id])) {
      await store(owner, DOMAIN, (current) => {
        const next = normalizeState(current);
        for (const item of inbox.items) {
          if (item.readAt && next.reads[item.id]) {
            delete next.reads[item.id];
          }
        }
        pruneAcknowledged(next.reads);
        return { state: next };
      });
    }

    const clearedIds = new Set();
    const readActionIds = new Set();
    for (const op of state.actions) {
      if (op.error) continue;
      if (op.action === 'clear') {
        for (const id of op.ids || []) clearedIds.add(id);
      } else if (op.action === 'read') {
        for (const id of op.ids || []) readActionIds.add(id);
      }
    }

    let unreadDelta = 0;
    const items = [];
    for (const item of inbox.items) {
      if (clearedIds.has(item.id)) {
        if (!item.readAt) unreadDelta++;
        continue;
      }
      const storedRead = state.reads[item.id];
      if (!item.readAt && (storedRead || readActionIds.has(item.id))) {
        unreadDelta++;
        items.push({ ...item, readAt: storedRead?.readAt || new Date().toISOString() });
      } else {
        items.push(item);
      }
    }
    return {
      ...inbox,
      items,
      unread: Math.max(0, (inbox.unread ?? 0) - unreadDelta),
    };
  }

  async function sync(owner) {
    const state = normalizeState(await store(owner, DOMAIN));
    let changed = false;

    const pendingReads = Object.entries(state.reads)
      .filter(([, item]) => item?.pending)
      .slice(0, 10);
    for (const [id] of pendingReads) {
      const result = await transport(owner, 'POST', `/command/notifications/${id}/read`);
      if (result?.message !== 'Notification marked read') {
        throw new Error('The server did not confirm the read status.');
      }
      const ackedAt = new Date().toISOString();
      await store(owner, DOMAIN, (current) => {
        const next = normalizeState(current);
        if (next.reads[id]) {
          next.reads[id] = { ...next.reads[id], pending: false, ackedAt };
        }
        pruneAcknowledged(next.reads);
        return { state: next };
      });
      changed = true;
    }

    const pendingActions = state.actions.filter((op) => !op.error).slice(0, 10);
    for (const op of pendingActions) {
      try {
        const result = await transport(owner, 'PATCH', '/command/notifications', {
          headers: { 'X-Idempotency-Key': op.key },
          body: { action: op.action, ids: op.ids },
        });
        if (typeof result?.affected !== 'number') {
          throw new Error('The server did not confirm the notification update.');
        }
        await store(owner, DOMAIN, (current) => {
          const next = normalizeState(current);
          next.actions = next.actions.filter((item) => item.key !== op.key);
          if (op.action === 'clear') {
            for (const id of op.ids || []) delete next.reads[id];
          }
          pruneAcknowledged(next.reads);
          return { state: next };
        });
        changed = true;
      } catch (error) {
        if (!error.rejected) throw error;
        await store(owner, DOMAIN, (current) => {
          const next = normalizeState(current);
          const found = next.actions.find((item) => item.key === op.key);
          if (found) found.error = error.message || 'Could not sync notification action';
          return { state: next };
        });
        changed = true;
      }
    }

    if (changed) onChange?.();
  }

  async function pendingActions(owner) {
    const state = normalizeState(await store(owner, DOMAIN));
    return state.actions;
  }

  async function discardAction(owner, key) {
    await store(owner, DOMAIN, (current) => {
      const next = normalizeState(current);
      next.actions = next.actions.filter((item) => item.key !== key);
      return { state: next };
    });
    onChange?.();
  }

  return { mark, markObserved, project, sync, pendingActions, discardAction };
}
