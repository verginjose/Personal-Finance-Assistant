# Varavu production readiness evidence

This branch starts at `2b0c399a7aef93dad9e87ec8c699bc38994ef777`. Since
the reviewed `8f8d3e4267868664a3351461a7f3f41a7aaa1921`, #227 changed
the Friends settlement summary query and #228 promoted Query. The
production readiness review remains the backlog. Production launch remains gated.

The latest branch checks passed 22 disposable ledger integration tests, 34
Rust tests, 104 frontend tests, 35 synthetic OCR tests and 41 infrastructure/CI
tests. Rust formatting and Clippy passed. The mobile web bundle packaged
successfully. Physical-device and production restore evidence remains open.

## Phase A

- [x] Isolate implementation in `fix/varavu-production-readiness`.
- [x] Baseline Rust fmt, locked tests and Clippy passed for Auth, Command and Query.
  Frontend Vitest passed 103 tests. Infrastructure and CI unittest passed 12 and
  29 tests respectively.
- [x] Check runtime without writes. k3s was active, all seven Argo apps were
  Synced and Healthy, the GitHub runner was online and idle, and the tunnel
  frontend and three service health routes returned HTTP 200.
- [ ] Full OCR baseline. Synthetic OCR accounting, parser, readiness and
  process-lifecycle unittest suites passed. The full corpus and real model
  inference gates remain open. External receipts require provenance review
  under the synthetic-only test restriction.
- [ ] P0-15 fresh schema and restore. Previously, initialization stopped at
  `008_group_admin_notifications.sql` because the old Hibernate-managed tables
  were absent. `006z_application_baseline.sql` supplies the application schema
  from a schema-only PostgreSQL 15 reference. A disposable PostgreSQL 15.20
  server initialized from empty storage through migration 020. A separate
  isolated database restored the existing database backup and applied
  migrations 015–020. The split, currency, money, recovery link and allocation
  preflights reported no anomalies. MinIO restore, off-host backup, PITR,
  broader reconciliation and RPO/RTO evidence remain open.

The PostgreSQL entrypoint uses the baseline and numbered scripts only when
creating a database. Keep the Kubernetes `postgres-init` ConfigMap in sync with
`db-init/`, as checked by CI. On an existing database, take and verify a backup,
run the read-only preflights, and apply 015–020 in order before building and
promoting application images. Run each file separately with `psql -X -v
ON_ERROR_STOP=1` and let the read replica replay the migrations. Keep the
existing PostgreSQL roles and grants when using an existing volume.

## Financial integrity

- [x] **P0-01**. The baseline Command returned HTTP 200 on projected amounts,
  changed both owners' personal rows and added PATCH outbox events. A concurrent
  category edit also allowed the personal patch. Mixed bulk deletion returned
  HTTP 400 after committing the first personal deletion. All three tests pass
  after the fix. They use the actual HTTP router, PostgreSQL row locks,
  Redis and the outbox fanout worker, with RabbitMQ and MinIO available for
  Command startup.
  - Files include `command-service/rust/entries/{operations,mod}.rs`,
    `command-service/rust/routes.rs`, `openapi.yaml` and the
    `command-service/tests/ledger_integration.py` regression with its SQL fixture.
  - Group-managed entry update, patch and deletion now share the guard after
    ownership and row locking. Bulk deletion commits as one transaction. Refund
    and reimbursement validation already checks projection links. Bulk creation
    and goal contribution create new entries. The browser's existing error
    handling surfaces the API message and shared expense controls already route
    edits to the group endpoint.
  - No schema migration or historical backfill. Tests compare canonical expense,
    splits, projection rows, links and outbox records before and after rejection.
    The successful delete metric counts committed rows. Reverting the application
    commit restores the prior behavior and reopens the release blocker. This fix
    does not assess historical projection divergence or fanout worker races.
- [x] **P0-02**. The original Command accepted 13 invalid split requests.
  PostgreSQL also rounded an expense of `0.009` to `0.01`, and an oversized
  value resulted in a 503. The HTTP regression now passes with all invalid
  requests rejected before commit and 18 conserved split cases, including
  twelve seeded cases, equal and percentage remainder ties, zero-share
  members and the maximum amount.
  - Files include `command-service/rust/groups/{splits,expenses}.rs`,
    `db-init/015_group_split_integrity.sql`, `openapi.yaml` and the ledger
    integration test. Positive group amounts and nonnegative shares use a
    two-decimal boundary and a maximum of 9,999,999,999.99. The allocator
    checks the rows returned by PostgreSQL before the transaction commits.
  - Run the read-only preflight below before applying migration 015. The new
    check applies to new and changed rows with validation of old rows deferred.
    The unique index rejects existing duplicates. The migration passed twice
    against the disposable fixture. Existing data was not changed. Keep the
    constraint during app rollback only if the previous version's writes
    comply with it. A separately reviewed schema rollback can drop the two
    additions if necessary.
  - The HTTP assertions cover the canonical allocation and write rollback.
    A production scan, reporting parity with historical data, migration
    scheduling and the fanout timing gates remain open.
- [x] **P0-03**. Accepted members may add expenses using accepted payers and
  participants. Accepted creators, payers and admins can edit and delete.
  Settlements require a counterparty, including when removing a member or
  importing a historical payment. Private receipt authorization reads accepted
  membership on the primary. Query checks authorization against the primary
  before serving group data from the read side and filters catalog scopes
  using primary membership.
  - Changes are in `command-service/rust/groups/`, Query startup, health and
    group handlers, the Query-to-PostgreSQL network policy, the shared expense
    UI, OpenAPI and the synthetic ledger integration suite.
  - Apply `db-init/016_shared_expense_creator.sql` before the new Command
    binary. It adds a nullable creator field and ran twice in the fixture.
    Existing rows with no creator allow the payer or admin to edit or delete.
    A backfill would require an independent provenance review. Keep the
    additive column for application rollback. Query uses the existing
    read-only DB identity, with a primary pool capped at five per replica and
    a three-second acquisition timeout. The Kubernetes source grants the
    corresponding primary TCP flow on 5432.
  - The ten-case ledger suite verifies creator, payer and admin edits,
    accepted/pending/rejected/removed actors and payers, receipt access
    after removal, and a waiting write observing removal after the group
    lock. Query also denied access to an expense feed when a separate
    test read database still listed the removed member. This exercises the
    real authorization decision against deliberately stale data. WAL replay
    and staging network flow tests remain release evidence.
- [x] **P0-04**. The baseline created an INR expense in a USD group and
  repeating a settlement after a new expense recorded a second payment.
  The thirteen-case ledger suite passed after the fix. It covers a USD group
  default and mismatch, two concurrent keys and a duplicate key, stored
  settlement replay after new debt, and a deliberately mixed legacy group.
  - New group expense writes use the group currency. The group currency freezes
    once an expense or settlement exists. Groups with mismatches show a review
    status and debt computations return 409. Group summaries display separate
    totals per currency. Supported group currencies are INR, USD, EUR, GBP,
    AED, AUD, CAD, CHF, CNY, SGD, HKD, NZD, SEK, ZAR, BRL, MXN, THB, MYR and
    PHP. Legacy rows remain unchanged.
  - The two counterparties can record the full current suggested debt under
    the group write lock. Partial settlement is outside this endpoint. An
    authorized expense delete reverses a settlement and records activity;
    edits to a settlement are rejected. Settlement projections use the
    existing reporting exclusion for the SETTLEMENT category. A successful
    replay returns the original settlement ID or null when the original was
    a no-op. It does not calculate the debt again. The standard expense
    endpoint and its non-payment category rules enforce the distinction.
  - This commit covers the Command group handlers, the operation claim helper,
    migration 017, the Query group views, OpenAPI, frontend forms and the
    golden client contract. Deploy the additive migration before Command and
    coordinate clients because the settlement header is now required.
    Older installed clients must be updated or the previous API kept until
    a staged rollout. The golden client was syntax checked only.
  - No production migration or data correction ran. Regression and currency
    preflight query are below. Roll back to the prior compatible application
    version with the additive operation columns retained. Continuing settlement
    writes on the old service reopens the duplicate-payment risk.
- [x] **P0-05**. The baseline replayed a create for a changed amount and
  created duplicate rows on bulk retry. The seventeen-case HTTP suite passed
  after the fix. Fifty simultaneous requests produced one row. The suite also
  verifies owner scoping, conflicting operation or payload, immutable results
  across edits/deletions, bulk retries, Splitwise retries, and one OCR key shared
  across personal and group destinations. A separate dropped-response check
  stopped and restarted Command after the initial SQL commit. The retry
  recovered the identical response and PostgreSQL still had one row.
  - Command stores the user, key, operation, SHA-256 fingerprint of the typed
    request (including resource and version) and immutable response in the
    financial transaction. The client keeps stable identifiers in the native
    queue and uses the receipt ID for OCR review submissions. The full
    OCR callback and job lifecycle remain P0-09 and P0-10.
  - Apply migrations 017 and 018 before Command. Historical key fingerprints
    are unknown and return 409 when reused. The existing 24-hour online
    window is retained. Owner-approved offline outcomes replay for 30 days.
    OCR confirmation also uses this window to support retry across clients.
    Expired offline or OCR keys remain as tombstones. The worker clears
    their stored result and linked legacy transaction ID after expiry.
    Ordinary keys can be reused after the cleanup window, so use a fresh
    key for each new operation.
  - Keep additive columns for rollback and stop mutation traffic during a
    rollback to legacy idempotency. Legacy binaries cannot safely replay
    operation-aware rows. The current results verify application persistence
    and process restart. Physical Android and OCR end-to-end checks remain
    release gates.
- [ ] **P0-06**. Implemented the agreed two-decimal money boundary and
  currency-separated reporting. Baseline HTTP accepted exponent, sign and
  separator strings as amounts, accepted JPY/KWD/arbitrary codes for personal
  writes, and returned aggregate totals without currency. The isolated
  integration suite checks exact decimal storage and reports, the supported
  currency and maximum amount boundary, goal and budget currency isolation,
  CSV parity and the movement and recovery reporting contract.
  - Command, Auth, Query, OCR and the frontend use the reviewed write and
    reporting contract. Dashboard and analytics use the preferred currency
    first, with separate native totals. The authoritative totals come from
    PostgreSQL decimals. Ledger display subtotals use integer minor units.
    Budget spending uses the budget currency and goal contributions use the
    goal currency. OCR conversion uses Decimal and leaves an unavailable
    rate without a substituted value.
  - Migration 019 adds deferred-validation persisted money checks. Migration
    020 adds the direction and treatment check plus an owner-qualified
    recovery FK, with its index built concurrently. Both were applied twice
    in disposable PostgreSQL. Run 020 directly in psql with transaction
    wrapping disabled. Audit the baseline schema and anomalies before
    production rollout or constraint validation.
  - The changes are in Auth currency validation, Command money, group
    and planning handlers, Query reporting, charts and budget/goal
    handlers, frontend reporting and the OCR parser adapter. Numeric API
    fields remain for compatibility. New amount decimals and currency
    breakdowns are additive. CSV preserves original amounts and currency.
    Roll back through a compatible app version. If a schema rollback
    is needed, review removal of new constraints and then the owner index.
  - Full reconciliation against the restored production schema and signed
    Android device verification remain open. The synthetic report fixture
    validates API amounts but does not substitute for auditing historical
    allocation/FK data or comparing the installed Android release with
    production reports.

## Split integrity preflight

Run on a read-only copy with the restored application schema. Review returned
IDs and counts before applying constraints or considering remediation.

```sql
SELECT e.id, count(s.id) AS split_count, count(DISTINCT s.user_id) AS member_count
FROM groups.shared_expenses e
LEFT JOIN groups.expense_splits s ON s.shared_expense_id = e.id
GROUP BY e.id, e.amount
HAVING e.amount IS NULL OR e.amount NOT BETWEEN 0.01 AND 9999999999.99
    OR scale(e.amount) > 2
    OR count(s.id) = 0
    OR count(s.id) <> count(DISTINCT s.user_id)
    OR sum(s.amount) IS DISTINCT FROM e.amount
    OR bool_or(s.amount IS NULL OR s.amount NOT BETWEEN 0 AND 9999999999.99
               OR scale(s.amount) > 2);
```

## Currency preflight

```sql
SELECT g.id, g.currency, e.currency AS expense_currency, count(*) AS expense_count
FROM groups.expense_groups g
JOIN groups.shared_expenses e ON e.group_id=g.id
WHERE e.currency IS DISTINCT FROM g.currency
GROUP BY g.id, g.currency, e.currency
ORDER BY g.id, e.currency;
```

## Ledger money and recovery preflight

Run on the sanitized restored schema. The outputs are exception counts by
relation and currency. Review historical anomalies before considering a
backfill or validating the new constraints.

```sql
WITH money(source, amount, currency) AS (
    SELECT 'entry', amount, currency FROM finance.transaction_entries
    UNION ALL SELECT 'shared expense', amount, currency FROM groups.shared_expenses
    UNION ALL SELECT 'goal target', target_amount, currency FROM finance.savings_goals
    UNION ALL SELECT 'budget', budget_amount, currency FROM finance.category_budgets
    UNION ALL SELECT 'subscription', amount, currency FROM finance.subscriptions
)
SELECT source, currency, count(*) AS anomalies
FROM money
WHERE amount IS NULL OR amount NOT BETWEEN 0.01 AND 9999999999.99
   OR scale(amount) > 2 OR currency IS NULL
   OR currency NOT IN ('INR','USD','EUR','GBP','AED','AUD','CAD','CHF','CNY',
                       'SGD','HKD','NZD','SEK','ZAR','BRL','MXN','THB','MYR','PHP')
GROUP BY source, currency ORDER BY source, currency;

SELECT count(*) AS invalid_recovery_links
FROM finance.transaction_entries r
LEFT JOIN finance.transaction_entries e ON e.id = r.original_transaction_id
WHERE r.original_transaction_id IS NOT NULL
  AND (e.id IS NULL OR e.user_id IS DISTINCT FROM r.user_id
       OR e.currency IS DISTINCT FROM r.currency);

SELECT count(*) AS invalid_goal_allocation_links
FROM finance.transaction_goal_allocations a
LEFT JOIN finance.transaction_entries t ON t.id=a.transaction_id
LEFT JOIN finance.savings_goals g ON g.id=a.goal_id
WHERE t.id IS NULL OR g.id IS NULL OR t.user_id IS DISTINCT FROM g.user_id
   OR t.currency IS DISTINCT FROM g.currency;
```

## Running the ledger regression

Start a disposable PostgreSQL 15 container with an empty `varavu_test` database.
Load the synthetic subset and notifications migration with `psql -v ON_ERROR_STOP=1`.

```sh
docker exec -i "$VARAVU_TEST_PG_CONTAINER" psql -Xq -v ON_ERROR_STOP=1 -U postgres -d varavu_test < command-service/tests/fixtures/ledger.sql
docker exec -i "$VARAVU_TEST_PG_CONTAINER" psql -Xq -v ON_ERROR_STOP=1 -U postgres -d varavu_test < db-init/008_group_admin_notifications.sql
```

Load migration 012 and migrations 015 through 020 after the fixture. Apply
migration 007 to both databases when running the Query tests. Start Command
with the primary test database and loopback-published instances of Redis,
RabbitMQ and MinIO. See `command-service/rust/startup.rs` and
`command-service/rust/storage` for configuration. Start Query with a second
disposable PostgreSQL container as its read database and use
`DB_PRIMARY_HOST` and
`DB_PRIMARY_PORT` to point to the Command database. Set
`VARAVU_TEST_QUERY` and `VARAVU_TEST_QUERY_PG_CONTAINER` to enable that case.

The test talks directly to the local Command API with synthetic identities and
exercises the trusted service-side interface. Point it only at this disposable stack.

```sh
VARAVU_TEST_COMMAND=http://127.0.0.1:41810 VARAVU_TEST_PG_CONTAINER=varavu-readiness-pg \
  python3 command-service/tests/ledger_integration.py -v
cargo test --locked --all-targets --manifest-path command-service/Cargo.toml
cargo clippy --locked --all-targets --manifest-path command-service/Cargo.toml -- -D warnings
```
