[Understand Varavu](../README.md) / [End-to-end flows](README.md) / [Previous · Group invitations](group-invitations.md) / [Next · Membership removal](membership-removal.md)

# How do split expenses, Splitwise imports, and debt settlements stay exact?

Shared expenses in Varavu are stored in `groups.shared_expenses` with per-member allocations in `groups.expense_splits` using exact integer minor units (paise/cents) so splits always sum to the exact bill total. On create, `command-service` commits the shared expense and enqueues an asynchronous `FANOUT` outbox event to project personal entries into each participant's Money log (`finance.transaction_entries` linked via `groups.expense_transaction_links`). Edits and deletes guard against stale overwrites with `X-Expense-Revision`, and settlements are recorded as `SETTLEMENT` shared expenses confirmed against the current simplified debt plan (`POST /command/groups/:id/settle-plan`).

For a concrete single-expense walkthrough of Alex and Asha editing Dinner from ₹500 to ₹700 and deleting it, see the flagship guide [Follow Dinner from ₹500 to ₹700 and deletion](../00-start/follow-one-expense.md).

```mermaid
sequenceDiagram
  participant UI as "Client (split.js / splitwise-import.js)"
  participant Cmd as "command-service (groups/*)"
  participant PG as "PostgreSQL Primary"
  participant Outbox as "jobs::outbox (FANOUT)"
  participant Redis as "Redis (gen + wal + pubsub)"
  UI->>Cmd: "POST /api/command/groups/42/expenses (X-Idempotency-Key)"
  Cmd->>PG: "BEGIN + lock_group(42) + insert shared_expenses + expense_splits"
  Cmd->>PG: "INSERT outbox_events (FANOUT) + activity + change_events + idempotency"
  Cmd->>PG: "COMMIT"
  Cmd->>Redis: "evict_group + publish expense-added notices & group-expense change"
  Cmd-->>UI: "201 Created (expense + revision 0)"
  Outbox->>PG: "Claim FANOUT -> fanout_expense -> INSERT transaction_entries + links"
  Outbox->>Redis: "publish_tokens (evict participant user & group caches)"
```

Deferring the `O(members)` personal-entry creation to the `FANOUT` outbox keeps the write latency constant regardless of group size while remaining crash-safe inside PostgreSQL.

## Step 1: Split calculation rules (`EQUAL`, `PERCENTAGE`, `EXACT`)

`splits::allocations` in [splits.rs](../../../command-service/rust/groups/splits.rs) converts the total amount to exact minor units (`amount * 100`, max 10 integer digits and 2 decimals) and allocates shares across accepted members loaded in deterministic membership-ID order:

- **`EQUAL`**: Rejects `splitDetails` (`400`). Optionally accepts `participants` (must all be accepted members; the payer does not have to participate). Splits `total / count`, assigning the `+1` minor-unit remainder cents to the first `total % count` participants. Omitted accepted members receive a `0.00` split row so read/settlement queries still see every member.
- **`PERCENTAGE`**: Requires `splitDetails` whose values (scaled by `10_000` for two-decimal percentages) sum to exactly `100.00` (`400 Percentage splits must add up to 100`). Uses largest-remainder allocation (`percentage_shares`) with deterministic tie-breaking by membership ID so shares always sum to `total`.
- **`EXACT`**: Requires `splitDetails` whose minor-unit amounts sum to exactly `total` (`400 Exact splits must add up to the expense amount`).
- **Currency & category guards**: Every expense must match `groups.expense_groups.currency`, `require_group_currency` blocks mixed-currency legacy groups (`409`), and non-settlement expenses cannot use category `SETTLEMENT` (`400`).

## Step 2: Personal ledger fan-out and updates

- **Create fan-out (`FANOUT`)**: `create_personal_transactions` ([personal_entries.rs](../../../command-service/rust/groups/personal_entries.rs)), invoked by `jobs::outbox` (`deliver_outbox`), inserts one `EXPENSE` row per participant with `split.amount > 0` into `finance.transaction_entries` (category = `expense_category` or `OTHERS`, description `"Split expense · <group>"`) and links it in `groups.expense_transaction_links`. For `SETTLEMENT` rows, it inserts two non-reportable (`category = 'SETTLEMENT'`) rows: an `EXPENSE` (`"Paid <recipient>"`) for the payer and an `INCOME` (`"Received from <payer>"`) for the recipient.
- **Edit (`PUT /api/command/groups/:id/expenses/:expenseId`)**: In [expenses.rs](../../../command-service/rust/groups/expenses.rs), `require_expense_editor` requires the caller to be a group `ADMIN`, the `paid_by` user, or `created_by`. `check_revision` compares optional `X-Expense-Revision` against `expense.revision` (`409` on mismatch), updates the row with `revision = revision + 1`, replaces `expense_splits`, updates personal projections, writes a `GROUP_CACHE` outbox row, and sends `expense-updated` notices to all old and new non-actor participants.
- **Delete (`DELETE /api/command/groups/:id/expenses/:expenseId`)**: Enforces `require_expense_editor` and `check_revision`, blocks deletion if any non-payer split has `is_settled = true` (`400 Cannot delete an expense with recorded settlements`), calls `splitwise::release_imported_row`, removes linked personal transactions via `delete_personal_transactions`, deletes splits and the expense row, and broadcasts `expense-deleted` notices + `group-expense:delete` changes.

## Step 3: Splitwise CSV preview and atomic import

1. **Preview (`POST /api/command/groups/:id/splitwise/preview`)**: [splitwise-import.js](../../../frontend/js/views/splitwise-import.js) reads a `.csv` file (`<= 512 KiB`) and posts `{ csv }`. `splitwise::preview` ([splitwise.rs](../../../command-service/rust/groups/splitwise.rs)) checks `require_admin`, parses up to 1,000 rows, normalizes Splitwise categories, hashes each row's `(date, description, raw category, cost, currency, sorted participant balance deltas)` with SHA-256 (`row_fingerprint`), and compares against `groups.splitwise_imported_rows` to return `expenses`, `payments`, `newRows`, `alreadyImportedRows`, per-currency `totals`, and `uncategorizedLabels`.
2. **Import (`POST /api/command/groups/:id/splitwise/import`)**: The user maps every CSV participant column to a distinct accepted group member and submits `{ csv, memberIds }` with an `X-Idempotency-Key`. Inside one transaction, `splitwise::import` skips already-imported fingerprints, inserts each new row through `add_expense_core(..., ExpenseSource::SplitwiseImport)` (creating `EXACT` expenses and `SETTLEMENT` rows), records fingerprints in `groups.splitwise_imported_rows`, and enqueues `FANOUT`. Re-importing a newer Splitwise export is therefore safely idempotent.

## Step 4: Single-payment debt settlement (`settle-plan`) and reversal

1. **Balance calculation**: `GET /api/query/groups/:id/balances` (and `groups/balance.rs` on Command) computes `net_balance = total_paid - total_owed` including all `SETTLEMENT` expenses, then runs `minimize_debts()` (`debt_plan.rs`) to produce simplified `(from, to, amount)` payment suggestions.
2. **Confirmed single payment (`POST /api/command/groups/:id/settle-plan`)**: [split.js](../../../frontend/js/views/split.js) sends `{ currency, all: false, payments: [{ fromUserId, toUserId, amount }] }` with a mandatory `X-Idempotency-Key`. `settlements::settle_plan` ([settlements.rs](../../../command-service/rust/groups/settlements.rs)):
   - Rejects batch (`all: true`) or multi-payment payloads (`400 Confirm exactly one payment at a time`).
   - Requires the caller to be either `fromUserId` or `toUserId` (`403 Only a settlement counterparty can record it`).
   - Locks the group, recomputes `minimize_debts(&bals)`, and requires an **exact match** on `(from, to, amount, currency)` — returning `409 Balances changed. Refresh and confirm the new payment.` if another bill or payment landed first.
   - Calls `write_payment()` -> `add_expense_core` with `split_type = "SETTLEMENT"`, `expense_category = "SETTLEMENT"`, and notifies the counterparty with a `debt-settled` (`SUCCESS`) notice.
3. **Legacy route (`POST /api/command/groups/:id/settle`)**: Still registered for API/test compatibility; takes `?fromUserId&toUserId` + `X-Idempotency-Key` and settles whatever current simplified debt exists between those two users.
4. **Settlement reversal**: Because a settlement is stored as a `groups.shared_expenses` row (`split_type = 'SETTLEMENT'`) whose split has `is_settled = false`, reversing a mistakenly recorded settlement uses the standard `DELETE /api/command/groups/:id/expenses/:settlementId` flow (with `X-Expense-Revision`). Deleting it removes both linked personal `SETTLEMENT` entries, restores the original group balances, and publishes `group-expense:delete` to every member.

## Failure cases and edge behavior

| Failure condition | Behavior |
|---|---|
| Concurrent edit with stale `X-Expense-Revision` | `409 Conflict`; UI preserves draft and shows conflict review banner (see [Follow Dinner](../00-start/follow-one-expense.md)). |
| `settle-plan` submitted after group balances shifted | `409 Balances changed. Refresh and confirm the new payment.` |
| Non-counterparty tries to record a settlement manually | `403 Only a settlement counterparty can record it`. |
| Group has historical mixed-currency expenses | `409 This group's historical expenses use different currencies and need review` on both reads and writes. |
| Trying to edit a group expense from personal Money log | Blocked by `require_personal_entry` (`groups.expense_transaction_links` exists). |
