[Understand Varavu](../README.md) / [Data layer](README.md) / [Previous · Transactions & locks](transactions-and-locks.md) / [Next · WAL & checkpoints](wal-and-checkpoints.md)

# Which indexes keep Varavu's reads fast, and how do you verify a query plan?

Varavu pairs standard B-tree indexes with partial indexes (`WHERE deleted_at IS NULL`, `WHERE read_at IS NULL`, `WHERE status = 'PENDING'`), expression indexes (`COALESCE(expense_date, created_at)`), unique integrity indexes, and Generalized Inverted Index (GIN) trigram (`pg_trgm`) indexes so the read paths in `query-service` and background jobs in `command-service` avoid full table scans even as tables grow to hundreds of thousands of rows.

Every performance index is checked into `db-init/` (notably [011_performance_indexes.sql](../../../db-init/011_performance_indexes.sql), [012](../../../db-init/012_splitwise_compatibility.sql), [013](../../../db-init/013_transaction_search.sql), [020](../../../db-init/020_owned_recovery_constraint.sql), [026](../../../db-init/026_outbox_delivery.sql), and [028](../../../db-init/028_change_events.sql)) so a rebuilt database never silently loses an index that used to exist only in production.

```mermaid
flowchart LR
  Req["Incoming query"] --> QType{"Access pattern"}
  QType -->|"Ledger page / join"| LIdx["idx_transaction_user_deleted + idx_transaction_user_type_created + idx_expense_txn_links_entry"]
  QType -->|"Ledger text search (ILIKE '%text%')"| Trgm["idx_transaction_name_trgm + idx_transaction_description_trgm (GIN gin_trgm_ops)"]
  QType -->|"Snapshot pagination (user_id, id > $after)"| Snap["uq_transaction_entries_owner_id (user_id, id)"]
  QType -->|"Group feed & balances"| GIdx["idx_shared_expenses_group_effective_date + idx_shared_expenses_group_payer + uq_expense_splits_expense_user"]
  QType -->|"Outbox claim & change cursor replay"| AsyncIdx["outbox_eligible_idx (partial PENDING) + idx_change_events_user_id (user_id, id)"]
```

The diagram maps Varavu's five heaviest query shapes to the checked-in indexes that serve them.

## 1. Index inventory by access pattern

| Table | Index name | Type & key columns | Query it serves |
|---|---|---|---|
| `auth.users` | `idx_users_email`, `idx_users_username` (plus unique constraints) | B-tree `(email)`, `(username)` | Login, `/auth/me`, directory search, and duplicate checks. |
| `finance.transaction_entries` | `idx_transaction_user_deleted`, `idx_transaction_user_type_created` | B-tree `(user_id, deleted_at)`, `(user_id, type, created_at)` | Personal ledger filtering, date-range summaries, and analytics timelines ([011](../../../db-init/011_performance_indexes.sql)). |
| `finance.transaction_entries` | `uq_transaction_entries_owner_id` | Unique B-tree `(user_id, id)` | Owned recovery foreign key and `/query/ledger/snapshot` keyset predicate `WHERE user_id = $1 AND deleted_at IS NULL AND id > $2 ORDER BY id` ([020](../../../db-init/020_owned_recovery_constraint.sql)). |
| `finance.transaction_entries` | `idx_transaction_name_trgm`, `idx_transaction_description_trgm` | Partial GIN (`gin_trgm_ops`) `WHERE deleted_at IS NULL` | Substring search `t.name ILIKE '%q%' OR t.description ILIKE '%q%'` ([013](../../../db-init/013_transaction_search.sql)). |
| `finance.transaction_entries` | `idx_transaction_recovery_original` | Partial B-tree `(original_transaction_id) WHERE deleted_at IS NULL AND original_transaction_id IS NOT NULL` | Fast `SUM(amount)` check for linked refunds/reimbursements ([010](../../../db-init/010_transaction_accounting.sql)). |
| `finance.transaction_entries` | `transaction_entries_recurring_occurrence_uidx` | Unique B-tree `(recurring_source_id, scheduled_occurrence)` | Prevents duplicate recurring occurrences ([025](../../../db-init/025_recurring_occurrences.sql)). |
| `groups.expense_transaction_links` | `idx_expense_txn_links_entry` | B-tree `(transaction_entry_id)` | `LEFT JOIN` from ledger reads to shared expenses; without this, PostgreSQL seq-scanned ~350k link rows on every ledger request ([011](../../../db-init/011_performance_indexes.sql)). |
| `groups.shared_expenses` | `idx_shared_expenses_group_effective_date`, `idx_shared_expenses_group_recent`, `idx_shared_expenses_group_payer` | B-tree `(group_id, COALESCE(expense_date, created_at) DESC, id DESC)`, `(group_id, created_at DESC, id DESC)`, `(group_id, paid_by)` | Group expense feed ordering (`ORDER BY COALESCE(expense_date, created_at) DESC, id DESC`) and balance "paid" aggregation ([011](../../../db-init/011_performance_indexes.sql), [012](../../../db-init/012_splitwise_compatibility.sql)). |
| `groups.expense_splits` | `uq_expense_splits_expense_user` & `idx_expense_splits_expense_user` | Unique & B-tree `(shared_expense_id, user_id)` | Enforces one share per member per expense and speeds up `my_share` / balance joins ([011](../../../db-init/011_performance_indexes.sql), [015](../../../db-init/015_group_split_integrity.sql)). |
| `groups.expense_groups` | `uq_expense_groups_active_friend_pair` | Partial unique `(friend_pair) WHERE friend_pair IS NOT NULL AND NOT is_deleted` | One active 1-to-1 friend group per sorted user pair ([014](../../../db-init/014_friend_expenses.sql)). |
| `finance.notifications` | `idx_notifications_user_created`, `idx_notifications_user_unread` | B-tree `(user_id, created_at DESC)`, partial `(user_id, read_at) WHERE read_at IS NULL` | Inbox pagination and fast unread badge counts ([008](../../../db-init/008_group_admin_notifications.sql)). |
| `finance.outbox_events` | `outbox_eligible_idx`, `outbox_processed_retention_idx` | Partial B-tree `(next_attempt_at, id) WHERE status = 'PENDING'`, partial `(coalesce(processed_at, created_at), id) WHERE status = 'PROCESSED'` | Outbox claim batching and 30-day processed cleanup without scanning processed history ([026](../../../db-init/026_outbox_delivery.sql)). |
| `finance.change_events` | `idx_change_events_user_id`, `idx_change_events_created_at` | B-tree `(user_id, id)`, `(created_at)` | Per-account cursor catch-up (`WHERE user_id = $1 AND id > $cursor`) and 24-hour pruning ([028](../../../db-init/028_change_events.sql)). |
| `finance.subscriptions` | `subscriptions_source_uidx` | Unique B-tree `(source_entry_id)` | Links each detected subscription to its recurring source entry ([027](../../../db-init/027_subscription_sources.sql)). |

## 2. Subtle planner details in `query-service`

- **Keeping generic plans eligible for trigram indexes**: In [query-service/rust/ledger/entries.rs](../../../query-service/rust/ledger/entries.rs), the search clause is spliced dynamically as `(t.name ILIKE $6 OR t.description ILIKE $6)` only when `q` is present, instead of writing `($6 IS NULL OR t.name ILIKE $6 OR t.description ILIKE $6)`. Including `$6 IS NULL` in a prepared statement forces PostgreSQL's generic plan to fall back to a sequential or user-index scan instead of a Bitmap Index Scan over `idx_transaction_name_trgm` and `idx_transaction_description_trgm`.
- **Expression index parity**: `idx_shared_expenses_group_effective_date` indexes `(group_id, COALESCE(expense_date, created_at) DESC, id DESC)`. [query-service/rust/groups.rs](../../../query-service/rust/groups.rs) uses the exact same `ORDER BY COALESCE(expense_date, created_at) DESC, id DESC` so PostgreSQL can satisfy `LIMIT/OFFSET` directly from the index without an in-memory sort.
- **Partial index predicate matching**: Every partial index (`WHERE deleted_at IS NULL`, `WHERE status = 'PENDING'`, `WHERE read_at IS NULL`) is only chosen by the planner when the query's `WHERE` clause explicitly implies the same predicate.

## 3. Building indexes safely on a live database

Plain `CREATE INDEX` takes a `SHARE` lock that blocks all `INSERT`, `UPDATE`, and `DELETE` statements on the table until the build finishes. That is safe during initial `db-init` on an empty volume, **not** on a running primary:

- Always run `CREATE INDEX CONCURRENTLY` outside a transaction block on live databases (as done in [013_transaction_search.sql](../../../db-init/013_transaction_search.sql) and [020_owned_recovery_constraint.sql](../../../db-init/020_owned_recovery_constraint.sql)).
- If a concurrent index build is interrupted, PostgreSQL leaves an unusable catalog entry with `indisvalid = false` that still slows down writes. Both `013` and `020` explicitly check `pg_index.indisvalid` (and `013` drops invalid search indexes concurrently before retrying).

## 4. Reading an `EXPLAIN (ANALYZE, BUFFERS)` plan

Run plans on a disposable test database or the read-only replica—never run `EXPLAIN ANALYZE` on a modifying statement unless wrapped in `BEGIN; ... ROLLBACK;`.

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, name, amount, created_at
FROM finance.transaction_entries
WHERE user_id = '00000000-0000-0000-0000-000000000001'
  AND deleted_at IS NULL
  AND id > 0
ORDER BY id
LIMIT 201;
```

*Illustrative output (synthetic fixture—not a live production measurement):*

```text
Limit  (cost=0.42..14.85 rows=201 width=52) (actual time=0.041..0.210 rows=201 loops=1)
  Buffers: shared hit=18
  ->  Index Scan using uq_transaction_entries_owner_id on transaction_entries
        Index Cond: ((user_id = '00000000-0000-0000-0000-000000000001'::uuid) AND (id > 0))
        Filter: (deleted_at IS NULL)
        Rows Removed by Filter: 0
        Buffers: shared hit=18
Execution Time: 0.245 ms
```

Look for four signals in any plan:
1. **`Index Scan` / `Bitmap Index Scan` vs. `Seq Scan`** on large tables.
2. **`Rows Removed by Filter`**: A large number means the index matched too many rows and PostgreSQL had to fetch heap pages only to discard them.
3. **`Buffers: shared hit` vs. `shared read`**: `hit` was already in PostgreSQL's `512MB` `shared_buffers`; `read` required an OS page-cache or disk read.
4. **`Sort Method: external merge Disk`**: Indicates a sort spilled past `work_mem=8MB` ([postgres-primary.yaml](../../../k8s/infrastructure/postgres-primary.yaml)) onto temporary disk files.
