use super::EXPENSE_COLS;
use super::SPLIT_COLS;
use super::balance::require_group_currency;
use super::helpers::{
    Notice, actor, expense_json, lock_group, log_activity, members, require_accepted_member,
    send_notices,
};
use super::models::{ExpenseRequest, ExpenseRow, MemberRow, SplitRow};
use super::personal_entries::{create_personal_transactions, delete_personal_transactions};
use super::splits::{insert_splits, receipt_owned};
use crate::format::parse_amount;
use crate::{App, JsonBody, Result};
use crate::{bad, cache, forbidden, idempotency, not_found};
use axum::{
    Json,
    extract::{Path, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use chrono::NaiveDateTime;
use rust_decimal::Decimal;
use serde_json::{Value, json};
use sqlx::{Postgres, Transaction};
use std::collections::HashSet;
use uuid::Uuid;

struct NewExpense<'a> {
    group: i64,
    created_by: Uuid,
    description: &'a str,
    amount: Decimal,
    currency: &'a str,
    paid_by: Uuid,
    split_type: &'a str,
    category: Option<&'a str>,
    date: Option<NaiveDateTime>,
    receipt: Option<&'a str>,
}

async fn insert_expense_row(
    tx: &mut Transaction<'_, Postgres>,
    expense: NewExpense<'_>,
) -> Result<ExpenseRow> {
    Ok(sqlx::query_as::<_, ExpenseRow>(&format!(
        "INSERT INTO groups.shared_expenses \
         (group_id,description,amount,currency,paid_by,split_type,expense_category,\
          expense_date,created_at,receipt_url,created_by) \
         VALUES ($1,$2,$3,$4,$5,$6,$7,COALESCE($8::timestamp,now()),now(),$9,$10) \
         RETURNING {EXPENSE_COLS}"
    ))
    .bind(expense.group)
    .bind(expense.description)
    .bind(expense.amount)
    .bind(expense.currency)
    .bind(expense.paid_by)
    .bind(expense.split_type)
    .bind(expense.category)
    .bind(expense.date)
    .bind(expense.receipt)
    .bind(expense.created_by)
    .fetch_one(&mut **tx)
    .await?)
}

pub(crate) struct ExpenseOutcome {
    pub(super) expense_id: i64,
    pub(crate) json: Value,
    pub(crate) evict_users: Vec<Uuid>,
    pub(crate) affected: Vec<Uuid>,
    pub(crate) notices: Vec<Notice>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum ExpenseSource {
    Manual,
    SplitwiseImport,
}

pub(super) async fn add_expense_core(
    tx: &mut Transaction<'_, Postgres>,
    group_id: i64,
    body: &ExpenseRequest,
    user: Uuid,
    source: ExpenseSource,
) -> Result<ExpenseOutcome> {
    let g = lock_group(tx, group_id).await?;
    let actor_row = require_accepted_member(tx, group_id, user).await?;
    let all = members(tx, group_id).await?;
    if g.is_friend && (all.len() != 2 || all.iter().any(|m| m.status != "ACCEPTED")) {
        return Err(forbidden(
            "Accept the friend request before adding expenses",
        ));
    }
    let paid_by = body.paid_by.ok_or_else(|| bad("paidBy is required"))?;
    if !all
        .iter()
        .any(|m| m.user_id == paid_by && m.status == "ACCEPTED")
    {
        return Err(forbidden("Payer must be an accepted group member"));
    }
    let description = body
        .description
        .clone()
        .unwrap_or_default()
        .trim()
        .to_string();
    if description.is_empty() {
        return Err(bad("Description is required"));
    }
    if description.chars().count() > 100 {
        return Err(bad("Description cannot exceed 100 characters"));
    }
    let amount = parse_amount(
        body.amount
            .as_ref()
            .ok_or_else(|| bad("Amount is required"))?,
    )?;
    if amount <= Decimal::ZERO {
        return Err(bad("Amount must be greater than zero"));
    }
    let split_type = body
        .split_type
        .clone()
        .unwrap_or_else(|| "EQUAL".into())
        .to_uppercase();
    if !["EQUAL", "PERCENTAGE", "EXACT", "SETTLEMENT"].contains(&split_type.as_str()) {
        return Err(bad("Invalid split type"));
    }
    let currency = body.currency.as_deref().unwrap_or(&g.currency);
    if currency != g.currency {
        return Err(bad("Use the currency set for this group"));
    }
    require_group_currency(tx, &g).await?;
    receipt_owned(body.receipt_url.as_deref(), user)?;
    let category = body
        .expense_category
        .clone()
        .map(|c| c.to_uppercase())
        .filter(|c| crate::entries::valid_category(c));

    if split_type != "SETTLEMENT" && category.as_deref() == Some("SETTLEMENT") {
        return Err(bad("Settlement category is reserved for payments"));
    }

    let expense = insert_expense_row(
        tx,
        NewExpense {
            group: group_id,
            created_by: user,
            description: &description,
            amount,
            currency,
            paid_by,
            split_type: &split_type,
            category: category.as_deref(),
            date: body
                .expense_date
                .as_deref()
                .map(crate::datetime)
                .transpose()?,
            receipt: body.receipt_url.as_deref(),
        },
    )
    .await?;
    if expense.amount != amount {
        return Err(crate::server_error(
            "Stored expense does not match the requested amount",
        ));
    }
    let splits = insert_splits(tx, &expense, &all, body).await?;
    if split_type == "SETTLEMENT" {
        let mut recipients = splits.iter().filter(|split| split.amount > Decimal::ZERO);
        let recipient = recipients.next().filter(|split| split.user_id != paid_by);
        if recipient.is_none() || recipients.next().is_some() {
            return Err(bad("Settlement requires one distinct recipient"));
        }
        // Splitwise import checks group admin access in the same transaction.
        if source == ExpenseSource::Manual
            && user != paid_by
            && recipient.is_some_and(|split| split.user_id != user)
        {
            return Err(forbidden("Only a settlement counterparty can record it"));
        }
    }
    // Per-member personal transactions are materialised asynchronously by the
    // outbox worker (fanout_expense) so the request only pays for the shared
    // expense + splits instead of the O(members) fan-out. The event is written
    // in this transaction, so the work is durable if the request later fails.
    crate::entries::outbox(tx, user, "FANOUT", expense.id).await?;

    let (kind, message) = if split_type == "SETTLEMENT" {
        (
            "SETTLEMENT_RECORDED",
            format!("@{} recorded payment: {}", actor_row.name, description),
        )
    } else {
        (
            "EXPENSE_ADDED",
            format!(
                "@{} added expense \"{}\" ({} {})",
                actor_row.name,
                description,
                amount.normalize(),
                currency
            ),
        )
    };
    log_activity(
        tx,
        group_id,
        user,
        &actor_row.name,
        kind,
        &message,
        expense.id,
    )
    .await?;

    let affected: Vec<Uuid> = all.iter().map(|m| m.user_id).collect();
    let mut evict_users: Vec<Uuid> = splits
        .iter()
        .filter(|s| s.amount > Decimal::ZERO)
        .map(|s| s.user_id)
        .collect();
    evict_users.push(paid_by);
    let recipient_message = format!("{} added a new expense: {description}", actor_row.name);
    let notices = splits
        .iter()
        .filter(|s| s.user_id != user && s.amount > Decimal::ZERO)
        .map(|s| s.user_id)
        .collect::<HashSet<_>>()
        .into_iter()
        .map(|u| {
            Notice::new(
                u,
                group_id,
                "expense-added",
                recipient_message.clone(),
                "INFO",
            )
        })
        .collect();
    Ok(ExpenseOutcome {
        expense_id: expense.id,
        json: expense_with_splits(&expense, &splits, user),
        evict_users,
        affected,
        notices,
    })
}

pub(crate) async fn apply_outcome(a: &App, group_id: i64, outcome: ExpenseOutcome) {
    cache::evict_users(a, &outcome.evict_users).await;
    cache::evict_group(a, group_id, &outcome.affected).await;
    send_notices(a, outcome.notices).await;
}

pub(crate) async fn add_expense(
    State(a): State<App>,
    h: HeaderMap,
    Path(group_id): Path<i64>,
    JsonBody(body): JsonBody<ExpenseRequest>,
) -> Result<Response> {
    let user = actor(&h)?;
    if body
        .split_type
        .as_deref()
        .is_some_and(|kind| kind.eq_ignore_ascii_case("SETTLEMENT"))
    {
        return Err(bad("Use the settlement endpoint to record a payment"));
    }
    let key = idempotency::online_key(&h)?;
    let mut tx = a.db.begin().await?;
    if let Some(response) = idempotency::claim(
        &mut tx,
        user,
        key,
        "group.expense.create",
        &(group_id, &body),
    )
    .await?
    {
        lock_group(&mut tx, group_id).await?;
        require_accepted_member(&mut tx, group_id, user).await?;
        tx.commit().await?;
        return Ok((StatusCode::CREATED, Json(response)).into_response());
    }
    let outcome = add_expense_core(&mut tx, group_id, &body, user, ExpenseSource::Manual).await?;
    let json = outcome.json.clone();
    idempotency::finish(&mut tx, user, key, &json).await?;
    tx.commit().await?;
    apply_outcome(&a, group_id, outcome).await;
    Ok((StatusCode::CREATED, Json(json)).into_response())
}

pub(crate) async fn update_expense(
    State(a): State<App>,
    h: HeaderMap,
    Path((group_id, expense_id)): Path<(i64, i64)>,
    JsonBody(body): JsonBody<ExpenseRequest>,
) -> Result<Response> {
    let user = actor(&h)?;
    let key = idempotency::online_key(&h)?;
    let revision = expense_revision(&h)?;
    let mut tx = a.db.begin().await?;
    let replay = if let Some(revision) = revision {
        idempotency::claim(
            &mut tx,
            user,
            key,
            "group.expense.update",
            &(group_id, expense_id, &body, revision),
        )
        .await?
    } else {
        idempotency::claim(
            &mut tx,
            user,
            key,
            "group.expense.update",
            &(group_id, expense_id, &body),
        )
        .await?
    };
    let g = lock_group(&mut tx, group_id).await?;
    let actor_row = require_accepted_member(&mut tx, group_id, user).await?;
    if let Some(response) = replay {
        tx.commit().await?;
        return Ok(Json(response).into_response());
    }
    let all = members(&mut tx, group_id).await?;
    let old = sqlx::query_as::<_, ExpenseRow>(&format!(
        "SELECT {EXPENSE_COLS} FROM groups.shared_expenses WHERE id=$1 AND group_id=$2 FOR UPDATE"
    ))
    .bind(expense_id)
    .bind(group_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| not_found(&format!("Expense {expense_id} not found")))?;
    require_expense_editor(&actor_row, &old)?;
    check_revision(&old, revision)?;
    if old.split_type == "SETTLEMENT" {
        return Err(bad("Settlements cannot be edited"));
    }
    // Category corrections keep the original splits, settlements, receipt and ledger IDs.
    if let Some(category) = body.expense_category.as_deref()
        && body.description.is_none()
        && body.amount.is_none()
        && body.currency.is_none()
        && body.paid_by.is_none()
        && body.split_type.is_none()
        && body.participants.is_none()
        && body.expense_date.is_none()
        && body.split_details.is_none()
        && body.receipt_url.is_none()
    {
        let category = category.to_uppercase();
        if !crate::entries::valid_category(&category) || category == "SETTLEMENT" {
            return Err(bad("Invalid expense category"));
        }
        if old.expense_category.as_deref() == Some(category.as_str()) {
            let response = expense_json(&old);
            idempotency::finish(&mut tx, user, key, &response).await?;
            tx.commit().await?;
            return Ok(Json(response).into_response());
        }
        let expense = sqlx::query_as::<_, ExpenseRow>(&format!(
            "UPDATE groups.shared_expenses SET expense_category=$2,revision=revision+1 WHERE id=$1 RETURNING {EXPENSE_COLS}"
        ))
        .bind(expense_id)
        .bind(&category)
        .fetch_one(&mut *tx)
        .await?;
        let users: Vec<Uuid> = sqlx::query_scalar(
            "UPDATE finance.transaction_entries t SET category=$2,updated_at=now()
             FROM groups.expense_transaction_links l
             WHERE l.shared_expense_id=$1 AND l.transaction_entry_id=t.id AND t.deleted_at IS NULL
             RETURNING t.user_id",
        )
        .bind(expense_id)
        .bind(&category)
        .fetch_all(&mut *tx)
        .await?;
        log_activity(
            &mut tx,
            group_id,
            user,
            &actor_row.name,
            "EXPENSE_UPDATED",
            &format!(
                "@{} changed the category for \"{}\"",
                actor_row.name, expense.description
            ),
            expense_id,
        )
        .await?;
        let affected = all.iter().map(|member| member.user_id).collect::<Vec<_>>();
        let response = expense_json(&expense);
        idempotency::finish(&mut tx, user, key, &response).await?;
        crate::entries::outbox(&mut tx, user, "GROUP_CACHE", group_id).await?;
        tx.commit().await?;
        cache::evict_users(&a, &users).await;
        cache::evict_group(&a, group_id, &affected).await;
        return Ok(Json(response).into_response());
    }
    let paid_by = body.paid_by.ok_or_else(|| bad("paidBy is required"))?;
    if !all
        .iter()
        .any(|m| m.user_id == paid_by && m.status == "ACCEPTED")
    {
        return Err(forbidden("Payer must be an accepted group member"));
    }
    let old_splits = sqlx::query_as::<_, SplitRow>(&format!(
        "SELECT {SPLIT_COLS} FROM groups.expense_splits WHERE shared_expense_id=$1"
    ))
    .bind(expense_id)
    .fetch_all(&mut *tx)
    .await?;
    if old_splits
        .iter()
        .any(|s| s.is_settled && s.user_id != old.paid_by)
    {
        return Err(bad("Cannot edit an expense with recorded settlements"));
    }
    let mut evict_users = delete_personal_transactions(&mut tx, expense_id).await?;
    sqlx::query("DELETE FROM groups.expense_splits WHERE shared_expense_id=$1")
        .bind(expense_id)
        .execute(&mut *tx)
        .await?;

    let description = body
        .description
        .clone()
        .unwrap_or_default()
        .trim()
        .to_string();
    if description.is_empty() {
        return Err(bad("Description is required"));
    }
    if description.chars().count() > 100 {
        return Err(bad("Description cannot exceed 100 characters"));
    }
    let amount = parse_amount(
        body.amount
            .as_ref()
            .ok_or_else(|| bad("Amount is required"))?,
    )?;
    if amount <= Decimal::ZERO {
        return Err(bad("Amount must be greater than zero"));
    }
    let split_type = body
        .split_type
        .clone()
        .unwrap_or_else(|| "EQUAL".into())
        .to_uppercase();
    if !["EQUAL", "PERCENTAGE", "EXACT"].contains(&split_type.as_str()) {
        return Err(bad("Invalid split type"));
    }
    let currency = body.currency.as_deref().unwrap_or(&g.currency);
    if currency != g.currency {
        return Err(bad("Use the currency set for this group"));
    }
    require_group_currency(&mut tx, &g).await?;
    if body.receipt_url != old.receipt_url {
        receipt_owned(body.receipt_url.as_deref(), user)?;
    }
    let category = body
        .expense_category
        .clone()
        .map(|c| c.to_uppercase())
        .filter(|c| crate::entries::valid_category(c))
        .or(old.expense_category.clone());

    if category.as_deref() == Some("SETTLEMENT") {
        return Err(bad("Settlement category is reserved for payments"));
    }

    let expense = sqlx::query_as::<_, ExpenseRow>(&format!(
        "UPDATE groups.shared_expenses SET description=$2,amount=$3,currency=$4,paid_by=$5,\
         split_type=$6,expense_category=$7,expense_date=COALESCE($8::timestamp,expense_date),\
         receipt_url=$9,revision=revision+1 WHERE id=$1 RETURNING {EXPENSE_COLS}"
    ))
    .bind(expense_id)
    .bind(&description)
    .bind(amount)
    .bind(currency)
    .bind(paid_by)
    .bind(&split_type)
    .bind(&category)
    .bind(
        body.expense_date
            .as_deref()
            .map(crate::datetime)
            .transpose()?,
    )
    .bind(&body.receipt_url)
    .fetch_one(&mut *tx)
    .await?;
    if expense.amount != amount {
        return Err(crate::server_error(
            "Stored expense does not match the requested amount",
        ));
    }
    let splits = insert_splits(&mut tx, &expense, &all, &body).await?;
    let payer_name = all
        .iter()
        .find(|m| m.user_id == paid_by)
        .map(|m| m.name.clone())
        .unwrap_or_default();
    create_personal_transactions(&mut tx, &expense, &splits, &g.name, &payer_name).await?;
    log_activity(
        &mut tx,
        group_id,
        user,
        &actor_row.name,
        "EXPENSE_UPDATED",
        &format!(
            "@{} updated expense \"{}\" ({} {})",
            actor_row.name,
            description,
            amount.normalize(),
            currency
        ),
        expense_id,
    )
    .await?;
    let affected: Vec<Uuid> = all.iter().map(|m| m.user_id).collect();
    let notices: Vec<Notice> = splits
        .iter()
        .filter(|s| s.user_id != user && s.amount > Decimal::ZERO)
        .map(|s| {
            Notice::new(
                s.user_id,
                group_id,
                "expense-updated",
                format!("{} updated an expense: {description}", actor_row.name),
                "INFO",
            )
        })
        .collect();
    let response = expense_with_splits(&expense, &splits, user);
    idempotency::finish(&mut tx, user, key, &response).await?;
    crate::entries::outbox(&mut tx, user, "GROUP_CACHE", group_id).await?;
    tx.commit().await?;
    evict_users.extend(splits.iter().map(|s| s.user_id));
    evict_users.push(paid_by);
    cache::evict_users(&a, &evict_users).await;
    cache::evict_group(&a, group_id, &affected).await;
    send_notices(&a, notices).await;
    Ok(Json(response).into_response())
}

pub(crate) async fn delete_expense(
    State(a): State<App>,
    h: HeaderMap,
    Path((group_id, expense_id)): Path<(i64, i64)>,
) -> Result<Response> {
    let user = actor(&h)?;
    let key = idempotency::online_key(&h)?;
    let revision = expense_revision(&h)?;
    let mut tx = a.db.begin().await?;
    let replay = if let Some(revision) = revision {
        idempotency::claim(
            &mut tx,
            user,
            key,
            "group.expense.delete",
            &(group_id, expense_id, revision),
        )
        .await?
    } else {
        idempotency::claim(
            &mut tx,
            user,
            key,
            "group.expense.delete",
            &(group_id, expense_id),
        )
        .await?
    };
    lock_group(&mut tx, group_id).await?;
    let actor_row = require_accepted_member(&mut tx, group_id, user).await?;
    if let Some(response) = replay {
        tx.commit().await?;
        return Ok(Json(response).into_response());
    }
    let all = members(&mut tx, group_id).await?;
    let expense = sqlx::query_as::<_, ExpenseRow>(&format!(
        "SELECT {EXPENSE_COLS} FROM groups.shared_expenses WHERE id=$1 AND group_id=$2 FOR UPDATE"
    ))
    .bind(expense_id)
    .bind(group_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| not_found(&format!("Expense {expense_id} not found")))?;
    require_expense_editor(&actor_row, &expense)?;
    check_revision(&expense, revision)?;
    let splits = sqlx::query_as::<_, SplitRow>(&format!(
        "SELECT {SPLIT_COLS} FROM groups.expense_splits WHERE shared_expense_id=$1"
    ))
    .bind(expense_id)
    .fetch_all(&mut *tx)
    .await?;
    if splits
        .iter()
        .any(|s| s.is_settled && s.user_id != expense.paid_by)
    {
        return Err(bad("Cannot delete an expense with recorded settlements"));
    }
    super::splitwise::release_imported_row(&mut tx, group_id, expense_id).await?;
    let mut evict_users = delete_personal_transactions(&mut tx, expense_id).await?;
    sqlx::query("DELETE FROM groups.expense_splits WHERE shared_expense_id=$1")
        .bind(expense_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM groups.shared_expenses WHERE id=$1")
        .bind(expense_id)
        .execute(&mut *tx)
        .await?;
    log_activity(
        &mut tx,
        group_id,
        user,
        &actor_row.name,
        "EXPENSE_DELETED",
        &format!(
            "@{} deleted expense \"{}\" ({} {})",
            actor_row.name,
            expense.description,
            expense.amount.normalize(),
            expense.currency
        ),
        expense_id,
    )
    .await?;
    let affected: Vec<Uuid> = all.iter().map(|m| m.user_id).collect();
    let response = json!({"message":"Expense deleted successfully"});
    idempotency::finish(&mut tx, user, key, &response).await?;
    crate::entries::outbox(&mut tx, user, "GROUP_CACHE", group_id).await?;
    tx.commit().await?;
    evict_users.extend(splits.iter().map(|s| s.user_id));
    evict_users.push(expense.paid_by);
    cache::evict_users(&a, &evict_users).await;
    cache::evict_group(&a, group_id, &affected).await;
    Ok(Json(response).into_response())
}

fn require_expense_editor(member: &MemberRow, expense: &ExpenseRow) -> Result<()> {
    if member.role.as_deref() == Some("ADMIN")
        || member.user_id == expense.paid_by
        || expense.created_by == Some(member.user_id)
    {
        return Ok(());
    }
    Err(forbidden(
        "Only the expense creator, payer or a group admin can edit or delete it",
    ))
}

fn expense_revision(headers: &HeaderMap) -> Result<Option<i64>> {
    headers
        .get("x-expense-revision")
        .map(|value| {
            let revision = value
                .to_str()
                .ok()
                .and_then(|v| v.parse::<i64>().ok())
                .filter(|v| *v >= 0)
                .ok_or_else(|| bad("Invalid X-Expense-Revision"))?;
            Ok(revision)
        })
        .transpose()
}

fn check_revision(expense: &ExpenseRow, expected: Option<i64>) -> Result<()> {
    if expected.is_some_and(|revision| revision != expense.revision) {
        return Err(crate::Error(
            StatusCode::CONFLICT,
            "This shared expense changed on the server. Review it before applying your changes."
                .into(),
        ));
    }
    Ok(())
}

fn expense_with_splits(expense: &ExpenseRow, splits: &[SplitRow], viewer: Uuid) -> Value {
    let mut response = expense_json(expense);
    response["splits"] = json!(splits.iter().map(|split| json!({
        "userId":split.user_id,"userName":split.user_name,"amount":crate::money(split.amount),
        "isSettled":split.is_settled
    })).collect::<Vec<_>>());
    response["myShare"] = crate::money(
        splits
            .iter()
            .filter(|s| s.user_id == viewer)
            .map(|s| s.amount)
            .sum(),
    );
    response
}
