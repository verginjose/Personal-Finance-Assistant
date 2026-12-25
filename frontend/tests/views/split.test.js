import { describe, it, expect, beforeEach, onTestFinished, vi } from 'vitest';
import { addExpenseModal, renderSplit } from '../../js/views/split.js';
import { api, Auth } from '../../js/utils/api.js';

function mockFetchJson(data, status = 200) {
  global.fetch.mockResolvedValueOnce({
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(data),
  });
}

/**
 * URL-routed mock for the group-detail screen. The view loads activity,
 * group, members, expenses and balances concurrently, so a queued
 * mockResolvedValueOnce sequence breaks whenever the fetch order changes.
 */
function mockGroupDetailApi(members, spending = []) {
  global.fetch.mockImplementation(async (url, opts = {}) => {
    const p = new URL(url).pathname;
    const method = (opts.method || 'GET').toUpperCase();
    const json = (data, status = 200) => ({ status, ok: status < 400, text: async () => JSON.stringify(data) });

    if (method === 'POST' && p.endsWith('/expenses')) return json({ id: 99 }, 201);
    if (method === 'POST' && p.endsWith('/auth/users/bulk')) {
      return json(members.map(m => ({ userId: m.userId, name: m.name })));
    }
    if (p.endsWith('/groups/members')) return json({ 5: members });
    if (p.endsWith('/spending')) return json(spending);
    if (p.endsWith('/activity')) return json({ content: [], totalPages: 1 });
    if (p.endsWith('/members')) return json(members);
    if (p.endsWith('/expenses')) return json({ content: [], totalPages: 1 });
    if (p.endsWith('/balances')) return json({ memberBalances: [], simplifiedDebts: [] });
    if (p.endsWith('/groups/5')) return json({ id: 5, name: 'Trip' });
    if (p.endsWith('/groups')) return json([{ id: 5, name: 'Trip', description: '' }]);
    return json({});
  });
}

describe('renderSplit', () => {
  const userId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  let container;

  beforeEach(() => {
    Auth.save({ token: 't', refreshToken: 'r', userId, email: 'a@b.com' });
    window.dispatchEvent(new Event('auth-change'));
    container = document.createElement('div');
    document.body.appendChild(container);
    global.fetch.mockReset();
    vi.stubGlobal('crypto', { randomUUID: () => '11111111-2222-3333-4444-555555555555' });
  });

  it('shows cached expense details during a partial download and recovers on reconnect', async () => {
    const group = { id: 5, name: 'Trip', currency: 'INR', currentUserStatus: 'ACCEPTED' };
    const cacheMiss = Object.assign(new Error('Not saved'), { transient: true, code: 'OFFLINE_CACHE_MISS' });
    let partial = true;
    const read = vi.spyOn(api, 'get').mockImplementation(async path => {
      if (path === '/query/groups') return [group];
      if (path === '/query/groups/5') { if (partial) throw cacheMiss; return group; }
      if (path.endsWith('/balances')) { if (partial) throw cacheMiss; return { simplifiedDebts: [] }; }
      if (path.endsWith('/members')) return [{ userId, status: 'ACCEPTED', name: 'Morgan' }];
      if (path.endsWith('/expenses')) return { content: [{ id: 12, description: 'Taxi', amount: 100, currency: 'INR', paidBy: userId }], totalPages: 1 };
      return { content: [], totalPages: 1 };
    });
    onTestFinished(() => read.mockRestore());

    await renderSplit(container);
    await vi.waitFor(() => expect(container.querySelector('.group-card')).toBeTruthy());
    container.querySelector('.group-card').click();
    await vi.waitFor(() => expect(container.querySelector('[data-partial-group]')).toBeTruthy());
    expect(container.textContent).toContain('Taxi');
    expect(container.textContent).not.toContain('All settled up');
    expect(container.querySelector('.settle-btn')).toBeNull();
    expect(container.querySelector('#sp-add-expense')).toBeNull();
    expect(container.querySelector('#sp-retry')).toBeTruthy();

    partial = false;
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(container.querySelector('#sp-add-expense')).toBeTruthy());
    expect(container.querySelector('[data-partial-group]')).toBeNull();
    expect(container.textContent).toContain('Taxi');
  });

  it('never displays partial expense data on a definitive group access denial', async () => {
    const group = { id: 5, name: 'Trip', currency: 'INR', currentUserStatus: 'ACCEPTED' };
    const read = vi.spyOn(api, 'get').mockImplementation(async path => {
      if (path === '/query/groups') return [group];
      if (path === '/query/groups/5') return group;
      if (path.endsWith('/balances')) throw Object.assign(new Error('Forbidden'), { status: 403 });
      if (path.endsWith('/members')) return [{ userId, status: 'ACCEPTED', name: 'Morgan' }];
      if (path.endsWith('/expenses')) return { content: [{ id: 12, description: 'Private taxi', amount: 100 }], totalPages: 1 };
      return { content: [], totalPages: 1 };
    });
    onTestFinished(() => read.mockRestore());
    await renderSplit(container);
    await vi.waitFor(() => expect(container.querySelector('.group-card')).toBeTruthy());
    container.querySelector('.group-card').click();
    await vi.waitFor(() => expect(container.getElementsByTagName('p')[0]?.textContent).toContain('Forbidden'));
    expect(container.textContent).not.toContain('Private taxi');
    expect(container.querySelector('[data-partial-group]')).toBeNull();
    expect(container.querySelector('#sp-retry')).toBeNull();
  });

  it('sends createdBy when creating a group', async () => {
    mockFetchJson([]);
    await renderSplit(container);
    container.querySelector('#sp-create').click();

    await vi.waitFor(() => expect(document.querySelector('#cg-name')).toBeTruthy());

    document.querySelector('#cg-name').value = 'Weekend Trip';
    document.querySelector('#cg-desc').value = 'Cab share';
    mockFetchJson({ id: 1, name: 'Weekend Trip' }, 201);

    document.querySelector('#cg-form').requestSubmit();

    await vi.waitFor(() => expect(global.fetch.mock.calls.some(([url, opts]) =>
      new URL(url).pathname.endsWith('/groups') && opts.method === 'POST')).toBe(true));

    const [, opts] = global.fetch.mock.calls.find(([url, opts]) =>
      new URL(url).pathname.endsWith('/groups') && opts.method === 'POST');
    const body = JSON.parse(opts.body);
    expect(body.createdBy).toBe(userId);
    expect(body.name).toBe('Weekend Trip');
    expect(body).not.toHaveProperty('createdByUserId');
  });

  it('opens the group when a card avatar is clicked', async () => {
    mockGroupDetailApi([{ id: 1, name: 'Morgan', userId, status: 'ACCEPTED' }]);
    await renderSplit(container);
    await vi.waitFor(() => expect(container.querySelector('.group-avatar-stack .avatar')).toBeTruthy());
    container.querySelector('.group-avatar-stack .avatar').click();
    await vi.waitFor(() => expect(container.querySelector('.split-title')?.textContent).toBe('Trip'));
    expect(document.querySelector('.modal--lightbox')).toBeNull();
  });

  it('charts only the selected period and keeps all-time totals in the selected currency', async () => {
    vi.setSystemTime(new Date(2026, 11, 3));
    onTestFinished(() => vi.useRealTimers());
    const jamie = { userId: 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff', name: 'Jamie' };
    const taylor = { userId: 'cccccccc-dddd-eeee-ffff-000000000000', name: 'Taylor' };
    mockGroupDetailApi([{ id: 1, name: 'Morgan', userId, status: 'ACCEPTED' }], [
      { month: '2026-10', currency: 'INR', totalSpent: 20000, myShare: 10000,
        memberShares: [{ ...jamie, amount: 10000 }] },
      { month: '2026-12', currency: 'INR', totalSpent: 13014, myShare: 7313,
        memberShares: [{ ...jamie, amount: 4000 }, { ...taylor, amount: 1701 }] },
      { month: '2026-12', currency: 'USD', totalSpent: 25, myShare: 10,
        memberShares: [{ ...taylor, amount: 15 }] },
    ]);

    await renderSplit(container);
    await vi.waitFor(() => expect(container.querySelector('.group-card')).toBeTruthy());
    container.querySelector('.group-card').click();
    await vi.waitFor(() => expect(container.querySelector('[data-panel="spending"]')).toBeTruthy());
    expect(global.fetch.mock.calls.some(([url]) => new URL(url).pathname.endsWith('/spending'))).toBe(false);

    container.querySelector('[data-panel="spending"]').click();
    const amounts = () => [...container.querySelectorAll('.group-spending-totals dd')].map(el => el.textContent);
    await vi.waitFor(() => expect(amounts()).toEqual(['₹13,014.00', '₹7,313.00', '₹4,000.00', '₹1,701.00']));
    const pie = container.querySelector('.group-spending-pie');
    expect(pie.hidden).toBe(false);
    const legend = () => [...container.querySelectorAll('.group-spending-member dt')].map(el => el.textContent);
    expect(legend()).toEqual(['Your share · 56.2%', 'Jamie · 30.7%', 'Taylor · 13.1%']);
    expect(pie.style.getPropertyValue('--spending-slices')).toContain('var(--dot-5)');
    expect(pie.style.getPropertyValue('--spending-slices')).toContain('var(--dot-3)');
    expect(container.querySelector('[aria-label="Next month"]').disabled).toBe(true);

    const monthPicker = container.querySelector('.group-spending-month-picker');
    const trigger = monthPicker.querySelector('summary');
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    expect(monthPicker.open).toBe(true);
    expect(document.activeElement.textContent).toBe('December 2026');
    document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(document.activeElement.textContent).toBe('November 2026');
    document.activeElement.click();
    expect(monthPicker.open).toBe(false);
    expect(trigger.textContent.trim()).toBe('November 2026');
    expect(amounts()).toEqual(['₹0.00', '₹0.00']);
    expect(pie.hidden).toBe(true);
    container.querySelector('[aria-label="Next month"]').click();
    expect(amounts()).toEqual(['₹13,014.00', '₹7,313.00', '₹4,000.00', '₹1,701.00']);

    container.querySelector('[data-period="all"]').click();
    expect(amounts()).toEqual(['₹33,014.00', '₹17,313.00', '₹14,000.00', '₹1,701.00']);
    expect(trigger.textContent.trim()).toBe('Choose month');
    const currency = container.querySelector('[aria-label="Spending currency"]');
    currency.value = 'USD';
    currency.dispatchEvent(new Event('change'));
    expect(amounts()).toEqual(['$25.00', '$10.00', '$15.00']);
    expect(legend()).toEqual(['Your share · 40%', 'Taylor · 60%']);
  });

  it('refuses a cached settlement amount if the latest server balance changed', async () => {
    const peer = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
    const members = [{ userId, name: 'Morgan', status: 'ACCEPTED' }, { userId: peer, name: 'Pat', status: 'ACCEPTED' }];
    mockGroupDetailApi(members);
    const base = global.fetch.getMockImplementation();
    let changed = false;
    let posts = 0;
    global.fetch.mockImplementation(async (url, opts = {}) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/balances')) return { status: 200, ok: true, text: async () => JSON.stringify({
        simplifiedDebts: [{ fromUserId: userId, toUserId: peer, amount: changed ? 25 : 50 }],
      }) };
      if (path.endsWith('/settle-plan')) posts++;
      return base(url, opts);
    });
    await renderSplit(container);
    await vi.waitFor(() => expect(container.querySelector('.group-card')).toBeTruthy());
    container.querySelector('.group-card').click();
    await vi.waitFor(() => expect(container.querySelector('.settle-btn')).toBeTruthy());
    container.querySelector('.settle-btn').click();
    await vi.waitFor(() => expect(document.getElementById('confirm-ok-btn')).toBeTruthy());
    changed = true;
    document.getElementById('confirm-ok-btn').click();
    await vi.waitFor(() => expect(container.querySelector('.settle-btn')?.dataset.value).toBe('25'));
    expect(posts).toBe(0);
  });

  it('records a settlement when clicking Record Payment', async () => {
    const memberA = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
    const memberB = 'cccccccc-dddd-eeee-ffff-000000000000';

    global.fetch.mockImplementation(async (url, opts = {}) => {
      const p = new URL(url).pathname;
      const method = (opts.method || 'GET').toUpperCase();
      const json = (data, status = 200) => ({ status, ok: status < 400, text: async () => JSON.stringify(data) });

      if (method === 'POST' && p.endsWith('/settle-plan')) return json({ settlementIds: [42] });
      if (p.endsWith('/auth/users/bulk')) return json([
        { userId: memberA, name: 'alice' },
        { userId: memberB, name: 'bob' },
      ]);
      if (p.endsWith('/activity')) return json({ content: [], totalPages: 1 });
      if (p.endsWith('/members')) return json([
        { id: 1, name: 'alice', userId: memberA, status: 'ACCEPTED' },
        { id: 2, name: 'bob', userId: memberB, status: 'ACCEPTED' },
      ]);
      if (p.endsWith('/expenses')) return json({ content: [], totalPages: 1 });
      if (p.endsWith('/balances')) return json({
        memberBalances: [],
        simplifiedDebts: [{ fromUserId: memberB, toUserId: memberA, fromUserName: 'bob', toUserName: 'alice', amount: 50 }],
      });
      if (p.endsWith('/groups/5')) return json({ id: 5, name: 'Trip' });
      if (p.endsWith('/groups')) return json([{ id: 5, name: 'Trip', description: '' }]);
      return json({});
    });

    await renderSplit(container);
    await vi.waitFor(() => expect(container.querySelector('.group-card')).toBeTruthy());
    container.querySelector('.group-card').click();

    await vi.waitFor(() => expect(document.querySelector('.settle-btn')).toBeTruthy());
    document.querySelector('.settle-btn').click();

    await vi.waitFor(() => expect(document.getElementById('confirm-ok-btn')).toBeTruthy());
    document.getElementById('confirm-ok-btn').click();

    await vi.waitFor(() => {
      const call = global.fetch.mock.calls.find(([url, o]) => {
        const p = new URL(url).pathname;
        return p.endsWith('/settle-plan') && (o.method || 'GET').toUpperCase() === 'POST';
      });
      expect(call).toBeTruthy();
      expect(JSON.parse(call[1].body)).toMatchObject({
        all: false, payments: [{ fromUserId: memberB, toUserId: memberA, amount: '50' }],
      });
    });
  });

  it('only records the selected payment when multiple debts are open', async () => {
    const bob = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
    const eve = 'cccccccc-dddd-eeee-ffff-000000000000';
    const members = [userId, bob, eve].map((id, i) => ({
      id: i + 1, name: ['Alice', 'Bob', 'Eve'][i], userId: id, status: 'ACCEPTED',
    }));
    mockGroupDetailApi(members);
    const base = global.fetch.getMockImplementation();
    const debts = [
      { fromUserId: userId, toUserId: bob, amount: 70.25 },
      { fromUserId: userId, toUserId: eve, amount: 30 },
    ];
    const calls = [];
    global.fetch.mockImplementation(async (url, opts = {}) => {
      const p = new URL(url).pathname;
      const json = data => ({ status: 200, ok: true, text: async () => JSON.stringify(data) });
      if (p.endsWith('/groups/5')) return json({ id: 5, name: 'Trip', currency: 'INR' });
      if (p.endsWith('/balances')) return json({ simplifiedDebts: calls.length ? debts.slice(1) : debts });
      if (p.endsWith('/settle-plan')) {
        calls.push(JSON.parse(opts.body));
        return json({ settlementIds: [41] });
      }
      return base(url, opts);
    });
    await renderSplit(container);
    await vi.waitFor(() => expect(container.querySelector('.group-card')).toBeTruthy());
    container.querySelector('.group-card').click();
    const payments = () => container.querySelectorAll('#panel-balances .settle-btn');
    await vi.waitFor(() => expect(payments()).toHaveLength(2));
    expect(container.textContent).not.toMatch(/settle all/i);
    payments()[0].click();
    await vi.waitFor(() => expect(document.getElementById('confirm-ok-btn')).toBeTruthy());
    document.getElementById('confirm-ok-btn').click();
    await vi.waitFor(() => expect(calls).toEqual([{
      currency: 'INR', all: false, payments: [{ ...debts[0], amount: '70.25' }],
    }]));
    await vi.waitFor(() => expect(payments()).toHaveLength(1));
    expect(payments()[0].dataset.to).toBe(eve);
  });

  it('keeps expense JSON intact when the description contains an apostrophe', async () => {
    const memberA = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
    const memberB = 'cccccccc-dddd-eeee-ffff-000000000000';
    const expense = {
      id: 42,
      description: "Dinner at Jo's",
      amount: 300,
      paidBy: memberA,
      splitType: 'EQUAL',
      expenseDate: '2026-11-01T10:37:00Z',
      myShare: 150,
      currency: 'INR',
      expenseCategory: 'FOOD',
    };

    global.fetch.mockImplementation(async (url, opts = {}) => {
      const p = new URL(url).pathname;
      const json = (data, status = 200) => ({ status, ok: status < 400, text: async () => JSON.stringify(data) });
      if (p.endsWith('/auth/users/bulk')) return json([
        { userId: memberA, name: 'alice' },
        { userId: memberB, name: 'bob' },
      ]);
      if (p.endsWith('/activity')) return json({ content: [], totalPages: 1 });
      if (p.endsWith('/members')) return json([
        { id: 1, name: 'alice', userId: memberA, status: 'ACCEPTED' },
        { id: 2, name: 'bob', userId: memberB, status: 'ACCEPTED' },
      ]);
      if (p.endsWith('/expenses')) return json({ content: [expense], totalPages: 1 });
      if (p.endsWith('/balances')) return json({ memberBalances: [], simplifiedDebts: [] });
      if (p.endsWith('/groups/5')) return json({ id: 5, name: 'Trip' });
      if (p.endsWith('/groups')) return json([{ id: 5, name: 'Trip', description: '' }]);
      return json({});
    });

    await renderSplit(container);
    await vi.waitFor(() => expect(container.querySelector('.group-card')).toBeTruthy());
    container.querySelector('.group-card').click();

    await vi.waitFor(() => expect(document.querySelector('.expense-row')).toBeTruthy());
    const row = document.querySelector('.expense-row');
    // An unescaped apostrophe used to truncate the single-quoted attribute,
    // making this throw "unterminated string".
    expect(JSON.parse(row.dataset.exp).description).toBe("Dinner at Jo's");
    expect(row.textContent).not.toMatch(/\d{1,2}:\d{2}/);
    expect(() => row.click()).not.toThrow();
    expect(document.querySelector('.modal-detail-panel').textContent).toMatch(/Date and time.*\d{1,2}:\d{2}/);
  });

  it('submits only the category when recategorizing a shared expense with an exact split', async () => {
    const payer = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
    const members = [
      { userId, name: 'Morgan', status: 'ACCEPTED' },
      { userId: payer, name: 'Alex', status: 'ACCEPTED' },
    ];
    const saved = vi.fn();
    mockFetchJson({});
    addExpenseModal(5, members, userId, {
      id: 42,
      description: 'Dinner',
      amount: 300,
      paidBy: payer,
      splitType: 'EXACT',
      currency: 'INR',
      expenseCategory: 'GROCERIES',
      receiptUrl: `/api/storage/receipts/${payer}/receipt.png`,
    }, 'INR', 'Trip', saved);

    const category = document.querySelector('#ae-cat');
    expect(category.value).toBe('GROCERIES');
    category.value = 'RESTAURANTS';
    category.form.requestSubmit();

    await vi.waitFor(() => expect(saved).toHaveBeenCalledOnce());
    const [url, options] = global.fetch.mock.calls[0];
    expect(new URL(url).pathname).toMatch(/groups\/5\/expenses\/42$/);
    expect(options.method).toBe('PUT');
    expect(JSON.parse(options.body)).toEqual({ expenseCategory: 'RESTAURANTS' });
  });

  it('sends paidBy UUID when adding a shared expense', async () => {
    const memberUserId = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
    mockGroupDetailApi([
      { id: 1, name: 'Jamie', userId: memberUserId, status: 'ACCEPTED' },
      { id: 2, name: 'Morgan', userId, status: 'ACCEPTED' },
    ]);
    await renderSplit(container);
    await vi.waitFor(() => expect(container.querySelector('.group-card')).toBeTruthy());

    container.querySelector('.group-card').click();

    await vi.waitFor(() => expect(document.getElementById('sp-add-expense')).toBeTruthy());
    document.getElementById('sp-add-expense').click();

    await vi.waitFor(() => expect(document.querySelector('#ae-desc')).toBeTruthy());

    document.querySelector('#ae-desc').value = 'Lunch';
    document.querySelector('#ae-amt').value = '200';
    const payer = document.querySelector('#ae-paid');
    expect(payer.value).toBe(userId);
    expect(payer.selectedOptions[0].textContent).toBe('Me (Morgan)');
    expect(document.querySelector('#ae-payer-summary').textContent).toBe('You paid · Split equally among 2 members');
    payer.value = memberUserId;
    payer.dispatchEvent(new Event('change'));
    expect(document.querySelector('#ae-payer-summary').textContent).toBe('Jamie paid · Split equally among 2 members');

    document.querySelector('#ae-form').requestSubmit();

    await vi.waitFor(() => {
      const expenseCall = global.fetch.mock.calls.find(([, o]) => {
        try {
          const b = JSON.parse(o.body);
          return b.description === 'Lunch';
        } catch { return false; }
      });
      expect(expenseCall).toBeTruthy();
      const body = JSON.parse(expenseCall[1].body);
      expect(body.paidBy).toBe(memberUserId);
      expect(body.splitType).toBe('EQUAL');
      expect(body).not.toHaveProperty('paidByMemberId');
    });
  });

  it('sends splitDetails when using percentage split', async () => {
    const memberA = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
    const memberB = 'cccccccc-dddd-eeee-ffff-000000000000';
    mockGroupDetailApi([
      { id: 1, name: 'alice', userId: memberA, status: 'ACCEPTED' },
      { id: 2, name: 'bob', userId: memberB, status: 'ACCEPTED' }
    ]);
    await renderSplit(container);
    await vi.waitFor(() => expect(container.querySelector('.group-card')).toBeTruthy());

    container.querySelector('.group-card').click();

    await vi.waitFor(() => expect(document.getElementById('sp-add-expense')).toBeTruthy());
    document.getElementById('sp-add-expense').click();

    await vi.waitFor(() => expect(document.querySelector('#ae-split-type')).toBeTruthy());

    document.querySelector('#ae-desc').value = 'Hotel';
    document.querySelector('#ae-amt').value = '1000';
    document.querySelector('#ae-paid').value = memberA;
    document.querySelector('#ae-split-type').value = 'PERCENTAGE';
    document.querySelector('#ae-split-type').dispatchEvent(new Event('change'));

    await vi.waitFor(() => expect(document.getElementById(`ae-split-${memberA}`)).toBeTruthy());

    document.getElementById(`ae-split-${memberA}`).value = '60';
    document.getElementById(`ae-split-${memberB}`).value = '40';

    document.querySelector('#ae-form').requestSubmit();

    await vi.waitFor(() => {
      const expenseCall = global.fetch.mock.calls.find(([, o]) => {
        try {
          const b = JSON.parse(o.body);
          return b.description === 'Hotel';
        } catch { return false; }
      });
      expect(expenseCall).toBeTruthy();
      const body = JSON.parse(expenseCall[1].body);
      expect(body.splitType).toBe('PERCENTAGE');
      expect(body.splitDetails).toEqual([
        { userId: memberA, userName: 'alice', value: 60 },
        { userId: memberB, userName: 'bob', value: 40 }
      ]);
    });
  });

  it('distributes percentages with two decimals across three members', async () => {
    const ids = ['bbbbbbbb-cccc-dddd-eeee-fffffffffff1',
      'bbbbbbbb-cccc-dddd-eeee-fffffffffff2',
      'bbbbbbbb-cccc-dddd-eeee-fffffffffff3'];
    mockGroupDetailApi(ids.map((id, index) => ({
      id: index + 1, name: ['alice', 'bob', 'carol'][index], userId: id, status: 'ACCEPTED',
    })));
    await renderSplit(container);
    await vi.waitFor(() => expect(container.querySelector('.group-card')).toBeTruthy());
    container.querySelector('.group-card').click();
    await vi.waitFor(() => expect(document.getElementById('sp-add-expense')).toBeTruthy());
    document.getElementById('sp-add-expense').click();
    await vi.waitFor(() => expect(document.querySelector('#ae-split-type')).toBeTruthy());

    document.querySelector('#ae-desc').value = 'Cabin';
    document.querySelector('#ae-amt').value = '2500';
    document.querySelector('#ae-split-type').value = 'PERCENTAGE';
    document.querySelector('#ae-split-type').dispatchEvent(new Event('change'));
    await vi.waitFor(() => expect(document.getElementById(`ae-split-${ids[0]}`)).toBeTruthy());

    const values = ids.map(id => document.getElementById(`ae-split-${id}`).value);
    expect(values.reduce((sum, value) => sum + Number(value), 0)).toBeCloseTo(100, 6);
    values.forEach(value => expect(value).toMatch(/^\d+(\.\d{1,2})?$/));

    document.querySelector('#ae-form').requestSubmit();
    await vi.waitFor(() => {
      const call = global.fetch.mock.calls.find(([, o]) => {
        try { return JSON.parse(o.body).description === 'Cabin'; } catch { return false; }
      });
      expect(call).toBeTruthy();
      const body = JSON.parse(call[1].body);
      expect(body.splitType).toBe('PERCENTAGE');
      expect(body.splitDetails.map(detail => detail.value).reduce((a, b) => a + b, 0)).toBe(100);
      body.splitDetails.forEach(detail => expect(String(detail.value)).toMatch(/^\d+(\.\d{1,2})?$/));
    });
  });

  it('splits an equal expense only between the checked members', async () => {
    const ids = ['bbbbbbbb-cccc-dddd-eeee-fffffffffff1',
      'bbbbbbbb-cccc-dddd-eeee-fffffffffff2',
      'bbbbbbbb-cccc-dddd-eeee-fffffffffff3'];
    mockGroupDetailApi(ids.map((id, index) => ({
      id: index + 1, name: ['alice', 'bob', 'carol'][index], userId: id, status: 'ACCEPTED',
    })));
    await renderSplit(container);
    await vi.waitFor(() => expect(container.querySelector('.group-card')).toBeTruthy());
    container.querySelector('.group-card').click();
    await vi.waitFor(() => expect(document.getElementById('sp-add-expense')).toBeTruthy());
    document.getElementById('sp-add-expense').click();
    await vi.waitFor(() => expect(document.querySelector('#ae-form')).toBeTruthy());

    const checks = ids.map(id => document.getElementById(`ae-include-${id}`));
    expect(checks.every(check => check && check.checked)).toBe(true);
    expect(document.querySelector('#ae-payer-summary').textContent)
      .toContain('Split equally among 3 members');

    const excluded = checks[2];
    excluded.checked = false;
    excluded.dispatchEvent(new Event('change'));
    expect(document.querySelector('#ae-payer-summary').textContent)
      .toContain('Split equally among 2 members');
    expect(document.querySelector('#ae-split-summary').textContent).toContain('2 of 3 members');

    document.querySelector('#ae-desc').value = 'Petrol';
    document.querySelector('#ae-amt').value = '900';
    document.querySelector('#ae-form').requestSubmit();

    await vi.waitFor(() => {
      const call = global.fetch.mock.calls.find(([, o]) => {
        try { return JSON.parse(o.body).description === 'Petrol'; } catch { return false; }
      });
      expect(call).toBeTruthy();
      const body = JSON.parse(call[1].body);
      expect(body.splitType).toBe('EQUAL');
      expect(body.participants).toEqual([ids[0], ids[1]]);
      expect(body).not.toHaveProperty('splitDetails');
    });
  });
});

describe('group list latency', () => {
  const userId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const json = data => ({ status: 200, ok: true, text: async () => JSON.stringify(data) });
  let container;
  beforeEach(() => {
    Auth.save({ token: 't', userId, email: 'a@b.com' });
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  it('renders usable cards before bulk members and enriches without replacing them', async () => {
    let finishMembers;
    global.fetch.mockImplementation(url => {
      const path = new URL(url).pathname;
      if (path.endsWith('/groups/members')) return new Promise(resolve => { finishMembers = resolve; });
      return Promise.resolve(json([
        { id: 5, name: 'Trip', currentUserStatus: 'ACCEPTED', currentUserNetBalance: 50 },
        { id: 6, name: 'Home', currentUserStatus: 'ACCEPTED' },
      ]));
    });
    await renderSplit(container);
    await vi.waitFor(() => expect(container.querySelectorAll('.group-card')).toHaveLength(2));
    const card = container.querySelector('.group-card');
    expect(card.textContent).toContain('Trip');
    expect(card.querySelector('.group-avatar-stack')).toBeNull();
    await vi.waitFor(() => expect(finishMembers).toBeTypeOf('function'));
    finishMembers(json({ 5: [{ userId, name: 'Alice', status: 'ACCEPTED', profilePicture: '/api/storage/profiles/photo.png' }], 6: [] }));
    await vi.waitFor(() => expect(card.querySelector('.group-avatar-stack img')).toBeTruthy());
    expect(container.querySelector('.group-card')).toBe(card);
    expect(global.fetch.mock.calls.some(([url]) => new URL(url).pathname.endsWith('/auth/users/bulk'))).toBe(false);
    expect(global.fetch.mock.calls.filter(([url]) => /\/groups\/\d+\/members/.test(url))).toHaveLength(0);
    expect(global.fetch.mock.calls.filter(([url]) => new URL(url).pathname.endsWith('/groups/members'))).toHaveLength(1);
  });

  it('keeps later navigation intact when enrichment completes', async () => {
    let finishMembers;
    global.fetch.mockImplementation(url => new URL(url).pathname.endsWith('/groups/members')
      ? new Promise(resolve => { finishMembers = resolve; })
      : Promise.resolve(json([{ id: 5, name: 'Trip', currentUserStatus: 'ACCEPTED' }])));
    await renderSplit(container);
    await vi.waitFor(() => expect(finishMembers).toBeTypeOf('function'));
    container.innerHTML = '<h1>Another view</h1>';
    finishMembers(json({ 5: [{ userId, name: 'Alice', status: 'ACCEPTED' }] }));
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(container.innerHTML).toBe('<h1>Another view</h1>');
  });

  it('limits enrichment to two concurrent batches and twenty IDs per batch', async () => {
    const pending = [];
    global.fetch.mockImplementation(url => {
      const u = new URL(url);
      if (u.pathname.endsWith('/groups/members')) {
        expect(u.searchParams.get('groupIds').split(',').length).toBeLessThanOrEqual(20);
        return new Promise(resolve => pending.push(resolve));
      }
      return Promise.resolve(json(Array.from({ length: 65 }, (_, i) => ({
        id: i + 1, name: `Group ${i + 1}`, currentUserStatus: 'ACCEPTED',
      }))));
    });
    await renderSplit(container);
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(container.querySelectorAll('.group-card')).toHaveLength(65);
    pending[0](json({})); pending[1](json({}));
    await vi.waitFor(() => expect(pending).toHaveLength(4));
    pending[2](json({})); pending[3](json({}));
  });
});
