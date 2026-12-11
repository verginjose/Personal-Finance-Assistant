# Audit remediation and upgrade

Reviewed master at `d7f0b5f180cbdabc0192082a903fce8043a29061`.

| Finding | Baseline evidence and disposition |
| --- | --- |
| A1, A3 | Confirmed. The full entry update left `next_run_date` intact and validation accepted a null period. Single and bulk create share validation and the new initialization path. Full edits now preserve an unchanged cadence and recompute after a recurrence toggle, cadence change or UTC billing-day change. |
| A2, A4, A5, A6, A7 | Confirmed in `command-service/rust/jobs.rs` and `subscriptions.rs`. Catch-up aggregated overdue amounts, read the period before locking, used the previously clamped date as the anchor, prefixed the user description and formatted INR for all currencies. The worker now rereads the locked source and commits individual occurrences, notifications and outbox records together. |
| B1 | Confirmed in `command-service/rust/cache.rs`. Separate Redis writes allowed older LSN publication to win. Group spending already used generation-tagged cache keys and checked replica replay before a fill. Native Query has no remaining writers for the old key registries. Group spending and insights now cache against the scope's generation and WAL, with Redis publishing both atomically. The replica wait and routing are unchanged. |
| C1, C2 | Confirmed in `jobs.rs`. The oldest pending rows were selected repeatedly, and no maintenance job removed processed rows. Query snapshots use `pg_current_snapshot()` in a repeatable-read primary transaction, independent of outbox IDs. Cleanup can advance the database snapshot and cause an in-progress offline download to restart through the existing reconciliation path. |
| D1 | Confirmed in `auth-service/rust/auth/sessions.rs`. Rotation consumed the refresh key before logout could delete its successor. New sessions and sessions rotated by the updated service have a family ID. The logout and rotation scripts serialize through Redis, and Auth validation rejects revoked families. Already-issued legacy access credentials still use the existing presented-token blacklist. |
| E1, E2 | Confirmed in `command-service/rust/subscriptions.rs` and `planning/subscriptions.rs`. The name lookup and insert were separate operations and could overwrite manual fields. A unique source ID now identifies each reminder, with field-level overrides and separate source activity and dismissal. Legacy links without evidence require review. |
| F1 | Confirmed for versionless writes. Browser and Android share the JavaScript ledger client code. New Android personal edits and deletes queued with a server base carry its revision. Browser outage retries carry the originally captured server revision when available. Captured revisions are sent on the original online attempt too. Legacy requests sent without preconditions retain their request fingerprint and previous behavior. Client-time ordering remains policy-dependent under the existing offline contract. |
| G1 | Confirmed in `ocr-service/app/main.py`. The sole Python MinIO download left its response open. The bounded worker thread now closes and releases the response on success and failure. |

## Schedule and accounting

The ledger uses UTC timestamps without a database time-zone offset. A scheduled
occurrence is stored at midnight UTC on its billing date. Local reports convert
that timestamp using the existing report time-zone rules. Monthly schedules
use the source's UTC day of month. Saturdays or month ends have no special
rule. A day-31 schedule clamps in short months and returns to day 31 when
available. Yearly February 29 schedules use February 28 in common years and
return to February 29 in leap years. Weekly intervals follow the source
weekday.

The source remains the first ledger entry. Creating a backdated recurring
source starts its schedule at the first interval after that entry. Enabling
or re-enabling after creation, changing cadence and changing the billing day
choose the first matching date strictly after the current UTC date and the
source date. Disabling, deletion and replacing a cadence stop processing the
old schedule. A valid null schedule explicitly saved through the full editor
resumes prospectively. Amount and unrelated edits preserve the schedule.
Catch-up uses the amount and currency on the locked source for all occurrences
generated in that batch. It cannot infer historical prices. Previously
aggregated entries are preserved because their original dates and amounts
cannot be reconstructed reliably from the aggregate.

A batch commits at most 32 occurrences per source per scheduled pass. The
unique recurrence identity includes soft-deleted occurrences. Persisted
notifications follow the same commit and identity. Live SSE is best-effort
after commit and the inbox remains authoritative. Movement categories and
nonstandard or linked entries requiring additional accounting are excluded.

## Existing database preflight

Run against the primary with read-only credentials before the maintenance
window. Export the results securely for operator review.

```sql
SELECT id, user_id, created_at, recurring, recurring_period, next_run_date,
       transaction_kind, category, currency
FROM finance.transaction_entries e
WHERE (NOT recurring AND (recurring_period IS NOT NULL OR next_run_date IS NOT NULL))
   OR (recurring AND deleted_at IS NULL AND (
        recurring_period IS NULL
        OR recurring_period NOT IN ('DAILY','WEEKLY','MONTHLY','YEARLY')
        OR next_run_date IS NULL OR next_run_date::date <= created_at::date
        OR coalesce(transaction_kind,'STANDARD') <> 'STANDARD'
        OR category IN ('SETTLEMENT','CREDIT_CARD_PAYMENT','MUTUAL_FUNDS_SIP',
          'STOCKS_AND_TRADING','CRYPTO','EMERGENCY_FUND','FIXED_DEPOSIT','GOAL',
          'OWN_ACCOUNT_TRANSFER','BORROWING','LENDING','LOAN_PRINCIPAL','INVESTMENT_WITHDRAWAL')
        OR EXISTS (SELECT 1 FROM finance.transaction_goal_allocations a WHERE a.transaction_id=e.id)
        OR EXISTS (SELECT 1 FROM groups.expense_transaction_links l WHERE l.transaction_entry_id=e.id)))
ORDER BY id;

SELECT user_id, lower(name) AS name, currency,
       array_agg(id ORDER BY id) AS subscription_ids
FROM finance.subscriptions
GROUP BY user_id, lower(name), currency HAVING count(*) > 1
ORDER BY user_id, name, currency;
```

Migration 025 clears schedule metadata on non-recurring entries. It leaves
ambiguous active rows in place. Confirm the intended recurrence with the
owner and either explicitly pause it or save a valid prospective schedule.
Active legacy rows that violate the new constraint must be corrected before
amount-only updates can succeed. Review legacy clamped schedules before
resetting them. No synthetic ledger entries are created by the migrations.

A legacy subscription can represent an old name, an intentional dismissal or
an unrelated source. With confirmed evidence, assign its `source_entry_id`
to a source owned by the same user and matching its currency, and set
`name_locked`, `amount_locked` and `period_locked` for values to preserve.
Retain its existing `active` flag. Use a transaction and lock both rows.
Unlinked reminders remain visible according to their original active flag.
Periodic discovery defers unlinked sources for an owner and currency with
unresolved reminders. Newly created sources have their own identity directly
from the creation path. Review each ambiguous duplicate with the owner.

## Deployment and rollback

1. Confirm PostgreSQL is on the schema through migration 024. Back up the
   primary, verify that the backup restores, record application image tags,
   and save the preflight results. Pause the old Command writers and scheduled
   jobs for the upgrade so the previous aggregation worker cannot run during
   the cutover.
2. Apply the following scripts to the primary in order with `psql -X -v
   ON_ERROR_STOP=1 -f <file>` using the existing operator connection and
   credentials. Each script supplies its transaction. The checked-in
   Kubernetes ConfigMap and Compose init directory handle empty databases.
   Existing Kubernetes databases require this explicit primary-side step.
   PostgreSQL streams the DDL to the standby.
   - `db-init/025_recurring_occurrences.sql`
   - `db-init/026_outbox_delivery.sql`
   - `db-init/027_subscription_sources.sql`
3. Recheck the preflight results and wait for the new schema to appear on the
   replica before opening the new Command and Query services to traffic.
   Verify a known recurring occurrence, an outbox transition and an offline
   snapshot. After resolving invalid active recurrence rows, run
   `ALTER TABLE finance.transaction_entries VALIDATE CONSTRAINT transaction_entries_recurrence_state_check`
   on the primary.
4. An application rollback must preserve the additive schema and occurrence
   IDs. Keep older recurring and outbox workers stopped if rolling back,
   because they can ignore occurrence identities or lease state. Prefer a
   forward fix. Preserve encrypted local queues through client rollback.
   A master push normally starts the build-and-deploy workflow. Coordinate
   promotion with step 2 before upgrading a running installation.

## Outbox retry and replay

The worker claims up to 16 events in a short transaction, with a two-minute
lease and a five-second delivery limit per event. Retried deliveries use
exponential backoff with jitter and a 15-minute cap. The 12-attempt budget
ends in durable `FAILED` state. Financial fan-out and recurring insertion
are idempotent using database state. Redis publication can safely repeat.
Pending and failed events remain eligible for operator review. Processed
events default to 30 days of retention, configurable via
`OUTBOX_RETENTION_DAYS`, and are pruned in batches of 250.

Investigate `failed_at`, `last_error`, event identity, and related DB state
before replay. An authorized operator can requeue up to 50 explicitly
reviewed failed event IDs per transaction after correcting the cause.

```sql
BEGIN;
WITH approved AS (
    SELECT id FROM finance.outbox_events
    WHERE status='FAILED' AND id = ANY (ARRAY[101,102]::bigint[])
    ORDER BY id LIMIT 50 FOR UPDATE SKIP LOCKED
)
UPDATE finance.outbox_events e
SET status='PENDING', next_attempt_at=now(), attempt_count=0,
    lease_token=NULL, failed_at=NULL, last_error=NULL
FROM approved WHERE e.id=approved.id
RETURNING e.id, e.event_type, e.entity_id;
SELECT pg_notify('pfa_outbox', '');
COMMIT;
```

Track `outbox.pending`, `outbox.failed_current`, `outbox.retried`,
`outbox.oldest_eligible_age_seconds`, and `outbox.processing_seconds`.
Record operator replays in the maintenance log. If Redis loses its persisted
state, reads bypass caches whose tokens are absent. On a PostgreSQL timeline
change or restored cluster, stop the relevant writers and readers, clear only
`finance:gen:*`, `finance:wal:*`, and `finance:query:v3:group-spending:*`
from that Redis instance, and restart Query to clear its in-memory insights.
Verify the new primary and replica share the intended history, then allow
writers to publish fresh tokens and replay any relevant failed events.
Preserve Redis auth and session keys during this procedure.

## Verification

The local regression harness used PostgreSQL 15 and Valkey on loopback.
It applied the schema to empty and baseline-seeded databases, reapplied the
additive DDL, exercised direct-write validation, and tested concurrent
occurrence creation, locking, bounded catch-up, outbox claim/lease/retention,
and reminder reconciliation. Redis tests check out-of-order user/group
watermarks, numeric boundaries, and session rotation/logout ordering.

Device-level Android SQLCipher testing and a production-sized baseline
resource/latency comparison are separate from the local regression tests.
