[Understand Varavu](../README.md) / [Application layer](README.md) / [Previous · Rate limits](rate-limits.md) / [Next · Offline ledgers](offline-ledgers.md)

# Why are reads and writes split into separate Command and Query services?

Varavu applies Command Query Responsibility Segregation (CQRS): `command-service` handles state mutations (`POST`, `PUT`, `PATCH`, `DELETE`), uploads, background jobs, and live Server-Sent Events (SSE) streams against the PostgreSQL primary, while `query-service` handles `GET` reads, aggregates, analytics charts, and exports primarily against the read-only PostgreSQL streaming replica.

Splitting the two paths lets heavy read traffic (dashboards, category breakdowns, timeline charts, group balance scans) scale independently on a read-only database pool without competing for write locks or CPU on the primary—while keeping strong consistency wherever authorization or immediate read-after-write requires it.

```mermaid
flowchart LR
  Client["Web or Android client"] --> Edge["Traefik edge router"]
  Edge -->|"POST/PUT/PATCH/DELETE /api/command/* + /notifications/* + /storage/*"| Cmd["command-service (8081)"]
  Edge -->|"GET /api/query/*"| Qry["query-service (8084)"]
  Cmd -->|"Read-write pool (max 20)"| Primary[("postgres-primary")]
  Cmd -->|"INCR finance:gen:* + SET finance:wal:*"| Redis[("Redis")]
  Primary -. "Streaming WAL replication" .-> Replica[("postgres-replica")]
  Qry -->|"1. Check finance:wal:* + finance:gen:*"| Redis
  Qry -->|"2. Default read-only pool (max 50)"| Replica
  Qry -->|"3. Auth checks, snapshots, consistency=primary, or >30ms lag fallback (max 5)"| Primary
```

The diagram shows how Traefik enforces the CQRS split by HTTP method and path prefix, how `command-service` signals writes through Redis, and when `query-service` bypasses the replica to read from the primary.

## 1. Enforced at the edge router

In [edge-router/routes.yaml](../../../edge-router/routes.yaml), the split is explicit in routing rules:

- `writes`: `PathPrefix(/api/command/) && (Method(POST) || Method(PUT) || Method(PATCH) || Method(DELETE))` → `command-service:8081` (with `/api` stripped).
- `notifications` (priority 200): `/api/command/notifications` and `/api/command/notifications/*` (including `GET` inbox reads, `GET /changes`, and `GET /stream`) → `command-service:8081` (with `/api/command` stripped) so inbox reads and live streams sit right next to notification writes and the in-memory SSE hub.
- `storage`: `/api/receipt/*`, `/api/profile/*`, `/api/bill/*`, `/api/storage/*` → `command-service:8081`.
- `query`: `PathPrefix(/api/query/) && Method(GET)` → `query-service:8084` (with `/api` stripped).

## 2. Separate connection pools and read-only safety

Look at the database pools initialized in [command-service/rust/startup.rs](../../../command-service/rust/startup.rs) and [query-service/rust/startup.rs](../../../query-service/rust/startup.rs):

- **`command-service`** connects only to `postgres-primary` (default `DB_MAX_CONNECTIONS=20`) with full read-write privileges (database role `pfa_command`).
- **`query-service`** opens **two** pools, both configured with PostgreSQL session option `default_transaction_read_only=on`:
  1. `db` → `postgres-replica`, sized to `50` connections in [k8s/apps/query-service.yaml](../../../k8s/apps/query-service.yaml) (to prevent pool starvation under concurrent analytics and dashboard bursts).
  2. `primary` → `postgres-primary`, capped to `5` connections (`DB_PRIMARY_MAX_CONNECTIONS`, `3s` acquire timeout) with an `after_connect` hook that runs `SELECT NOT pg_is_in_recovery()` and refuses to connect if mispointed at a standby.

Because every `query-service` connection enforces `default_transaction_read_only=on` (in addition to `pfa_query`'s `SELECT`-only PostgreSQL grants), a bug in a read handler can never accidentally mutate data—even when it falls back to the primary.

## 3. How `query-service` decides between replica, primary, and cache

Inside [query-service/rust/routes.rs](../../../query-service/rust/routes.rs), `handle()` routes every request through a clear consistency decision:

1. **Compute scopes**: Always `user:{id}`, plus `group:{group}` for `/query/groups/{id}/*` or each group ID (up to 50) in `/query/groups/members?groupIds=...`.
2. **Switch to `a.primary` when any of three conditions holds**:
   - The caller explicitly asks for `?consistency=primary` (used by offline ledger reads, personal reads, and group expense pages in [api.js](../../../frontend/js/utils/api.js)).
   - The path is `/query/ledger/snapshot` ([snapshot.rs](../../../query-service/rust/ledger/snapshot.rs)), which needs primary `REPEATABLE READ` + `pg_current_snapshot()` consistency.
   - `replica::fallback_required(&a, &scopes)` returns `true` because the replica did not reach the Redis `finance:wal:*` watermark within 30 ms, or Redis was unreachable.
3. **Always run authorization checks on `a.primary`**: Even when the data query runs on `a.db` (the replica), [groups.rs](../../../query-service/rust/groups.rs) executes `membership()`, group list scope resolution, and `require_group_currencies()` against `a.primary` so revoked memberships or currency conflicts take effect immediately.
4. **Read-side aggregation with bounded fan-out**: Endpoints like `/query/dashboard` ([dashboard.rs](../../../query-service/rust/dashboard.rs)) run up to five queries concurrently with `tokio::join!` (`summary`, `recentEntries`, `categoryBreakdown`, `subscriptions`, `previousSummary`). `summary` and `recentEntries` are required; optional panels degrade gracefully into `partialErrors` if one fails, and heavy aggregates (`summary`, `category-pie-chart`, `timeline-chart`, `comprehensive`, `group-balances`, `group-spending`, `shared-people`) check Redis generation-tagged caches via `cache::get_or_compute()`.

## 4. What CQRS does NOT mean in Varavu

Varavu does **not** maintain a separate read database with a different schema or an event-sourced projection store. Both services read the same relational tables (`finance.*`, `groups.*`, `activity.*`, `auth.*`) replicated physically via PostgreSQL streaming replication. The separation is at the **service, connection-pool, routing, and caching** boundary—keeping schema evolution simple while still isolating read load from writes.

Continue to the [Data layer](../04-data/README.md) after finishing the offline guides to see the exact WAL watermarks, replication lag mechanics, and cache generation keys that keep this split consistent.
