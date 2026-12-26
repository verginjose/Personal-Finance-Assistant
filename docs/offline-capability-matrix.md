# Offline capability matrix

Paths are relative to `/api`. Command and Query normally receive paths with
`/api` stripped. The notification router receives paths with `/api/command`
stripped. Auth and Storage receive their full external paths. Health,
management, ForwardAuth and privileged OCR callbacks are infrastructure only.

Durable denotes the installed Android ledger queue, which is exercised by
`frontend/tests/offline-ledger.test.js`. Cached denotes a previously fetched
response. Encrypted snapshot denotes this branch's automatic browser cache,
exercised by `frontend/browser/ledger.mjs`. Online marks business work still
pending for offline use. Online only marks operations that require remote
authority or credentials even after rollout. The browser personal ledger and single-notification read queues use encrypted IndexedDB. Command and Auth remain authoritative after reconnect.

| Method | Path | View or caller | Android | Web | Projection, authority or dependency |
| --- | --- | --- | --- | --- | --- |
| DELETE | `/command/budgets/{id}` | Planning deletion | Online | Online | Current state and ownership |
| DELETE | `/command/delete/{id}` | Transactions and goal history | Durable | Durable after ledger download | Existing version and operation key |
| DELETE | `/command/goals/{id}` | Planning deletion | Online | Online | Current state and ownership |
| DELETE | `/command/groups/{group_id}` | Group deletion | Online | Online | Role, balances and lifecycle |
| DELETE | `/command/groups/{group_id}/expenses/{expense_id}` | Group expense deletion | Durable | Durable (encrypted) | Revision and personal projection cleanup |
| DELETE | `/command/groups/{group_id}/members/{member_user_id}` | Remove member or leave | Online | Online | Role and access revocation |
| DELETE | `/command/notifications` | Clear inbox | Online | Online | Existing unscoped action |
| DELETE | `/command/subscriptions/{id}/deactivate` | Subscription deactivation | Online | Online | Lifecycle and scheduler authority |
| GET | `/query/analytics/ai-insights` | Analytics and insights | Cached when visited | Online | No complete local reporting model |
| GET | `/query/analytics/budgets/trends` | Analytics and insights | Cached when visited | Online | No complete local reporting model |
| GET | `/query/analytics/category-pie-chart` | Dashboard, goals and analytics | Local ledger | Encrypted local ledger | Full snapshot + pending personal changes; timezone/range/currency projection; exact cached fallback before sync |
| GET | `/query/analytics/comprehensive` | Analytics and insights | Local ledger | Encrypted local ledger | Full snapshot + pending personal changes; timezone/range/currency projection; exact cached fallback before sync |
| GET | `/query/analytics/goals/{id}/forecast` | Dashboard, goals and analytics | Cached | Encrypted snapshot | Exact query cache; recomputation pending |
| GET | `/query/analytics/timeline-chart` | Dashboard, goals and analytics | Local ledger | Encrypted local ledger | Full snapshot + pending personal changes; timezone/range/currency projection; exact cached fallback before sync |
| GET | `/query/analytics/transaction-entries` | Analytics and insights | Cached when visited | Online | No complete local reporting model |
| GET | `/query/analytics/transactions/by-type` | Analytics and insights | Cached when visited | Online | No complete local reporting model |
| GET | `/query/analytics/transactions/income-by-category` | Analytics and insights | Cached when visited | Online | No complete local reporting model |
| GET | `/auth/recovery/status` | Recovery enrollment status | Online only | Online only | Authenticated server status, never cached |
| GET | `/auth/me` | Profile and session identity | Cached profile | Online | Server identity for vault enable/unlock |
| GET | `/auth/users/search` | Directory and identity lookup | Online only | Online only | No global directory download |
| GET | `/auth/users/{id}` | Directory and identity lookup | Online only | Online only | No global directory download |
| GET | `/storage/{bucket}/{*name}` | Profile and receipt viewer | Online | Online | Storage authorization |
| GET | `/query/budgets` | Planning pages | Cached | Encrypted snapshot | Latest visited query, no pending projection |
| GET | `/query/dashboard` | Dashboard initial load | Cached | Encrypted snapshot | Aggregated summary, recent entries, breakdown and subscriptions |
| GET | `/query/entries` | Dashboard and transactions | Local ledger | Encrypted snapshot | Android overlay, web exact query cache |
| GET | `/query/entries/export` | Transactions and analytics export | Online | Online | Query response or CSV stream |
| GET | `/query/entries/{id}` | Dashboard and transactions | Local ledger | Encrypted snapshot | Android overlay, web exact query cache |
| GET | `/query/goals` | Planning pages | Cached | Encrypted snapshot | Latest visited query, no pending projection |
| GET | `/query/goals/{id}/transactions` | Planning pages | Cached | Encrypted snapshot | Latest visited query, no pending projection |
| GET | `/query/groups` | Groups and dashboard | Cached | Online | Membership and permissions checked online |
| GET | `/query/groups/friends` | Groups and dashboard | Cached | Online | Membership and permissions checked online |
| GET | `/query/groups/members` | Groups and dashboard | Cached | Online | Membership and permissions checked online |
| GET | `/query/groups/shared-people` | Groups and dashboard | Cached | Online | Membership and permissions checked online |
| GET | `/query/groups/{group_id}` | Groups and dashboard | Cached | Online | Membership and permissions checked online |
| GET | `/query/groups/{group_id}/activity` | Groups and dashboard | Cached | Online | Membership and permissions checked online |
| GET | `/query/groups/{group_id}/balances` | Groups and dashboard | Cached | Online | Membership and permissions checked online |
| GET | `/query/groups/{group_id}/expenses` | Group feed | Cached plus expense overlay | Online | Reconcile expense revisions and alias |
| GET | `/query/groups/{group_id}/expenses/{expense_id}` | Group expense deep link and conflict review | Cached | Online | Membership checked online |
| GET | `/query/groups/{group_id}/members` | Groups and dashboard | Cached | Online | Membership and permissions checked online |
| GET | `/query/groups/{group_id}/spending` | Groups and dashboard | Cached | Online | Membership and permissions checked online |
| GET | `/query/ledger/snapshot` | Ledger sync | Primary bootstrap | Online | Snapshot token and complete-page swap |
| GET | `/command/notifications` | Inbox and badge | Cached with read overlay | Encrypted snapshot with read overlay | Confirmed server snapshot |
| GET | `/command/notifications/changes` | Live sync catch-up | Online only | Online only | Commit-safe account cursor replay |
| GET | `/command/notifications/stream` | Notification delivery | Online only | Online only | SSE hint with short-lived ticket |
| GET | `/query/recurring` | Transactions and analytics export | Online | Online | Query response or CSV stream |
| GET | `/query/search` | Dashboard and transactions | Local ledger | Encrypted snapshot | Android overlay, web exact query cache |
| GET | `/query/subscriptions` | Planning pages | Cached | Encrypted snapshot | Latest visited query, no pending projection |
| GET | `/query/summary` | Dashboard and transactions | Local ledger | Encrypted snapshot | Android overlay, web exact query cache |
| PATCH | `/command/entries/{id}/amount` | Command API | Durable | Online | Strict entry version and immutable amount patch |
| PATCH | `/command/goals/{id}/contribute` | Goal contribution | Durable | Durable | Transactional exact increment with goal alias and operation journal |
| PATCH | `/command/notifications` | Observed notification action | Client pending | Client pending | Owner-scoped ID set and atomic journal, requires protocol 1 |
| POST | `/auth/password/forgot` | Forgot password | Online only | Online only | OTPs, passwords and reset grants never cached or replayed |
| POST | `/auth/password/verify-otp` | Verify email code | Online only | Online only | OTPs, passwords and reset grants never cached or replayed |
| POST | `/auth/password/reset` | Reset password | Online only | Online only | OTPs, passwords and reset grants never cached or replayed |
| POST | `/auth/recovery/enroll` | Signed-in recovery enrollment | Online only | Online only | OTPs, passwords and reset grants never cached or replayed |
| POST | `/auth/recovery/verify` | Verify recovery email | Online only | Online only | OTPs, passwords and reset grants never cached or replayed |
| POST | `/auth/change-password` | Session, password and notifications | Online only | Online only | Credentials and tickets excluded from vault and replay |
| POST | `/auth/login` | Session, password and notifications | Online only | Online only | Credentials and tickets excluded from vault and replay |
| POST | `/auth/logout` | Account and profile menus | Online with local sign-out | Immediate local lock | Remote revocation requires an authenticated Auth request |
| POST | `/auth/refresh` | Session, password and notifications | Online only | Online only | Credentials and tickets excluded from vault and replay |
| POST | `/auth/register` | New verified account | Online only | Online only | Registration OTP required; credentials excluded from vault and replay |
| POST | `/auth/register/otp` | Send verification code for new account | Online only | Online only | Never cached or replayed |
| POST | `/auth/stream-ticket` | Session, password and notifications | Online only | Online only | Credentials and tickets excluded from vault and replay |
| POST | `/auth/users/bulk` | Directory lookup | Online query | Online query | Read-only lookup, no replay |
| POST | `/bill/batch-process/{id}` | Scanner and batch OCR | Online | Online | Remote admission and GPU work; durable file intent pending |
| POST | `/bill/process/{id}` | Scanner and batch OCR | Online | Online | Remote admission and GPU work; durable file intent pending |
| POST | `/profile/upload` | Transaction, group and avatar uploads | Online | Online | Encrypted attachment staging and upload dedup pending |
| POST | `/receipt/upload/{id}` | Transaction, group and avatar uploads | Online | Online | Encrypted attachment staging and upload dedup pending |
| POST | `/command/budgets` | Planning forms | Durable | Durable | Transactional creation with intent keys and budget identity |
| POST | `/command/create` | Transaction editor and OCR confirmation | Durable | Durable after ledger download | Existing operation key and temporary ID alias |
| POST | `/command/create/bulk` | Transaction CSV review and Command API | Online | Online | Atomic Command validation and operation key |
| POST | `/command/delete/bulk` | Transaction CSV review and Command API | Online | Online | Atomic Command validation and operation key |
| POST | `/command/planning/replay` | Planning queue | Durable | Durable | Owner-scoped typed replay with an atomic operation journal |
| POST | `/command/goals` | Planning forms | Durable | Durable | Transactional creation with intent keys and budget identity |
| POST | `/command/groups` | Group and friend forms | Online | Online | Temporary group/dependent intent support pending |
| POST | `/command/groups/friends` | Group and friend forms | Online | Online | Temporary group/dependent intent support pending |
| POST | `/command/groups/{group_id}/expenses` | Group expense editor | Durable | Durable (encrypted) | Idempotency, member validation, split rules and fanout |
| POST | `/command/groups/{group_id}/members` | Group and friend forms | Online | Online | Temporary group/dependent intent support pending |
| POST | `/command/groups/{group_id}/members/{member_user_id}/accept` | Group and inbox actions | Online | Online | Current invitation and recipient |
| POST | `/command/groups/{group_id}/members/{member_user_id}/reject` | Group and inbox actions | Online | Online | Current invitation and recipient |
| POST | `/command/groups/{group_id}/settle` | Record settlement | Online | Online | Current debt, parties and exact amount |
| POST | `/command/groups/{group_id}/settle-plan` | Confirm a single payment | Online | Online | Group lock, current parties, currency and exact amount |
| POST | `/command/groups/{group_id}/splitwise/import` | Splitwise confirmation | Online | Online | Import key, membership, per-row dedupe, atomic batch |
| POST | `/command/groups/{group_id}/splitwise/preview` | Splitwise preview | Online query | Online query | Canonical parsing, participant mapping and new-row counts |
| POST | `/command/notifications/read-all` | Inbox actions | Online | Online | Existing per-ID and unscoped actions |
| POST | `/command/notifications/{id}/read` | Inbox actions | Durable | Durable | Idempotent observed-ID read |
| PUT | `/auth/profile` | Profile editor | Online | Online | Field validation and uploaded avatar dependency |
| PUT | `/command/groups/{group_id}` | Group settings and archive | Online | Online | Role and lifecycle |
| PUT | `/command/groups/{group_id}/archive` | Group settings and archive | Online | Online | Role and lifecycle |
| PUT | `/command/groups/{group_id}/expenses/{expense_id}` | Group expense and category editor | Durable | Durable (encrypted) | Revision, split rules and fanout |
| PUT | `/command/groups/{group_id}/members/{member_user_id}/admin` | Group administration | Online | Online | Current role |
| PUT | `/command/subscriptions/{id}` | Subscription editor | Online | Online | Billing fields and scheduler authority |
| PUT | `/command/update` | Transaction editor and category change | Durable | Durable after ledger download | Existing version and operation key |

The CI check compares explicit Rust registrations, Query dispatch and literal
frontend API calls with this matrix. The dynamic transport cases below are
reviewed alongside the routes.

## Transport and client actions

- `api.raw` fetches CSV (transactions and analytics) and authenticated private
  images. The transaction batch OCR path also requests a raw response for job
  handling. Those paths are currently online.
- Scanner `fetch` reads a local preview URL. Auth refresh and logout use the
  browser cookie with short-lived request handling in the API utility.
- Native SQLCipher stores the Android ledger, outbox and cached reads. Native
  notification integration presents OS notifications. Taps return to the app
  and use the linked domain action and its authority checks.
- CSV transaction review is local where parseable. Bulk commit and linked
  receipts still require the server. Splitwise preview/import and OCR results
  lack a durable client-side draft/job queue.
- The browser fixture exercises automatic setup, encrypted storage, wrong password,
  offline reload and unlock, subsequent lock and API exclusion from CacheStorage.
  Rust tests cover observed notification request normalization. Local database
  integration covers ID ownership, a later event, duplicate replay and key reuse.

## Rollout gates

The observed notification API is additive and uses the existing transaction
journal. It reports `observedMutationProtocol: 1` on inbox reads. A separate
PATCH method prevents an older server from applying an unscoped clear or
read-all when replaying an observed ID set. Keep the endpoint available once
clients begin queueing these requests.

Supported browsers set up offline storage on password sign-in. It keeps encrypted exact-query snapshots with a
500-item per-owner limit and a 512 KiB per-item limit. AES-GCM binds ciphertext
to the owner, record kind and keyed request index. The random keys are
password-wrapped with PBKDF2-SHA-256. IndexedDB exposes owner partition and
cache insertion metadata. Device compromise, script execution in an unlocked
session, hostile clock changes and browser eviction are outside this protection.

Supported browsers can download while the vault is locked once an existing
vault has been unlocked online to upgrade (new vaults upgrade at setup).
A separate RSA-OAEP-3072 public key seals random AES-256-GCM batch keys; its
private key and the server Ed25519 verification-key pin are encrypted under
the existing vault key. The authenticated `GET /auth/me?offlineVault=...`
returns a signed seven-day lease, and an optional `offlineSeal` ciphertext
digest receives a domain-separated signature. The seal attests that an
authenticated account submitted a particular encrypted batch, not that an
arbitrary client assertion is authoritative. Changing the ciphertext, vault,
account, or slot invalidates the seal; local rollback and malicious scripts
with a live authenticated session remain outside the threat model. The
signing key is derived with a domain-separated HMAC from the existing
JWT_SECRET; rotation needs one online password unlock to pin the new key.

Only allowlisted GETs run while locked; no existing private state or outbox is
decrypted. At most three encrypted slots per owner (16 MiB each) retain a
complete consistent personal snapshot, completed views, and partial views;
the existing per-record/page limits still apply during import. Import uses
the same account keys and Web Locks, preserves pending operation IDs, skips
possibly acknowledged mutations, and avoids overwriting fresher private
state. Pending edits still replay only after unlock. Background downloads run
on a visible connected page, pause when hidden/offline, resume on open or
reconnect, and use at most two view workers with fifteen-minute refresh
intervals; no closed-browser sync guarantee. If the old auth service is
deployed or Web Crypto lacks the required algorithms the existing vault still
works with its original unlock-based downloads. A lease is not a JWT or
permission to settle balances offline.

Full shared outbox, client-time field merge, authorized delta reconciliation,
complete reports, signed Android upgrade and guarded reconnect measurements
remain rollout gates. Preserve the Android database and pending operations
during upgrades.


Android amount-only edits and newly queued personal full edits and deletes
use the existing revision chain. Existing attempted requests retain their
original preconditions and fingerprint. Two devices editing the same base
revision can conflict in either arrival order. The server commit revision and
the ledger occurrence date stay independent, and client clocks do not decide
which financial mutation wins. Deploy
Command support before advertising `amountPatchProtocol: 1` from Query.
Version conflicts use the existing sync review path. Client-time field merge
requires a separate backend contract.


Browser transaction editing requires a successful primary ledger download.
The downloaded snapshot and pending intents are encrypted and updated
transactionally. Browser tabs coordinate with Web Locks. Browsers without Web
Locks retain read-only snapshot support. Offline receipt file uploads and bulk
operations remain outside the browser queue.

When the encrypted vault is configured but locked, a browser write tries the
network first. A transient failure (outage, lost connection or an HTML proxy
denial) prompts for the password and then queues the same edit instead of
discarding it. Creates reuse one idempotency key across the online attempt and
the queued replay. For personal updates and deletes with a known server base
revision, both attempts send that captured revision. When a legacy request or
caller has no captured base, the compatibility path can still replay without
a revision. Planning deletes are soft, owner-scoped repeats.
This covers personal transactions, goals, budgets, contributions, shared group
expenses and single-notification reads. Read-all, clear-inbox, settlements,
subscription lifecycle, group lifecycle, profile and credential changes still
require remote authority and are not queued.


### Browser password lifecycle

The sign-in form opens saved data for the last signed-in account while offline, within the seven-day lease. Explicit sign-out requires online sign-in again. Restoring a cookie alone cannot decrypt the vault. A normal password change rewraps the existing secret on this browser, preserving pending edits. A successful OTP reset clears only the returned account’s local vault after a warning. The next online sign-in creates a fresh vault with the new password. Reset vault in the account menu requires online password confirmation and also discards unsynced edits. A disconnected device cannot be wiped remotely. On another device, confirm rebuilding an incompatible vault after successful online sign-in.
