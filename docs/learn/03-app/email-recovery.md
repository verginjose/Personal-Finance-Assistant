[Understand Varavu](../README.md) / [Application layer](README.md) / [Previous · Conflicts and replay](conflicts-and-replay.md) / [Next · Data layer](../04-data/README.md)

# How does Varavu implement opt-in email recovery without weakening auth or network isolation?

Password recovery is one of the easiest places to introduce account takeover bugs, user-enumeration leaks, or unrestricted outbound network access from an auth service. Varavu implements registration verification and password recovery in [auth-service/rust/auth/recovery.rs](../../../auth-service/rust/auth/recovery.rs) and [auth-service/rust/auth/mailer.rs](../../../auth-service/rust/auth/mailer.rs) using **explicit opt-in enrollment**, **atomic Redis Lua state machines**, **password-hash-bound reset grants**, and a **fixed-target mTLS egress proxy** on K3s.

```mermaid
flowchart LR
  User["User / Browser"] --> Edge["Traefik edge router"]
  Edge --> Auth["auth-service (Rust)"]
  Auth -->|"Lua: ISSUE / VERIFY / CONSUME<br/>60s cooldown · 3/30m · 200/24h"| Redis[("Redis<br/>OTP digest + 5 attempts<br/>300s TTL")]
  Auth -->|"SELECT ... FOR UPDATE<br/>recovery_email_verified"| PG[("PostgreSQL primary<br/>auth.users")]
  Auth -->|"K3s: http://brevo-egress:8080<br/>Compose: https://api.brevo.com"| Mailer["Mailer (no proxy, no redirects,<br/>no auto-retry, 8s timeout)"]
  Mailer --> Brevo["Brevo transactional SMTP API"]
  Auth -. "On password reset" .-> Revoke["Revoke all sessions +<br/>publish revocation event"]
```

---

## 1. Opt-in enrollment: existing accounts are never auto-enrolled

Migration [029_recovery_email.sql](../../../db-init/029_recovery_email.sql) adds a single boolean column to `auth.users`:

```sql
ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS recovery_email_verified BOOLEAN NOT NULL DEFAULT FALSE;
```

- **New registrations** prove inbox ownership via OTP before the user row is inserted with `recovery_email_verified = TRUE` ([accounts.rs](../../../auth-service/rust/auth/accounts.rs)).
- **Existing accounts** default to `FALSE` and must prove **both** their current password and inbox ownership to enroll. Unverified accounts cannot trigger password resets.
- **Separate from sessions:** Recovery OTPs and reset grants are stored in their own Redis keys and never mint JWTs or refresh cookies directly.

---

## 2. Four atomic Redis Lua scripts coordinate multi-replica safety

Because `auth-service` runs with 2 replicas on K3s, check-then-act logic in Rust would race under concurrent requests. [recovery.rs](../../../auth-service/rust/auth/recovery.rs) executes four small Lua scripts atomically inside Redis:

| Lua script | Atomic guarantee | Limits / TTL |
|---|---|---|
| `ISSUE` | Checks cooldown, per-account window, and global daily budget; writes hashed OTP `digest` and `attempts = 5` | `60s` cooldown, max `3` sends / `30 min` per account, max `200` sends / `24h` globally (below Brevo's free tier cap), `300s` OTP TTL |
| `VERIFY` | Compares HMAC/hash digest; decrements `attempts` on mismatch and deletes key at `0`; on match deletes OTP and stores a single-use reset grant | `5` attempts max; `300s` reset grant TTL |
| `CONSUME` | Atomically checks and deletes the single-use reset grant so two parallel reset requests can never both succeed | Single-use |
| `CANCEL_FAILED` | Deletes an OTP entry only if its digest matches when the outbound mail call fails, avoiding stuck states | Exact-digest match |

**Password-hash-bound grants:** Reset grants are bound to the account's **current password hash** (`SELECT ... FOR UPDATE` on `auth.users`). If the user changes their password through another session before consuming a grant, the grant automatically fails verification. Once a reset succeeds, `revoke_all_sessions` + `publish_all_sessions_revoked` immediately invalidates every active refresh session.

---

## 3. Hardened Brevo transport and K3s egress proxy

In [mailer.rs](../../../auth-service/rust/auth/mailer.rs), `auth-service` never needs unrestricted internet access on K3s:

- **Fixed destinations only:** `BREVO_TRANSPORT=proxy` sends exclusively to `http://brevo-egress.pfa.svc.cluster.local:8080/v3/smtp/email` (protected by Istio mTLS + NetworkPolicy); Compose uses `direct` (`https://api.brevo.com/v3/smtp/email`). Any other value disables the mailer cleanly (`503 Email recovery is currently unavailable`).
- **Defensive HTTP client:** `reqwest::Client` explicitly disables environment proxies (`.no_proxy()`), disables HTTP redirects (`.redirect(Policy::none())` so an upstream 3xx cannot redirect the `api-key` header), marks `api-key` as sensitive (`set_sensitive(true)`), and sets tight `3s` connect / `8s` total timeouts.
- **No automatic retries & zero secret logging:** A timed-out HTTP call may already have been accepted by Brevo, so retrying would spam duplicate OTPs. Response bodies, API keys, recipient addresses, and OTPs are never logged.

---

## 4. End-to-end verification in CI without real emails

`.github/workflows/native-validation.yml` runs the `recovery_http_round_trip` integration test against a live ephemeral PostgreSQL 15 + Redis 7 container pair using `Mailer::for_test(mock_endpoint)`, proving the full HTTP, SQL (`007` + `029`), Redis Lua, and session-revocation flow on every pull request without touching Brevo.

```bash
# Run unit tests in auth-service
cargo test --locked --manifest-path auth-service/Cargo.toml
```

---

Previous: [Conflicts and replay](conflicts-and-replay.md) · Next: [Data layer](../04-data/README.md)
