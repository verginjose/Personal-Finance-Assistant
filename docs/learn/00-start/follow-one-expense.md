[Understand Varavu](../README.md) / [Previous · Architecture](architecture.md) / [Next · Replica lag](../04-data/read-after-write.md)

# What changes when Alex edits Dinner?

One shared expense can produce different results for two people. Alex sees the saved bill. Asha sees her share, a different balance and an unread update. Both devices need fresh data even when the person who made the change receives no notification.

Use synthetic group 42 and expense 456. Alex pays the full amount. Only Alex and Asha participate, equally, with no other debt. Revision 7 is the test's starting version.

```mermaid
sequenceDiagram
  participant B as Alex
  participant C as Command
  participant P as PostgreSQL
  participant R as Redis
  participant A as Asha
  participant Q as Query
  B->>C: PUT 456 with revision 7
  C->>P: Check access and version
  C->>P: Save shares and change rows
  P-->>C: Commit revision 8
  C->>R: Invalidate group and user caches
  C->>P: Persist intended notice
  C-->>R: Publish live signals
  R-->>C: Fan out to subscribers
  C-->>A: Stream change and notice
  A->>Q: Refresh group 42
  Q-->>A: Dinner 700 and share 350
```

## Follow the same ID

| Action at the gateway | Database effect | Asha's view |
|---|---|---|
| POST /api/command/groups/42/expenses | Create a shared expense and participant splits | Dinner ₹500, owes ₹250 |
| PUT /api/command/groups/42/expenses/456 | Replace shares, update amount and increment revision | Dinner ₹700, owes ₹350 |
| DELETE /api/command/groups/42/expenses/456 | Remove splits and shared expense | No Dinner row, settled balance |

In [expenses.rs](../../../command-service/rust/groups/expenses.rs), check add_expense, update_expense and delete_expense. The full edit includes old and new split participants plus affected users and the actor when recording changes. A notice has separate recipient rules. An expense editor must pass the membership and editor checks. Possessing a group ID alone grants no access.

The edit and deletion transaction includes the idempotency result, a GROUP_CACHE outbox entry and per-account rows in [finance.change_events](../../../db-init/028_change_events.sql). The outbox records work that can run later. After commit the handler evicts caches, sends notices and publishes changes. A crash during this interval can leave a durable change without its corresponding notice. Inspect [send_raw](../../../command-service/rust/notifications/events.rs) before assuming the inbox is complete.

## Break the happy path

Asha is also an authorized editor in this example. Her open form still has revision 7. The first write carries `X-Expense-Revision: 7`. After Alex commits 8, check_revision rejects a mismatch with HTTP 409. Preserve the draft and review the saved version. Never substitute revision 8 automatically. The server still accepts an absent header for older clients, so those clients retain a stale-write risk.

If Asha is offline, her device can miss the live signal. On reconnect it requests changes and refreshes the group. If another Command process owns her stream, Redis carries the signal across processes. If the event arrived but Dinner still shows ₹500, check [replica lag](../04-data/read-after-write.md) and compare the returned data with the rendered list. Run the [synthetic exercise](../08-flows/live-sync-validation.md) to inspect draft preservation and unread counts.
