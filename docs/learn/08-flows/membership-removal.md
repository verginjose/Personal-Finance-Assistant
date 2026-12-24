[Understand Varavu](../README.md) / [End-to-end flows](README.md) / [Previous · Split expense and settlement](split-expense-and-settlement.md) / [Next · Budgets, goals, and analytics](budgets-goals-and-analytics.md)

# What happens when someone leaves, is removed, or a group is deleted?

Group membership changes enforce strict balance and administration invariants before deleting a row from `groups.group_members` or marking `groups.expense_groups.is_deleted = true`: nobody can leave or be removed with an unsettled net balance, and a group with remaining active members can never lose its last `ADMIN`. Once committed, `command-service` emits a targeted `group` change event with operation `access-revoked` so removed members immediately exit the group screen and purge inaccessible cached pages.

This flow covers `DELETE /command/groups/:id/members/:userId`, `PUT /command/groups/:id/members/:userId/admin`, `PUT /command/groups/:id/archive`, and `DELETE /command/groups/:id`.

```mermaid
sequenceDiagram
  participant Admin as "Group Admin (split.js)"
  participant Cmd as "command-service (groups/members.rs)"
  participant PG as "PostgreSQL Primary"
  participant Redis as "Redis (cache + pubsub)"
  participant Removed as "Removed Member (split.js + web-groups.js)"
  Admin->>Cmd: "DELETE /api/command/groups/42/members/bob?settle=true"
  Cmd->>PG: "BEGIN + lock_group(42) + require_admin + optional settle_debt_core"
  Cmd->>PG: "Check residual balance == 0 + DELETE groups.group_members"
  Cmd->>PG: "INSERT change_events (Bob: access-revoked, others: member-removed) + GROUP_CACHE"
  Cmd->>PG: "COMMIT"
  Cmd->>Redis: "evict_users + evict_group + publish group-removed & access-revoked"
  Redis-->>Removed: "SSE change (group:access-revoked) + notification (group-removed)"
  Removed->>Removed: "Exit group 42 view, toast, reload /query/groups"
  Removed->>Removed: "403/404 on cached group reads purges webReadStore & shared-expenses pages"
```

Splitting `access-revoked` (for the removed/leaving member) from `member-removed` (for remaining members) lets the removed user's client drop out of the group immediately without forcing remaining members off the screen.

## Path 1: Leaving a group (`DELETE /api/command/groups/:id/members/<self>`)

Handled by the `user == member_user_id` branch of `members::remove_or_leave` in [members.rs](../../../command-service/rust/groups/members.rs):
1. Locks the group (`lock_group`) and rejects direct friend groups (`400 Direct expenses cannot use group membership changes`).
2. Loads the caller's membership (`404` if missing) and all members. If the caller is an `ADMIN`, other `ACCEPTED` members exist, and `count_other_admins == 0`, rejects with `400 You are the group's only admin. Promote another admin before leaving.`
3. Recomputes group `balances(&mut tx, &group)` and rejects if the caller's `net != 0` (`400 Cannot leave the group with a non-zero balance. Please settle your debts first.`).
4. Deletes the row from `groups.group_members`, logs `"@<name> left the group"`, records `group:access-revoked` for the leaver and `group:member-removed` for remaining members, enqueues `GROUP_CACHE`, evicts caches, and publishes SSE changes (`200 Successfully left the group`).

## Path 2: Admin removing a member or cancelling a pending invite

Handled by the `user != member_user_id` branch of `members::remove_or_leave`:
1. Verifies caller is an accepted `ADMIN` (`require_admin`).
2. **Pending invite cancellation (`m.status != "ACCEPTED"`)**:
   - Deletes the pending row, logs `MEMBER_REMOVED` (`"@admin cancelled @target's invitation"`), emits `group:access-revoked` to the invitee and `group:member-removed` to active members, and sends a `group-invite-cancelled` notification.
3. **Removing an accepted member**:
   - Blocks removing the group's only admin (`400 Cannot remove the group's only admin. Promote another admin first.`).
   - **Optional auto-settlement (`?settle=true`, default `true` in [split.js](../../../frontend/js/views/split.js))**: Loops up to 10 iterations running `minimize_debts(&bals)` and settling any simplified debt strictly between the acting `admin` and `member_user_id` via `settle_debt_core` inside the same transaction.
   - Recomputes `balances`: if `member_user_id` still has a non-zero balance (for instance, owed to or by a *third* member), the entire transaction rolls back with `400 Cannot remove @<name>: their balance in this group is <amount>. Record a settlement first.`
   - On zero residual balance, deletes `groups.group_members`, logs `MEMBER_REMOVED`, records `settle_changes` + `group:access-revoked` (for removed user) + `group:member-removed` (for remaining members), enqueues `GROUP_CACHE`, commits, evicts user and group caches, sends settlement notices plus `group-removed` (`"You were removed from the group: <name>"`), and publishes live changes.

## Path 3: Admin role toggle, archiving, and deleting a group

- **Promote / demote admin (`PUT /api/command/groups/:id/members/:userId/admin?admin=true|false`)**: `members::set_admin` requires caller `ADMIN`, target `ACCEPTED`, and prevents demoting the last admin (`400 The group needs at least one admin. Promote someone else first.`). Updates `role`, logs `ADMIN_CHANGED`, emits `group:admin-changed` change events, and sends a `group-admin-changed` notice to the target user.
- **Archive / unarchive (`PUT /api/command/groups/:id/archive?archive=true|false`)**: `lifecycle::archive_group` ([lifecycle.rs](../../../command-service/rust/groups/lifecycle.rs)) updates only the caller's own `groups.group_members.is_archived` flag, emits `group:archived` for the caller, and returns `204 No Content`. Archiving hides the group from the default quick-add dropdown in [dashboard.js](../../../frontend/js/views/dashboard.js) without affecting other members.
- **Delete group (`DELETE /api/command/groups/:id`)**: `lifecycle::delete_group` requires caller `ADMIN` and verifies **every** member has `net == 0` (`400 Cannot delete group: all debts must be settled first.`). Sets `groups.expense_groups.is_deleted = true`, emits `group:access-revoked` to every member, enqueues `GROUP_CACHE`, evicts caches, and returns `204 No Content`.

## Step 4: Safe client invalidation and purging inaccessible cached state

Removing a user from a group must also prevent them from continuing to see stale group data in memory or in encrypted offline storage:
1. **Immediate live exit**: In [split.js](../../../frontend/js/views/split.js), the `varavu-live-update` listener checks for `item.entity === 'group' && ['access-revoked', 'remove', 'delete'].includes(item.operation)`. If the user is currently viewing that group (`currentGroupId`), it clears `currentGroupId`, shows `"You no longer have access to this group"`, and reloads `loadGroups(userId)`.
2. **In-memory read cache**: [live-sync.js](../../../frontend/js/utils/live-sync.js) calls `invalidateReadCache(['/query/groups', '/query/groups/<gid>'])` whenever any `group` change arrives.
3. **Encrypted offline purge on `403`/`404`**:
   - In [api.js](../../../frontend/js/utils/api.js), `readWebSnapshot()` deletes the encrypted IndexedDB entry (`webReadStore.remove(owner, key)`) whenever the server returns a non-transient `403` or `404`.
   - In [web-groups.js](../../../frontend/js/utils/offline/web-groups.js), a `403` or `404` from `GET /query/groups/:id/expenses` deletes **every** cached page for that `group` in the `shared-expenses` encrypted state store.
   - Server-side, `can_read_receipt` in [access.rs](../../../command-service/rust/storage/access.rs) also checks `groups.group_members` (`status='ACCEPTED'`) and `NOT g.is_deleted`, immediately blocking receipt downloads (`404 Not found`) for removed members.

## Failure cases and edge behavior

| Failure condition | Behavior |
|---|---|
| Sole admin tries to leave or remove self while other accepted members remain | `400` requiring another admin to be promoted first. |
| Removing a member who still owes a third party (even with `?settle=true`) | Transaction rolls back; no partial settlement is committed; returns `400` with the residual balance. |
| Removed user taps an older notification pointing to that group | `openNotificationTarget` in [notifications-center.js](../../../frontend/js/utils/notifications-center.js) probes `GET /query/groups/:id`, receives `403`/`404`, toasts `"This group is no longer available."`, and navigates to `/split`. |
| Trying to change a group's currency after expenses exist (`PUT /command/groups/:id`) | `409 Group currency cannot change after recording expenses`. |
