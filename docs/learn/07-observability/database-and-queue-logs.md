[Understand Varavu](../README.md) / [07 · Observability](README.md) / [Previous · Application logs](application-logs.md) / [Next · Collector and log storage](collector-and-log-storage.md)

# Where do PostgreSQL, Redis, RabbitMQ, and MinIO record failures—and what belongs in business tables instead?

Stateful infrastructure pods (`postgres-primary`, `postgres-replica`, `redis`, `rabbitmq`, `minio`) all carry the `app.kubernetes.io/part-of=personal-finance-assistant` label, so their container stdout/stderr enters VictoriaLogs. However, their default logs are intentionally quiet: slow SQL queries, lock waits, Redis key evictions, RabbitMQ queue depth, and OCR job outcomes are diagnosed through **live database views, metrics, and durable business tables**, not just log lines.

```mermaid
flowchart LR
  subgraph Logs["Operational logs (VictoriaLogs 7d)"]
    PGLog["Postgres stderr (errors, startups, replication drops)"]
    RLog["Redis stdout (startup, AOF, OOM)"]
    MQLog["RabbitMQ stdout (alarms, disconnects)"]
    MLog["MinIO stderr (startup, S3 errors)"]
  end

  subgraph Metrics["Live health & metrics (Prometheus / Grafana)"]
    PGStat["pg_stat_replication & pg_stat_activity (Grafana SQL)"]
    RStat["pfa_redis_* (Command 60s sampler) & Grafana Redis plugin"]
    MQStat["rabbitmq_queue_messages_ready (Prometheus :15692)"]
  end

  subgraph Records["Durable business records (PostgreSQL & DLQ)"]
    Biz["transaction_entries, outbox_events, notifications, change_events"]
    DLQ["RabbitMQ ocr-jobs-dead (max 32 msgs)"]
    Bak["~/pfa-backups/pfa-*.sql (host dumps)"]
  end
```

Never treat an empty log stream from PostgreSQL, Redis, RabbitMQ, or MinIO as proof that data or queues are healthy. Pair VictoriaLogs with the live diagnostic views and durable tables below.

## Logs vs metrics vs durable business records

| Question you are asking | Where the truth lives | Why not the other two? |
|---|---|---|
| "Did Dinner actually commit as ₹700, and was a notification/outbox row created?" | **Durable business tables** (`finance.transaction_entries`, `finance.outbox_events`, `finance.notifications`, `finance.change_events`) | Logs drop under backpressure or rotate after 7 days; metrics aggregate counts without row IDs |
| "Is replication lagging, are connections near 200, is Redis evicting keys, or is `ocr-jobs` growing?" | **Metrics & live engine views** (`pg_stat_replication`, `pg_stat_activity`, `pfa_redis_*`, `rabbitmq_queue_messages_ready`) | None of these emit routine log lines until a hard crash or alarm hits |
| "Why did PostgreSQL refuse a connection, why did `basebackup` fail, or did RabbitMQ hit a disk/memory alarm?" | **Operational logs** (VictoriaLogs + `kubectl logs`) | Metrics show the drop in `up` or rise in errors, not the exact error string |

## PostgreSQL (`postgres-primary` and `postgres-replica`)

Both [`postgres-primary.yaml`](../../../k8s/infrastructure/postgres-primary.yaml) and [`postgres-replica.yaml`](../../../k8s/infrastructure/postgres-replica.yaml) run PostgreSQL 15 with TLS (`ssl=on`, `verify-full`), `max_connections=200`, `shared_buffers=512MB`, and `synchronous_commit=off` on primary (trading up to ~200–600 ms of committed WAL on sudden power cut for write throughput; safe across pod crashes/OOM).

- **What is logged**: Startup, shutdown, authentication failures (`pg_hba.conf` rejects), fatal/error statements, and streaming replication disconnects.
- **What is NOT configured in pod args**: `log_min_duration_statement` (slow queries), `log_lock_waits`, and `log_checkpoints` are **not enabled** in the StatefulSet arguments.
- **How to inspect slow queries, locks, checkpoints, and replication** (read-only SQL via Grafana Explore `Postgres` datasource or `kubectl exec` on `postgres-primary-0`):

```sql
-- 1. Streaming replication lag (same view used by pfa-pg-lag alert)
SELECT application_name, state, sync_state,
       pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn) AS replay_lag_bytes,
       extract(epoch FROM replay_lag) AS replay_lag_seconds
FROM pg_stat_replication;

-- 2. Active queries and blocked locks right now
SELECT pid, usename, state, wait_event_type, wait_event,
       now() - query_start AS duration, left(query, 120) AS query_snippet
FROM pg_stat_activity
WHERE state <> 'idle'
ORDER BY duration DESC;

-- 3. Lock contention (blocking vs waiting PIDs)
SELECT blocked.pid AS blocked_pid, blocker.pid AS blocker_pid,
       now() - blocked.query_start AS wait_duration
FROM pg_stat_activity blocked
JOIN pg_locks bl ON bl.pid = blocked.pid AND NOT bl.granted
JOIN pg_locks kl ON kl.locktype = bl.locktype
  AND kl.database IS NOT DISTINCT FROM bl.database
  AND kl.relation IS NOT DISTINCT FROM bl.relation
  AND kl.granted AND kl.pid <> bl.pid
JOIN pg_stat_activity blocker ON blocker.pid = kl.pid;

-- 4. Checkpoint and background writer pressure
SELECT checkpoints_timed, checkpoints_req, buffers_checkpoint, buffers_backend
FROM pg_stat_bgwriter;
```

- **Backups and restore checks**: Dumps run from the Fedora host via [`backup-postgres.sh`](../../../k8s/host/backup-postgres.sh) (`varavu-backup.timer`, 00:00 and 12:00 local time + pre-stop) into `~/pfa-backups/`. Weekly verification runs via [`test-postgres-restore.sh`](../../../k8s/host/test-postgres-restore.sh) (`varavu-restore-check.timer`). Only dump freshness reaches Prometheus (`laptop_backup_success_seconds`); restore logs stay in the host user journal (`journalctl --user -u varavu-restore-check.service`).

## Redis (`redis`)

[`redis.yaml`](../../../k8s/infrastructure/redis.yaml) runs standalone Redis with `--appendonly yes` (1 GiB PVC) and a 256 MiB container memory limit.

- **Important configuration detail**: `--maxmemory` is **not set** (`maxmemory` reports `0`). Therefore, the `Redis memory pressure` alert in [`rules.yml`](../../../observability/grafana/provisioning/alerting/rules.yml) measures container working-set memory against the 256 MiB cgroup limit, and Redis hitting 256 MiB can OOM-kill rather than evict cleanly unless configured otherwise.
- **Where telemetry lives**:
  - Logs (`service:="redis"` in VictoriaLogs): startup, AOF rewrite notices, authentication/ACL errors.
  - Metrics: Command's 60s sampler ([`dependency_metrics.rs`](../../../command-service/rust/dependency_metrics.rs)) exposes `pfa_redis_used_bytes`, `pfa_redis_maxmemory_bytes`, `pfa_redis_evicted_keys_total`, and `pfa_redis_sample_ok`.
  - Live inspection: Grafana's `Redis` datasource ([`grafana-datasources.yaml`](../../../k8s/config/infra/grafana-datasources.yaml)) can run read-only `INFO memory`, `INFO stats`, `DBSIZE`, and `SLOWLOG GET 10` (note the manifest warning: the plugin also permits writes, so restrict access to trusted admins).

## RabbitMQ (`rabbitmq`) and OCR job history

[`rabbitmq.yaml`](../../../k8s/infrastructure/rabbitmq.yaml) runs RabbitMQ with a 1 GiB memory limit (`vm_memory_high_watermark.relative = 0.7`, paging at `0.5`), `disk_free_limit.absolute = 2GB`, and a `postStart` hook configuring two hard queue caps:
- `ocr-jobs`: `max-length: 3`, `overflow: reject-publish` (rejects new publishes with publisher NACKs rather than dropping old receipts).
- `ocr-jobs-dead` (bound to `finance-events-dlx`, routing key `ocr.job.dead`): `max-length: 32`, `overflow: reject-publish`.

- **What is logged**: Broker startup, connection/channel closures, memory/disk alarms (`service:="rabbitmq"` in VictoriaLogs). Per-message publishes, acks, and NACKs are **not** logged by RabbitMQ.
- **What is in Prometheus**: Prometheus scrapes `rabbitmq:15692/metrics` every 30s and keeps **only** `rabbitmq_queue_messages_ready` (used by `RabbitMQ backlog growing`).
- **How to inspect queues and dead-lettered OCR jobs** (read-only):

```sh
kubectl -n pfa exec rabbitmq-0 -c rabbitmq -- \
  rabbitmqctl list_queues name messages_ready messages_unacknowledged consumers
```

To trace a specific receipt's history, combine three places:
1. **RabbitMQ queue state**: Is it waiting in `ocr-jobs`, unacked by `ocr-service`, or parked in `ocr-jobs-dead` (headers `x-ocr-parked-reason` and `x-ocr-parked-at`, set by [`ocr-service/app/main.py`](../../../ocr-service/app/main.py))?
2. **Application logs**: `_time:2h service:in("command-service","ocr-service") ("OCR" OR "receipt" OR "Parked")` in VictoriaLogs.
3. **Durable business records**: `finance.notifications` (completion or parse-error notice) and `finance.transaction_entries` in PostgreSQL.

## MinIO (`minio`)

[`minio.yaml`](../../../k8s/infrastructure/minio.yaml) runs single-node MinIO on a 10 GiB PVC (`receipts` and `profiles` buckets).
- **What is logged**: Startup and server errors (`service:="minio"` in VictoriaLogs; Vector filters out the routine `Detected GOMAXPROCS` notice).
- **Known blind spots**: No S3 access/audit webhook is configured, and **no Prometheus scrape job** exists for MinIO. Object upload/download failures surface primarily in `command-service` (`"storage dependency failure"`) and `ocr-service` (`read_object` exceptions), plus pod CPU/memory/restarts via cAdvisor and `kube-state-metrics`.

## Summary

Stateful services keep verbose request logs off by default to protect disk and CPU on the laptop. Use VictoriaLogs for crashes, auth errors, and broker alarms; use PostgreSQL `pg_stat_*` views, `pfa_redis_*`, and `rabbitmq_queue_messages_ready` for pressure and lag; and always verify financial outcomes directly in PostgreSQL tables and `ocr-jobs-dead`. Next, look inside the log collection and storage pipeline in [Collector and log storage](collector-and-log-storage.md).
