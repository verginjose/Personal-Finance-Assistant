[Understand Varavu](../README.md) / [Async](README.md) / [Previous · Acks, retries and DLX](acks-retries-dlx.md) / [Next · Receipt storage](receipt-storage.md)

# How do recurring transactions, subscription detection, and daily cleanup stay idempotent?

Every `command-service` instance spawns four background tasks in `jobs::spawn_all` ([jobs.rs](../../../command-service/rust/jobs.rs)): `recurring`, `outbox`, `maintenance`, and `subscription_refresh`. Because Kubernetes runs two `command-service` replicas by default, every scheduled task relies on PostgreSQL row locks (`FOR UPDATE`) and unique database constraints so concurrent workers never double-post a bill or duplicate a subscription.

This guide covers the three non-outbox scheduled workers (`recurring`, `subscription_refresh`, and `maintenance`) along with the calendar-clamping rules in [schedule.rs](../../../command-service/rust/schedule.rs) and reconciliation logic in [subscriptions.rs](../../../command-service/rust/subscriptions.rs).

```mermaid
flowchart TB
  Start["command-service startup: jobs::spawn_all()"]
  Start --> Rec["recurring() — every 3600s"]
  Start --> Sub["subscription_refresh() — startup + every 24h"]
  Start --> Maint["maintenance() — every 24h"]
  Start --> Out["outbox() — LISTEN + 5s poll"]

  Rec -->|"FOR UPDATE + ON CONFLICT DO NOTHING"| TE["finance.transaction_entries"]
  Rec -->|"Same tx"| OB["finance.outbox_events + notifications + change_events"]
  Sub -->|"FOR UPDATE + ON CONFLICT (source_entry_id)"| Subs["finance.subscriptions"]
  Maint -->|"Retention DELETE / expiry UPDATE"| Prune["idempotency_records, notifications (30d), change_events (24h)"]
```

The diagram shows the four Tokio tasks started by `command-service` in [jobs.rs](../../../command-service/rust/jobs.rs). Actual occurrence counts and backlog metrics are observable via Prometheus (`recurring.occurrences`, `recurring.backlogged_sources`) on a running cluster.

## 1. Recurring transactions (`recurring` + `schedule.rs`)

The `recurring` loop ticks every **3,600 seconds** (1 hour) with `MissedTickBehavior::Skip`. Each pass pages through due source rows (`WHERE recurring AND deleted_at IS NULL AND next_run_date <= now()`) in batches of 500 IDs (up to 100 batches per pass).

For each source ID, `process_source` runs inside a PostgreSQL transaction:

1. **Row lock:** Locks the source row with `FOR UPDATE` so a concurrent replica or an in-flight user edit serializes cleanly.
2. **Safety guards:** Refuses to auto-generate (logging `"recurring transaction requires operator review"`) if the currency is unsupported, the `transaction_kind`/category does not support recurrence, `created_at.date() >= due.date()`, or the row is linked to a group expense (`groups.expense_transaction_links`) or goal allocation (`finance.transaction_goal_allocations`).
3. **Bounded catch-up:** Loops up to **32 occurrences per transaction** while `due <= now`. If more occurrences remain after 32, `next_run_date` is saved at the 33rd date and the `recurring.backlogged_sources` counter increments so the next hourly pass continues without holding a giant lock.
4. **Calendar clamping (`schedule::advance`):** In [schedule.rs](../../../command-service/rust/schedule.rs), `DAILY` adds 1 day and `WEEKLY` adds 7 days. `MONTHLY` and `YEARLY` advance from the first of the month and restore the original anchor day (`created_at.date().day()`), clamping only when a target month is shorter. For example, an anchor of `2024-01-31` produces `2024-02-29`, then restores to `2024-03-31`, then `2024-04-30`; a leap-day yearly anchor `2020-02-29` advances to `2021-02-28`, `2022-02-28`, and restores to `2024-02-29`.
5. **Idempotent insert:** Inserts each generated child row (`recurring = false`) with `recurring_source_id = <source_id>` and `scheduled_occurrence = <due_date>` using `ON CONFLICT (recurring_source_id, scheduled_occurrence) DO NOTHING RETURNING id` (backed by unique index `transaction_entries_recurring_occurrence_uidx` from [025_recurring_occurrences.sql](../../../db-init/025_recurring_occurrences.sql)). Even if a previously generated occurrence was soft-deleted (`deleted_at IS NOT NULL`) and `next_run_date` was rewound, the unique constraint prevents duplicate recreation.
6. **Atomic side effects:** Only when `INSERT ... RETURNING id` actually creates a row does `process_source` insert a `CREATE` outbox row, an `INFO` notification (`recurring-processed`), and a `change_events` row (`entity='transaction'`, `operation='create'`), followed by `SELECT pg_notify('pfa_outbox', '')` and `UPDATE ... SET next_run_date = $2`. Live Redis Pub/Sub notifications and change frames are published **after** `tx.commit()`.
7. **Error isolation:** If one source ID fails, `process_recurring` logs the error and continues to later IDs; the failed row is retried on the next hourly pass, never in a tight loop.

## 2. Subscription reconciliation (`subscription_refresh` + `subscriptions.rs`)

`subscription_refresh` runs once at startup and every **24 hours** thereafter, paging through recurring expenses (`type='EXPENSE'`) and existing rows in `finance.subscriptions` (200 IDs per batch).

`subscriptions::reconcile` ([subscriptions.rs](../../../command-service/rust/subscriptions.rs)) locks the source entry with `FOR UPDATE` and keeps `finance.subscriptions` aligned (using unique index `subscriptions_source_uidx` from [027_subscription_sources.sql](../../../db-init/027_subscription_sources.sql)):

- **Preserves manual user overrides:** Columns `name_locked`, `amount_locked`, and `period_locked` protect manual renames, amount edits, currency edits, and cadence overrides from being overwritten when the underlying transaction changes.
- **Protects legacy unlinked subscriptions:** If no linked subscription exists yet, `newly_created` is `false`, and the user already has an unlinked legacy subscription (`source_entry_id IS NULL`) in the same currency, reconciliation skips rediscovery so a renamed or dismissed legacy row is not duplicated.
- **Disables cleanly:** When a source entry stops recurring or is soft-deleted, reconciliation sets `source_enabled = false` rather than deleting user history.

## 3. Daily maintenance (`maintenance`)

Every 24 hours, `maintenance` prunes bounded tables:

| Table | Retention / rule | Why it is selective |
|---|---|---|
| `finance.idempotency_records` (short-lived) | Deleted after **24 hours** | Excludes durable offline/group/OCR/planning/notification keys (`varavu-offline:`, `ocr-confirm:`, `ocr-batch:`, `varavu-group:`, `notification.observed`, `planning.*`, `group.expense.*`) |
| `finance.idempotency_records` (durable keys) | When `expires_at <= now()`, clears `response` and `transaction_id` to `NULL` instead of deleting the row | Preserves replay-deduplication keys while shrinking stored payload bytes |
| `finance.notifications` | Deleted after **30 days** | Keeps inbox queries fast |
| `finance.change_events` | Deleted after **24 hours** | Keeps cursor replay bounded; older cursors receive `resync-required` (see [SSE and reconnect](sse-and-reconnect.md)) |

## Worked example: leap-year catch-up across two replicas

Suppose a monthly rent entry created on `2024-01-31` has `next_run_date = 2024-02-29`, and the laptop was powered off until `2024-04-30`. When both `command-service` replicas start and run their hourly pass simultaneously:

1. Replica A and Replica B both select the source ID and execute `SELECT ... FOR UPDATE`. Replica A acquires the lock first; Replica B blocks until Replica A commits.
2. Replica A loops through `2024-02-29`, `2024-03-31`, and `2024-04-30` (3 occurrences), inserts 3 child entries, 3 outbox rows, 3 `recurring-processed` notifications, and 3 `change_events`, advances `next_run_date` to `2024-05-31`, and commits.
3. Replica B unblocks, re-reads the committed row with `next_run_date = 2024-05-31 > now()`, sees nothing due, commits, and returns `Ok(None)`. Result: exactly 3 entries, 3 notifications, zero duplicates.

## Realistic failure case: a source transaction edited into a daily schedule two months in the past

If a recurring source is edited to `DAILY` with `next_run_date` 61 days in the past, one hourly pass will not generate all 61 rows at once:

- Pass 1 commits the first **32** occurrences, updates `next_run_date` forward by 32 days, and increments `recurring.backlogged_sources`.
- Pass 2 (one hour later) commits the remaining **29** occurrences and clears the backlog.
- If a user edits the source row while Pass 1 is running, the `FOR UPDATE` lock forces the worker to wait for the edit commit and use the updated amount/period (verified by the ignored PostgreSQL test `worker_uses_locked_row_and_catches_up_in_bounded_transactions` in [jobs.rs](../../../command-service/rust/jobs.rs)).

## Safe read-only verification

Run the pure unit tests for calendar clamping without a database:

```bash
cargo test --locked --manifest-path command-service/Cargo.toml --lib schedule::tests
```

On a live cluster, inspect due recurring sources and recent notifications without modifying data:

```bash
DB_USER=$(sed -n 's/^DB_USER=//p' .env); DB_NAME=$(sed -n 's/^DB_NAME=//p' .env)
kubectl -n pfa exec postgres-primary-0 -c postgres -- \
  psql -U "$DB_USER" -d "$DB_NAME" -c \
  "SELECT count(*) AS due_sources FROM finance.transaction_entries WHERE recurring AND deleted_at IS NULL AND next_run_date <= now();"
```
