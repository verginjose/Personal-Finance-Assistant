import { api, Auth, toast, readLocalFirst } from '../utils/api.js';
import { icon } from '../utils/icons.js';
import {
  esc, pageHeader, emptyState, formatMoney, formatUpcoming, formatDate,
  confirmModal, openModal, modalActions, avatar, asDate, daysUntilDate,
} from '../utils/ui.js';
import { addPersonalTransaction } from './transactions.js';

const DAYS_PER_MONTH = 30;
const MONTHLY_CHARGES = { DAILY: DAYS_PER_MONTH, WEEKLY: 4.345, MONTHLY: 1, YEARLY: 1 / 12 };
const COST_LABELS = { next: 'Upcoming charge amounts', daily: 'Estimated daily cost', monthly: 'Estimated monthly cost' };
export async function renderSubscriptions(container) {
  let sortKey = 'next';
  const userId = Auth.getUserId();
  container.innerHTML = `
    ${pageHeader('Recurring bills', '')}
    <div class="subs-summary" id="subs-summary"></div>
    <div id="subs-grid"></div>
    <div id="subs-month"></div>`;

  let liveTimer = null;
  const onLive = ({ detail }) => {
    if (detail?.owner !== userId || !document.getElementById('subs-grid')) return;
    const entities = detail.entities;
    if (!detail.resync && entities && !['subscription', 'transaction'].some(name => entities.has(name))) return;
    clearTimeout(liveTimer);
    liveTimer = setTimeout(() => loadSubscriptions(userId, { quiet: true }), 150);
  };
  window.addEventListener('varavu-live-update', onLive);
  window.addEventListener('view-unmount', () => {
    clearTimeout(liveTimer);
    window.removeEventListener('varavu-live-update', onLive);
  }, { once: true });

  let requestSequence = 0;
  await loadSubscriptions(userId);

  async function loadSubscriptions(uid, { quiet = false } = {}) {
    const grid = document.getElementById('subs-grid');
    const summary = document.getElementById('subs-summary');
    const month = document.getElementById('subs-month');
    if (!grid) return;
    const request = ++requestSequence;
    const current = () => grid.isConnected && Auth.getUserId() === uid && request === requestSequence;
    if (!quiet) grid.innerHTML = '<div class="spinner-center"><span class="spinner"></span></div>';
    try {
      await readLocalFirst('/query/subscriptions', {
        userId: uid,
        tzOffsetMinutes: -new Date().getTimezoneOffset(),
      }, data => {
        if (!data?.length) {
          if (summary) summary.innerHTML = '';
          if (month) month.innerHTML = '';
          grid.innerHTML = emptyState('repeat', 'No recurring bills detected',
            'Mark a transaction as recurring to track its next charge here.',
            '<button type="button" class="btn btn-primary" id="subs-empty-add">Add recurring bill</button>');
          document.getElementById('subs-empty-add')?.addEventListener('click', () => {
            addPersonalTransaction(uid, () => loadSubscriptions(uid), { recurring: true, recurringPeriod: 'MONTHLY' });
          });
          return;
        }

        const currency = Auth.getDefaultCurrency();
        const monthlyTotal = data.reduce((sum, s) => sum + monthly(s), 0);
        const yearlyTotal = monthlyTotal * 12;

        if (summary) {
          summary.innerHTML = `
            <strong>${formatMoney(monthlyTotal, currency)}</strong>
            <span class="subs-summary-unit">a month · ${formatMoney(yearlyTotal, currency)} a year · ${data.length} recurring charge${data.length === 1 ? '' : 's'}</span>`;
        }

        if (month) month.innerHTML = monthStrip(data, currency);

        // Count down from the date itself: the stored daysUntilCharge is only a
        // snapshot from the nightly job, and it drifts between runs.
        const upcoming = data
          .map(s => ({ sub: s, days: daysUntilDate(s.nextChargeDate) }))
          .filter(x => x.days != null && x.days >= 0 && x.days <= 7)
          .sort((a, b) => a.days - b.days);

        grid.innerHTML = `
          ${upcoming.length ? `
            <section class="upcoming-charges" aria-labelledby="subs-upcoming-title">
              <h2 id="subs-upcoming-title">Due this week</h2>
              <ul>${upcoming.map(({ sub }) => `<li>
                <time datetime="${esc(sub.nextChargeDate)}">${esc(formatDate(sub.nextChargeDate))}</time>
                <span>${esc(sub.name)}</span>
                <strong>${formatMoney(sub.amount, sub.currency || currency)}</strong>
              </li>`).join('')}</ul>
            </section>` : ''}
          <div class="subs-columns">
            <span class="card-subtitle" id="subs-sort-caption"></span>
            <div class="subs-sort" role="group" aria-label="Show recurring bill costs">
              <button type="button" class="sort-btn" data-sort="next">Next charge</button>
              <button type="button" class="sort-btn" data-sort="daily">Daily cost</button>
              <button type="button" class="sort-btn" data-sort="monthly">Monthly cost</button>
            </div>
          </div>
          <div class="subs-list"></div>`;

        const buttons = [...grid.querySelectorAll('[data-sort]')];
        const renderRows = () => {
          const sorted = sortSubs(data);
          grid.querySelector('#subs-sort-caption').textContent = COST_LABELS[sortKey];
          grid.querySelector('.subs-list').innerHTML = sorted.map(sub => subRow(sub, sortKey)).join('');
          buttons.forEach(btn => btn.setAttribute('aria-pressed', String(btn.dataset.sort === sortKey)));
          sorted.forEach(sub => wireRow(sub, uid));
        };
        buttons.forEach(btn => {
          btn.onclick = () => { sortKey = btn.dataset.sort; renderRows(); };
        });
        renderRows();
      }, { current });
    } catch (err) {
      if (!current()) return;
      grid.innerHTML = `<p class="form-error" role="alert">${esc(err.message || 'Could not load recurring bills.')}</p>
        <button type="button" class="btn btn-secondary">Retry</button>`;
      grid.querySelector('button').onclick = () => loadSubscriptions(uid);
    }
  }

  function sortSubs(list) {
    const sorted = [...list];
    if (sortKey !== 'next') sorted.sort((a, b) => monthly(b) - monthly(a));
    else {
      sorted.sort((a, b) => {
        const av = a.nextChargeDate ? new Date(a.nextChargeDate).getTime() : Infinity;
        const bv = b.nextChargeDate ? new Date(b.nextChargeDate).getTime() : Infinity;
        return av - bv;
      });
    }
    return sorted;
  }

  function wireRow(sub, uid) {
    document.getElementById(`sub-row-${sub.id}`)?.addEventListener('click', () => editSub(sub, uid));
    const menuBtn = document.getElementById(`sub-menu-btn-${sub.id}`);
    const menu = document.getElementById(`sub-menu-${sub.id}`);
    if (menuBtn && menu) {
      menuBtn.onclick = (e) => {
        e.stopPropagation();
        document.querySelectorAll('.sub-row-menu').forEach(m => { if (m !== menu) m.hidden = true; });
        menu.hidden = !menu.hidden;
      };
      document.getElementById(`sub-edit-${sub.id}`).onclick = (e) => {
        e.stopPropagation();
        menu.hidden = true;
        editSub(sub, uid);
      };
      document.getElementById(`sub-dismiss-${sub.id}`).onclick = (e) => {
        e.stopPropagation();
        menu.hidden = true;
        dismissSub(sub, uid);
      };
    }
  }

  async function dismissSub(sub, uid) {
    if (!(await confirmModal('Stop tracking', `${sub.name} stays in your Money log; it just stops appearing here.`, 'Stop tracking'))) return;
    try {
      await api.delete(`/command/subscriptions/${sub.id}/deactivate`, { userId: uid });
      toast('Marked as not a subscription', 'success');
      await loadSubscriptions(uid);
    } catch (err) { toast(err.message, 'error'); }
  }

  function editSub(sub, uid) {
    const periods = ['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'];
    const { overlay } = openModal('Edit recurring bill', `
      <form id="edit-sub-form">
        <div class="form-group">
          <label for="s-name">Name</label>
          <input id="s-name" type="text" class="form-input" name="name" value="${esc(sub.name)}" required>
        </div>
        <div class="form-group">
          <label for="s-amount">Amount</label>
          <input id="s-amount" type="number" step="0.01" class="form-input" name="amount" value="${sub.amount}" required>
        </div>
        <div class="form-group">
          <label for="s-period">Frequency</label>
          <select id="s-period" class="form-select" name="period" required>
            ${periods.map(p => `<option value="${p}" ${p === cadence(sub) ? 'selected' : ''}>${titleCase(p)}</option>`).join('')}
          </select>
        </div>
        <p class="meta" id="s-cost-preview" aria-live="polite"></p>
        ${modalActions('Cancel', 'Save changes')}
      </form>
    `, {
      onSubmit: async (form) => {
        const body = {
          name: form.elements.namedItem('name').value,
          amount: Number(form.elements.namedItem('amount').value),
          period: form.elements.namedItem('period').value,
        };
        await api.put(`/command/subscriptions/${sub.id}`, body, { params: { userId: uid } });
        toast('Saved', 'success');
        await loadSubscriptions(uid);
      }
    });
    const form = overlay.querySelector('form');
    const preview = overlay.querySelector('#s-cost-preview');
    const currency = sub.currency || Auth.getDefaultCurrency();
    const updatePreview = () => {
      const draft = {
        amount: form.elements.namedItem('amount').value,
        period: form.elements.namedItem('period').value,
      };
      preview.textContent = `Estimated ${formatMoney(daily(draft), currency)} per day · ${formatMoney(monthly(draft), currency)} per month`;
    };
    form.addEventListener('input', updatePreview);
    form.addEventListener('change', updatePreview);
    updatePreview();
  }
}

function cadence(sub) {
  return String(sub.period || 'MONTHLY').trim().toUpperCase();
}

function monthly(sub) {
  return Number(sub.amount || 0) * (MONTHLY_CHARGES[cadence(sub)] ?? 1);
}

function daily(sub) {
  return monthly(sub) / DAYS_PER_MONTH;
}

function titleCase(value) {
  return String(value || '').toLowerCase().replace(/\b\w/g, c => c.toUpperCase());
}

/** Show upcoming charges within the current calendar month. */
function monthStrip(data, currency) {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth();
  const days = new Date(year, month + 1, 0).getDate();
  const today = now.getDate();

  const byDay = new Map();
  data.forEach((sub) => {
    if (!sub.nextChargeDate) return;
    // Parse as a local date, exactly as the relative label does; `new Date('2026-11-04')`
    // would be UTC midnight and can land on the previous day west of Greenwich.
    const d = asDate(sub.nextChargeDate);
    if (!d) return;
    if (d.getFullYear() !== year || d.getMonth() !== month || d.getDate() < today) return;
    const period = cadence(sub);
    const step = period === 'DAILY' ? 1 : period === 'WEEKLY' ? 7 : days;
    for (let day = d.getDate(); day <= days; day += step) {
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push(sub);
    }
  });

  const cells = Array.from({ length: 31 }, (_, i) => {
    const day = i + 1;
    if (day > days) return '<span class="month-strip-day is-empty" aria-hidden="true"></span>';
    const charges = byDay.get(day) || [];
    const names = charges.map(s => `${s.name} ${formatMoney(Number(s.amount) || 0, s.currency || currency)}`).join(', ');
    const title = charges.length ? `${day}: ${names}` : `Day ${day}: no charge`;
    return `<span class="month-strip-day${charges.length ? ' has-charge' : ''}${day === today ? ' is-today' : ''}"
      title="${esc(title)}" aria-label="${esc(title)}">${day}</span>`;
  }).join('');

  const monthName = now.toLocaleDateString('en-IN', { month: 'long' });
  return `
    <div class="month-strip">
      <div class="month-strip-head">
        <span>Upcoming in ${esc(monthName)}</span>
        <span>${byDay.size ? `${byDay.size} charge day${byDay.size === 1 ? '' : 's'}` : 'No upcoming charges'}</span>
      </div>
      <div class="month-strip-days">${cells}</div>
    </div>`;
}

function subRow(sub, mode) {
  const cost = sub.currency || Auth.getDefaultCurrency();
  const period = cadence(sub);
  const amount = mode === 'monthly' ? monthly(sub) : mode === 'daily' ? daily(sub) : sub.amount;
  const unit = mode === 'monthly' ? 'per month' : mode === 'daily' ? 'per day' : 'per charge';
  const sameAsCharge = mode === 'next' || (mode === 'monthly' && period === 'MONTHLY') ||
    (mode === 'daily' && period === 'DAILY');
  return `
    <div class="subs-card-row" data-sub-id="${sub.id}">
      <button type="button" class="subs-card-open" id="sub-row-${sub.id}" aria-label="Edit ${esc(sub.name)}">
        ${avatar(sub.name, 32)}
        <span class="subs-card-main">
          <span class="subs-card-name">${esc(sub.name)}</span>
          <span class="subs-card-meta">${esc(titleCase(period))} · ${esc(formatUpcoming(sub.nextChargeDate, daysUntilDate(sub.nextChargeDate)))}</span>
        </span>
        <span class="subs-card-amount">
          <strong>${formatMoney(amount, cost)} <span class="subs-card-per">${unit}</span></strong>
          ${!sameAsCharge ? `<span>${formatMoney(sub.amount, cost)} per charge</span>` : ''}
        </span>
      </button>
      <span class="overflow-wrap">
        <button type="button" class="sub-row-menu-btn" id="sub-menu-btn-${sub.id}" aria-label="Actions for ${esc(sub.name)}" aria-haspopup="menu">${icon('more-vertical', 'sm')}</button>
        <div class="overflow-menu sub-row-menu" id="sub-menu-${sub.id}" role="menu" hidden>
          <button type="button" role="menuitem" id="sub-edit-${sub.id}">Edit</button>
          <button type="button" role="menuitem" id="sub-dismiss-${sub.id}">Not a subscription</button>
        </div>
      </span>
    </div>`;
}
