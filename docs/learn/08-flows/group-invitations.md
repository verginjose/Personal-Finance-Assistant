[Understand Varavu](../README.md) / [End-to-end flows](README.md) / [Previous · Transfers and recoveries](transfers-and-recoveries.md) / [Next · Split expense and settlement](split-expense-and-settlement.md)

# How do group creation, member invites, and friend requests work?

Varavu models both multi-person groups and 1-to-1 friend relationships on the same `groups.expense_groups` and `groups.group_members` tables, distinguishing direct friends with a sorted two-UUID `friend_pair` column and a partial unique index. Inviting someone creates a `PENDING` membership row and sends a live notification, while friend requests are intentionally separated from the general Updates bell drawer so they surface in the dedicated Friends view (`?list=friends`) with a banner link.

This flow covers everything that happens before two people can split their first bill in [split.js](../../../frontend/js/views/split.js).

```mermaid
sequenceDiagram
  participant A as "Alice (split.js)"
  participant Auth as "auth-service"
  participant Cmd as "command-service"
  participant PG as "PostgreSQL (groups.*)"
  participant Redis as "Redis"
  participant B as "Bob (SSE + split.js)"
  A->>Auth: "GET /api/auth/users/search?q=bo"
  Auth-->>A: "200 [{userId, username, profilePicture}] (email masked)"
  A->>Cmd: "POST /api/command/groups/42/members {userId: Bob}"
  Cmd->>PG: "BEGIN + lock_group(42) + require_admin(Alice)"
  Cmd->>PG: "INSERT groups.group_members (status='PENDING', role='MEMBER')"
  Cmd->>PG: "INSERT activity.group_activities + change_events + outbox GROUP_CACHE"
  Cmd->>PG: "COMMIT"
  Cmd->>Redis: "evict_group + publish group-invite notice & member-added change"
  Redis-->>B: "SSE notification (group-invite) + change"
  B->>Cmd: "POST /api/command/groups/42/members/bob/accept"
  Cmd->>PG: "UPDATE group_members SET status='ACCEPTED' + log_activity + change_events"
  Cmd-->>B: "200 Invitation accepted"
```

Locking the parent `groups.expense_groups` row (`FOR UPDATE`) on every membership mutation serializes simultaneous invites, accepts, rejects, and removals.

## Step 1: Finding people to invite (`GET /api/auth/users/search`)

Before sending an invite, [split.js](../../../frontend/js/views/split.js) searches usernames via `GET /api/auth/users/search?q=<prefix>&limit=10&page=0` (`directory::search` in [directory.rs](../../../auth-service/rust/auth/directory.rs)):
- Requires 2–30 ASCII characters (`alphanumeric` or `_@.-`); shorter queries return `200 []` immediately.
- Queries `SELECT * FROM auth.users WHERE starts_with(lower(username), lower($1)) AND enabled ORDER BY lower(username), id`.
- **Privacy rule**: `user_result()` sets `email: null` for every user other than the caller so the directory never leaks other users' email addresses.

## Step 2: Creating a group (`POST /api/command/groups`)

`lifecycle::create_group` in [lifecycle.rs](../../../command-service/rust/groups/lifecycle.rs):
1. Checks `body.createdBy == X-User-Id` (`403` on mismatch), validates `name` (`1..100` chars), `description` (`<=300` chars), and supported `currency` (default `"INR"`).
2. Inside one transaction, inserts the group into `groups.expense_groups`, inserts the creator into `groups.group_members` with `status='ACCEPTED', role='ADMIN'`, logs `GROUP_CREATED` into `activity.group_activities`, records a `group:create` row in `finance.change_events`, and writes a `GROUP_CACHE` row in `finance.outbox_events`.
3. After commit, calls `cache::evict_group` and publishes the live change event (`201 Created`).

## Step 3: Inviting a member to a group (`POST /api/command/groups/:id/members`)

`invitations::add_member` in [invitations.rs](../../../command-service/rust/groups/invitations.rs):
1. Locks the group (`lock_group`), verifies the caller is an accepted `ADMIN` (`require_admin`), and resolves the target user's display name from `auth.users`.
2. Rejects duplicates if a `group_members` row already exists (`400 User is already a member of this group`).
3. Inserts `status='PENDING', role='MEMBER'`, logs `MEMBER_ADDED`, records a `group:member-added` change event for all group members (including the invitee), and enqueues `GROUP_CACHE`.
4. After commit, evicts Redis caches, persists and pushes a `group-invite` notification (`"You've been invited to join the group: <name>"`) to the target user, and publishes the change events (`201 Created`).

## Step 4: Sending a direct friend request (`POST /api/command/groups/friends`)

`friends::add_friend` in [friends.rs](../../../command-service/rust/groups/friends.rs) creates a special two-person group:
1. Rejects self-invites (`400 Choose another Varavu account`) and verifies the peer exists, is `enabled`, and is `account_non_locked`.
2. Builds a canonical sorted pair `pair = [min(user, peer), max(user, peer)]` and inserts into `groups.expense_groups (friend_pair, name='Direct expenses', created_by, currency, is_deleted=false)` using:
   ```sql
   ON CONFLICT (friend_pair) WHERE friend_pair IS NOT NULL AND NOT is_deleted DO NOTHING
   ```
   This partial unique index makes crossed simultaneous friend requests (Alice invites Bob while Bob invites Alice) race-free: the loser sees no inserted ID, selects the existing active group, and returns `200 {"id": existing, "created": false}`.
3. On a fresh insert, inserts both members (`sender` as `ACCEPTED`, `peer` as `PENDING`), writes `group:friend-invite` change events and `GROUP_CACHE`, evicts caches, and sends a `friend-invite` notification to the peer (`201 {"id": group_id, "created": true}`).
4. Direct expenses cannot be added to a friend group until both members are `ACCEPTED` (`403 Accept the friend request before adding expenses` in [expenses.rs](../../../command-service/rust/groups/expenses.rs)).

## Step 5: Accepting or rejecting invitations

Both routes verify `actor == member_user_id` (`403` if trying to act for another user):
- **Accept (`POST /api/command/groups/:id/members/:userId/accept`)**:
  - Idempotent if already `ACCEPTED` (`200 Invitation accepted`).
  - Updates `status='ACCEPTED'`, logs `MEMBER_ADDED` (`"@name joined the group"`), records `group:member-accepted` changes for all members, evicts caches, and — if `g.is_friend` is true — sends a `friend-invite-accepted` notification to `g.created_by`.
- **Reject (`POST /api/command/groups/:id/members/:userId/reject`)**:
  - Rejects if already accepted (`400 Cannot reject an already accepted invitation. Use leave group instead.`).
  - If `g.is_friend` is true, soft-deletes the direct group (`UPDATE groups.expense_groups SET is_deleted=true`) so a future friend request can cleanly recreate the pair.
  - Deletes the invitee's row from `groups.group_members`, records `group:invite-rejected` changes for remaining members plus the rejecting user, and evicts caches.

## Step 6: Inbox drawer vs dedicated Friends/Invitations UI

Varavu deliberately keeps friend invitations out of the generic notification feed so they are acted on in context:
- [notifications-center.js](../../../frontend/js/utils/notifications-center.js) passes `excludeEvents=friend-invite,friend-invite-accepted` to `GET /api/command/notifications`.
- [inbox.rs](../../../command-service/rust/notifications/inbox.rs) filters those events out of `items` and `unread`, while returning a separate `friendRequestUnread` counter in the same JSON response.
- When `friendRequestUnread > 0`, the Updates drawer renders a top banner (`"N pending friend requests — Review in Shared bills"`) that navigates straight to `/split?list=friends`, where `GET /api/query/groups/friends` lists pending requests with inline **Accept** and **Decline** buttons.
- Group invitations (`group-invite`) appear both in the Updates drawer (deep-linking to `/split?group=<id>`) and in `GET /api/query/groups` (which returns both `ACCEPTED` and `PENDING` memberships; `GET /query/groups/:id` permits `PENDING` members to inspect the group before accepting, whereas expenses/members/balances require `ACCEPTED`).

## Failure cases and edge behavior

| Failure condition | Behavior |
|---|---|
| Non-admin attempts `POST /command/groups/:id/members` | `403 Forbidden` from `require_admin`. |
| Pending invitee calls `GET /query/groups/:id/expenses` or `balances` | `403 Forbidden` (`membership(a, id, g, true)` requires `status='ACCEPTED'`). |
| Two users send friend requests to each other simultaneously | Partial unique index on `friend_pair` serializes the race; one gets `201 created:true`, the other gets `200 created:false` with the same group ID. |
| Inviter cancels a pending group invite | Handled via `DELETE /command/groups/:id/members/:userId` (see [Membership removal](membership-removal.md)), sending `group-invite-cancelled` and `access-revoked`. |
