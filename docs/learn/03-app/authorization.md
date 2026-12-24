[Understand Varavu](../README.md) / [Application layer](README.md) / [Previous · Auth & sessions](auth-and-sessions.md) / [Next · Rate limits](rate-limits.md)

# How does Varavu ensure one user cannot read or edit another user's data?

Authorization in Varavu is layered: the Traefik edge router strips any client-supplied identity headers before calling `auth-service` (`/internal/verify`), stamps the verified `X-User-Id` and `X-Session-Id` returned by `auth-service`, and every downstream handler in `command-service` and `query-service` enforces ownership, accepted group membership, role rules, and receipt ownership against PostgreSQL before reading or mutating rows.

Because authentication happens once at the edge while business authorization happens inside the service that owns the database rows, possessing a transaction ID, group ID, or receipt URL never grants access on its own.

```mermaid
flowchart LR
  Client["Client request (may spoof X-User-Id)"] --> San["Traefik sanitize middleware (clears X-User-Id, X-Session-Id, X-PFA-Local-Test)"]
  San --> FA["Traefik ForwardAuth -> auth-service /internal/verify"]
  FA -->|"200 + trusted X-User-Id, X-Session-Id"| Svc["command-service or query-service"]
  Svc --> Scope{"Resource type"}
  Scope -->|"Personal ledger / planning"| Owner["same_user / query_user / user (header == body or query userId) + DB row user_id=$uid"]
  Scope -->|"Group read"| ReadMem["query-service membership() on PRIMARY (ACCEPTED or PENDING)"]
  Scope -->|"Group write"| WriteMem["command-service lock_group() + require_accepted_member() + require_expense_editor / require_admin"]
  Scope -->|"Receipt download"| Rec["storage::can_read_receipt() (uploader prefix, owned entry, or accepted group expense)"]
```

The diagram shows how untrusted client headers are neutralized at the edge and replaced with verified identity headers that downstream handlers enforce against the database.

## 1. Edge header sanitization and ForwardAuth trust boundary

Look at [edge-router/routes.yaml](../../../edge-router/routes.yaml). Every public route runs `[sanitize, authenticate, ...]` in order:

1. `sanitize` blanks `X-User-Id`, `X-Session-Id`, `X-User-Email`, `X-User-Role`, `X-Forwarded-Uri`, `X-Forwarded-Method`, `CF-Connecting-IP`, and `X-PFA-Local-Test` on incoming requests so a caller cannot spoof identity or bypass rate limits.
2. `authenticate` sends a `ForwardAuth` subrequest to `http://auth-service:8082/internal/verify` forwarding only `[Authorization, X-Real-IP, X-PFA-Local-Test]` (plus Traefik's own `X-Forwarded-Uri` and `X-Forwarded-Method`).
3. On success, [verify.rs](../../../auth-service/rust/auth/verify.rs) returns HTTP `200` with `X-User-Id` and (when present) `X-Session-Id`, which Traefik copies onto the upstream request via `authResponseHeaders: [X-User-Id, X-Session-Id]`.
4. NetworkPolicies ([k8s/apps/network-policies.yaml](../../../k8s/apps/network-policies.yaml)) and Istio authorization policies ([k8s/apps/mesh-policies.yaml](../../../k8s/apps/mesh-policies.yaml)) ensure only `edge-router` can reach `/internal/verify`, `command-service`, and `query-service`.

## 2. Personal ledger and planning ownership checks

Inside `command-service` ([request.rs](../../../command-service/rust/request.rs)) and `query-service` ([request.rs](../../../query-service/rust/request.rs)), every personal request checks both the header and any explicit `userId` field or query parameter:

- `header_user()` requires a valid UUID in `X-User-Id` (otherwise `401`).
- `same_user()` (used on `/command/create` and `/command/update`) rejects a missing body `userId` with `400` and a mismatched `userId` with `403`.
- `query_user()` (used on `/command/delete/{id}`, `/command/entries/{id}/amount`, `/command/delete/bulk`) and `query-service`'s `user()` compare the raw `userId` query string case-insensitively against `X-User-Id` before UUID parsing—returning `403` on any mismatch.
- Even after header validation, write handlers fetch the row with `FOR UPDATE` and verify `existing.user_id == user` (for example in [entries/operations.rs](../../../command-service/rust/entries/operations.rs)), and recovery links check both application validation (`validate_recovery` in [entries/validation.rs](../../../command-service/rust/entries/validation.rs)) and the database composite foreign key `transaction_entries_owned_original_fkey` on `(user_id, original_transaction_id) -> (user_id, id)` ([020_owned_recovery_constraint.sql](../../../db-init/020_owned_recovery_constraint.sql)) so a refund can never reference another user's expense.
- Group-projected personal entries cannot be mutated via personal endpoints: `require_personal_entry()` checks `groups.expense_transaction_links` while holding the entry's `FOR UPDATE` lock and rejects direct edits or deletes with `409`/`IllegalState` so edits must go through the group's authorization rules.

## 3. Group membership, editor, and admin rules

Shared groups distinguish between invited (`PENDING`), active (`ACCEPTED`), regular `MEMBER`, and `ADMIN` roles:

| Action | Enforced in | Rule |
|---|---|---|
| Read group list or single group metadata | [query-service/rust/groups.rs](../../../query-service/rust/groups.rs) | `membership(a, id, g, accepted=false)` runs against **`a.primary`** (not the replica) so a newly removed member loses access immediately; allows `ACCEPTED` or `PENDING` (needed to view an invite). |
| Read group members, expenses, balances, spending, activity | [query-service/rust/groups.rs](../../../query-service/rust/groups.rs) | `membership(a, id, g, accepted=true)` runs against **`a.primary`** and requires `status = 'ACCEPTED'` and `NOT g.is_deleted`. |
| Add a shared expense | [command-service/rust/groups/expenses.rs](../../../command-service/rust/groups/expenses.rs) | Locks group (`lock_group`), requires `ACCEPTED` actor, requires `paidBy` to be an `ACCEPTED` member, and for friend groups (`friend_pair IS NOT NULL`) requires both peers to be `ACCEPTED`. |
| Edit or delete a shared expense | [command-service/rust/groups/expenses.rs](../../../command-service/rust/groups/expenses.rs) | `require_expense_editor()` permits only the group `ADMIN`, the expense's `paid_by`, or `created_by`. Anyone else receives HTTP `403`. |
| Record a settlement | [command-service/rust/groups/settlements.rs](../../../command-service/rust/groups/settlements.rs) | Requires both `from` and `to` to be distinct `ACCEPTED` members and requires `actor == from || actor == to` ("Only a settlement counterparty can record it"). |
| Group settings, member removal, admin changes, Splitwise import | [command-service/rust/groups/helpers.rs](../../../command-service/rust/groups/helpers.rs) | Uses `require_admin()` (accepted member with `role = 'ADMIN'`) and checks `count_other_admins()` so the last admin cannot orphan a group. |

Notice why `query-service` executes `membership()` on `a.primary` (whose pool checks `SELECT NOT pg_is_in_recovery()` on connect in [query-service/rust/startup.rs](../../../query-service/rust/startup.rs)): if an admin removes a member, replication lag on `postgres-replica` must not allow that removed user to keep reading the group even for a few milliseconds.

## 4. Profile avatars and receipt ownership

Storage routes live in `command-service` behind the same `ForwardAuth` middleware:

- **Public profile avatars**: `/api/storage/profiles/...` is explicitly exempted from JWT checks in [verify.rs](../../../auth-service/rust/auth/verify.rs) so avatar images render normally, while `PUT /api/auth/profile` validates that `profilePicture` stays under `/api/storage/profiles/` with safe path characters.
- **Private receipts**: Uploads check `upload_user()` ([command-service/rust/storage/access.rs](../../../command-service/rust/storage/access.rs)), verifying that the path's user UUID matches `X-User-Id`. Attaching a receipt to a personal or shared expense checks `require_owned()` / `receipt_owned()`, ensuring the URL starts with `/api/storage/receipts/{user}/` or `/api/storage/receipts/{user}-batch-`. Downloading a receipt checks `can_read_receipt()`: the caller must either be the original uploader, own an active personal transaction referencing that `receipt_url`, or be an `ACCEPTED` member of a non-deleted group with a shared expense referencing that `receipt_url`. Unauthorized lookups return `404` (`storage_access`) rather than leaking whether a receipt exists.
