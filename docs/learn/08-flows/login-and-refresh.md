[Understand Varavu](../README.md) / [End-to-end flows](README.md) / [Previous · Route and job index](route-and-job-index.md) / [Next · Logout and password change](logout-and-password-change.md)

# How do login, cookie refresh, and Android credentials work?

When you sign in, `auth-service` verifies your password against PostgreSQL, returns a short-lived JSON Web Token (JWT) access token that the frontend keeps strictly in JavaScript memory, and sets an `HttpOnly`, `SameSite=Strict` refresh cookie (`pfa_refresh`) scoped to `/api/auth`. Reloads, proactive timers, and reactive HTTP 401 retries rotate that cookie atomically in Redis so no long-lived credential ever enters `localStorage`.

This journey is the entry gate for every authenticated route in Varavu. Both the web Single-Page Application (SPA) and the Android Capacitor WebView share [api.js](../../../frontend/js/utils/api.js), differing only in Cross-Origin Resource Sharing (CORS) origin and cookie credential mode.

```mermaid
sequenceDiagram
  participant UI as "Browser or Android (api.js)"
  participant Edge as "Nginx + Traefik"
  participant Auth as "auth-service"
  participant PG as "PostgreSQL (auth.users)"
  participant Redis as "Redis"
  UI->>Edge: "POST /api/auth/login {email, password}"
  Edge->>Auth: "ForwardAuth IP rate-limit + forward"
  Auth->>Redis: "GET login_fail:email (block at 10)"
  Auth->>PG: "SELECT * FROM auth.users WHERE email=$1 FOR SHARE"
  Auth->>Auth: "BCrypt verify + mint JWT (sid, sv)"
  Auth->>Redis: "SET refresh_token, session_refresh, SADD user_tokens"
  Auth-->>UI: "200 {token, userId, ...} + Set-Cookie pfa_refresh"
  Note over UI,Auth: "5 min before expiry or on page reload / HTTP 401"
  UI->>Edge: "POST /api/auth/refresh (Cookie: pfa_refresh)"
  Edge->>Auth: "Forward to sessions::refresh"
  Auth->>Redis: "EVAL ROTATE_REFRESH (atomic rotate + 60s grace)"
  Auth-->>UI: "200 {token} + Set-Cookie rotated pfa_refresh"
```

Keeping the access token in module memory protects it from persistence theft across sessions, while `FOR SHARE` locking on `auth.users` prevents an old-password login from racing a concurrent password change and minting a token with the new `session_version`.

## Step 1: Registration and password login

1. **Client form validation**: [renderAuth](../../../frontend/js/views/auth.js) validates email format, password length (`>= 8`), and for registration a 3–30 character alphanumeric/underscore username plus a locale-guessed `defaultCurrency`. On registration it posts `POST /api/auth/register` (`accounts::register` in [accounts.rs](../../../auth-service/rust/auth/accounts.rs)), which validates `8–72` byte password bounds, hashes with BCrypt, and inserts into `auth.users` (`201 Created`, or `400` on duplicate email/username). It then immediately proceeds to login.
2. **Gateway admission**: [routes.yaml](../../../edge-router/routes.yaml) sends `POST /api/auth/login` through `sanitize` and `authenticate` (`GET /internal/verify` in [verify.rs](../../../auth-service/rust/auth/verify.rs)). ForwardAuth skips JWT validation for `/api/auth/*` and applies IP token-bucket rate limiting (`5/s, burst 20` normally; `5/min, burst 5` in `home_safe` mode plus the global thermal cap from `pfa:home-safe:thermal`).
3. **Brute-force guard & row lock**: `sessions::login` in [sessions.rs](../../../auth-service/rust/auth/sessions.rs) checks Redis `login_fail:<lowercased-email>` and returns `429 Too Many Requests` at 10 failures. It opens a PostgreSQL transaction and runs `SELECT * FROM auth.users WHERE email=$1 FOR SHARE`. Unknown users still run a dummy BCrypt comparison to equalize timing. Failed checks increment `login_fail:<email>` with a 900-second Time-To-Live (TTL) and return `401 Invalid email or password`.
4. **Token minting & Redis session state**: On success, `auth-service` reads `session_version:<userId>` (default `0`), generates a session UUID (`sid`) and refresh UUID, and mints an HMAC-SHA JWT (`HS256`/`HS384`/`HS512` depending on `JWT_SECRET` length in [tokens.rs](../../../auth-service/rust/auth/tokens.rs), default 15-minute `JWT_EXPIRATION=900000` ms). An atomic Redis pipeline deletes `login_fail:<email>` and writes:
   - `refresh_token:<uuid>` -> `<userId>|<email>|<role>|<sid>` (TTL `JWT_REFRESH_EXPIRATION`, default 30 days)
   - `session_refresh:<sid>` -> `<uuid>`
   - `user_tokens:<email>` (Set) -> adds `<uuid>`
5. **Cookie & response**: `session_response` returns `200 OK` with `Cache-Control: no-store`, `refreshToken: null` in JSON, and `Set-Cookie: pfa_refresh=<uuid>; HttpOnly; SameSite=Strict; Path=/api/auth; Max-Age=<ttl>` (plus `; Secure` when `COOKIE_SECURE=true`).
6. **Frontend state**: `Auth.save` in [api.js](../../../frontend/js/utils/api.js) stores `accessToken` in module scope only, writes non-secret display metadata (`pfa_userId`, `pfa_email`, `pfa_name`, `pfa_defaultCurrency`, `pfa_session=1`) to `localStorage`, schedules proactive refresh, kicks offline ledger sync, and dispatches `auth-change` so [app.js](../../../frontend/js/app.js) mounts the shell and connects SSE.

## Step 2: Cookie refresh, rotation grace window, and proactive timers

Three paths call `refreshTokens()` in [api.js](../../../frontend/js/utils/api.js), all coalesced behind a single `isRefreshing` / `refreshPromise` lock:

- **Reload bootstrap**: `DOMContentLoaded` in [app.js](../../../frontend/js/app.js) runs `ensureSession()` when `pfa_session=1` is present in `localStorage` and memory `accessToken` is `null`.
- **Proactive refresh**: `scheduleProactiveRefresh()` parses the JWT `exp` claim and schedules `refreshTokens()` **5 minutes before expiry** (minimum 30s delay). On `visibilitychange` back to `visible`, if fewer than 2 minutes remain, it refreshes immediately so sleeping tabs avoid an expiration cliff.
- **Reactive 401 retry**: `rawRequest()` intercepts HTTP `401` on non-auth paths, awaits `refreshTokens()`, and retries the original request (with a 1-second network wake-up retry if the retry hits a transport error).

On the server, `sessions::refresh` reads `pfa_refresh` from the `Cookie` header (falling back to JSON `refreshToken` for non-browser clients) and executes the Lua script `ROTATE_REFRESH` in Redis:
1. Confirms `refresh_token:<old>` still matches, `revoked_session:<sid>` does not exist, and `session_version:<userId>` matches the loaded `sv`.
2. Atomically deletes the old refresh token, writes `refresh_token:<next>` and `session_refresh:<sid>`, updates `user_tokens:<email>`, and writes a **60-second grace entry** (`refresh_grace:<old>`) plus `refresh_lineage:<old>`.
3. If two tabs refresh simultaneously, the second caller sleeps 40 ms (up to 12 attempts) and receives the identical rotated pair from `refresh_grace:<old>` instead of being spuriously logged out.
4. Once `refreshTokens()` receives the new access token, it updates `accessToken`, reschedules the proactive timer, and reconnects `SseManager` with a fresh stream ticket.

## Step 3: Android native credentials and cross-origin rules

The installed Android application bundles the static frontend inside a Capacitor WebView served from the synthetic HTTPS origin `https://mobile.verginjose.cloud` while calling `https://verginjose.cloud/api/...`:

- **Origin detection**: `isNativeMobile()` in [api.js](../../../frontend/js/utils/api.js) checks `window.Capacitor?.isNativePlatform?.() === true && window.Capacitor?.getPlatform?.() === 'android'`.
- **Cookie & CORS handling**: Native requests use `credentials: 'include'` (web uses `'same-origin'`) and omit client-side `X-User-Id` (relying on ForwardAuth injection). [frontend/nginx.conf](../../../frontend/nginx.conf) explicitly maps only `https://mobile.verginjose.cloud` into `Access-Control-Allow-Origin`, `Access-Control-Allow-Credentials: true`, and `OPTIONS` `204` preflight responses, allowing `Authorization, Content-Type, X-Idempotency-Key, X-Entry-Version, X-Expense-Revision`.
- **Startup order**: On Android, `DOMContentLoaded` renders the shell immediately from local SQLCipher state and runs `ensureSession()` in parallel so the app opens offline without blocking on `/api/auth/refresh`.

## Failure cases and edge behavior

| Failure condition | Behavior |
|---|---|
| Wrong password or disabled/locked user | `401 Invalid email or password`; increments `login_fail:<email>` (900s TTL); never triggers refresh loop (`isAuthRequest` guard in `api.js`). |
| 10 consecutive failed logins | `429 Too many failed attempts. Try again later.` |
| Network outage, 5xx, or captive-portal HTML 401/403 on `/auth/refresh` | `err.fatal` is `false` (requires JSON `401`/`403` to be fatal); session stays intact so offline views remain accessible and future requests can retry. |
| Confirmed JSON `401`/`403` from `/auth/refresh` or mismatched account UUID | `err.fatal = true`; calls `Auth.clear()` and dispatches `auth-expired`, returning the user to the login screen. |
| Browser explicit logout pending (`pfa_logout_pending=1`) | `refreshTokens()` and `ensureSession()` refuse to silently resurrect the cookie session until the user signs in again. |
