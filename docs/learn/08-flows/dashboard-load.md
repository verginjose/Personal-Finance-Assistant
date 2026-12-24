[Understand Varavu](../README.md) / [End-to-end flows](README.md) / [Previous · Logout and password change](logout-and-password-change.md) / [Next · Ledger list and search](ledger-list-and-search.md)

# How does the Home dashboard load figures, recent entries, and notes?

Opening Home triggers a single aggregated request (`GET /api/query/dashboard`) so `query-service` computes your current summary, previous-period comparison, top-3 recent entries, top expense category breakdown, and upcoming subscriptions concurrently on the server. If that aggregate call fails or omits an optional section, [dashboard.js](../../../frontend/js/views/dashboard.js) degrades gracefully to individual endpoints while fetching Artificial Intelligence (AI) money notes in parallel without blocking the main numbers.

Home is the default landing route (`/dashboard`) after login and responds to both live Server-Sent Events (SSE) changes and offline local ledger updates.

```mermaid
sequenceDiagram
  participant UI as "dashboard.js"
  participant API as "api.js"
  participant Qry as "query-service (dashboard.rs)"
  participant Redis as "Redis Cache + WAL"
  participant PG as "PostgreSQL Replica or Primary"
  UI->>API: "GET /query/dashboard (period, prev range, size=3)"
  API->>Qry: "GET /api/query/dashboard"
  Qry->>Redis: "Check finance:wal:user:id (wait up to 30ms then primary)"
  par "tokio::join! inside dashboard::dashboard"
    Qry->>Redis: "summary + prevSummary + category-pie-chart (finance:read:v1)"
    Qry->>PG: "ledger::entries (limit 3) + planning::subscriptions"
  end
  Qry-->>UI: "200 {summary, previousSummary, recentEntries, categoryBreakdown, subscriptions, partialErrors}"
  UI->>API: "GET /query/analytics/ai-insights (lazy, non-blocking)"
  API->>Qry: "GET /api/query/analytics/ai-insights"
  Qry-->>UI: "200 {insights, summary, generatedAt}"
```

Splitting `summary` + `recentEntries` (required) from `previousSummary`, `categoryBreakdown`, and `subscriptions` (optional, reported in `partialErrors`) lets the screen render core cash-flow figures even if one sub-query fails.

## Step 1: Aggregated initial load (`GET /api/query/dashboard`)

1. **Frontend dispatch**: `loadInitialDashboard()` in [dashboard.js](../../../frontend/js/views/dashboard.js) computes `range = periodRange(currentPeriod)` (`month` by default) and `prev = previousRange(currentPeriod)` via [totals.js](../../../frontend/js/utils/totals.js), then calls:
   ```text
   GET /query/dashboard?userId=<uid>&startDate=...&endDate=...&prevStartDate=...&prevEndDate=...&size=3&tzOffsetMinutes=...
   ```
   (`api.get` automatically expands local date bounds into `startUtc` / `endUtc` via `reportBounds` in [ledger-time.js](../../../frontend/js/utils/ledger-time.js).)
2. **Replica consistency check**: In [query-service/rust/routes.rs](../../../query-service/rust/routes.rs), `handle()` requires `?userId`, checks `replica::fallback_required(&a, &["user:<id>"])` ([replica.rs](../../../query-service/rust/replica.rs)), and waits up to 30 ms (polling every 10 ms) for `pg_last_wal_replay_lsn()` to reach `finance:wal:user:<id>`. On timeout or Redis unavailability, it switches `a.db` to `a.primary`.
3. **Concurrent backend fan-out**: `dashboard::dashboard` in [dashboard.rs](../../../query-service/rust/dashboard.rs) validates `tzOffsetMinutes` (`-1080..1080`) and dates, clamps `size` to `1..20` (default `3`), and runs five futures concurrently via `tokio::join!`:
   - `ledger::summary` for the selected period (Redis-cached via `cache::get_or_compute`, key route `/query/summary`, TTL 3,600s)
   - `ledger::entries` (`page=0`, `size=3`, non-cached live query)
   - `analytics::category` with `transactionFilter=EXPENSE`, `timelineType=MONTHLY` (Redis-cached under `/query/analytics/category-pie-chart`, TTL 3,600s)
   - `planning::subscriptions` from `finance.subscriptions`
   - Optional `ledger::summary` for `prevStartDate`..`prevEndDate` (only when both parameters are present; Redis-cached under `/query/summary`)
4. **Partial error handling**: Only `summary` and `recentEntries` abort the endpoint (`?`). Errors in `previousSummary`, `categoryBreakdown`, or `subscriptions` append their field name to `partialErrors` and return `null` for that section.

## Step 2: Client fallback, lazy AI insights, and period switching

- **Per-section fallback**: If `dash` returns `null` for `categoryBreakdown` or `subscriptions`, [dashboard.js](../../../frontend/js/views/dashboard.js) fills only the missing section (`loadComposition()` -> `/query/analytics/category-pie-chart`, or `/query/subscriptions`). If `GET /query/dashboard` itself fails (for example, offline in a browser because `WEB_CACHED_READ` in [api.js](../../../frontend/js/utils/api.js) does not cache `/query/dashboard`, or on an older server), `loadInitialDashboard()` falls back to `loadSummary(false, true)`, `loadComposition()`, and `/query/subscriptions`, which hit Android SQLCipher or encrypted web snapshots individually.
- **Lazy money notes (`ai-insights`)**: `loadInsights()` runs after the hero figures are painted (never blocking the initial paint). It resolves `GET /query/analytics/ai-insights` alongside the period totals and renders priority-sorted notes via `renderAiData`. Clicking Refresh passes `?refresh=true`, bypassing `query-service`'s 300-second `TIME_SENSITIVE_TTL_SECS` Redis cache.
- **Period switching**: Clicking another segment (`week`, `month`, `year`, etc.) bumps `periodRevision` (discarding any stale in-flight responses) and runs `loadSummary()` + `loadComposition()` rather than calling `/query/dashboard` again, keeping subscriptions mounted untouched.

## Step 3: Live updates, snapshot banner, and quick-add picker

- **Live sync refresh**: [dashboard.js](../../../frontend/js/views/dashboard.js) subscribes to `varavu-live-update` (debounced 120 ms). Any `resync` or change touching `transaction`, `group-expense`, `group-settlement`, `goal`, or `subscription` refreshes summary, recent entries, category composition, and upcoming bills.
- **Offline/local refresh**: Listening to `mobile-ledger-change` (`detail.entriesChanged === true`) immediately reloads the summary and recent entries from the local SQLCipher or encrypted IndexedDB projection.
- **Sync snapshot banner**: `onSyncStateChange` shows `#d-snapshot-note` (`"Offline / Reconnecting / Sync failed · Last synced ... Balances will refresh automatically when connected."`) whenever [live-sync.js](../../../frontend/js/utils/live-sync.js) is not `live`.
- **Add entry modal**: Clicking **Add entry** (`openDashboardTransaction`) opens the destination picker immediately with `"Personal entries"` ready so users are never blocked while `GET /query/groups` loads with a 5-second timeout (and offers a Retry button on timeout/failure).

## Failure cases and edge behavior

| Failure condition | Behavior |
|---|---|
| `GET /query/dashboard` fails offline on Web | Caught and returns `null`; client falls back to `/query/summary`, `/query/entries`, `/query/analytics/category-pie-chart`, and `/query/subscriptions` served from encrypted IndexedDB or local web-ledger projection. |
| Optional sub-query fails inside `dashboard::dashboard` | Server returns `200` with `null` for that section and lists the name in `partialErrors`; client retries that single section without hiding totals. |
| `summary` or `recentEntries` fails inside `dashboard::dashboard` | Server returns `500` (or `400` on invalid dates/tzOffset); client falls back to `loadSummary`, showing `"Totals are unavailable for this period."` if all reads fail. |
| Replica lags behind a just-committed write | `replica::fallback_required` detects `finance:wal:user:<id>`, waits up to 30 ms, then switches the entire `dashboard` call to PostgreSQL primary (`a.is_primary = true`, skipping Redis cache reads). |
| User switches periods rapidly | `periodRevision` guard drops out-of-order responses so an older slow response cannot overwrite the newly selected period. |
