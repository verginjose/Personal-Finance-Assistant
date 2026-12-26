[Understand Varavu](../README.md) / [Application layer](README.md) / [Previous · CQRS](cqrs.md) / [Next · Conflicts & replay](conflicts-and-replay.md)

# How do offline storage and local ledger projections work on Android and web?

Varavu maintains two encrypted client-side storage engines that share the same projection, pagination, summary, and merge logic: **Android** automatically stores your personal ledger, pending queues, aliases, and cached pages in a Keystore-wrapped SQLCipher database (`varavu-ledger.db`), while **web browsers** automatically create a password-encrypted IndexedDB vault (`varavu-offline`) coordinated across tabs with Web Locks and `BroadcastChannel`.

In both environments, confirmed server rows are never overwritten in place by unconfirmed local edits. Instead, pending operations sit in an explicit outbox queue and are overlaid dynamically at read time so failed syncs can be inspected or discarded without corrupting confirmed data.

```mermaid
flowchart TB
  UI["UI view calls api.get / api.post / api.put / api.patch / api.delete"] --> Mode{"Platform"}
  Mode -->|"Android (always on after sign-in)"| AL["offline-ledger.js -> VaravuLedgerPlugin (SQLCipher)"]
  Mode -->|"Web (HTTPS + Web Locks + password)"| WL["web-store.js (PBKDF2 600k + AES-GCM + HMAC-SHA256) -> IndexedDB"]
  WL --> WDomains["web-ledger.js + web-groups.js + planning.js + notification-reads.js"]
  AL --> Proj["project(confirmed_rows, pending_ops) -> UI list / summary / local analytics"]
  WDomains --> Proj
  AL --> Sync["Background sync loop -> GET /query/ledger/snapshot (primary) + replay to /command/*"]
  WDomains --> Sync
```

The diagram shows how Android and web clients diverge at the encrypted storage layer (`SQLCipher` vs `IndexedDB` + Web Crypto) and reconverge at shared projection, summary, analytics, and replay logic.

## 1. Android SQLCipher schema (`offline-ledger.js`)

When running on Android, [offline-ledger.js](../../../frontend/js/utils/offline-ledger.js) opens `varavu-ledger.db` through `VaravuLedgerPlugin` and creates 13 tables partitioned by `owner` (user UUID):

| Table | Purpose |
|---|---|
| `ledger_entries` | Server-confirmed personal transactions (`PRIMARY KEY (owner, id)`). |
| `ledger_pending` | Queued personal creates, updates, amount patches, and deletes ordered by `seq INTEGER PRIMARY KEY AUTOINCREMENT`. |
| `ledger_aliases` | Maps negative temporary IDs (`-1`, `-2`, ...) to assigned positive server IDs + version after create acknowledgement. |
| `ledger_snapshots`, `ledger_state` | Last `pg_current_snapshot()` token and `synced_at` timestamp. |
| `group_pending`, `group_aliases` | Queued shared-expense mutations (`group-create`, `group-update`, `group-delete`) and temporary-to-server ID aliases per group. |
| `ledger_operations` | Durable operation lifecycle (`queued`, `attempted`, `failed`, `acknowledged`), frozen serialized `request`, and `protocol` (`0`, `1`, or `2`). |
| `ledger_ids`, `ledger_local_ids` | Monotonically decreasing per-owner negative ID allocator (`UNIQUE (owner, id)`) so local IDs are never reused even after deletion or crash. |
| `ledger_results` | Confirmed responses keyed by `(owner, key)` so repeated receipt confirmations can be verified safely. |
| `cached_reads` | Read-through cache for groups, analytics, notifications, and profile (capped at 1,000 entries per owner, LRU-evicted by `saved_at`). |
| `offline_state` | Shared JSON domain store used by [planning.js](../../../frontend/js/utils/offline/planning.js) (`planning`) and [notification-reads.js](../../../frontend/js/utils/offline/notification-reads.js) (`notification-reads`). |

All local SQLite operations are serialized through a single promise chain (`local()`), and every operation verifies `assertOwner(owner)` before and after async hops so an account switch can never leak data across owners.

## 2. Opt-in encrypted browser vault (`web-store.js`)

On the web, offline storage requires HTTPS (`isSecureContext`), `IndexedDB`, `crypto.subtle`, and `navigator.locks` (`webOfflineAvailable()` in [api.js](../../../frontend/js/utils/api.js)). [web-store.js](../../../frontend/js/utils/offline/web-store.js) manages IndexedDB database `varavu-offline` (object stores `vaults`, `reads`, `state`):

- **Password wrapping**: Password sign-in automatically sets up the vault after online `/auth/me` verification using the account password. A 16-byte random salt derives a 256-bit AES-GCM wrapping key via `PBKDF2-SHA-256` (`600,000` iterations). That key wraps a random 64-byte vault secret: bytes `0..32` become the AES-GCM data key and bytes `32..64` become an HMAC-SHA-256 key used to blind request keys before indexing them in `reads`.
- **Authenticated encryption**: Every ciphertext binds Additional Authenticated Data (`associatedData(owner, kind, id)`) so records cannot be transplanted across owners, stores, or keys.
- **Auto-lock timers**: Unlocked vaults lock automatically after **15 minutes** of inactivity (`IDLE_MS`, reset on `pointerdown`/`keydown`) or **7 days** since the last online verification (`MAX_OFFLINE_MS`). Upgraded web vaults renew the signed lease on verified online sessions without unlocking; the 15-minute idle lock remains.
- **Limits & cross-tab locking**: Exact-query snapshots in `reads` are capped at `500` items per owner and `512 KiB` per item; domain blobs in `state` are capped at `16 MiB` and serialized across tabs using `navigator.locks.request('varavu-storage:<owner>:<domain>', ...)` plus `BroadcastChannel('varavu-offline-changes')`.
- **Locked-vault server downloads**: A public encryption key can seal new authenticated GET responses into IndexedDB without unlocking the password-protected private key. The signed ciphertext envelopes merge into the existing vault on unlock, preserving pending edits. One online unlock upgrades older vaults. A visible online page is needed; closed tabs cannot be guaranteed to sync.
- **Locked-vault write recovery**: When a vault is configured but locked, `writeThroughVault()` in [api.js](../../../frontend/js/utils/api.js) tries the network first; if a transient outage occurs, it fires `web-offline-unlock-request` to prompt for the password and queues the exact same edit (reusing the same idempotency key) instead of discarding user input.

## 3. Local projections and exact-cent summaries

Reads combine confirmed rows with unblocked pending operations at query time:

- **Personal ledger (`project()` in [offline-ledger.js](../../../frontend/js/utils/offline-ledger.js))**: Replays `ledger_pending` onto `ledger_entries`. If any operation for a target ID has `error != null`, that target is added to `blocked` and all subsequent overlays for it are skipped so the screen falls back to the last server-confirmed copy while the sync-review banner surfaces the failure. Valid overlays carry `pendingSync: true` and strip stale server FX fields (`amountDecimal`, `amountDefault`, `convertedAmount`).
- **Shared groups (`projectGroup()` / [web-groups.js](../../../frontend/js/utils/offline/web-groups.js))**: Overlays pending group creates, updates, and deletes onto cached `/query/groups/{id}/expenses` pages (marked `pendingChanges: true`), while explicitly keeping group balances server-confirmed (`balancesServerConfirmed: true`).
- **Planning & notifications**: [planning.js](../../../frontend/js/utils/offline/planning.js) projects offline goal creates, budget creates, goal contributions (using `BigInt` cents so floating-point rounding cannot drift), and soft deletes. [notification-reads.js](../../../frontend/js/utils/offline/notification-reads.js) overlays single-ID reads and observed bulk `read`/`clear` actions onto cached inbox snapshots and adjusts the unread badge immediately.

## 4. Consistent full reconciliation (`/query/ledger/snapshot`)

To bootstrap or refresh the confirmed personal ledger without torn reads across pages, [query-service/rust/ledger/snapshot.rs](../../../query-service/rust/ledger/snapshot.rs) provides a keyset-paginated primary endpoint:

1. The client sends a lightweight probe (`GET /query/ledger/snapshot?userId=...&probe=true`) returning `{"outboxProtocol": 1, "amountPatchProtocol": 1, "snapshot": "<pg_current_snapshot()>"}`. If the token matches the saved token, no rows are downloaded.
2. Otherwise, the client fetches pages (`after=0`, `after=<lastId>`, 200 rows per page, passing `snapshot=<token>`). Each page runs in a short `REPEATABLE READ READ ONLY` transaction on `a.primary` and verifies `pg_current_snapshot()::text == expected`.
3. If any concurrent write advances the database snapshot between pages, Query returns HTTP `409` so the client restarts cleanly instead of mixing rows from two points in time. The client swaps `ledger_entries` (and records the snapshot token) only after the final page completes and `cacheEpoch` has not moved.

For the full endpoint-by-endpoint matrix of what works offline on Android and web, see [docs/offline-capability-matrix.md](../../offline-capability-matrix.md).


### Browser password lifecycle

The sign-in form opens saved data for the last signed-in account while offline, within the seven-day lease. Explicit sign-out requires online sign-in again. Restoring a cookie alone cannot decrypt the vault. A normal password change rewraps the existing secret on this browser, preserving pending edits. A successful OTP reset clears only the returned account’s local vault after a warning. The next online sign-in creates a fresh vault with the new password. Reset vault in the account menu requires online password confirmation and also discards unsynced edits. A disconnected device cannot be wiped remotely. On another device, confirm rebuilding an incompatible vault after successful online sign-in.
