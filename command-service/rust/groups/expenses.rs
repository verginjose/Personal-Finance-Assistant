use super::EXPENSE_COLS;
use super::SPLIT_COLS;
use super::balance::require_group_currency;
use super::helpers::{
    Notice, actor, expense_json, lock_group, log_activity, members, require_accepted_member,
    send_notices,
};
use super::models::{ExpenseRequest, ExpenseRow, GroupRow, MemberRow, SplitRow};
use super::personal_entries::{create_personal_transactions, delete_personal_transactions};
use super::splits::{insert_splits, receipt_owned};
use crate::format::parse_amount;
use crate::notifications::changes::ChangeEvent;
use crate::{App, JsonBody, Result, notifications};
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
    pub(crate) changes: Vec<(Uuid, ChangeEvent)>,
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
    let notices = if split_type == "SETTLEMENT" {
        Vec::new()
    } else {
        let recipient_message =
            expense_action_message(&actor_row.name, "added", &description, amount, currency, &g);
        splits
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
            .collect()
    };
    let mut change_users = affected.clone();
    change_users.push(user);
    let entity_name = if split_type == "SETTLEMENT" {
        "group-settlement"
    } else {
        "group-expense"
    };
    let changes = notifications::record_change(
        tx,
        &change_users,
        entity_name,
        "create",
        &expense.id.to_string(),
        Some(group_id),
        Some(expense.revision),
        None,
    )
    .await?;
    Ok(ExpenseOutcome {
        expense_id: expense.id,
        json: expense_with_splits(&expense, &splits, user),
        evict_users,
        affected,
        notices,
        changes,
    })
}

pub(crate) async fn apply_outcome(a: &App, group_id: i64, outcome: ExpenseOutcome) {
    cache::evict_users(a, &outcome.evict_users).await;
    cache::evict_group(a, group_id, &outcome.affected).await;
    send_notices(a, outcome.notices).await;
    a.events.publish_changes(outcome.changes).await;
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
        let mut change_users = affected.clone();
        change_users.push(user);
        let changes = notifications::record_change(
            &mut tx,
            &change_users,
            "group-expense",
            "update",
            &expense_id.to_string(),
            Some(group_id),
            Some(expense.revision),
            key,
        )
        .await?;
        let response = expense_json(&expense);
        idempotency::finish(&mut tx, user, key, &response).await?;
        crate::entries::outbox(&mut tx, user, "GROUP_CACHE", group_id).await?;
        tx.commit().await?;
        cache::evict_users(&a, &users).await;
        cache::evict_group(&a, group_id, &affected).await;
        a.events.publish_changes(changes).await;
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
    let old_payer_name = all
        .iter()
        .find(|m| m.user_id == old.paid_by)
        .map(|m| m.name.as_str())
        .unwrap_or("someone");
    let changes = expense_update_changes(
        &old,
        &expense,
        old_payer_name,
        &payer_name,
        &old_splits,
        &splits,
    );
    let activity_message = if changes.is_empty() {
        format!(
            "@{} updated expense \"{}\" ({} {})",
            actor_row.name,
            description,
            amount.normalize(),
            currency
        )
    } else {
        format!(
            "@{} updated expense \"{}\": {}",
            actor_row.name,
            old.description,
            changes.join(", ")
        )
    };
    log_activity(
        &mut tx,
        group_id,
        user,
        &actor_row.name,
        "EXPENSE_UPDATED",
        &activity_message,
        expense_id,
    )
    .await?;
    let affected: Vec<Uuid> = all.iter().map(|m| m.user_id).collect();
    let update_message = expense_update_message(&actor_row.name, &old, &expense, &g, &changes);
    let notices: Vec<Notice> = splits
        .iter()
        .chain(old_splits.iter())
        .filter(|s| s.user_id != user && s.amount > Decimal::ZERO)
        .map(|s| s.user_id)
        .collect::<HashSet<_>>()
        .into_iter()
        .map(|u| {
            Notice::new(
                u,
                group_id,
                "expense-updated",
                update_message.clone(),
                "INFO",
            )
        })
        .collect();
    let mut change_users = affected.clone();
    change_users.push(user);
    for split in old_splits.iter().chain(splits.iter()) {
        change_users.push(split.user_id);
    }
    let change_events = notifications::record_change(
        &mut tx,
        &change_users,
        "group-expense",
        "update",
        &expense_id.to_string(),
        Some(group_id),
        Some(expense.revision),
        key,
    )
    .await?;
    let response = expense_with_splits(&expense, &splits, user);
    idempotency::finish(&mut tx, user, key, &response).await?;
    crate::entries::outbox(&mut tx, user, "GROUP_CACHE", group_id).await?;
    tx.commit().await?;
    evict_users.extend(splits.iter().map(|s| s.user_id));
    evict_users.push(paid_by);
    cache::evict_users(&a, &evict_users).await;
    cache::evict_group(&a, group_id, &affected).await;
    send_notices(&a, notices).await;
    a.events.publish_changes(change_events).await;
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
    let g = lock_group(&mut tx, group_id).await?;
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
    let delete_message = expense_action_message(
        &actor_row.name,
        "deleted",
        &expense.description,
        expense.amount,
        &expense.currency,
        &g,
    );
    let notices: Vec<Notice> = splits
        .iter()
        .filter(|s| s.user_id != user && s.amount > Decimal::ZERO)
        .map(|s| s.user_id)
        .collect::<HashSet<_>>()
        .into_iter()
        .map(|u| {
            Notice::new(
                u,
                group_id,
                "expense-deleted",
                delete_message.clone(),
                "INFO",
            )
        })
        .collect();
    let mut change_users = affected.clone();
    change_users.push(user);
    for split in &splits {
        change_users.push(split.user_id);
    }
    let change_events = notifications::record_change(
        &mut tx,
        &change_users,
        "group-expense",
        "delete",
        &expense_id.to_string(),
        Some(group_id),
        Some(expense.revision),
        key,
    )
    .await?;
    let response = json!({"message":"Expense deleted successfully"});
    idempotency::finish(&mut tx, user, key, &response).await?;
    crate::entries::outbox(&mut tx, user, "GROUP_CACHE", group_id).await?;
    tx.commit().await?;
    evict_users.extend(splits.iter().map(|s| s.user_id));
    evict_users.push(expense.paid_by);
    cache::evict_users(&a, &evict_users).await;
    cache::evict_group(&a, group_id, &affected).await;
    send_notices(&a, notices).await;
    a.events.publish_changes(change_events).await;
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

fn expense_action_message(
    actor: &str,
    verb: &str,
    description: &str,
    amount: Decimal,
    currency: &str,
    group: &GroupRow,
) -> String {
    if group.is_friend {
        format!(
            "{actor} {verb} \"{description}\" ({} {currency})",
            amount.normalize()
        )
    } else {
        format!(
            "{actor} {verb} \"{description}\" ({} {currency}) in {}",
            amount.normalize(),
            group.name
        )
    }
}

fn expense_update_changes(
    old: &ExpenseRow,
    new: &ExpenseRow,
    old_payer: &str,
    new_payer: &str,
    old_splits: &[SplitRow],
    new_splits: &[SplitRow],
) -> Vec<String> {
    let mut changes = Vec::new();
    if old.description != new.description {
        changes.push(format!("renamed to \"{}\"", new.description));
    }
    if old.amount != new.amount || old.currency != new.currency {
        changes.push(format!(
            "amount {} {} → {} {}",
            old.amount.normalize(),
            old.currency,
            new.amount.normalize(),
            new.currency
        ));
    }
    if old.paid_by != new.paid_by {
        changes.push(format!("payer {old_payer} → {new_payer}"));
    }
    if old.expense_category != new.expense_category
        && let Some(cat) = new.expense_category.as_deref()
    {
        changes.push(format!("category {cat}"));
    }
    let old_date = old.expense_date.map(|d| d.date());
    let new_date = new.expense_date.map(|d| d.date());
    if old_date != new_date
        && let Some(date) = new_date
    {
        changes.push(format!("date {date}"));
    }
    let mut prev_shares: Vec<(Uuid, Decimal)> = old_splits
        .iter()
        .map(|s| (s.user_id, s.amount.normalize()))
        .collect();
    let mut next_shares: Vec<(Uuid, Decimal)> = new_splits
        .iter()
        .map(|s| (s.user_id, s.amount.normalize()))
        .collect();
    prev_shares.sort_by_key(|(id, _)| *id);
    next_shares.sort_by_key(|(id, _)| *id);
    if old.split_type != new.split_type || prev_shares != next_shares {
        changes.push("split updated".into());
    }
    if old.receipt_url != new.receipt_url {
        changes.push(if new.receipt_url.is_some() {
            "receipt updated".into()
        } else {
            "receipt removed".into()
        });
    }
    changes
}

fn expense_update_message(
    actor: &str,
    old: &ExpenseRow,
    new: &ExpenseRow,
    group: &GroupRow,
    changes: &[String],
) -> String {
    let place = if group.is_friend {
        String::new()
    } else {
        format!(" in {}", group.name)
    };
    if changes.is_empty() {
        format!(
            "{actor} updated \"{}\" ({} {}){place}",
            new.description,
            new.amount.normalize(),
            new.currency
        )
    } else {
        format!(
            "{actor} updated \"{}\"{place}: {}",
            old.description,
            changes.join(", ")
        )
    }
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

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::NaiveDate;

    fn sample_group(is_friend: bool) -> GroupRow {
        let now = NaiveDate::from_ymd_opt(2026, 12, 19)
            .unwrap()
            .and_hms_opt(12, 0, 0)
            .unwrap();
        GroupRow {
            id: 5,
            name: "Trip".into(),
            description: None,
            created_by: Uuid::nil(),
            currency: "INR".into(),
            created_at: now,
            is_deleted: false,
            is_friend,
        }
    }

    fn sample_expense(desc: &str, amount: i64, paid_by: Uuid) -> ExpenseRow {
        let now = NaiveDate::from_ymd_opt(2026, 12, 19)
            .unwrap()
            .and_hms_opt(12, 0, 0)
            .unwrap();
        ExpenseRow {
            revision: 1,
            id: 10,
            group_id: 5,
            description: desc.into(),
            amount: Decimal::from(amount),
            currency: "INR".into(),
            paid_by,
            created_by: Some(paid_by),
            split_type: "EQUAL".into(),
            expense_category: Some("FOOD".into()),
            expense_date: Some(now),
            created_at: now,
            receipt_url: None,
        }
    }

    fn sample_split(user_id: Uuid, amount: i64) -> SplitRow {
        SplitRow {
            id: 1,
            shared_expense_id: 10,
            user_id,
            user_name: None,
            amount: Decimal::from(amount),
            is_settled: false,
            settled_at: None,
        }
    }

    #[test]
    fn expense_update_message_describes_specific_changes() {
        let u1 = Uuid::from_u128(1);
        let u2 = Uuid::from_u128(2);
        let old = sample_expense("Dinner", 500, u1);
        let mut updated = sample_expense("Team Dinner", 650, u2);
        updated.split_type = "EXACT".into();
        let changes = expense_update_changes(
            &old,
            &updated,
            "Alice",
            "Bob",
            &[sample_split(u1, 250), sample_split(u2, 250)],
            &[sample_split(u1, 300), sample_split(u2, 350)],
        );
        let msg = expense_update_message("Alice", &old, &updated, &sample_group(false), &changes);
        assert_eq!(
            msg,
            "Alice updated \"Dinner\" in Trip: renamed to \"Team Dinner\", amount 500 INR → 650 INR, payer Alice → Bob, split updated"
        );
    }

    #[test]
    fn expense_action_message_omits_group_name_for_friends() {
        assert_eq!(
            expense_action_message(
                "Alice",
                "added",
                "Coffee",
                Decimal::from(180),
                "INR",
                &sample_group(true)
            ),
            "Alice added \"Coffee\" (180 INR)"
        );
        assert_eq!(
            expense_action_message(
                "Alice",
                "deleted",
                "Coffee",
                Decimal::from(180),
                "INR",
                &sample_group(false)
            ),
            "Alice deleted \"Coffee\" (180 INR) in Trip"
        );
    }

    #[test]
    fn expense_revision_header_and_conflict_checks_handle_zero_and_mismatch() {
        let mut headers = HeaderMap::new();
        assert_eq!(expense_revision(&headers).unwrap(), None);

        headers.insert("x-expense-revision", "0".parse().unwrap());
        assert_eq!(expense_revision(&headers).unwrap(), Some(0));

        headers.insert("x-expense-revision", "7".parse().unwrap());
        assert_eq!(expense_revision(&headers).unwrap(), Some(7));

        headers.insert("x-expense-revision", "-1".parse().unwrap());
        assert!(expense_revision(&headers).is_err());

        headers.insert("x-expense-revision", "abc".parse().unwrap());
        assert!(expense_revision(&headers).is_err());

        let mut expense = sample_expense("Dinner", 500, Uuid::from_u128(1));
        expense.revision = 0;
        assert!(check_revision(&expense, None).is_ok());
        assert!(check_revision(&expense, Some(0)).is_ok());
        let err = check_revision(&expense, Some(1)).unwrap_err();
        assert_eq!(err.0, StatusCode::CONFLICT);

        expense.revision = 8;
        assert!(check_revision(&expense, Some(8)).is_ok());
        let stale = check_revision(&expense, Some(7)).unwrap_err();
        assert_eq!(stale.0, StatusCode::CONFLICT);
    }
}
