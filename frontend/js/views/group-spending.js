import { api } from '../utils/api.js';
import { icon } from '../utils/icons.js';
import { esc, escAttr, formatMoney } from '../utils/ui.js';

const monthName = new Intl.DateTimeFormat('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const shortMonthName = new Intl.DateTimeFormat('en-IN', { month: 'short', year: '2-digit', timeZone: 'UTC' });

function monthNumber(date) {
  const [year, month] = date.slice(0, 7).split('-').map(Number);
  return year * 12 + month - 1;
}

function monthLabel(month, formatter = monthName) {
  const date = new Date(0);
  date.setUTCFullYear(Math.floor(month / 12), month % 12, 1);
  return formatter.format(date);
}

function renderSpending(container, rows, group, groupCurrency, selection) {
  const title = '<h2>Monthly group spending</h2>';
  if (!rows.length) {
    container.innerHTML = `${title}<p class="meta">No group expenses to chart yet.</p>`;
    return;
  }

  const currencies = [...new Set(rows.map(row => row.currency))].sort();
  const today = new Date();
  const currentMonth = today.getFullYear() * 12 + today.getMonth();
  const expenseMonths = rows.map(row => monthNumber(row.month));
  const createdMonth = monthNumber(group.createdAt || '');
  const firstMonth = Math.min(currentMonth, ...expenseMonths, Number.isFinite(createdMonth) ? createdMonth : currentMonth);
  const lastMonth = Math.max(currentMonth, ...expenseMonths);
  const monthOptions = Array.from({ length: lastMonth - firstMonth + 1 }, (_, index) => {
    const month = lastMonth - index;
    return `<option value="${month}">${monthLabel(month)}</option>`;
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
        <select class="form-select" aria-label="Spending month">${monthOptions}</select>
        <button type="button" class="btn btn-ghost" data-period="next" aria-label="Next month">${icon('chevron-right', 'md')}</button>
      </div>
    </div>
    <div class="group-spending-chart" role="group" aria-label="Three-month spending comparison"></div>
    <dl class="group-spending-totals" aria-live="polite" aria-atomic="true"></dl>`;

  const currencyPicker = container.querySelector('[aria-label="Spending currency"]');
  const picker = container.querySelector('[aria-label="Spending month"]');
  const allTime = container.querySelector('[data-period="all"]');
  const previous = container.querySelector('[data-period="previous"]');
  const next = container.querySelector('[data-period="next"]');
  const chart = container.querySelector('.group-spending-chart');
  const totals = container.querySelector('.group-spending-totals');

  let months;
  const empty = { total: 0, share: 0 };
  const getSpending = month => months.get(month) || empty;

  function update() {
    const period = selection.period;
    const anchor = period === 'all' ? lastMonth : period;
    const visibleMonths = [anchor - 2, anchor - 1, anchor];
    const scale = (Math.max(...visibleMonths.map(month => getSpending(month).total)) || 1) * 1.1;
    const money = amount => formatMoney(amount, selection.currency);
    picker.value = anchor;
    allTime.setAttribute('aria-pressed', String(period === 'all'));
    previous.disabled = anchor <= firstMonth;
    next.disabled = anchor >= lastMonth;

    chart.innerHTML = visibleMonths.map(month => {
      const { total, share } = getSpending(month);
      const label = `${monthLabel(month)}, total spent ${money(total)}, your share ${money(share)}`;
      const barHeight = total / scale * 100;
      const shareHeight = total > 0 ? Math.min(share / total, 1) * 100 : 0;
      return `
        <button type="button" class="group-spending-column" data-month="${month}"
          aria-pressed="${month === period}" aria-label="${escAttr(label)}" title="${escAttr(label)}"
          ${month < firstMonth ? 'aria-disabled="true"' : ''}>
          <span class="group-spending-plot" aria-hidden="true">
            <span class="group-spending-bar" style="height:${barHeight}%">
              <span class="group-spending-share" style="height:${shareHeight}%"></span>
            </span>
          </span>
          <span class="group-spending-month" aria-hidden="true">${monthLabel(month, shortMonthName)}</span>
        </button>`;
    }).join('');

    const { total, share } = period === 'all'
      ? [...months.values()].reduce((sum, month) => ({
          total: sum.total + month.total,
          share: sum.share + month.share,
        }), empty)
      : getSpending(period);
    totals.innerHTML = `
      <div><dt>Total spent</dt><dd>${money(total)}</dd></div>
      <div><dt>Your share</dt><dd>${money(share)}</dd></div>`;
  }

  function chooseCurrency() {
    months = new Map(rows.filter(row => row.currency === selection.currency).map(row => [
      monthNumber(row.month), { total: Number(row.totalSpent), share: Number(row.myShare) },
    ]));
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
  allTime.onclick = () => choosePeriod('all');
  previous.onclick = () => choosePeriod(Number(picker.value) - 1);
  next.onclick = () => choosePeriod(Number(picker.value) + 1);
  picker.onchange = () => choosePeriod(Number(picker.value));
  chart.onclick = event => {
    const column = event.target.closest('[data-month]');
    if (!column || column.hasAttribute('aria-disabled')) return;
    choosePeriod(Number(column.dataset.month));
    chart.querySelector(`[data-month="${column.dataset.month}"]`).focus();
  };
  chooseCurrency();
}

export function groupSpending(container, group, currency, selection) {
  let requested = false;
  container.className = 'group-spending';

  async function load() {
    if (requested) return;
    requested = true;
    container.innerHTML = '<p class="meta" role="status">Loading group spending…</p>';
    try {
      const rows = await api.get(`/upsert/groups/${group.id}/spending`);
      if (container.isConnected) renderSpending(container, rows, group, currency, selection);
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
