[Understand Varavu](../README.md) / [End-to-end flows](README.md) / [Previous · Dashboard load](dashboard-load.md) / [Next · Personal entry lifecycle](personal-entry-lifecycle.md)

# How do Money log pagination, search, timezone boundaries, and CSV export work?

The Money log (`/transactions`) queries `GET /api/query/entries` (or `GET /api/query/search` when a search term `q` is present), translating local calendar dates into half-open Coordinated Universal Time (UTC) timestamps `[startUtc, endUtc)` so day boundaries match the user's device timezone rather than the server clock. Comma-Separated Values (CSV) export streams all active rows directly from PostgreSQL over `GET /api/query/entries/export` without buffering the whole ledger in memory.

This flow powers day-to-day auditing, filtering, and reconciliation in [transactions.js](../../../frontend/js/views/transactions.js) and shares its SQL query builder with single-entry lookups (`GET /query/entries/:id`) and goal contribution history.

```mermaid
flowchart LR
  UI["transactions.js (filters, q, page, dates)"] --> Bounds["ledger-time.js reportBounds()"]
  Bounds --> API["api.js (consistency=primary or local ledger)"]
  API --> Qry["query-service ledger::entries()"]
  Qry --> PG["PostgreSQL finance.transaction_entries + group links"]
  Qry --> Cur["currency::decorate() (amountDefault)"]
  Cur --> UI
  UI -- "Export CSV button" --> Exp["GET /api/query/entries/export"]
  Exp --> Stream["tokio::mpsc(2) -> Body::from_stream text/csv"]
```

Both `GET /query/entries` and `GET /query/search` execute `ledger::entries` in [entries.rs](../../../query-service/rust/ledger/entries.rs), which joins optional group projection metadata (`group_id`, `group_name`, `total_amount`, `my_share`) and excludes soft-deleted rows (`deleted_at IS NULL`).

## Step 1: Timezone boundaries and filter parameters

1. **Client date conversion**: Whenever a view passes `startDate` / `endDate` (such as `2026-12-01`), `api.get()` runs `reportBounds(params)` in [ledger-time.js](../../../frontend/js/utils/ledger-time.js) to attach exact UTC instants (`startUtc`, `endUtc`) and `tzOffsetMinutes` (`-new Date().getTimezoneOffset()`).
2. **Half-open server range**: `query-service` parses bounds via `dates(p, true)` ([query-service/rust/request.rs](../../../query-service/rust/request.rs)) and filters with `t.created_at >= $4 AND t.created_at < $5`. Using `< end` instead of `<=` avoids missing or double-counting entries at midnight `23:59:59.999` across timezone offsets.
3. **Supported filters in `ledger::entries`**:
   - `page` (0-indexed) and `size` (default `20`, bounded by `paging(p, 20)`)
   - `type` / `transactionType`: validated against `INCOME` or `EXPENSE` (`400 Invalid transaction type` otherwise)
   - `category` / `categoryName`: validated against `CATEGORIES` (`400 Invalid category` otherwise)
   - `currency`: exact 3-letter currency filter
   - `groupId`: matches `EXISTS` in `groups.expense_transaction_links` joined to `groups.shared_expenses`
   - `reportable=true`: restricts rows to `REPORTABLE` (excluding transfers, investments, and movement categories) and maps `REFUND`/`REIMBURSEMENT` under `report_type = 'EXPENSE'`
   - `q`: required on `/query/search` (`400` if omitted); applies `(t.name ILIKE $6 OR t.description ILIKE $6)`

## Step 2: Trigram search, ordering, and currency decoration

1. **Index-friendly search SQL**: Notice a subtle optimization in [entries.rs](../../../query-service/rust/ledger/entries.rs): when `q` is present, the SQL embeds `(t.name ILIKE $6 OR t.description ILIKE $6)` directly instead of `($6 IS NULL OR ...)`, allowing PostgreSQL's generic query planner to use the partial trigram (`pg_trgm`) indexes on `finance.transaction_entries`.
2. **Deterministic pagination**: Rows are sorted by `ORDER BY t.created_at DESC, t.id DESC LIMIT $12 OFFSET $13`. Including `t.id DESC` as a tie-breaker prevents duplicate or skipped rows across pages when multiple entries share a timestamp (such as CSV bulk imports or recurring batches).
3. **Joined group context & default-currency conversion**: Each row `LEFT JOIN`s `groups.expense_transaction_links`, `groups.shared_expenses`, `groups.expense_groups`, and `groups.expense_splits` (for `t.user_id`) so shared-bill projections display their group badge, full bill `totalAmount`, and `myShare`. Next, `currency::decorate` populates `amountDefault` in the user's reporting currency.
4. **Total count**: A companion `SELECT count(*) FROM finance.transaction_entries t WHERE <filter>` returns `totalElements` and `totalPages` in the Spring-compatible page envelope (`content`, `totalElements`, `totalPages`, `number`, `size`).

## Step 3: Primary consistency vs offline local ledger

- **Online web reads**: In [api.js](../../../frontend/js/utils/api.js), `isPersonalRead` automatically appends `consistency=primary` for `/query/entries`, `/query/search`, `/query/summary`, and `/query/entries/:id` when not running on Android's native SQLCipher ledger, ensuring freshly edited personal entries never read stale replica state.
- **Offline / local projection**: On Android (`offline-ledger.js`) or unlocked Web offline mode (`web-ledger.js`), `pageOf()` evaluates the exact same filters, half-open UTC boundaries, `reportable` type mapping, `q` substring match, and `(createdAt DESC, id DESC)` sort over the local encrypted ledger merged with pending offline writes.

## Step 4: Streaming CSV export (`GET /api/query/entries/export`)

1. Clicking **Export CSV** in [transactions.js](../../../frontend/js/views/transactions.js) or [analytics.js](../../../frontend/js/views/analytics.js) calls `api.raw('GET', '/query/entries/export', { params: { userId } })`, creates a `Blob` URL, and triggers a browser download of `transactions.csv`.
2. `ledger::export` in [export.rs](../../../query-service/rust/ledger/export.rs) opens a bounded `tokio::sync::mpsc::channel(2)` and spawns a task that writes the 13-column header:
   `id,name,amount,type,category,currency,description,recurring,recurringPeriod,createdAt,transactionKind,originalTransactionId,subcategory`
3. It streams `SELECT to_jsonb(t) FROM finance.transaction_entries t WHERE user_id=$1 AND deleted_at IS NULL ORDER BY created_at DESC, id DESC` row by row via `sqlx::query_scalar(...).fetch(&db)`.
4. `csv_field()` quotes only fields containing `,`, `"`, `\n`, or `\r` (doubling internal quotes) and normalizes `created_at` with a trailing `Z` and null `transaction_kind` to `STANDARD`.
5. Backpressure from the 2-slot channel keeps `query-service` memory flat even for large ledgers.

## Step 5: Live updates on the Money log

When [live-sync.js](../../../frontend/js/utils/live-sync.js) receives SSE `change` events for `transaction`, `group-expense`, or `group-settlement` (or `resync-required`), it invalidates `/query/entries`, `/query/search`, and `/query/summary` read caches and fires `varavu-live-update`. [transactions.js](../../../frontend/js/views/transactions.js) refreshes the current filtered view in place without clearing the user's active search text or open edit modal.

## Failure cases and edge behavior

| Failure condition | Behavior |
|---|---|
| Missing `q` on `GET /api/query/search` or missing `userId` | `400 Bad Request` before hitting PostgreSQL. |
| Invalid `type`, `category`, or non-integer `groupId` | `400 Bad Request` (`Invalid transaction type` / `Invalid category` / `Invalid group ID`). |
| `GET /api/query/entries/:id` for a deleted or non-owned ID | `404 Transaction entry not found`. |
| Database error mid-stream during CSV export | Background task logs `"CSV export failed"` and sends an `io::Error` into the stream, aborting the HTTP chunked response so the client does not mistake a truncated file for complete. |
| Export clicked while offline | `api.raw` is online-only (per [offline-capability-matrix.md](../../offline-capability-matrix.md)); displays an `"Export failed"` toast. |
