[Understand Varavu](../README.md) / [End-to-end flows](README.md) / [Previous · Offline replay](offline-replay.md) / [Next · Deployment and restore](deployment-and-restore.md)

# How does Varavu prevent data from leaking when switching accounts?

When a user signs out, changes accounts, or another browser tab signs into a different account, Varavu bumps a monotonic `sessionRevision`, immediately wipes all in-memory read caches, in-flight GET deduplication maps, totals caches, notification inbox arrays, SSE cursors, timers, and Android OS notifications, and locks any unlocked web offline vault. Every async response, offline database table, and IndexedDB key is strictly partitioned and re-checked against `owner === Auth.getUserId()` before mutating UI state or writing back to storage.

This isolation spans [api.js](../../../frontend/js/utils/api.js), [app.js](../../../frontend/js/app.js), [live-sync.js](../../../frontend/js/utils/live-sync.js), [notifications-center.js](../../../frontend/js/utils/notifications-center.js), [web-store.js](../../../frontend/js/utils/offline/web-store.js), and [offline-ledger.js](../../../frontend/js/utils/offline-ledger.js).

```mermaid
flowchart TB
  Trigger["Sign out, auth-expired, new login,\nor cross-tab storage event"] --> Clear["Auth.clear() / Auth.clearInMemory()"]
  Clear --> Rev["sessionRevision++ & accessToken = null"]
  Clear --> SSE["SseManager.disconnect() & clearCursor(prevOwner)"]
  Clear --> Cache["invalidateReadCache() + clearTotalsCache()"]
  Clear --> Vault["webReadStore.lock() (clears CryptoKey & idle timer)"]
  Clear --> Native["VaravuNotifications.clear() (Android OS tray)"]
  Clear --> Events["Dispatch auth-change / auth-expired"]
  Events --> Live["live-sync.js resetForAccount(nextOwner)"]
  Events --> Notif["notifications-center.js resetState(nextOwner)"]
  Events --> Shell["app.js view-unmount + closeOverlays() + renderShell()"]
```

Combining synchronous teardown (`Auth.clear`) with owner/revision guards on every in-flight promise guarantees that a slow response started under Account A can never paint into Account B's screen or overwrite Account B's cache.

## Step 1: What `Auth.clear()`, `Auth.clearInMemory()`, and `Auth.save()` tear down

In [api.js](../../../frontend/js/utils/api.js):
- **`Auth.clearInMemory()`**:
  1. Calls `SseManager.disconnect()` — cancels pending stream-ticket fetches (`_connecting = null`), clears `_reconnectTimer` and `_watchdogTimer`, empties `_seenEvents`, closes `EventSource`, and resets status to `'idle'`.
  2. Calls `clearNativeNotifications()` -> `VaravuNotifications.clear()` (`NotificationManager.cancelAll()` on Android) so Account A's OS tray alerts disappear immediately.
  3. Increments `sessionRevision++` and calls `invalidateReadCache()` — clears `privateReadCache` (`/query/groups`, `/query/groups/:id/members`, `/auth/me`) and `inflightGets`, and bumps `readCacheGeneration` so any already-running GET cannot repopulate the cache when it finishes.
  4. Sets `accessToken = null`.
  5. Calls `webReadStore.lock()` — increments vault `generation`, drops the in-memory `AES-GCM` and `HMAC` `CryptoKey` objects (`active = undefined`), clears the 15-minute `idleTimer`, and dispatches `web-offline-lock`.
- **`Auth.clear()`** (used on sign-out, password change, and fatal `401`/`403` refresh):
  - Calls `SseManager.clearCursor(this.getUserId())` (removes `sessionStorage['pfa_live_cursor:<uid>']`), runs `clearInMemory()`, and deletes `pfa_token`, `pfa_refresh`, `pfa_userId`, `pfa_email`, `pfa_name`, `pfa_defaultCurrency`, and `pfa_session` from `localStorage`.
  - On Web explicit sign-out (`signOut()`), also writes `pfa_logout_pending = '1'` to prevent a page reload or sibling tab from silently re-authenticating with an unrevoked refresh cookie if the network logout failed.
- **`Auth.save(data)`** (signing into Account B):
  - Checks `if (previousOwner !== String(data.userId))`: locks `webReadStore`, clears `previousOwner`'s SSE cursor, disconnects SSE, and clears native notifications before storing Account B's identity, bumping `sessionRevision++`, invalidating caches, removing `pfa_logout_pending`, scheduling proactive refresh, and kicking offline sync for Account B.

## Step 2: Cross-subsystem reset on `auth-change` and `auth-expired`

Every stateful frontend module subscribes to `auth-change` and `auth-expired`:
1. **Shell & active views ([app.js](../../../frontend/js/app.js))**: Refreshes `webVaultConfigured` for the new account, dispatches `view-unmount` (aborting view `AbortController`s, clearing debounce timers, disconnecting `ResizeObserver`/`IntersectionObserver`), calls `closeOverlays()` to dismiss open modals/drawers, and re-renders either the login screen, the offline unlock screen (if Account B has a configured vault and is offline), or Account B's shell.
2. **Live sync ([live-sync.js](../../../frontend/js/utils/live-sync.js))**: `resetForAccount(owner)` increments `generation++` (cancelling any in-flight `catchUp()` loop), clears `batchTimer`, `pendingBatch`, `dirtyViews`, `lastSyncAt`, `pendingCount`, and `lastError`.
3. **Notification center ([notifications-center.js](../../../frontend/js/utils/notifications-center.js))**: `resetState(owner)` increments `fetchGeneration++`, resets `NOTIF.items = []`, `unread = 0`, `friendRequestUnread = 0`, hides badges, and re-renders if open.
4. **Totals cache ([totals.js](../../../frontend/js/utils/totals.js))**: Cleared whenever `live-sync` flushes or resets, and keyed by account/period.

## Step 3: Multi-tab synchronization and refresh-owner verification

What if Tab 1 signs out or logs into Account B while Tab 2 is still open as Account A?
- **`window.addEventListener('storage')` in [api.js](../../../frontend/js/utils/api.js)**:
  - When `webReadStore` is present and either `pfa_userId` changes or `pfa_session` is cleared (`newValue === null`), Tab 2 immediately calls `Auth.clearInMemory()` (locking the vault and dropping Account A's token and caches), runs `ensureSession()`, and fires `auth-change`.
  - When `pfa_session` transitions to `'1'`, Tab 2 silently refreshes its in-memory access token via the shared `HttpOnly` cookie.
- **Cross-account refresh guard**: Inside `refreshTokens()`, after `POST /api/auth/refresh` returns a new JWT, `api.js` verifies `revision === sessionRevision` AND (when `native || (webReadStore && owner)`) checks `tokenClaims(data.token)?.userId === owner`. If the cookie now belongs to a different account, refresh fails fatally (`err.fatal = true`), triggering `Auth.clear()` and `auth-expired` rather than silently attaching Account B's token to Account A's open DOM.
- **BroadcastChannel owner filter**: Offline sync broadcasts on `BroadcastChannel('varavu-offline-changes')` include `{ owner, kind }`; receiving tabs ignore messages where `data.owner !== browserWriteOwner()`.

## Step 4: Persistent offline storage partitioning across accounts

Offline databases intentionally **preserve** Account A's encrypted data on disk when switching to Account B (so Account A's unsynced offline drafts are not destroyed), while making it cryptographically and structurally inaccessible to Account B:
- **Web IndexedDB ([web-store.js](../../../frontend/js/utils/offline/web-store.js))**:
  - `vaults` is keyed by `owner` UUID — each account has its own salt, passphrase-derived wrapping key, and random 64-byte master secret.
  - `reads` and `state` use composite primary keys `[owner, id]` / `[owner, domain]`, AND every AES-GCM encryption binds `associatedData(1, owner, kind, id)` as Additional Authenticated Data (AAD), preventing cross-account ciphertext substitution.
  - Every async read/write re-checks `session === active && unlocked(owner)` before and after decryption.
- **Android SQLCipher ([offline-ledger.js](../../../frontend/js/utils/offline-ledger.js))**:
  - Every table (`ledger_entries`, `ledger_pending`, `ledger_aliases`, `group_pending`, `cached_reads`, `offline_state`, etc.) includes `owner TEXT NOT NULL` in its primary key and every `SELECT`/`UPDATE`/`DELETE` predicate.
  - `replayTransport()` and `rawRequest()` verify both `Auth.getUserId() === syncOwner` and `tokenClaims(token)?.userId === syncOwner` before transmitting any queued mutation.

## Failure cases and edge behavior

| Failure condition | Behavior |
|---|---|
| In-flight `GET /query/entries` from Account A resolves after switching to Account B | Rejected/ignored by `revision !== sessionRevision`, `readCacheGeneration`, `view-unmount`, and `owner !== Auth.getUserId()` checks in views and `readWebSnapshot`. |
| User taps an older Android OS notification after signing out or switching accounts | `VaravuNotifications.clear()` clears tray items on sign-out/switch; if a tap event races anyway, `consumeNativeNotificationTap` checks `Auth.isLoggedIn()` and `openNotificationTarget` probes `GET /query/groups/:id` (`403`/`404` under the new account -> safe fallback). |
| Browser offline vault left unlocked when switching accounts | `Auth.save()` and `storage` event both call `webReadStore.lock()` synchronously, zeroing the unlocked session reference so Account B sees its own vault state (or prompts to enable/unlock). |
| Account A logs out while offline, then user opens Account B online | `rawRequest()` waits for any in-flight `webLogout` before sending `POST /auth/login`; `Auth.save()` clears `pfa_logout_pending` only on successful login. |
