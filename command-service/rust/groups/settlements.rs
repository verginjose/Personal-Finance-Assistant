use super::balance::{balances, minimize_debts};
use super::expenses::{ExpenseOutcome, add_expense_core, apply_outcome};
use super::helpers::{Notice, actor, lock_group, q_uuid, require_accepted_member};
use super::models::{ExpenseRequest, SplitDetail};
use crate::{App, Params, Result, bad, idempotency};
use axum::{
    Json,
    extract::{Path, Query, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use rust_decimal::Decimal;
use serde_json::json;
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

pub(crate) async fn settle_debt_core(
    tx: &mut Transaction<'_, Postgres>,
    group_id: i64,
    from: Uuid,
    to: Uuid,
    actor: Uuid,
) -> Result<Option<ExpenseOutcome>> {
    let group = lock_group(tx, group_id).await?;
    if from == to {
        return Err(crate::bad("Choose two distinct settlement counterparties"));
    }
    if actor != from && actor != to {
        return Err(crate::forbidden(
            "Only a settlement counterparty can record it",
        ));
    }
    for user in [from, to] {
        require_accepted_member(tx, group_id, user).await?;
    }
    let bals = balances(tx, &group).await?;
    let currency = group.currency;
    let total: Decimal = minimize_debts(&bals)
        .into_iter()
        .filter(|s| s.from == from && s.to == to)
        .map(|s| s.amount)
        .sum();
    if total <= Decimal::ZERO {
        return Ok(None);
    }
    let from_name = bals
        .iter()
        .find(|b| b.user_id == from)
        .map(|b| b.user_name.clone())
        .unwrap_or_else(|| from.to_string());
    let to_name = bals
        .iter()
        .find(|b| b.user_id == to)
        .map(|b| b.user_name.clone())
        .unwrap_or_else(|| to.to_string());
    let body = ExpenseRequest {
        description: Some(format!("Payment from {from_name} to {to_name}")),
        amount: Some(json!(total)),
        currency: Some(currency.clone()),
        paid_by: Some(from),
        split_type: Some("SETTLEMENT".into()),
        expense_category: Some("SETTLEMENT".into()),
        expense_date: None,
        split_details: Some(vec![SplitDetail {
            user_id: Some(to),
            value: Some(json!(total)),
        }]),
        receipt_url: None,
    };
    let mut outcome = add_expense_core(tx, group_id, &body, actor).await?;
    let target = if from == actor { to } else { from };
    outcome.notices.push(Notice::new(
        target,
        group_id,
        "debt-settled",
        format!(
            "{from_name} recorded a {currency} {} settlement with {to_name}",
            total.round_dp(2)
        ),
        "SUCCESS",
    ));
    Ok(Some(outcome))
}

pub(crate) async fn settle_debt(
    State(a): State<App>,
    h: HeaderMap,
    Path(group_id): Path<i64>,
    Query(q): Query<Params>,
) -> Result<Response> {
    let user = actor(&h)?;
    let from = q_uuid(&q, "fromUserId")?;
    let to = q_uuid(&q, "toUserId")?;
    let key = idempotency::key(&h)?
        .ok_or_else(|| bad("X-Idempotency-Key is required for a settlement"))?;
    if key.starts_with("varavu-offline:") {
        return Err(bad("Offline ledger keys cannot be used for settlements"));
    }
    let mut tx = a.db.begin().await?;
    if let Some(response) = idempotency::claim(
        &mut tx,
        user,
        Some(key),
        "group.settlement",
        &(group_id, from, to),
    )
    .await?
    {
        lock_group(&mut tx, group_id).await?;
        for party in [from, to] {
            require_accepted_member(&mut tx, group_id, party).await?;
        }
        tx.commit().await?;
        return Ok(Json(response).into_response());
    }
    let outcome = settle_debt_core(&mut tx, group_id, from, to, user).await?;
    let response = json!({
        "message": "Settlement recorded successfully",
        "settlementId": outcome.as_ref().map(|outcome| &outcome.json["id"]),
    });
    idempotency::finish(&mut tx, user, Some(key), &response).await?;
    tx.commit().await?;
    if let Some(outcome) = outcome {
        apply_outcome(&a, group_id, outcome).await;
    }
    Ok(Json(response).into_response())
}
