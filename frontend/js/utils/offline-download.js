import { api, Auth, isNativeMobile, webOfflineUnlocked, mobileLedgerStatus } from './api.js';
import { ANALYTICS_PRESETS, analyticsPreset, PERIODS, periodRange, periodRangeDateTime, previousRange } from './totals.js';

const REFRESH_INTERVAL = 15 * 60_000;
const RETRY_INTERVAL = 60_000;
const PAGE_SIZE = 8;
const MAX_REQUESTS = 300;
let activeDownload;
let lastAttempt;

export function downloadOfflineData({ force = false } = {}) {
  const owner = Auth.getUserId();
  const native = isNativeMobile();
  if ((!native && !webOfflineUnlocked()) || !owner || navigator.onLine === false || document.visibilityState === 'hidden') return;
  if (activeDownload?.owner === owner) return;
  if (!force && lastAttempt?.owner === owner && Date.now() < lastAttempt.retryAt) return;

  const download = { owner };
  activeDownload = download;
  sync(owner, native).then(completed => {
    if (activeDownload !== download) return;
    lastAttempt = { owner, retryAt: Date.now() + (completed ? REFRESH_INTERVAL : RETRY_INTERVAL) };
    activeDownload = null;
  });
}

async function sync(userId, native) {
  const jobs = [];
  let remaining = MAX_REQUESTS;
  let interrupted = false;
  const tzOffsetMinutes = -new Date().getTimezoneOffset();
  const currency = Auth.getDefaultCurrency();
  const shouldContinue = () => Auth.getUserId() === userId
    && (native || webOfflineUnlocked()) && navigator.onLine !== false && document.visibilityState !== 'hidden' && !interrupted && remaining > 0;

  const enqueue = (path, params = {}, onSuccess) => {
    jobs.push(async () => {
      const result = await api.get(path, { userId, ...params }, { cacheFallback: false });
      if (onSuccess) onSuccess(result);
    });
  };
  const paged = (path, page = 0) => enqueue(path, { page, size: PAGE_SIZE }, result => {
    if (page + 1 < result?.totalPages) paged(path, page + 1);
  });

  enqueue('/auth/me');
  enqueue('/query/summary', { ...periodRange('month'), tzOffsetMinutes });
  enqueue('/query/groups', {}, groups => {
    const active = groups.filter(group => group.currentUserStatus === 'ACCEPTED');
    const visible = active.filter(group => !group.isArchived);
    for (let index = 0; index < visible.length; index += 20) {
      const groupIds = visible.slice(index, index + 20).map(group => group.id).join(',');
      enqueue('/query/groups/members', { groupIds });
    }
    for (const group of active) {
      const path = `/query/groups/${group.id}`;
      for (const child of ['', '/members', '/balances']) enqueue(path + child);
      enqueue(path + '/spending', { tzOffsetMinutes });
      paged(path + '/expenses');
      paged(path + '/activity');
    }
  });
  enqueue('/query/groups/shared-people');
  enqueue('/command/notifications', { page: 0, size: 25 });
  enqueue('/query/subscriptions', { tzOffsetMinutes });
  enqueue('/query/budgets');
  enqueue('/query/analytics/budgets/trends');
  enqueue('/query/goals', {}, goals => {
    for (const goal of goals) {
      if (!goal.completed && goal.deadline) enqueue(`/query/analytics/goals/${goal.id}/forecast`);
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

  async function work() {
    while (jobs.length && shouldContinue()) {
      const job = jobs.shift();
      remaining--;
      try {
        await job();
      } catch (error) {
        // Keep the normal views responsive through an outage.
        if (error.transient || error.status === 401) interrupted = true;
      }
    }
  }

  await Promise.all([work(), work()]);
  return !interrupted && jobs.length === 0;
}
