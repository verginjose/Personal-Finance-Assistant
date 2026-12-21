import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderTransactions } from '../../js/views/transactions.js';
import { Auth } from '../../js/utils/api.js';

function mockFetchJson(data) {
  global.fetch.mockResolvedValueOnce({
    status: 200,
    ok: true,
    text: async () => JSON.stringify(data),
  });
}

describe('renderTransactions', () => {
  let container;

  beforeEach(() => {
    Auth.save({ token: 't', refreshToken: 'r', userId: 'u1', email: 'a@b.com' });
    container = document.createElement('div');
    document.body.appendChild(container);
    global.fetch.mockReset();
  });

  it('renders toolbar and table', async () => {
    mockFetchJson({ content: [], totalPages: 0 });
    await renderTransactions(container);

    expect(container.querySelector('#t-search')).toBeTruthy();
    expect(container.querySelector('#t-add')).toBeTruthy();
    expect(container.querySelector('#t-body')).toBeTruthy();
  });

  it('combines a searchable group filter with text search and clears the group chip', async () => {
    const empty = { content: [], totalPages: 0 };
    mockFetchJson(empty);
    await renderTransactions(container);
    mockFetchJson([
      { id: 7, name: 'Trip', currentUserStatus: 'ACCEPTED' },
      { id: 8, name: 'Household', currentUserStatus: 'ACCEPTED' },
      { id: 9, name: 'Pending', currentUserStatus: 'PENDING' },
    ]);
    container.querySelector('#t-filter-btn').click();
    const group = container.querySelector('#t-group');
    await vi.waitFor(() => expect(group.options).toHaveLength(3));
    const groupSearch = container.querySelector('[aria-label="Search groups"]');
    groupSearch.value = 'tri';
    groupSearch.dispatchEvent(new Event('input'));
    expect([...group.options].map(option => option.value)).toEqual(['', '7']);

    group.value = '7';
    container.querySelector('#t-search').value = 'dinner';
    container.querySelector('#t-type-filter').value = 'EXPENSE';
    mockFetchJson(empty);
    container.querySelector('#t-filter-apply').click();
    const request = new URL(global.fetch.mock.lastCall[0]);
    expect(request.pathname).toMatch(/query\/search$/);
    expect(Object.fromEntries(request.searchParams)).toMatchObject({
      groupId: '7', q: 'dinner', type: 'EXPENSE', page: '0',
    });

    mockFetchJson(empty);
    container.querySelector('[data-clear="group"]').click();
    expect(new URL(global.fetch.mock.lastCall[0]).searchParams.has('groupId')).toBe(false);
    expect(group.value).toBe('');
  });

  it('searches filter categories and preserves the all-categories option', async () => {
    const empty = { content: [], totalPages: 0 };
    mockFetchJson(empty);
    await renderTransactions(container);
    const search = container.querySelector('[aria-label="Search categories"]');
    const category = container.querySelector('#t-category');

    search.value = 'rapido';
    search.dispatchEvent(new Event('input'));
    expect([...category.options].map(option => option.value)).toEqual(['', 'BIKE_TAXI', 'CAB_AND_AUTO']);

    search.value = 'restaurant';
    search.dispatchEvent(new Event('input'));
    expect([...category.options].map(option => option.value)).toEqual(['', 'RESTAURANTS']);
    expect(category.querySelector('optgroup').label).toBe('Money out');
    category.value = 'RESTAURANTS';

    mockFetchJson(empty);
    container.querySelector('#t-filter-apply').click();
    expect(new URL(global.fetch.mock.lastCall[0]).searchParams.get('category')).toBe('RESTAURANTS');
    expect(container.querySelector('[data-clear="category"]')).toBeTruthy();

    mockFetchJson(empty);
    container.querySelector('#t-filter-reset').click();
    expect(category.value).toBe('');
    expect(new URL(global.fetch.mock.lastCall[0]).searchParams.has('category')).toBe(false);
  });

  it('displays transaction rows from API', async () => {
    mockFetchJson({
      content: [{
        id: 1,
        name: 'Groceries',
        type: 'EXPENSE',
        expenseCategory: 'FOOD_AND_DINING',
        amount: 450,
        currency: 'INR',
        createdAt: '2025-06-01T10:00:00Z',
        recurring: true,
        recurringPeriod: 'MONTHLY',
      }],
      totalPages: 1,
    });
    await renderTransactions(container);

    await vi.waitFor(() => {
      expect(container.querySelector('#t-body')?.textContent).toContain('Groceries');
    });
    // Type is carried by the sign on the amount, not a badge.
    expect(container.querySelector('.amount-cell')?.textContent).toContain('−₹450.00');
    // Recurrence is a quiet tag on the row.
    expect(container.querySelector('.txn-tag')?.textContent).toContain('Monthly');
    expect(container.querySelector('.txn-tag .icon-svg')).toBeTruthy();
  });

  it('opens add transaction modal', async () => {
    mockFetchJson({ content: [], totalPages: 0 });
    await renderTransactions(container);
    container.querySelector('#t-add').click();

    await vi.waitFor(() => {
      expect(document.querySelector('.modal-overlay')).toBeTruthy();
    });
    expect(document.querySelector('#txn-form')).toBeTruthy();
    expect(document.querySelector('#m-name')).toBeTruthy();

    const category = document.querySelector('#m-cat');
    category.value = 'BREAKFAST';
    category.dispatchEvent(new Event('change'));
    expect(document.querySelector('#m-category-items option[value="Idli"]')).toBeTruthy();
    category.value = 'BIKE_TAXI';
    category.dispatchEvent(new Event('change'));
    expect(document.querySelector('#m-category-items option[value="Rapido bike"]')).toBeTruthy();
    expect(document.querySelector('#m-category-items option[value="Idli"]')).toBeNull();
  });

  it('changes the category straight from the detail sheet', async () => {
    const txn = {
      id: 7,
      name: 'Groceries',
      type: 'EXPENSE',
      expenseCategory: 'FOOD_AND_DINING',
      amount: 450,
      currency: 'INR',
      createdAt: '2025-06-01T10:00:00Z',
    };
    mockFetchJson({ content: [txn], totalPages: 1 });
    await renderTransactions(container);
    await vi.waitFor(() => {
      expect(container.querySelector('tr[data-txn]')).toBeTruthy();
    });

    mockFetchJson(txn); // the detail sheet refetches the row
    container.querySelector('tr[data-txn] .txn-name').click();

    await vi.waitFor(() => {
      expect(document.querySelector('#m-detail-cat .cat-edit-btn')).toBeTruthy();
    });
    expect(container.querySelector('tr[data-txn]').textContent).not.toMatch(/\d{1,2}:\d{2}/);
    expect(document.querySelector('.amount-date').textContent).toMatch(/\d{1,2}:\d{2}/);
    const btn = document.querySelector('#m-detail-cat .cat-edit-btn');
    btn.click();

    // The chip becomes a select in place; the edit form is never opened.
    expect(document.querySelector('#m-detail-cat select')).toBeTruthy();
    expect(document.querySelector('#txn-form')).toBeFalsy();
  });
  it('offers investment treatment and custom subcategories', async () => {
    mockFetchJson({ content: [], totalPages: 0 });
    await renderTransactions(container);
    container.querySelector('#t-add').click();
    const kind = document.querySelector('#m-kind');
    kind.value = 'INVESTMENT';
    kind.dispatchEvent(new Event('change'));
    expect([...document.querySelector('#m-cat').options].map(o => o.value)).toContain('MUTUAL_FUNDS_SIP');
    expect(document.querySelector('#m-cat').textContent).not.toContain('Groceries');
    expect(document.querySelector('#m-kind-help').textContent).toContain('Excluded');
    expect(document.querySelector('#m-subcategory').maxLength).toBe(80);
  });

  it('links refunds to expenses and saves inherited category and original currency', async () => {
    mockFetchJson({ content: [], totalPages: 0 });
    await renderTransactions(container);
    await vi.waitFor(() => expect(container.querySelector('#t-body').textContent).toContain('No entries found'));
    container.querySelector('#t-add').click();
    mockFetchJson({ content: [{ id: 42, name: 'Weekly groceries', type: 'EXPENSE', category: 'GROCERIES', subcategory: 'Weekly shop', amount: 200, currency: 'USD', createdAt: '2026-11-01T09:00:00' }], totalPages: 1 });
    const kind = document.querySelector('#m-kind');
    kind.value = 'REFUND';
    kind.dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(document.querySelector('#m-original').options.length).toBe(2));
    const original = document.querySelector('#m-original');
    original.value = '42';
    original.dispatchEvent(new Event('change'));
    expect(document.querySelector('#m-type').value).toBe('INCOME');
    expect(document.querySelector('#m-cat').value).toBe('GROCERIES');
    expect(document.querySelector('#m-cat').disabled).toBe(true);
    expect(document.querySelector('#m-subcategory').value).toBe('Weekly shop');
    expect(document.querySelector('#m-currency').value).toBe('USD');
    document.querySelector('#m-name').value = 'Partial refund';
    document.querySelector('#m-amount').value = '50';
    mockFetchJson({ id: 43 });
    document.querySelector('#txn-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await vi.waitFor(() => {
      const call = global.fetch.mock.calls.find(([url, options]) => String(url).includes('/command/create') && options?.method === 'POST');
      expect(call).toBeTruthy();
      expect(JSON.parse(call[1].body)).toMatchObject({ transactionKind: 'REFUND', originalTransactionId: 42, category: 'GROCERIES', currency: 'USD', amount: 50, subcategory: 'Weekly shop', recurring: false });
    });
    mockFetchJson({ content: [], totalPages: 0 });
    await vi.waitFor(() => expect(document.querySelector('#txn-form')).toBeFalsy(), { timeout: 2000 });
  });

  it('loads the next page when the list scrolls to the sentinel', async () => {
    const pageOne = {
      content: [{ id: 1, name: 'One', amount: 10, type: 'EXPENSE', currency: 'INR', createdAt: '2026-12-04T10:00:00Z' }],
      totalPages: 2,
    };
    const pageTwo = {
      content: [{ id: 2, name: 'Two', amount: 20, type: 'EXPENSE', currency: 'INR', createdAt: '2026-12-04T09:00:00Z' }],
      totalPages: 2,
    };
    let observerCallback;
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) { observerCallback = callback; }
      observe() {}
      disconnect() {}
    });
    try {
      mockFetchJson(pageOne);
      await renderTransactions(container);
      await vi.waitFor(() => expect(container.querySelectorAll('#t-body tr[data-txn]')).toHaveLength(1));
      expect(container.querySelector('#t-pagination')).toBeNull();
      const firstRow = container.querySelector('#t-body tr[data-txn]');

      mockFetchJson(pageTwo);
      observerCallback([{ isIntersecting: true }]);
      await vi.waitFor(() => expect(container.querySelectorAll('#t-body tr[data-txn]')).toHaveLength(2));
      const names = [...container.querySelectorAll('#t-body tr[data-txn] .txn-name')].map(el => el.textContent);
      expect(names).toEqual(['One', 'Two']);
      expect(String(global.fetch.mock.calls.at(-1)[0])).toContain('page=1');
      // Appending preserves the rows already on screen and extends the same day
      // block instead of duplicating its header.
      expect(container.querySelector('#t-body tr[data-txn]')).toBe(firstRow);
      expect(container.querySelectorAll('#t-body .ledger-day-row')).toHaveLength(1);
      expect(container.querySelectorAll('#t-mobile .ledger-day')).toHaveLength(1);
      expect(container.querySelector('#t-sentinel').textContent).toContain('end');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('offers a Load more button when IntersectionObserver is unavailable', async () => {
    vi.stubGlobal('IntersectionObserver', undefined);
    const pageOne = {
      content: [{ id: 1, name: 'One', amount: 10, type: 'EXPENSE', currency: 'INR', createdAt: '2026-12-04T10:00:00Z' }],
      totalPages: 2,
    };
    const pageTwo = {
      content: [{ id: 2, name: 'Two', amount: 20, type: 'EXPENSE', currency: 'INR', createdAt: '2026-12-03T10:00:00Z' }],
      totalPages: 2,
    };
    try {
      mockFetchJson(pageOne);
      await renderTransactions(container);
      await vi.waitFor(() => expect(container.querySelectorAll('#t-body tr[data-txn]')).toHaveLength(1));
      const loadMore = container.querySelector('.scroll-load-more');
      expect(loadMore).toBeTruthy();

      mockFetchJson(pageTwo);
      loadMore.click();
      await vi.waitFor(() => expect(container.querySelectorAll('#t-body tr[data-txn]')).toHaveLength(2));

      mockFetchJson({ ...pageOne, content: [{ ...pageOne.content[0], name: 'Updated' }] });
      mockFetchJson(pageTwo);
      window.dispatchEvent(new CustomEvent('mobile-ledger-change', { detail: { entriesChanged: true } }));
      await vi.waitFor(() => {
        const names = [...container.querySelectorAll('#t-body .txn-name')].map(el => el.textContent);
        expect(names).toEqual(['Updated', 'Two']);
        expect(container.querySelector('#t-mobile').textContent).toContain('Updated');
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

it('preserves the original timestamp when editing today without changing the date', async () => {
  Auth.save({ token: 't', userId: 'u1', email: 'a@b.com' });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const original = { id: 10, userId:'u1', name:'Coffee', amount:10, type:'EXPENSE', category:'OTHERS', currency:'INR', createdAt:new Date().toISOString(), updatedAt:'2026-12-04T12:00:00Z' };
  global.fetch.mockImplementation(async (url, options={}) => ({ status:200,ok:true,
    text:async()=>JSON.stringify(options.method==='PUT' || /entries\/10/.test(url) ? original : {content:[original],totalPages:1}),
  }));
  await renderTransactions(container);
  await vi.waitFor(()=>expect(container.querySelector('tr[data-txn]')).toBeTruthy());
  container.querySelector('tr[data-txn] .txn-name').click();
  await vi.waitFor(()=>expect(document.querySelector('#m-edit-btn')).toBeTruthy());
  document.querySelector('#m-edit-btn').click();
  await vi.waitFor(()=>expect(document.querySelector('#txn-form')).toBeTruthy());
  document.querySelector('#m-name').value='Edited coffee';
  document.querySelector('#txn-form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));
  await vi.waitFor(()=>{
    const call=global.fetch.mock.calls.find(([,opts])=>opts?.method==='PUT');
    expect(call).toBeTruthy();
    expect(JSON.parse(call[1].body).createdAt).toBe(original.createdAt);
  });
});

it('validates entry name and amount client-side, clears error on edit, and shows icon on Add entry button', async () => {
  Auth.save({ token: 't', userId: 'u1', email: 'a@b.com' });
  const container = document.createElement('div');
  document.body.appendChild(container);
  mockFetchJson({ content: [], totalPages: 0 });
  await renderTransactions(container);

  expect(container.querySelector('#t-add .icon-svg svg')).toBeTruthy();
  container.querySelector('#t-add').click();
  await vi.waitFor(() => expect(document.querySelector('#txn-form')).toBeTruthy());

  const form = document.querySelector('#txn-form');
  const nameInput = document.querySelector('#m-name');
  const amountInput = document.querySelector('#m-amount');
  expect(nameInput.maxLength).toBe(100);
  expect(document.querySelector('#m-desc').maxLength).toBe(500);

  global.fetch.mockClear();
  nameInput.value = 'Coffee';
  amountInput.value = '-50';
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await vi.waitFor(() => {
    expect(form.querySelector('[data-modal-error]')?.textContent).toBe('Use a nonnegative amount with at most two decimal places');
  });
  expect(global.fetch).not.toHaveBeenCalled();

  // Editing clears the stale inline error immediately.
  amountInput.value = '0';
  amountInput.dispatchEvent(new Event('input', { bubbles: true }));
  expect(form.querySelector('[data-modal-error]')).toBeNull();

  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await vi.waitFor(() => {
    expect(form.querySelector('[data-modal-error]')?.textContent).toBe('Amount must be greater than zero');
  });
  expect(global.fetch).not.toHaveBeenCalled();

  amountInput.value = '99999999999';
  form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  await vi.waitFor(() => {
    expect(form.querySelector('[data-modal-error]')?.textContent).toBe('Amount exceeds 9,999,999,999.99');
  });
  expect(global.fetch).not.toHaveBeenCalled();
});

it('uses accurate undo-compatible copy in the delete confirmation modal', async () => {
  Auth.save({ token: 't', userId: 'u1', email: 'a@b.com' });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const txn = { id: 12, userId: 'u1', name: 'Tea', amount: 20, type: 'EXPENSE', category: 'OTHERS', currency: 'INR', createdAt: new Date().toISOString() };
  mockFetchJson({ content: [txn], totalPages: 1 });
  await renderTransactions(container);
  await vi.waitFor(() => expect(container.querySelector('tr[data-txn]')).toBeTruthy());
  mockFetchJson(txn);
  container.querySelector('tr[data-txn] .txn-name').click();
  await vi.waitFor(() => expect(document.querySelector('#m-del-btn')).toBeTruthy());
  document.querySelector('#m-del-btn').click();
  await vi.waitFor(() => expect(document.querySelector('.confirm-message')).toBeTruthy());
  const text = document.querySelector('.confirm-message').textContent;
  expect(text).not.toContain('removed permanently');
  expect(text).toContain('undo');
});
