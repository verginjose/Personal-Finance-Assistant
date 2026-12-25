# API endpoints

Paths are relative to `/api`. Reads use `/query` and analytics use
`/query/analytics`. Writes and notifications use `/command`.

| Service | Method | Path | Required Headers | Request Body (schema) | Response Body (schema) |
|---|---|---|---|---|---|
| **Auth** | POST | /auth/login | – | `LoginRequest` { email:string, password:string } | `LoginResponse` { token:string, refreshToken:string, userId:string, userId (UUID) } |
| **Auth** | POST | /auth/register/otp | – | `{ email }` | Generic acknowledgement; send registration OTP if eligible |
| **Auth** | POST | /auth/register | – | `RegisterRequest` { email:string, username:string, password:string, otp:string, defaultCurrency:string } | `RegisterResponse` { id:string, email:string, role:string } |
| **Auth** | GET | /auth/health | – | – | `{ status:"UP", service:"auth-service" }` |
| **Auth** | GET | /auth/me | `Authorization: Bearer <jwt>` | – | `{ email:string, role:string }` |
| **Auth** | POST | /auth/refresh | – | `RefreshTokenRequest` { refreshToken:string } | `LoginResponse` (new tokens) |
| **Auth** | POST | /auth/logout | `Authorization: Bearer <jwt>` | `LogoutRequest` { refreshToken:string } | `{ message:"Logged out successfully" }` |
| **Auth** | GET | /auth/recovery/status | Bearer JWT | – | `{ enabled, verified }` |
| **Auth** | POST | /auth/recovery/enroll | Bearer JWT | `{ currentPassword }` | Send enrollment code to registered email |
| **Auth** | POST | /auth/recovery/verify | Bearer JWT | `{ otp }` | `{ verified: true }` |
| **Auth** | POST | /auth/password/forgot | – | `{ email }` | Uniform acknowledgement (no account enumeration) |
| **Auth** | POST | /auth/password/verify-otp | – | `{ email, otp }` | `{ resetToken }` (single-use, five minutes) |
| **Auth** | POST | /auth/password/reset | – | `{ email, resetToken, newPassword }` | Reset password and revoke all sessions |
| **Auth** | POST | /auth/change-password | `Authorization: Bearer <jwt>` | `ChangePasswordRequest` { currentPassword:string, newPassword:string } | `{ message:"Password changed successfully" }` |
| **Command** | POST | /command/create | `X-User-Id: <uuid>` | `CreateEntryRequest` (see DTO) | `CreateEntryResponse` (full entry) |
| **Command** | PUT | /command/update | `X-User-Id: <uuid>` | `UpdateEntryRequest` (full fields) | `CreateEntryResponse` |
| **Command** | PATCH | /command/entries/{id}/amount | `id` path, `userId` query | `PatchAmountRequest` { amount:number } | `CreateEntryResponse` |
| **Command** | DELETE | /command/delete/{id} | `id` path, `userId` query | – | `{ message:"Entry deleted successfully" }` |
| **Command** | POST | /command/delete/bulk | `userId` query | `[id1, id2, …]` (array) | `{ message:"Bulk deletion result", count:number }` |
| **Query** | GET | /query/entries/{id} | `id` path, `userId` query | – | `CreateEntryResponse` |
| **Query** | GET | /query/entries | `userId` query, optional filters (type,startDate,endDate,page,size) | – | `Page<TransactionEntry>` |
| **Query** | GET | /query/search | `userId` query, `q` query, pagination | – | `Page<TransactionEntry>` |
| **Query** | GET | /query/summary | `userId` query | – | `{ totalIncome:number, totalExpense:number, netBalance:number }` |
| **Query** | GET | /query/entries/export | `userId` query | – | CSV file (`text/csv`) |
| **Command** | POST | /command/goals | `X-User-Id` header | `SavingsGoalRequest` | `SavingsGoalResponse` |
| **Query** | GET | /query/goals | `X-User-Id` header, `userId` query | – | `[SavingsGoalResponse]` |
| **Command** | PATCH | /command/goals/{id}/contribute | `X-User-Id` header, `userId` query, `amount` query | – | `SavingsGoalResponse` |
| **Command** | DELETE | /command/goals/{id} | `X-User-Id` header, `userId` query | – | 204 No Content |
| **Command** | POST | /command/budgets | `X-User-Id` header | `CategoryBudgetRequest` | `BudgetUtilizationResponse` |
| **Query** | GET | /query/budgets | `X-User-Id` header, `userId` query | – | `[BudgetUtilizationResponse]` |
| **Command** | DELETE | /command/budgets/{id} | `X-User-Id` header, `userId` query | – | 204 No Content |
| **Split** | POST | /command/groups | – | `CreateGroupRequest` | `ExpenseGroup` |
| **Query** | GET | /query/groups | `userId` query | – | `[ExpenseGroup]` |
| **Query** | GET | /query/groups/{groupId} | `groupId` path | – | `ExpenseGroup` |
| **Split** | POST | /command/groups/{groupId}/members | `groupId` path | `AddMemberRequest` | `GroupMember` |
| **Query** | GET | /query/groups/{groupId}/members | `groupId` path | – | `[GroupMember]` |
| **Split** | POST | /command/groups/{groupId}/expenses | `groupId` path | `CreateSharedExpenseRequest` | `SharedExpense` |
| **Query** | GET | /query/groups/{groupId}/expenses | `groupId` path | – | `[SharedExpense]` |
| **Query** | GET | /query/groups/{groupId}/balances | `groupId` path | – | `GroupBalanceResponse` |
| **Split** | POST | /command/groups/{groupId}/settle | `groupId` path, `fromUserId` query, `toUserId` query, `X-Idempotency-Key` header | – | `{ message, settlementId }` |
| **Split** | POST | /command/groups/{groupId}/settle-plan | `groupId` path, `X-Idempotency-Key` header | `{ currency, all: false, payments: [{ fromUserId, toUserId, amount }] }` (exactly one payment) | `{ settlementIds }` |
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
