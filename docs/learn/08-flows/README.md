# End-to-end flows

[All sections](../README.md) · [Previous](../07-observability/README.md)

Trace an action from the [shared client](../../../frontend/js) through the [Worker](../../../frontend/worker.js), tunnel and [edge middleware](../../../edge-router/routes.yaml). Compare these checkpoints with the [synthetic journeys](../../../k8s/cluster-test/README.md).

| Action | What to verify |
|---|---|
| Login and refresh | Auth rotates the cookie and PostgreSQL refresh session. Check Redis revocation for access tokens. |
| Save and search | Command commits the write. Query reads the same primary. Compare cache invalidation with client refresh. |
| Split an expense | Check accepted membership, expense and split rows, then outbox processing for personal entries. |
| Scan a bill | Follow the [OCR sequence](../05-async/README.md) from R2 storage through the two queues to SSE. |
| Replay offline changes | Check the queued operation, server response and refreshed local state on the same account. |
| Release a service | Follow the [promotion](../../../scripts/README.md#release) from digest artifact to PR, Argo CD and public request verification. |

## Background reading

Some chapters describe earlier deployments. Use the [OCI runbook](../../../k8s/oci/README.md) for current operating instructions.

- [Account switching](account-switching.md)
- [Budgets goals and analytics](budgets-goals-and-analytics.md)
- [Dashboard load](dashboard-load.md)
- [Deployment and restore](deployment-and-restore.md)
- [Group invitations](group-invitations.md)
- [Ledger list and search](ledger-list-and-search.md)
- [Live sync validation](live-sync-validation.md)
- [Login and refresh](login-and-refresh.md)
- [Logout and password change](logout-and-password-change.md)
- [Membership removal](membership-removal.md)
- [Notification actions](notification-actions.md)
- [Offline replay](offline-replay.md)
- [Personal entry lifecycle](personal-entry-lifecycle.md)
- [Receipt OCR pipeline](receipt-ocr-pipeline.md)
- [Recurring expenses](recurring-expenses.md)
- [Route and job index](route-and-job-index.md)
- [Split expense and settlement](split-expense-and-settlement.md)
- [Transfers and recoveries](transfers-and-recoveries.md)
