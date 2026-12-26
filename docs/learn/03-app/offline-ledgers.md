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
  WDomains -->|"Unlocked"| Sync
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

## 2. Encrypted browser vault (`web-store.js`)

On the web, offline storage requires HTTPS (`isSecureContext`), `IndexedDB`, `crypto.subtle`, and `navigator.locks` (`webOfflineAvailable()` in [api.js](../../../frontend/js/utils/api.js)). [web-store.js](../../../frontend/js/utils/offline/web-store.js) manages IndexedDB database `varavu-offline` (object stores `vaults`, `reads`, `state`, `downloads`):

- **Password wrapping**: Password sign-in automatically sets up the vault after online `/auth/me` verification using the account password. A 16-byte random salt derives a 256-bit AES-GCM wrapping key via `PBKDF2-SHA-256` (`600,000` iterations). That key wraps a random 64-byte vault secret: bytes `0..32` become the AES-GCM data key and bytes `32..64` become an HMAC-SHA-256 key used to blind request keys before indexing them in `reads`.
- **Authenticated encryption**: Every ciphertext binds Additional Authenticated Data (`associatedData(owner, kind, id)`) so records cannot be transplanted across owners, stores, or keys.
- **Limits & cross-tab locking**: Exact-query snapshots in `reads` are capped at `500` items per owner and `512 KiB` per item; domain blobs in `state` are capped at `16 MiB` and serialized across tabs using `navigator.locks.request('varavu-storage:<owner>:<domain>', ...)` plus `BroadcastChannel('varavu-offline-changes')`.
- **Locked-vault write recovery**: When a vault is configured but locked, `writeThroughVault()` in [api.js](../../../frontend/js/utils/api.js) tries the network first; if a transient outage occurs, it fires `web-offline-unlock-request` to prompt for the password and queues the exact same edit (reusing the same idempotency key) instead of discarding user input.

### Why renew offline access?

A disconnected browser cannot ask the server whether the account is still authorized. A **lease** gives the browser a deadline for offline access. A successful online check moves that deadline forward seven days. If the server stops authorizing the account, a disconnected browser can still use its remaining offline window. Revocation cannot instantly reach a disconnected device.

For example, sign in on **January 1 at 9 AM** and the initial window ends January 8 at 9 AM. A successful renewal on **January 5 at noon** moves the deadline to January 12 at noon. If you stay offline beyond that deadline, reconnect and sign in online. Expiry leaves the encrypted data and queued edits in place.

| Timer | What starts or renews it | What happens when it expires |
| --- | --- | --- |
| 15-minute idle lock | Unlocking or interacting with the page by pointer or keyboard | The tab drops its active vault keys. An online session can still read server data. |
| 15-minute download interval | A completed locked download on a visible, online page with a verified session | The browser tries another download. A hidden or closed tab cannot guarantee refresh. |
| Seven-day offline window | Verified online access, including a valid signed renewal while locked | Offline unlock requires fresh online verification. Typing the password offline cannot extend the window. |

Background downloads do **not** reset the idle timer. A vault can stay locked all day while the browser keeps its offline authorization current.

### What syncs while locked?

```mermaid
flowchart TD
  A["Visible online tab"] --> B{"Verified session?"}
  B -->|No| C["No renewal or download"]
  B -->|Yes| D["Request a signed lease"]
  D --> E{"Vault unlocked?"}
  E -->|No| F["Encrypt and stage server reads"]
  F --> G["Unlock with account password"]
  G --> H["Verify and import staged data"]
  E -->|Yes| I["Refresh local data and replay pending edits"]
  H --> I
```

1. [api.js](../../../frontend/js/utils/api.js) calls `GET /api/auth/me?offlineVault=<vaultId>`. The [auth service](../../../auth-service/rust/auth/accounts.rs) signs the account ID, vault ID, issue time and expiry. The browser checks the signature against the verification key saved for this vault. The lease cannot authenticate API calls.
2. [offline-download.js](../../../frontend/js/utils/offline-download.js) fetches confirmed server data, including `GET /api/query/ledger/snapshot`. The browser encrypts each batch with a fresh AES key and wraps that key with the vault’s RSA public key. The private key stays locked.
3. The browser sends the encrypted batch digest as `offlineSeal` alongside `offlineVault` on the same profile endpoint. The server signs the digest. This binds the batch to an authorized session without certifying the financial contents. IndexedDB stages it in `downloads` under `ledger`, `views` or `views-partial`.
4. On unlock, the browser verifies and decrypts staged batches, then merges them while preserving pending edits. Uploading queued edits requires both an unlocked vault and an authenticated connection. New online edits can still go straight to the server while locked.

For compatibility, the vault also accepts a still-valid seven-day window based on the last password-protected verification timestamp. Unlock fails offline when neither that window nor the signed lease is valid.

### Sign-in, password changes and resets

| Action | Effect on this browser |
| --- | --- |
| First online password sign-in | Automatically creates the vault on supported browsers. Later password sign-ins unlock it. Restoring a session cookie alone leaves the vault locked. |
| Offline sign-in | Use the same sign-in page and password for the last signed-in account within the offline window. Explicit sign-out requires online sign-in again. |
| Change password with the current password | Rewraps the vault secret with the new password, preserving saved data and pending edits. |
| Forgot password with email OTP | After confirmation and a successful reset, clears that account’s local vault. The next online password sign-in rebuilds it. **Unsynced edits are lost.** |
| Reset vault from the account menu | Verifies the account password online and replaces local storage. **Unsynced edits are lost.** Server records and the login password stay unchanged. |

A reset cannot erase another device remotely. If the new password cannot open an older vault on that device, the next verified password sign-in offers to rebuild it. Check for unsynced work before confirming.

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
