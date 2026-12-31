# Clients and Rust services

[All sections](../README.md) · [Previous](../02-host-and-k3s/README.md) · [Next](../04-data/README.md)

The [browser](../../../frontend/README.md) loads the Worker bundle. [Android](../../../mobile/README.md) runs the shared UI in a Capacitor WebView. Both send requests through the Worker and tunnel to [Traefik](../../../edge-router/README.md).

| User action | Handler |
|---|---|
| Sign in or rotate a refresh cookie | [Auth](../../../auth-service/README.md) validates identity and manages sessions |
| Record an expense | [Command](../../../command-service/rust) commits the change and related outbox work |
| Open a report | [Query](../../../query-service/rust) reads the PostgreSQL primary and uses Redis caches |
| Upload a receipt or subscribe to notifications | Command handles private storage and SSE |

For offline behavior, compare the encrypted browser vault and Android SQLCipher ledger in the [capability matrix](../../offline-capability-matrix.md). Run Cargo checks from each affected service directory as described in the [Rust guide](../../rust-code-guide.md).

## Background reading

Some chapters describe earlier deployments. Use the [OCI runbook](../../../k8s/oci/README.md) for current operating instructions.

- [Android Capacitor](android-capacitor.md)
- [Auth and sessions](auth-and-sessions.md)
- [Authorization](authorization.md)
- [Conflicts and replay](conflicts-and-replay.md)
- [CQRS](cqrs.md)
- [Email recovery](email-recovery.md)
- [Offline ledgers](offline-ledgers.md)
- [Rate limits](rate-limits.md)
- [Rust Axum Tokio](rust-axum-tokio.md)
- [Web startup](web-startup.md)
