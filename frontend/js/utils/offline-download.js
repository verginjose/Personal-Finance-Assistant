import { api, Auth, isNativeMobile, webOfflineUnlocked } from './api.js';
import { PERIODS, periodRange, periodRangeDateTime, previousRange } from './totals.js';

const REFRESH_INTERVAL = 15 * 60_000;
const RETRY_INTERVAL = 60_000;
const PAGE_SIZE = 8;
const MAX_REQUESTS = 250;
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

  if (native) enqueue('/upsert/summary', { ...periodRange('month'), tzOffsetMinutes });
  enqueue('/upsert/groups', {}, groups => {
    const active = groups.filter(group => group.currentUserStatus === 'ACCEPTED');
    const visible = active.filter(group => !group.isArchived);
    for (let index = 0; index < visible.length; index += 20) {
      const groupIds = visible.slice(index, index + 20).map(group => group.id).join(',');
      enqueue('/upsert/groups/members', { groupIds });
    }
    for (const group of active) {
      const path = `/upsert/groups/${group.id}`;
      for (const child of ['', '/members', '/balances']) enqueue(path + child);
      if (native) enqueue(path + '/spending', { tzOffsetMinutes });
      paged(path + '/expenses');
      paged(path + '/activity');
    }
  });
  enqueue('/upsert/groups/shared-people');
  if (native) enqueue('/auth/me');
  enqueue('/upsert/notifications', { page: 0, size: 25 });
  enqueue('/upsert/subscriptions', { tzOffsetMinutes });
  enqueue('/upsert/budgets');
  enqueue('/upsert/goals', {}, goals => {
    for (const goal of goals) {
      if (!goal.completed && goal.deadline) enqueue(`/analytics/goals/${goal.id}/forecast`);
      paged(`/upsert/goals/${goal.id}/transactions`);
    }
  });
  const defaultAnalytics = { timelineType: 'YEARLY', currency: Auth.getDefaultCurrency(), tzOffsetMinutes };
  enqueue('/analytics/timeline-chart', defaultAnalytics);
  for (const transactionFilter of ['EXPENSE', 'INCOME']) {
    enqueue('/analytics/category-pie-chart', { ...defaultAnalytics, transactionFilter });
  }

  for (const { id } of PERIODS) {
    if (native && id !== 'month') enqueue('/upsert/summary', { ...periodRange(id), tzOffsetMinutes });
    const comparison = previousRange(id);
    if (native && comparison) enqueue('/upsert/summary', { ...comparison, tzOffsetMinutes });
    enqueue('/analytics/category-pie-chart', {
      ...periodRangeDateTime(id), timelineType: 'MONTHLY', tzOffsetMinutes, transactionFilter: 'EXPENSE',
    });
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
