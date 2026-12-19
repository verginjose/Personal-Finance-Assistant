use super::EXPENSE_COLS;
use super::SPLIT_COLS;
use super::helpers::members;
use super::models::{ExpenseRow, GroupRow, SplitRow};
use crate::Result;
use rust_decimal::Decimal;
use sqlx::{Postgres, Transaction};
use std::collections::HashMap;
use uuid::Uuid;

pub(crate) async fn group_name(tx: &mut Transaction<'_, Postgres>, group: i64) -> Result<String> {
    Ok(
        sqlx::query_scalar("SELECT name FROM groups.expense_groups WHERE id=$1")
            .bind(group)
            .fetch_optional(&mut **tx)
            .await?
            .unwrap_or_else(|| "the group".into()),
    )
}

pub(crate) async fn require_group_currency(
    tx: &mut Transaction<'_, Postgres>,
    group: &GroupRow,
) -> Result<()> {
    let mismatch = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM groups.shared_expenses
         WHERE group_id=$1 AND currency IS DISTINCT FROM $2)",
    )
    .bind(group.id)
    .bind(&group.currency)
    .fetch_one(&mut **tx)
    .await?;
    if mismatch || crate::currency::require_supported(&group.currency).is_err() {
        return Err(crate::Error(
            axum::http::StatusCode::CONFLICT,
            "This group's currency or historical expenses need review".into(),
        ));
    }
    Ok(())
}

#[derive(Clone)]
pub(crate) struct Balance {
    pub(crate) user_id: Uuid,
    pub(crate) user_name: String,
    pub(crate) net: Decimal,
}

#[derive(Clone)]
pub(crate) struct Suggestion {
    pub(crate) from: Uuid,
    pub(crate) to: Uuid,
    pub(crate) amount: Decimal,
}

pub(crate) async fn balances(
    tx: &mut Transaction<'_, Postgres>,
    group: &GroupRow,
) -> Result<Vec<Balance>> {
    require_group_currency(tx, group).await?;
    let group = group.id;
    let members = members(tx, group).await?;
    let expenses = sqlx::query_as::<_, ExpenseRow>(&format!(
        "SELECT {EXPENSE_COLS} FROM groups.shared_expenses WHERE group_id=$1 ORDER BY created_at DESC"
    ))
    .bind(group)
    .fetch_all(&mut **tx)
    .await?;
    let ids: Vec<i64> = expenses.iter().map(|e| e.id).collect();
    let splits = if ids.is_empty() {
        Vec::new()
    } else {
        sqlx::query_as::<_, SplitRow>(&format!(
            "SELECT {SPLIT_COLS} FROM groups.expense_splits WHERE shared_expense_id = ANY($1)"
        ))
        .bind(&ids)
        .fetch_all(&mut **tx)
        .await?
    };
    let mut paid: HashMap<Uuid, Decimal> = HashMap::new();
    for e in &expenses {
        *paid.entry(e.paid_by).or_default() += e.amount;
    }
    let mut owed: HashMap<Uuid, Decimal> = HashMap::new();
    for s in &splits {
        *owed.entry(s.user_id).or_default() += s.amount;
    }
    Ok(members
        .into_iter()
        .map(|m| {
            let p = paid.get(&m.user_id).copied().unwrap_or(Decimal::ZERO);
            let o = owed.get(&m.user_id).copied().unwrap_or(Decimal::ZERO);
            Balance {
                user_id: m.user_id,
                user_name: m.name,
                net: (p - o).round_dp(2),
            }
        })
        .collect())
}

pub(crate) fn minimize_debts(balances: &[Balance]) -> Result<Vec<Suggestion>> {
    let plan = crate::debt_plan::plan(balances, |b| (b.user_id, b.net)).ok_or_else(|| {
        crate::Error(
            axum::http::StatusCode::CONFLICT,
            "Group balances do not sum to zero. Review historical expenses.".into(),
        )
    })?;
    Ok(plan
        .into_iter()
        .map(|p| Suggestion {
            from: p.from.user_id,
            to: p.to.user_id,
            amount: p.amount,
        })
        .collect())
}
