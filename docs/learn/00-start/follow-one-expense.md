[Understand Varavu](../README.md) / [00 · Start](README.md) / [Previous · Glossary](glossary.md) / [Next · 01 Network](../01-network/README.md)

# What changes when Alex edits Dinner?

One shared expense can produce different results for two people. Alex sees the saved bill. Asha sees her share, a different balance and an unread update. Both devices need fresh data even when the person who made the change receives no notification.

Use synthetic group 42 and expense 456. Alex pays the full amount. Only Alex and Asha participate, equally, with no other debt. Revision 7 is the test's starting version.

```mermaid
sequenceDiagram
  participant B as Alex
  participant C as Command
  participant P as PostgreSQL
  participant R as Redis
  participant A as Asha
  participant Q as Query
  B->>C: PUT 456 with revision 7
  C->>P: Check access and version
  C->>P: Save shares and change rows
  P-->>C: Commit revision 8
  C->>R: Invalidate group and user caches
  C->>P: Persist intended notice
  C-->>R: Publish live signals
  R-->>C: Fan out to subscribers
  C-->>A: Stream change and notice
  A->>Q: Refresh group 42
  Q-->>A: Dinner 700 and share 350
```

## Follow the same ID

| Action at the gateway | Database effect | Asha's view |
|---|---|---|
| POST /api/command/groups/42/expenses | Create a shared expense and participant splits | Dinner ₹500, owes ₹250 |
| PUT /api/command/groups/42/expenses/456 | Replace shares, update amount and increment revision | Dinner ₹700, owes ₹350 |
| DELETE /api/command/groups/42/expenses/456 | Remove splits and shared expense | No Dinner row, settled balance |

In [expenses.rs](../../../command-service/rust/groups/expenses.rs), check add_expense, update_expense and delete_expense. The full edit includes old and new split participants plus affected users and the actor when recording changes. A notice has separate recipient rules. An expense editor must pass the membership and editor checks. Possessing a group ID alone grants no access.

The edit and deletion transaction includes the idempotency result, a GROUP_CACHE outbox entry and per-account rows in [finance.change_events](../../../db-init/028_change_events.sql). The outbox records work that can run later. After commit the handler evicts caches, sends notices and publishes changes. A crash during this interval can leave a durable change without its corresponding notice. Inspect [send_raw](../../../command-service/rust/notifications/events.rs) before assuming the inbox is complete.

## Rows, cache keys, and outbox work

| Layer | Exact artifact touched for group `42`, expense `456` | Deep-dive guide |
|---|---|---|
| Edge & Auth | `edge-router` ForwardAuth calls `/api/auth/verify`, strips client `X-User-Id`, injects verified user/session headers | [Traefik API](../01-network/traefik-api.md), [Auth & sessions](../03-app/auth-and-sessions.md) |
| Primary DB tables | `groups.shared_expenses` (`id=456`, `revision` 7 -> 8 -> deleted), `groups.expense_splits`, `activity.group_activities`, `finance.idempotency_records`, `finance.outbox_events` (`GROUP_CACHE` + personal ledger sync), `finance.change_events` (one row per affected account + actor) | [PostgreSQL schema](../04-data/postgres-schema.md), [Outbox](../05-async/outbox.md) |
| Redis keys & channels | `finance:gen:group:42` incremented, `finance:wal:group:42` set to `pg_current_wal_insert_lsn()` (30 s TTL), plus `finance:gen:user:<id>` and `finance:wal:user:<id>`; live fan-out published to `pfa:live:events` | [Redis keys & TTL](../04-data/redis-keys-and-ttl.md), [Cache invalidation](../04-data/cache-invalidation.md) |
| Cross-pod SSE | Every Command replica subscribed to `pfa:live:events` forwards `change` (silent) and `notification` (user-facing, excluding actor) to local streams | [SSE & reconnect](../05-async/sse-and-reconnect.md), [Notification inbox](../05-async/notification-inbox.md) |
| Replica read guard | Query checks `finance:wal:group:42` and polls standby replay up to 30 ms (`fallback_required`), falling back to the primary pool if the replica lags | [Read after write](../04-data/read-after-write.md) |
| Client UI sync | Shared `live-sync.js` batches events (180 ms), invalidates local read/totals caches, refreshes visible group list/balances/activity in place, and leaves unread inbox items untouched until explicit user action | [Offline ledgers](../03-app/offline-ledgers.md), [Conflicts & replay](../03-app/conflicts-and-replay.md) |

## Break the happy path

1. **Stale concurrent edit (HTTP `409 Conflict`)**: Asha is also an authorized editor with expense `456` open at revision `7`. Her `PUT` sends `X-Expense-Revision: 7`. After Alex commits revision `8`, `check_revision` rejects Asha's write with HTTP `409`. Her modal displays the conflict banner (**Review changes** / **Keep editing**) without wiping her draft, focus, or caret. Never substitute revision `8` automatically. (Older clients that omit the header are still accepted for backward compatibility and retain a stale-write risk.)
2. **Offline device catch-up**: If Asha's phone is offline during the edit to ₹700 and deletion, it misses the Redis Pub/Sub broadcast. When connectivity returns or the app resumes, `live-sync.js` calls `GET /api/command/notifications/changes?cursor=...`, replays the durable `finance.change_events` rows, advances the cursor only after applying updates, and converges to the deleted state.
3. **Different Command replica**: If Alex writes to Command replica A while Asha's SSE stream is pinned to Command replica B, Command A commits to PostgreSQL and publishes to Redis Pub/Sub `pfa:live:events`; Command B receives the message and forwards it over Asha's open stream without duplicate local delivery.
4. **Replica lag**: If the event arrives before PostgreSQL standby replay catches up, Query waits up to 30 ms (`WAIT_LIMIT`) and switches that read to the primary pool. See [read-after-write.md](../04-data/read-after-write.md) and run the [synthetic browser validation](../08-flows/live-sync-validation.md) to reproduce the full sequence locally.
