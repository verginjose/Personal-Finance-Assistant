[Understand Varavu](../README.md) / [Data layer](README.md) / [Previous · Redis keys & TTL](redis-keys-and-ttl.md) / [Next · Redis persistence](redis-persistence.md)

# How does Varavu invalidate cached reads without `KEYS` or `SCAN`?

Varavu uses **generation-tagged cache keys**: every cached query result embeds the current integer generation of its scopes (`finance:gen:user:{id}` and/or `finance:gen:group:{id}`) inside the Redis key itself (`finance:read:v1:{scope}:{gen}:{hash}`). When a write commits, `command-service` increments the generation counters atomically via Lua instead of searching for and deleting old cache keys. Old entries immediately become unreachable and expire naturally via their TTL.

This design keeps write-side invalidation `O(scopes)` instead of `O(cached_keys)` and eliminates two classic cache bugs: blocking Redis with `KEYS *` and poisoning a brand-new cache generation with stale rows from a lagging replica.

```mermaid
sequenceDiagram
  participant Cmd as "command-service"
  participant PG as "postgres-primary"
  participant RD as "Redis"
  participant Qry as "query-service"
  participant Rep as "postgres-replica"
  Cmd->>PG: "DELETE expense 456 (group 42) + INSERT outbox(GROUP_CACHE, 42) + COMMIT"
  Cmd->>PG: "SELECT pg_current_wal_insert_lsn() -> 0/1A05900"
  Cmd->>RD: "Lua PUBLISH: INCR finance:gen:group:42 (7->8), SET finance:wal:group:42 0/1A05900 EX 30"
  Qry->>RD: "1. fallback_required(): MGET finance:wal:group:42 -> wait up to 30ms for replica"
  Qry->>RD: "2. cache::lookup(): MGET finance:gen:group:42, finance:wal:group:42 -> gen=8"
  Qry->>RD: "3. GET finance:read:v1:group:42:8:<hash> -> MISS (old gen 7 ignored!)"
  Qry->>Rep: "4. Compute fresh group balances"
  Qry->>Rep: "5. Verify replica_reached(0/1A05900) == true (or served from primary)"
  Qry->>RD: "6. SETEX finance:read:v1:group:42:8:<hash> 3600 <json>"
```

The diagram traces a delete in group 42 through generation bumping, cache miss on the new generation, and replica-verified cache refill.

## 1. Atomic Lua invalidation on writes (`command-service/rust/cache.rs`)

After committing any personal or group write, `command-service` calls `cache::evict_users()` or `cache::evict_group()`, both of which invoke `publish_tokens()` in [command-service/rust/cache.rs](../../../command-service/rust/cache.rs):

1. Queries `SELECT pg_current_wal_insert_lsn()::text` on `postgres-primary`.
2. Invokes the `PUBLISH` Lua script across all `(finance:gen:<scope>, finance:wal:<scope>)` key pairs in one round-trip:
   - Splits both the incoming LSN and any existing `finance:wal:<scope>` into two 32-bit unsigned integer halves (`high`, `low`) so hexadecimal comparison never mis-orders values like `0/FF` vs `0/100`.
   - Advances `finance:wal:<scope>` with `EX 30` only if the new LSN is strictly greater.
   - Executes `INCR finance:gen:<scope>` unconditionally.
3. Also note [auth-service/rust/auth/accounts.rs](../../../auth-service/rust/auth/accounts.rs): when `PUT /api/auth/profile` changes a user's `defaultCurrency`, `auth-service` runs `INCR finance:gen:user:{id}` directly so cached currency-dependent summaries and charts refresh immediately.

## 2. Deterministic key hashing (`query-service/rust/cache.rs`)

In [query-service/rust/cache.rs](../../../query-service/rust/cache.rs), `cache_key()` builds a canonical string from:
- Every `(scope, generation)` pair,
- Optional `viewer=<uuid>` (used on `group-spending` where `myShare` depends on who is viewing),
- The route name, and
- Sorted query parameters **excluding** control parameters `userId`, `consistency`, and `refresh` (so `?consistency=primary` and `?refresh=true` still write back under the exact same canonical key).

It hashes that string with 128-bit FNV-1a (`fnv1a_128_hex`) into:
```text
finance:read:v1:{first_scope}:{first_gen}:{32-hex-fnv1a-128}
```

All cache Redis calls are wrapped in a strict `150 ms` `CACHE_IO_TIMEOUT`. If Redis is slow or unavailable, `lookup()` returns `None` and `get_or_compute()` computes the query directly against PostgreSQL—cache failures degrade gracefully instead of returning HTTP `500`.

## 3. Preventing cache poisoning from a lagging replica

A subtle hazard in read-through caches with replicas is **stale cache fill**:

> Suppose Alex deletes expense 456 (bumping `finance:gen:group:42` from `7` to `8` and setting `finance:wal:group:42 = 0/1A05900`). If a reader missed the cache at generation `8`, read stale pre-delete balances from a lagging replica, and wrote that stale JSON into `finance:read:v1:group:42:8:<hash>` with a 1-hour TTL (`3600s`), every user would see stale balances for an hour!

Varavu blocks this in two independent places:
1. **Route-level guard** ([query-service/rust/routes.rs](../../../query-service/rust/routes.rs)): `fallback_required()` waits up to 30 ms for `pg_last_wal_replay_lsn() >= max_wal`, falling back to `a.primary` if the replica is still behind.
2. **Write-back guard** ([query-service/rust/cache.rs](../../../query-service/rust/cache.rs)): Before `SETEX`, `get_or_compute()` checks:
   - If `a.is_primary` is `true`, the result is always cacheable (it came from the primary).
   - Otherwise, if `max_wal` is present, it verifies `replica_reached(a, &wal).await.unwrap_or(false)` on `a.db`. If `false` (for example, a write happened *while* the query was running), Query returns the response to the caller **without writing it into Redis**, leaving generation `8` unpoisoned.
   - Note also: when `a.is_primary` is `true` (or `force_refresh` is `true` via `?refresh=true` on `ai-insights`), `lookup()` sets `skip_read = true` so a forced primary read never returns a cached hit—and then populates the cache with the fresh primary result.

## 4. What if Redis is down at the moment `command-service` commits?

Because `publish_tokens()` runs *after* `tx.commit()` so a Redis outage cannot roll back a committed expense, an immediate post-commit `INCR` could fail. Varavu closes that durability gap with the PostgreSQL transactional outbox:

- Every personal entry write inserts a `CREATE`/`UPDATE`/`PATCH`/`DELETE` row into `finance.outbox_events` inside the write transaction; group creates insert `FANOUT`; group updates and deletes insert `GROUP_CACHE`.
- [command-service/rust/jobs.rs](../../../command-service/rust/jobs.rs) (`deliver_outbox`) calls `cache::publish_tokens()` for the affected user(s) and group, retrying with jittered exponential backoff (up to 12 attempts, max 900 s delay) until Redis acknowledges the generation bump and WAL watermark.
- Meanwhile, while Redis is unreachable, `query-service`'s `fallback_required()` sees `Replay::Unavailable` and routes reads to `a.primary`, and `cache::lookup()` bypasses Redis completely—so readers still see fresh data during a Redis blip.
