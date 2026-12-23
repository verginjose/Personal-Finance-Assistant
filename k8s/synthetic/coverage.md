# Public API coverage on 23 December 2026

Job `synthetic-coverage-1` hit all 87 public operations through the frontend.
The run **failed** nine stale-value checks and one response budget. It took
55.28 seconds for 281 requests, with 24,388 KiB peak test-process RSS.
The table records observed HTTP responses. A 200 can contain stale data.
Personal summaries failed after create, edit, amount patch and deletion.
Group views failed during write/delete, simultaneous deletes, duplicate
create and delete, and edit/delete. The group balance call took 207.9 ms
against a 200 ms limit.

The registration check expects 400 for the existing synthetic account.
Other 4xx responses include revoked sessions, membership checks during
replication and after removal, conflicting retries and deleted expenses.
Private management, broker callback and internal verification endpoints
are outside the user-facing API. No direct network access to them is granted.

| Operation | Calls | HTTP codes | Max ms |
| --- | ---: | --- | ---: |
| `DELETE /api/command/budgets/:id` | 1 | 200 | 15.0 |
| `DELETE /api/command/delete/:id` | 3 | 200 | 16.2 |
| `DELETE /api/command/goals/:id` | 2 | 200 | 15.5 |
| `DELETE /api/command/groups/:id` | 1 | 204 | 18.9 |
| `DELETE /api/command/groups/:id/expenses/:id` | 8 | 200, 404 | 31.4 |
| `DELETE /api/command/groups/:id/members/:id` | 1 | 200 | 24.6 |
| `DELETE /api/command/notifications` | 2 | 200 | 12.6 |
| `DELETE /api/command/subscriptions/:id/deactivate` | 1 | 200 | 7.9 |
| `GET /api/auth/health` | 1 | 200 | 7.0 |
| `GET /api/auth/me` | 3 | 200, 401 | 25.2 |
| `GET /api/auth/users/:id` | 1 | 200 | 7.9 |
| `GET /api/auth/users/search` | 1 | 200 | 9.0 |
| `GET /api/bill/health` | 1 | 200 | 8.9 |
| `GET /api/command/notifications` | 6 | 200 | 17.5 |
| `GET /api/command/notifications/stream` | 1 | 200 | 4.0 |
| `GET /api/query/analytics/ai-insights` | 1 | 200 | 12.3 |
| `GET /api/query/analytics/budgets/trends` | 1 | 200 | 9.0 |
| `GET /api/query/analytics/category-pie-chart` | 1 | 200 | 10.9 |
| `GET /api/query/analytics/comprehensive` | 1 | 200 | 7.5 |
| `GET /api/query/analytics/goals/:id/forecast` | 1 | 200 | 9.7 |
| `GET /api/query/analytics/health` | 1 | 200 | 3.2 |
| `GET /api/query/analytics/timeline-chart` | 1 | 200 | 11.2 |
| `GET /api/query/analytics/transaction-entries` | 1 | 200 | 10.4 |
| `GET /api/query/analytics/transactions/by-type` | 1 | 200 | 11.7 |
| `GET /api/query/analytics/transactions/income-by-category` | 1 | 200 | 12.8 |
| `GET /api/query/budgets` | 4 | 200 | 14.7 |
| `GET /api/query/entries` | 1 | 200 | 8.9 |
| `GET /api/query/entries/:id` | 1 | 200 | 13.0 |
| `GET /api/query/entries/export` | 1 | 200 | 47.4 |
| `GET /api/query/goals` | 6 | 200 | 272.0 |
| `GET /api/query/goals/:id/transactions` | 1 | 200 | 19.6 |
| `GET /api/query/groups` | 3 | 200 | 19.5 |
| `GET /api/query/groups/:id` | 1 | 200 | 19.3 |
| `GET /api/query/groups/:id/activity` | 1 | 200 | 9.9 |
| `GET /api/query/groups/:id/balances` | 49 | 200, 403 | 287.8 |
| `GET /api/query/groups/:id/expenses` | 51 | 200 | 40.9 |
| `GET /api/query/groups/:id/members` | 1 | 200 | 15.5 |
| `GET /api/query/groups/:id/spending` | 1 | 200 | 9.6 |
| `GET /api/query/groups/friends` | 2 | 200 | 11.6 |
| `GET /api/query/groups/members` | 1 | 200 | 12.0 |
| `GET /api/query/groups/shared-people` | 1 | 200 | 11.1 |
| `GET /api/query/health` | 1 | 200 | 4.3 |
| `GET /api/query/ledger/snapshot` | 1 | 200 | 9.1 |
| `GET /api/query/recurring` | 2 | 200 | 14.1 |
| `GET /api/query/search` | 6 | 200 | 278.4 |
| `GET /api/query/subscriptions` | 2 | 200 | 6.0 |
| `GET /api/query/summary` | 32 | 200 | 18.4 |
| `GET /api/storage/:object` | 2 | 200 | 7.5 |
| `PATCH /api/command/entries/:id/amount` | 1 | 200 | 14.2 |
| `PATCH /api/command/goals/:id/contribute` | 1 | 200 | 20.1 |
| `PATCH /api/command/notifications` | 4 | 200 | 17.2 |
| `POST /api/auth/change-password` | 2 | 200 | 136.7 |
| `POST /api/auth/login` | 4 | 200 | 72.6 |
| `POST /api/auth/logout` | 2 | 200 | 13.5 |
| `POST /api/auth/refresh` | 1 | 200 | 5.6 |
| `POST /api/auth/register` | 1 | 400 | 71.1 |
| `POST /api/auth/stream-ticket` | 1 | 200 | 4.3 |
| `POST /api/auth/users/bulk` | 1 | 200 | 8.5 |
| `POST /api/bill/batch-process/:id` | 1 | 202 | 21.5 |
| `POST /api/bill/process/:id` | 1 | 202 | 21.3 |
| `POST /api/command/budgets` | 1 | 201 | 16.2 |
| `POST /api/command/create` | 3 | 201 | 35.9 |
| `POST /api/command/create/bulk` | 1 | 201 | 11.2 |
| `POST /api/command/delete/bulk` | 1 | 200 | 18.9 |
| `POST /api/command/goals` | 1 | 201 | 14.9 |
| `POST /api/command/groups` | 1 | 201 | 6.5 |
| `POST /api/command/groups/:id/expenses` | 9 | 201, 409 | 24.4 |
| `POST /api/command/groups/:id/members` | 2 | 201 | 11.0 |
| `POST /api/command/groups/:id/members/:id/accept` | 1 | 200 | 8.0 |
| `POST /api/command/groups/:id/members/:id/reject` | 1 | 200 | 7.7 |
| `POST /api/command/groups/:id/settle` | 1 | 200 | 13.5 |
| `POST /api/command/groups/:id/settle-plan` | 1 | 200 | 16.5 |
| `POST /api/command/groups/:id/splitwise/import` | 1 | 200 | 15.7 |
| `POST /api/command/groups/:id/splitwise/preview` | 1 | 200 | 13.0 |
| `POST /api/command/groups/friends` | 1 | 200 | 5.4 |
| `POST /api/command/notifications/:id/read` | 2 | 200 | 13.3 |
| `POST /api/command/notifications/read-all` | 2 | 200 | 11.0 |
| `POST /api/command/planning/replay` | 2 | 201 | 15.4 |
| `POST /api/profile/upload` | 1 | 200 | 14.2 |
| `POST /api/receipt/upload/:id` | 1 | 200 | 12.8 |
| `PUT /api/auth/profile` | 1 | 200 | 13.0 |
| `PUT /api/command/groups/:id` | 1 | 200 | 8.0 |
| `PUT /api/command/groups/:id/archive` | 2 | 204 | 20.8 |
| `PUT /api/command/groups/:id/expenses/:id` | 2 | 200, 404 | 30.6 |
| `PUT /api/command/groups/:id/members/:id/admin` | 2 | 200 | 15.4 |
| `PUT /api/command/subscriptions/:id` | 1 | 200 | 7.7 |
| `PUT /api/command/update` | 1 | 200 | 6.6 |
