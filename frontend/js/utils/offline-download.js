import { api, Auth, isNativeMobile, webOfflineUnlocked, mobileLedgerStatus, prepareLockedWebDownload } from './api.js';
import { ANALYTICS_PRESETS, analyticsPreset, PERIODS, periodRange, periodRangeDateTime, previousRange } from './totals.js';

const REFRESH_INTERVAL = 15 * 60_000;
const RETRY_INTERVAL = 60_000;
const PAGE_SIZE = 8;
const MAX_REQUESTS = 300;
let activeDownload;
let cycle;
let lastAttempt;
let retryTimer;

const canDownload = (owner, native, locked = false) => !!owner && Auth.getUserId() === owner
  && (native || (locked ? !webOfflineUnlocked() : webOfflineUnlocked())) && navigator.onLine !== false
  && document.visibilityState !== 'hidden';

export function downloadOfflineData({ force = false } = {}) {
  const owner = Auth.getUserId();
  const native = isNativeMobile();
  const locked = !native && !webOfflineUnlocked();
  clearTimeout(retryTimer);
  if (!canDownload(owner, native, locked)) {
    if (cycle?.owner !== owner) cycle = null;
    return;
  }
  if (activeDownload) return activeDownload.promise;
  if (cycle && (cycle.owner !== owner || cycle.locked !== locked)) cycle = null;
  if (!force && lastAttempt?.owner === owner && lastAttempt.locked === locked && Date.now() < lastAttempt.retryAt) {
    if (cycle?.owner === owner || lastAttempt.retrying || (locked && lastAttempt.enabled)) {
      retryTimer = setTimeout(downloadOfflineData, lastAttempt.retryAt - Date.now());
    }
    return;
  }

  const download = { owner };
  activeDownload = download;
  download.promise = (async () => {
    let completed = false;
    let enabled = false;
    let delay = RETRY_INTERVAL;
    const run = async () => {
      if (!native) {
        // A fresh verified session renews the signed lease even while locked.
        const channel = await prepareLockedWebDownload(owner).catch(error => { if (locked) throw error; return null; });
        if (locked && !channel) { completed = true; return; }
        enabled = !!channel;
        if (locked) {
          if (!cycle) cycle = await createCycle(owner, native, channel);
          else cycle.channel = channel; // use current authenticated session
        }
      }
      if (!cycle) cycle = await createCycle(owner, native);
      const current = cycle;
      if (canDownload(owner, native, locked)) {
        const result = await sync(current, native);
        completed = result.completed;
        if (current.channel && current.records.size) {
          try {
            await current.channel.stage(completed ? 'views' : 'views-partial', [...current.records.values()], current.startedAt);
          } catch {
            // Keep data in the bounded in-memory cycle and retry sealing on
            // reconnect. Never discard the previous successfully sealed batch.
            completed = false;
          }
        }
        if (result.progress && Auth.getUserId() === owner) {
          window.dispatchEvent(new CustomEvent('offline-download-progress', { detail: { owner } }));
        }
        delay = Math.max(delay, result.retryAfterMs);
      }
    };
    try {
      // One locked download per account/device across visible tabs.
      if (locked && navigator.locks) {
        await navigator.locks.request(`varavu-locked-download:${owner}`, { ifAvailable: true }, async lock => {
          if (lock) await run();
          else enabled = true;
        });
      } else await run();
    } finally {
      if (activeDownload === download) activeDownload = null;
      if (Auth.getUserId() !== owner || (!native && locked === webOfflineUnlocked())) {
        cycle = null;
        downloadOfflineData({ force: true });
        return;
      }
      if (completed) cycle = null;
      lastAttempt = { owner, locked, enabled, retrying: !completed, retryAt: Date.now() + (completed ? REFRESH_INTERVAL : delay) };
      if ((!completed || (locked && enabled)) && canDownload(owner, native, locked)) {
        retryTimer = setTimeout(downloadOfflineData, completed ? REFRESH_INTERVAL : delay);
      }
    }
  })().catch(() => {});
  return download.promise;
}

async function createCycle(userId, native, channel = null) {
  const jobs = [];
  const cycle = { owner: userId, jobs, locked: !!channel, channel, startedAt: Date.now(), records: new Map() };
  let recordBytes = 0;
  let sealedBytes = 0;
  let sinceSeal = 0;
  let sealing;
  const remember = async record => {
    // Keep request paths, values, and parameters only in memory until sealed.
    const size = new TextEncoder().encode(JSON.stringify(record)).length;
    const previous = cycle.records.get(record.key);
    const previousSize = previous ? new TextEncoder().encode(JSON.stringify(previous)).length : 0;
    if (size > 512 * 1024 || recordBytes - previousSize + size > 15 * 1024 * 1024 ||
        (!previous && cycle.records.size >= 500)) return;
    recordBytes += size - previousSize;
    cycle.records.set(record.key, record);
    sinceSeal++;
    // Save useful first pages before the whole download finishes. Limit
    // signatures/large encryption passes to one per 40 new records.
    if (!sealing && sinceSeal >= 40 && recordBytes > sealedBytes) {
      sinceSeal = 0;
      const snapshot = [...cycle.records.values()];
      const bytes = recordBytes;
      sealing = cycle.channel.stage('views-partial', snapshot, cycle.startedAt)
        .then(() => { sealedBytes = bytes; }).catch(() => {}).finally(() => { sealing = null; });
      await sealing;
    }
  };

  const tzOffsetMinutes = -new Date().getTimezoneOffset();
  const currency = Auth.getDefaultCurrency();

  const enqueue = (path, params = {}, onSuccess, priority = 1, requiresIncompleteLedger = false) => {
    const job = { priority, run: async () => {
      if (requiresIncompleteLedger && cycle.hasLedger) return;
      const requestParams = { userId, ...params };
      const capturedAt = Date.now();
      let result;
      if (cycle.channel) {
        try {
          result = await cycle.channel.read(path, requestParams);
          await remember(cycle.channel.record(path, requestParams, capturedAt, result));
        } catch (error) {
          if ([403, 404].includes(error.status)) await remember(cycle.channel.record(path, requestParams, capturedAt, undefined, true));
          throw error;
        }
      } else result = await api.get(path, requestParams, { cacheFallback: false });
      if (onSuccess) onSuccess(result);
    } };
    const index = jobs.findIndex(item => item.priority > priority);
    if (index < 0) jobs.push(job);
    else jobs.splice(index, 0, job);
  };
  const paged = (path, page = 0, priority = 2) => enqueue(path, { page, size: PAGE_SIZE }, result => {
    if (page + 1 < result?.totalPages) paged(path, page + 1);
  }, priority);

  // Download each group's first usable screen ahead of analytics and
  // older pages. A short connection should still leave useful group data.
  enqueue('/query/groups', {}, groups => {
    const active = groups.filter(group => group.currentUserStatus === 'ACCEPTED');
    const visible = active.filter(group => !group.isArchived);
    for (const group of [...visible, ...active.filter(group => group.isArchived)]) {
      const path = `/query/groups/${group.id}`;
      for (const child of ['', '/members', '/balances']) enqueue(path + child, {}, undefined, 0);
      paged(path + '/expenses', 0, 0);
      enqueue(path + '/spending', { tzOffsetMinutes });
      paged(path + '/activity');
    }
    for (const group of groups.filter(group => group.currentUserStatus === 'PENDING')) {
      enqueue(`/query/groups/${group.id}`, {}, undefined, 0);
    }
    for (let index = 0; index < visible.length; index += 20) {
      const groupIds = visible.slice(index, index + 20).map(group => group.id).join(',');
      enqueue('/query/groups/members', { groupIds });
    }
  }, 0);
  enqueue('/auth/me');
  enqueue('/query/summary', { ...periodRange('month'), tzOffsetMinutes });
  enqueue('/query/groups/shared-people');
  enqueue('/command/notifications', { page: 0, size: 25, excludeEvents: 'friend-invite,friend-invite-accepted' });
  enqueue('/command/notifications', { page: 0, size: 25 });
  enqueue('/query/subscriptions', { tzOffsetMinutes });
  enqueue('/query/budgets');
  enqueue('/query/analytics/budgets/trends');
  enqueue('/query/goals', {}, goals => {
    for (const goal of goals) {
      paged(`/query/goals/${goal.id}/transactions`);
    }
  });

  // Once the complete personal ledger is stored, every date, currency and
  // bucket is projected locally. No chart snapshots/network calls are needed.
  // Before that first download finishes, cache default-currency charts for
  // every standard preset using the exact same parameters as Analytics.
  if (channel) {
    // Full canonical personal snapshot supports all periods/categories.
    // Keep it separate so a partial group download cannot replace it.
    jobs.unshift({ priority: -1, run: async () => {
      try { await cycle.channel.ledger(); cycle.hasLedger = true; }
      catch (error) {
        // A changing MVCC snapshot is retried with a new probe, not partial data.
        if (error.status === 409) return; // next cycle takes a fresh consistent snapshot
        throw error;
      }
    } });
  }
  const ledger = await mobileLedgerStatus().catch(() => null);
  const hasLedger = native ? !!ledger?.lastSync : !!ledger?.complete;
  if (!hasLedger) {
    for (const preset of ANALYTICS_PRESETS) {
      const { range, timelineType } = analyticsPreset(preset);
      const params = { timelineType, currency, tzOffsetMinutes,
        ...(range.startDate ? { startDate: range.startDate + 'T00:00:00' } : {}),
        ...(range.endDate ? { endDate: range.endDate + 'T23:59:59.999' } : {}),
      };
      enqueue('/query/summary', { ...range, currency, tzOffsetMinutes }, undefined, 2, true);
      enqueue('/query/analytics/timeline-chart', params, undefined, 2, true);
      for (const transactionFilter of ['EXPENSE', 'INCOME']) {
        enqueue('/query/analytics/category-pie-chart', { ...params, transactionFilter }, undefined, 2, true);
      }
    }
    enqueue('/query/analytics/timeline-chart', {
      ...periodRangeDateTime('quarter'), timelineType: 'WEEKLY', currency, tzOffsetMinutes,
    }, undefined, 2, true);
    for (const id of ['quarter', 'halfyear']) {
      enqueue('/query/analytics/comprehensive', {
        ...periodRangeDateTime(id), timelineType: 'MONTHLY', currency, tzOffsetMinutes,
      }, undefined, 2, true);
    }
  }
  for (const windowId of ['quarter', 'halfyear']) {
    enqueue('/query/analytics/ai-insights', { ...periodRange(windowId), currency, tzOffsetMinutes });
  }
  enqueue('/query/analytics/ai-insights', { ...periodRange('month'), currency, tzOffsetMinutes });
  enqueue('/query/analytics/ai-insights', { currency, tzOffsetMinutes });

  for (const { id } of PERIODS) {
    if (id !== 'month') enqueue('/query/summary', { ...periodRange(id), tzOffsetMinutes });
    const comparison = previousRange(id);
    if (comparison) enqueue('/query/summary', { ...comparison, tzOffsetMinutes });
    if (!hasLedger) {
      enqueue('/query/analytics/category-pie-chart', {
        ...periodRangeDateTime(id), timelineType: 'MONTHLY', tzOffsetMinutes, transactionFilter: 'EXPENSE',
      }, undefined, 2, true);
    }
  }

  return cycle;
}

async function sync({ owner, jobs, locked }, native) {
  let remaining = MAX_REQUESTS;
  let interrupted = false;
  let retryAfterMs = 0;
  const failed = [];
  let progress = false;
  async function work() {
    while (jobs.length && canDownload(owner, native, locked) && !interrupted && remaining > 0) {
      const job = jobs.shift();
      remaining--;
      try {
        await job.run();
        progress = true;
      } catch (error) {
        // Keep unfinished work, rather than starting from page zero on every
        // reconnect or request budget. Permanent denials are not retried.
        if (error.transient || error.status === 401 || !canDownload(owner, native, locked)) {
          failed.push(job);
          interrupted = true;
          retryAfterMs = Math.max(retryAfterMs, Number(error.retryAfterMs) || 0);
        }
      }
    }
  }
  await Promise.all([work(), work()]);
  jobs.unshift(...failed);
  return { completed: jobs.length === 0, retryAfterMs, progress };
}
