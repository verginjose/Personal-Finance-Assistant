[Understand Varavu](../README.md) / [Async](README.md) / [Previous · Notification inbox](notification-inbox.md) / [Next · Operations](../06-operations/README.md)

# How does the second device catch up?

A server-sent events (SSE) connection lets Command send messages down a long-lived HTTP response. Redis publishes messages to each listening process. PostgreSQL stores per-account change records so a client can recover after a gap.

```mermaid
sequenceDiagram
  participant UI as Device
  participant Auth
  participant C as Command
  participant DB as PostgreSQL
  participant R as Redis
  UI->>Auth: Request short lived ticket
  UI->>C: Open stream with saved cursor
  C->>C: Subscribe locally
  C->>DB: Fetch replay page
  C-->>UI: Ping and replay frames
  R-->>C: New committed change
  C-->>UI: Change frame
  UI->>C: Request changes since saved cursor
  C-->>UI: Page with next cursor
  UI->>UI: Invalidate and refresh views
```

The [edge router](../../../edge-router/routes.yaml) gives notifications priority 200 and immediate response flushing. [Nginx](../../../frontend/nginx.conf) disables proxy buffering. Never paste a stream URL into an issue. Its ticket is a credential.

## Read the protocol

All paths below are relative to `/api/command/notifications`. [Command](../../../command-service/rust/notifications/mod.rs) uses the verified user context from the gateway.

| Method and suffix | Meaning |
|---|---|
| GET /stream | Subscribe before replay. Send ping every 15 seconds. A truncated page or expired cursor can produce resync-required. |
| GET /changes | No cursor returns a snapshot instruction and nextCursor. With a cursor, limit defaults to 100 and is bounded to 1–200. Invalid cursors fail validation. |
| GET base | Fetch inbox items and unread metadata. Fetching leaves read state unchanged. |
| POST /{id}/read | Mark one account-scoped item read. |
| PATCH base | Apply an observed set of IDs so later arrivals can survive an offline action. |
| POST /read-all or DELETE base | Broad operations for compatible clients. Check scope before using them during replay. |

Example silent frame, with synthetic identifiers only.

```json
{"schemaVersion":1,"eventId":"evt-42","cursor":"v1:42","entity":"group-expense","operation":"update","entityId":"456","groupId":42,"revision":8}
```

The change tells the device what to refresh. A notification has its own ID and user-facing message. Ping only checks connectivity. [Events](../../../command-service/rust/notifications/events.rs) uses pfa:live:events for fan-out and pfa:live:control for session closure. [stream_notifications](../../../command-service/rust/notifications/inbox.rs) subscribes before querying the database and suppresses matching replay IDs in the live queue.

## Reproduce a gap

Command keeps a 64-frame subscriber queue. When another frame cannot fit, Command drops that subscriber so its stream ends after draining. The device can then reconnect and replay. Other subscribers continue independently. Run `cargo test --locked --test live_delivery` from command-service to exercise overflow and simulated two-process delivery.

Suppose a session has cursor 4 and misses delete 5. Update 6 arrives live first. Saving 6 immediately would skip the deletion. [SseManager](../../../frontend/js/utils/api.js) forwards the frame while [catchUp](../../../frontend/js/utils/live-sync.js) advances the stored cursor from the paged feed after dispatching invalidations. It ignores superseded requests and shares a bounded event-ID history. Live events batch for 180 ms. More than five pages triggers broad invalidation and a new snapshot cursor. The Live indicator describes feed catch-up, which can precede completion of individual view reads.

With no messages for 45 seconds the watchdog reconnects. Failed streams obtain fresh tickets with jittered backoff. Reconnection cannot deliver a tray alert to a force-stopped process.

Run `npm test -- tests/live-sync.test.js` from frontend. Also inspect [replay_since](../../../command-service/rust/notifications/changes.rs). It filters transaction IDs against the snapshot horizon. Concurrent transaction ordering, retention expiry, authorization after removal and Redis interruptions still need real database and replica tests.

## Rollout and reversal

Apply [migration 028](../../../db-init/028_change_events.sql) through the normal migration process before rolling out the backend. Check Command's table and sequence grants. Deploy compatible Auth, Command, Query and edge routes before shipping clients. Verify real reads, stream reconnects, unread counts and Prometheus targets. For rollback, restore known-good clients first and keep the additive schema available while older service images resume. Preserve queued device operations and avoid destructive table rollback.
