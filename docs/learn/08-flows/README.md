[Understand Varavu](../README.md) / [Previous · Stream recovery](../05-async/sse-and-reconnect.md) / [Next · Route and job index](route-and-job-index.md)

# How do real actions travel through Varavu?

Every screen tap, background worker, and deployment script in Varavu follows a concrete path across the browser or Android WebView, Frontend Nginx, Traefik edge router, Rust services (`auth-service`, `command-service`, `query-service`), PostgreSQL, Redis, MinIO, and RabbitMQ. This section traces each end-to-end journey against the actual handlers, Structured Query Language (SQL) tables, Redis keys, and frontend modules so you can debug a request or change a contract safely.

These guides sit at the end of the [Understand Varavu](../README.md) learning path, after service boundaries, read-after-write consistency, and Server-Sent Events (SSE) stream recovery. If you want a single-bill overview first, start with the flagship walkthrough [Follow Dinner from ₹500 to ₹700 and deletion](../00-start/follow-one-expense.md).

```mermaid
flowchart LR
  User["Browser or Android WebView"] --> Nginx["Frontend Nginx (/api/*)"]
  Nginx --> Edge["Traefik Edge Router"]
  Edge --> Auth["auth-service (ForwardAuth + JWT)"]
  Edge --> Cmd["command-service (Writes, SSE, Storage)"]
  Edge --> Qry["query-service (Reads, Analytics)"]
  Cmd --> PG["PostgreSQL Primary"]
  PG -. "Streaming replication" .-> Rep["PostgreSQL Replica"]
  Rep --> Qry
  Cmd --> Redis["Redis (Cache, WAL, Pub/Sub)"]
  Cmd --> MQ["RabbitMQ + MinIO"]
  MQ --> OCR["ocr-service (GPU Worker)"]
```

Reads flow through `query-service` (preferring the replica unless the Write-Ahead Log (WAL) guard or `consistency=primary` routes to primary), writes commit on `command-service` against PostgreSQL primary and invalidate Redis generations, and asynchronous work runs through the outbox, RabbitMQ, and background timers.

## Reference index

- [Route and job index](route-and-job-index.md) — Complete map of all 90 public Hypertext Transfer Protocol (HTTP) routes, internal/management routes, background workers, Kubernetes CronJobs, GitHub Actions workflows, host systemd timers, and discovered mismatches or orphaned routes.

## Session and identity journeys

- [Login and refresh](login-and-refresh.md) — Password login, `HttpOnly` refresh-cookie rotation with grace window, proactive timer refresh, and Android cross-origin credentials.
- [Logout and password change](logout-and-password-change.md) — Single-session revocation vs global `session_version` bump and cross-pod SSE disconnection via Redis `pfa:live:control`.
- [Account switching](account-switching.md) — Isolating in-memory caches, SSE cursors, timers, native notifications, and encrypted offline vaults when changing accounts.

## Personal ledger and planning journeys

- [Dashboard load](dashboard-load.md) — Aggregated `GET /query/dashboard`, independent partial fallbacks, lazy Artificial Intelligence (AI) insights, and live snapshot refresh.
- [Ledger list and search](ledger-list-and-search.md) — Pagination, trigram search, timezone-aware day boundaries, Comma-Separated Values (CSV) streaming export, and live updates.
- [Personal entry lifecycle](personal-entry-lifecycle.md) — Create, edit, amount patch, soft delete, bulk create/delete, idempotency keys, and WAL/cache invalidation.
- [Transfers and recoveries](transfers-and-recoveries.md) — Transfers, investments, refunds, reimbursements, and the reportable-expense exclusion rules.
- [Budgets, goals, and analytics](budgets-goals-and-analytics.md) — Savings goals, atomic contributions, linear velocity forecasts, category budgets, trends, charts, and deterministic insights.
- [Recurring expenses](recurring-expenses.md) — Recurring schedule rules, hourly catch-up worker and daily subscription reconciliation in `jobs.rs`, plus subscription editing and deactivation.

## Shared expenses and collaboration journeys

- [Follow Dinner from ₹500 to ₹700 and deletion](../00-start/follow-one-expense.md) — Flagship walkthrough of a shared expense from edit to another user's screen.
- [Group invitations](group-invitations.md) — Group creation, member invitations, direct friend pairs, accept/reject transitions, and inbox vs Friends view separation.
- [Split expense and settlement](split-expense-and-settlement.md) — Equal, percentage, and exact splits, Splitwise CSV preview/import, optimistic revision checks, single-payment `settle-plan` confirmation, and settlement reversal.
- [Membership removal](membership-removal.md) — Leaving a group, admin-initiated removal with auto-settlement, admin role toggles, archive/delete lifecycle, and revoking cached client state on `access-revoked`.

## Asynchronous delivery, offline sync, and operations

- [Receipt OCR pipeline](receipt-ocr-pipeline.md) — Multipart upload to MinIO, publisher-confirmed RabbitMQ queuing, Graphics Processing Unit (GPU) Optical Character Recognition (OCR) worker, thermal admission, internal callbacks, SSE refresh, and Dead-Letter Exchange (DLX) parking.
- [Notification actions](notification-actions.md) — Live SSE delivery, foreground no-auto-read rule, drawer/sheet UX, single read, observed `PATCH` mark-all-read/clear, and deep-link fallback for deleted targets.
- [Offline replay](offline-replay.md) — Android SQLCipher and Web encrypted IndexedDB vaults, offline mutation queues, temporary negative ID remapping, HTTP 409 conflict recovery, and commit-safe cursor catch-up.
- [Deployment and restore](deployment-and-restore.md) — Git push to GitHub Actions self-hosted BuildKit, local registry promotion Pull Request (PR), Argo CD sync, Argo Rollouts Istio canary and blue-green promotion, and PostgreSQL backup with automated rootless Podman restore verification.
- [Live sync validation](live-sync-validation.md) — Reproducible loopback Chromium timing run, command regression suite, and unverified installed Android and two-replica checklists.
