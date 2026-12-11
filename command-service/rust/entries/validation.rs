use super::ENTRY_COLS;
use super::categories::{CATEGORIES, INCOME_CATEGORIES, KINDS, MOVEMENT_CATEGORIES, PERIODS};
use super::models::{EntryRequest, EntryRow, Validated};
use crate::{Result, bad, forbidden, format::parse_amount};
use rust_decimal::Decimal;
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

pub fn valid_category(category: &str) -> bool {
    CATEGORIES.contains(&category)
}

pub(crate) fn is_recovery(kind: &str) -> bool {
    kind == "REFUND" || kind == "REIMBURSEMENT"
}

pub(crate) fn supports_recurrence(kind: &str, category: Option<&str>) -> bool {
    kind == "STANDARD" && reportable(kind, category)
}

pub fn reportable(kind: &str, category: Option<&str>) -> bool {
    kind != "TRANSFER"
        && kind != "INVESTMENT"
        && !MOVEMENT_CATEGORIES.contains(&category.unwrap_or("OTHERS"))
}

pub(crate) fn require_owned(url: Option<&str>, user: Uuid) -> Result<()> {
    if let Some(url) = url
        && !url.is_empty()
    {
        let prefix = format!("/api/storage/receipts/{user}");
        if !url.starts_with(&format!("{prefix}/")) && !url.starts_with(&format!("{prefix}-batch-"))
        {
            return Err(forbidden("Receipt was not uploaded by this user"));
        }
    }
    Ok(())
}

pub(crate) fn basic(req: &EntryRequest) -> Result<Validated> {
    let name = req.name.clone().unwrap_or_default().trim().to_string();
    if name.is_empty() {
        return Err(bad("Name is required"));
    }
    if name.chars().count() > 100 {
        return Err(bad("Name cannot exceed 100 characters"));
    }
    let amount = parse_amount(
        req.amount
            .as_ref()
            .ok_or_else(|| bad("Amount is required"))?,
    )?;
    if amount <= Decimal::ZERO {
        return Err(bad("Amount must be greater than zero"));
    }
    let r#type = req.r#type.clone().unwrap_or_default();
    if !["INCOME", "EXPENSE"].contains(&r#type.as_str()) {
        return Err(bad("Transaction type is required"));
    }
    let kind = req
        .transaction_kind
        .clone()
        .unwrap_or_else(|| "STANDARD".into());
    if !KINDS.contains(&kind.as_str()) {
        return Err(bad("Invalid transaction kind"));
    }
    let category = match &req.category {
        Some(c) if !CATEGORIES.contains(&c.as_str()) => return Err(bad("Invalid category")),
        other => other.clone(),
    };
    let currency = req.currency.clone().unwrap_or_default();
    crate::currency::require_supported(&currency)?;
    let description = req.description.clone().filter(|d| !d.is_empty());
    if description
        .as_ref()
        .is_some_and(|d| d.chars().count() > 500)
    {
        return Err(bad("Description cannot exceed 500 characters"));
    }
    let subcategory = req.subcategory.clone().map(|s| s.trim().to_string());
    if subcategory.as_ref().is_some_and(|s| s.chars().count() > 80) {
        return Err(bad("Subcategory cannot exceed 80 characters"));
    }
    let subcategory = subcategory.filter(|s| !s.is_empty());
    let recurring = req.recurring.unwrap_or(false);
    let period = if recurring {
        Some(
            req.recurring_period
                .clone()
                .filter(|p| PERIODS.contains(&p.as_str()))
                .ok_or_else(|| bad("A valid recurring period is required"))?,
        )
    } else {
        None
    };
    Ok(Validated {
        name,
        amount,
        r#type,
        kind,
        category,
        currency,
        description,
        recurring,
        period,
        created_at: match req.created_at.as_deref() {
            None => None,
            Some(value) if value.trim().is_empty() => None,
            Some(value) => Some(crate::datetime(value)?),
        },
        receipt_url: req.receipt_url.clone().filter(|r| !r.is_empty()),
        original_id: req.original_transaction_id,
        subcategory,
    })
}

pub(crate) fn rules(v: &Validated, self_id: Option<i64>) -> Result<()> {
    if v.recurring && !supports_recurrence(&v.kind, v.category.as_deref()) {
        return Err(bad("Only standard income and expense entries can recur"));
    }
    if !is_recovery(&v.kind) {
        let category = v
            .category
            .as_ref()
            .ok_or_else(|| bad("Category is required"))?;
        if v.original_id.is_some() {
            return Err(bad(
                "Only refunds and reimbursements can link to an expense",
            ));
        }
        if v.kind == "STANDARD"
            && !MOVEMENT_CATEGORIES.contains(&category.as_str())
            && ((v.r#type == "INCOME") != INCOME_CATEGORIES.contains(&category.as_str()))
        {
            return Err(bad("Category does not match the transaction direction"));
        }
        return Ok(());
    }
    if v.r#type != "INCOME"
        || v.recurring
        || v.original_id.is_none()
        || (self_id.is_some() && v.original_id == self_id)
    {
        return Err(bad(
            "A refund or reimbursement must be a non-recurring incoming payment linked to an expense",
        ));
    }
    Ok(())
}

pub(crate) async fn validate_recovery(
    tx: &mut Transaction<'_, Postgres>,
    user: Uuid,
    v: &mut Validated,
    self_id: Option<i64>,
) -> Result<()> {
    let original_id = v.original_id.unwrap();
    let original = sqlx::query_as::<_, EntryRow>(&format!(
        "SELECT {ENTRY_COLS} FROM finance.transaction_entries \
         WHERE id=$1 AND user_id=$2 AND deleted_at IS NULL FOR UPDATE"
    ))
    .bind(original_id)
    .bind(user)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(|| bad("Original expense not found"))?;
    let original_kind = original
        .transaction_kind
        .clone()
        .unwrap_or_else(|| "STANDARD".into());
    if original.r#type != "EXPENSE"
        || !reportable(&original_kind, original.category.as_deref())
        || is_recovery(&original_kind)
        || !original.currency.eq_ignore_ascii_case(&v.currency)
    {
        return Err(bad(
            "The original transaction must be an expense in the same currency",
        ));
    }
    if group_link_exists(tx, original.id).await? {
        return Err(bad("For a shared expense, adjust the expense in its group"));
    }
    let recovered: Decimal = sqlx::query_scalar(
        "SELECT COALESCE(SUM(amount),0) FROM finance.transaction_entries \
         WHERE original_transaction_id=$1 AND deleted_at IS NULL \
           AND ($2::bigint IS NULL OR id<>$2) \
           AND transaction_kind IN ('REFUND','REIMBURSEMENT')",
    )
    .bind(original.id)
    .bind(self_id)
    .fetch_one(&mut **tx)
    .await?;
    if recovered + v.amount > original.amount {
        return Err(bad(
            "Refunds and reimbursements cannot exceed the original expense",
        ));
    }
    v.category = original.category;
    v.subcategory = original.subcategory;
    Ok(())
}

pub(crate) async fn validate(
    tx: &mut Transaction<'_, Postgres>,
    user: Uuid,
    req: &EntryRequest,
    self_id: Option<i64>,
) -> Result<Validated> {
    let mut v = basic(req)?;
    rules(&v, self_id)?;
    require_owned(v.receipt_url.as_deref(), user)?;
    if is_recovery(&v.kind) {
        validate_recovery(tx, user, &mut v, self_id).await?;
    }
    Ok(v)
}

/// Re-run the accounting rules after an amount-only change; editable fields are
/// unchanged, but a refund must still not exceed its original expense.
pub(crate) async fn validate_patched(
    tx: &mut Transaction<'_, Postgres>,
    user: Uuid,
    row: &EntryRow,
    amount: Decimal,
) -> Result<()> {
    crate::currency::require_supported(&row.currency)?;
    let mut v = Validated {
        name: row.name.clone(),
        amount,
        r#type: row.r#type.clone(),
        kind: row
            .transaction_kind
            .clone()
            .unwrap_or_else(|| "STANDARD".into()),
        category: row.category.clone(),
        currency: row.currency.clone(),
        description: row.description.clone(),
        recurring: row.recurring,
        period: row.recurring_period.clone(),
        created_at: Some(row.created_at),
        receipt_url: row.receipt_url.clone(),
        original_id: row.original_transaction_id,
        subcategory: row.subcategory.clone(),
    };
    rules(&v, Some(row.id))?;
    if is_recovery(&v.kind) {
        validate_recovery(tx, user, &mut v, Some(row.id)).await?;
    }
    Ok(())
}

pub(crate) async fn group_link_exists(tx: &mut Transaction<'_, Postgres>, id: i64) -> Result<bool> {
    Ok(sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM groups.expense_transaction_links WHERE transaction_entry_id=$1)",
    )
    .bind(id)
    .fetch_one(&mut **tx)
    .await?)
}

pub(crate) async fn outbox(
    tx: &mut Transaction<'_, Postgres>,
    user: Uuid,
    event: &str,
    entity: i64,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO finance.outbox_events (user_id, event_type, entity_id, status, created_at) \
         VALUES ($1,$2,$3,'PENDING',now())",
    )
    .bind(user)
    .bind(event)
    .bind(entity)
    .execute(&mut **tx)
    .await?;
    sqlx::query("SELECT pg_notify('pfa_outbox', '')")
        .execute(&mut **tx)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn requires_supported_period_for_recurring_entries_and_clears_stale_values() {
        let mut input = json!({
            "name": "Rent", "amount": "10.05", "type": "EXPENSE",
            "category": "RENT", "currency": "EUR", "recurring": true
        });
        let parse =
            |input: &serde_json::Value| basic(&serde_json::from_value(input.clone()).unwrap());
        assert!(parse(&input).is_err());
        for period in ["", "FORTNIGHTLY"] {
            input["recurringPeriod"] = json!(period);
            assert!(parse(&input).is_err());
        }
        for period in PERIODS {
            input["recurringPeriod"] = json!(period);
            assert_eq!(parse(&input).unwrap().period.as_deref(), Some(*period));
        }
        input["recurring"] = json!(false);
        assert!(parse(&input).unwrap().period.is_none());
    }
}
