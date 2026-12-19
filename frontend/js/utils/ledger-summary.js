// Match Rust ledger/reporting.rs: movements and investments are not spending;
// refunds/reimbursements subtract expense in the original currency.
const excluded = new Set(['SETTLEMENT', 'CREDIT_CARD_PAYMENT', 'MUTUAL_FUNDS_SIP', 'STOCKS_AND_TRADING',
  'CRYPTO', 'EMERGENCY_FUND', 'FIXED_DEPOSIT', 'GOAL', 'OWN_ACCOUNT_TRANSFER', 'BORROWING',
  'LENDING', 'LOAN_PRINCIPAL', 'INVESTMENT_WITHDRAWAL']);
export const isRecovery = entry => ['REFUND', 'REIMBURSEMENT'].includes(entry.transactionKind);
export function reportType(entry) {
  if (entry.category == null || excluded.has(entry.category) ||
      ['TRANSFER', 'INVESTMENT'].includes(entry.transactionKind)) return null;
  return isRecovery(entry) ? 'EXPENSE' : entry.type;
}
export const formatCents = (cents) =>
  `${cents < 0n ? '-' : ''}${(cents < 0n ? -cents : cents) / 100n}.${String((cents < 0n ? -cents : cents) % 100n).padStart(2, '0')}`;
export function parseCents(entry) {
  const text = String(entry.amountDecimal ?? entry.amount);
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) throw new Error('Invalid cached amount. Refresh the ledger.');
  const [whole, fraction = ''] = text.split('.');
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
}
export function ledgerSummary(entries, currency) {
  const totals = new Map();
  for (const entry of entries) {
    const type = reportType(entry);
    if (!type) continue;
    const cents = parseCents(entry);
    const total = totals.get(entry.currency) || { income: 0n, expense: 0n, count: 0 };
    if (isRecovery(entry)) total.expense -= cents;
    else if (type === 'INCOME') total.income += cents;
    else total.expense += cents;
    total.count++;
    totals.set(entry.currency, total);
  }
  const row = (code, total = { income: 0n, expense: 0n, count: 0 }) => ({
    currency: code, totalIncome: formatCents(total.income), totalExpense: formatCents(total.expense),
    netBalance: formatCents(total.income - total.expense), totalCount: total.count,
  });
  return { ...row(currency, totals.get(currency)),
    byCurrency: [...totals].sort(([a], [b]) => (b === currency) - (a === currency) || a.localeCompare(b))
      .map(([code, total]) => row(code, total)), localProjection: true };
}
