import { describe, it, expect, beforeEach, vi } from 'vitest';
import { openDashboardTransaction, renderDashboard } from '../../js/views/dashboard.js';
import { Auth } from '../../js/utils/api.js';

function jsonResponse(data) {
  return {
    status: 200,
    ok: true,
    text: async () => JSON.stringify(data),
  };
}

function mockDashboardApis({ aiDelay = 0 } = {}) {
  global.fetch.mockImplementation((url) => {
    const u = String(url);
    if (u.includes('/query/analytics/ai-insights')) {
      const data = { summary: 'All good', insights: [{ title: 'Tip', message: 'Save more', type: 'INFO' }] };
      if (aiDelay) {
        return new Promise((resolve) => setTimeout(() => resolve(jsonResponse(data)), aiDelay));
      }
      return Promise.resolve(jsonResponse(data));
    }
    if (u.includes('/query/analytics/category-pie-chart')) {
      return Promise.resolve(jsonResponse({ labels: ['Food'], datasets: [{ data: [100] }] }));
    }
    if (u.includes('/query/analytics/timeline-chart')) {
      return Promise.resolve(jsonResponse({ labels: ['Jan'], datasets: [{ label: 'Income', data: [1000] }] }));
    }
    if (u.includes('/query/summary')) {
      return Promise.resolve(jsonResponse({ totalIncome: 50000, totalExpense: 30000, netBalance: 20000, totalCount: 12 }));
    }
    // budgets, goals and anything else
    return Promise.resolve(jsonResponse([]));
  });
}

describe('renderDashboard', () => {
  let container;

  beforeEach(() => {
    Auth.save({ token: 't', refreshToken: 'r', userId: 'u1', email: 'a@b.com' });
    container = document.createElement('div');
    document.body.appendChild(container);
    global.fetch.mockReset();
  });

  it('renders page structure with KPI and recent-activity containers', async () => {
    mockDashboardApis();
    await renderDashboard(container);

    const month = new Intl.DateTimeFormat('en-US', { month: 'long', year: 'numeric' }).format(new Date());
    expect(container.querySelector('h1')?.textContent).toBe('Home');
    expect(container.querySelector('#d-period-label')?.textContent).toBe(month);
    expect(container.querySelector('#d-ai-insights-list')).toBeTruthy();
    expect(container.querySelector('#d-kpis')).toBeTruthy();
    expect(container.querySelector('#d-recent')).toBeTruthy();
  });

  it('renders the money overview', async () => {
    mockDashboardApis();
    await renderDashboard(container);

    await vi.waitFor(() => {
      expect(container.querySelector('#d-net')?.textContent).toBe('₹20,000.00');
    });
    // The dashboard now surfaces totals; Analytics keeps the breakdowns.
    const kpis = container.querySelector('#d-kpis')?.textContent || '';
    expect(kpis).toContain('₹20,000'); // net balance
    expect(kpis).toContain('₹50,000'); // income
    expect(kpis).toContain('₹30,000'); // expenses
  });

  it('shows at most three recent transactions', async () => {
    const entries = Array.from({ length: 5 }, (_, i) => ({
      id: i + 1, name: `Merchant ${i + 1}`, amount: 100 + i, type: 'EXPENSE',
      expenseCategory: 'OTHERS', createdAt: '2026-11-05T04:00:00Z',
    }));
    global.fetch.mockImplementation((url) => {
      const u = String(url);
      if (u.includes('/query/entries')) {
        return Promise.resolve(jsonResponse({ content: entries, totalElements: 5 }));
      }
      return Promise.resolve(jsonResponse([]));
    });

    await renderDashboard(container);

    await vi.waitFor(() => {
      expect(container.querySelectorAll('#d-recent .ledger-row').length).toBe(3);
    });
  });

  it('uses the overview totals for spending notes on load and refresh', async () => {
    let income = 143000;
    global.fetch.mockImplementation(async url => {
      const { pathname } = new URL(url);
      if (pathname.endsWith('/query/summary')) {
        return jsonResponse({ totalIncome: income, totalExpense: 7813, netBalance: income - 7813 });
      }
      if (pathname.endsWith('/query/analytics/ai-insights')) {
        return jsonResponse({ insights: [
          { title: 'Spending exceeds income', message: 'Net spending exceeded income in INR for the selected dates.', type: 'WARNING' },
          { title: 'Budget nearing its limit', message: 'Food is at 80% of its budget.', type: 'WARNING' },
        ] });
      }
      return jsonResponse([]);
    });

    await renderDashboard(container);
    const notes = container.querySelector('#d-ai-insights-list');
    await vi.waitFor(() => expect(notes.textContent).toContain('94.5%'));
    expect(notes.textContent).not.toContain('Spending exceeds income');
    expect(notes.textContent).toContain('Budget nearing its limit');

    income = 2000;
    container.querySelector('#d-ai-refresh').click();
    await vi.waitFor(() => expect(notes.textContent).toContain('Spending exceeds income'));
    const spendingNote = [...notes.children].find(note => note.textContent.includes('Spending exceeds income'));
    expect(spendingNote.querySelector('button').dataset.navTo).toBe('analytics');
    const refreshed = global.fetch.mock.calls.map(([url]) => new URL(url))
      .find(url => url.pathname.endsWith('/query/analytics/ai-insights') && url.searchParams.get('refresh') === 'true');
    expect(refreshed.searchParams.get('tzOffsetMinutes')).toBe(String(-new Date().getTimezoneOffset()));
  });

  it('does not hold the page for slow AI insights', async () => {
    mockDashboardApis({ aiDelay: 250 });
    await renderDashboard(container);

    // The dashboard has already resolved while the notes request is still in
    // flight. The page is painted; the notes panel is hidden, never skeletoned.
    expect(container.querySelector('#d-kpis')).toBeTruthy();
    expect(container.querySelector('#d-notes')?.hidden).toBe(true);
    expect(container.querySelector('#d-ai-insights-list')?.textContent).toBe('');

    await vi.waitFor(() => {
      expect(container.querySelector('#d-ai-insights-list')?.textContent).toContain('Save more');
      expect(container.querySelector('#d-notes')?.hidden).toBe(false);
    });
  });
});

describe('dashboard transaction destination', () => {
  const userId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

  beforeEach(() => {
    Auth.save({ token: 't', refreshToken: 'r', userId, email: 'a@b.com' });
  });

  it('offers Retry and an explicit Personal option when groups cannot load', async () => {
    global.fetch.mockRejectedValue(new Error('Offline'));
    await openDashboardTransaction(vi.fn());
    // Never silently choose a destination.
    expect(document.querySelector('#txn-form')).toBeNull();
    const destination = document.querySelector('#transaction-destination');
    expect(destination).toBeTruthy();
    expect([...destination.options].map(o => o.textContent)).toEqual(['Personal entries']);
    expect(document.querySelector('#d-groups-error').hidden).toBe(false);
    expect(document.querySelector('#d-groups-status').textContent).toMatch(/Could not load shared groups/);

    global.fetch.mockImplementation(async () => jsonResponse([
      { id: 7, name: 'Trip', currentUserStatus: 'ACCEPTED' },
    ]));
    document.querySelector('#d-groups-retry').click();
    await vi.waitFor(() => expect([...destination.options].map(o => o.textContent)).toEqual(['Personal entries', 'Trip']));
    expect(document.querySelector('#d-groups-error').hidden).toBe(true);

    destination.form.requestSubmit();
    expect(document.querySelector('#txn-form')).toBeTruthy();
  });

  it('distinguishes an empty group list from a failed lookup', async () => {
    global.fetch.mockImplementation(async () => jsonResponse([
      { id: 8, name: 'Archived', isArchived: true, currentUserStatus: 'ACCEPTED' },
      { id: 9, name: 'Pending', currentUserStatus: 'PENDING' },
    ]));
    await openDashboardTransaction(vi.fn());
    expect(document.querySelector('#transaction-destination')).toBeTruthy();
    expect(document.querySelector('#d-groups-error').hidden).toBe(true);
    expect(document.querySelector('#d-groups-status').textContent).toMatch(/No shared groups yet/);
    document.querySelector('#transaction-destination').form.requestSubmit();
    expect(document.querySelector('#txn-form')).toBeTruthy();
  });

  it('includes "spent" in the monthly pace copy and hides it when spending is zero', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(2026, 11, 22, 12));
      const container = document.createElement('div');
      document.body.appendChild(container);
      let expense = 1234.56;
      global.fetch.mockImplementation(async url => {
        if (String(url).includes('/query/summary')) {
          return jsonResponse({ totalIncome: 0, totalExpense: expense, netBalance: -expense, totalCount: expense > 0 ? 1 : 0 });
        }
        return jsonResponse([]);
      });
      await renderDashboard(container);
      await vi.waitFor(() => {
        expect(container.querySelector('#d-pace')?.textContent).toMatch(/spent by the end of December\.$/);
      });

      expense = 0;
      container.innerHTML = '';
      await renderDashboard(container);
      await vi.waitFor(() => {
        expect(container.querySelector('#d-net')?.textContent).toBe('₹0.00');
      });
      expect(container.querySelector('#d-pace')?.textContent).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  it('triggers only one recent-entries fetch on mobile-ledger-change', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    global.fetch.mockImplementation(async url => {
      if (String(url).includes('/query/entries')) return jsonResponse({ content: [], totalPages: 1 });
      if (String(url).includes('/query/summary')) return jsonResponse({ totalIncome: 0, totalExpense: 0, netBalance: 0, totalCount: 0 });
      return jsonResponse([]);
    });
    await renderDashboard(container);
    await vi.waitFor(() => expect(global.fetch.mock.calls.some(([u]) => String(u).includes('/query/entries'))).toBe(true));
    global.fetch.mockClear();

    window.dispatchEvent(new CustomEvent('mobile-ledger-change', { detail: { entriesChanged: true } }));
    await vi.waitFor(() => expect(global.fetch.mock.calls.some(([u]) => String(u).includes('/query/entries'))).toBe(true));
    await new Promise(r => setTimeout(r, 20));
    const entryCalls = global.fetch.mock.calls.filter(([u]) => String(u).includes('/query/entries'));
    expect(entryCalls).toHaveLength(1);
  });

  it('uses the selected active group and submits through the shared expense form', async () => {
    global.fetch.mockImplementation(async url => {
      const path = new URL(url).pathname;
      if (path.endsWith('/groups')) return jsonResponse([
        { id: 7, name: 'Trip', currency: 'USD', currentUserStatus: 'ACCEPTED' },
        { id: 8, name: 'Archived', isArchived: true, currentUserStatus: 'ACCEPTED' },
        { id: 10, name: 'Household', currentUserStatus: 'ACCEPTED' },
        { id: 9, name: 'Pending', currentUserStatus: 'PENDING' },
      ]);
      if (path.endsWith('/members')) return jsonResponse([{ userId, name: 'Morgan', status: 'ACCEPTED' }]);
      return jsonResponse({});
    });
    const saved = vi.fn();

    await openDashboardTransaction(saved);
    const destination = document.querySelector('#transaction-destination');
    expect([...destination.options].map(option => option.textContent)).toEqual(['Personal entries', 'Trip', 'Household']);
    const search = destination.form.querySelector('[aria-label="Search groups"]');
    search.value = 'tri';
    search.dispatchEvent(new Event('input'));
    expect([...destination.options].map(option => option.textContent)).toEqual(['Personal entries', 'Trip']);
    destination.value = '7';
    destination.form.requestSubmit();

    await vi.waitFor(() => expect(document.querySelector('#ae-currency')?.value).toBe('USD'));
    expect(document.querySelector('.modal-lead')?.textContent).toContain('Trip');
    document.querySelector('#ae-desc').value = 'Dinner';
    document.querySelector('#ae-amt').value = '24';
    document.querySelector('#ae-form').requestSubmit();

    await vi.waitFor(() => expect(saved).toHaveBeenCalledOnce());
    const [url, options] = global.fetch.mock.calls.find(([url]) => url.endsWith('/groups/7/expenses'));
    expect(url).toContain('/command/groups/7/expenses');
    expect(options.method).toBe('POST');
    expect(JSON.parse(options.body)).toMatchObject({
      description: 'Dinner', amount: 24, currency: 'USD', paidBy: userId, splitType: 'EQUAL',
    });
  });
});
