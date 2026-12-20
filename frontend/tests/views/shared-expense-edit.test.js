import { afterEach, expect, it, vi } from 'vitest';
import { api } from '../../js/utils/api.js';
import { addExpenseModal } from '../../js/views/split.js';

const members = [
  { userId: 'payer', name: 'Payer', status: 'ACCEPTED' },
  { userId: 'member', name: 'Member', status: 'ACCEPTED' },
];

afterEach(() => vi.restoreAllMocks());

it.each([
  ['EXACT', [60, 40], [90, 60]],
  ['PERCENTAGE', [60, 40], [60, 40]],
])('opens an existing %s split and saves an edited amount', async (splitType, initial, edited) => {
  const put = vi.spyOn(api, 'put').mockResolvedValue({});
  addExpenseModal(5, members, 'payer', {
    id: 10, paidBy: 'payer', description: 'Groceries', currency: 'INR', amount: 100,
    expenseDate: '2026-12-03T16:00:00Z', splitType,
    splits: members.map((member, i) => ({ userId: member.userId, amount: initial[i] })),
  });
  const form = document.querySelector('#ae-form');
  const values = () => members.map(member => Number(form.querySelector(`#ae-split-${member.userId}`).value));
  expect(values()).toEqual(initial);
  const amount = form.querySelector('#ae-amt');
  amount.value = '150';
  amount.dispatchEvent(new Event('input'));
  expect(values()).toEqual(edited);
  form.dispatchEvent(new Event('submit', { cancelable: true }));
  await vi.waitFor(() => expect(put).toHaveBeenCalledExactlyOnceWith(
    '/command/groups/5/expenses/10',
    expect.objectContaining({
      amount: 150, splitType,
      splitDetails: members.map((member, i) => expect.objectContaining({ userId: member.userId, value: edited[i] })),
    }),
  ));
  expect(put.mock.calls[0][1].expenseDate).toBe('2026-12-03T16:00:00Z');
});
