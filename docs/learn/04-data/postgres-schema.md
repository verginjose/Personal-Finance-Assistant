[Understand Varavu](../README.md) / [Data layer](README.md) / [Previous · Overview](README.md) / [Next · Transactions & locks](transactions-and-locks.md)

# How are Varavu's tables, constraints, and migrations organized in PostgreSQL?

Varavu organizes its PostgreSQL 15 database (`pfa`) into four schemas—`auth`, `finance`, `groups`, and `activity`—enforces money precision, currency whitelists, category catalogs, and cross-table ownership directly in SQL `CHECK` and `FOREIGN KEY` constraints, and separates database access into four least-privilege roles (`pfa_auth`, `pfa_command`, `pfa_query`, `pfa_grafana`) plus a replication role (`pfa_replicator`) and socket-only admin (`pfa_admin`).

Schema evolution lives in `db-init/` (28 numbered SQL files plus one replication HBA script). Because PostgreSQL's `/docker-entrypoint-initdb.d` runs only when `PGDATA` is empty, live upgrades apply each new numbered migration explicitly on `postgres-primary` with short lock timeouts and `NOT VALID` constraints where safe.

```mermaid
erDiagram
  "auth.users" ||--o{ "finance.transaction_entries" : "user_id"
  "auth.users" ||--o{ "finance.category_budgets" : "user_id"
  "auth.users" ||--o{ "finance.savings_goals" : "user_id"
  "auth.users" ||--o{ "finance.subscriptions" : "user_id"
  "auth.users" ||--o{ "groups.group_members" : "user_id"
  "finance.transaction_entries" ||--o{ "finance.transaction_entries" : "original_transaction_id (refunds)"
  "finance.transaction_entries" ||--o{ "finance.transaction_entries" : "recurring_source_id"
  "finance.savings_goals" ||--o{ "finance.transaction_goal_allocations" : "goal_id"
  "finance.transaction_entries" ||--o{ "finance.transaction_goal_allocations" : "transaction_id"
  "groups.expense_groups" ||--o{ "groups.group_members" : "group_id"
  "groups.expense_groups" ||--o{ "groups.shared_expenses" : "group_id"
  "groups.expense_groups" ||--o{ "activity.group_activities" : "group_id"
  "groups.shared_expenses" ||--o{ "groups.expense_splits" : "shared_expense_id"
  "groups.shared_expenses" ||--o{ "groups.expense_transaction_links" : "shared_expense_id"
  "finance.transaction_entries" ||--o{ "groups.expense_transaction_links" : "transaction_entry_id"
```

The entity-relationship diagram shows the core tables and foreign-key relationships across all four schemas. Personal entries link back to shared expenses through `groups.expense_transaction_links` and to savings goals through `finance.transaction_goal_allocations`.

## 1. Four schemas and their tables

Defined in [006z_application_baseline.sql](../../../db-init/006z_application_baseline.sql) and extended through [028_change_events.sql](../../../db-init/028_change_events.sql):

| Schema | Tables | Ownership & purpose |
|---|---|---|
| `auth` | `users` | Account identity (`id UUID`, unique `email`, unique `username`, BCrypt `password`, `role`, `enabled`, `account_non_locked`, `profile_picture`, `default_currency`). Owned by `auth-service`; read by `command-service` and `query-service` for display names and avatars. |
| `finance` | `transaction_entries`, `category_budgets`, `savings_goals`, `transaction_goal_allocations`, `subscriptions`, `idempotency_records`, `outbox_events`, `notifications`, `change_events` | Personal ledger entries (soft-deleted via `deleted_at`), planning entities, idempotency claims/tombstones, outbox work queue, user inbox notifications, and live sync cursor log. |
| `groups` | `expense_groups`, `group_members`, `shared_expenses`, `expense_splits`, `expense_transaction_links`, `splitwise_imports`, `splitwise_import_rows` | Shared groups and 1-to-1 friend groups (`friend_pair uuid[]`), member invite status/roles, shared expenses (with `revision`), per-member splits, projections linking shared expenses to personal `transaction_entries`, and Splitwise CSV deduplication tables. |
| `activity` | `group_activities` | Human-readable group audit timeline (`GROUP_CREATED`, `MEMBER_ADDED`, `MEMBER_REMOVED`, `ADMIN_CHANGED`, `EXPENSE_ADDED`, `EXPENSE_UPDATED`, `EXPENSE_DELETED`, `SETTLEMENT_RECORDED`). |

## 2. Database-enforced financial invariants

Varavu does not rely solely on Rust validation; PostgreSQL enforces critical invariants even if an ad-hoc script or older pod writes a row:

- **Exact decimal money & 19 currencies** ([019_ledger_money_constraints.sql](../../../db-init/019_ledger_money_constraints.sql), [015_group_split_integrity.sql](../../../db-init/015_group_split_integrity.sql)): Monetary columns are `numeric(12,2)`. `CHECK` constraints enforce `amount BETWEEN 0.01 AND 9999999999.99` (or `0` to `9999999999.99` for `expense_splits`), `scale(amount) <= 2`, and membership in the 19 supported ISO currency codes (`INR`, `USD`, `EUR`, `GBP`, `AED`, `AUD`, `CAD`, `CHF`, `CNY`, `SGD`, `HKD`, `NZD`, `SEK`, `ZAR`, `BRL`, `MXN`, `THB`, `MYR`, `PHP`).
- **Same-owner recovery foreign key** ([020_owned_recovery_constraint.sql](../../../db-init/020_owned_recovery_constraint.sql)): A composite unique index on `(user_id, id)` backs `FOREIGN KEY (user_id, original_transaction_id) REFERENCES finance.transaction_entries (user_id, id)` so a `REFUND` or `REIMBURSEMENT` can never link across user accounts.
- **Canonical friend pairs** ([014_friend_expenses.sql](../../../db-init/014_friend_expenses.sql)): `friend_pair` enforces a sorted two-element UUID array (`friend_pair[1] < friend_pair[2]`) with a partial unique index `WHERE friend_pair IS NOT NULL AND NOT is_deleted`, guaranteeing at most one active friend ledger per pair of users.
- **One split per user per expense** ([015_group_split_integrity.sql](../../../db-init/015_group_split_integrity.sql)): `uq_expense_splits_expense_user` prevents duplicate shares.
- **Recurrence & occurrence identity** ([025_recurring_occurrences.sql](../../../db-init/025_recurring_occurrences.sql)): Ensures non-recurring rows have `NULL` `recurring_period` and `next_run_date`, active recurring rows have a future `next_run_date`, and `(recurring_source_id, scheduled_occurrence)` is unique so concurrent recurring workers cannot double-post a bill.
- **Expanded category catalog** ([010](../../../db-init/010_transaction_accounting.sql), [012](../../../db-init/012_splitwise_compatibility.sql), [024_bengaluru_expense_categories.sql](../../../db-init/024_bengaluru_expense_categories.sql)): Explicit `CHECK` lists on `transaction_entries.category`, `category_budgets.expense_category`, and `shared_expenses.expense_category`.
- **UTC timestamp convention**: Columns use `timestamp without time zone` and are interpreted as UTC by both Rust services ([docs/offline-ledger-reliability.md](../../offline-ledger-reliability.md)).

## 3. How the 28 `db-init` scripts work on fresh vs. live databases

On a fresh empty volume, `postgres-primary` mounts the `postgres-init` ConfigMap at `/docker-entrypoint-initdb.d` ([postgres-primary.yaml](../../../k8s/infrastructure/postgres-primary.yaml)) and executes every file in lexicographical order:

- `001`–`005`: Schema creation (`auth`, `finance`, `groups`, `activity`) and removal of legacy `pgvector`.
- `006_replication_hba.sh`: Appends replication rules for local bootstrap.
- `006z_application_baseline.sql`: Full DDL snapshot at the `014` baseline (`pg_trgm` extension, all core tables, primary keys, indexes, and foreign keys).
- `007`–`028`: Incremental, idempotent migrations (`IF NOT EXISTS`, `ADD COLUMN IF NOT EXISTS`) covering admin roles and notifications (`008`), activity types (`009`), transaction accounting (`010`), performance indexes (`011`), Splitwise imports and row dedupe (`012`, `022`, `023`), trigram search (`013`), friend groups (`014`), split integrity (`015`), expense creator (`016`), operation idempotency and expiry (`017`, `018`), money constraints (`019`), owned recovery FK (`020`), expense revisions (`021`), Bengaluru categories (`024`), recurring occurrences (`025`), outbox delivery leases (`026`), subscription sources (`027`), and change events (`028`).

Notice two production-safe migration patterns used across `014`–`028`:
1. **`SET LOCAL lock_timeout = '5s';`**: Prevents an `ALTER TABLE` waiting on a long query from blocking all incoming traffic behind an `ACCESS EXCLUSIVE` lock queue.
2. **`ADD CONSTRAINT ... NOT VALID`**: Enforces new rules immediately on every new `INSERT`/`UPDATE` without taking a full-table-scan `ACCESS EXCLUSIVE` lock on existing rows during deployment.

## 4. Roles, TLS, and `pg_hba.conf`

[k8s/config/infra/postgres-security.yaml](../../../k8s/config/infra/postgres-security.yaml) enforces strict network and authentication boundaries:

- `hostnossl all all 0.0.0.0/0 reject` and `hostnossl all all ::/0 reject`: Plaintext TCP connections are refused outright.
- `hostssl replication pfa_replicator 10.42.0.0/16 scram-sha-256`: Only the replication user may open streaming replication connections over TLS from the pod CIDR.
- `hostssl all pfa_auth,pfa_command,pfa_query,pfa_grafana 10.42.0.0/16 scram-sha-256`: Application services connect over TLS (`PGSSLMODE=verify-full`) using SCRAM-SHA-256 credentials scoped to their role.
- `local all pfa_admin peer map=pfa-local`: Superuser/admin access stays on the local Unix socket inside the pod (UID 999 mapped to `pfa_operator` → `pfa_admin` via `pg_ident.conf`).
