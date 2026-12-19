use super::balance::{Balance, Suggestion, balances, minimize_debts};
use super::expenses::{ExpenseOutcome, ExpenseSource, add_expense_core, apply_outcome};
use super::helpers::{Notice, actor, lock_group, q_uuid, require_accepted_member};
use super::models::{ExpenseRequest, GroupRow, SplitDetail};
use crate::{App, JsonBody, Params, Result, bad, idempotency};
use axum::{
    Json,
    extract::{Path, Query, State},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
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
    let Some(payment) = minimize_debts(&bals)?
        .into_iter()
        .find(|s| s.from == from && s.to == to)
    else {
        return Ok(None);
    };
    write_payment(tx, &group, &bals, actor, &payment)
        .await
        .map(Some)
}

async fn write_payment(
    tx: &mut Transaction<'_, Postgres>,
    group: &GroupRow,
    bals: &[Balance],
    actor: Uuid,
    payment: &Suggestion,
) -> Result<ExpenseOutcome> {
    let group_id = group.id;
    let currency = &group.currency;
    let (from, to, total) = (payment.from, payment.to, payment.amount);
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
        participants: None,
        expense_category: Some("SETTLEMENT".into()),
        expense_date: None,
        split_details: Some(vec![SplitDetail {
            user_id: Some(to),
            value: Some(json!(total)),
        }]),
        receipt_url: None,
    };
    let mut outcome = add_expense_core(tx, group_id, &body, actor, ExpenseSource::Manual).await?;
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
    Ok(outcome)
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
    let key = idempotency::online_key(&h)?
        .ok_or_else(|| bad("X-Idempotency-Key is required for a settlement"))?;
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

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConfirmedPlan {
    currency: String,
    all: bool,
    payments: Vec<ConfirmedPayment>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ConfirmedPayment {
    from_user_id: Uuid,
    to_user_id: Uuid,
    amount: String,
}

fn stale_plan() -> crate::Error {
    crate::Error(
        axum::http::StatusCode::CONFLICT,
        "Balances changed. Refresh and confirm the new payments.".into(),
    )
}

// Validate the whole confirmation against one locked snapshot. Replanning
// after a partial payment can legitimately change the remaining recipients.
fn confirmed_payments(
    body: &ConfirmedPlan,
    actor: Uuid,
    suggestions: Vec<Suggestion>,
) -> Result<Vec<Suggestion>> {
    let mut current: std::collections::HashMap<_, _> = suggestions
        .into_iter()
        .filter(|s| s.from == actor || s.to == actor)
        .map(|s| ((s.from, s.to), s))
        .collect();
    if body.all && body.payments.len() != current.len() {
        return Err(stale_plan());
    }
    let mut confirmed = Vec::new();
    for p in &body.payments {
        let amount = crate::format::parse_amount_text(&p.amount)?;
        let payment = current
            .remove(&(p.from_user_id, p.to_user_id))
            .filter(|s| s.amount == amount)
            .ok_or_else(stale_plan)?;
        confirmed.push(payment);
    }
    Ok(confirmed)
}

pub(crate) async fn settle_plan(
    State(a): State<App>,
    h: HeaderMap,
    Path(group_id): Path<i64>,
    JsonBody(body): JsonBody<ConfirmedPlan>,
) -> Result<Response> {
    let user = actor(&h)?;
    let key = idempotency::online_key(&h)?
        .ok_or_else(|| bad("X-Idempotency-Key is required for a settlement"))?;
    if body.payments.is_empty() || (!body.all && body.payments.len() != 1) {
        return Err(bad("Confirm one payment or all your outstanding payments"));
    }
    let mut parties = std::collections::BTreeSet::new();
    for p in &body.payments {
        let (from, to) = (p.from_user_id, p.to_user_id);
        if user != from && user != to {
            return Err(crate::forbidden(
                "Only a settlement counterparty can record it",
            ));
        }
        if from == to || !parties.insert(if user == from { to } else { from }) {
            return Err(bad("Each payment needs a distinct counterparty"));
        }
    }
    let mut tx = a.db.begin().await?;
    let replay = idempotency::claim(
        &mut tx,
        user,
        Some(key),
        "group.settlement.plan",
        &(group_id, &body),
    )
    .await?;
    let group = lock_group(&mut tx, group_id).await?;
    require_accepted_member(&mut tx, group_id, user).await?;
    for peer in parties {
        require_accepted_member(&mut tx, group_id, peer).await?;
    }
    if let Some(response) = replay {
        tx.commit().await?;
        return Ok(Json(response).into_response());
    }
    if body.currency != group.currency {
        return Err(stale_plan());
    }
    let bals = balances(&mut tx, &group).await?;
    let payments = confirmed_payments(&body, user, minimize_debts(&bals)?)?;
    let mut outcomes = Vec::new();
    let mut ids = Vec::new();
    for payment in payments {
        let outcome = write_payment(&mut tx, &group, &bals, user, &payment).await?;
        ids.push(outcome.expense_id);
        outcomes.push(outcome);
    }
    let response = json!({ "settlementIds": ids });
    idempotency::finish(&mut tx, user, Some(key), &response).await?;
    tx.commit().await?;
    for outcome in outcomes {
        apply_outcome(&a, group_id, outcome).await;
    }
    Ok(Json(response).into_response())
}
