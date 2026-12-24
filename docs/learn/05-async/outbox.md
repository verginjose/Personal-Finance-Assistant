[Understand Varavu](../README.md) / [Async](README.md) / [Previous · Section overview](README.md) / [Next · RabbitMQ routing](rabbitmq-routing.md)

# How does the transactional outbox guarantee cache invalidation and expense fan-out?

Varavu writes side-effect records into PostgreSQL table `finance.outbox_events` inside the **same database transaction** as the business mutation, then processes them asynchronously in a background loop in [jobs.rs](../../../command-service/rust/jobs.rs). Because the outbox row commits or rolls back atomically with the ledger change, a Redis blip or pod restart cannot silently drop a shared-expense fan-out or leave stale read caches behind.

In Varavu's Command Query Responsibility Segregation (CQRS) architecture, `command-service` writes to `postgres-primary` while `query-service` serves reads from `postgres-replica` and caches responses in Redis keyed by per-user and per-group generation tokens. The outbox worker bridges that gap: it completes group expense fan-out and advances the Redis generation and Write-Ahead Log (WAL) Log Sequence Number (LSN) keys in [cache.rs](../../../command-service/rust/cache.rs).

```mermaid
sequenceDiagram
  participant Handler as "HTTP handler or recurring job"
  participant PG as "PostgreSQL primary"
  participant Worker as "outbox() task"
  participant Redis as "Redis"

  Handler->>PG: BEGIN, mutate ledger + INSERT outbox_events
  Handler->>PG: SELECT pg_notify('pfa_outbox', ''), COMMIT
  PG-->>Worker: "LISTEN pfa_outbox wake-up (or 5s fallback poll)"
  Worker->>PG: "Claim up to 16 PENDING rows (FOR UPDATE SKIP LOCKED)"
  Worker->>PG: "Optional FANOUT + SELECT pg_current_wal_insert_lsn()"
  Worker->>Redis: "Lua script: monotonic WAL LSN (30s TTL) + INCR gen"
  Worker->>PG: "UPDATE outbox_events SET status='PROCESSED' WHERE id & lease_token"
```

The diagram shows the intended outbox lifecycle implemented in [jobs.rs](../../../command-service/rust/jobs.rs) and [cache.rs](../../../command-service/rust/cache.rs). Rollback of the originating transaction emits no `pg_notify` wake-up and leaves no outbox row. Runtime backlog size and retry counts depend on the live cluster.

## Schema and delivery state machine

Migration [026_outbox_delivery.sql](../../../db-init/026_outbox_delivery.sql) extends `finance.outbox_events` with delivery-tracking columns and partial indexes:

- **Lease and retry columns:** `attempt_count` (default `0`), `next_attempt_at` (default `now()`), `last_attempt_at`, `last_error` (up to 160 chars), `lease_token` (UUID), `processed_at`, and `failed_at`.
- **Partial indexes:** `outbox_eligible_idx` on `(next_attempt_at, id) WHERE status = 'PENDING'` for fast worker claims, and `outbox_processed_retention_idx` on `(coalesce(processed_at, created_at), id) WHERE status = 'PROCESSED'` for bounded cleanup.

When `command-service` starts (`jobs::spawn_all`), it spawns the `outbox` task. The loop obeys four key invariants:

1. **LISTEN before scan:** It opens a `PgListener` on channel `pfa_outbox` (3-second connect timeout) *before* claiming rows, so a commit cannot slip between an empty scan and the wait. If `LISTEN` is unavailable, it falls back to 1-second polling; when connected, it waits up to 5 seconds on `try_recv()` so missed notifications or older writers still reconcile promptly.
2. **Multi-replica safe claiming:** `claim_outbox` selects up to 16 `PENDING` rows whose `next_attempt_at <= now()` using `FOR UPDATE SKIP LOCKED`, stamps a fresh UUID `lease_token`, pushes `next_attempt_at` forward by 2 minutes (the delivery lease), and increments `attempt_count` (capped at 13). Multiple `command-service` replicas (2 by default in [command-service.yaml](../../../k8s/apps/command-service.yaml), 1 in the optional [k8s/home-safe](../../../k8s/home-safe/kustomization.yaml) overlay) never claim the same row simultaneously.
3. **Bounded execution and retry budget:** Each delivery has a 5-second timeout (`tokio::time::timeout`).
   - On success: `status = 'PROCESSED'`, `processed_at = now()`, `lease_token = NULL`.
   - On failure with `attempt < 12`: `status = 'PENDING'`, `last_error` set, `next_attempt_at` scheduled with jittered exponential backoff (`retry_delay`: ceiling `min(5 * 2^(attempt-1), 900)` seconds, jittered across `[ceiling/2, ceiling]`).
   - On failure with `attempt >= 12` (or if `attempt > 12` because prior leases expired without acknowledgement): `status = 'FAILED'`, `failed_at = now()`, `outbox.failed` counter incremented.
4. **Conditional acknowledgement:** The final `UPDATE` matches `WHERE id = $1 AND lease_token = $2`. If a stalled worker wakes up after its 2-minute lease was reclaimed by another replica, it cannot overwrite the newer owner's state.

## What `deliver_outbox` actually does

Depending on `event_type`, `deliver_outbox` resolves the affected user and group scopes:

| `event_type` | Work performed | Scopes invalidated in Redis |
|---|---|---|
| `FANOUT` | Calls `groups::fanout_expense(a, entity)` to materialize personal ledger entries for a shared expense, then looks up `group_id` and all non-null `user_id`s in `groups.group_members` | All group members (`user:<uuid>`) and the group (`group:<id>`) |
| `GROUP_CACHE` | Looks up all non-null `user_id`s in `groups.group_members` for `entity` (`group_id`) | All group members (`user:<uuid>`) and `group:<id>` |
| Other (`CREATE`, etc.) | Uses the row's single `user_id` | `user:<uuid>` only |

It then calls `cache::publish_tokens`, which queries `SELECT pg_current_wal_insert_lsn()::text` on the primary and runs an atomic Redis Lua script (`PUBLISH`) that:
- Compares the 64-bit LSN split into high/low 32-bit hex halves against `finance:wal:<scope>`, updating it only if the new LSN is strictly greater (with a 30-second Time To Live (TTL)).
- Increments `finance:gen:<scope>` so cached query responses for older generations are bypassed.

## Housekeeping, retention, and metrics

Every 60 seconds, the outbox loop runs two maintenance queries:

- **`prune_outbox`:** Deletes `PROCESSED` rows older than `OUTBOX_RETENTION_DAYS` (default `30` days) in up to 8 batches of 250 rows (`FOR UPDATE SKIP LOCKED`). Rows with `status = 'FAILED'` are **never** pruned automatically so operators can investigate and replay them.
- **`measure_outbox`:** Exports Prometheus gauges `outbox.pending`, `outbox.failed_current`, and `outbox.oldest_eligible_age_seconds`, alongside counters `outbox.retried`, `outbox.failed`, and histogram `outbox.processing_seconds`.

> **Repository default vs. home-safe overlay:** In [command-service.yaml](../../../k8s/apps/command-service.yaml), `command-service` runs 2 replicas. In the optional [k8s/home-safe](../../../k8s/home-safe/README.md) profile, it runs 1 replica with `DB_MAX_CONNECTIONS=10`, and the persistent `PgListener` consumes 1 connection from that pool.

## Worked example: a group expense fan-out

1. Alice creates a ₹1,200 shared dinner expense in group 42. `command-service` commits the shared expense and inserts an outbox row `(user_id=alice, event_type='FANOUT', entity_id=88, status='PENDING')`, plus `SELECT pg_notify('pfa_outbox', '')`.
2. One `command-service` replica wakes immediately from `LISTEN pfa_outbox` and runs `claim_outbox`, setting `lease_token=<uuid>`, `attempt_count=1`, and `next_attempt_at=now() + 2 min`.
3. `deliver_outbox` runs `groups::fanout_expense(a, 88)`, loads accepted/linked members of group 42, reads `pg_current_wal_insert_lsn()` (for example, *illustrative* `0/1A4F2C0`), and executes the Redis Lua script to bump `finance:gen:group:42`, `finance:gen:user:<alice>`, and `finance:gen:user:<bob>` and set their `finance:wal:*` keys to `0/1A4F2C0`.
4. The row is updated to `status='PROCESSED'`, `processed_at=now()`, `lease_token=NULL`. Subsequent reads by Bob through `query-service` wait for the replica to pass `0/1A4F2C0` and see the updated group total.

## Realistic failure case: Redis restarts during a burst of writes

Suppose `redis-0` restarts and rejects connections for 40 seconds while users add expenses:

- **Attempts 1–2 fail:** `cache::publish_tokens` returns `false`, yielding `last_error = "cache publication failed"`. Each row stays `PENDING` with `next_attempt_at` pushed back by jittered exponential backoff (attempt 1 waits 2–5 seconds, attempt 2 waits 5–10 seconds, attempt 3 waits 10–20 seconds).
- **No head-of-line blocking:** Because `claim_outbox` orders by `(next_attempt_at, id)` and filters `next_attempt_at <= now()`, deferred rows are skipped until their backoff expires.
- **Recovery or exhaustion:** Once Redis returns, subsequent attempts succeed and advance the LSN watermarks. Only if Redis stays unreachable across all 12 attempts (spanning roughly an hour of escalating backoff up to 900 s per step) does a row transition to `FAILED`, where it remains retained until an operator investigates and resets `status = 'PENDING'`, `attempt_count = 0`, `next_attempt_at = now()`.

## Safe read-only verification

Run the disposable-PostgreSQL regression test locally (or inspect how CI runs it in [native-validation.yml](../../../.github/workflows/native-validation.yml)):

```bash
cargo test --locked --manifest-path command-service/Cargo.toml --lib -- --list | grep outbox
```

Against a live cluster (`KUBECONFIG="$HOME/.kube/k3s.yaml"`), inspect outbox status counts without mutating rows:

```bash
DB_USER=$(sed -n 's/^DB_USER=//p' .env); DB_NAME=$(sed -n 's/^DB_NAME=//p' .env)
kubectl -n pfa exec postgres-primary-0 -c postgres -- \
  psql -U "$DB_USER" -d "$DB_NAME" -c \
  "SELECT status, count(*), min(created_at) AS oldest FROM finance.outbox_events GROUP BY status ORDER BY status;"
```

*Illustrative* healthy output:

```text
  status   | count |           oldest
-----------+-------+----------------------------
 PROCESSED |  1420 | 2026-12-01 08:15:11.204119
(1 row)
```
