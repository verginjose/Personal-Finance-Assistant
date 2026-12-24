[Understand Varavu](../README.md) / [Data layer](README.md) / [Previous · PostgreSQL schema](postgres-schema.md) / [Next · Indexes & plans](indexes-and-plans.md)

# How do transactions and locks keep concurrent edits consistent?

Varavu uses PostgreSQL transactions (Atomicity, Consistency, Isolation, Durability—ACID) and explicit row-level locks (`FOR UPDATE`, `FOR SHARE`, and `FOR UPDATE SKIP LOCKED`) so concurrent edits to the same group, expense, refund, password, or outbox item serialize cleanly without lost updates, double-spent refunds, or deadlocks.

In this guide we trace the concrete **Dinner ₹500 → ₹700** update in group 42, expense 456 through every SQL statement and lock inside `update_expense`, then survey the other locking patterns across `auth-service`, `command-service`, and `query-service`.

```mermaid
sequenceDiagram
  participant Alex as "Alex (PUT 456, rev 7)"
  participant Asha as "Asha (PUT 456, rev 7)"
  participant PG as "PostgreSQL primary"
  Alex->>PG: "BEGIN"
  Alex->>PG: "idempotency::claim() (INSERT ON CONFLICT)"
  Alex->>PG: "SELECT ... FROM groups.expense_groups WHERE id=42 FOR UPDATE"
  Note over PG: "Alex holds row lock on group 42"
  Asha->>PG: "BEGIN + idempotency::claim()"
  Asha->>PG: "SELECT ... FROM groups.expense_groups WHERE id=42 FOR UPDATE"
  Note over Asha,PG: "Asha blocks waiting for group 42 lock"
  Alex->>PG: "SELECT ... FROM groups.shared_expenses WHERE id=456 FOR UPDATE (rev == 7)"
  Alex->>PG: "Soft-delete old personal rows, replace splits, UPDATE amount=700, revision=8"
  Alex->>PG: "INSERT personal rows, activity, change_events, outbox_events, idempotency response"
  Alex->>PG: "COMMIT (releases group 42 + expense 456 locks)"
  Note over Asha,PG: "Asha wakes up, acquires group 42 lock"
  Asha->>PG: "SELECT ... FROM groups.shared_expenses WHERE id=456 FOR UPDATE (sees revision 8!)"
  Asha->>PG: "check_revision(8, expected=7) -> 409 Conflict (ROLLBACK)"
```

The diagram shows how locking the parent group row (`groups.expense_groups`) serializes two concurrent edits to Dinner 456. Asha never observes a half-written split list and immediately sees revision 8 once Alex commits, triggering a clean HTTP `409 Conflict`.

## 1. Tracing Dinner ₹500 → ₹700 step by step

When Alex submits `PUT /api/command/groups/42/expenses/456` with `X-Expense-Revision: 7`, [command-service/rust/groups/expenses.rs](../../../command-service/rust/groups/expenses.rs) runs the entire business write inside **one** PostgreSQL transaction (`Read Committed` default isolation):

1. **`BEGIN` + `idempotency::claim()`** ([idempotency.rs](../../../command-service/rust/idempotency.rs)): Inserts `(user_id, idempotency_key, operation, request_hash, expires_at)` into `finance.idempotency_records`. If another request with the exact same key is already in flight, PostgreSQL blocks on the unique index until that transaction commits or aborts, then `SELECT ... FOR UPDATE` reads its outcome.
2. **Group-level serialization (`lock_group`)**: Executes `SELECT ... FROM groups.expense_groups WHERE id = 42 AND NOT is_deleted FOR UPDATE`. Every group write—adding, editing, or deleting expenses, settling debts, changing members, and asynchronous `fanout_expense`—acquires this exact parent row lock first. Because every group operation locks `expense_groups(id)` before touching child tables (`shared_expenses`, `expense_splits`, `expense_transaction_links`), two operations on group 42 cannot deadlock by locking child rows in opposite orders.
3. **Authorization + target row lock**: Checks `require_accepted_member()`, then runs `SELECT ... FROM groups.shared_expenses WHERE id = 456 AND group_id = 42 FOR UPDATE`, verifies `require_expense_editor()` and `check_revision(&old, Some(7))`, and checks that no non-payer split is already marked `is_settled`.
4. **Atomic mutation of splits and linked personal entries**:
   - Soft-deletes the old projected personal rows in `finance.transaction_entries` (`deleted_at = now()`) and removes old `groups.expense_transaction_links` and `groups.expense_splits`.
   - Runs `UPDATE groups.shared_expenses SET ..., amount = 700, revision = revision + 1 WHERE id = 456 RETURNING ...` (creating a new Multi-Version Concurrency Control, MVCC, tuple version at revision 8 while the old revision-7 tuple remains visible to concurrent readers until commit).
   - Inserts the new ₹350 / ₹350 `expense_splits`, inserts new personal `transaction_entries` and `expense_transaction_links`, appends an `EXPENSE_UPDATED` row to `activity.group_activities`, writes per-account rows into `finance.change_events` (stamped with `pg_current_xact_id()`), saves the JSON response into `finance.idempotency_records`, and inserts a `GROUP_CACHE` row into `finance.outbox_events` plus `SELECT pg_notify('pfa_outbox', '')`.
5. **`COMMIT`**: All of those writes become visible atomically—or none of them do if any constraint or validation fails. Notice what happens **after** `COMMIT`: Redis cache eviction (`evict_users`, `evict_group`), persisting user-facing rows into `finance.notifications` (`send_notices`), and Redis Pub/Sub live fan-out (`publish_changes`). Keeping external I/O (Redis) outside the database transaction prevents slow Redis calls from holding PostgreSQL row locks.

## 2. Every other locking pattern in Varavu

| Location | SQL lock / isolation | Why it exists |
|---|---|---|
| Login vs. password change ([sessions.rs](../../../auth-service/rust/auth/sessions.rs), [accounts.rs](../../../auth-service/rust/auth/accounts.rs)) | Login: `SELECT ... FROM auth.users WHERE email=$1 FOR SHARE`; Password change: `... FOR UPDATE` | Allows multiple logins for the same account to verify BCrypt concurrently (`FOR SHARE` is compatible with `FOR SHARE`), while blocking an in-flight old-password login from racing a password change (`FOR UPDATE`) and minting a JWT with the newly bumped `session_version`. |
| Personal update, patch, delete ([entries/operations.rs](../../../command-service/rust/entries/operations.rs)) | `SELECT ... FROM finance.transaction_entries WHERE id=$1 ... FOR UPDATE` | Serializes concurrent edits, version checks (`X-Entry-Version`), recovery checks, and goal allocation adjustments on the same entry. |
| Refunds & reimbursements ([entries/validation.rs](../../../command-service/rust/entries/validation.rs)) | `SELECT ... FROM finance.transaction_entries WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL FOR UPDATE` on the **original** expense | Prevents two simultaneous partial refunds (e.g., two ₹400 refunds on a ₹500 expense) from both reading `SUM(amount) = 0` and exceeding the original expense amount. |
| Bulk delete ([entries/operations.rs](../../../command-service/rust/entries/operations.rs)) | `SELECT id FROM finance.transaction_entries WHERE id = ANY($1) ... ORDER BY id FOR UPDATE` | Acquires all row locks in ascending primary-key order before deleting in request order (so clients can delete linked recoveries before their parent expense without deadlocking overlapping bulk batches). |
| Recurring scheduler ([jobs.rs](../../../command-service/rust/jobs.rs)) | `SELECT ... FROM finance.transaction_entries WHERE id=$1 AND recurring AND deleted_at IS NULL FOR UPDATE` + `ON CONFLICT (recurring_source_id, scheduled_occurrence) DO NOTHING` | Two `command-service` replicas run the hourly recurring job in parallel; the row lock serializes schedule advancement while the unique index guarantees at most one generated occurrence per billing date. |
| Outbox worker ([jobs.rs](../../../command-service/rust/jobs.rs)) | `SELECT id FROM finance.outbox_events WHERE status='PENDING' AND next_attempt_at <= now() ORDER BY next_attempt_at, id LIMIT 16 FOR UPDATE SKIP LOCKED` | Lets both `command-service` replicas claim disjoint batches of up to 16 pending events without blocking each other, setting a 2-minute `lease_token` and incrementing `attempt_count`. |
| Ledger snapshot pagination ([snapshot.rs](../../../query-service/rust/ledger/snapshot.rs)) | `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY` + `pg_current_snapshot()` check | Ensures each 200-row page sees a consistent MVCC snapshot without holding a transaction open across HTTP round-trips. |
| Schema migrations (`db-init/014`–`028`) | `SET LOCAL lock_timeout = '5s';` | Fails fast rather than piling up application queries behind an `ALTER TABLE` lock wait. |

## 3. Inspecting locks on a test database

On an authorized primary instance, you can inspect active locks and blocking PIDs without touching customer rows:

```sql
SELECT pid, state, wait_event_type, wait_event, pg_blocking_pids(pid) AS blockers, left(query, 80) AS query
FROM pg_stat_activity
WHERE datname = current_database() AND state <> 'idle'
ORDER BY query_start;
```

An empty `blockers` array (`{}`) means no session is waiting on a lock. A persistent blocker indicates an open transaction holding a row or table lock longer than expected.
