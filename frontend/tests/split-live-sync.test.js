import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Auth } from '../js/utils/api.js';
import { addExpenseModal } from '../js/views/split.js';

const userId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const otherId = 'ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee';
const json = (data, status = 200) => ({ status, ok: status < 300, headers: { get: () => 'application/json' }, text: async () => JSON.stringify(data) });

const members = [
  { userId, name: 'Asha', status: 'ACCEPTED' },
  { userId: otherId, name: 'Alex', status: 'ACCEPTED' },
];
const dinner = {
  id: 456, description: 'Dinner', amount: 500, currency: 'INR', paidBy: userId, splitType: 'EQUAL',
  expenseCategory: 'FOOD', revision: 7, expenseDate: '2026-12-20T12:00:00Z',
};

function liveUpdate(operation, owner = userId) {
  window.dispatchEvent(new CustomEvent('varavu-live-update', {
    detail: {
      owner, entities: new Set(['group-expense']), groupIds: new Set(['42']), operations: new Set([operation]),
      events: [{ entity: 'group-expense', operation, entityId: '456', groupId: '42', revision: 8, payload: { actorName: 'Alex' } }],
      resync: false,
    },
  }));
}

describe('editing a shared expense that changes remotely', () => {
  beforeEach(() => {
    Auth.save({ token: 't', refreshToken: 'r', userId, email: 'a@example.test' });
    global.fetch.mockImplementation(async () => json({}));
  });

  it('keeps the draft and focus and offers Review changes when another member edits it', () => {
    addExpenseModal(42, members, userId, dinner, 'INR', 'Goa Trip');
    const desc = document.querySelector('#ae-desc');
    desc.value = 'Dinner and dessert';
    desc.focus();
    desc.setSelectionRange(6, 6);

    liveUpdate('update');

    const banner = document.querySelector('#ae-conflict-banner');
    expect(banner.hidden).toBe(false);
    expect(banner.textContent).toContain('Alex updated this expense');
    expect(banner.querySelector('#ae-review-changes')).toBeTruthy();
    expect(banner.querySelector('#ae-keep-editing')).toBeTruthy();
    expect(desc.value).toBe('Dinner and dessert');
    expect(document.activeElement).toBe(desc);
    expect(desc.selectionStart).toBe(6);
  });

  it('disables stale submission and offers Copy draft when the expense is deleted', () => {
    addExpenseModal(42, members, userId, dinner, 'INR', 'Goa Trip');
    liveUpdate('delete');
    const banner = document.querySelector('#ae-conflict-banner');
    expect(banner.textContent).toContain('deleted this expense');
    expect(document.querySelector('#ae-form [type="submit"]').disabled).toBe(true);
    expect(banner.querySelector('#ae-copy-draft')).toBeTruthy();
    expect(banner.querySelector('#ae-close-conflict')).toBeTruthy();
  });

  it('handles edits after a create and keeps deletion terminal across replay', () => {
    addExpenseModal(42, members, userId, dinner, 'INR', 'Goa Trip');
    const batch = (...operations) => window.dispatchEvent(new CustomEvent('varavu-live-update', {
      detail: { owner: userId, events: operations.map(operation => ({
        entity: 'group-expense', operation, entityId: '456', groupId: 42,
      })) },
    }));
    batch('create', 'update');
    expect(document.querySelector('#ae-review-changes')).toBeTruthy();
    batch('update', 'delete', 'update');
    liveUpdate('update');
    expect(document.querySelector('#ae-copy-draft')).toBeTruthy();
    expect(document.querySelector('#ae-form [type="submit"]').disabled).toBe(true);
  });

  it('ignores updates scoped to another account', () => {
    addExpenseModal(42, members, userId, dinner, 'INR', 'Goa Trip');
    liveUpdate('delete', otherId);
    expect(document.querySelector('#ae-conflict-banner').hidden).toBe(true);
  });

  it('sends the observed revision and surfaces a 409 in the banner on save', async () => {
    global.fetch.mockImplementation(async (url, opts) => (opts?.method === 'PUT'
      ? json({ error: 'conflict', message: 'Expense revision conflict' }, 409)
      : json({})));
    addExpenseModal(42, members, userId, dinner, 'INR', 'Goa Trip');
    document.querySelector('#ae-amt').value = '650';
    document.querySelector('#ae-form').requestSubmit();
    await vi.waitFor(() => expect(document.querySelector('#ae-conflict-banner').hidden).toBe(false));
    const [, opts] = global.fetch.mock.calls.find(([, o]) => o?.method === 'PUT');
    expect(opts.headers['X-Expense-Revision']).toBe('7');
    expect(document.querySelector('#ae-amt').value).toBe('650');
  });
});
