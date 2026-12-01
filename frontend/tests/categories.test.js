import { describe, it, expect } from 'vitest';
import { SPENDING_CATS, MOVEMENT_CATS, transactionCategories, transactionKindLabel } from '../js/utils/ui.js';

describe('accounting categories', () => {
  it('offers spending categories for budgets and movements for transfers', () => {
    expect(SPENDING_CATS).toContain('BANK_CHARGES');
    expect(SPENDING_CATS).not.toContain('CREDIT_CARD_PAYMENT');
    expect(SPENDING_CATS.some(c => MOVEMENT_CATS.includes(c))).toBe(false);
    expect(transactionCategories('EXPENSE', 'TRANSFER')).toContain('OWN_ACCOUNT_TRANSFER');
    expect(transactionCategories('INCOME', 'INVESTMENT')).toContain('INVESTMENT_WITHDRAWAL');
    expect(transactionCategories('INCOME', 'REFUND')).toContain('GROCERIES');
    expect(transactionKindLabel({ category: 'CREDIT_CARD_PAYMENT' })).toBe('Money movement');
  });
});
