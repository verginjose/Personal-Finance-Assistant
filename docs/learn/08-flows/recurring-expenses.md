[Understand Varavu](../README.md) / [End-to-end flows](README.md) / [Previous · Budgets, goals, and analytics](budgets-goals-and-analytics.md) / [Next · Receipt OCR pipeline](receipt-ocr-pipeline.md)

# How do recurring entries, catch-up jobs, and subscriptions work?

When you mark a standard income or expense entry as recurring (`DAILY`, `WEEKLY`, `MONTHLY`, or `YEARLY`), `command-service` computes its `next_run_date` and reconciles a tracking row in `finance.subscriptions` (for reportable expenses). An hourly background worker in [jobs.rs](../../../command-service/rust/jobs.rs) locks due templates with `FOR UPDATE`, generates up to 32 missed occurrences per pass using a database uniqueness constraint to prevent duplicates across replicas, and sends a `recurring-processed` notification plus live ledger refresh for every generated entry.

Users manage tracked recurring bills on `/subscriptions` ([subscriptions.js](../../../frontend/js/views/subscriptions.js)), where editing fields locks them against automatic overwrite and deactivating hides the tracker without deleting the underlying ledger entries.

```mermaid
sequenceDiagram
  participant Worker as "jobs::recurring (hourly)"
  participant PG as "PostgreSQL Primary"
  participant Outbox as "jobs::outbox"
  participant Redis as "Redis (gen + wal + pubsub)"
  participant UI as "Client (subscriptions.js / transactions.js)"
  Worker->>PG: "SELECT id FROM transaction_entries WHERE recurring AND next_run_date <= now() LIMIT 500"
  Worker->>PG: "BEGIN + SELECT ... WHERE id=$1 FOR UPDATE"
  loop "Up to 32 missed dates (due <= now)"
    Worker->>PG: "INSERT transaction_entries (recurring_source_id, scheduled_occurrence) ON CONFLICT DO NOTHING"
    Worker->>PG: "INSERT outbox_events (CREATE) + notifications (recurring-processed) + change_events"
  end
  Worker->>PG: "pg_notify('pfa_outbox') + UPDATE next_run_date=$due + COMMIT"
  Worker->>Redis: "publish_notification + publish_changes"
  Outbox->>Redis: "publish_tokens (WAL + generation)"
  Redis-->>UI: "SSE recurring-processed notice + transaction:create change"
```

Because every generated occurrence carries `(recurring_source_id, scheduled_occurrence)` with `ON CONFLICT DO NOTHING` and runs inside a row-locked transaction, two `command-service` replicas running the hourly pass simultaneously still commit at most one entry per billing date.

## Step 1: Creating or editing a recurring entry

1. **Eligibility rules** (`validation::rules` in [validation.rs](../../../command-service/rust/entries/validation.rs)):
   - Only `STANDARD` entries with reportable categories can recur (`supports_recurrence`). Transfers, investments, refunds, reimbursements, and movement categories (`GOAL`, `SETTLEMENT`, etc.) return `400 Only standard income and expense entries can recur`.
   - `recurringPeriod` must be one of `DAILY`, `WEEKLY`, `MONTHLY`, `YEARLY`.
2. **Initial schedule**: `operations::insert` ([operations.rs](../../../command-service/rust/entries/operations.rs)) calls `schedule::after(created, created, period)` ([schedule.rs](../../../command-service/rust/schedule.rs)) to set `next_run_date` at `00:00:00` of the next billing date (preserving end-of-month clamping, e.g., Jan 31 -> Feb 29 -> Mar 31 -> Apr 30).
3. **Immediate subscription reconciliation**: After `tx.commit()`, if the entry is a recurring reportable `EXPENSE`, `entries::create` calls `subscriptions::reconcile(&a.db, row.id, true)` ([subscriptions.rs](../../../command-service/rust/subscriptions.rs)) to create or update its `finance.subscriptions` tracker. Editing or deleting a recurring entry likewise triggers `reconcile_subscription`.

## Step 2: Hourly recurring catch-up worker (`jobs::recurring`)

Spawned at startup by `jobs::spawn_all` in [command-service/rust/jobs.rs](../../../command-service/rust/jobs.rs):
1. **Cadence**: Runs every **3,600 seconds** (`MissedTickBehavior::Skip`), scanning active due rows in ascending `id` batches of 500 (capped at 100 batches per pass).
2. **Row-level guard (`process_source`)**:
   - Locks the source row `FOR UPDATE` (`WHERE id=$1 AND recurring AND deleted_at IS NULL`).
   - Re-verifies supported currency, `supports_recurrence`, `created_at.date() < due.date()`, and that the row is not linked to a group expense (`groups.expense_transaction_links`) or goal allocation (`finance.transaction_goal_allocations`). Invalid legacy rows log `"recurring transaction requires operator review"` and are skipped without crashing the pass.
3. **Bounded catch-up loop (max 32 occurrences per transaction)**:
   - Advances `due` via `schedule::advance(due.date(), current.created_at.date(), period)` until `due > now` or 32 iterations complete.
   - Inserts the child row (`recurring = false`, `recurring_source_id = id`, `scheduled_occurrence = due::date`) with `ON CONFLICT (recurring_source_id, scheduled_occurrence) DO NOTHING RETURNING id`. Even if a user soft-deleted a previously generated occurrence, the unique constraint prevents recreating it on replay.
   - For each newly inserted `entry_id`, inserts `finance.outbox_events` (`CREATE`), `finance.notifications` (`event = "recurring-processed"`), and `finance.change_events` (`transaction:create`).
   - Calls `SELECT pg_notify('pfa_outbox', '')`, updates `next_run_date = due`, and commits.
4. **Metrics & live push**: Increments `recurring.occurrences` (and `recurring.backlogged_sources` if `due <= now` after 32 occurrences, leaving the remainder for the next pass), then publishes the committed notifications and change events via Redis Pub/Sub.

## Step 3: Startup and daily subscription reconciliation (`jobs::subscription_refresh`)

A separate Tokio task in [jobs.rs](../../../command-service/rust/jobs.rs) runs `refresh_subscriptions` immediately on pod startup and every **24 hours** thereafter:
- Pages through `finance.transaction_entries` (`LIMIT 200` by `id`) matching either active recurring expenses or any entry referenced by `finance.subscriptions.source_entry_id`.
- Calls `subscriptions::reconcile(&a.db, source, false)` to keep `next_charge_date`, `days_until_charge`, and `source_enabled` aligned with the underlying recurring source.

## Step 4: Viewing, editing, and deactivating subscriptions

1. **Reading (`GET /api/query/subscriptions`)**: `planning::subscriptions` ([planning/mod.rs](../../../query-service/rust/planning/mod.rs)) selects active, source-enabled rows from `finance.subscriptions` ordered by `next_charge_date - local_today` (using `?tzOffsetMinutes`), adding friendly alert strings (`"Charging today!"`, `"Charge in N day(s)"`). On the client, [subscriptions.js](../../../frontend/js/views/subscriptions.js) recomputes countdowns directly from `nextChargeDate` (`daysUntilDate`), renders the monthly/yearly cost summary, a "Due this week" callout, a calendar month strip, and sort modes (`Next charge`, `Daily cost`, `Monthly cost`).
2. **Editing (`PUT /api/command/subscriptions/:id`)**: `subscriptions::update_subscription` ([planning/subscriptions.rs](../../../command-service/rust/planning/subscriptions.rs)) locks the row `FOR UPDATE`, validates `name` (`<=100`), positive `amount`, and `period`, recalculates `next_charge_date` if `period` changed, and sets field lock flags (`name_locked`, `amount_locked`, `period_locked`) so future daily reconciliation passes preserve the user's manual overrides. Emits `subscription:update` and evicts user caches.
3. **Deactivating (`DELETE /api/command/subscriptions/:id/deactivate`)**: Sets `active = false` on `finance.subscriptions` (`200 OK`) and emits `subscription:delete`. As the confirmation modal states, `"stays in your Money log; it just stops appearing here"` — deactivating a subscription does not delete or disable the underlying `finance.transaction_entries` row.

## Failure cases and edge behavior

| Failure condition | Behavior |
|---|---|
| Two `command-service` replicas run `process_recurring` at the same instant | `SELECT ... FOR UPDATE` serializes the two workers on the same source ID; the second sees the updated `next_run_date > now` and exits as a no-op (`ON CONFLICT` provides a second line of defense). |
| Source entry has >32 missed daily occurrences (e.g. after long downtime) | Commits 32 occurrences per hourly pass, records `recurring.backlogged_sources`, and continues catching up cleanly without holding long DB locks. |
| Single recurring row fails mid-pass | Error is logged with `id` and skipped until the next hourly tick so one bad row cannot block other users' recurring schedules. |
| Calling `GET /api/query/recurring` directly | Returns all active `recurring = true` entries unpaged (legacy API compatibility); the web UI reads `GET /api/query/subscriptions` instead. |
