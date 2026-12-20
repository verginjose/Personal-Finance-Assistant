const DOMAIN = 'notification-reads';

export function createNotificationReads({ store, transport, onChange }) {
  // Single-ID reads only set read_at from NULL and are safe to repeat after a lost response.
  async function mark(owner, id) {
    if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Invalid notification.');
    await store(owner, DOMAIN, (state) => {
      state ||= {};
      if (!state[id]) state[id] = { readAt: new Date().toISOString(), pending: true };
      if (Object.keys(state).length > 1000) throw new Error('Reconnect to sync your notification changes.');
      return { state };
    });
    return { pendingSync: true };
  }

  async function project(owner, inbox, fresh) {
    if (!Array.isArray(inbox?.items)) return inbox;
    const stored = await store(owner, DOMAIN);
    if (!stored) return inbox;
    if (fresh && inbox.items.some(item => item.readAt && stored[item.id])) {
      await store(owner, DOMAIN, state => {
        state ||= {};
        for (const item of inbox.items) {
          if (item.readAt) delete state[item.id];
        }
        return { state };
      });
    }
    let count = 0;
    const items = inbox.items.map(item => {
      if (item.readAt || !stored[item.id]) return item;
      count++;
      return { ...item, readAt: stored[item.id].readAt };
    });
    return { ...inbox, items, unread: Math.max(0, (inbox.unread ?? 0) - count) };
  }

  async function sync(owner) {
    const state = await store(owner, DOMAIN);
    for (const [id, item] of Object.entries(state || {}).filter(([, item]) => item.pending).slice(0, 10)) {
      const result = await transport(owner, 'POST', '/command/notifications/' + id + '/read');
      if (result?.message !== 'Notification marked read') throw new Error('The server did not confirm the read status.');
      await store(owner, DOMAIN, current => {
        if (current?.[id]) current[id].pending = false;
        return { state: current || {} };
      });
    }
    if (Object.values(state || {}).some(item => item.pending)) onChange();
  }

  return { mark, project, sync };
}
