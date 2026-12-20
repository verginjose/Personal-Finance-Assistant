# API endpoints

Paths are relative to `/api`. Query reads also accept the old `/upsert/` and
`/analytics/` prefixes. Writes and notifications keep their current URLs.

| Service | Method | Path | Required Headers | Request Body (schema) | Response Body (schema) |
|---|---|---|---|---|---|
| **Auth** | POST | /auth/login | – | `LoginRequest` { email:string, password:string } | `LoginResponse` { token:string, refreshToken:string, userId:string, userId (UUID) } |
| **Auth** | POST | /auth/register | – | `RegisterRequest` { email:string, password:string, role:string } | `RegisterResponse` { id:string, email:string, role:string } |
| **Auth** | GET | /auth/health | – | – | `{ status:"UP", service:"auth-service" }` |
| **Auth** | GET | /auth/me | `Authorization: Bearer <jwt>` | – | `{ email:string, role:string }` |
| **Auth** | POST | /auth/refresh | – | `RefreshTokenRequest` { refreshToken:string } | `LoginResponse` (new tokens) |
| **Auth** | POST | /auth/logout | `Authorization: Bearer <jwt>` | `LogoutRequest` { refreshToken:string } | `{ message:"Logged out successfully" }` |
| **Auth** | POST | /auth/change-password | `Authorization: Bearer <jwt>` | `ChangePasswordRequest` { currentPassword:string, newPassword:string } | `{ message:"Password changed successfully" }` |
| **Upsert** | POST | /upsert/create | `X-User-Id: <uuid>` | `CreateEntryRequest` (see DTO) | `CreateEntryResponse` (full entry) |
| **Upsert** | PUT | /upsert/update | `X-User-Id: <uuid>` | `UpdateEntryRequest` (full fields) | `CreateEntryResponse` |
| **Upsert** | PATCH | /upsert/entries/{id}/amount | `id` path, `userId` query | `PatchAmountRequest` { amount:number } | `CreateEntryResponse` |
| **Upsert** | DELETE | /upsert/delete/{id} | `id` path, `userId` query | – | `{ message:"Entry deleted successfully" }` |
| **Upsert** | POST | /upsert/delete/bulk | `userId` query | `[id1, id2, …]` (array) | `{ message:"Bulk deletion result", count:number }` |
| **Query** | GET | /query/entries/{id} | `id` path, `userId` query | – | `CreateEntryResponse` |
| **Query** | GET | /query/entries | `userId` query, optional filters (type,startDate,endDate,page,size) | – | `Page<TransactionEntry>` |
| **Query** | GET | /query/search | `userId` query, `q` query, pagination | – | `Page<TransactionEntry>` |
| **Query** | GET | /query/summary | `userId` query | – | `{ totalIncome:number, totalExpense:number, netBalance:number }` |
| **Query** | GET | /query/entries/export | `userId` query | – | CSV file (`text/csv`) |
| **Upsert** | POST | /upsert/goals | `X-User-Id` header | `SavingsGoalRequest` | `SavingsGoalResponse` |
| **Query** | GET | /query/goals | `X-User-Id` header, `userId` query | – | `[SavingsGoalResponse]` |
| **Upsert** | PATCH | /upsert/goals/{id}/contribute | `X-User-Id` header, `userId` query, `amount` query | – | `SavingsGoalResponse` |
| **Upsert** | DELETE | /upsert/goals/{id} | `X-User-Id` header, `userId` query | – | 204 No Content |
| **Upsert** | POST | /upsert/budgets | `X-User-Id` header | `CategoryBudgetRequest` | `BudgetUtilizationResponse` |
| **Query** | GET | /query/budgets | `X-User-Id` header, `userId` query | – | `[BudgetUtilizationResponse]` |
| **Upsert** | DELETE | /upsert/budgets/{id} | `X-User-Id` header, `userId` query | – | 204 No Content |
| **Split** | POST | /upsert/groups | – | `CreateGroupRequest` | `ExpenseGroup` |
| **Query** | GET | /query/groups | `userId` query | – | `[ExpenseGroup]` |
| **Query** | GET | /query/groups/{groupId} | `groupId` path | – | `ExpenseGroup` |
| **Split** | POST | /upsert/groups/{groupId}/members | `groupId` path | `AddMemberRequest` | `GroupMember` |
| **Query** | GET | /query/groups/{groupId}/members | `groupId` path | – | `[GroupMember]` |
| **Split** | POST | /upsert/groups/{groupId}/expenses | `groupId` path | `CreateSharedExpenseRequest` | `SharedExpense` |
| **Query** | GET | /query/groups/{groupId}/expenses | `groupId` path | – | `[SharedExpense]` |
| **Query** | GET | /query/groups/{groupId}/balances | `groupId` path | – | `GroupBalanceResponse` |
| **Split** | POST | /upsert/groups/{groupId}/settle | `groupId` path, `fromUserId` query, `toUserId` query, `X-Idempotency-Key` header | – | `{ message, settlementId }` |
| **Split** | POST | /upsert/groups/{groupId}/settle-plan | `groupId` path, `X-Idempotency-Key` header | `{ currency, all: false, payments: [{ fromUserId, toUserId, amount }] }` (exactly one payment) | `{ settlementIds }` |
| **Bill OCR** | POST | /bill/process/{userId} | `Authorization: Bearer <jwt>` | multipart `file` (image/pdf) | `CreateEntryResponse` |
| **Analytics** | GET | /query/analytics/category-pie-chart | `Authorization: Bearer <jwt>`, `userId` query, optional filters | – | `ChartData` |
| **Analytics** | GET | /query/analytics/timeline-chart | `Authorization: Bearer <jwt>`, `userId` query, optional timelineType, filters | – | `ChartData` |
| **Analytics** | GET | /query/analytics/comprehensive | `Authorization: Bearer <jwt>`, `userId` query, optional timeline/filter params | – | Full analytics payload |
| **Analytics** | GET | /query/analytics/transaction-entries | `Authorization: Bearer <jwt>`, `userId` query, pagination | – | `TransactionEntryPage` |
| **Analytics** | GET | /query/analytics/transactions/income-by-category | `Authorization: Bearer <jwt>`, `userId` query, `categoryName` query (Category), required `startDate`/`endDate` (ISO date), pagination | – | `TransactionEntryPage` |
| **Analytics** | GET | /query/analytics/transactions/by-type | `Authorization: Bearer <jwt>`, `userId` query, `transactionType` query (INCOME\|EXPENSE), required `startDate`/`endDate` (ISO date), pagination | – | `TransactionEntryPage` |
| **Analytics** | GET | /query/analytics/ai-insights | `Authorization: Bearer <jwt>`, `userId` query | – | `AiInsightResponse` |
| **Analytics** | GET | /query/analytics/health | – | – | `{ status:"UP", service:"query-service" }` |
| **Query** | GET | /query/health | – | – | `{ status:"UP", service:"query-service" }` |
