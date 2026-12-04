use super::models::{ExpenseRequest, ExpenseRow, MemberRow, SplitRow};
use crate::Result;
use crate::{bad, forbidden, server_error};
use rust_decimal::{Decimal, prelude::ToPrimitive};
use serde_json::Value;
use sqlx::{Postgres, Transaction};
use std::collections::{HashMap, HashSet};
use uuid::Uuid;

const MAX_MINOR_UNITS: i64 = 999_999_999_999;
const PERCENTAGE_DENOMINATOR: i64 = 10_000;

fn minor_units(amount: Decimal) -> Result<i64> {
    if amount < Decimal::ZERO || amount.scale() > 2 || amount > Decimal::new(MAX_MINOR_UNITS, 2) {
        return Err(bad(
            "Use a nonnegative amount with at most two decimal places and ten integer digits",
        ));
    }
    (amount * Decimal::from(100))
        .to_i64()
        .ok_or_else(|| bad("Amount is outside the supported range"))
}

pub(crate) fn parse_amount(value: &Value) -> Result<Decimal> {
    let number;
    let raw = match value {
        Value::String(raw) => raw.as_str(),
        Value::Number(value) => {
            number = value.to_string();
            &number
        }
        _ => return Err(bad("Invalid amount")),
    };
    let (integer, fraction) = raw.split_once('.').unwrap_or((raw, ""));
    if integer.is_empty()
        || !integer.bytes().all(|byte| byte.is_ascii_digit())
        || fraction.len() > 2
        || !fraction.bytes().all(|byte| byte.is_ascii_digit())
        || raw.ends_with('.')
    {
        return Err(bad(
            "Use a nonnegative amount with at most two decimal places",
        ));
    }
    let amount = Decimal::from_str_exact(raw).map_err(|_| bad("Invalid amount"))?;
    minor_units(amount)?;
    Ok(amount)
}

pub(crate) fn receipt_owned(url: Option<&str>, user: Uuid) -> Result<()> {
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

fn percentage_shares(total: i64, percentages: &[i64]) -> Vec<i64> {
    // total <= 10^12 - 1 and each weight <= 10^4, so products fit in i64.
    let weights = percentages
        .iter()
        .map(|weight| total * weight)
        .collect::<Vec<_>>();
    let mut shares = weights
        .iter()
        .map(|weight| weight / PERCENTAGE_DENOMINATOR)
        .collect::<Vec<_>>();
    let remainder = total - shares.iter().sum::<i64>();
    let mut order = (0..shares.len()).collect::<Vec<_>>();
    // Stable order breaks ties by membership ID, the order used to load members.
    order.sort_by_key(|&index| std::cmp::Reverse(weights[index] % PERCENTAGE_DENOMINATOR));
    for index in order.into_iter().take(remainder as usize) {
        shares[index] += 1;
    }
    shares
}

fn allocations(
    expense: &ExpenseRow,
    accepted: &[&MemberRow],
    request: &ExpenseRequest,
) -> Result<Vec<Decimal>> {
    if accepted.is_empty() {
        return Err(bad("At least one accepted group member is required"));
    }
    let total = minor_units(expense.amount)?;
    let details = request.split_details.as_deref().unwrap_or_default();
    if expense.split_type == "EQUAL" {
        if !details.is_empty() {
            return Err(bad("Equal splits cannot include split details"));
        }
        let count = i64::try_from(accepted.len()).map_err(|_| bad("Too many group members"))?;
        return Ok((0..count)
            .map(|index| Decimal::new(total / count + i64::from(index < total % count), 2))
            .collect());
    }
    if details.is_empty() {
        return Err(bad("Split details are required for this split type"));
    }

    let accepted_ids: HashSet<_> = accepted.iter().map(|member| member.user_id).collect();
    let mut values = HashMap::new();
    let limit = if expense.split_type == "PERCENTAGE" {
        PERCENTAGE_DENOMINATOR
    } else {
        total
    };
    let mut sum = 0;
    for detail in details {
        let user = detail
            .user_id
            .filter(|user| accepted_ids.contains(user))
            .ok_or_else(|| bad("Each split must identify an accepted group member"))?;
        let value = detail
            .value
            .as_ref()
            .ok_or_else(|| bad("Split value is required"))?;
        let value = minor_units(parse_amount(value)?)?;
        if values.insert(user, value).is_some() {
            return Err(bad("A group member may only appear once in split details"));
        }
        if value > limit - sum {
            return Err(bad("Split values exceed the required total"));
        }
        sum += value;
    }
    if sum != limit {
        return Err(bad(if expense.split_type == "PERCENTAGE" {
            "Percentage splits must add up to 100"
        } else {
            "Exact splits must add up to the expense amount"
        }));
    }

    // Omitted accepted members have zero share. Keep zero split rows for
    // compatibility with group read and settlement paths.
    let values: Vec<_> = accepted
        .iter()
        .map(|member| values.get(&member.user_id).copied().unwrap_or(0))
        .collect();
    let shares = if expense.split_type == "PERCENTAGE" {
        percentage_shares(total, &values)
    } else {
        values
    };
    Ok(shares
        .into_iter()
        .map(|share| Decimal::new(share, 2))
        .collect())
}

pub(crate) async fn insert_splits(
    tx: &mut Transaction<'_, Postgres>,
    expense: &ExpenseRow,
    members: &[MemberRow],
    request: &ExpenseRequest,
) -> Result<Vec<SplitRow>> {
    let accepted: Vec<_> = members
        .iter()
        .filter(|member| member.status == "ACCEPTED")
        .collect();
    let amounts = allocations(expense, &accepted, request)?;
    let user_ids: Vec<_> = accepted.iter().map(|member| member.user_id).collect();
    let names: Vec<_> = accepted.iter().map(|member| member.name.as_str()).collect();
    let settled: Vec<_> = accepted
        .iter()
        .map(|member| member.user_id == expense.paid_by)
        .collect();
    let rows = sqlx::query_as::<_, SplitRow>(&format!(
        "INSERT INTO groups.expense_splits (shared_expense_id,user_id,user_name,amount,is_settled)
         SELECT $1, u, n, a, s
         FROM unnest($2::uuid[],$3::text[],$4::numeric[],$5::bool[]) AS t(u,n,a,s)
         RETURNING {}",
        super::SPLIT_COLS,
    ))
    .bind(expense.id)
    .bind(user_ids)
    .bind(names)
    .bind(amounts)
    .bind(settled)
    .fetch_all(&mut **tx)
    .await?;

    let stored_users: HashSet<_> = rows.iter().map(|row| row.user_id).collect();
    let stored_total = rows
        .iter()
        .try_fold(Decimal::ZERO, |sum, row| sum.checked_add(row.amount));
    if rows.len() != accepted.len()
        || stored_users.len() != rows.len()
        || stored_total != Some(expense.amount)
        || rows.iter().any(|row| row.amount < Decimal::ZERO)
    {
        return Err(server_error(
            "Stored group splits failed the allocation invariant",
        ));
    }
    Ok(rows)
}
