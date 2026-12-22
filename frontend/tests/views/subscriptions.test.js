import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderSubscriptions } from '../../js/views/subscriptions.js';
import { Auth } from '../../js/utils/api.js';

function jsonResponse(data) {
  return { status: 200, ok: true, text: async () => JSON.stringify(data) };
}

function isoDay(offsetDays) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function sub(overrides) {
  return {
    id: 1, name: 'Amul milk delivery', amount: 55.96, currency: 'INR',
    period: 'DAILY', nextChargeDate: isoDay(1), daysUntilCharge: 1, active: true,
    ...overrides,
  };
}

async function render(subs) {
  global.fetch.mockImplementation(() => Promise.resolve(jsonResponse(subs)));
  const container = document.createElement('div');
  document.body.appendChild(container);
  await renderSubscriptions(container);
  return container;
}

describe('renderSubscriptions — countdowns', () => {
  beforeEach(() => {
    Auth.save({ token: 't', refreshToken: 'r', userId: 'u1', email: 'a@b.com' });
    document.body.innerHTML = '';
    global.fetch.mockReset();
  });

  it('shows the actual charge, not the monthly projection', async () => {
    const container = await render([sub({ amount: 64, nextChargeDate: isoDay(1) })]);

    const amount = container.querySelector('.subs-card-amount')?.textContent || '';
    expect(amount).toContain('64.00 per charge');
    expect(amount).not.toContain('1,920.00'); // the daily × 30 projection stays in the headline
  });

  it('labels a future charge from its date', async () => {
    const container = await render([sub({ nextChargeDate: isoDay(5), daysUntilCharge: 5 })]);

    expect(container.querySelector('.subs-card-meta')?.textContent).toContain('in 5 days');
  });

  it('never calls a past date "tomorrow" because the stored countdown says 1', async () => {
    // A row frozen by the nightly job: the date moved on, the snapshot did not.
    const container = await render([sub({ nextChargeDate: isoDay(-1), daysUntilCharge: 1 })]);

    const meta = container.querySelector('.subs-card-meta')?.textContent || '';
    expect(meta).toContain('overdue');
    expect(meta).not.toContain('tomorrow');
  });

  it('excludes past charges from the "Due this week" strip', async () => {
    const container = await render([sub({ nextChargeDate: isoDay(-2), daysUntilCharge: 1 })]);

    expect(container.querySelector('.upcoming-strip')).toBeNull();
  });

  it('switches between per-charge and monthly amounts without fetching again', async () => {
    const container = await render([sub({ amount: 64, nextChargeDate: isoDay(1) })]);
    container.querySelector('[data-sort="monthly"]').click();
    const amount = container.querySelector('.subs-card-amount').textContent;
    expect(amount).toContain('1,920.00 per month');
    expect(amount).toContain('64.00 per charge');
    expect(container.querySelector('[data-sort="monthly"]').getAttribute('aria-pressed')).toBe('true');
    expect(global.fetch).toHaveBeenCalledTimes(1);
    container.querySelector('[data-sort="next"]').click();
    expect(container.querySelector('.subs-card-amount').textContent).not.toContain('per month');
  });

  it('distinguishes daily and monthly estimates for equal charge amounts', async () => {
    const container = await render([
      sub({ amount: 60 }),
      sub({ id: 2, amount: 60, period: 'monthly' }),
    ]);
    const amount = id => container.querySelector(`#sub-row-${id} .subs-card-amount`).textContent;
    container.querySelector('[data-sort="daily"]').click();
    expect(amount(1)).toContain('₹60.00 per day');
    expect(amount(2)).toContain('₹2.00 per day');
    container.querySelector('[data-sort="monthly"]').click();
    expect(amount(1)).toContain('₹1,800.00 per month');
    expect(amount(2)).toContain('₹60.00 per month');
  });

  it('previews and saves a changed subscription frequency', async () => {
    await render([sub({ amount: 60 })]);
    document.querySelector('#sub-row-1').click();
    const form = document.querySelector('#edit-sub-form');
    const period = form.elements.namedItem('period');
    period.value = 'MONTHLY';
    period.dispatchEvent(new Event('change', { bubbles: true }));
    expect(form.querySelector('#s-cost-preview').textContent).toContain('₹2.00 per day · ₹60.00 per month');
    form.requestSubmit();
    await vi.waitFor(() => {
      const save = global.fetch.mock.calls.find(([, options]) => options.method === 'PUT');
      expect(JSON.parse(save[1].body)).toEqual({ name: 'Amul milk delivery', amount: 60, period: 'MONTHLY' });
    });
  });

  it('marks each upcoming daily and weekly occurrence in the current month', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(2026, 11, 3, 12));
      const container = await render([
        sub({ nextChargeDate: '2026-12-04' }),
        sub({ id: 2, name: 'Vegetables', period: 'WEEKLY', nextChargeDate: '2026-12-08' }),
      ]);
      const days = [...container.querySelectorAll('.month-strip-day')];
      expect(days[2].classList.contains('has-charge')).toBe(false);
      expect(days[3].classList.contains('has-charge')).toBe(true);
      expect(days[14].getAttribute('aria-label')).toContain('Vegetables');
      expect(days[30].classList.contains('has-charge')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('asks for the countdown in the browser timezone', async () => {
    await render([sub()]);

    const url = String(global.fetch.mock.calls[0][0]);
    expect(url).toContain(`tzOffsetMinutes=${-new Date().getTimezoneOffset()}`);
  });

  it('offers an Add recurring bill action in the empty state', async () => {
    const container = await render([]);
    const btn = container.querySelector('#subs-empty-add');
    expect(btn?.textContent).toContain('Add recurring bill');
    btn.click();
    await vi.waitFor(() => expect(document.querySelector('#txn-form')).toBeTruthy());
    expect(document.querySelector('#m-recurring').checked).toBe(true);
  });
});
