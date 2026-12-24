[Understand Varavu](../README.md) / [Data layer](README.md) / [Previous · Indexes & plans](indexes-and-plans.md) / [Next · Replication & lag](replication-and-lag.md)

# What happens inside PostgreSQL between `UPDATE` and disk durability?

When `command-service` updates Dinner from ₹500 to ₹700, PostgreSQL does **not** immediately write the modified table page to the data files. Instead, it modifies the 8 KiB page in `shared_buffers` (`512MB`), appends sequential redo records to the Write-Ahead Log (WAL), and—because Varavu sets `synchronous_commit=off`—returns `COMMIT` to `command-service` as soon as the WAL record enters the WAL buffer / OS page cache, letting the background `walwriter` flush it within ~200–600 ms and letting periodic checkpoints write dirty table pages lazily.

Understanding this pipeline clarifies exactly what `synchronous_commit=off` buys on a laptop NVMe encrypted with LUKS, what failure modes it survives cleanly versus where it can lose recent commits, and how PostgreSQL's internal WAL differs from Varavu's `outbox_events`, `change_events`, `notifications`, application logs, and Redis persistence.

```mermaid
flowchart LR
  Tx["UPDATE shared_expenses SET amount=700, revision=8 (tx commits)"] --> SB["1. Dirty 8 KiB page in shared_buffers (512MB)"]
  Tx --> WB["2. Append WAL record in wal_buffers (LSN advances)"]
  WB -->|"synchronous_commit=off: COMMIT returns immediately"| App["command-service receives COMMIT OK"]
  WB -->|"Background walwriter (~200-600 ms)"| WalDisk[("3. pg_wal/ flushed to NVMe (fsync)")]
  WB -. "walsender streams bytes" .-> Rep["postgres-replica"]
  SB -. "Periodic checkpoint (background)" .-> DataDisk[("4. Table & index heap files on PVC + update pg_control redo LSN")]
```

The diagram traces the Dinner ₹500 → ₹700 write through PostgreSQL's memory and storage layers. WAL records are written sequentially and flushed long before checkpoints write random dirty heap pages back to table files.

## 1. Tracing Dinner ₹500 → ₹700 through buffers, WAL, and checkpoints

Suppose Alex's `PUT /api/command/groups/42/expenses/456` transaction has acquired the locks on group 42 and expense 456:

1. **Row modification in `shared_buffers`**: PostgreSQL reads the 8 KiB heap page containing expense 456 (plus affected index pages, split pages, `transaction_entries`, `group_activities`, `change_events`, `outbox_events`, and `idempotency_records`) into `shared_buffers` (`512MB` in [postgres-primary.yaml](../../../k8s/infrastructure/postgres-primary.yaml)). Under MVCC, it writes a new tuple version (`amount=700, revision=8`) stamped with the transaction ID (`xmin`) and marks the old ₹500 tuple's `xmax`. Those memory pages are now **dirty**.
2. **WAL record insertion**: Before any dirty data page could ever be written to disk (the "write-ahead" rule), PostgreSQL inserts binary redo records describing every page change—plus the final `COMMIT` WAL record—into WAL buffers. Each byte advances the primary's 64-bit Log Sequence Number (`LSN`, e.g., `0/1A04B80` → `0/1A05240`).
3. **Commit return under `synchronous_commit=off`**: Look at [k8s/infrastructure/postgres-primary.yaml](../../../k8s/infrastructure/postgres-primary.yaml):
   ```yaml
   args:
     - "-c"
     - "synchronous_commit=off"
     - "-c"
     - "max_connections=200"
     - "-c"
     - "shared_buffers=512MB"
     - "-c"
     - "effective_cache_size=3GB"
     - "-c"
     - "work_mem=8MB"
     - "-c"
     - "maintenance_work_mem=256MB"
   ```
   With default `synchronous_commit=on`, each `COMMIT` waits for an NVMe `fsync` (~4.6 ms on the host's LUKS-encrypted consumer NVMe, capping single-stream throughput near ~110 TPS). With `synchronous_commit=off`, `COMMIT` returns to `command-service` **without waiting for `fsync`**, and PostgreSQL's `walwriter` flushes WAL records to disk in batches (default `wal_writer_delay` = 200 ms, typically durable within ~200–600 ms).
4. **Why `publish_tokens` reads `pg_current_wal_insert_lsn()`**: Because `synchronous_commit=off` returns before `flush_lsn` catches up, [command-service/rust/cache.rs](../../../command-service/rust/cache.rs) deliberately reads `pg_current_wal_insert_lsn()` (not `pg_current_wal_lsn()`, which tracks flush) right after `tx.commit()`. That guarantees the Redis watermark `finance:wal:*` is at least as high as Alex's just-committed WAL record.
5. **Checkpoints (independent of requests)**: Periodically (PostgreSQL defaults: `checkpoint_timeout = 5min`, `max_wal_size = 1GB`, `checkpoint_completion_target = 0.9`), the checkpointer flushes all dirty pages from `shared_buffers` to the table and index files on the 5 GiB PersistentVolumeClaim (PVC), fsyncs them, and updates the redo pointer in `pg_control`. After a checkpoint completes, older WAL segments before the redo pointer (once no longer needed by `postgres-replica`) can be recycled. A browser refresh never waits for a checkpoint.

## 2. What `synchronous_commit=off` guarantees—and what it does NOT

| Failure scenario | What happens with `synchronous_commit=off`? |
|---|---|
| **PostgreSQL process crash, OOM kill, or Kubernetes pod restart** | **Zero committed transactions lost.** The Linux OS page cache survives container restarts, and WAL in page cache is flushed by the kernel or replayed from `pg_wal/` on restart. |
| **Database corruption** | **Cannot corrupt the database.** PostgreSQL still obeys write-ahead ordering (no dirty data page reaches disk before its WAL record is flushed) and recovers cleanly to the last flushed WAL transaction. |
| **Sudden power cut or host kernel panic** | **Can lose the last ~200–600 ms of acknowledged commits** whose WAL records had not yet been `fsync`ed to NVMe. The database still boots cleanly and atomically—partial transactions never appear—but an acknowledged Dinner edit inside that window could vanish. |
| **Primary PVC disk failure** | **Not protected by WAL alone.** Requires the off-pod `pg_dump` backups on the host ([backup-and-restore.md](backup-and-restore.md)) or promoting `postgres-replica` (which itself lags asynchronously). |

If zero power-cut commit loss becomes more important than commit latency, remove `-c synchronous_commit=off` from [postgres-primary.yaml](../../../k8s/infrastructure/postgres-primary.yaml) (and optionally configure `synchronous_standby_names` if you also want replica-acknowledged durability).

## 3. Distinguishing WAL from every other log and persistence store

When debugging a missing update or crash, never conflate these six mechanisms:

1. **PostgreSQL WAL (`pg_wal/`)**: Binary physical page-change log inside PostgreSQL. Guarantees ACID crash recovery and feeds streaming replication to `postgres-replica`. You cannot restore a single deleted expense by reading WAL unless you have archived WAL for Point-In-Time Recovery (PITR), which Varavu does not run.
2. **Redis persistence (`--appendonly yes` in [redis.yaml](../../../k8s/infrastructure/redis.yaml))**: Append-Only File (AOF) storing Redis key mutations (refresh tokens, revocations, rate buckets, `finance:gen:*`, `finance:wal:*`, cached read JSON). Never authoritative for financial records.
3. **Application logs (`stdout` → Vector → VictoriaLogs)**: Structured JSON diagnostics emitted by `tracing_subscriber` (e.g., `"transaction updated"`, `id=456`). Useful for root-cause analysis, subject to batching and retention; never drives business state.
4. **Transactional outbox (`finance.outbox_events`)**: PostgreSQL table written inside the same transaction as a financial write (`CREATE`, `UPDATE`, `PATCH`, `DELETE`, `FANOUT`, `GROUP_CACHE`). Processed by `command-service`'s outbox worker ([jobs.rs](../../../command-service/rust/jobs.rs)) with 2-minute leases and up to 12 retries so missed cache invalidations or group personal-entry fan-out recover automatically.
5. **Change cursor log (`finance.change_events`)**: Per-account PostgreSQL rows written inside the write transaction (`028_change_events.sql`, pruned after 24 hours). Powers `GET /api/command/notifications/changes` so reconnecting devices catch up without missing silent updates.
6. **Notification history (`finance.notifications`)**: User-facing inbox records ("Alex updated Dinner", pruned after 30 days). For group expense edits, `send_notices()` inserts these **after** the expense transaction commits ([expenses.rs](../../../command-service/rust/groups/expenses.rs)), so a pod crash in the milliseconds between `tx.commit()` and `send_notices()` can leave the ₹700 expense and `change_events` committed without an inbox alert.
