# Offline ledger replay and dates

Implemented against master `32c3733` in an isolated worktree. Rust/Axum,
PostgreSQL replica, Capacitor and the existing SQLCipher outbox remain in use.

## Financial dates

Personal `createdAt` remains the effective financial instant, including
backdating. Group `expenseDate` is the camelCase ExpenseRequest field; its
`expense_date` is propagated to linked personal entries. Group `created_at`
remains the server insertion time. No historical timestamp is rewritten and no
unknown personal receipt time is fabricated.

PostgreSQL columns remain `timestamp without time zone`, interpreted as UTC by
both Rust parsers. Command now emits the same explicit `Z` as Query, including
CSV exports. Existing naive input remains accepted as UTC. Forms show local
calendar dates; unchanged edits preserve the exact original value, including
fractional seconds. New values are captured before upload/enqueue; receipts use
local business dates. Existing import date-only UTC semantics are preserved.
Malformed supplied dates are rejected rather than replaced with now().

Date-only report ends are exclusive next-day starts. New clients supply
`startUtc`/`endUtc` boundaries resolved independently in their local zone, so DST
days can have 23/25 hours. Old offset-only clients remain supported. Explicit
legacy end instants remain inclusive at PostgreSQL microsecond precision.
Timeline and group monthly reports accept an IANA `timeZone` for grouping.

An incorrect device clock can produce an incorrect default financial date.
The user can correct the date explicitly. It never orders server writes:
local replay uses durable `seq`, and conflict checks use server versions.
There is no global FIFO across the separate personal/group queues.

## Replay lifecycle and compatibility

New mutations are durable before transport. `ledger_operations` records
`queued`, `attempted`, `failed`, or `acknowledged`, the original request and a
protocol version. The attempted transition and frozen method/path/body/headers/
precondition commit in SQLCipher before fetch. Timeout, process death and
unreadable responses retain that exact request/key. Acknowledgement, confirmed
personal state, aliases, immediate dependent version, target remapping, cached
group results and dequeue commit atomically. Receipt outcomes are retained and
changed receipt confirmations are rejected.

Compaction applies only to provably unattempted creates. Personal compaction
excludes receipt, recurring, recovery, goal and investment/movement side effects.
Group edits/deletes after an attempt remain separate dependent operations.
Consecutive standalone updates are intentionally not compacted. Full UUIDs
remain operation identities; a per-account negative-ID counter is seeded below
all existing pending/alias IDs and never reuses IDs, including after cancellation.
Each operation reserves its ID in the allocation transaction, with SQLite
`UNIQUE(owner,id)` enforcement; overlapping allocator callers cannot alias IDs.

The SQLite migration is additive and uses statements already allowed by the
native plugin; no new native API or encrypted-store reset is required. Legacy
personal rows are potentially attempted, keep their original key and versionless
arrival-order request, and are never compacted. Legacy negative dependent drafts
and all legacy group rows require review because old group requests may already
have been compacted after committing. Their data is retained. Ambiguous expired
or key-conflict requests retain attempted status with an error; definitive
rejections are failed. Only the affected entity is blocked, including its later
visible overlays. Drafts and last cached confirmed copies are available in the
sync-review dialog. Reapplication is manual: review values, discard drafts, edit
the confirmed record. Never generate a replacement key merely to bypass an
expiry or fingerprint conflict; reconcile whether the original committed first.

New personal update/delete requests send `X-Entry-Version` from the edited
snapshot. A preceding acknowledgement advances only the immediate unattempted
dependent, never an already attempted request or a version from an unrelated
pull. Group revisions use optional `X-Expense-Revision`, checked under existing
group/expense locks; versionless old callers remain compatible. Group callers
without a recorded revision (for example activity-only settlement reversal) keep
legacy arrival-order behavior. Group fanout shares the group lock with updates
and deletes to prevent duplicate materialization.

Group and personal offline outcomes live for 30 days. Group operation records,
including callers with non-prefixed keys, now retain immutable hash tombstones
after outcome cleanup, just like personal/receipt keys. Expiry returns 409 and
cannot recreate an expense. Tombstones must not be deleted by external cleanup.
Records already deleted by old releases cannot be recovered; legacy group replay
is quarantined for this reason. Account and current group permissions still
apply. Owned personal soft-deletion tombstones can satisfy repeated deletes;
unknown endpoint/authorization 404s are never treated as success by the client.

## Reconciliation and P2 scope

`GET /upsert/ledger/snapshot` reads the primary in bounded keyset pages using
repeatable-read transactions. Continuations must match `pg_current_snapshot()`;
changes, including same-count replacements and concurrent commit visibility,
return 409. The client replaces its confirmed ledger only after all pages agree.
An interrupted/torn download leaves acknowledged local creates/deletes intact.
This conservative token is not a delta cursor. Writes anywhere in the database
can invalidate it, so heavy unrelated write traffic may postpone full refresh.
A future per-account commit-serialized change log can improve this independently.
The existing `(user_id,id)` index in migration 020 supports the page predicate;
no speculative additional index was added.

Native group reads explicitly use primary. Authoritative group acknowledgements
patch cached expense pages and totals atomically, invalidate affected derived
reads, and reject pre-acknowledgement in-flight reads using an epoch guard.
Pending group changes project by identity in sequence; balances are explicitly
server-confirmed and exclude pending changes. Offline personal summaries use
integer cents, including refunds and currency separation. Other cached analytics
remain server snapshots; they are not claimed to include all pending group work.

Polling coalesces kicks, pauses scheduling while hidden/offline, resumes on
foreground/reconnect/notifications, keeps manual and periodic retry, and uses
jittered exponential retry. An unchanged snapshot requires only a small probe;
it does not redownload all rows. Aggregate local metrics expose sync/pull counts,
rows/bytes, pull time and local-read time without financial contents.

Synthetic Node/SQLite results are in `offline-ledger-benchmark-2026-12-05.json`,
reproducible with `frontend/bench/offline-ledger.mjs`. At 1k/10k/50k rows unchanged
idle requests per simulated minute fell from 5/50/250 to 1/1/1, and payload from
234k/2.36M/11.89M bytes to 40 bytes. Initial sync adds one probe and has no measured
speedup. Local median reads remain approximately 3/26/143 ms; indexed SQLCipher
filtering/materialization and delta sync are deferred pending device profiling.
These are microbenchmarks, not emulator/network/production results.

## Rollout

1. Preserve backups and queued encrypted stores. Inspect current DB migrations;
   `db-init` and its ConfigMap only initialize an empty database.
2. Apply `db-init/021_expense_revisions.sql` explicitly on the running primary
   with `psql -v ON_ERROR_STOP=1 -f ...`. It adds revision default 0, and extends
   only still-unexpired group outcomes. The transaction uses a five-second lock
   timeout. Apply missing prior migrations first; do not reset the database.
3. Deploy Command with revised cleanup and optional revision checks, then Query
   with the primary snapshot endpoint, then frontend/nginx (new CORS header),
   then mobile. Mobile probes protocol support before attempting new requests.
   Do not advertise Query protocol support while an old Command still runs.
4. Confirm group/personal replay, snapshot authorization and primary consistency,
   then release the mobile bundle. Do not downgrade an app with v2 attempted
   requests to an old version that ignores lifecycle/preconditions. Backend
   rollback can leave the additive revision column in place; hold new replay
   until compatible backend support returns.

No Android SDK/adb was available in the inspected locations. Real SQLCipher,
process-kill emulator/device and native-upgrade smoke tests remain required
before releasing the APK. The local tests simulate SQLite transactions and
interruptions; they do not replace device acceptance testing.

## Executed validation (2026-12-05)

- Frontend: 134/134 tests, 19 files (`npm test -- --maxWorkers=2`).
- Command: 19 Rust tests; Query: 11 Rust tests. Both pass Clippy with
  `--locked --all-targets -- -D warnings`; both pass rustfmt.
- HTTP: 27/27 ledger integration tests against disposable PostgreSQL 15,
  Redis and RabbitMQ, with a distinct stale read database and a local S3 stub
  used only for service startup. No live synthetic financial writes.
- Init ConfigMap parity test passes; migration 021 executed on the disposable
  primary/read fixtures. Real device testing remains outstanding.
- `EXPLAIN (ANALYZE, BUFFERS)` on synthetic 1k/10k/50k ledgers: the first
  bounded ID page used the primary-key index in these fixtures, with execution
  times 0.131/0.260/1.449 ms. This is the base page predicate only, not joins,
  decorations or an end-to-end API benchmark. Full plans are in
  `offline-ledger-query-plans-2026-12-05.json`. Existing indexes 011/020 were
  applied; no additional live index was created.
