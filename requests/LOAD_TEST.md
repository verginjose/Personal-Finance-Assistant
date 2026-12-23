# Application load test

Use [`./requests/run_load_test.sh`](../README.md#4-run-the-load-test).
One command creates/reuses the pinned `uv` venv, opens the loopback
port-forward (unless `BASE_URL` is set), and runs the workloads together
under `laptop_guard.py` at every stage.

* A reusable account pool generates approximately 68% query reads, 20%
  transaction creates and 12% identity checks. These measured requests
  are never retried. Setup creates the accounts and seeds their ledgers.
* Ten fresh accounts form two groups. They exercise registration, login,
  refresh races, access checks, idempotency, transactions, recurring entries,
  goals, budgets, bulk imports, analytics, search and cache invalidation.
  Each member posts equal, percentage and exact splits. The test adds and
  deletes a balance probe, settles debts, archives memberships, deletes
  expenses as their creators and reconciles balances and personal totals.
  Separate accounts isolate exact assertions from the background writes.
* OCR uses the receipt dataset for the requested upload rate (`--ocr-rps`
  from `0` to `5`) plus one receipt per scenario user. A zero rate disables
  both. Each accepted ID must match
  a successful notification with parsed data. Completion latency runs from
  the start of the upload to the notification timestamp, so clocks must agree.
  This checks delivery, not the accuracy of each extracted field.

## Read the JSON report

Each stage records the background target and achieved attempt rate, HTTP
status counts, endpoint p50/p95/p99 in milliseconds, scenarios and OCR.
The timed window can finish before the checks. The runner waits for those
checks and receipt verification before moving to the next stage.
Status 0 means no HTTP response. Failed attempts contribute to latency.
The default circuit breaker stops scheduling after at least 100 completions
if 5% are transport or 5xx failures. Check `abort_reason`, actual duration,
and throttling before treating a rate as sustainable. Expected access denials
are assertions in the scenario results. A failed assertion, unexpected
background status or missing OCR result fails the run.

## Findings from the first runs (2026-11-02)

- **`group-balances` could serve a stale payload for its full 10-minute TTL
  after a write.** Eviction depended on every filled key being present in the
  Redis registry set `finance:query:v1:group-keys:<groupId>`. A controlled
  probe showed the balance key cached with a fresh 600 s TTL while its registry
  set was empty; the following `POST .../expenses` therefore deleted nothing,
  and the cached balances kept reporting the pre-expense nets. Once the key had
  been registered (after another read), deleting an expense *did* evict it.
  Stage 10 is the regression guard.
  **Fixed** in `39ff430`: `QueryCacheEvictor` now always deletes the
  deterministic `group-balances:<id>` key and SCANs the other group prefixes
  when the registry set is empty; group eviction plus its write tokens run in
  `afterCommit` (not inside the transaction, which left a refill window); and
  `TrackingRedisCache` re-registers a key on a cache hit, not only on a fill.
  A worked timeline of the failure and the fix is in
  [`GROUP-BALANCES-STALE-CACHE.md`](GROUP-BALANCES-STALE-CACHE.md).
- **Group expense count must be asserted exactly.** The earlier scenario used
  `listed >= posted - deleted`, which is trivially true when a delete is not
  reflected. The golden test now polls for the exact regular-expense count
  (settlement rows excluded).
- **Seeded recurring rows must not be deleted.** The random delete step
  sampled every created row, so ~25% of users lost the daily/monthly fixtures
  the recurrence checks assert on. Deletes now skip `recurring_ids`.
- **Historical Groq rate limits affected OCR completions.** The OCR service now
  spaces calls and retries 429s; see the section above.
- The user-level cache paths (`summary`, single-entry, search) converge in
  ~0.5–2.5 s and pass consistently; the daily/monthly recurring seeds are
  detected and replicated to the read model on every run.

## Historical Groq OCR rate limit

Before the deterministic parser rollout, the OCR service called Groq once per unique receipt text. The extractor
spaces calls by `60 / GROQ_RPM` (default 450, the account's limit) and
retries `429`s with `Retry-After` (or a 2 s floor) up to `GROQ_MAX_ATTEMPTS`
(default 5) instead of acking the job as failed. At 450 RPM the
200-image fixture fills the OCR/LLM caches in roughly half a minute the
first time a pod starts; afterwards both caches are hit and the queue drains
immediately. The golden test itself never asserts Groq-derived rows — uploads
assert `202` + `receiptId` — so the limit cannot turn the run red; the
OCR→transaction half of the stage is created synchronously by the test.

