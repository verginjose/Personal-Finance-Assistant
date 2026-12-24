[Understand Varavu](../README.md) / [Data layer](README.md) / [Previous · Read after write](read-after-write.md) / [Next · Cache invalidation](cache-invalidation.md)

# What keys, TTLs, and Pub/Sub channels live in Redis?

Varavu uses a single Redis instance (`redis:6379`) for five distinct workloads: session and revocation state (`auth-service`), rate-limiting and home-safe thermal admission (`auth-service` + host guard), WAL replication watermarks and cache generations (`command-service` + `query-service`), cached read JSON responses (`query-service`), and cross-replica live Server-Sent Events (SSE) Pub/Sub fan-out (`command-service` + `auth-service`).

Every key namespace has an explicit Time-To-Live (TTL) or bounded cardinality so Redis stays comfortably inside its `256Mi` memory limit ([k8s/infrastructure/redis.yaml](../../../k8s/infrastructure/redis.yaml)) without unbounded growth.

```mermaid
flowchart TB
  subgraph Redis["Redis (redis:6379, 256Mi limit)"]
    AuthK["Auth & Sessions: refresh_token:*, session_refresh:*, user_tokens:*, refresh_grace:*, refresh_lineage:*, revoked_session:*, session_version:*, token_blacklist:*, login_fail:*"]
    RateK["Admission & Thermal: native_rate:*, native_home_safe:active, pfa:home-safe:thermal"]
    SyncK["Consistency & Cache: finance:gen:*, finance:wal:*, finance:read:v1:*"]
    PubSub["Pub/Sub channels (ephemeral): pfa:live:events, pfa:live:control"]
  end
  Auth["auth-service"] --> AuthK
  Auth --> RateK
  Auth -->|"PUBLISH session-revoked"| PubSub
  Cmd["command-service"] -->|"INCR gen + SET wal"| SyncK
  Cmd <-->|"PUBLISH / SUBSCRIBE"| PubSub
  Qry["query-service"] -->|"MGET gen & wal + GET/SETEX read"| SyncK
  Host["Host thermal guard (ACL user pfa-thermal)"] -->|"SET only"| RateK
```

The diagram groups every Redis key prefix and Pub/Sub channel by subsystem and owning service.

## 1. Authentication, refresh rotation, and revocation keys (`auth-service`)

Defined in [tokens.rs](../../../auth-service/rust/auth/tokens.rs), [sessions.rs](../../../auth-service/rust/auth/sessions.rs), and [accounts.rs](../../../auth-service/rust/auth/accounts.rs):

| Key pattern | Redis type | TTL | Purpose |
|---|---|---|---|
| `refresh_token:{uuid}` | String (`userId\|email\|role\|sid`) | `JWT_REFRESH_EXPIRATION` (default 30 days / `2592000s`) | Active refresh token backing the `pfa_refresh` `HttpOnly` cookie. Deleted atomically on rotation or logout. |
| `session_refresh:{sid}` | String (`{refresh_uuid}`) | 30 days | Maps a session ID (`sid`) to its current refresh token so single-session logout can delete the live token even if called with an older cookie. |
| `user_tokens:{email}` | Set of `{refresh_uuid}` | 30 days | Tracks all active refresh tokens for an email so `change-password` can delete every device's refresh token atomically. |
| `refresh_grace:{old_uuid}` | String (`token\|next\|userId\|email\|role`) | `60s` | Allows concurrent tabs racing `/api/auth/refresh` to receive the same rotated token pair without logging out. |
| `refresh_lineage:{old_uuid}` | String (`userId\|sid`) | `60s` | Links a just-rotated refresh token to its `sid` if logout races right after rotation. |
| `revoked_session:{sid}` | String (`"1"`) | `max(refresh_ttl, jwt_ttl, 120s)` (typically 30 days) | Marks a logged-out session revoked; checked by `/internal/verify` and `ROTATE_REFRESH`. |
| `session_version:{user_id}` | String (integer counter) | Persistent (no TTL) | Incremented on `change-password`; invalidates every previously minted JWT and refresh token for that user. |
| `token_blacklist:{jwt}` | String (`"revoked"`) | Remaining access-token lifetime (`exp - now`, min `1s`) | Immediately blocks a logged-out access JWT before its 15-minute `exp`. |
| `login_fail:{email}` | String (integer counter) | `900s` (15 minutes) | Blocks login with HTTP `429` at `>= 10` consecutive failures; deleted on successful login. |

## 2. Rate limiting and home-safe admission keys (`auth-service` + host)

Defined in [rate_limit.rs](../../../auth-service/rust/auth/rate_limit.rs), [verify.rs](../../../auth-service/rust/auth/verify.rs), and [redis.yaml](../../../k8s/infrastructure/redis.yaml):

| Key pattern | Redis type | TTL | Purpose |
|---|---|---|---|
| `native_rate:{bucket}` | Hash (`tokens`, `at`) | `ceil(2 * burst / replenish)` seconds | Token buckets for `ip:{ip}:{path}`, `read:{uid}`, `write:{uid}`, `analytics:{uid}`, and home-safe `home:*` buckets. |
| `native_home_safe:active` | Sorted Set (`member = user_id`, `score = now + 120`) | `120s` | Bounds distinct active users in home-safe mode (`PFA_HOME_ACTIVE_USERS`). |
| `pfa:home-safe:thermal` | String (`"normal"`, `"warm"`, `"recovery"`) | Managed by host thermal guard | Written via restricted ACL user `pfa-thermal` (`~pfa:home-safe:thermal -@all +set`); read by `/internal/verify` in home-safe mode. |

## 3. Consistency watermarks and read cache keys (`command-service` + `query-service`)

Defined in [command-service/rust/cache.rs](../../../command-service/rust/cache.rs), [auth-service/rust/auth/accounts.rs](../../../auth-service/rust/auth/accounts.rs), and [query-service/rust/cache.rs](../../../query-service/rust/cache.rs):

| Key pattern | Redis type | TTL | Purpose |
|---|---|---|---|
| `finance:gen:user:{uuid}` | String (integer counter) | Persistent (no TTL) | Monotonic generation for personal ledger/analytics reads; bumped on every personal/group write and when `PUT /api/auth/profile` changes `defaultCurrency`. |
| `finance:gen:group:{group_id}` | String (integer counter) | Persistent (no TTL) | Monotonic generation for group balances and group spending reads. |
| `finance:wal:user:{uuid}` | String (`high/low` hex LSN) | `30s` | Primary WAL insert LSN watermark for user-scoped read-after-write checks. |
| `finance:wal:group:{group_id}` | String (`high/low` hex LSN) | `30s` | Primary WAL insert LSN watermark for group-scoped read-after-write checks. |
| `finance:read:v1:{scope}:{gen}:{fnv1a_128}` | String (JSON payload) | `3600s` (`ANALYTICS_TTL_SECS`) or `300s` (`TIME_SENSITIVE_TTL_SECS`) | Generation-tagged cached responses for `/query/summary`, `/query/analytics/*`, `/query/groups/shared-people`, `group-balances`, and `group-spending`. |

Specifically, `ANALYTICS_TTL_SECS` (`3600s` = 1 hour) covers `/query/summary`, `category-pie-chart`, `timeline-chart`, `comprehensive`, `shared-people`, `group-balances`, and `group-spending`, while `TIME_SENSITIVE_TTL_SECS` (`300s` = 5 minutes) covers `/query/analytics/budgets/trends`, `/query/analytics/ai-insights`, and `/query/analytics/goals/{id}/forecast` ([analytics.rs](../../../query-service/rust/analytics.rs)).

## 4. Pub/Sub channels (ephemeral, no stored key)

Defined in [command-service/rust/notifications/events.rs](../../../command-service/rust/notifications/events.rs):

- `pfa:live:events`: Carries `PubSubEnvelope` (`kind: "notification" | "change"`, `userId`, `payload`) from any `command-service` replica to all replicas' SSE hubs.
- `pfa:live:control`: Carries `ControlEnvelope` (`kind: "session-revoked"`, `userId`, `sid`, `allSessions`) from `auth-service` (`logout` and `change-password`) to all `command-service` replicas so revoked SSE streams close immediately.

Redis Pub/Sub is fire-and-forget: messages are not stored on disk and are lost if a subscriber disconnects. That is why `command-service`'s Pub/Sub listener calls `events.broadcast_resync_all("pubsub-recovered")` after any reconnect, prompting devices to catch up from PostgreSQL `finance.change_events`.
