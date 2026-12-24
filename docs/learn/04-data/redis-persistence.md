[Understand Varavu](../README.md) / [Data layer](README.md) / [Previous · Cache invalidation](cache-invalidation.md) / [Next · Backup & restore](backup-and-restore.md)

# What does Redis persist to disk, and what happens if Redis restarts empty?

Varavu runs Redis as a single-replica StatefulSet with Append-Only File (AOF) persistence enabled (`--appendonly yes`) on a `1Gi` PersistentVolumeClaim (`/data`), while leaving Redis's default AOF fsync policy (`everysec`) and default RDB snapshot rules active. That keeps active logins, session revocations, and cache generations intact across normal pod restarts—without ever making Redis the source of truth for financial records.

In Varavu's data model, PostgreSQL holds all durable financial truth; Redis holds operational acceleration and session state. Knowing the exact boundaries of Redis persistence tells you what survives a pod restart, what can be lost in a sudden power cut, and what recovers automatically if the Redis PVC is ever wiped.

```mermaid
flowchart LR
  Write["Redis command (SET, INCR, SADD, Lua script)"] --> Mem["In-memory dataset (256Mi container limit)"]
  Write --> AOFBuf["AOF buffer"]
  AOFBuf -->|"Default appendfsync everysec (~1s window)"| Disk[("1Gi PVC /data (appendonlydir + default RDB)")]
  Disk -->|"Pod restart -> replays AOF into memory"| Mem
  PubSub["PUBLISH pfa:live:events / pfa:live:control"] -. "NEVER written to AOF or RDB" .-> Mem
```

The diagram shows how Redis mutations persist to the `/data` PVC via AOF while Pub/Sub frames stay purely in-memory.

## 1. Exact Redis configuration in `k8s/infrastructure/redis.yaml`

In [k8s/infrastructure/redis.yaml](../../../k8s/infrastructure/redis.yaml):

- **Image & workload**: Single-replica `StatefulSet` (`replicas: 1`) running Chainguard Redis (`cgr.dev/chainguard/redis@...`), non-root (`runAsUser: 999`, `fsGroup: 1000`), `100m`–`500m` CPU, `128Mi`–`256Mi` memory, backed by a `1Gi` `ReadWriteOnce` PVC mounted at `/data`.
- **Command-line flags**:
  ```sh
  exec redis-server --appendonly yes --requirepass "$REDIS_PASSWORD" \
    --user pfa-thermal reset on "#$THERMAL_REDIS_SHA256" \
    "~pfa:home-safe:thermal" "-@all" "+set"
  ```
  (The `--user pfa-thermal` ACL is added automatically when the optional `thermal-redis-acl` Secret is present.)
- **Persistence settings**:
  - **AOF is explicitly enabled** (`--appendonly yes`). Because `--appendfsync` is not overridden, Redis uses its default `appendfsync everysec`: commands are written to the AOF and `fsync`ed once per second.
  - **RDB snapshots are not disabled**: Redis keeps its built-in default `save` thresholds and default `aof-use-rdb-preamble yes` (so AOF rewrites store a compact RDB prefix plus trailing AOF commands).
  - **Eviction policy**: Not overridden (`noeviction` default). If Redis ever filled its `256Mi` container limit, writes would fail rather than silently evicting session revocation keys—which is safer for security (`revoked_session:*`, `session_version:*`, `token_blacklist:*`) than LRU eviction.

## 2. Failure matrix: what survives vs. what is lost

| Failure scenario | Financial data (PostgreSQL) | Sessions & revocations (Redis) | Cached reads & WAL markers | Live SSE Pub/Sub |
|---|---|---|---|---|
| **Normal Redis pod restart / upgrade** | Unaffected. | Preserved by AOF replay from `/data`. | Preserved; any expired `finance:wal:*` (30s TTL) is already irrelevant. | Active Pub/Sub connections drop; `command-service` reconnects with backoff and emits `resync-required` (`pubsub-recovered`) so clients replay `finance.change_events`. |
| **Sudden host power cut** | Protected by PostgreSQL WAL (subject to `synchronous_commit=off` ~200–600 ms window). | Up to **~1 second** of recent Redis writes (`appendfsync everysec`) could be lost—e.g., a login, logout, or password-change revocation made in the last second before power loss. | Recent `finance:gen:*` bumps in that 1s window could be lost, though PostgreSQL `finance.outbox_events` retries unacknowledged cache publications. | In-flight frames lost; clients catch up from `finance.change_events` on reconnect. |
| **Redis PVC wiped (empty restart)** | **Zero financial loss.** Every transaction, group, split, goal, budget, notification, and idempotency record lives in PostgreSQL. | All `refresh_token:*` keys vanish (users must log in again). **Security caveat**: `revoked_session:*`, `token_blacklist:*`, and `session_version:*` also reset to empty/0—so any unexpired 15-minute access JWT minted before the wipe would validate until its `exp` unless `JWT_SECRET` is rotated. | All `finance:read:v1:*` cache entries vanish (cold cache, rebuilds on demand); `finance:gen:*` resets to 0 safely because the old cache keys are gone too. | Clients reconnect and catch up via `GET /changes`. |
| **Temporary Redis network outage** | `command-service` writes still commit to PostgreSQL and enqueue `outbox_events`. | `/internal/verify` fails closed with HTTP `500` because it cannot check `token_blacklist`, `revoked_session`, or `session_version`. | `query-service` falls back to `a.primary` (`Replay::Unavailable`) and skips Redis cache reads/writes. | `command-service` falls back to `deliver_local()` for subscribers connected to the writing replica. |

## 3. Why Varavu never stores authoritative business state in Redis

Every financial mutation—creating or editing Dinner, settling a group debt, claiming an idempotency key, recording a change cursor, or queueing an outbox job—commits to PostgreSQL first. Redis is deliberately restricted to:

1. Ephemeral or reconstructible caches (`finance:read:v1:*`),
2. Short-lived replication hints (`finance:wal:*`, 30 s) backed by primary fallback,
3. Best-effort live push fan-out (`pfa:live:events`) backed by PostgreSQL `finance.change_events`,
4. Rate-limiting counters (`native_rate:*`) that self-heal within seconds, and
5. Session tokens and revocation state, where AOF durability on the PVC avoids logging everyone out on routine restarts.
