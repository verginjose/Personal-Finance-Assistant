import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderAnalytics } from '../../js/views/analytics.js';
import { renderTransactions } from '../../js/views/transactions.js';
import { Auth } from '../../js/utils/api.js';

function jsonResponse(data) {
  return { status: 200, ok: true, text: async () => JSON.stringify(data) };
}

function mockAnalyticsApis() {
  global.fetch.mockImplementation((url) => {
    const u = new URL(String(url));
    const path = u.pathname;
    if (path.endsWith('/query/analytics/category-pie-chart')) {
      const income = u.searchParams.get('transactionFilter') === 'INCOME';
      return Promise.resolve(jsonResponse({
        labels: income ? ['SALARY'] : ['FOOD_DELIVERY'],
        datasets: [{ data: income ? [50000] : [12000] }],
      }));
    }
    if (path.endsWith('/query/analytics/timeline-chart')) {
      return Promise.resolve(jsonResponse({
        labels: ['2026-10'],
        datasets: [{ label: 'Income', data: [50000] }, { label: 'Expense', data: [12000] }],
      }));
    }
    if (path.endsWith('/query/analytics/ai-insights')) {
      return Promise.resolve(jsonResponse({ summary: 'All good', insights: [] }));
    }
    return Promise.resolve(jsonResponse([]));
  });
}

describe('renderAnalytics', () => {
  let container;

  beforeEach(() => {
    Auth.save({ token: 't', refreshToken: 'r', userId: 'u1', email: 'a@b.com' });
    container = document.createElement('div');
    document.body.appendChild(container);
    // A regular function is constructible; the shared setup's arrow mock is not.
    global.Chart = vi.fn(function ChartMock() {
      return { destroy: vi.fn(), update: vi.fn() };
    });
    global.Chart.defaults = { color: '', borderColor: '', font: { family: '' } };
  });

  it('sends the browser timezone and the selected granularity with filters', async () => {
    mockAnalyticsApis();
    await renderAnalytics(container);
    // Let the initial (unfiltered) load finish before asserting on the next one.
    await vi.waitFor(() => {
      expect(container.querySelector('#a-kpis')?.textContent).toContain('All time');
    });

    const timeline = container.querySelector('#a-timeline');
    timeline.value = 'WEEKLY';
    timeline.dispatchEvent(new Event('change'));

    // One range control replaces the two date inputs; changes apply themselves.
    const range = container.querySelector('#a-range');
    range.value = '2026-11-01 to 2026-11-30';
    range.dispatchEvent(new Event('change'));

    global.fetch.mockClear();
    mockAnalyticsApis();

    await vi.waitFor(() => {
      const timelineCall = global.fetch.mock.calls
        .map(c => new URL(String(c[0])))
        .find(u => u.pathname.endsWith('/query/analytics/timeline-chart'));
      expect(timelineCall).toBeTruthy();
      expect(timelineCall.searchParams.get('timelineType')).toBe('WEEKLY');
      expect(timelineCall.searchParams.get('startDate')).toBe('2026-11-01T00:00:00');
      expect(timelineCall.searchParams.get('endDate')).toBe('2026-11-30T23:59:59.999');
      expect(timelineCall.searchParams.get('tzOffsetMinutes'))
        .toBe(String(-new Date().getTimezoneOffset()));
    });
  });

  it('renders readable category labels and range KPIs', async () => {
    mockAnalyticsApis();
    await renderAnalytics(container);

    await vi.waitFor(() => {
      // Categories are rendered as a readable bar list, not a doughnut.
      const labels = [...container.querySelectorAll('.barlist-label')].map(el => el.textContent);
      expect(labels).toContain('Food delivery');
      expect(labels).not.toContain('FOOD_DELIVERY');

      const kpis = container.querySelector('#a-kpis')?.textContent || '';
      expect(kpis).toContain('50,000');
      expect(kpis).toContain('12,000');
      expect(kpis).toContain('All time');
    });
  });

  it('carries a category, date range, currency, and reporting type into the ledger', async () => {
    mockAnalyticsApis();
    await renderAnalytics(container);
    const selector = container.querySelector('#a-currency');
    selector.value = 'USD';
    selector.dispatchEvent(new Event('change'));
    const range = container.querySelector('#a-range');
    range.value = '2026-11-01 to 2026-11-30';
    range.dispatchEvent(new Event('change'));

    const previousUrl = location.href;
    const previousNavigate = window.navigateTo;
    try {
      // Wait for the category row from the scoped result, rather than the
      // original all-time result rendered while the filter request is queued.
      await vi.waitFor(() => expect(container.querySelector('[data-category="FOOD_DELIVERY"]')
        ?.getAttribute('aria-label')).toContain('$'));
      window.navigateTo = vi.fn();
      container.querySelector('[data-category="FOOD_DELIVERY"]').click();
      const [view, { query }] = window.navigateTo.mock.calls[0];
      expect(view).toBe('transactions');
      history.replaceState(null, '', `/transactions${query}`);
      await renderTransactions(container);
      await vi.waitFor(() => {
        const request = global.fetch.mock.calls.map(([url]) => new URL(String(url)))
          .find(url => url.pathname.endsWith('/query/entries'));
        expect(Object.fromEntries(request.searchParams)).toMatchObject({
          category: 'FOOD_DELIVERY', type: 'EXPENSE', currency: 'USD',
          startDate: '2026-11-01', endDate: '2026-11-30', reportable: 'true',
        });
      });
      expect(container.querySelector('#t-filter-chips').textContent).toContain('Food delivery');
      expect(container.querySelector('#t-filter-chips').textContent).toContain('USD');
      container.querySelector('[data-clear-all]').click();
      expect(location.search).toBe('');
    } finally {
      history.replaceState(null, '', previousUrl);
      window.navigateTo = previousNavigate;
    }
  });
  it('starts with spending and income bars and uses a distinct dashed net line on request', async () => {
    mockAnalyticsApis();
    await renderAnalytics(container);
    await vi.waitFor(() => expect(Chart).toHaveBeenCalled());

    const datasets = () => Chart.mock.calls.at(-1)[1].data.datasets;
    expect(container.querySelector('#a-timeline').value).toBe('YEARLY');
    expect(datasets().map(d => d.label)).toEqual(['Income', 'Spending']);
    const toggle = container.querySelector('[data-series="net"]');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    toggle.click();

    const [, spending, net] = datasets();
    expect(net.data).toEqual([38000]);
    expect(net.borderDash).toEqual([7, 5]);
    expect(net.borderColor).not.toBe(spending.backgroundColor);
  });

  it('shows recoveries as negative category totals', async () => {
    mockAnalyticsApis();
    const fallback = global.fetch.getMockImplementation();
    global.fetch.mockImplementation(url => {
      const u = new URL(String(url));
      if (u.pathname.endsWith('/query/analytics/category-pie-chart') && u.searchParams.get('transactionFilter') === 'EXPENSE') {
        return Promise.resolve(jsonResponse({ labels: ['GROCERIES'], datasets: [{ data: [-50] }] }));
      }
      return fallback(url);
    });
    await renderAnalytics(container);
    await vi.waitFor(() => {
      expect(container.querySelector('.barlist-row[data-category="GROCERIES"]')?.textContent).toContain('Recovered');
      expect(container.querySelector('.barlist-row[data-category="GROCERIES"]')?.textContent).toContain('−₹50');
    });
  });

  it('keeps OTHERS labeled "Others", shows decimals when fractional, and anchors bars to baseline', async () => {
    global.fetch.mockImplementation((url) => {
      const u = new URL(String(url));
      const path = u.pathname;
      if (path.endsWith('/query/analytics/category-pie-chart') && u.searchParams.get('transactionFilter') === 'EXPENSE') {
        return Promise.resolve(jsonResponse({
          labels: ['GROCERIES', 'OTHERS'],
          datasets: [{ data: [1500.5, 850] }],
        }));
      }
      if (path.endsWith('/query/analytics/timeline-chart')) {
        return Promise.resolve(jsonResponse({
          labels: ['2026'],
          datasets: [{ label: 'Income', data: [75000] }, { label: 'Expense', data: [2350.5] }],
        }));
      }
      return Promise.resolve(jsonResponse([]));
    });
    await renderAnalytics(container);
    await vi.waitFor(() => expect(Chart).toHaveBeenCalled());
    const othersRow = container.querySelector('.barlist-row[data-category="OTHERS"]');
    expect(othersRow?.querySelector('.barlist-label')?.textContent).toBe('Others');
    expect(container.querySelector('.barlist-row[data-category="GROCERIES"] .barlist-value')?.textContent).toBe('₹1,500.50');
    expect(othersRow?.querySelector('.barlist-value')?.textContent).toBe('₹850.00');
    const datasets = Chart.mock.calls.at(-1)[1].data.datasets;
    expect(datasets[0]).toMatchObject({ borderSkipped: 'bottom', minBarLength: 4, categoryPercentage: 0.35, barPercentage: 0.75 });
  });
});
