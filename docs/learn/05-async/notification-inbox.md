[Understand Varavu](../README.md) / [Async](README.md) / [Previous · GPU OCR](gpu-ocr.md) / [Next · SSE and reconnect](sse-and-reconnect.md)

# How do user-facing notifications differ from silent change events?

Varavu separates **what a user reads in the bell inbox** from **what a device uses to refresh its screens**. User-facing notifications live in `finance.notifications` (retained 30 days, with unread counters and read/clear actions). Silent synchronization signals live in `finance.change_events` (retained 24 hours, ordered by commit-visible sequence IDs and versioned cursors `v1:<id>`).

Keeping the two tables separate in [command-service/rust/notifications/](../../../command-service/rust/notifications/mod.rs) lets background mutations (recurring charges, OCR completions, group edits, inbox read actions) update a second device silently without spamming the user's bell, while ensuring the bell inbox itself stays synchronized across devices—including after offline edits.

```mermaid
flowchart LR
  Mut["Ledger, Group, Recurring,\nor /internal/ocr-complete"] -->|"Same or dedicated PG tx"| Notif["finance.notifications\n(30-day retention)"]
  Mut -->|"Same PG tx"| Chg["finance.change_events\n(24-hour retention, xid8)"]
  Notif -->|"After commit: kind=notification"| Redis["Redis Pub/Sub\npfa:live:events"]
  Chg -->|"After commit: kind=change"| Redis
  Redis -->|"SSE event: notification / change"| Clients["Connected devices"]
  Clients -->|"GET /api/command/notifications"| Notif
  Clients -->|"GET /api/command/notifications/changes?cursor=v1:N"| Chg
  Clients -->|"PATCH /api/command/notifications\n(Idempotency-Key + explicit IDs)"| Notif
```

The diagram maps the database tables and routes defined in [notifications/mod.rs](../../../command-service/rust/notifications/mod.rs), [notifications/events.rs](../../../command-service/rust/notifications/events.rs), [notifications/inbox.rs](../../../command-service/rust/notifications/inbox.rs), [notifications/changes.rs](../../../command-service/rust/notifications/changes.rs), and [notifications/ocr.rs](../../../command-service/rust/notifications/ocr.rs). Live inbox volume and active stream counts must be inspected in the running cluster.

## Persist first, publish after commit

In [events.rs](../../../command-service/rust/notifications/events.rs), `send_fields` and `send_batch` insert notification rows into `finance.notifications` **before** publishing to Redis Pub/Sub channel `pfa:live:events`. Each published JSON payload includes the newly assigned `notificationId` so clients can deduplicate live frames against inbox fetches. If PostgreSQL fails the insert, live publish is skipped so a client never receives an unpersisted ghost alert.

Similarly, `changes::record_change` ([changes.rs](../../../command-service/rust/notifications/changes.rs)) runs **inside** the caller's PostgreSQL transaction (`&mut Transaction<'_, Postgres>`), deduplicates target `user_id`s, inserts rows into `finance.change_events` with PostgreSQL's `xid8` column (`DEFAULT pg_current_xact_id()` from [028_change_events.sql](../../../db-init/028_change_events.sql)), and returns `Vec<(Uuid, ChangeEvent)>` for the caller to publish **only after `tx.commit()` succeeds**.

## Why `xid < pg_snapshot_xmin(pg_current_snapshot())` matters

PostgreSQL sequences (`BIGSERIAL`) allocate IDs before commit. If transaction A allocates `id = 100` and commits *after* transaction B allocates and commits `id = 101`, a naive `WHERE id > 99` replay query running while A is still open would return `101`, advance the client's cursor to `v1:101`, and permanently skip `100` once A commits.

Both `latest_cursor` and `replay_since` in [changes.rs](../../../command-service/rust/notifications/changes.rs) filter:

```sql
WHERE user_id = $1 AND id > $2 AND xid < pg_snapshot_xmin(pg_current_snapshot())
```

That snapshot horizon hides rows from transactions newer than the oldest still-running transaction, so a cursor never jumps past an in-flight commit. When a cursor predates the retained 24-hour window (`cursor_id + 1 < MIN(id)`) or exceeds `last_value`, `replay_since` sets `resyncRequired: true` and returns the latest safe cursor so the client performs a full view refresh.

## Inbox routes and safe observed-set mutations

All routes sit under `/api/command/notifications` (verified user identity from `edge-router`'s `x-user-id` header):

| Route | Behavior |
|---|---|
| `GET /notifications` | Paginated (`page` default `0`, `size` default `30`, max `100`), optional `filter=unread` and `excludeEvents=<csv>` (up to 20 names). Returns `items`, `unread`, `total`, `friendRequestUnread`, `page`, `totalPages`, and `observedMutationProtocol: 1`. Does not mutate read state. |
| `POST /notifications/{id}/read` | Marks one account-scoped item read and records a `notification-inbox` / `read` change event. |
| `PATCH /notifications` | **Observed-set mutation:** Accepts `{"action": "read" \| "clear", "ids": [...]}` (1–100 positive IDs, sorted & deduplicated) with a required `Idempotency-Key` starting with `varavu-notifications:`. Claims `notification.observed` via `idempotency::claim` inside the transaction, mutates **only** those explicit IDs, and records a `notification-inbox` change event with `mutationId`. |
| `POST /notifications/read-all` & `DELETE /notifications` | Broad account-wide read/clear operations for compatible online clients (also emit `notification-inbox` change events). |
| `GET /notifications/changes` | Paged replay (`limit` default `100`, bounded `1..=200`). Omitting `cursor` returns `resyncRequired: true` with `nextCursor`. |
| `GET /notifications/stream` | Long-lived SSE endpoint (covered in detail in [SSE and reconnect](sse-and-reconnect.md)). |

## OCR completion callbacks (`/internal/*`)

[notifications/ocr.rs](../../../command-service/rust/notifications/ocr.rs) exposes three internal routes authenticated by `X-Internal-Token` (`INTERNAL_API_TOKEN`):

- `GET /internal/ocr-admission` — Checks Redis key `pfa:home-safe:thermal` (1-second timeout); returns `204` if `"normal"`, `503` otherwise.
- `POST /internal/ocr-complete` & `POST /internal/batch-ocr-complete` — Persist the OCR result as a user-facing notification via `send_raw`, then record and publish a silent `receipt` change event with operation `ocr-completed`, `batch-ocr-completed`, or `ocr-failed`.

## Worked example: marking notifications read offline without wiping new arrivals

1. On Android while offline, a user opens their cached inbox showing notification IDs `[12, 14, 15]` and taps "Mark read".
2. While the phone is offline, a recurring rent charge inserts notification ID `19` on the server.
3. If the phone replayed `POST /notifications/read-all` on reconnect, notification `19` (which the user never saw) would silently become read.
4. Instead, the client replays `PATCH /api/command/notifications` with `Idempotency-Key: varavu-notifications:<uuid>` and `{"action": "read", "ids": [12, 14, 15]}`. `command-service` marks only `[12, 14, 15]` read, leaves `19` unread, stores the idempotency outcome (`{"affected": 3}`), and publishes a `notification-inbox` change event so the user's laptop browser updates its unread badge too.

## Realistic failure case: cursor expired after a weekend offline

A browser tab stays closed for 36 hours. Meanwhile, `maintenance()` in [jobs.rs](../../../command-service/rust/jobs.rs) prunes `finance.change_events` older than 24 hours.

When the tab reconnects with its saved `cursor=v1:42`, `replay_since` sees `42 + 1 < min_retained` and returns `resyncRequired: true` (or emits a `resync-required` SSE frame with `"reason": "cursor-expired"` and `nextCursor`). The frontend invalidates its views, fetches fresh snapshots from `query-service` and `GET /notifications`, and saves the new `nextCursor` without missing any intermediate deletes.

## Safe read-only verification

Run the Rust unit tests for cursor parsing, observed-set validation, and live delivery locally:

```bash
cargo test --locked --manifest-path command-service/Cargo.toml --lib notifications::
cargo test --locked --manifest-path command-service/Cargo.toml --test live_delivery
```

On a live cluster, inspect recent change-event counts and inbox volume without exposing user content:

```bash
DB_USER=$(sed -n 's/^DB_USER=//p' .env); DB_NAME=$(sed -n 's/^DB_NAME=//p' .env)
kubectl -n pfa exec postgres-primary-0 -c postgres -- \
  psql -U "$DB_USER" -d "$DB_NAME" -c \
  "SELECT entity, operation, count(*) FROM finance.change_events GROUP BY entity, operation ORDER BY count(*) DESC;"
```
