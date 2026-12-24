[Understand Varavu](../README.md) / [End-to-end flows](README.md) / [Previous · Ledger list and search](ledger-list-and-search.md) / [Next · Transfers and recoveries](transfers-and-recoveries.md)

# How are personal transactions created, edited, patched, and deleted safely?

Every personal ledger mutation (`POST /command/create`, `PUT /command/update`, `PATCH /command/entries/:id/amount`, `DELETE /command/delete/:id`, and bulk create/delete) executes inside a single PostgreSQL primary transaction on `command-service`. That transaction claims an optional `X-Idempotency-Key` with a Secure Hash Algorithm 256-bit (SHA-256) request fingerprint, verifies row ownership and optimistic `X-Entry-Version`, adjusts any linked goal allocation, writes `finance.outbox_events` and `finance.change_events`, and after commit publishes Redis Write-Ahead Log (WAL) watermarks, generation bumps, and Server-Sent Events (SSE) change notifications.

This lifecycle governs all personal income and expense rows in `finance.transaction_entries` and protects against duplicate submits, lost mobile responses, and stale overwrites.

```mermaid
sequenceDiagram
  participant UI as "Client (transactions.js / api.js)"
  participant Cmd as "command-service (entries/operations.rs)"
  participant PG as "PostgreSQL Primary"
  participant Redis as "Redis (gen + wal + pubsub)"
  UI->>Cmd: "PUT /api/command/update (X-Idempotency-Key, X-Entry-Version)"
  Cmd->>PG: "BEGIN"
  Cmd->>PG: "idempotency::claim() -> finance.idempotency_records"
  Cmd->>PG: "SELECT ... FROM finance.transaction_entries WHERE id=$1 FOR UPDATE"
  Cmd->>Cmd: "check_version + require_personal_entry + require_no_recoveries"
  Cmd->>PG: "UPDATE transaction_entries (monotonic updated_at) + adjust_allocation"
  Cmd->>PG: "idempotency::finish + INSERT outbox_events + pg_notify + INSERT change_events"
  Cmd->>PG: "COMMIT"
  Cmd->>PG: "SELECT pg_current_wal_insert_lsn()"
  Cmd->>Redis: "EVAL PUBLISH (SET finance:wal:user:id, INCR finance:gen:user:id)"
  Cmd->>Redis: "PUBLISH pfa:live:events (change)"
  Cmd-->>UI: "200 OK (entry JSON + offlineAppliedVersion if offline key)"
```

Publishing the WAL insert Log Sequence Number (LSN) after commit ensures `query-service` either waits for the replica to replay that LSN or falls back to primary, while incrementing `finance:gen:user:<id>` invalidates all cached aggregates immediately without Redis `KEYS`/`SCAN`.

## Step 1: Idempotency keys and request fingerprinting

In [idempotency.rs](../../../command-service/rust/idempotency.rs):
- **Header limits**: `X-Idempotency-Key` must be 1–120 trimmed bytes.
- **Namespace rules** ([command-service/rust/routes.rs](../../../command-service/rust/routes.rs)):
  - Offline personal keys must match the operation prefix (`varavu-offline:create:`, `varavu-offline:update:`, `varavu-offline:amount:`, `varavu-offline:delete:`). Sending a `varavu-offline:` key to a mismatched endpoint or to bulk routes returns `400`.
  - When `X-Entry-Version` is supplied, it must accompany the matching offline key prefix (and offline amount patches *require* `X-Entry-Version`).
- **Retention**: `varavu-offline:*`, `ocr-confirm:*`, and `ocr-batch:*` records expire in **30 days**; normal online keys expire in **24 hours**.
- **Duplicate handling**: `idempotency::claim` inserts `(user_id, idempotency_key, operation, request_hash, expires_at)` with `ON CONFLICT DO NOTHING`. If the row already exists, PostgreSQL locks it `FOR UPDATE` (waiting if a concurrent identical request is still committing):
  - Same `operation` and same SHA-256 `request_hash` before `expires_at` -> returns the stored JSON `response` verbatim (and still evicts caches).
  - Same key after `expires_at` (outcome pruned by `jobs::maintenance`) or different payload/operation -> returns `409 Conflict`.

## Step 2: Route-by-route database behavior

All handlers live in [operations.rs](../../../command-service/rust/entries/operations.rs) and [validation.rs](../../../command-service/rust/entries/validation.rs):

| Operation | Route | Key checks & DB mutations |
|---|---|---|
| **Create** | `POST /api/command/create` | Validates name (`<=100`), positive amount, `type` (`INCOME`/`EXPENSE`), `category`, supported `currency`, `description` (`<=500`), `subcategory` (`<=80`), `receiptUrl` prefix owned by user, and recurring/recovery rules. Computes `next_run_date` if `recurring=true`. Inserts row, writes outbox (`CREATE`), records `transaction:create` change, reconciles `finance.subscriptions` if recurring reportable expense. Returns `201 Created`. |
| **Full edit** | `PUT /api/command/update` | Locks active row `FOR UPDATE`. Verifies owner (`403`), `check_version` (`409` on mismatch), `require_personal_entry` (rejects group-managed projections with `409`/illegal state), and `require_no_recoveries` (`400` if linked refunds/reimbursements exist). Blocks changing currency/category of a goal-allocated entry. Updates `updated_at = greatest(clock_timestamp() AT TIME ZONE 'UTC', updated_at + interval '1 microsecond')` so consecutive edits in the same microsecond always advance the version token! Adjusts `finance.transaction_goal_allocations` and `finance.savings_goals.saved_amount` if amount changed. Writes outbox (`UPDATE`) + `transaction:update` change. |
| **Amount patch** | `PATCH /api/command/entries/:id/amount` | Used by Android offline amount-only edits (`amountPatchProtocol: 1`). Locks row `FOR UPDATE`, checks `X-Entry-Version`, personal-only, no recoveries, and `validate_patched` (re-checks refund cap if patching a recovery). Updates only `amount` and monotonic `updated_at`, adjusts goal allocation, writes outbox (`PATCH`) + `transaction:update` change. |
| **Soft delete** | `DELETE /api/command/delete/:id` | Locks row `FOR UPDATE`. If already soft-deleted (`deleted_at IS NOT NULL`), returns `200` idempotently. Otherwise checks version, personal-only, no recoveries, reverses goal allocation (`adjust_allocation(..., false)`), sets `deleted_at=now(), updated_at=now()`, writes outbox (`DELETE`) + `transaction:delete` change, and reconciles subscription if it was recurring. |
| **Bulk create** | `POST /api/command/create/bulk` | Used by CSV import review in [transactions.js](../../../frontend/js/views/transactions.js). Verifies every item's `userId == X-User-Id`, validates and inserts all rows atomically in one transaction (all-or-nothing), writes one `CREATE` outbox row and one `transaction:create` (`entity_id="bulk"`) change event. Empty array returns `200 []`; non-empty returns `201`. |
| **Bulk delete** | `POST /api/command/delete/bulk` | Locks all target IDs in ascending ID order (`ORDER BY id FOR UPDATE`) to prevent deadlocks across overlapping batches, then deletes in **request order** so a caller can place linked refunds/reimbursements before their original expense in the same batch. |

## Step 3: Post-commit invalidation and outbox safety net

1. **Immediate invalidation**: Right after `tx.commit()`, `cache::evict_users` ([cache.rs](../../../command-service/rust/cache.rs)) reads `pg_current_wal_insert_lsn()::text` from PostgreSQL primary and executes the Redis Lua script `PUBLISH`:
   - Advances `finance:wal:user:<id>` (30-second TTL) only if the new LSN is numerically higher (`high`/`low` 32-bit hex halves).
   - Executes `INCR finance:gen:user:<id>`.
2. **Outbox durability**: Because the `finance.outbox_events` row and `pg_notify('pfa_outbox', '')` committed inside the PostgreSQL transaction, even if the `command-service` pod crashes between `tx.commit()` and `cache::evict_users`, the background `outbox` worker in [jobs.rs](../../../command-service/rust/jobs.rs) still claims the event and calls `cache::publish_tokens`.
3. **Live push**: `a.events.publish_changes(changes)` broadcasts the committed `finance.change_events` row over Redis `pfa:live:events` so other tabs/devices of the same user refresh immediately.

## Failure cases and edge behavior

| Failure condition | Behavior |
|---|---|
| Stale `X-Entry-Version` on edit/patch/delete | `409 Conflict` (`"This transaction changed on the server. Refresh it before applying your changes."`); row is untouched. |
| Editing or deleting a shared-group personal projection directly | Rejected by `require_personal_entry` (`groups.expense_transaction_links` exists): `"This transaction is managed by a group expense. Please modify the shared expense instead."` |
| Editing or deleting an expense that still has active refunds/reimbursements | `400 Bad Request` (`"Remove linked refunds or reimbursements before changing or deleting the original expense"`). |
| Reusing an idempotency key with a different amount/body or after 30-day/24-hour expiry | `409 Conflict` (`"This operation key is already in use..."` or `"The original result has expired..."`). |
| Upload of a receipt image on create/edit | Uploads via `POST /api/receipt/upload/:id` first; `require_owned` rejects any `receiptUrl` not starting with `/api/storage/receipts/<userId>/` or `/api/storage/receipts/<userId>-batch-` with `403`. |
