[Understand Varavu](../README.md) / [End-to-end flows](README.md) / [Previous · Personal entry lifecycle](personal-entry-lifecycle.md) / [Next · Group invitations](group-invitations.md)

# How do transfers, investments, refunds, and reimbursements affect totals?

Not every cash movement is real income or spending. Varavu separates `transaction_kind` into five kinds (`STANDARD`, `TRANSFER`, `INVESTMENT`, `REFUND`, `REIMBURSEMENT`): transfers, investments, and movement categories are recorded in your Money log for completeness but **excluded** from income/expense totals, charts, and budgets, while refunds and reimbursements are linked to an original expense and **subtracted from spending** (as negative expense amounts) instead of inflating income.

These accounting rules are enforced identically across write validation ([validation.rs](../../../command-service/rust/entries/validation.rs)), server reporting ([reporting.rs](../../../query-service/rust/ledger/reporting.rs)), budget utilization ([budgets.rs](../../../command-service/rust/planning/budgets.rs)), and offline client calculations ([ledger-summary.js](../../../frontend/js/utils/ledger-summary.js)).

```mermaid
flowchart TB
  Entry["finance.transaction_entries row"] --> Kind{"transaction_kind & category"}
  Kind -- "TRANSFER or INVESTMENT\nor movement category" --> Excl["Excluded from REPORTABLE totals,\nbudgets, charts & recurrence"]
  Kind -- "STANDARD (non-movement)" --> Std["report_type = type\nreport_amount = +amount"]
  Kind -- "REFUND or REIMBURSEMENT\n(linked via original_transaction_id)" --> Rec["report_type = 'EXPENSE'\nreport_amount = -amount\n(reduces original category spending)"]
```

Because refunds and reimbursements negate spending in the original expense's category rather than counting as income, buying a ₹5,000 jacket and getting a ₹5,000 refund yields ₹0 net clothing spending and ₹0 fake income.

## Rule 1: Transfers, investments, and movement categories (excluded from reporting)

Both `command-service` (`reportable()` in [validation.rs](../../../command-service/rust/entries/validation.rs)) and `query-service` (`REPORTABLE` SQL predicate in [reporting.rs](../../../query-service/rust/ledger/reporting.rs)) exclude any row matching **either** condition:

1. `coalesce(transaction_kind, 'STANDARD') IN ('TRANSFER', 'INVESTMENT')`
2. `category` is one of the 13 movement categories:
   - `SETTLEMENT`, `CREDIT_CARD_PAYMENT`, `MUTUAL_FUNDS_SIP`, `STOCKS_AND_TRADING`, `CRYPTO`, `EMERGENCY_FUND`, `FIXED_DEPOSIT`, `GOAL`, `OWN_ACCOUNT_TRANSFER`, `BORROWING`, `LENDING`, `LOAN_PRINCIPAL`, `INVESTMENT_WITHDRAWAL`

**Consequences of exclusion:**
- **Totals & charts**: Excluded from `GET /query/summary`, `GET /query/dashboard`, `category-pie-chart`, `timeline-chart`, `comprehensive`, `ai-insights`, and `category_budgets` spent calculations.
- **Money log visibility**: Still appear in `GET /query/entries` by default so your ledger matches your bank statement; passing `?reportable=true` hides them to match summary totals.
- **Recurrence restriction**: `supports_recurrence()` blocks setting `recurring=true` on any non-reportable entry (`400 Only standard income and expense entries can recur`), and `jobs.rs` skips any legacy row that violates this rule.
- **Direction flexibility**: For `STANDARD` entries with non-movement categories, `validation::rules` enforces that `INCOME` only pairs with `INCOME_CATEGORIES` and `EXPENSE` with expense categories (`400 Category does not match the transaction direction`). Movement categories and `TRANSFER`/`INVESTMENT` kinds are exempt from that direction check so both inflows (e.g., `INVESTMENT_WITHDRAWAL`, `BORROWING`) and outflows (`MUTUAL_FUNDS_SIP`, `LENDING`, `OWN_ACCOUNT_TRANSFER`) can be recorded cleanly.

## Rule 2: Refunds and reimbursements (linked expense recoveries)

1. **Creating from the UI**: In [transactions.js](../../../frontend/js/views/transactions.js), opening a reportable personal expense detail modal (`openTransactionDetailsModal`) offers **Record refund** and **Record reimbursement** buttons (hidden for income, movement categories, transfers/investments, and group-linked entries). Selecting either opens the editor prefilled with `transactionKind = REFUND` or `REIMBURSEMENT`, `type = INCOME`, `originalTransactionId = <expenseId>`, and the original expense's currency.
2. **Server-side validation (`validate_recovery`)**: Inside the write transaction in [validation.rs](../../../command-service/rust/entries/validation.rs):
   - Requires `type == "INCOME"`, `recurring == false`, `original_transaction_id` present and `!= self_id`.
   - Locks the original entry `FOR UPDATE` (`WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL`); returns `400 Original expense not found` if missing.
   - Verifies the original entry is a reportable `EXPENSE` (not itself a recovery), in the **exact same currency**, and **not linked to a shared group** (`400 For a shared expense, adjust the expense in its group`).
   - Sums all other active recoveries for that `original_transaction_id` and rejects the write if `recovered + new_amount > original.amount` (`400 Refunds and reimbursements cannot exceed the original expense`).
   - **Forces category inheritance**: Overwrites `v.category = original.category` and `v.subcategory = original.subcategory` so the recovery always offsets the exact same spending bucket.
3. **Reporting SQL**: `reporting()` in [reporting.rs](../../../query-service/rust/ledger/reporting.rs) defines:
   ```sql
   WITH reporting AS (
     SELECT *,
       CASE WHEN transaction_kind IN ('REFUND','REIMBURSEMENT') THEN 'EXPENSE' ELSE type END AS report_type,
       CASE WHEN transaction_kind IN ('REFUND','REIMBURSEMENT') THEN -amount ELSE amount END AS report_amount
     FROM finance.transaction_entries
     WHERE deleted_at IS NULL AND <REPORTABLE>
   )
   ```
   - A ₹1,200 expense in `FOOD` and a ₹400 `REFUND` in the same period produce `totalExpense = 800`, `totalIncome = 0`.
   - If the refund lands in a *later* month than the original expense, that later month can legitimately have a negative category or total expense. [analytics.rs](../../../query-service/rust/analytics.rs) automatically switches `category-pie-chart` from `"pie"` to `"bar"` whenever any category sum is negative, and [dashboard.js](../../../frontend/js/views/dashboard.js) renders `"Refunds and reimbursements were higher than spending this period."`
4. **Budget utilization**: [budgets.rs](../../../command-service/rust/planning/budgets.rs) and `planning::budgets` in `query-service` apply the same negative-amount formula so refunds restore remaining budget headroom.

## Rule 3: Protecting the original expense from drift

Because recoveries cap against `original.amount` and inherit `original.category`, `require_no_recoveries()` in [operations.rs](../../../command-service/rust/entries/operations.rs) blocks `PUT /command/update`, `PATCH /command/entries/:id/amount`, and `DELETE /command/delete/:id` on any original expense that still has active linked recoveries (`SUM(amount) > 0`).

To edit or delete such an expense:
1. Delete (or bulk-delete first in request order via `POST /command/delete/bulk`) the linked `REFUND`/`REIMBURSEMENT` entries.
2. Modify or delete the original expense.
3. Re-record the recovery if still applicable.

## Failure cases and edge behavior

| Failure condition | Behavior |
|---|---|
| Refund/reimbursement exceeds remaining unrecovered amount of original expense | `400 Refunds and reimbursements cannot exceed the original expense` (also enforced on `PATCH /command/entries/:id/amount` via `validate_patched`). |
| Linking a refund to a shared group expense | `400 For a shared expense, adjust the expense in its group`. |
| Linking a refund in USD to an INR expense | `400 The original transaction must be an expense in the same currency`. |
| Marking a `TRANSFER`, `INVESTMENT`, `GOAL`, or `REFUND` as recurring | `400 Only standard income and expense entries can recur`. |
| Deleting an original expense while a refund still links to it | `400 Remove linked refunds or reimbursements before changing or deleting the original expense`. |
