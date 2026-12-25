import { api, Auth, isNativeMobile, webOfflineUnlocked, mobileLedgerStatus } from './api.js';
import { ANALYTICS_PRESETS, analyticsPreset, PERIODS, periodRange, periodRangeDateTime, previousRange } from './totals.js';

const REFRESH_INTERVAL = 15 * 60_000;
const RETRY_INTERVAL = 60_000;
const PAGE_SIZE = 8;
const MAX_REQUESTS = 300;
let activeDownload;
let cycle;
let lastAttempt;
let retryTimer;

const canDownload = (owner, native) => !!owner && Auth.getUserId() === owner
  && (native || webOfflineUnlocked()) && navigator.onLine !== false
  && document.visibilityState !== 'hidden';

export function downloadOfflineData({ force = false } = {}) {
  const owner = Auth.getUserId();
  const native = isNativeMobile();
  clearTimeout(retryTimer);
  if (!canDownload(owner, native)) {
    if (cycle?.owner !== owner) cycle = null;
    return;
  }
  if (activeDownload) return activeDownload.promise;
  if (!force && lastAttempt?.owner === owner && Date.now() < lastAttempt.retryAt) {
    if (cycle?.owner === owner) {
      retryTimer = setTimeout(downloadOfflineData, lastAttempt.retryAt - Date.now());
    }
    return;
  }

  const download = { owner };
  activeDownload = download;
  download.promise = (async () => {
    let completed = false;
    let delay = RETRY_INTERVAL;
    try {
      if (cycle?.owner !== owner) cycle = await createCycle(owner, native);
      const current = cycle;
      if (canDownload(owner, native)) {
        const result = await sync(current, native);
        completed = result.completed;
        if (result.progress && Auth.getUserId() === owner) {
          window.dispatchEvent(new CustomEvent('offline-download-progress', { detail: { owner } }));
        }
        delay = Math.max(delay, result.retryAfterMs);
      }
    } finally {
      if (activeDownload === download) activeDownload = null;
      if (Auth.getUserId() !== owner) {
        cycle = null;
        downloadOfflineData({ force: true });
        return;
      }
      if (completed) cycle = null;
      lastAttempt = { owner, retryAt: Date.now() + (completed ? REFRESH_INTERVAL : delay) };
      if (!completed && canDownload(owner, native)) {
        retryTimer = setTimeout(downloadOfflineData, delay);
      }
    }
  })().catch(() => {});
  return download.promise;
}

async function createCycle(userId, native) {
  const jobs = [];
  const tzOffsetMinutes = -new Date().getTimezoneOffset();
  const currency = Auth.getDefaultCurrency();

  const enqueue = (path, params = {}, onSuccess, priority = 1) => {
    const job = { priority, run: async () => {
      const result = await api.get(path, { userId, ...params }, { cacheFallback: false });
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
  const ledger = await mobileLedgerStatus().catch(() => null);
  const hasLedger = native ? !!ledger?.lastSync : !!ledger?.complete;
  if (!hasLedger) {
    for (const preset of ANALYTICS_PRESETS) {
      const { range, timelineType } = analyticsPreset(preset);
      const params = { timelineType, currency, tzOffsetMinutes,
        ...(range.startDate ? { startDate: range.startDate + 'T00:00:00' } : {}),
        ...(range.endDate ? { endDate: range.endDate + 'T23:59:59.999' } : {}),
      };
      enqueue('/query/summary', { ...range, currency, tzOffsetMinutes });
      enqueue('/query/analytics/timeline-chart', params);
      for (const transactionFilter of ['EXPENSE', 'INCOME']) {
        enqueue('/query/analytics/category-pie-chart', { ...params, transactionFilter });
      }
    }
    enqueue('/query/analytics/timeline-chart', {
      ...periodRangeDateTime('quarter'), timelineType: 'WEEKLY', currency, tzOffsetMinutes,
    });
    for (const id of ['quarter', 'halfyear']) {
      enqueue('/query/analytics/comprehensive', {
        ...periodRangeDateTime(id), timelineType: 'MONTHLY', currency, tzOffsetMinutes,
      });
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
      });
    }
  }

  return { owner: userId, jobs };
}

async function sync({ owner, jobs }, native) {
  let remaining = MAX_REQUESTS;
  let interrupted = false;
  let retryAfterMs = 0;
  const failed = [];
  let progress = false;
  async function work() {
    while (jobs.length && canDownload(owner, native) && !interrupted && remaining > 0) {
      const job = jobs.shift();
      remaining--;
      try {
        await job.run();
        progress = true;
      } catch (error) {
        // Keep unfinished work, rather than starting from page zero on every
        // reconnect or request budget. Permanent denials are not retried.
        if (error.transient || error.status === 401 || !canDownload(owner, native)) {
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
