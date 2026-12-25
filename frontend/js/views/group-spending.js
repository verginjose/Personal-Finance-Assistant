import { readLocalFirst, Auth, api } from '../utils/api.js';
import { icon } from '../utils/icons.js';
import { displayName, esc, formatMoney } from '../utils/ui.js';

const monthName = new Intl.DateTimeFormat('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const memberColors = ['--dot-5', '--dot-3', '--dot-4', '--dot-2', '--dot-6', '--dot-7', '--dot-8'];
const percent = new Intl.NumberFormat('en-IN', { style: 'percent', maximumFractionDigits: 1 });

function monthNumber(date) {
  const [year, month] = date.slice(0, 7).split('-').map(Number);
  return year * 12 + month - 1;
}

function monthLabel(month) {
  const date = new Date(0);
  date.setUTCFullYear(Math.floor(month / 12), month % 12, 1);
  return monthName.format(date);
}

function renderSpending(container, rows, group, groupCurrency, userId, selection) {
  const title = '<h2>Monthly group spending</h2>';
  if (!rows.length) {
    container.innerHTML = `${title}<p class="meta">No group expenses to chart yet.</p>`;
    return;
  }

  const currencies = [...new Set(rows.map(row => row.currency))].sort();
  const memberIds = [...new Set(rows.flatMap(row => (row.memberShares || []).map(member => member.userId)))].sort();
  const colors = new Map(memberIds.filter(id => id !== userId).map((id, index) => [
    id, `var(${memberColors[index % memberColors.length]})`,
  ]));
  const today = new Date();
  const currentMonth = today.getFullYear() * 12 + today.getMonth();
  const expenseMonths = rows.map(row => monthNumber(row.month));
  const createdMonth = monthNumber(group.createdAt || '');
  const firstMonth = Math.min(currentMonth, ...expenseMonths, Number.isFinite(createdMonth) ? createdMonth : currentMonth);
  const lastMonth = Math.max(currentMonth, ...expenseMonths);
  const monthOptions = Array.from({ length: lastMonth - firstMonth + 1 }, (_, index) => {
    const month = lastMonth - index;
    return `<button type="button" data-month="${month}">${monthLabel(month)}</button>`;
  }).join('');
  if (!currencies.includes(selection.currency)) {
    selection.currency = currencies.includes(groupCurrency) ? groupCurrency : currencies[0];
  }
  if (selection.period !== 'all') {
    selection.period = Math.min(lastMonth, Math.max(firstMonth, selection.period ?? currentMonth));
  }

  container.innerHTML = `
    <div class="group-spending-heading">
      ${title}
      ${currencies.length > 1 ? `
        <select class="form-select" aria-label="Spending currency">
          ${currencies.map(currency => `<option>${esc(currency)}</option>`).join('')}
        </select>` : ''}
    </div>
    <div class="group-spending-controls" role="group" aria-label="Spending period">
      <button type="button" class="btn btn-secondary" data-period="all" aria-pressed="false">All time</button>
      <div class="group-spending-month-controls">
        <button type="button" class="btn btn-ghost" data-period="previous" aria-label="Previous month">${icon('chevron-left', 'md')}</button>
        <details class="group-spending-month-picker">
          <summary class="group-spending-month-trigger">
            <span></span>${icon('chevron-down', 'sm')}
          </summary>
          <div class="group-spending-month-menu" role="group" aria-label="Spending month">
            ${monthOptions}
          </div>
        </details>
        <button type="button" class="btn btn-ghost" data-period="next" aria-label="Next month">${icon('chevron-right', 'md')}</button>
      </div>
    </div>
    <div class="group-spending-breakdown">
      <div class="group-spending-visual">
        <div class="group-spending-pie" aria-hidden="true"></div>
        <p class="meta" hidden>No expenses in this period.</p>
      </div>
      <dl class="group-spending-totals" aria-live="polite" aria-atomic="true"></dl>
    </div>`;

  const currencyPicker = container.querySelector('[aria-label="Spending currency"]');
  const picker = container.querySelector('.group-spending-month-picker');
  const trigger = picker.querySelector('summary');
  const menu = picker.querySelector('.group-spending-month-menu');
  const options = [...picker.querySelectorAll('[data-month]')];
  const allTime = container.querySelector('[data-period="all"]');
  const previous = container.querySelector('[data-period="previous"]');
  const next = container.querySelector('[data-period="next"]');
  const pie = container.querySelector('.group-spending-pie');
  const emptyMessage = container.querySelector('.group-spending-visual p');
  const totals = container.querySelector('.group-spending-totals');

  let currencyRows;

  function update() {
    const period = selection.period;
    const anchor = period === 'all' ? lastMonth : period;
    const money = amount => formatMoney(amount, selection.currency);
    const monthText = period === 'all' ? 'Choose month' : monthLabel(period);
    trigger.querySelector('span').textContent = monthText;
    trigger.setAttribute('aria-label', `Spending month, ${monthText}`);
    for (const option of options) {
      if (Number(option.dataset.month) === period) option.setAttribute('aria-current', 'date');
      else option.removeAttribute('aria-current');
    }
    allTime.setAttribute('aria-pressed', String(period === 'all'));
    previous.disabled = anchor <= firstMonth;
    next.disabled = anchor >= lastMonth;

    const periodRows = period === 'all' ? currencyRows : currencyRows.filter(row => monthNumber(row.month) === period);
    const sums = new Map();
    let total = 0;
    let ownShare = 0;
    for (const row of periodRows) {
      total += Number(row.totalSpent);
      ownShare += Number(row.myShare);
      for (const member of row.memberShares || []) {
        if (member.userId === userId) continue;
        const previous = sums.get(member.userId);
        sums.set(member.userId, {
          name: displayName(member.name, previous?.name || 'Group member'),
          amount: (previous?.amount || 0) + Number(member.amount),
          color: colors.get(member.userId),
        });
      }
    }

    const slices = [
      { name: 'Your share', amount: ownShare, color: 'var(--brand)' },
      ...[...sums.values()].sort((a, b) => b.amount - a.amount || a.name.localeCompare(b.name)),
    ];
    const assigned = slices.reduce((sum, slice) => sum + slice.amount, 0);
    const unassigned = total - assigned;
    if (unassigned >= 0.005) {
      slices.push({ name: 'Unassigned share', amount: unassigned, color: 'var(--text-2)' });
    }

    const hasSpending = total > 0;
    const chartTotal = Math.max(total, assigned);
    let angle = 0;
    const visibleSlices = slices.filter(slice => slice.amount > 0);
    const stops = visibleSlices.map((slice, index) => {
      const start = angle;
      angle = index === visibleSlices.length - 1 ? 360 : Math.min(360, start + slice.amount / chartTotal * 360);
      return `${slice.color} ${start}deg, ${slice.color} ${angle}deg`;
    });
    pie.hidden = !hasSpending;
    emptyMessage.hidden = hasSpending;
    pie.style.setProperty('--spending-slices', stops.join(', '));
    totals.innerHTML = `
      <div class="group-spending-total"><dt>Total spent</dt><dd>${money(total)}</dd></div>
      ${slices.map(slice => `
        <div class="group-spending-member" style="--slice-color:${slice.color}">
          <dt><span>${esc(slice.name)}${hasSpending ? ` · ${percent.format(slice.amount / chartTotal)}` : ''}</span></dt>
          <dd>${money(slice.amount)}</dd>
        </div>`).join('')}`;
  }

  function chooseCurrency() {
    currencyRows = rows.filter(row => row.currency === selection.currency);
    update();
  }

  function choosePeriod(period) {
    selection.period = period;
    update();
  }

  if (currencyPicker) {
    currencyPicker.value = selection.currency;
    currencyPicker.onchange = () => {
      selection.currency = currencyPicker.value;
      chooseCurrency();
    };
  }
  const monthAnchor = () => selection.period === 'all' ? lastMonth : selection.period;
  allTime.onclick = () => choosePeriod('all');
  previous.onclick = () => choosePeriod(monthAnchor() - 1);
  next.onclick = () => choosePeriod(monthAnchor() + 1);
  picker.onclick = event => {
    const option = event.target.closest('[data-month]');
    if (!option) return;
    choosePeriod(Number(option.dataset.month));
    trigger.focus();
    picker.open = false;
  };
  picker.ontoggle = () => {
    if (!picker.open) return;
    const rect = trigger.getBoundingClientRect();
    const nav = document.getElementById('bottom-nav')?.getBoundingClientRect();
    const bottom = nav?.height ? Math.min(nav.top, window.innerHeight) : window.innerHeight;
    const below = bottom - rect.bottom - 8;
    const above = rect.top - 8;
    const ideal = Math.min(menu.scrollHeight, 256);
    const opensAbove = below < ideal && above > below;
    picker.classList.toggle('opens-above', opensAbove);
    menu.style.maxHeight = `${Math.max(40, Math.min(256, opensAbove ? above : below))}px`;
  };
  picker.onfocusout = event => {
    if (!picker.contains(event.relatedTarget)) picker.open = false;
  };
  picker.onkeydown = event => {
    if (event.key === 'Escape' && picker.open) {
      event.preventDefault();
      trigger.focus();
      picker.open = false;
    }
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    const focused = options.indexOf(document.activeElement);
    const step = event.key === 'ArrowDown' ? 1 : -1;
    const selected = options.find(option => option.hasAttribute('aria-current'));
    const next = focused < 0 ? selected || (step > 0 ? options[0] : options.at(-1))
      : options[Math.min(options.length - 1, Math.max(0, focused + step))];
    picker.open = true;
    next.focus();
  };
  chooseCurrency();
}

export function groupSpending(container, group, currency, userId, selection, { cacheOnly = false } = {}) {
  let requested = false;
  container.className = 'group-spending';

  async function load() {
    if (requested) return;
    requested = true;
    container.innerHTML = '<p class="meta" role="status">Loading group spending…</p>';
    try {
      const path = `/query/groups/${group.id}/spending`;
      const params = { tzOffsetMinutes: -new Date().getTimezoneOffset() };
      const current = () => container.isConnected && Auth.getUserId() === userId;
      const render = rows => { if (current()) renderSpending(container, rows, group, currency, userId, selection); };
      if (cacheOnly) render(await api.get(path, params, { cacheOnly: true }));
      else await readLocalFirst(path, params, render, { current });
    } catch {
      if (!container.isConnected) return;
      container.innerHTML = `
        <p class="meta" role="status">Could not load group spending.</p>
        <button type="button" class="btn btn-secondary btn-sm">Retry</button>`;
      container.querySelector('button').onclick = load;
      requested = false;
    }
  }

  return load;
}
