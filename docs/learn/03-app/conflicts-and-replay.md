[Understand Varavu](../README.md) / [Application layer](README.md) / [Previous · Offline ledgers](offline-ledgers.md) / [Next · Data layer](../04-data/README.md)

# What happens when offline edits replay or collide with another device?

Every queued offline write carries a client-generated `X-Idempotency-Key` and (for updates and deletes) the server version or revision that was edited (`X-Entry-Version` for personal entries, `X-Expense-Revision` for shared expenses). Before sending a request, the client freezes its exact HTTP request and marks it `attempted` in encrypted storage so retries never duplicate a committed write. If another device changed the same record first, `command-service` rejects the stale version with HTTP `409`, and the client attempts a conservative three-way field merge—falling back to user review whenever edits overlap, a deletion collided, or an idempotency key is ambiguous.

In Varavu, server commit order and database versions—never device clocks—decide which write wins. That invariant holds across both Android (`offline-ledger.js`) and web (`web-ledger.js`, `web-groups.js`, `planning.js`, `notification-reads.js`).

```mermaid
sequenceDiagram
  participant Dev as "Offline device (outbox)"
  participant Cmd as "command-service"
  participant PG as "PostgreSQL primary"
  participant Qry as "query-service (primary)"
  Dev->>Dev: "Freeze request + mark ledger_operations.state = 'attempted'"
  Dev->>Cmd: "PUT /api/command/groups/42/expenses/456 (X-Idempotency-Key, X-Expense-Revision: 7)"
  Cmd->>PG: "idempotency::claim() + lock_group() + SELECT ... FOR UPDATE"
  alt "Key already committed with same fingerprint"
    PG-->>Cmd: "Stored JSON response (within 30-day window)"
    Cmd-->>Dev: "200 OK (exact cached outcome, no duplicate write)"
  else "Revision mismatch (server is at revision 8)"
    Cmd-->>Dev: "409 Conflict"
    Dev->>Qry: "GET /api/query/groups/42/expenses?consistency=primary"
    Qry-->>Dev: "Latest server copy (revision 8)"
    alt "Non-overlapping fields & base snapshot available"
      Dev->>Cmd: "Retry PUT with 3-way merged body + fresh X-Idempotency-Key + X-Expense-Revision: 8"
      Cmd-->>Dev: "200 OK (revision 9)"
    else "Overlapping edit, delete conflict, or missing base"
      Dev->>Dev: "Mark op failed + block target + open Sync Review dialog"
    end
  end
```

The diagram shows the replay lifecycle for an offline edit of shared expense 456. Idempotency protects against ambiguous timeouts and retries, while revision checks plus three-way merging prevent silent last-write-wins overwrites.

## 1. Durable operation lifecycle and safe compaction

Before any queued request touches the network, [offline-ledger.js](../../../frontend/js/utils/offline-ledger.js) commits a state transition in `ledger_operations`:

1. **`queued`**: Newly enqueued operations start as `queued`. While a personal or group create is still `queued` (provably never sent), subsequent edits to that temporary negative ID coalesce into the single create payload, and a delete removes the create outright. Personal compaction deliberately skips receipts (`ocr-`), recurring entries, refunds/reimbursements, and `GOAL` entries because of their side effects. Consecutive updates to an existing server row are never compacted.
2. **`attempted`**: Immediately before calling `transport()`, the client serializes the exact method, path, headers, and body into `ledger_operations.request` and commits `state = 'attempted'`. If the network drops, the process is killed, or the response body is truncated, the next boot replays that **exact** frozen request with the **exact** same `X-Idempotency-Key`.
3. **`acknowledged`**: On server confirmation, one atomic local transaction removes the queue row, marks `ledger_operations.state = 'acknowledged'`, writes the confirmed server record into `ledger_entries` (or updates cached group pages), records temporary-to-server ID aliases (`ledger_aliases` / `group_aliases`), remaps dependent queued operations from the negative ID to the new positive ID, advances the version/revision of only the **immediate next `queued`** dependent, and bumps `cacheEpoch` so in-flight reads retry instead of overwriting fresh state.

## 2. Server-side idempotency and 30-day hash tombstones

In [command-service/rust/idempotency.rs](../../../command-service/rust/idempotency.rs), `claim()` runs inside the same PostgreSQL transaction as the mutation:

- Computes `SHA-256` of the serialized operation payload (`request_hash`).
- Attempts `INSERT INTO finance.idempotency_records ... ON CONFLICT (user_id, idempotency_key) DO NOTHING`.
- Sets `expires_at` to **30 days** for offline/mobile namespaces (`varavu-offline:*`, `ocr-confirm:*`, `ocr-batch:*`, `varavu-group:*`, `group.expense.*`, `notification.observed`, `planning.*`) and **24 hours** for ordinary online keys.
- If the row already exists, `SELECT ... FOR UPDATE` waits for any in-flight transaction holding the same key to commit or roll back, then checks:
  - Same `operation` and `request_hash`, and `expires_at > now()` → returns the stored `response` JSON without re-executing the write.
  - Same `operation` and `request_hash`, but expired (`response` cleared to `NULL` by the daily `maintenance` job in [jobs.rs](../../../command-service/rust/jobs.rs)) → returns HTTP `409` ("The original result has expired. Refresh your ledger before retrying."). Keeping the row without `response` acts as an **immutable hash tombstone** so an old offline retry after 30 days can never accidentally create a duplicate expense.
  - Different `operation` or `request_hash` → returns HTTP `409` ("This operation key is already in use. Refresh before retrying.").

## 3. Optimistic concurrency checks

`command-service` protects both personal entries and shared expenses from blind overwrites:

- **Personal entries** ([entries/operations.rs](../../../command-service/rust/entries/operations.rs)): Every update and amount patch advances `updated_at` monotonically via `greatest(clock_timestamp() AT TIME ZONE 'UTC', updated_at + interval '1 microsecond')` so two back-to-back updates within the same microsecond still produce distinct versions. Clients send `X-Entry-Version: <updatedAt>` (or `none` if `updatedAt` was `NULL`). `check_version()` compares `existing.updated_at` and rejects mismatches with HTTP `409`. Offline responses include `offlineAppliedVersion` so the client can chain dependent edits safely.
- **Shared group expenses** ([groups/expenses.rs](../../../command-service/rust/groups/expenses.rs)): Migration [021_expense_revisions.sql](../../../db-init/021_expense_revisions.sql) added `revision bigint NOT NULL DEFAULT 0`. Each edit increments `revision = revision + 1` under the group and expense `FOR UPDATE` locks. Clients send `X-Expense-Revision: <rev>`, and `check_revision()` rejects mismatches with HTTP `409`. Legacy clients that omit the header remain accepted for backwards compatibility.

## 4. Automatic three-way merge vs. manual review quarantine

When a replayed update or delete receives `404`/`410` or `409`, [offline/merge.js](../../../frontend/js/utils/offline/merge.js), [offline-ledger.js](../../../frontend/js/utils/offline-ledger.js), [web-ledger.js](../../../frontend/js/utils/offline/web-ledger.js), and [web-groups.js](../../../frontend/js/utils/offline/web-groups.js) run a bounded resolution loop (up to 2 retries):

1. **Already deleted (`404` or `410`)**: Treated as converged (`resolvedAsDeleted = true`); the local entry is removed and the operation dequeues cleanly.
2. **Idempotent match**: After fetching the latest server record with `consistency=primary`, if `personalEntryMatches()` or `groupExpenseMatches()` confirms the server already holds the draft's target values, the operation acknowledges without re-sending.
3. **Personal entry `409`**: `mergePersonalEntry(base, draft, server)` preserves untouched fields from `server` (`draft[f] === base[f]`) and keeps user-edited fields from `draft`, then retries with a **fresh** `X-Idempotency-Key` and the latest `X-Entry-Version`.
4. **Shared group expense `409`**: Much stricter because multiple people share the ledger:
   - A queued `group-delete` **never** auto-retries after a `409`—it stops for manual review so you do not delete an expense another member just edited.
   - `hasGroupExpenseConflict(base, draft, server)` checks every field in `GROUP_FIELDS` (including `splitDetails`, `amount`, and `splitType`). If the common ancestor `base` is missing or **both** the local draft and another member modified the same field to different values, auto-merge refuses and quarantines the operation.
   - Only when edits are provably disjoint (for example, Alex changed the category while Asha changed the description) does `mergeGroupExpense()` retry with a fresh key and the server's latest `X-Expense-Revision`.
5. **Quarantine & Sync Review**: Any unresolvable rejection records `error` on the queue row, blocks **only that entity** (other entities in the queue continue syncing), and lights up the "Change sync needs attention" banner in [app.js](../../../frontend/js/app.js). Notice the safety guard for ambiguous `409` errors (expired outcome or key reuse): those set `ambiguous: true`, keep `ledger_operations.state = 'attempted'`, and **hide the Discard button** until reconciled—preventing users from accidentally discarding or double-submitting a write whose server outcome is uncertain.

For detailed rollout invariants and historical migration notes, see [docs/offline-ledger-reliability.md](../../offline-ledger-reliability.md).
