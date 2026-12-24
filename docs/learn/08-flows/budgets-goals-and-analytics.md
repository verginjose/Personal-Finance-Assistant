[Understand Varavu](../README.md) / [End-to-end flows](README.md) / [Previous · Membership removal](membership-removal.md) / [Next · Recurring expenses](recurring-expenses.md)

# How do savings goals, category budgets, charts, and insights stay in sync?

Money plans (`/goals`) and Spending breakdown (`/analytics`) build on the same reportable personal ledger: creating a goal contribution (`PATCH /command/goals/:id/contribute`) atomically inserts a `GOAL` expense, links it in `finance.transaction_goal_allocations`, and increments `finance.savings_goals.saved_amount`, while category budgets, forecasts, timeline charts, and deterministic Artificial Intelligence (AI) insights compute live against `finance.transaction_entries` behind generation-tagged Redis caches (`finance:read:v1:...`).

This walkthrough traces [goals.js](../../../frontend/js/views/goals.js), [analytics.js](../../../frontend/js/views/analytics.js), [command-service/rust/planning/](../../../command-service/rust/planning/mod.rs), and [query-service/rust/analytics.rs](../../../query-service/rust/analytics.rs).

```mermaid
sequenceDiagram
  participant UI as "Client (goals.js / analytics.js)"
  participant Cmd as "command-service (planning/*)"
  participant PG as "PostgreSQL Primary / Replica"
  participant Redis as "Redis (gen + wal + read cache)"
  participant Qry as "query-service (planning/* + analytics.rs)"
  UI->>Cmd: "PATCH /api/command/goals/9/contribute {amount, currency}"
  Cmd->>PG: "BEGIN + lock goal 9 + INSERT transaction_entries (GOAL)"
  Cmd->>PG: "INSERT transaction_goal_allocations + UPDATE savings_goals.saved_amount"
  Cmd->>PG: "INSERT change_events (goal:update, transaction:create) + COMMIT"
  Cmd->>Redis: "INCR finance:gen:user:id + SET finance:wal:user:id"
  Cmd-->>UI: "200 updated goal"
  UI->>Qry: "GET /api/query/analytics/goals/9/forecast?userId=uid"
  Qry->>Redis: "WAL guard + cache lookup (TTL 300s)"
  Qry->>PG: "SELECT finance.savings_goals -> project_goal()"
  Qry-->>UI: "200 {monthlyVelocity, requiredMonthly, onTrack, estimatedCompletionDate}"
```

Every goal and budget write increments `finance:gen:user:<id>`, so cached forecasts, budget trends, charts, and AI insights immediately miss stale keys and recompute from fresh data.

## Part 1: Savings goals, contributions, and forecasts

1. **Create goal (`POST /api/command/goals`)**: `goals::create` ([goals.rs](../../../command-service/rust/planning/goals.rs)) validates name, positive `targetAmount`, supported `currency`, optional `deadline` (`YYYY-MM-DD`), and `priority` (`CRITICAL`, `HIGH`, `MEDIUM`, `LOW`). Claims optional `varavu-planning:<uuid>` idempotency key (`planning.goal_create`), inserts into `finance.savings_goals` (`saved_amount = 0, active = true`), records `goal:create`, evicts user cache, and returns `201 Created`.
2. **Contribute (`PATCH /api/command/goals/:id/contribute`)**: `goals::add_contribution` locks the goal row `FOR UPDATE`, rejects archived goals (`409 This goal was archived.`), enforces exact currency match with the goal (`400`), and in one transaction:
   - Inserts a personal `EXPENSE` with `category = 'GOAL'` into `finance.transaction_entries` (note: `GOAL` is a movement category, so it appears in your ledger and goal history without inflating reportable consumption spending).
   - Links it in `finance.transaction_goal_allocations (transaction_id, goal_id, amount)`.
   - Increments `finance.savings_goals.saved_amount` and sets `completed_at = now()` once `saved_amount >= target_amount`.
   - Emits **both** `goal:update` and `transaction:create` change events so both Money plans and Money log refresh live.
   - Conversely, editing or deleting that linked transaction later calls `adjust_allocation` in [operations.rs](../../../command-service/rust/entries/operations.rs) to keep `saved_amount` exact.
3. **Contribution history (`GET /api/query/goals/:id/transactions`)**: Verifies ownership (`403` otherwise) and calls `ledger::entries` filtered by `EXISTS (... transaction_goal_allocations WHERE goal_id=$9)` (default page size `8`).
4. **Soft delete (`DELETE /api/command/goals/:id`)**: Sets `active = false` (`200 OK`), preserving historical transactions.
5. **Linear velocity forecast (`GET /api/query/analytics/goals/:id/forecast`)**: `planning::forecast` ([forecasts.rs](../../../query-service/rust/planning/forecasts.rs), Redis-cached 300s) calculates `active = months_between(created_at, today).max(1)` and `monthlyVelocity = saved / active`, projects `estimatedMonthsRemaining` and `estimatedCompletionDate`, and (when a deadline exists) computes `requiredMonthly` and `onTrack = (velocity >= required)`. [goals.js](../../../frontend/js/views/goals.js) loads forecasts in parallel via `Promise.allSettled` for every incomplete online goal with a deadline.

## Part 2: Category budgets and trends

1. **Create budget (`POST /api/command/budgets`)**: `budgets::create` ([budgets.rs](../../../command-service/rust/planning/budgets.rs)) validates `expenseCategory`, positive `budgetAmount`, `currency`, and `period` (`DAILY`, `WEEKLY`, `MONTHLY`, `YEARLY`, or frontend `"CUSTOM"` which persists as `MONTHLY` driven by `custom_start_date`/`custom_end_date`).
   - Takes a per-user PostgreSQL transactional advisory lock (`pg_advisory_xact_lock(hashtextextended('category-budget:<user>', 0))`) and checks for an active duplicate `(user_id, expense_category, currency, period, custom_start_date, custom_end_date)` — returning `409 Conflict` on duplicates.
   - Computes initial `spentAmount` over the current week/month or custom window using the reportable expense formula (subtracting linked refunds/reimbursements), classifies `status` as `SAFE` (`<80%`), `WARNING` (`>=80%`), or `EXCEEDED` (`>=100%`), caps `utilizationPercentage` at `200`, and returns `201 Created`.
2. **Read budgets (`GET /api/query/budgets`)**: `planning::budgets` ([planning/mod.rs](../../../query-service/rust/planning/mod.rs)) computes live utilization across all active `finance.category_budgets` rows using the `reporting` Common Table Expression (CTE).
3. **Budget trends (`GET /api/query/analytics/budgets/trends`)**: `planning::trends` (Redis-cached 300s) compares current calendar month spending vs previous calendar month spending per active budget category/currency, returning `percentageChange` and `trend` (`INCREASED`, `DECREASED`, `NO_CHANGE`).
4. **Delete budget (`DELETE /api/command/budgets/:id`)**: Soft-deactivates (`active = false`) and emits `budget:delete`.

## Part 3: Spending breakdown charts and deterministic AI insights

In [analytics.js](../../../frontend/js/views/analytics.js), changing Period, Group by (`DAILY`/`WEEKLY`/`MONTHLY`/`YEARLY`), Currency, or Custom range debounces and loads:
- `GET /api/query/summary` (KPIs: Net, Money in, Money out, Entries count; Redis-cached 3,600s)
- `GET /api/query/analytics/timeline-chart` (`analytics::timeline` in [analytics.rs](../../../query-service/rust/analytics.rs); Redis-cached 3,600s): validates optional IANA `timeZone` against `pg_timezone_names` (`400 Invalid time zone` if invalid), buckets reportable income and expense by `date_trunc` in the user's local timezone, and renders toggleable Money in / Money out / Net line series.
- `GET /api/query/analytics/category-pie-chart` (called for `EXPENSE` and `INCOME`; Redis-cached 3,600s): returns `chartType: "bar"` if any category sum is negative (due to refunds), else `"pie"`.
- `GET /api/query/analytics/comprehensive`: joins summary, both category charts, timeline chart, and 10 recent entries in one call (`tokio::try_join!`, cached 3,600s; prefetched by [offline-download.js](../../../frontend/js/utils/offline-download.js) and replicated locally by [offline/analytics.js](../../../frontend/js/utils/offline/analytics.js)).
- **Deterministic AI insights (`GET /api/query/analytics/ai-insights`)**: `planning::insights` ([insights.rs](../../../query-service/rust/planning/insights.rs), cached 300s; `?refresh=true` forces recomputation) runs `tokio::try_join!(summary, budgets, goals)` and builds up to 8 deduplicated, priority-sorted notes entirely in Rust (no external Large Language Model (LLM) call and no call to `ocr-service /analyze`):
  - Priority 1 (`WARNING`): Spending exceeds income; budget `EXCEEDED` (`>=100%`).
  - Priority 2 (`INFO`/`WARNING`): Savings rate percentage; budget `WARNING` (`>=80%`); goals behind deadline pace.
  - Priority 3 (`INFO`): On-track goal progress summaries or fallback `"No spending or savings alerts"`.

## Failure cases and edge behavior

| Failure condition | Behavior |
|---|---|
| Duplicate active budget for same category, currency, and period | `409 A budget already exists for this category, currency and period.` |
| Contribution in wrong currency or exceeding max balance (`9999999999.99`) | `400` before inserting any ledger entry or goal allocation. |
| Invalid IANA `timeZone` on `/analytics/timeline-chart` | `400 Invalid time zone`. |
| Home-safe mode under thermal pressure (`warm`/`recovery`/critical) | `auth-service` ForwardAuth returns `503 Expensive work temporarily paused` (`Retry-After: 15`) on `/api/query/analytics/*`, while basic ledger reads continue. |
| Offline planning create/contribute/delete | Queued in `planning` offline state and replayed via `POST /command/planning/replay` with `varavu-planning:<uuid>` keys (see [Offline replay](offline-replay.md)). |
