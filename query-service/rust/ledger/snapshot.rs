//! Conservative full reconciliation. Each bounded page uses primary REPEATABLE
//! READ. A changed MVCC snapshot invalidates the entire download, including
//! same-count changes. No long-lived DB transaction or connection spans HTTP.
use crate::{
    app::App,
    error::{Error, Result, bad},
    request::{Params, integer},
    serialization::camel,
};
use axum::http::StatusCode;
use serde_json::{Value, json};
use uuid::Uuid;

pub(super) async fn snapshot(a: &App, user: Uuid, params: &Params) -> Result<Value> {
    if params.get("probe").is_some_and(|v| v == "true") {
        let token: String = sqlx::query_scalar("SELECT pg_current_snapshot()::text")
            .fetch_one(&a.primary)
            .await?;
        return Ok(json!({"outboxProtocol":1,"amountPatchProtocol":1,"snapshot":token}));
    }
    let after = integer(params, "after", 0)?;
    if after < 0 {
        return Err(bad("Invalid snapshot position"));
    }
    let mut tx = a.primary.begin().await?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .execute(&mut *tx)
        .await?;
    let token: String = sqlx::query_scalar("SELECT pg_current_snapshot()::text")
        .fetch_one(&mut *tx)
        .await?;
    if params
        .get("snapshot")
        .is_some_and(|expected| expected != &token)
    {
        return Err(Error(
            StatusCode::CONFLICT,
            "Ledger changed during snapshot; restart reconciliation".into(),
        ));
    }
    let rows: Vec<Value> = sqlx::query_scalar(
        "SELECT to_jsonb(t)||jsonb_build_object('amount_decimal',t.amount::text,
         'group_id',g.id,'group_name',g.name,'total_amount',e.amount,'my_share',s.amount)
         FROM finance.transaction_entries t
         LEFT JOIN groups.expense_transaction_links l ON l.transaction_entry_id=t.id
         LEFT JOIN groups.shared_expenses e ON e.id=l.shared_expense_id
         LEFT JOIN groups.expense_groups g ON g.id=e.group_id
         LEFT JOIN groups.expense_splits s ON s.shared_expense_id=e.id AND s.user_id=t.user_id
         WHERE t.user_id=$1 AND t.deleted_at IS NULL AND t.id>$2 ORDER BY t.id LIMIT 201",
    )
    .bind(user)
    .bind(after)
    .fetch_all(&mut *tx)
    .await?;
    tx.commit().await?;
    let more = rows.len() > 200;
    let mut rows: Vec<_> = rows.into_iter().take(200).map(camel).collect();
    // Decorations never participate in the snapshot's financial identity.
    let mut primary = a.clone();
    primary.db = a.primary.clone();
    super::currency::decorate(&primary, user, &Params::new(), &mut rows).await?;
    let next = if more {
        rows.last().map(|row| row["id"].clone())
    } else {
        None
    };
    Ok(json!({"outboxProtocol":1,"snapshot":token,"content":rows,"next":next}))
}
