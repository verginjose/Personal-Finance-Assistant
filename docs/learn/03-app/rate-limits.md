[Understand Varavu](../README.md) / [Application layer](README.md) / [Previous · Authorization](authorization.md) / [Next · CQRS](cqrs.md)

# How does Varavu throttle traffic and protect the home server?

Varavu enforces distributed rate limits inside `auth-service`'s `/internal/verify` ForwardAuth handler using atomic Redis Lua token buckets, a per-email failed-login counter, and an optional **home-safe mode** (`PFA_HOME_SAFE=true`) that adds a global ceiling, thermal throttling tied to host temperature state, and a bounded set of concurrent active users.

Because Traefik routes every API request through `/internal/verify`, admission control runs in one place before expensive SQL, analytics, or Optical Character Recognition (OCR) work reaches downstream pods—and every rejection includes a `Retry-After` header so clients back off cleanly.

```mermaid
flowchart TB
  Req["Incoming API request -> Traefik /internal/verify"] --> Mode{"PFA_HOME_SAFE=true?"}
  Mode -->|"No (standard mode)"| Bypass{"RATE_LIMIT_DISABLED or X-PFA-Local-Test=1?"}
  Bypass -->|"Yes"| Allow["Allow"]
  Bypass -->|"No"| Std["Per-IP auth bucket OR per-user read / write / analytics bucket"]
  Mode -->|"Yes (home-safe mode)"| Therm["Read Redis pfa:home-safe:thermal -> home:global ceiling (50 / 25 / 10 rps)"]
  Therm --> Hold{"Thermal hold (<50) AND (OCR or analytics)?"}
  Hold -->|"Yes"| Pause["503 Service Unavailable (Retry-After: 15)"]
  Hold -->|"No"| HomeBuckets["Per-IP / per-user home:* buckets + global home:ocr & home:analytics"]
  HomeBuckets --> Active["Redis ZSET native_home_safe:active (max PFA_HOME_ACTIVE_USERS in 120s window)"]
  Active -->|"Within cap"| Allow
  Active -->|"Full"| Cap["503 Service Unavailable (Retry-After: wait)"]
  Std -->|"Tokens >= 1"| Allow
  Std -->|"Empty"| Lim["429 Too Many Requests (Retry-After: wait)"]
  HomeBuckets -->|"Empty"| Lim
```

The diagram shows the two admission-control paths inside `/internal/verify`. Standard mode enforces generous per-IP and per-user token buckets; home-safe mode layers global thermal ceilings, tighter per-user limits, and an active-user cap on top.

## 1. Atomic Redis Lua token buckets

In [auth-service/rust/auth/rate_limit.rs](../../../auth-service/rust/auth/rate_limit.rs), `rate(app, key, replenish, burst)` runs a single Lua script against Redis key `native_rate:{key}`:

1. Reads Redis server time (`redis.call('TIME')`) so clock skew between `auth-service` replicas cannot drift token refill math.
2. Reads `tokens` and `at` from the hash, refills `tokens = min(burst, tokens + max(0, now - at) * replenish)`.
3. If `tokens >= 1`, deducts `1` token and returns `wait = 0`. Otherwise computes `wait = ceil((1 - tokens) / replenish)` seconds without deducting.
4. Persists `tokens` and `at` and sets `EXPIRE` to `ceil(2 * burst / replenish)` seconds so idle buckets clean themselves up automatically.
5. When `wait > 0`, `AdmissionError` returns HTTP `429 Too Many Requests` with `Retry-After: <wait>`.

## 2. Standard mode limits

When `PFA_HOME_SAFE` is `false` (the default in [auth-service/rust/startup.rs](../../../auth-service/rust/startup.rs)), [verify.rs](../../../auth-service/rust/auth/verify.rs) applies these buckets:

| Traffic class | Redis key suffix | Replenish rate (req/s) | Burst |
|---|---|---|---|
| `POST /api/auth/login`, `/api/auth/register` | `ip:{ip}:{path}` | `5` | `20` |
| Other `/api/auth/*` endpoints | `ip:{ip}:{path}` | `100` | `200` |
| `/api/query/analytics/*` | `analytics:{user_id}` | `10` | `20` |
| Other `/api/query/*` (`GET`) | `read:{user_id}` | `50` | `100` |
| `/api/command/*` (excluding `/api/command/notifications/*`, non-`GET`) | `write:{user_id}` | `20` | `40` |

Note two exemptions in standard mode (both disabled when `PFA_HOME_SAFE=true`):
- Setting `RATE_LIMIT_DISABLED=true` skips `rate()` for capacity load testing.
- Requests arriving on Traefik's loopback-only `local-test` entrypoint carry `X-PFA-Local-Test: 1` (stripped on all public requests by Traefik's `sanitize` middleware) and skip standard buckets.

## 3. Home-safe mode, thermal guard, and active-user cap

Varavu runs on a personal laptop host, so [startup.rs](../../../auth-service/rust/startup.rs) and [verify.rs](../../../auth-service/rust/auth/verify.rs) support `PFA_HOME_SAFE=true` with configurable `PFA_HOME_PUBLIC_RPS` (1–50, default `50`) and `PFA_HOME_ACTIVE_USERS` (1–50, default `50`):

- **Thermal ceiling (`pfa:home-safe:thermal`)**: A host thermal guard writes `"normal"`, `"warm"`, or `"recovery"` into Redis using the restricted `pfa-thermal` ACL user configured in [k8s/infrastructure/redis.yaml](../../../k8s/infrastructure/redis.yaml) (which can only `SET` `pfa:home-safe:thermal`). `apply_thermal_hold()` maps `"normal"` to `50` req/s, `"warm"`/`"recovery"` to `25` req/s, and any other/missing value to `10` req/s, capped by `PFA_HOME_PUBLIC_RPS` on bucket `home:global`. Whenever the ceiling is below `50`, OCR (`POST /api/bill/process/*`, `/api/bill/batch-process/*`) and analytics requests fail fast with HTTP `503` ("Expensive work temporarily paused", `Retry-After: 15`).
- **Tighter per-IP and per-user home buckets**:
  - Unauthenticated IP limits: login `5/min` (burst `5`), register `3/min` (burst `3`), other auth `2/s` (burst `5`), while `/api/auth/logout` is never blocked so users can always sign out.
  - Per-user limits: refresh `10/min` (burst `5`, enforced inside `sessions::refresh`), OCR `2/min` (burst `2`) plus global `home:ocr` `3/min` (burst `3`), SSE stream connects `6/min` (burst `3`), analytics `1/s` (burst `3`) plus global `home:analytics` `5/s` (burst `5`), reads `5/s` (burst `10`), writes `2/s` (burst `5`).
- **Active-user capacity (`native_home_safe:active`)**: `active_user()` in [rate_limit.rs](../../../auth-service/rust/auth/rate_limit.rs) maintains a Redis Sorted Set (`ZSET`) of active user IDs with score `now + 120`. Expired members are pruned (`ZREMRANGEBYSCORE`); if a new user arrives when `ZCARD >= home_active_users`, the request returns HTTP `503` ("Active user capacity reached") with `Retry-After` set to the seconds until the oldest slot expires. Stream and notification routes are exempted so already-connected sessions stay clean.

## 4. Credential brute-force protection and client backoff

Separately from `/internal/verify`, `sessions::login()` ([sessions.rs](../../../auth-service/rust/auth/sessions.rs)) increments `login_fail:{lowercased_email}` with a 900-second (15-minute) TTL on every failed login and returns HTTP `429` once `failures >= 10`, clearing the key on a successful login.

On the client side, [api.js](../../../frontend/js/utils/api.js) parses the `Retry-After` header into `error.retryAfterMs`, marks HTTP `429` as `error.transient = true`, and `runSharedSync()` honors `Math.max(backoffDelay, error.retryAfterMs)` so background offline sync queues back off instead of hammering a throttled server.

## 5. Additional backpressure layers

Rate limits work alongside two other runtime caps:
- **Per-process concurrency limits**: `ConcurrencyLimitLayer` caps each pod at `256` concurrent requests in `auth-service` and `200` in `command-service` and `query-service`.
- **Traefik circuit breakers**: [edge-router/routes.yaml](../../../edge-router/routes.yaml) trips HTTP `503` breakers only under near-total transport failure (`NetworkErrorRatio() > 0.9` for Auth, `> 0.95` for Command and Query), avoiding false trips during short bursts.
