[Understand Varavu](../README.md) / [End-to-end flows](README.md) / [Previous · Notification actions](notification-actions.md) / [Next · Account switching](account-switching.md)

# How do offline vaults, queued writes, conflict recovery, and cursor replay work?

Varavu supports durable offline reads and writes through two encrypted client stores that share the same server reconciliation protocols: **SQLCipher** (wrapped with an Android KeyStore AES-256-GCM key) on Android, and an opt-in **passphrase-wrapped IndexedDB vault** (PBKDF2-SHA-256 + AES-256-GCM + Web Locks) on Web. Offline creations receive temporary negative IDs that remap to server IDs on replay, optimistic version/revision HTTP `409 Conflict` responses trigger automatic 3-way non-overlapping field merge before surfacing a review modal, and reconnects catch up via commit-safe `finance.change_events` cursors.

This guide traces [VaravuLedgerPlugin.java](../../../mobile/native/VaravuLedgerPlugin.java), [web-store.js](../../../frontend/js/utils/offline/web-store.js), [offline-ledger.js](../../../frontend/js/utils/offline-ledger.js), [web-ledger.js](../../../frontend/js/utils/offline/web-ledger.js), [web-groups.js](../../../frontend/js/utils/offline/web-groups.js), [planning.js](../../../frontend/js/utils/offline/planning.js), [merge.js](../../../frontend/js/utils/offline/merge.js), and [live-sync.js](../../../frontend/js/utils/live-sync.js).

```mermaid
sequenceDiagram
  participant UI as "Client View"
  participant Vault as "SQLCipher (Android) or IndexedDB Vault (Web)"
  participant Sync as "Sync Loop (runSharedSync / offline-ledger)"
  participant Cmd as "command-service"
  participant Qry as "query-service (snapshot)"
  UI->>Vault: "Offline create/edit/delete -> append pending op (temp ID -1, key)"
  Vault-->>UI: "Projected entry with pendingSync: true"
  Note over Sync,Cmd: "Device comes back online"
  Sync->>Cmd: "POST /command/create (X-Idempotency-Key varavu-offline:create:uuid)"
  Cmd-->>Sync: "201 {id: 842, offlineAppliedVersion: ...}"
  Sync->>Vault: Record alias -1 -> 842 and rewrite dependent queued targets to 842
  Sync->>Cmd: "PUT /command/update (X-Entry-Version base)"
  alt "409 Conflict"
    Sync->>Qry: "Fetch latest server record"
    Sync->>Sync: "merge.js 3-way merge (or halt & surface review modal on overlap)"
  end
  Sync->>Cmd: "GET /command/notifications/changes?cursor=v1:id&limit=200"
  Sync->>Qry: "GET /query/ledger/snapshot?after=0&snapshot=mvcc (primary REPEATABLE READ)"
```

Both platforms treat the server (`command-service` and PostgreSQL primary) as authoritative: client clocks never win conflicts, and any rejected or ambiguous write stays quarantined in the queue for explicit user review instead of silently discarding drafts.

## Step 1: Encrypted local storage architectures

| Layer | Android ([VaravuLedgerPlugin.java](../../../mobile/native/VaravuLedgerPlugin.java)) | Web ([web-store.js](../../../frontend/js/utils/offline/web-store.js)) |
|---|---|---|
| Engine | SQLCipher (`varavu-ledger.db`), verifies `PRAGMA cipher_status == 1` | IndexedDB (`varavu-offline` v2: `vaults`, `reads`, `state` stores) |
| Key wrapping | Random 32-byte passphrase sealed with `AES/GCM/NoPadding` key (`varavu-ledger-v1`) in `AndroidKeyStore`, stored via `AtomicFile` in `noBackupFilesDir` | Random 64-byte master secret (32B AES-GCM + 32B HMAC-SHA-256 index key) wrapped by `PBKDF2-SHA-256` (600,000 iterations) from a `>=12`-char user passphrase |
| Cross-tab / concurrency | Single synchronized native SQLite handle | `navigator.locks` (`varavu-storage:<owner>:<domain>` and `varavu-<name>-replay:<owner>`) + `BroadcastChannel('varavu-offline-changes')` |
| Limits & expiration | SQLite tables partitioned by `owner` | 500 cached reads/owner, 512 KiB/snapshot, 16 MiB/state domain, 15-minute idle lock, 7-day max offline verification window |
| Locked-vault fallback | Always open while signed in | `writeThroughVault()` in [api.js](../../../frontend/js/utils/api.js) tries the network first; on a transient failure (`offline`, `5xx`, `429`, HTML proxy denial), dispatches `web-offline-unlock-request` to prompt for the passphrase and queues the exact same idempotency key |

## Step 2: Snapshot bootstrap (`GET /api/query/ledger/snapshot`)

Before browser personal transaction editing is enabled (or on Android first sync), the client downloads a complete consistent ledger snapshot:
1. `snapshot::snapshot` ([snapshot.rs](../../../query-service/rust/ledger/snapshot.rs)) always runs on **PostgreSQL primary** (`a.primary`) inside `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`.
2. Each page returns up to 200 active entries (`WHERE user_id=$1 AND deleted_at IS NULL AND id > $2 ORDER BY id LIMIT 201`) plus `pg_current_snapshot()::text` as `snapshot` and `outboxProtocol: 1` (and `amountPatchProtocol: 1` on `?probe=true`).
3. On subsequent pages (`?after=<lastId>&snapshot=<token>`), if the database's Multi-Version Concurrency Control (MVCC) snapshot changed (even for a same-count edit), the server returns `409 Ledger changed during snapshot; restart reconciliation` so the client restarts cleanly instead of storing a torn ledger.
4. Once all pages complete, the client swaps the confirmed snapshot atomically (`complete = true`).

## Step 3: Offline queues, temporary ID remapping, and compaction

Four durable domains queue writes when offline or unlocked:
1. **Personal ledger (`ledger_pending` on Android / `personal-ledger` on Web)**:
   - Creates allocate negative temporary IDs (`nextId--`: `-1`, `-2`, ...), attach `varavu-offline:create:<uuid>`, and render immediately via `project()` with `pendingSync: true`.
   - Editing an unattempted local draft compacts cleanly into the pending `create` (when non-recurring, no receipt/refund/goal); deleting an unattempted local draft removes it from the queue without ever hitting the server.
   - Once `POST /command/create` succeeds with server ID `842` and `offlineAppliedVersion`, the client saves `aliases[-1] = 842` (`ledger_aliases`) and rewrites any dependent queued `update`/`delete`/`amount` operations targeting `-1` to target `842` with the new base version.
2. **Shared group expenses (`group_pending` / `shared-expenses`)**:
   - Uses `varavu-group:<kind>:<uuid>` keys and captures `X-Expense-Revision` from the cached page entry. Creates allocate negative IDs and remap dependent updates/deletes upon confirmation in [web-groups.js](../../../frontend/js/utils/offline/web-groups.js) and [offline-ledger.js](../../../frontend/js/utils/offline-ledger.js).
3. **Planning (`planning` domain in [planning.js](../../../frontend/js/utils/offline/planning.js))**:
   - Replays `create_goal`, `contribute`, and `create_budget` through `POST /command/planning/replay` with `X-Idempotency-Key: varavu-planning:<uuid>` (reusing the same key as an online attempt) and deletes via `DELETE /command/{goals|budgets}/:id`. Remaps temporary goal IDs so offline contributions to a newly created offline goal wait for and inherit the real goal ID.
4. **Notification reads & observed mutations (`notification-reads` domain)**:
   - Replays single reads (`POST /command/notifications/:id/read`) and observed batch reads/clears (`PATCH /command/notifications` with `varavu-notifications:<action>:<uuid>`).

## Step 4: HTTP 409 conflict recovery and 3-way merge

When a queued update or delete replays with an outdated `X-Entry-Version` or `X-Expense-Revision`, `command-service` rejects it with `409 Conflict`:
1. The sync worker catches `isConflictError(error)` and fetches the latest server copy (`GET /query/entries/:id` or `GET /query/groups/:groupId/expenses/:expenseId` via `fetchGroupExpense`).
2. **Already converged / deleted**: If the server returns `404`/`410` (`isAlreadyDeletedError`), a queued delete or update resolves cleanly as deleted. If `personalEntryMatches(draft, server)` or `groupExpenseMatches(draft, server)` is true, the item resolves without re-writing.
3. **Non-overlapping 3-way merge ([merge.js](../../../frontend/js/utils/offline/merge.js))**:
   - Compares `base` (captured when queued), `draft` (user's offline edit), and `server` (latest remote state).
   - For shared group expenses, `hasGroupExpenseConflict()` checks whether any field changed by the user was *also* modified on the server (including `splitDetails` and `amount`).
   - If edits do **not** overlap (for example, offline user changed category while another device edited description), `mergePersonalEntry` / `mergeGroupExpense` builds a merged payload against the fresh server version/revision with a fresh idempotency key and retries up to 2 times.
   - If edits **do** overlap — or if a queued `delete` hit a `409` because the entry was edited remotely — replay halts on that target (`op.error` set), leaving the server-confirmed row visible while surfacing the **"Change sync needs attention" -> Review** modal in [app.js](../../../frontend/js/app.js) (or `#planning-sync-review` in [goals.js](../../../frontend/js/views/goals.js)) where the user inspects saved drafts JSON and chooses **Keep changes** or **Discard changes** (discard is hidden for `ambiguous` expired/in-use key errors so the user checks synced state first).

## Step 5: Commit-safe cursor catch-up (`GET /api/command/notifications/changes`)

Whenever SSE connects, the browser fires `online`, a tab returns to `visible`, or Android's Capacitor `App` fires `appStateChange(isActive: true)`, `catchUp()` in [live-sync.js](../../../frontend/js/utils/live-sync.js):
1. Reads the per-owner cursor (`sessionStorage` key `pfa_live_cursor:<owner>`).
2. Loops up to **5 pages** (`limit=200`, max 1,000 events) calling `GET /api/command/notifications/changes?cursor=<cursor>&limit=200` (`inbox::list_changes` -> `changes::replay_since` on `finance.change_events`).
3. Deduplicates events via `SseManager._rememberEvent(owner, 'c', eventId)`, invalidates only affected read cache prefixes (`prefixesForEntities`), marks dirty views, and advances the cursor **only after** replay confirms a contiguous sequence (live SSE `change` frames never advance the stored cursor on their own!).
4. If the server returns `resyncRequired: true` (e.g., cursor older than the 24-hour `jobs::maintenance` prune window) or more than 1,000 changes occurred, `catchUp()` jumps to the latest cursor and fires a full `flushBatch(true)` invalidation across all views.

## Failure cases and edge behavior

| Failure condition | Behavior |
|---|---|
| Replay hits `429 Too Many Requests` or transient `5xx`/network error | `runSharedSync` backs off exponentially (`5s -> 10s -> 20s -> 40s -> 60s`, honoring `Retry-After`) without marking the operation failed. |
| Browser lacks HTTPS, IndexedDB, Web Crypto, or Web Locks | `webOfflineAvailable()` returns `false`; menu displays `"Offline storage unavailable"` with the specific reason from `webOfflineUnavailableReason()`. |
| Wrong offline passphrase or >7 days since last online `/auth/me` verification | `webReadStore.unlock()` rejects without unlocking (`"Check your passphrase"` or `"Sign in online to renew offline access."`). |
| Refund queued offline referencing a still-unsynced negative original transaction ID | Blocked locally (`"Wait for the original transaction to sync before linking a refund."`). |
| Queue reaches safety cap (500 personal, 200 group/planning, 1,000 single notification reads) | Enqueue refuses additional offline writes until the device reconnects and drains pending items. |
