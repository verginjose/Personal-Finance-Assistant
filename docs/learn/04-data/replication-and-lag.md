[Understand Varavu](../README.md) / [Data layer](README.md) / [Previous · WAL & checkpoints](wal-and-checkpoints.md) / [Next · Read after write](read-after-write.md)

# How does `postgres-replica` stay in sync, and why can reads lag behind writes?

`postgres-replica` initializes once from `postgres-primary` via `pg_basebackup` and then runs asynchronous physical streaming replication over TLS (`verify-full`). Every committed WAL record crosses four distinct stages—`sent_lsn`, `write_lsn`, `flush_lsn`, and `replay_lsn`—and a query on the replica only sees a write after **`replay_lsn`** passes that commit's LSN.

Because replication is asynchronous (no `synchronous_standby_names` is configured on `postgres-primary`), there is always a brief window—usually a few milliseconds, longer under write bursts or replica load—where `postgres-primary` has committed an edit or deletion while `postgres-replica` still serves the prior row.

```mermaid
sequenceDiagram
  participant Primary as "postgres-primary (walsender)"
  participant Net as "TLS stream (verify-full)"
  participant Recv as "postgres-replica (walreceiver)"
  participant Startup as "postgres-replica (startup replay)"
  participant Qry as "query-service (read pool)"
  Primary->>Net: "1. sent_lsn: send WAL bytes for Dinner 500 -> 700 (LSN 0/1A05240)"
  Net->>Recv: "2. write_lsn: write WAL bytes to standby OS page cache"
  Recv->>Recv: "3. flush_lsn: fsync standby pg_wal/"
  Note over Startup,Qry: "Bytes are on standby disk, but Dinner is STILL 500 to SQL readers!"
  Recv->>Startup: "4. replay_lsn: apply redo record to standby shared_buffers"
  Note over Startup,Qry: "pg_last_wal_replay_lsn() >= 0/1A05240: Dinner is now 700!"
  Qry->>Startup: "SELECT pg_last_wal_replay_lsn() >= '0/1A05240'::pg_lsn -> true"
```

The diagram separates the four replication progress milestones on the standby. Only when `replay_lsn` advances past the commit's LSN does a SQL query against `postgres-replica` observe the new version.

## 1. Bootstrapping `postgres-replica` (`pg_basebackup`)

In [k8s/infrastructure/postgres-replica.yaml](../../../k8s/infrastructure/postgres-replica.yaml), the StatefulSet runs a `basebackup` initContainer on first boot:

1. If `$PGDATA/PG_VERSION` already exists on the 5 GiB PVC, it exits immediately and reuses the existing standby directory.
2. Otherwise, it waits until `pg_isready -h postgres-primary -p 5432` succeeds, then executes:
   ```sh
   pg_basebackup \
     -d "host=postgres-primary port=5432 user=${POSTGRES_USER} password=${POSTGRES_PASSWORD}" \
     -D "$PGDATA" -Fp -Xs -P -R
   ```
   - `-Fp`: Plain directory format.
   - `-Xs`: Streams WAL generated during the base backup in parallel so the copy is consistent.
   - `-R`: Writes `standby.signal` and `primary_conninfo` into `postgresql.auto.conf`, configuring the main container to boot directly in hot-standby streaming mode using `PGSSLMODE=verify-full` and `/etc/postgres-tls/ca.crt`.
3. The main container runs with `max_connections=200` (must be `>=` primary's `max_connections=200` or PostgreSQL refuses hot-standby queries), `shared_buffers=512MB`, and `effective_cache_size=2GB`. Notice `postgres-primary.yaml` also carries `argocd.argoproj.io/sync-wave: "1"` so Argo CD waits for healthy dependencies during syncs.

## 2. Continuing the Dinner trace: `UPDATE` and a worked stale read after `DELETE`

Trace what happens if Alex **deletes** Dinner (expense 456) in group 42 right after editing it to ₹700:

1. **Primary commit**: `command-service` deletes splits and expense 456 on `postgres-primary` and commits at WAL LSN `0/1A05900` (illustrative).
2. **WAL watermark published**: Immediately after `tx.commit()`, [cache::publish_tokens](../../../command-service/rust/cache.rs) queries `SELECT pg_current_wal_insert_lsn()::text` → gets `0/1A05900`, and executes its Redis Lua script to:
   - `INCR finance:gen:group:42` and `INCR finance:gen:user:<alex>`, `finance:gen:user:<asha>`
   - `SET finance:wal:group:42 "0/1A05900" EX 30` (and the same for both user scopes, only advancing monotonically using numeric high/low hex halves so `0/100` > `0/FF`).
3. **Without safeguards (what causes a ghost row)**: Suppose Asha's browser reloads `GET /api/query/groups/42/expenses` 8 ms later while `postgres-replica` has `flush_lsn = 0/1A05900` but `replay_lsn = 0/1A05400`. If Query ran straight against `postgres-replica`, expense 456 would reappear in Asha's list—even though Alex already saw "Expense deleted successfully".
4. **With Varavu's actual safeguards** ([query-service/rust/routes.rs](../../../query-service/rust/routes.rs) and [query-service/rust/replica.rs](../../../query-service/rust/replica.rs)):
   - Query builds read scopes `["user:<asha>", "group:42"]`.
   - `fallback_required()` fetches `MGET finance:wal:user:<asha> finance:wal:group:42` from Redis and picks the numerically highest LSN (`0/1A05900`).
   - It polls `SELECT coalesce(pg_last_wal_replay_lsn() >= '0/1A05900'::pg_lsn, true)` on `postgres-replica` every **10 ms** (`POLL_INTERVAL`) under a total **30 ms** timeout (`WAIT_LIMIT`, covering Redis, pool acquire, and SQL probes together), recording histogram `pfa_query_replica_wait_seconds{outcome=...}`.
   - If the replica catches up within 30 ms (`caught_up`), Query reads from `postgres-replica` safely.
   - If 30 ms elapses (`timeout`) or Redis fails (`watermark_unavailable`), `fallback_required()` returns `true` and Query switches that request's `a.db` to `a.primary` (the 5-connection read-only primary pool) instead of serving stale rows.
   - Additionally, [frontend/js/utils/api.js](../../../frontend/js/utils/api.js) passes `?consistency=primary` on personal reads, planning reads, and group expense pages, and [query-service/rust/groups.rs](../../../query-service/rust/groups.rs) always checks `membership()` on `a.primary`.

## 3. Where replication lag can still show up

Even with the 30 ms guard, three edge cases remain:

- **Redis publish failure right after commit**: `cache::publish_tokens()` runs post-commit so a Redis blip cannot fail a financial write. If publishing fails, the `finance:wal:*` key is missing until `command-service`'s outbox worker retries the `GROUP_CACHE` / `DELETE` outbox row. Until that retry publishes a watermark, a non-primary read could see pre-delete replica data.
- **Lag longer than the 30-second watermark TTL**: `finance:wal:*` expires after 30 seconds. If a replica were stalled for more than 30 seconds, the marker would vanish and Query would see `no_watermark` (though Prometheus replication-lag alerts are meant to fire well before that).
- **In-flight browser response arriving late**: A `GET` sent before the delete can resolve after the delete finishes unless client-side generation guards or live-sync invalidations supersede it.

## 4. Inspecting replication status safely

On an authorized primary, inspect replication stages without touching application tables:

```sql
SELECT application_name, state, sync_state,
       sent_lsn, write_lsn, flush_lsn, replay_lsn,
       pg_wal_lsn_diff(pg_current_wal_insert_lsn(), replay_lsn) AS replay_lag_bytes
FROM pg_stat_replication;
```

*Illustrative output (synthetic values—not live cluster metrics):*

```text
 application_name |   state   | sync_state | sent_lsn  | write_lsn | flush_lsn | replay_lsn | replay_lag_bytes
------------------+-----------+------------+-----------+-----------+-----------+------------+------------------
 walreceiver      | streaming | async      | 0/1A05900 | 0/1A05900 | 0/1A05900 | 0/1A05400  |             1280
```

Here `sync_state = async` confirms asynchronous replication, and `replay_lsn < flush_lsn` (`1280` bytes behind) shows WAL has arrived on the standby's disk but is still being replayed. Next, review the concise [Read after write](read-after-write.md) reference card.
