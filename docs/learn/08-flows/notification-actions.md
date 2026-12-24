[Understand Varavu](../README.md) / [End-to-end flows](README.md) / [Previous · Receipt OCR pipeline](receipt-ocr-pipeline.md) / [Next · Offline replay](offline-replay.md)

# How do live notifications, read states, observed clears, and deep links work?

Notifications are persisted in `finance.notifications` **before** `command-service` publishes them over Redis Pub/Sub (`pfa:live:events`) to active Server-Sent Events (SSE) streams. Receiving a notification in the foreground displays a brief toast and increments the bell badge **without ever marking the item read automatically**. Opening the Updates drawer/sheet lets you mark individual items read, apply observed-ID `PATCH /command/notifications` batch reads or clears so newly arrived unseen items are never wiped, and deep-link straight to the affected group, expense, receipt, or fallback screen if the target was deleted.

This flow connects [inbox.rs](../../../command-service/rust/notifications/inbox.rs), [events.rs](../../../command-service/rust/notifications/events.rs), [notifications-center.js](../../../frontend/js/utils/notifications-center.js), [native-notifications.js](../../../frontend/js/utils/native-notifications.js), and [VaravuNotificationsPlugin.java](../../../mobile/native/VaravuNotificationsPlugin.java).

```mermaid
sequenceDiagram
  participant Cmd as "command-service (events.rs / inbox.rs)"
  participant PG as "PostgreSQL (finance.notifications)"
  participant Redis as "Redis (pfa:live:events)"
  participant SSE as "api.js SseManager"
  participant UI as "notifications-center.js"
  Cmd->>PG: "INSERT finance.notifications RETURNING id"
  Cmd->>Redis: "PUBLISH pfa:live:events {kind:notification, userId, payload}"
  Redis-->>SSE: "SSE event: notification (deduped by notificationId)"
  SSE->>UI: "Dispatch app-notification (never calls /read)"
  UI->>UI: "Prepend to NOTIF.items, increment unread badge, show foreground toast"
  Note over UI,Cmd: "User explicitly clicks Mark all read or Clear updates"
  UI->>Cmd: "PATCH /api/command/notifications {action:clear, ids:[...observed]}"
  Cmd->>PG: "idempotency::claim + DELETE ... WHERE user_id=$1 AND id=ANY($2)"
  Cmd->>PG: "INSERT change_events (notification-inbox:clear) + COMMIT"
  Cmd-->>UI: "200 {affected: N} (unseen newer arrivals remain untouched)"
```

Separating delivery (`notification` SSE frame) from explicit read actions (`POST /:id/read` or `PATCH /command/notifications`) guarantees that background tabs, overlapping toasts, and burst arrivals never silently hide unread updates.

## Step 1: Stream setup and SSE delivery (no automatic reads)

1. **Stream ticket**: Because browser `EventSource` cannot attach an `Authorization` header, `SseManager.connect()` in [api.js](../../../frontend/js/utils/api.js) calls `POST /api/auth/stream-ticket` (`sessions::ticket`) for a 120-second single-purpose JWT (`purpose = "stream"`), then opens `GET /api/command/notifications/stream?ticket=<jwt>&cursor=<cursor>`. Nginx explicitly omits query strings from access logs (`$uri` in [frontend/nginx.conf](../../../frontend/nginx.conf)) so stream tickets are never logged.
2. **Subscribe-before-replay**: `inbox::stream_notifications` ([inbox.rs](../../../command-service/rust/notifications/inbox.rs)) registers the subscriber on `Events` **before** querying `finance.change_events` for missed `?cursor=` events, preventing events from falling into a gap. It sends an initial `ping` frame (carrying the latest `v1:<id>` cursor if none was supplied), followed by 15-second heartbeats (guarded client-side by a 45-second watchdog).
3. **Foreground vs background presentation**:
   - **Foreground (`visibilityState === 'visible'`)**: `SseManager` deduplicates by `owner:n:<notificationId>` (500-entry ring) and dispatches `app-notification`. [notifications-center.js](../../../frontend/js/utils/notifications-center.js) merges the item into `NOTIF.items`, increments `NOTIF.unread`, updates `[data-notif-badge]`, and shows a single coalesced 5-second toast (`(+N more)` during bursts, pausing on hover/focus). **Zero read writes are issued.**
   - **Background (`visibilityState !== 'visible'`)**: `showSystemNotification()` uses `webNotificationPayload()` (browser `Notification` API) or `nativeNotificationPayload()` (Android `VaravuNotificationsPlugin.show`). The native bridge passes only an allowlisted category, positive integer `id`, sanitized body (`<=240` chars), and optional `groupId`/`expenseId`/`targetRoute` — never tokens or user IDs — and sets `VISIBILITY_PRIVATE` with a generic lock-screen public version.

## Step 2: Opening the Updates drawer/sheet and marking single reads

1. Clicking the sidebar bell or mobile header bell calls `openNotificationsPanel()` ([notifications-center.js](../../../frontend/js/utils/notifications-center.js)), which mounts a modal drawer (desktop) or sheet (mobile), displays `All` / `Unread` filter toggles, groups rows by `Today` / `Yesterday` / `Earlier`, and fetches `GET /api/command/notifications?page=0&size=25&excludeEvents=friend-invite,friend-invite-accepted` (plus `filter=unread` when toggled).
2. **Stale-response protection**: `fetchGeneration` cancels out-of-order inbox responses, and `mergeItems()` preserves existing `readAt` timestamps when merging pages.
3. **Single-item read (`POST /api/command/notifications/:id/read`)**: Clicking **Mark as read** or opening an unread item calls `markItemRead(item)`:
   - Optimistically sets `item.readAt` and decrements `NOTIF.unread`.
   - Posts `POST /command/notifications/:id/read` (which is durably queued offline in [notification-reads.js](../../../frontend/js/utils/offline/notification-reads.js) when offline storage is unlocked or Android is active, and projects over cached inbox reads).
   - Server `inbox::mark_read` runs `UPDATE finance.notifications SET read_at=now() WHERE id=$1 AND user_id=$2 AND read_at IS NULL` and records a `notification-inbox:read` change event so the user's other devices decrement their badge too.

## Step 3: Observed `PATCH /api/command/notifications` vs unscoped fallbacks

When a new notification arrives *while* the user is about to click **Mark all read** or **Clear notifications**, an unscoped wipe would silently mark or delete the unseen arrival. Varavu solves this with `observedMutationProtocol: 1`:

1. **Observed mark-all-read (`markAllObservedRead`)**: When all inbox items fit in the loaded window (`NOTIF.total <= 25`), [notifications-center.js](../../../frontend/js/utils/notifications-center.js) collects the exact positive integer IDs of visible unread items and calls:
   ```text
   PATCH /api/command/notifications
   X-Idempotency-Key: varavu-notifications:read:<uuid>
   {"action": "read", "ids": [101, 102, ...]}
   ```
   (When `NOTIF.total > 25`, or if an older server responds `404`/`405`, it falls back to `POST /command/notifications/read-all`.)
2. **Observed clear (`clearObservedNotifications`)**: Prompts with `confirmModal`, collects the exact loaded `observedIds`, and chunks them in batches of 100 to `PATCH /command/notifications` with `{"action": "clear", "ids": [...]}` and `X-Idempotency-Key: varavu-notifications:clear:<uuid>` (falling back to `DELETE /command/notifications` only on `404`/`405`).
3. **Server handling (`inbox::mutate_observed`)**: Requires an `X-Idempotency-Key` starting with `varavu-notifications:`, validates 1–100 positive IDs (sorting and deduplicating before hashing), claims `notification.observed` in `finance.idempotency_records` (30-day retention), executes owner-scoped `UPDATE ... WHERE user_id=$1 AND id=ANY($2)` or `DELETE ... WHERE user_id=$1 AND id=ANY($2)`, emits `notification-inbox:read|clear`, and returns `200 {"affected": N}`.
4. **Offline queueing**: In [api.js](../../../frontend/js/utils/api.js) and [notification-reads.js](../../../frontend/js/utils/offline/notification-reads.js), `PATCH /command/notifications` routes through `writeThroughVault` -> `notificationReads.markObserved()`, projecting locally immediately and replaying only those exact observed IDs on reconnect so any notifications arriving during the outage survive intact.

## Step 4: Deep-linking and deleted-target fallback

Tapping a notification row, foreground toast **View** button, or Android system notification (`consumeNativeNotificationTap` in [app.js](../../../frontend/js/app.js)) invokes `openNotificationTarget(item)`:
1. Marks the item read first if unread, closes the drawer, and inspects `event`, `targetRoute`, `groupId`, `expenseId`, and `payload`:
   - `friend-invite` / `friend-invite-accepted` / `targetRoute === 'friends'` -> `/split?list=friends`
   - `ocr-completed` / `batch-ocr-completed` / `ocr-failed` / `receiptId` -> `/bill-scanner`
   - `goal` events -> `/goals`
   - `recurring-processed` / `targetRoute === 'transactions'` -> `/transactions`
   - `groupId` present -> probes `GET /api/query/groups/<groupId>` first:
     - If `403` or `404`: toasts `"This group is no longer available."` and navigates safely to `/split`.
     - If `event === 'group-removed'`: toasts `"You were removed from that group."` and navigates to `/split`.
     - Otherwise navigates to `/split?group=<groupId>` (or `?group=<groupId>&expense=<expenseId>` when `expenseId` is present; if the expense itself was deleted, `split.js` falls back cleanly to the group feed).
   - Fallback -> `/dashboard`.

## Failure cases and edge behavior

| Failure condition | Behavior |
|---|---|
| `markItemRead`, `markAllObservedRead`, or `clearObservedNotifications` fails online | Restores previous `NOTIF.items` and `NOTIF.unread` snapshot (guarded by `Auth.getUserId() === owner`) and shows an error toast. |
| Android 13+ notification permission denied or OS channel disabled | `VaravuNotificationsPlugin.show` resolves silently as a no-op; the Updates drawer displays `"Device alerts are off. In-app updates continue to arrive here."` |
| Slow SSE client overflows the 64-frame server channel (`SUBSCRIBER_QUEUE_CAPACITY`) | `Events::deliver_local` increments `sse.queue_drops_total` and drops the subscriber; the client reconnects and catches up via `/command/notifications/changes`. |
| `PATCH /command/notifications` sent with >100 IDs, empty array, or non-positive ID | `400 Supply 1 to 100 positive notification IDs`. |
