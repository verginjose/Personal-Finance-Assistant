import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderDashboard } from '../../js/views/dashboard.js';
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
    if (u.includes('/analytics/ai-insights')) {
      const data = { summary: 'All good', insights: [{ title: 'Tip', message: 'Save more', type: 'INFO' }] };
      if (aiDelay) {
        return new Promise((resolve) => setTimeout(() => resolve(jsonResponse(data)), aiDelay));
      }
      return Promise.resolve(jsonResponse(data));
    }
    if (u.includes('/analytics/category-pie-chart')) {
      return Promise.resolve(jsonResponse({ labels: ['Food'], datasets: [{ data: [100] }] }));
    }
    if (u.includes('/analytics/timeline-chart')) {
      return Promise.resolve(jsonResponse({ labels: ['Jan'], datasets: [{ label: 'Income', data: [1000] }] }));
    }
    if (u.includes('/upsert/summary')) {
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
    expect(container.querySelector('h1')?.textContent).toBe('Overview');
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
      if (u.includes('/upsert/entries')) {
        return Promise.resolve(jsonResponse({ content: entries, totalElements: 5 }));
      }
      return Promise.resolve(jsonResponse([]));
    });

    await renderDashboard(container);

    await vi.waitFor(() => {
      expect(container.querySelectorAll('#d-recent .ledger-row').length).toBe(3);
    });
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
