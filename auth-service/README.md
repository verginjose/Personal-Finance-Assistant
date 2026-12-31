# Native auth

The Rust/Axum auth service owns `/api/auth/**` and Traefik's private
`/internal/verify` endpoint. Storage is now a module in Command; Auth has no
R2 or CloudAMQP client. Auth verifies signed JWTs and checks Redis
revocation/session versions. The edge strips client identity headers before
forwarding authenticated requests to Command and Query.

## Rolling sessions

Auth applies [migration 030](../db-init/030_refresh_sessions.sql) on startup if the table is missing. Fresh installations include it automatically. If the runtime role cannot create tables, apply it first as the database owner and grant Auth access.
Run the following from the repository root against the active primary with
the appropriate PostgreSQL connection environment.

```sh
psql -X -v ON_ERROR_STOP=1 -f db-init/030_refresh_sessions.sql
```

Upgrade all runtimes together. Redis-only refresh cookies require one new
sign-in. Avoid mixing versions or rolling back to a Redis-only reader with
old session keys. Use a normal data-copying switch and the same public host.
Skipping data sync or restoring a stale backup can lose sessions or undo
revocations.

The HttpOnly cookie and PostgreSQL session expire after 30 days by default.
Each successful rotation renews that window. PostgreSQL stores hashes and
a random nonce. A retry with the previous cookie within 60 seconds receives
the same successor. Login removes expired rows. Logout deletes one device,
and password changes and resets delete all sessions in the password transaction.
Redis still handles access-token revocation, rate limits and live notifications.

Password hashing uses a bounded blocking pool. Login holds a shared user-row
lock and password changes hold an exclusive lock while updating credentials and
revoking sessions, preventing an old-password login racing a password change
from issuing a token with the new session version.

## Development

Run these checks from `auth-service/`. The Rust sources live in [rust/](rust).

```sh
cargo test --locked
cargo clippy --locked -- -D warnings
cargo fmt --check
docker build -t finance/auth-service:dev .
```

Runtime credentials are declared in `env/auth-service.env`; non-secret settings
live in the auth ConfigMap. Required credentials must be provided explicitly.
Auth reads `DB_HOST` (default `postgres-primary`), `DB_PORT` (5432), `DB_NAME`
(pfa), `DB_USER` and `DB_PASSWORD`. It listens on 8082 and exposes liveness,
dependency readiness and Prometheus histograms on private port 9090.

For the module map and test-crate layout, see
[the Rust code guide](../docs/rust-code-guide.md).

The [cluster test](../k8s/cluster-test/README.md) exercises sessions through the edge router. Verify browser and Android sign-in through the Worker after changing cookies or CORS.

See [Email OTP password recovery](../docs/password-recovery.md) for enrollment, deployment, security and validation.
