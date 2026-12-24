use super::ENTRY_COLS;
use super::models::{EntryRequest, EntryRow, Validated};
use super::validation::{group_link_exists, outbox, reportable, validate, validate_patched};
use crate::{App, Result, bad, forbidden, illegal_state, money, not_found, notifications, ts};
use crate::{cache, format::parse_amount, idempotency, subscriptions};
use axum::http::StatusCode;
use chrono::{NaiveDateTime, Utc};
use rust_decimal::Decimal;
use serde_json::Value;
use serde_json::json;
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

fn initial_schedule(
    immediate_anchor: NaiveDateTime,
    cutoff: NaiveDateTime,
    period: Option<&str>,
) -> Result<Option<NaiveDateTime>> {
    period
        .map(|period| {
            crate::schedule::after(immediate_anchor.date(), cutoff.date(), period)
                .and_then(|date| date.and_hms_opt(0, 0, 0))
                .ok_or_else(|| bad("Recurring schedule is outside the supported calendar"))
        })
        .transpose()
}

pub(crate) async fn insert(
    tx: &mut Transaction<'_, Postgres>,
    user: Uuid,
    v: &Validated,
) -> Result<EntryRow> {
    let created = v.created_at.unwrap_or_else(|| Utc::now().naive_utc());
    let next = initial_schedule(created, created, v.period.as_deref())?;
    let sql = format!(
        "INSERT INTO finance.transaction_entries \
         (user_id,name,amount,type,category,currency,description,created_at,updated_at,\
          recurring,recurring_period,next_run_date,receipt_url,transaction_kind,\
          original_transaction_id,subcategory) \
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now(),$9,$10,$11,$12,$13,$14,$15) \
         RETURNING {ENTRY_COLS}"
    );
    Ok(sqlx::query_as::<_, EntryRow>(&sql)
        .bind(user)
        .bind(&v.name)
        .bind(v.amount)
        .bind(&v.r#type)
        .bind(&v.category)
        .bind(&v.currency)
        .bind(&v.description)
        .bind(created)
        .bind(v.recurring)
        .bind(&v.period)
        .bind(next)
        .bind(&v.receipt_url)
        .bind(&v.kind)
        .bind(v.original_id)
        .bind(&v.subcategory)
        .fetch_one(&mut **tx)
        .await?)
}

pub async fn create(
    a: &App,
    user: Uuid,
    req: EntryRequest,
    idempotency_key: Option<&str>,
) -> Result<Value> {
    let key = idempotency_key;
    let mut tx = a.db.begin().await?;
    if let Some(response) = idempotency::claim(&mut tx, user, key, "entry.create", &req).await? {
        tx.commit().await?;
        cache::evict_users(a, &[user]).await;
        return Ok(response);
    }
    let v = validate(&mut tx, user, &req, None).await?;
    let row = insert(&mut tx, user, &v).await?;
    let response = mutation_response(&row, key);
    idempotency::finish(&mut tx, user, key, &response).await?;
    outbox(&mut tx, user, "CREATE", row.id).await?;
    let changes = notifications::record_change(
        &mut tx,
        &[user],
        "transaction",
        "create",
        &row.id.to_string(),
        None,
        None,
        key,
    )
    .await?;
    tx.commit().await?;

    if row.recurring && row.r#type == "EXPENSE" && reportable_text(&row) {
        detect_subscription(a, &row).await;
    }
    cache::evict_users(a, &[user]).await;
    a.events.publish_changes(changes).await;
    metrics::counter!("transactions.create.success").increment(1);
    tracing::info!(id = row.id, user = %user, recurring = row.recurring, "transaction created");
    Ok(response)
}

fn mutation_response(row: &EntryRow, key: Option<&str>) -> Value {
    let mut response = entry_response(row);
    if key.is_some_and(|key| key.starts_with("varavu-offline:")) {
        response["offlineAppliedVersion"] = response["updatedAt"].clone();
    }
    response
}

fn check_version(row: &EntryRow, version: Option<&str>) -> Result<()> {
    if let Some(version) = version {
        let expected = if version == "none" {
            None
        } else {
            Some(crate::format::datetime(version)?)
        };
        if row.updated_at != expected {
            return Err(crate::error::Error(
                StatusCode::CONFLICT,
                "This transaction changed on the server. Refresh it before applying your changes."
                    .into(),
            ));
        }
    }
    Ok(())
}

pub async fn create_bulk(
    a: &App,
    user: Uuid,
    reqs: Vec<EntryRequest>,
    key: Option<&str>,
) -> Result<Value> {
    let mut tx = a.db.begin().await?;
    if let Some(response) =
        idempotency::claim(&mut tx, user, key, "entry.bulk_create", &reqs).await?
    {
        tx.commit().await?;
        cache::evict_users(a, &[user]).await;
        return Ok(response);
    }
    let mut rows = Vec::new();
    for req in &reqs {
        if req.user_id != Some(user) {
            return Err(forbidden("Access denied: User ID mismatch"));
        }
        let v = validate(&mut tx, user, req, None).await?;
        rows.push(insert(&mut tx, user, &v).await?);
    }
    if let Some(first) = rows.first() {
        outbox(&mut tx, user, "CREATE", first.id).await?;
    }
    let response = Value::Array(rows.iter().map(entry_response).collect());
    idempotency::finish(&mut tx, user, key, &response).await?;
    let changes = notifications::record_change(
        &mut tx,
        &[user],
        "transaction",
        "create",
        "bulk",
        None,
        None,
        key,
    )
    .await?;
    tx.commit().await?;

    for row in &rows {
        if row.recurring && row.r#type == "EXPENSE" && reportable_text(row) {
            detect_subscription(a, row).await;
        }
    }
    cache::evict_users(a, &[user]).await;
    a.events.publish_changes(changes).await;
    metrics::counter!("transactions.create.success").increment(rows.len() as u64);
    tracing::info!(count = rows.len(), user = %user, "batch created transaction entries");
    Ok(response)
}

pub(crate) async fn detect_subscription(a: &App, row: &EntryRow) {
    reconcile_subscription(a, row.id, true).await;
}

async fn reconcile_subscription(a: &App, id: i64, newly_created: bool) {
    if let Err(e) = subscriptions::reconcile(&a.db, id, newly_created).await {
        tracing::warn!(error = %e, id, "subscription reconciliation failed");
    }
}

pub(crate) fn reportable_text(row: &EntryRow) -> bool {
    reportable(
        row.transaction_kind.as_deref().unwrap_or("STANDARD"),
        row.category.as_deref(),
    )
}

pub async fn update(
    a: &App,
    user: Uuid,
    req: EntryRequest,
    key: Option<&str>,
    version: Option<&str>,
) -> Result<Value> {
    let id = req.id.ok_or_else(|| bad("Transaction ID is required"))?;
    let mut tx = a.db.begin().await?;
    if let Some(response) =
        idempotency::claim(&mut tx, user, key, "entry.update", &(&req, version)).await?
    {
        tx.commit().await?;
        cache::evict_users(a, &[user]).await;
        return Ok(response);
    }
    let existing = sqlx::query_as::<_, EntryRow>(&format!(
        "SELECT {ENTRY_COLS} FROM finance.transaction_entries \
         WHERE id=$1 AND deleted_at IS NULL FOR UPDATE"
    ))
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| not_found(&format!("Transaction entry with ID {id} not found")))?;
    if existing.user_id != user {
        return Err(forbidden(
            "User is not authorized to update this transaction",
        ));
    }
    check_version(&existing, version)?;
    require_personal_entry(&mut tx, &existing).await?;
    require_no_recoveries(&mut tx, user, &existing).await?;

    let v = validate(&mut tx, user, &req, Some(id)).await?;
    if (v.currency != existing.currency || v.category.as_deref() != Some("GOAL"))
        && existing.category.as_deref() == Some("GOAL")
        && sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS (SELECT 1 FROM finance.transaction_goal_allocations WHERE transaction_id=$1)",
        )
        .bind(id)
        .fetch_one(&mut *tx)
        .await?
    {
        return Err(bad("A goal contribution must retain its goal currency and category"));
    }
    let created = v.created_at.unwrap_or(existing.created_at);
    let next = if v.recurring == existing.recurring
        && v.period == existing.recurring_period
        && created.date() == existing.created_at.date()
        && existing.next_run_date.is_some()
        && v.recurring
    {
        existing.next_run_date
    } else {
        initial_schedule(created, Utc::now().naive_utc(), v.period.as_deref())?
    };
    let diff = v.amount - existing.amount;
    let sql = format!(
        "UPDATE finance.transaction_entries SET name=$2,amount=$3,type=$4,category=$5,\
         currency=$6,description=$7,recurring=$8,recurring_period=$9,receipt_url=$10,\
         transaction_kind=$11,original_transaction_id=$12,subcategory=$13,\
         created_at=$14,next_run_date=$15,
         updated_at=greatest(clock_timestamp() AT TIME ZONE 'UTC',updated_at + interval '1 microsecond') \
         WHERE id=$1 RETURNING {ENTRY_COLS}"
    );
    let row = sqlx::query_as::<_, EntryRow>(&sql)
        .bind(id)
        .bind(&v.name)
        .bind(v.amount)
        .bind(&v.r#type)
        .bind(&v.category)
        .bind(&v.currency)
        .bind(&v.description)
        .bind(v.recurring)
        .bind(&v.period)
        .bind(&v.receipt_url)
        .bind(&v.kind)
        .bind(v.original_id)
        .bind(&v.subcategory)
        .bind(created)
        .bind(next)
        .fetch_one(&mut *tx)
        .await?;

    if diff != Decimal::ZERO {
        adjust_allocation(&mut tx, user, id, diff, true).await?;
    }
    let response = mutation_response(&row, key);
    idempotency::finish(&mut tx, user, key, &response).await?;
    outbox(&mut tx, user, "UPDATE", id).await?;
    let changes = notifications::record_change(
        &mut tx,
        &[user],
        "transaction",
        "update",
        &id.to_string(),
        None,
        None,
        key,
    )
    .await?;
    tx.commit().await?;
    if existing.recurring || row.recurring {
        reconcile_subscription(a, row.id, !existing.recurring && row.recurring).await;
    }
    cache::evict_users(a, &[user]).await;
    a.events.publish_changes(changes).await;
    tracing::info!(id, "transaction updated");
    Ok(response)
}

pub async fn patch_amount(
    a: &App,
    id: i64,
    user: Uuid,
    amount: Value,
    key: Option<&str>,
    version: Option<&str>,
) -> Result<Value> {
    let new_amount = parse_amount(&amount)?;
    if new_amount <= Decimal::ZERO {
        return Err(bad("Amount must be greater than zero"));
    }
    let mut tx = a.db.begin().await?;
    let fingerprint = (id, new_amount.to_string());
    // Preserve the fingerprint used for existing online keys.
    let previous = if let Some(version) = version {
        idempotency::claim(
            &mut tx,
            user,
            key,
            "entry.patch_amount",
            &(fingerprint, version),
        )
        .await?
    } else {
        idempotency::claim(&mut tx, user, key, "entry.patch_amount", &fingerprint).await?
    };
    if let Some(response) = previous {
        tx.commit().await?;
        cache::evict_users(a, &[user]).await;
        return Ok(response);
    }
    let existing = sqlx::query_as::<_, EntryRow>(&format!(
        "SELECT {ENTRY_COLS} FROM finance.transaction_entries \
         WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL FOR UPDATE"
    ))
    .bind(id)
    .bind(user)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| not_found(&format!("Transaction entry with ID {id} not found")))?;
    check_version(&existing, version)?;
    require_personal_entry(&mut tx, &existing).await?;
    require_no_recoveries(&mut tx, user, &existing).await?;
    validate_patched(&mut tx, user, &existing, new_amount).await?;

    let diff = new_amount - existing.amount;
    let row = sqlx::query_as::<_, EntryRow>(&format!(
        "UPDATE finance.transaction_entries SET amount=$2,
         updated_at=greatest(clock_timestamp() AT TIME ZONE 'UTC',updated_at + interval '1 microsecond') \
         WHERE id=$1 RETURNING {ENTRY_COLS}"
    ))
    .bind(id)
    .bind(new_amount)
    .fetch_one(&mut *tx)
    .await?;

    if diff != Decimal::ZERO {
        adjust_allocation(&mut tx, user, id, diff, true).await?;
    }
    let response = mutation_response(&row, key);
    idempotency::finish(&mut tx, user, key, &response).await?;
    outbox(&mut tx, user, "PATCH", id).await?;
    let changes = notifications::record_change(
        &mut tx,
        &[user],
        "transaction",
        "update",
        &id.to_string(),
        None,
        None,
        key,
    )
    .await?;
    tx.commit().await?;
    if existing.recurring {
        reconcile_subscription(a, row.id, false).await;
    }
    cache::evict_users(a, &[user]).await;
    a.events.publish_changes(changes).await;
    tracing::info!(id, "transaction amount patched");
    Ok(response)
}

pub async fn delete(
    a: &App,
    id: i64,
    user: Uuid,
    key: Option<&str>,
    version: Option<&str>,
) -> Result<()> {
    let mut tx = a.db.begin().await?;
    if idempotency::claim(&mut tx, user, key, "entry.delete", &(id, version))
        .await?
        .is_some()
    {
        tx.commit().await?;
        cache::evict_users(a, &[user]).await;
        return Ok(());
    }
    let was_recurring = delete_in_transaction(&mut tx, id, user, version).await?;
    idempotency::finish(
        &mut tx,
        user,
        key,
        &json!({"message": "Entry deleted successfully"}),
    )
    .await?;
    let changes = notifications::record_change(
        &mut tx,
        &[user],
        "transaction",
        "delete",
        &id.to_string(),
        None,
        None,
        key,
    )
    .await?;
    tx.commit().await?;
    if was_recurring {
        reconcile_subscription(a, id, false).await;
    }
    cache::evict_users(a, &[user]).await;
    a.events.publish_changes(changes).await;
    metrics::counter!("transactions.delete.success").increment(1);
    tracing::info!(id, user = %user, "transaction deleted");
    Ok(())
}

pub async fn delete_bulk(a: &App, user: Uuid, ids: &[i64], key: Option<&str>) -> Result<Value> {
    let mut tx = a.db.begin().await?;
    if let Some(response) =
        idempotency::claim(&mut tx, user, key, "entry.bulk_delete", &ids).await?
    {
        tx.commit().await?;
        cache::evict_users(a, &[user]).await;
        return Ok(response);
    }
    // Acquire entry locks in a consistent order across overlapping batches.
    // Apply deletions in request order so clients can remove recoveries first.
    sqlx::query(
        "SELECT id FROM finance.transaction_entries WHERE id = ANY($1)
         AND user_id=$2 AND deleted_at IS NULL ORDER BY id FOR UPDATE",
    )
    .bind(ids)
    .bind(user)
    .execute(&mut *tx)
    .await?;
    let mut recurring_ids = Vec::new();
    for &id in ids {
        if delete_in_transaction(&mut tx, id, user, None).await? {
            recurring_ids.push(id);
        }
    }
    let response = json!({"message": "Entries deleted successfully", "count": ids.len()});
    idempotency::finish(&mut tx, user, key, &response).await?;
    let changes = if ids.is_empty() {
        Vec::new()
    } else {
        notifications::record_change(
            &mut tx,
            &[user],
            "transaction",
            "delete",
            "bulk",
            None,
            None,
            key,
        )
        .await?
    };
    tx.commit().await?;
    for id in recurring_ids {
        reconcile_subscription(a, id, false).await;
    }
    if !ids.is_empty() {
        cache::evict_users(a, &[user]).await;
        a.events.publish_changes(changes).await;
        metrics::counter!("transactions.delete.success").increment(ids.len() as u64);
    }
    Ok(response)
}

async fn delete_in_transaction(
    tx: &mut Transaction<'_, Postgres>,
    id: i64,
    user: Uuid,
    version: Option<&str>,
) -> Result<bool> {
    let existing = sqlx::query_as::<_, EntryRow>(&format!(
        "SELECT {ENTRY_COLS} FROM finance.transaction_entries \
         WHERE id=$1 FOR UPDATE"
    ))
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(|| not_found(&format!("Transaction entry with ID {id} not found")))?;
    if existing.user_id != user {
        return Err(forbidden(
            "User is not authorized to delete this transaction",
        ));
    }
    if existing.deleted_at.is_some() {
        return Ok(false);
    }
    check_version(&existing, version)?;
    require_personal_entry(tx, &existing).await?;
    require_no_recoveries(tx, user, &existing).await?;
    adjust_allocation(tx, user, id, Decimal::ZERO, false).await?;
    sqlx::query(
        "UPDATE finance.transaction_entries SET deleted_at=now(), updated_at=now() WHERE id=$1",
    )
    .bind(id)
    .execute(&mut **tx)
    .await?;
    outbox(tx, user, "DELETE", id).await?;
    Ok(existing.recurring)
}

// Group projections are inserted with their links in one transaction. Group
// deletion locks the entry before removing its link. Call after locking the
// owned entry so a group edit cannot leave a mutable projection in between.
async fn require_personal_entry(tx: &mut Transaction<'_, Postgres>, row: &EntryRow) -> Result<()> {
    if group_link_exists(tx, row.id).await? {
        return Err(illegal_state(
            "This transaction is managed by a group expense. Please modify the shared expense instead.",
        ));
    }
    Ok(())
}

pub(crate) async fn require_no_recoveries(
    tx: &mut Transaction<'_, Postgres>,
    user: Uuid,
    row: &EntryRow,
) -> Result<()> {
    let recovered: Decimal = sqlx::query_scalar(
        "SELECT COALESCE(SUM(amount),0) FROM finance.transaction_entries \
         WHERE original_transaction_id=$1 AND deleted_at IS NULL \
           AND transaction_kind IN ('REFUND','REIMBURSEMENT')",
    )
    .bind(row.id)
    .fetch_one(&mut **tx)
    .await?;
    let _ = user;
    if recovered > Decimal::ZERO {
        return Err(bad(
            "Remove linked refunds or reimbursements before changing or deleting the original expense",
        ));
    }
    Ok(())
}

/// Adjust the goal allocation for an amount change (`change_allocation=true`)
/// or revert the goal's saved amount on delete (`false`).
pub(crate) async fn adjust_allocation(
    tx: &mut Transaction<'_, Postgres>,
    user: Uuid,
    transaction_id: i64,
    diff: Decimal,
    change_allocation: bool,
) -> Result<()> {
    let alloc: Option<(i64, i64, Decimal)> = sqlx::query_as(
        "SELECT id, goal_id, amount FROM finance.transaction_goal_allocations WHERE transaction_id=$1",
    )
    .bind(transaction_id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some((allocation_id, goal_id, allocation_amount)) = alloc else {
        return Ok(());
    };
    let delta = if change_allocation {
        diff
    } else {
        -allocation_amount
    };
    if change_allocation {
        sqlx::query("UPDATE finance.transaction_goal_allocations SET amount=$2 WHERE id=$1")
            .bind(allocation_id)
            .bind(allocation_amount + delta)
            .execute(&mut **tx)
            .await?;
    }
    let changed = sqlx::query(
        "UPDATE finance.savings_goals SET saved_amount=saved_amount+$2, \
         completed_at=CASE WHEN saved_amount+$2>=target_amount AND completed_at IS NULL \
         THEN now() ELSE completed_at END WHERE id=$1 AND user_id=$3
         AND saved_amount+$2 BETWEEN 0 AND $4",
    )
    .bind(goal_id)
    .bind(delta)
    .bind(user)
    .bind(crate::format::max_amount())
    .execute(&mut **tx)
    .await?;
    if changed.rows_affected() != 1 {
        return Err(bad("The goal balance would be outside the supported range"));
    }
    Ok(())
}

pub fn entry_response(r: &EntryRow) -> Value {
    json!({
        "id": r.id,
        "userId": r.user_id,
        "name": r.name,
        "amount": money(r.amount),
        "amountDecimal": format!("{:.2}", r.amount),
        "type": r.r#type,
        "category": r.category,
        "currency": r.currency,
        "description": r.description,
        "recurring": r.recurring,
        "recurringPeriod": r.recurring_period,
        "createdAt": ts(&r.created_at),
        "updatedAt": r.updated_at.as_ref().map(ts),
        "receiptUrl": r.receipt_url,
        "transactionKind": r.transaction_kind.clone().unwrap_or_else(|| "STANDARD".into()),
        "originalTransactionId": r.original_transaction_id,
        "subcategory": r.subcategory,
    })
}
