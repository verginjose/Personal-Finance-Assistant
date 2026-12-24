[Understand Varavu](../README.md) / [Application layer](README.md) / [Previous · Rust, Axum & Tokio](rust-axum-tokio.md) / [Next · Authorization](authorization.md)

# How do logins, refresh cookies, and session revocation work?

Varavu separates short-lived request credentials from long-lived session credentials. The browser holds a signed JSON Web Token (JWT) access token only in JavaScript memory (15 minutes by default) and relies on an `HttpOnly`, `SameSite=Strict` cookie (`pfa_refresh`, 30 days by default) to rotate sessions via Redis. Every protected API request is validated against both the JWT signature and Redis revocation state, while Server-Sent Events (SSE) streams use a separate 120-second single-purpose ticket so long-lived access tokens never appear in URLs.

In Varavu, `auth-service` owns both credential issuance ([sessions.rs](../../../auth-service/rust/auth/sessions.rs), [tokens.rs](../../../auth-service/rust/auth/tokens.rs)) and edge verification ([verify.rs](../../../auth-service/rust/auth/verify.rs)). Keeping revocation state in Redis allows immediate single-session logout and all-session password-change invalidation without hitting PostgreSQL on every API read.

```mermaid
sequenceDiagram
  participant UI as "Client (api.js)"
  participant Edge as "Traefik ForwardAuth"
  participant Auth as "auth-service"
  participant PG as "PostgreSQL (auth.users)"
  participant RD as "Redis"
  UI->>Auth: "POST /api/auth/login (email, password)"
  Auth->>PG: "SELECT ... FROM auth.users WHERE email=$1 FOR SHARE"
  Auth->>Auth: "BCrypt verify (Semaphore 4 + spawn_blocking)"
  Auth->>RD: "Pipeline: DEL login_fail, SET refresh_token, session_refresh, SADD user_tokens"
  Auth-->>UI: 200 JSON (token in body) + Set-Cookie pfa_refresh (HttpOnly, SameSite=Strict, Path=/api/auth)
  UI->>Edge: "GET /api/query/dashboard (Authorization: Bearer <jwt>)"
  Edge->>Auth: "GET /internal/verify"
  Auth->>RD: "Atomic pipe: EXISTS token_blacklist, GET session_version, EXISTS revoked_session"
  Auth-->>Edge: "200 OK (X-User-Id, X-Session-Id)"
  Edge->>UI: "Proxied Query response"
```

The diagram traces login through an authenticated API call. Notice that `POST /api/auth/login` takes a PostgreSQL `FOR SHARE` row lock on `auth.users` until Redis session keys are written, while ordinary API calls validate the JWT signature and check Redis without querying PostgreSQL.

## 1. Token anatomy and signing rules

In [auth-service/rust/auth/tokens.rs](../../../auth-service/rust/auth/tokens.rs), `resolve_key()` decodes `JWT_SECRET` (Base64 if at least 32 decoded bytes, otherwise raw UTF-8 bytes; minimum 32 bytes) and selects an HMAC algorithm from key length (`HS256` for 32–47 bytes, `HS384` for 48–63 bytes, `HS512` for 64+ bytes). `token_validation()` accepts only `HS256`/`HS384`/`HS512` with `leeway = 0` and `validate_nbf = true`—never unsigned or asymmetric tokens.

Every minted `Claims` payload ([models.rs](../../../auth-service/rust/auth/models.rs)) contains:

- `sub` (email), `userId` (UUID string), `role` (must equal `"USER"` on validation).
- `sv` — the user's current `session_version:{userId}` counter from Redis (defaults to `0`).
- `sid` — a per-session UUID identifying this login lineage.
- `exp`, `iat`, `jti` — expiry (`JWT_EXPIRATION`, default `900000` ms = 15 minutes; `120` seconds for stream tickets), issued-at timestamp, and unique token ID.
- `purpose` — omitted on normal access tokens; `"stream"` on SSE stream tickets.

## 2. Login, dummy BCrypt, and row-level locking

When `POST /api/auth/login` runs in [sessions.rs](../../../auth-service/rust/auth/sessions.rs):

1. It checks `login_fail:{lowercased_email}` in Redis. At `>= 10` failures (15-minute window, `900s` TTL), login immediately returns HTTP `429`.
2. It begins a PostgreSQL transaction and runs `SELECT * FROM auth.users WHERE email=$1 FOR SHARE`. Holding `FOR SHARE` blocks a concurrent `change-password` (which takes `FOR UPDATE`) so a login verifying an old password can never mint a token stamped with the new `session_version`.
3. Even if the email does not exist, it runs BCrypt verification against a dummy cost-10 hash so unknown emails take the same CPU path as wrong passwords.
4. On success, it clears `login_fail:{email}`, generates a session ID `sid` and random UUID refresh token, writes `refresh_token:{refresh}`, `session_refresh:{sid}`, and `user_tokens:{email}` in one atomic Redis pipeline with TTL `JWT_REFRESH_EXPIRATION` (default `2592000000` ms = 30 days), commits the PostgreSQL transaction, and returns the access token in JSON alongside `Cache-Control: no-store` and `Set-Cookie: pfa_refresh=<uuid>; HttpOnly; SameSite=Strict; Path=/api/auth; Max-Age=<ttl>` (plus `; Secure` when `COOKIE_SECURE=true`, as set in [auth-service.yaml](../../../k8s/apps/auth-service.yaml)).

## 3. Atomic refresh rotation and the 60-second grace window

Browsers often open multiple tabs that wake up from sleep at the same moment and try to refresh the same `pfa_refresh` cookie simultaneously. Without coordination, one tab would rotate the token and the second tab's request would fail and log the user out.

[sessions.rs](../../../auth-service/rust/auth/sessions.rs) prevents this race with a Lua script (`ROTATE_REFRESH`) and a 60-second grace window:

1. The first request executes `ROTATE_REFRESH` atomically in Redis: it verifies `refresh_token:{old}` still matches, verifies `revoked_session:{sid}` does not exist and `session_version:{userId}` still equals `sv`, deletes `refresh_token:{old}`, writes the new `refresh_token:{next}` and `session_refresh:{sid}`, and stores `refresh_grace:{old}` (containing `{token}|{next}|{userId}|{email}|{role}`) plus `refresh_lineage:{old}` for **60 seconds**.
2. A racing second tab retries up to 12 times (40 ms apart), finds `refresh_grace:{old}`, re-validates the minted access token and confirms `refresh_token:{next}` is still live, and returns the exact same rotated pair instead of triggering a false logout.
3. On the client side, [api.js](../../../frontend/js/utils/api.js) also deduplicates concurrent refreshes in-tab via `isRefreshing` / `refreshPromise`, schedules a proactive refresh 5 minutes before `exp` (`scheduleProactiveRefresh`), and checks expiry on `visibilitychange`. Only an explicit JSON `401` or `403` from `/api/auth/refresh` clears the local session—network outages, `5xx`, or HTML proxy denials keep the session intact for retry.

## 4. Logout, password change, and live stream closure

Varavu supports two revocation scopes:

- **Single-session logout (`POST /api/auth/logout`)**: Runs the `LOGOUT_SESSION` Lua script in [sessions.rs](../../../auth-service/rust/auth/sessions.rs). It resolves `sid` (from the JWT, `refresh_lineage`, `refresh_token`, or `refresh_grace`), sets `revoked_session:{sid}` for at least the refresh TTL, deletes `session_refresh:{sid}` and `refresh_token:{refresh}`, and writes `token_blacklist:{bearer}` until the access token's `exp`. It then publishes a `session-revoked` message (`allSessions: false`, `sid`) on Redis channel `pfa:live:control` so every `command-service` replica closes only that session's open SSE connections, and clears the `pfa_refresh` cookie (`Max-Age=0`).
- **Password change (`POST /api/auth/change-password`)**: In [accounts.rs](../../../auth-service/rust/auth/accounts.rs), acquires `SELECT ... FROM auth.users WHERE email=$1 FOR UPDATE`, verifies the current password, updates the BCrypt hash, and—**before committing PostgreSQL**—runs a Redis Lua script that deletes every token in `user_tokens:{email}` and increments `session_version:{userId}`. If Redis fails, the database transaction rolls back (fail-closed). After commit, it publishes `session-revoked` with `allSessions: true` on `pfa:live:control` so every active SSE stream for that account closes immediately.

## 5. Short-lived SSE stream tickets

Browser `EventSource` cannot attach an `Authorization` header. Putting a 15-minute access token into a query string risks leaking it to logs or history. Instead, `SseManager.connect()` in [api.js](../../../frontend/js/utils/api.js) calls `POST /api/auth/stream-ticket`, which mints a 120-second JWT carrying `purpose: "stream"` and the caller's `sv` and `sid`. [verify.rs](../../../auth-service/rust/auth/verify.rs) accepts a `?ticket=` query parameter **only** on `/api/command/notifications/stream` and only when `purpose == "stream"`; a stream ticket is rejected everywhere else, and Nginx's custom `pfa_access` log format logs `$uri` without query strings so tickets are never written to access logs.
