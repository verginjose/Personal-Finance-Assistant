[Understand Varavu](../README.md) / [End-to-end flows](README.md) / [Previous · Login and refresh](login-and-refresh.md) / [Next · Dashboard load](dashboard-load.md)

# How do single-device logout and password change revoke active sessions?

Signing out revokes only the current session ID (`sid`) and its refresh token, whereas changing your password increments `session_version:<userId>` in Redis and wipes every refresh token in `user_tokens:<email>`, invalidating every device immediately. Both paths publish a `session-revoked` message on Redis Pub/Sub channel `pfa:live:control` so every `command-service` pod closes matching Server-Sent Events (SSE) streams right away.

This journey explains how `auth-service` and `command-service` coordinate revocation across multiple replicas without requiring shared in-memory state.

```mermaid
sequenceDiagram
  participant UI as "Client (profile.js / api.js)"
  participant Auth as "auth-service"
  participant PG as "PostgreSQL (auth.users)"
  participant Redis as "Redis"
  participant CmdA as "command-service pod A"
  participant CmdB as "command-service pod B"
  participant Other as "Other device SSE"
  UI->>Auth: "POST /api/auth/change-password"
  Auth->>PG: "BEGIN + SELECT ... FOR UPDATE auth.users"
  Auth->>PG: "UPDATE auth.users SET password=$1"
  Auth->>Redis: "DEL refresh_token:* + DEL user_tokens:email + INCR session_version:uid"
  Auth->>PG: "COMMIT (rolls back if Redis failed)"
  Auth->>Redis: "PUBLISH pfa:live:control {kind:session-revoked, allSessions:true}"
  Redis-->>CmdA: "pfa:live:control message"
  Redis-->>CmdB: "pfa:live:control message"
  CmdB->>Other: "StreamFrame::Close (drops SSE stream)"
  Auth-->>UI: "200 OK + Set-Cookie pfa_refresh='' Max-Age=0"
```

Because `auth-service` runs the Redis revocation script **inside** the PostgreSQL transaction before `COMMIT`, a Redis outage rolls back the password update rather than leaving old sessions valid after a password change.

## Path A: Single-session logout (`POST /api/auth/logout`)

1. **Client trigger**: Clicking **Sign out** in the sidebar user menu ([app.js](../../../frontend/js/app.js)) or Profile ([profile.js](../../../frontend/js/views/profile.js)) invokes `signOut()` in [api.js](../../../frontend/js/utils/api.js):
   - **Web**: Fires `POST /api/auth/logout` with the in-memory `Bearer` token and `credentials: 'same-origin'` (5-second timeout), immediately sets `localStorage.setItem('pfa_logout_pending', '1')`, calls `Auth.clear()`, and dispatches `auth-change`. Setting `pfa_logout_pending` prevents another tab or a reload from silently calling `/auth/refresh` if the network logout request could not be confirmed. If the user logs in again immediately, `rawRequest()` awaits the in-flight `webLogout` promise before sending `POST /auth/login`.
   - **Android**: Awaits `POST /auth/logout` (ignoring network failure), then calls `Auth.clear()` and dispatches `auth-change`.
2. **Gateway bypass in `home_safe` mode**: In [verify.rs](../../../auth-service/rust/auth/verify.rs), `/api/auth/logout` explicitly bypasses both thermal hold and IP rate limits in `home_safe` mode so a user is never blocked from signing out under load.
3. **Server revocation**: `sessions::logout` in [sessions.rs](../../../auth-service/rust/auth/sessions.rs) validates the Bearer JWT via `identity()` (getting `user_id`, `sub`, `sid`, `exp`), resolves any `pfa_refresh` cookie or body token, and executes the Lua script `LOGOUT_SESSION` in Redis:
   - If the token predates `sid`, it checks `refresh_lineage:<refresh>`, `refresh_token:<refresh>`, and `refresh_grace:<refresh>` to find the session ID while verifying ownership (`owner` mismatch returns `0` -> HTTP `403 Access denied`).
   - Marks `revoked_session:<sid> = 1` with TTL `max(refresh_ttl, jwt_ttl, 120)`.
   - Looks up `session_refresh:<sid>`, deletes both `session_refresh:<sid>` and `refresh_token:<refresh>`, and removes the refresh token from `user_tokens:<email>`.
   - Blacklists the presented access JWT in `token_blacklist:<bearer>` until its `exp` timestamp.
4. **Cross-pod SSE termination**: `auth-service` publishes to Redis channel `pfa:live:control`:
   ```json
   {"kind":"session-revoked","userId":"<uuid>","sid":"<sid-or-null>","allSessions":false}
   ```
   (`allSessions` is `true` only for legacy tokens that lacked a `sid`.)
5. **Cookie clear**: Returns `200 {"message":"Logged out successfully"}` with `Set-Cookie: pfa_refresh=; HttpOnly; SameSite=Strict; Path=/api/auth; Max-Age=0`.

## Path B: Password change (`POST /api/auth/change-password`)

1. **Client modal**: In [profile.js](../../../frontend/js/views/profile.js), `#p-change-password` validates that `newPassword === confirm`, posts `{ currentPassword, newPassword }` to `/api/auth/change-password`, and on success clears local state (`Auth.clear()`, dispatches `auth-change`) so the user signs back in cleanly.
2. **Database + Redis fail-closed commit**: `accounts::change_password` in [accounts.rs](../../../auth-service/rust/auth/accounts.rs):
   - Opens a PostgreSQL transaction and locks the account row with `SELECT * FROM auth.users WHERE email=$1 FOR UPDATE`. (This blocks concurrent `login` calls that take `FOR SHARE`.)
   - Checks new password length (`8–72` bytes) and verifies `currentPassword` against the stored BCrypt hash (`400 Current password does not match` on failure).
   - Hashes the new password and executes `UPDATE auth.users SET password=$1 WHERE id=$2`.
   - Before committing PostgreSQL, runs an atomic Redis Lua script that reads all `SMEMBERS user_tokens:<email>`, deletes every `refresh_token:<t>`, deletes `user_tokens:<email>`, and runs `INCR session_version:<userId>`.
   - Commits PostgreSQL only if Redis succeeded.
3. **Global SSE kill**: Publishes `{"kind":"session-revoked","userId":"<uuid>","sid":null,"allSessions":true}` to `pfa:live:control` and returns `200` with the cleared `pfa_refresh` cookie.

## How every `command-service` pod closes live streams

Every `command-service` replica runs `spawn_pubsub_listener` ([events.rs](../../../command-service/rust/notifications/events.rs)) subscribed to both `pfa:live:events` and `pfa:live:control`:

1. When a `session-revoked` control envelope arrives, `Events::apply_pubsub_message` calls `close_sessions(user_id, sid, all_sessions)`.
2. For each active subscriber of `user_id` on that pod, if `all_sessions` is `true` or `sub.sid == sid`, it enqueues `StreamFrame::Close` and removes the subscriber from the map (decrementing `sse.active_streams`).
3. The SSE task in [inbox.rs](../../../command-service/rust/notifications/inbox.rs) breaks out of its `tokio::select!` loop, terminating the HTTP stream.
4. If the revoked client tries to reconnect, `POST /api/auth/stream-ticket` fails ForwardAuth/identity validation because `validate_with_optional_key` in [tokens.rs](../../../auth-service/rust/auth/tokens.rs) checks `token_blacklist:<token>`, `revoked_session:<sid>`, and `session_version:<userId> != claims.sv` in one atomic Redis pipeline.

## Failure cases and edge behavior

| Failure condition | Behavior |
|---|---|
| Offline logout in browser | `signOut()` still sets `pfa_logout_pending=1`, clears `Auth`, locks the encrypted web vault, and shows `"Signed out on this device. Server sign-out could not be confirmed."` |
| Redis unavailable during `change-password` | Returns `500`; PostgreSQL rolls back so the old password and sessions stay consistent instead of failing open. |
| Logout called with another user's refresh cookie | Lua `LOGOUT_SESSION` returns `0`; `auth-service` responds `403 Access denied` without revoking the other user's session. |
| Redis Pub/Sub briefly disconnected during revocation | Any existing SSE pod that missed `pfa:live:control` closes or forces resync on reconnect; meanwhile ForwardAuth immediately rejects all new HTTP calls and stream-ticket requests (`401`). |
