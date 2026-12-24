[Understand Varavu](../README.md) / Data layer / [Previous · Conflicts & replay](../03-app/conflicts-and-replay.md) / [Next · PostgreSQL schema](postgres-schema.md)

# How does Varavu store, replicate, cache, and protect financial data?

PostgreSQL 15 is Varavu's single system of record. All writes commit to a single primary (`postgres-primary`), stream asynchronously over TLS to a read-only replica (`postgres-replica`), and coordinate cache freshness and read-after-write guarantees through Redis (`redis`). Automated host timers dump PostgreSQL twice daily and rehearse full restores in an isolated rootless Podman container every week.

This section zooms in beneath the Rust services. Following a single shared-expense edit (**Dinner ₹500 → ₹700** in group 42, expense 456) and a subsequent **delete**, these guides explain every layer of storage: relational schemas and constraints, row locks, indexes, Write-Ahead Logging (WAL) and checkpoints, streaming replication lag, Redis keys, generation-tagged caching, persistence trade-offs, and backup verification.

```mermaid
flowchart LR
  Cmd["command-service (write pool)"] --> Primary[("postgres-primary (synchronous_commit=off)")]
  Primary -->|"WAL stream (TLS verify-full)"| Replica[("postgres-replica (read-only)")]
  Cmd -->|"INCR finance:gen:* + SET finance:wal:*"| Redis[("Redis (--appendonly yes)")]
  Qry["query-service"] -->|"1. Check finance:wal:* + cache"| Redis
  Qry -->|"2. Default reads"| Replica
  Qry -->|"3. Auth checks, snapshots, >30ms lag fallback"| Primary
  Primary -. "Twice-daily pg_dump (host timer)" .-> Dump["~/pfa-backups/pfa-*.sql"]
  Dump -. "Weekly isolated Podman restore check" .-> Verify["test-postgres-restore.sh"]
```

The diagram shows the full data-layer topology in Varavu. Financial truth lives exclusively on `postgres-primary`, streams to `postgres-replica`, is accelerated and guarded by `redis`, and is backed up off-cluster onto the host filesystem.

## Prerequisites

- [Follow Dinner from ₹500 to ₹700 and deletion](../00-start/follow-one-expense.md) for the end-to-end user story.
- [CQRS](../03-app/cqrs.md) for why `command-service` and `query-service` maintain separate database pools.

## Reading order

1. [PostgreSQL schema and migrations](postgres-schema.md) — The four schemas (`auth`, `finance`, `groups`, `activity`), accounting constraints, least-privilege roles, and how the 28 `db-init` scripts evolve the database.
2. [Transactions and locks](transactions-and-locks.md) — Tracing Dinner ₹500 → ₹700 through row locks (`FOR UPDATE`), idempotency claims, deadlocks avoided by lock ordering, `SKIP LOCKED`, and `REPEATABLE READ` snapshots.
3. [Indexes and query plans](indexes-and-plans.md) — Every B-tree, partial, expression, unique, and GIN trigram index in Varavu, safe `CONCURRENTLY` rollouts, and how to read `EXPLAIN (ANALYZE, BUFFERS)`.
4. [WAL and checkpoints](wal-and-checkpoints.md) — Tracing Dinner ₹500 → ₹700 through `shared_buffers`, WAL records, `synchronous_commit=off` durability guarantees, checkpoints, and how WAL differs from outbox, logs, and notifications.
5. [Replication and lag](replication-and-lag.md) — How `postgres-replica` bootstraps with `pg_basebackup`, receives/writes/flushes/replays WAL, and why a stale read can occur after a delete.
6. [Read after write](read-after-write.md) — Concise walkthrough of `pg_current_wal_insert_lsn`, `finance:wal:*`, and Query's 30 ms bounded fallback to primary.
7. [Redis keys and TTLs](redis-keys-and-ttl.md) — Complete inventory of every Redis key namespace, TTL, and Pub/Sub channel across Auth, Command, Query, and the host thermal guard.
8. [Cache invalidation](cache-invalidation.md) — Generation-tagged read keys (`finance:read:v1:*`), atomic Lua publication, replica-guarded cache fills, and outbox-backed invalidation recovery.
9. [Redis persistence](redis-persistence.md) — What `--appendonly yes` on a 1 GiB PVC guarantees, what breaks if Redis restarts empty, and why financial truth never depends on Redis.
10. [Backup and restore](backup-and-restore.md) — Twice-daily `pg_dump` timers, weekly isolated Podman restore checks, cluster-role gotchas, and recovery boundaries.

## Six "logs" in Varavu—do not confuse them

Operators often use "log" or "history" for very different mechanisms. Each has a different durability boundary and purpose:

| Mechanism | Where it lives | Durability & retention | What it is for |
|---|---|---|---|
| **PostgreSQL WAL** | `postgres-primary` PVC (`pg_wal/`) | Crash recovery + streaming replication; recycled after checkpoints | Internal database durability and physical replication; never queried by app code. |
| **Redis AOF (`--appendonly yes`)** | `redis` PVC (`/data`) | Replays Redis commands on restart (default `appendfsync everysec`) | Preserves active refresh sessions, revocation flags, rate buckets, and cache generations across pod restarts. |
| **Application logs** | Container `stdout` → Vector → VictoriaLogs | Best-effort observability pipeline | Human debugging and error metrics; never an authoritative financial audit trail. |
| **`finance.outbox_events`** | PostgreSQL `finance` schema | Transactional with the write; `PROCESSED` rows pruned after 30 days (`FAILED` retained) | Durable asynchronous work queue for `FANOUT`, `GROUP_CACHE`, and ledger cache invalidation retries. |
| **`finance.change_events`** | PostgreSQL `finance` schema | Transactional with the write; pruned after 24 hours | Per-account monotonic cursor log (`v1:<id>`) powering SSE reconnect catch-up (`GET /changes`). |
| **`finance.notifications`** | PostgreSQL `finance` schema | Written post-commit (except recurring job, which writes in-tx); pruned after 30 days | User-facing inbox history ("Alex updated Dinner") with read/unread state. |
