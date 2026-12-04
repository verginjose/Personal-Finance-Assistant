# Varavu production readiness evidence

This branch starts at `2b0c399a7aef93dad9e87ec8c699bc38994ef777`. Since
the reviewed `8f8d3e4267868664a3351461a7f3f41a7aaa1921`, #227 changed
the Friends settlement summary query and #228 promoted Query. The linked
review remains the backlog. Production launch remains gated.

## Phase A

- [x] Isolate implementation in `fix/varavu-production-readiness`.
- [x] Baseline Rust fmt, locked tests and Clippy passed for Auth, Command and Query.
  Frontend Vitest passed 103 tests. Infrastructure and CI unittest passed 12 and
  29 tests respectively.
- [x] Check runtime without writes. k3s was active, all seven Argo apps were
  Synced and Healthy, the GitHub runner was online and idle, and the tunnel
  frontend and three service health routes returned HTTP 200.
- [ ] OCR baseline. The host Python environment lacks pytest and the OCR runtime.
  Existing external receipt fixtures require provenance review before use under
  the synthetic-only test restriction.
- [ ] P0-15 fresh schema and restore. On clean PostgreSQL 15, applying the SQL
  files in filename order with `ON_ERROR_STOP=1` failed at
  `008_group_admin_notifications.sql` because `groups.group_members` is
  missing. The ledger, shared expense and outbox tables were absent. The
  synthetic Command fixture supported a separate `pg_dump -Fc` / `pg_restore -e`
  round trip. It covers PostgreSQL test data only. The versioned application
  baseline, MinIO restore, off-host backup, PITR, production data reconciliation
  and RPO/RTO evidence remain open.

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
- [ ] **P0-03** Accepted group membership, serialized membership changes.
  Owner decision on 2026-12-04 allows the creator, payer or group admin to edit
  and delete expenses. Only the counterparties may record a settlement.
- [ ] **P0-04** Group currencies and serialized settlements.
  Owner decision on 2026-12-04 allows one currency per group and a two-decimal
  currency allowlist, with legacy mismatches reported for review.
- [ ] **P0-05** Operation-scoped idempotency.
- [ ] **P0-06** Consistent money, currency and reporting across clients and services.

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

## Running the ledger regression

Start a disposable PostgreSQL 15 container with an empty `varavu_test` database.
Load the synthetic subset and notifications migration with `psql -v ON_ERROR_STOP=1`.

```sh
docker exec -i "$VARAVU_TEST_PG_CONTAINER" psql -Xq -v ON_ERROR_STOP=1 -U postgres -d varavu_test < command-service/tests/fixtures/ledger.sql
docker exec -i "$VARAVU_TEST_PG_CONTAINER" psql -Xq -v ON_ERROR_STOP=1 -U postgres -d varavu_test < db-init/008_group_admin_notifications.sql
```

Start Command with the database and loopback-published test instances of Redis,
RabbitMQ and MinIO, using the variables in
`command-service/rust/startup.rs` and `command-service/rust/storage`.
The test talks directly to the local Command API with synthetic identities and
exercises the trusted service-side interface. Point it only at this disposable stack.

```sh
VARAVU_TEST_COMMAND=http://127.0.0.1:41810 VARAVU_TEST_PG_CONTAINER=varavu-readiness-pg \
  python3 command-service/tests/ledger_integration.py -v
cargo test --locked --all-targets --manifest-path command-service/Cargo.toml
cargo clippy --locked --all-targets --manifest-path command-service/Cargo.toml -- -D warnings
```
