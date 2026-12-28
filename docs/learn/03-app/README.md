[Understand Varavu](../README.md) / Application layer / [Previous · Host & K3s](../02-host-and-k3s/README.md) / [Next · Web startup](web-startup.md)

# How do Varavu's clients and Rust services handle a user action?

Every tap in Varavu starts in shared browser JavaScript—loaded either directly from Nginx on the web or from a bundled Capacitor WebView on Android—and crosses the Traefik API router into one of three Rust services: `auth-service` for identity and admission control, `command-service` for writes and live streams, and `query-service` for reads. Offline-capable views also maintain an encrypted local store and operation queue before replaying writes to `command-service`.

This section sits between the architecture overview and the data layer. Read it to understand how code boots on the device, how requests are authenticated, authorized, and rate-limited, why reads and writes live in separate services, and how offline edits reconcile safely when connectivity returns.

```mermaid
flowchart LR
  Web["Browser (Nginx static + Service Worker)"] --> Edge["Traefik edge router"]
  Android["Android app (Capacitor WebView + SQLCipher)"] --> Edge
  Edge -->|"ForwardAuth (/internal/verify)"| Auth["auth-service (8082)"]
  Edge -->|"POST / PUT / PATCH / DELETE + SSE"| Command["command-service (8081)"]
  Edge -->|"GET /api/query/*"| Query["query-service (8084)"]
  Auth --> Primary[("PostgreSQL primary")]
  Auth --> Redis[("Redis")]
  Command --> Primary
  Command --> Redis
  Query --> Replica[("PostgreSQL replica or primary")]
  Query --> Redis
```

The diagram shows the application-layer boundaries across clients and backend services. Both web and Android clients share the same frontend views and API wrapper, while Traefik enforces a single authentication gate (`ForwardAuth`) before splitting writes and reads between `command-service` and `query-service`.

## Prerequisites

- [Architecture and service boundaries](../00-start/architecture.md) for the network path from browser or Android to Kubernetes pods.
- [Follow Dinner from ₹500 to ₹700 and deletion](../00-start/follow-one-expense.md) for the concrete shared-expense walkthrough reused throughout these guides.

## Reading order

1. [Web startup](web-startup.md) — HTML shell, theme bootstrap, content-versioned assets, Service Worker lifecycle, SPA router, and session restoration.
2. [Android Capacitor](android-capacitor.md) — How shared frontend assets are packaged into a hardened Android WebView with native Java plugins and encrypted SQLCipher storage.
3. [Rust, Axum, and Tokio](rust-axum-tokio.md) — Shared runtime structure across `auth-service`, `command-service`, and `query-service`: async pools, concurrency caps, `spawn_blocking`, and graceful shutdown.
4. [Authentication and sessions](auth-and-sessions.md) — Memory-only JSON Web Tokens (JWTs), `HttpOnly` refresh cookies, atomic rotation with grace windows, revocation, and short-lived stream tickets.
5. [Authorization](authorization.md) — How Traefik header sanitization, ForwardAuth identity headers, account matching, group membership/editor roles, and receipt ownership checks enforce access control.
6. [Rate limits and admission control](rate-limits.md) — Redis Lua token buckets, home-safe thermal throttling, active-user caps, and login failure lockouts.
7. [Command Query Responsibility Segregation (CQRS)](cqrs.md) — Why writes go to `command-service` on the primary while reads go to `query-service` on the replica, and when Query still talks to the primary.
8. [Offline ledgers](offline-ledgers.md) — Android SQLCipher tables versus opt-in encrypted browser IndexedDB, local projection overlays, and consistent primary snapshots.
9. [Conflicts and replay](conflicts-and-replay.md) — Idempotency keys, optimistic concurrency versions (`X-Entry-Version`, `X-Expense-Revision`), three-way field merge, and quarantine rules for failed operations.
10. [Opt-in email recovery and Brevo egress](email-recovery.md) — Explicit `recovery_email_verified` enrollment, four atomic Redis Lua OTP/grant scripts, password-hash-bound reset grants, full session revocation, and the mTLS-protected `brevo-egress` proxy.

## Related repository documentation

- [Rust module layout](../../rust-module-layout.md) — Directory map of the three Rust crates and how to add a new endpoint.
- [Offline capability matrix](../../offline-capability-matrix.md) — Endpoint-by-endpoint table of what works offline on Android and web versus online-only routes.
- [Offline ledger reliability](../../offline-ledger-reliability.md) — Detailed rollout invariants, date semantics, and benchmark notes for offline replay.
- [Categories and transaction reporting](../../transaction-accounting.md) — Accounting rules for `STANDARD`, `TRANSFER`, `INVESTMENT`, `REFUND`, and `REIMBURSEMENT` entries.
- [Android build and release guide](../../../mobile/README.md) — Keystore management, APK verification, and GitHub release workflow.
