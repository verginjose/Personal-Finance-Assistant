[Understand Varavu](../README.md) / [End-to-end flows](README.md) / [Previous · Flows overview](README.md) / [Next · Login and refresh](login-and-refresh.md)

# Which routes, workers, and scheduled jobs exist in Varavu?

Varavu exposes **90 public Hypertext Transfer Protocol (HTTP) routes** through the Traefik edge router, **14 internal or management routes** inside the cluster, **5 in-process asynchronous workers**, **3 Kubernetes CronJobs**, **8 GitHub Actions workflows**, and **3 host systemd timers** (plus 2 always-on host daemons). This index is derived directly from the Rust routers, FastAPI entry point, [routes.yaml](../../../edge-router/routes.yaml), [routes.txt](../../../k8s/cluster-test/routes.txt), [offline-capability-matrix.md](../../offline-capability-matrix.md), and cluster/host manifests.

Use this page as a lookup table before modifying an Application Programming Interface (API) contract, adding a background task, or tracing a mysterious 401, 404, 409, or 503 response.

```mermaid
flowchart TB
  Client["Client (/api/*)"] --> Nginx["frontend/nginx.conf"]
  Nginx --> Edge["edge-router/routes.yaml"]
  Edge --> FAuth["ForwardAuth -> auth-service /internal/verify"]
  Edge --> AuthSvc["auth-service:8082 (12 public routes)"]
  Edge --> CmdSvc["command-service:8081 (37 public + 4 internal)"]
  Edge --> QrySvc["query-service:8084 (41 public routes)"]
  CmdSvc --> Jobs["jobs.rs (4 Tokio loops)"]
  CmdSvc --> MQ["RabbitMQ ocr-jobs -> ocr-service:8000"]
  Ops["GitHub Actions + K8s CronJobs + Host Timers"] -. "CI, probes, GC, backups" .-> Edge
```

Frontend Nginx strips nothing and forwards `/api/` to `edge-router:8080`. Traefik runs `sanitize` (clearing spoofed `X-User-Id`, `X-Session-Id`, `X-PFA-Local-Test`, `CF-Connecting-IP`) and `authenticate` (ForwardAuth to `auth-service:8082/internal/verify`), then strips `/api` for `command`/`query` and `/api/command` for `notifications` (`priority: 200`), while keeping full `/api/...` paths for `auth` and `storage`.

## Route inventory mismatches and orphaned routes

Cross-checking [routes.txt](../../../k8s/cluster-test/routes.txt), [offline-capability-matrix.md](../../offline-capability-matrix.md), [coverage.md](../../../k8s/cluster-test/coverage.md), [api.js](../../../frontend/js/utils/api.js), and the backend routers surfaces these concrete discrepancies:

| Finding | Affected routes / files | Exact status |
|---|---|---|
| Health routes excluded from offline matrix | `GET /api/auth/health`, `GET /api/bill/health`, `GET /api/query/health`, `GET /api/query/analytics/health` | Intentional: `routes.txt` has 90 routes; `offline-capability-matrix.md` tracks 86 business routes and [check-offline-capabilities.py](../../../scripts/check-offline-capabilities.py) skips `*/health`. |
| Coverage snapshot behind router inventory | `GET /api/command/notifications/changes`, `GET /api/query/dashboard`, `GET /api/query/groups/:id/expenses/:id` | Present in `routes.txt` (90) and live routers, absent from the 23 December 2026 [coverage.md](../../../k8s/cluster-test/coverage.md) table (87). |
| Matrix status stale for observed notification PATCH | `PATCH /api/command/notifications` | Matrix marks `Client pending`, but [notifications-center.js](../../../frontend/js/utils/notifications-center.js), [api.js](../../../frontend/js/utils/api.js), and [notification-reads.js](../../../frontend/js/utils/offline/notification-reads.js) already call and queue it offline. |
| Web snapshot regex omits `/query/dashboard` | `GET /api/query/dashboard` | Matrix lists `Encrypted snapshot` for Web, but `WEB_CACHED_READ` in [api.js](../../../frontend/js/utils/api.js) does not match `/query/dashboard`; [dashboard.js](../../../frontend/js/views/dashboard.js) falls back to individual cached endpoints instead. |
| Orphaned internal storage callback | `GET /internal/storage-access` on `command-service` | Registered in [storage/mod.rs](../../../command-service/rust/storage/mod.rs); no caller remains after storage was consolidated into `command-service` (direct downloads call `can_read_receipt` in-process). |
| Orphaned internal OCR analysis endpoint | `POST /analyze` on `ocr-service` | Registered in [main.py](../../../ocr-service/app/main.py); `query-service` now computes insights deterministically in [insights.rs](../../../query-service/rust/planning/insights.rs) and never calls `ocr-service`. |
| Public routes with no direct web UI caller | `GET /api/auth/users/:id`, `POST /api/auth/users/bulk`, `GET /api/query/recurring`, `GET /api/query/analytics/transaction-entries`, `GET /api/query/analytics/transactions/by-type`, `GET /api/query/analytics/transactions/income-by-category`, `POST /api/command/delete/bulk`, `POST /api/command/groups/:id/settle` | Active in routers and tested by `cluster-test`, retained for Spring/client compatibility or legacy flows (`split.js` uses `settle-plan`, `subscriptions.js` uses `/query/subscriptions`). |
| Internal-only / offline-engine-only callers | `PATCH /api/command/entries/:id/amount` (Android queue), `POST /api/command/planning/replay` (offline planning worker), `GET /api/query/ledger/snapshot` (offline bootstrap), `GET /api/query/analytics/budgets/trends` and `comprehensive` (prefetched by `offline-download.js`) | Not invoked directly from standard online view forms, but active in offline sync/prefetch paths. |

## Public HTTP routes: auth-service (`:8082`)

Traefik routes `PathPrefix('/api/auth/')` with `auth-breaker` (`NetworkErrorRatio() > 0.9 -> 503`). ForwardAuth skips Bearer token verification for `/api/auth/*` and enforces per-IP rate limits (plus global thermal limit in `home_safe` mode, except `/api/auth/logout`).

| Method & Path | Guide | Auth rule | Handler | Storage & side effects | Response / Failures |
|---|---|---|---|---|---|
| `GET /api/auth/health` | [Route index](route-and-job-index.md) | Public (IP rate-limited) | Inline in [auth/mod.rs](../../../auth-service/rust/auth/mod.rs) | None | `200 {"status":"UP","service":"auth-service"}` |
| `POST /api/auth/register` | [Login & refresh](login-and-refresh.md) | Public (strict IP limit) | `accounts::register` ([accounts.rs](../../../auth-service/rust/auth/accounts.rs)) | BCrypt hash; `INSERT auth.users` | `201` user summary; `400` validation or duplicate |
| `POST /api/auth/login` | [Login & refresh](login-and-refresh.md) | Public (IP limit + `login_fail:<email>`) | `sessions::login` ([sessions.rs](../../../auth-service/rust/auth/sessions.rs)) | `SELECT ... FOR SHARE auth.users`; BCrypt verify; writes Redis `refresh_token:*`, `session_refresh:*`, `user_tokens:*` | `200` JSON + `Set-Cookie: pfa_refresh` (`HttpOnly; SameSite=Strict`); `401` bad creds; `429` locked/throttled |
| `POST /api/auth/refresh` | [Login & refresh](login-and-refresh.md) | `pfa_refresh` cookie or body `refreshToken` | `sessions::refresh` ([sessions.rs](../../../auth-service/rust/auth/sessions.rs)) | Lua `ROTATE_REFRESH` atomic rotation + 60s `refresh_grace:*` + `refresh_lineage:*` | `200` new JWT + rotated cookie; `401` revoked/missing/expired; `429` home-safe cap |
| `POST /api/auth/logout` | [Logout & password](logout-and-password-change.md) | Bearer JWT (`identity`) + optional cookie | `sessions::logout` ([sessions.rs](../../../auth-service/rust/auth/sessions.rs)) | Lua `LOGOUT_SESSION` (`revoked_session:<sid>`, `token_blacklist:<jwt>`, delete refresh); Redis `PUBLISH pfa:live:control` | `200` + clear cookie (`Max-Age=0`); `401`/`403` |
| `GET /api/auth/me` | [Login & refresh](login-and-refresh.md) | Bearer JWT (`identity`) | `accounts::me` ([accounts.rs](../../../auth-service/rust/auth/accounts.rs)) | `SELECT auth.users` | `200` profile JSON; `401` invalid token |
| `PUT /api/auth/profile` | [Account switching](account-switching.md) | Bearer JWT (`identity`) | `accounts::profile` ([accounts.rs](../../../auth-service/rust/auth/accounts.rs)) | `UPDATE auth.users`; if `defaultCurrency` changes, Redis `INCR finance:gen:user:<id>` | `200`; `400` bad username/URL/taken |
| `POST /api/auth/change-password` | [Logout & password](logout-and-password-change.md) | Bearer JWT (`identity`) | `accounts::change_password` ([accounts.rs](../../../auth-service/rust/auth/accounts.rs)) | `SELECT ... FOR UPDATE auth.users`; BCrypt check + update; Redis deletes all `user_tokens:*` & `INCR session_version:<id>`; `PUBLISH pfa:live:control` (`allSessions:true`) | `200` + clear cookie; `400` wrong current/weak password; `500` rolls back DB on Redis error |
| `POST /api/auth/stream-ticket` | [Notification actions](notification-actions.md) | Bearer JWT (`identity`) | `sessions::ticket` ([sessions.rs](../../../auth-service/rust/auth/sessions.rs)) | Mints 120s JWT with `purpose="stream"`, preserving `sv` and `sid` | `200 {"ticket":...}`; `401` |
| `GET /api/auth/users/search` | [Group invitations](group-invitations.md) | Bearer JWT (`identity`) | `directory::search` ([directory.rs](../../../auth-service/rust/auth/directory.rs)) | Prefix search on `auth.users` (`enabled`, 2–30 chars); masks others' emails | `200` JSON array (empty if `<2` chars) |
| `GET /api/auth/users/:id` | [Route index](route-and-job-index.md) | Bearer JWT (`identity`; self-only) | `directory::get_user` ([directory.rs](../../../auth-service/rust/auth/directory.rs)) | `SELECT auth.users WHERE id=$1` only when `id == caller` | `200` user; `404` for any other user ID |
| `POST /api/auth/users/bulk` | [Route index](route-and-job-index.md) | Bearer JWT (`identity`; self-only) | `directory::bulk` ([directory.rs](../../../auth-service/rust/auth/directory.rs)) | Returns `[caller]` if caller UUID is in list (max 1,000 IDs), else `[]` | `200` array; `400` >1,000 IDs |

## Public HTTP routes: command-service (`:8081`)

All non-health routes require ForwardAuth Bearer JWT (or `?ticket=` on `/stream`). Traefik injects `X-User-Id` and `X-Session-Id`. Command handlers verify user match, run PostgreSQL primary transactions, record `finance.change_events`, enqueue `finance.outbox_events` (where applicable), bump Redis `finance:gen:*` / `finance:wal:*`, and publish live signals on `pfa:live:events`.

### Personal ledger writes

| Method & Path | Guide | Auth / key rule | Handler | Tables & side effects | Response / Failures |
|---|---|---|---|---|---|
| `POST /api/command/create` | [Personal entry lifecycle](personal-entry-lifecycle.md) | `body.userId == X-User-Id`; optional `X-Idempotency-Key` | `routes::create` -> `entries::create` ([operations.rs](../../../command-service/rust/entries/operations.rs)) | `finance.idempotency_records`, `finance.transaction_entries`, `finance.outbox_events` (`CREATE`), `finance.change_events`; subscription reconcile; Redis WAL/gen evict; SSE change | `201` entry; `400`/`403`/`409` |
| `POST /api/command/create/bulk` | [Personal entry lifecycle](personal-entry-lifecycle.md) | Every item `userId == X-User-Id`; online key | `routes::create_bulk` -> `entries::create_bulk` | Atomic multi-row insert + 1 outbox + bulk change event + subscription reconcile | `201` array (`200 []` if empty); `400`/`403`/`409` |
| `PUT /api/command/update` | [Personal entry lifecycle](personal-entry-lifecycle.md) | `body.userId == X-User-Id`; optional `X-Idempotency-Key` + `X-Entry-Version` | `routes::update` -> `entries::update` | Locks row `FOR UPDATE`; checks version, personal-only, no recoveries; adjusts `transaction_goal_allocations` & `savings_goals`; outbox `UPDATE`; change event | `200` entry; `400`/`403`/`404`/`409`/`422` |
| `PATCH /api/command/entries/:id/amount` | [Personal entry lifecycle](personal-entry-lifecycle.md) | `?userId == X-User-Id`; offline key requires `X-Entry-Version` | `routes::patch_amount` -> `entries::patch_amount` | Locks row; validates recovery cap; adjusts goal allocation; outbox `PATCH`; change event | `200` entry; `400`/`404`/`409` |
| `DELETE /api/command/delete/:id` | [Personal entry lifecycle](personal-entry-lifecycle.md) | `?userId == X-User-Id`; optional offline key + version | `routes::delete_entry` -> `entries::delete` | Soft-deletes (`deleted_at=now()`); reverts goal allocation; outbox `DELETE`; change event | `200` message; `400`/`403`/`404`/`409` |
| `POST /api/command/delete/bulk` | [Personal entry lifecycle](personal-entry-lifecycle.md) | `?userId == X-User-Id`; online key | `routes::bulk_delete` -> `entries::delete_bulk` | Locks IDs ordered `FOR UPDATE`, deletes in request order (so recoveries can precede originals) | `200 {"count":N}`; `400`/`403`/`404`/`409` |

### Groups, invitations, shared expenses, and settlements

| Method & Path | Guide | Auth / role rule | Handler | Tables & side effects | Response / Failures |
|---|---|---|---|---|---|
| `POST /api/command/groups` | [Group invitations](group-invitations.md) | `body.createdBy == X-User-Id` | `lifecycle::create_group` ([lifecycle.rs](../../../command-service/rust/groups/lifecycle.rs)) | `groups.expense_groups`, `groups.group_members` (`ADMIN`), `activity.group_activities`, `GROUP_CACHE` outbox, change event | `201` group; `400`/`403` |
| `POST /api/command/groups/friends` | [Group invitations](group-invitations.md) | Bearer JWT; `peer != self` | `friends::add_friend` ([friends.rs](../../../command-service/rust/groups/friends.rs)) | Sorted `friend_pair` unique index; creates 2-member direct group (`ACCEPTED` + `PENDING`); `friend-invite` notice | `201` created or `200` existing; `400` |
| `PUT /api/command/groups/:id` | [Membership removal](membership-removal.md) | Accepted `ADMIN` | `lifecycle::update_group` | Updates name/description/currency (blocks currency change if expenses exist -> `409`); activity + `GROUP_CACHE` | `200` group; `400`/`403`/`404`/`409` |
| `DELETE /api/command/groups/:id` | [Membership removal](membership-removal.md) | Accepted `ADMIN`; all balances zero | `lifecycle::delete_group` | Sets `is_deleted=true`; `access-revoked` change event to all members; `GROUP_CACHE` | `204`; `400` unsettled; `403`/`404` |
| `PUT /api/command/groups/:id/archive` | [Membership removal](membership-removal.md) | Accepted member | `lifecycle::archive_group` | Updates caller's `groups.group_members.is_archived`; `archived` change event | `204`; `403`/`404` |
| `POST /api/command/groups/:id/members` | [Group invitations](group-invitations.md) | Accepted `ADMIN` | `invitations::add_member` ([invitations.rs](../../../command-service/rust/groups/invitations.rs)) | Inserts `PENDING` member; logs activity; sends `group-invite` notice; `GROUP_CACHE` | `201` member; `400` duplicate; `403`/`404` |
| `POST /api/command/groups/:id/members/:id/accept` | [Group invitations](group-invitations.md) | Self (`member_user_id == X-User-Id`) | `invitations::accept_invitation` | Sets `status='ACCEPTED'`; logs join; if friend group, sends `friend-invite-accepted` notice | `200`; `403`/`404` |
| `POST /api/command/groups/:id/members/:id/reject` | [Group invitations](group-invitations.md) | Self (`member_user_id == X-User-Id`); must be `PENDING` | `invitations::reject_invitation` | Deletes member row; if friend group, marks group `is_deleted=true`; `invite-rejected` change | `200`; `400` already accepted; `403`/`404` |
| `DELETE /api/command/groups/:id/members/:id` | [Membership removal](membership-removal.md) | Self (leave) or `ADMIN` (remove); not friend group | `members::remove_or_leave` ([members.rs](../../../command-service/rust/groups/members.rs)) | Blocks sole admin; optional `?settle=true` auto-settles with admin; checks zero balance; deletes member; sends `access-revoked` + `group-removed` / `group-invite-cancelled` | `200`; `400` sole admin or non-zero balance; `403`/`404` |
| `PUT /api/command/groups/:id/members/:id/admin` | [Membership removal](membership-removal.md) | Accepted `ADMIN`; cannot demote last admin | `members::set_admin` | Toggles `role` (`ADMIN`/`MEMBER`); logs `ADMIN_CHANGED`; sends `group-admin-changed` notice | `200`; `400`/`403`/`404` |
| `POST /api/command/groups/:id/expenses` | [Split & settlement](split-expense-and-settlement.md) | Accepted member; payer accepted; optional idempotency key | `expenses::add_expense` ([expenses.rs](../../../command-service/rust/groups/expenses.rs)) | Inserts `groups.shared_expenses` + `groups.expense_splits`; enqueues `FANOUT` outbox; logs activity; `expense-added` notices + change events | `201` expense; `400`/`403`/`409` |
| `PUT /api/command/groups/:id/expenses/:id` | [Split & settlement](split-expense-and-settlement.md) | Admin, payer, or creator; optional `X-Expense-Revision` + idempotency key | `expenses::update_expense` | Locks group & expense; checks revision (`409`); replaces splits; syncs personal projections; bumps revision; `GROUP_CACHE`; `expense-updated` notices | `200` expense; `400`/`403`/`404`/`409` |
| `DELETE /api/command/groups/:id/expenses/:id` | [Split & settlement](split-expense-and-settlement.md) | Admin, payer, or creator; optional `X-Expense-Revision` + idempotency key | `expenses::delete_expense` | Blocks if settled splits exist; releases Splitwise dedupe row; deletes linked personal entries, splits, expense; `expense-deleted` notices | `200`; `400`/`403`/`404`/`409` |
| `POST /api/command/groups/:id/settle` | [Split & settlement](split-expense-and-settlement.md) | Counterparty (`from` or `to`); requires `X-Idempotency-Key` | `settlements::settle_debt` ([settlements.rs](../../../command-service/rust/groups/settlements.rs)) | Legacy direct settlement using `minimize_debts`; inserts `SETTLEMENT` shared expense + `FANOUT` + `debt-settled` notice | `200`; `400`/`403`/`409` |
| `POST /api/command/groups/:id/settle-plan` | [Split & settlement](split-expense-and-settlement.md) | Counterparty; single payment; requires `X-Idempotency-Key` | `settlements::settle_plan` | Verifies exact `(from, to, amount, currency)` still matches `minimize_debts` (`409` if stale); inserts `SETTLEMENT` expense | `200 {"settlementIds":[id]}`; `400`/`403`/`409` |
| `POST /api/command/groups/:id/splitwise/preview` | [Split & settlement](split-expense-and-settlement.md) | Accepted `ADMIN` | `splitwise::preview` ([splitwise.rs](../../../command-service/rust/groups/splitwise.rs)) | Parses Splitwise CSV (<=512 KiB, <=1,000 rows), computes SHA-256 row fingerprints, compares `groups.splitwise_imported_rows` | `200` preview counts & totals; `400`/`403` |
| `POST /api/command/groups/:id/splitwise/import` | [Split & settlement](split-expense-and-settlement.md) | Accepted `ADMIN`; `X-Idempotency-Key` | `splitwise::import` | Atomic batch import skipping already-fingerprinted rows; inserts expenses/settlements + `FANOUT` outbox | `200` imported/skipped counts; `400`/`403`/`409` |

### Planning writes (goals, budgets, subscriptions)

| Method & Path | Guide | Auth / key rule | Handler | Tables & side effects | Response / Failures |
|---|---|---|---|---|---|
| `POST /api/command/planning/replay` | [Offline replay](offline-replay.md) | Bearer JWT; requires `X-Idempotency-Key: varavu-planning:<uuid>` | `planning::replay` ([planning/mod.rs](../../../command-service/rust/planning/mod.rs)) | Dispatches `create_goal`, `contribute`, or `create_budget` with atomic idempotency journal | `201` or `200`; `400`/`403`/`409` |
| `POST /api/command/goals` | [Budgets & goals](budgets-goals-and-analytics.md) | `body.userId == X-User-Id`; optional planning key | `goals::create_goal` ([goals.rs](../../../command-service/rust/planning/goals.rs)) | `INSERT finance.savings_goals`; `goal:create` change; evicts user cache | `201` goal; `400`/`403`/`409` |
| `PATCH /api/command/goals/:id/contribute` | [Budgets & goals](budgets-goals-and-analytics.md) | `?userId == X-User-Id`; optional planning key | `goals::contribute` | Locks goal; inserts `GOAL` expense + `transaction_goal_allocations`; increments `saved_amount` & sets `completed_at`; emits `goal:update` & `transaction:create` | `200` goal; `400`/`403`/`404`/`409` |
| `DELETE /api/command/goals/:id` | [Budgets & goals](budgets-goals-and-analytics.md) | `?userId == X-User-Id` | `goals::delete_goal` | Soft-deactivates (`active=false`); `goal:delete` change | `200`; `403`/`404` |
| `POST /api/command/budgets` | [Budgets & goals](budgets-goals-and-analytics.md) | `body.userId == X-User-Id`; optional planning key | `budgets::create_budget` ([budgets.rs](../../../command-service/rust/planning/budgets.rs)) | Advisory lock per user; rejects duplicate active identity (`409`); inserts `finance.category_budgets`; computes spent | `201` budget; `400`/`403`/`409` |
| `DELETE /api/command/budgets/:id` | [Budgets & goals](budgets-goals-and-analytics.md) | `?userId == X-User-Id` | `budgets::delete_budget` | Sets `active=false`; `budget:delete` change | `200`; `403`/`404` |
| `PUT /api/command/subscriptions/:id` | [Recurring expenses](recurring-expenses.md) | `?userId == X-User-Id` | `subscriptions::update_subscription` ([subscriptions.rs](../../../command-service/rust/planning/subscriptions.rs)) | Updates `finance.subscriptions`, locks edited fields (`name_locked`, `amount_locked`, `period_locked`), recalculates `next_charge_date` | `200` subscription; `400`/`403`/`404` |
| `DELETE /api/command/subscriptions/:id/deactivate` | [Recurring expenses](recurring-expenses.md) | `?userId == X-User-Id` | `subscriptions::deactivate_subscription` | Sets `active=false` on `finance.subscriptions` (keeps ledger entry); `subscription:delete` change | `200`; `403`/`404` |

### Notifications, live sync, and storage/OCR uploads

| Method & Path | Guide | Auth / key rule | Handler | Tables & side effects | Response / Failures |
|---|---|---|---|---|---|
| `GET /api/command/notifications` | [Notification actions](notification-actions.md) | Bearer JWT (`X-User-Id`) | `inbox::inbox` ([inbox.rs](../../../command-service/rust/notifications/inbox.rs)) | Reads `finance.notifications` with `excludeEvents` and `filter=unread`; returns `observedMutationProtocol: 1` | `200` paged inbox + unread counts |
| `GET /api/command/notifications/stream` | [Notification actions](notification-actions.md) | `?ticket=` (120s stream JWT) or Bearer JWT | `inbox::stream_notifications` | Subscribes to `Events` hub before optional `?cursor=` replay; emits `ping`, `change`, `notification`, `resync-required` | `200 text/event-stream`; `400`/`401` |
| `GET /api/command/notifications/changes` | [Offline replay](offline-replay.md) | Bearer JWT (`X-User-Id`) | `inbox::list_changes` | Commit-safe `finance.change_events` replay (`limit` 1–200) | `200` `{events,nextCursor,hasMore,resyncRequired}` |
| `POST /api/command/notifications/:id/read` | [Notification actions](notification-actions.md) | Bearer JWT (`X-User-Id`) | `inbox::mark_read` | Sets `read_at=now()` where `read_at IS NULL`; emits `notification-inbox:read` change | `200` |
| `POST /api/command/notifications/read-all` | [Notification actions](notification-actions.md) | Bearer JWT (`X-User-Id`) | `inbox::mark_all_read` | Unscoped `UPDATE finance.notifications SET read_at=now()`; emits `read-all` change | `200` |
| `DELETE /api/command/notifications` | [Notification actions](notification-actions.md) | Bearer JWT (`X-User-Id`) | `inbox::clear_all` | Unscoped `DELETE FROM finance.notifications WHERE user_id=$1`; emits `clear` change | `200 {"removed":N}` |
| `PATCH /api/command/notifications` | [Notification actions](notification-actions.md) | Bearer JWT; requires `X-Idempotency-Key: varavu-notifications:*` | `inbox::mutate_observed` | Owner-scoped `read` or `clear` on 1–100 deduplicated IDs with atomic `idempotency_records` (`notification.observed`) | `200 {"affected":N}`; `400`/`409` |
| `POST /api/receipt/upload/:id` | [Personal entry lifecycle](personal-entry-lifecycle.md) | Path `:id == X-User-Id` | `storage::upload` ([upload.rs](../../../command-service/rust/storage/upload.rs)) | Magic-byte check, <=12 MiB, image re-encode/normalize, MinIO `PUT` to `receipts` bucket | `200 {"url":...}`; `400`/`403`/`413`/`415`/`429` |
| `POST /api/profile/upload` | [Account switching](account-switching.md) | Bearer JWT (`X-User-Id`) | `storage::upload` | Image-only normalize to PNG, MinIO `PUT` to `profiles` bucket | `200 {"url":...}`; `400`/`413`/`415`/`429` |
| `POST /api/bill/process/:id` | [Receipt OCR pipeline](receipt-ocr-pipeline.md) | Path `:id == X-User-Id` | `storage::upload` | Image/PDF/CSV to MinIO `receipts`; publisher-confirmed RabbitMQ publish to `finance-events` (`ocr.job`); deletes object on broker Nack | `202` `{receiptId,url}`; `413`/`415`/`429`/`503` |
| `POST /api/bill/batch-process/:id` | [Receipt OCR pipeline](receipt-ocr-pipeline.md) | Path `:id == X-User-Id` | `storage::upload` | Same as single with `isBatch:"true"` and `<uid>-batch-<uuid>/` prefix | `202` `{receiptId,url}`; `413`/`415`/`429`/`503` |
| `GET /api/storage/:object` | [Receipt OCR pipeline](receipt-ocr-pipeline.md) | `profiles/*` public; `receipts/*` requires owner or accepted group member | `storage::download` ([download.rs](../../../command-service/rust/storage/download.rs)) | Streams object from MinIO with `nosniff`, `sandbox` CSP, `private, max-age=300` | `200` stream; `400`/`404` |
| `GET /api/bill/health` | [Route index](route-and-job-index.md) | Public (bypasses JWT in ForwardAuth) | Inline in [storage/mod.rs](../../../command-service/rust/storage/mod.rs) | None | `200 {"status":"UP"}` |

## Public HTTP routes: query-service (`:8084`)

All `/api/query/*` GET requests except health endpoints require ForwardAuth Bearer JWT. `query-service` runs `replica::fallback_required` against `finance:wal:user:<id>` (and `finance:wal:group:<g>` for group paths), waiting up to 30 ms for the replica before routing to PostgreSQL primary; `?consistency=primary` and `/query/ledger/snapshot` always use primary. Cached aggregates use generation-tagged Redis keys (`finance:read:v1:...`).

| Method & Path | Guide | Query params & caching | Handler | Backing tables |
|---|---|---|---|---|
| `GET /api/query/health` | [Route index](route-and-job-index.md) | Public | `routes::handle` ([query-service/rust/routes.rs](../../../query-service/rust/routes.rs)) | None |
| `GET /api/query/analytics/health` | [Route index](route-and-job-index.md) | Public | `routes::handle` | None |
| `GET /api/query/dashboard` | [Dashboard load](dashboard-load.md) | `?userId` required; joins cached summary/category/prev + live recent & subscriptions | `dashboard::dashboard` ([dashboard.rs](../../../query-service/rust/dashboard.rs)) | `transaction_entries`, `subscriptions`, `auth.users` |
| `GET /api/query/entries` | [Ledger list & search](ledger-list-and-search.md) | `?userId` required; paged (`page`,`size`, filters, dates, `reportable`) | `ledger::entries` ([entries.rs](../../../query-service/rust/ledger/entries.rs)) | `transaction_entries`, `groups.*` |
| `GET /api/query/entries/:id` | [Ledger list & search](ledger-list-and-search.md) | `?userId` required; single entry (`404` if missing/deleted) | `ledger::entries` | `transaction_entries` |
| `GET /api/query/entries/export` | [Ledger list & search](ledger-list-and-search.md) | `?userId` required; streams `text/csv` attachment | `ledger::export` ([export.rs](../../../query-service/rust/ledger/export.rs)) | `transaction_entries` |
| `GET /api/query/search` | [Ledger list & search](ledger-list-and-search.md) | `?userId`, `?q` required; `ILIKE` trigram search | `ledger::entries` | `transaction_entries` |
| `GET /api/query/summary` | [Dashboard load](dashboard-load.md) | `?userId` required; Redis cached (3600s) | `ledger::summary` ([reporting.rs](../../../query-service/rust/ledger/reporting.rs)) | `transaction_entries`, `auth.users` |
| `GET /api/query/recurring` | [Recurring expenses](recurring-expenses.md) | `?userId` required; unpaged recurring rows (legacy/API) | `ledger::entries(..., recurring=true)` | `transaction_entries` |
| `GET /api/query/ledger/snapshot` | [Offline replay](offline-replay.md) | `?userId` required; primary `REPEATABLE READ`, 200-row pages, MVCC token (`409` on drift) | `ledger::snapshot` ([snapshot.rs](../../../query-service/rust/ledger/snapshot.rs)) | `transaction_entries`, `groups.*` |
| `GET /api/query/goals` | [Budgets & goals](budgets-goals-and-analytics.md) | `?userId` required | `planning::goals` ([planning/mod.rs](../../../query-service/rust/planning/mod.rs)) | `finance.savings_goals` |
| `GET /api/query/goals/:id/transactions` | [Budgets & goals](budgets-goals-and-analytics.md) | `?userId` required; owner check (`403`) | `planning::handle` -> `ledger::entries` | `savings_goals`, `transaction_goal_allocations`, `transaction_entries` |
| `GET /api/query/budgets` | [Budgets & goals](budgets-goals-and-analytics.md) | `?userId` required; computes live utilization | `planning::budgets` | `category_budgets`, `transaction_entries` |
| `GET /api/query/subscriptions` | [Recurring expenses](recurring-expenses.md) | `?userId` required; `?tzOffsetMinutes` | `planning::subscriptions` | `finance.subscriptions` |
| `GET /api/query/analytics/category-pie-chart` | [Budgets & goals](budgets-goals-and-analytics.md) | Header user; Redis cached (3600s) | `analytics::category` ([analytics.rs](../../../query-service/rust/analytics.rs)) | `transaction_entries` |
| `GET /api/query/analytics/timeline-chart` | [Budgets & goals](budgets-goals-and-analytics.md) | Header user; validates `timeZone` vs `pg_timezone_names`; Redis cached (3600s) | `analytics::timeline` | `transaction_entries` |
| `GET /api/query/analytics/comprehensive` | [Budgets & goals](budgets-goals-and-analytics.md) | Header user; joins summary + charts + 10 recent; Redis cached (3600s) | `analytics::comprehensive` | `transaction_entries` |
| `GET /api/query/analytics/transaction-entries` | [Route index](route-and-job-index.md) | `?userId` required; legacy Spring page shape (includes soft-deleted) | `ledger::analytics_entries` | `transaction_entries` |
| `GET /api/query/analytics/transactions/by-type` | [Route index](route-and-job-index.md) | `?userId`, `transactionType`, `startDate`, `endDate` required | `ledger::analytics_entries` | `transaction_entries` |
| `GET /api/query/analytics/transactions/income-by-category` | [Route index](route-and-job-index.md) | `?userId`, `categoryName`, `startDate`, `endDate` required | `ledger::analytics_entries` | `transaction_entries` |
| `GET /api/query/analytics/budgets/trends` | [Budgets & goals](budgets-goals-and-analytics.md) | `?userId` required; Redis cached (300s) | `planning::trends` | `category_budgets`, `transaction_entries` |
| `GET /api/query/analytics/ai-insights` | [Budgets & goals](budgets-goals-and-analytics.md) | `?userId` required; `?refresh=true` bypasses Redis (300s) | `planning::insights` ([insights.rs](../../../query-service/rust/planning/insights.rs)) | `transaction_entries`, `category_budgets`, `savings_goals` |
| `GET /api/query/analytics/goals/:id/forecast` | [Budgets & goals](budgets-goals-and-analytics.md) | `?userId` required; Redis cached (300s) | `planning::forecast` ([forecasts.rs](../../../query-service/rust/planning/forecasts.rs)) | `finance.savings_goals` |
| `GET /api/query/groups` | [Group invitations](group-invitations.md) | Header user; lists non-friend groups (accepted + pending) | `groups::handle` ([groups.rs](../../../query-service/rust/groups.rs)) | `groups.*` |
| `GET /api/query/groups/friends` | [Group invitations](group-invitations.md) | Header user; lists direct friend groups | `groups::handle` | `groups.*` |
| `GET /api/query/groups/members` | [Group invitations](group-invitations.md) | Header user; `?groupIds=` (1–50 IDs), checks accepted membership | `groups::handle` | `groups.group_members` |
| `GET /api/query/groups/shared-people` | [Split & settlement](split-expense-and-settlement.md) | Header user; aggregates simplified balances across accepted groups | `groups::handle` | `groups.*` |
| `GET /api/query/groups/:id` | [Group invitations](group-invitations.md) | Header user (accepted or pending); reads primary | `groups::handle` | `groups.expense_groups`, `group_members` |
| `GET /api/query/groups/:id/members` | [Group invitations](group-invitations.md) | Accepted member | `groups::handle` | `groups.group_members`, `auth.users` |
| `GET /api/query/groups/:id/balances` | [Split & settlement](split-expense-and-settlement.md) | Accepted member; Redis cached (`group:<id>`, 3600s); `409` on mixed currency | `groups::handle` | `groups.*` |
| `GET /api/query/groups/:id/expenses` | [Split & settlement](split-expense-and-settlement.md) | Accepted member; paged | `groups::handle` | `groups.shared_expenses`, `expense_splits` |
| `GET /api/query/groups/:id/expenses/:id` | [Split & settlement](split-expense-and-settlement.md) | Accepted member; single shared expense + splits (`404` if missing) | `groups::handle` | `groups.shared_expenses`, `expense_splits` |
| `GET /api/query/groups/:id/activity` | [Split & settlement](split-expense-and-settlement.md) | Accepted member; paged | `groups::handle` | `activity.group_activities` |
| `GET /api/query/groups/:id/spending` | [Split & settlement](split-expense-and-settlement.md) | Accepted member; monthly non-settlement totals | `groups::handle` | `groups.shared_expenses` |

## Internal and management routes

These routes are unreachable from the internet; Kubernetes NetworkPolicies and Istio AuthorizationPolicies restrict callers to cluster peers.

| Service | Method & Path | Caller / Auth | Purpose |
|---|---|---|---|
| `auth-service:8082` | `GET /internal/verify` | Traefik ForwardAuth (NetworkPolicy) | Validates JWT/stream ticket, Redis blacklist/revocation/`session_version`, rate limits, thermal hold, alert-test 5xx injection; returns `X-User-Id` & `X-Session-Id`. |
| `command-service:8081` | `GET /internal/ocr-admission` | `ocr-service` (`X-Internal-Token`) | Returns `204` if Redis `pfa:home-safe:thermal == "normal"`, else `503`. |
| `command-service:8081` | `POST /internal/ocr-complete` | `ocr-service` (`X-Internal-Token`) | Persists OCR notification, publishes SSE notice and `receipt:ocr-completed` / `ocr-failed` change. |
| `command-service:8081` | `POST /internal/batch-ocr-complete` | `ocr-service` (`X-Internal-Token`) | Same as above for batch statement imports (`type="batch-ocr-completed"`). |
| `command-service:8081` | `GET /internal/storage-access` | Legacy/orphaned (`X-User-Id`) | Returns `204` or `404` via `can_read_receipt`; no active caller. |
| `ocr-service:8000` | `GET /health`, `GET /ready`, `GET /metrics` | kubelet & Prometheus | Liveness, RabbitMQ consumer readiness (`503` if disconnected), Prometheus text metrics. |
| `ocr-service:8000` | `POST /ocr` | Ops/debug (`X-Internal-Token`) | Direct synchronous PaddleOCR (`503` when `PFA_HOME_SAFE=true`). |
| `ocr-service:8000` | `POST /analyze` | Orphaned (`X-Internal-Token`) | Legacy Python transaction history analyzer; unused by `query-service`. |
| `auth` / `command` / `query` | `GET /actuator/health`, `/readiness`, `/liveness`, `/prometheus` | kubelet & Prometheus | Probes and metrics on management listeners (and main listener for `command`/`query`). |

## In-process background workers and consumers

| Worker | Trigger / Cadence | Location | Storage & side effects | Failure behavior |
|---|---|---|---|---|
| `recurring` | Hourly (`Duration::from_secs(3600)`) | [command-service/rust/jobs.rs](../../../command-service/rust/jobs.rs) | Locks due `finance.transaction_entries` (`FOR UPDATE`), inserts up to 32 missed occurrences per pass (`ON CONFLICT DO NOTHING`), creates `outbox_events`, `notifications`, `change_events`, advances `next_run_date` | Failed row logged and retried next hour; backlogged (>32) increments `recurring.backlogged_sources` |
| `outbox` | `LISTEN pfa_outbox` + 5s reconciliation poll | [command-service/rust/jobs.rs](../../../command-service/rust/jobs.rs) | Claims 16 rows (`FOR UPDATE SKIP LOCKED`, 2m lease); runs `FANOUT` (personal projections) or `GROUP_CACHE`; publishes Redis WAL/gen tokens; prunes `PROCESSED` >30d every 60s | Exponential backoff with jitter (5s..900s), marks `FAILED` after 12 attempts |
| `maintenance` | Every 24 hours | [command-service/rust/jobs.rs](../../../command-service/rust/jobs.rs) | Deletes standard `idempotency_records` >24h; nulls expired offline/planning/group/notification responses (`expires_at <= now()`); deletes `notifications` >30d and `change_events` >24h | Logs warning, retries next day |
| `subscription_refresh` | On startup + every 24 hours | [command-service/rust/jobs.rs](../../../command-service/rust/jobs.rs) | Reconciles `finance.subscriptions` rows from recurring expense sources (`LIMIT 200` loop) | Logs warning per source ID |
| `spawn_pubsub_listener` | Continuous Redis Pub/Sub | [command-service/rust/notifications/events.rs](../../../command-service/rust/notifications/events.rs) | Subscribes to `pfa:live:events` and `pfa:live:control`; fans out SSE frames and closes revoked sessions | Exponential reconnect (500ms..15s); emits `resync-required` (`pubsub-recovered`) to all connected streams |
| `start_rabbitmq_consumer` | Continuous AMQP (`prefetch_count=1`) | [ocr-service/app/main.py](../../../ocr-service/app/main.py) | Consumes `ocr-jobs`, checks `/internal/ocr-admission` if `HOME_SAFE`, reads MinIO, runs PaddleOCR, retries callback 4x with backoff | Parks undeliverable/unparseable jobs to DLX `finance-events-dlx` -> `ocr-jobs-dead`; requeues only if parking fails |

## Kubernetes CronJobs, GitHub Actions workflows, and host timers

| Job / Workflow | Trigger / Schedule | Source file | Responsibility |
|---|---|---|---|
| `cluster-test` (K8s CronJob) | `0,30 * * * *` (`Asia/Kolkata`) | [k8s/apps/cluster-test.yaml](../../../k8s/apps/cluster-test.yaml) | Synthetic end-to-end check against `http://frontend` exercising routes from `routes.txt`. |
| `registry-gc` (K8s CronJob) | `17 * * * *` (hourly) | [k8s/ci/registry-gc-cron.yaml](../../../k8s/ci/registry-gc-cron.yaml) | Defers if `Runner.Worker` is active; trims to 2 tags/repo; toggles registry read-only to garbage-collect untagged blobs. |
| `buildkit-prune` (K8s CronJob) | `7,22,37,52 * * * *` (**`suspend: true`**) | [k8s/ci/buildkit-prune-cron.yaml](../../../k8s/ci/buildkit-prune-cron.yaml) | Suspended because `build.yml` prunes BuildKit before stopping the on-demand builder. |
| `build-and-deploy` | Push to `master`/`k8s/local-deployment` or manual dispatch | [.github/workflows/build.yml](../../../.github/workflows/build.yml) | Self-hosted runner detects changed services, starts BuildKit, builds/pushes to local registry, opens promotion PR and enables auto-merge. |
| `native-validation` | Pull requests touching Rust/OCR/K8s/matrix/observability | [.github/workflows/native-validation.yml](../../../.github/workflows/native-validation.yml) | Runs `fmt`, `cargo test`, `clippy`, Postgres 15 audit regressions, `check-offline-capabilities.py`, and manifest/schema tests. |
| `Public uptime` | Cron `*/5 * * * *` + manual | [.github/workflows/uptime.yml](../../../.github/workflows/uptime.yml) | Runs `k8s/host/website_probe.py --external` from GitHub-hosted Ubuntu. |
| `security-inventory` | Weekly Monday `03:35 UTC` + manual | [.github/workflows/security-scan.yml](../../../.github/workflows/security-scan.yml) | Trivy lockfile + pinned image vulnerability scans (SARIF upload) and CycloneDX SBOM artifact. |
| `Android build` | PR touching `mobile/` or `frontend/` | [.github/workflows/android-preview.yml](../../../.github/workflows/android-preview.yml) | Checks offline matrix, frontend tests, builds debug APK. |
| `Publish signed Android release` | Push to `master` touching `frontend/` or `mobile/` | [.github/workflows/android-release.yml](../../../.github/workflows/android-release.yml) | Builds, signs with release keystore in `android-release` environment, verifies cert digest, publishes GitHub Release. |
| `Publish and scan infrastructure candidate` | Manual dispatch / security branches | [.github/workflows/publish-infrastructure.yml](../../../.github/workflows/publish-infrastructure.yml) | Builds and scans custom infra images (`postgres`, `rabbitmq`, `grafana`, `buildkit`, `registry-*`, `runner`). |
| `registry-gc-tools-image` | PR touching `k8s/ci/registry-gc-tools/**` | [.github/workflows/registry-gc-tools-scan.yml](../../../.github/workflows/registry-gc-tools-scan.yml) | Builds, smoke-checks, and scans the `registry-gc` helper image. |
| `varavu-backup.timer` | `00:00` and `12:00` daily (`Persistent=true`) | [varavu-backup.timer](../../../k8s/host/varavu-backup.timer) | Runs [backup-postgres.sh](../../../k8s/host/backup-postgres.sh) (`flock`, `pg_dump`, completion marker check, atomic move). |
| `varavu-restore-check.timer` | Sundays `12:30` (`Persistent=true`) | [varavu-restore-check.timer](../../../k8s/host/varavu-restore-check.timer) | Runs [test-postgres-restore.sh](../../../k8s/host/test-postgres-restore.sh) in `--network none` rootless Podman. |
| `varavu-website-probe.timer` | Every 60s (`OnActiveSec=5s`) | [varavu-website-probe.timer](../../../k8s/host/varavu-website-probe.timer) | Runs `website_probe.py` writing metrics to `/run/varavu-laptop-metrics`. |
| `varavu-laptop-metrics.service` & `varavu-thermal-guard.service` | Always-on systemd daemons | [varavu-laptop-metrics.service](../../../k8s/host/varavu-laptop-metrics.service), [varavu-thermal-guard.service](../../../k8s/host/varavu-thermal-guard.service) | Exports host/backup metrics to Prometheus and updates Redis `pfa:home-safe:thermal` for admission control. |
