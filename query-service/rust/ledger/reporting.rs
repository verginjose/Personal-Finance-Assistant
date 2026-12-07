use crate::app::App;
use crate::error::{Result, bad};
use crate::request::{Params, dates};
use serde_json::Value;
use uuid::Uuid;

pub const REPORTABLE: &str = "coalesce(transaction_kind,'STANDARD') NOT IN ('TRANSFER','INVESTMENT') AND category NOT IN ('SETTLEMENT','CREDIT_CARD_PAYMENT','MUTUAL_FUNDS_SIP','STOCKS_AND_TRADING','CRYPTO','EMERGENCY_FUND','FIXED_DEPOSIT','GOAL','OWN_ACCOUNT_TRANSFER','BORROWING','LENDING','LOAN_PRINCIPAL','INVESTMENT_WITHDRAWAL')";
pub const REPORT_TYPE: &str =
    "CASE WHEN transaction_kind IN ('REFUND','REIMBURSEMENT') THEN 'EXPENSE' ELSE type END";
pub fn reporting() -> String {
    format!(
        "WITH reporting AS (SELECT *, {REPORT_TYPE} AS report_type, CASE WHEN transaction_kind IN ('REFUND','REIMBURSEMENT') THEN -amount ELSE amount END AS report_amount FROM finance.transaction_entries WHERE deleted_at IS NULL AND {REPORTABLE}) "
    )
}
pub(crate) async fn report_currency(a: &App, id: Uuid, p: &Params) -> Result<String> {
    if let Some(raw) = p.get("currency") {
        let code = raw.trim().to_ascii_uppercase();
        if code.len() != 3 || !code.bytes().all(|byte| byte.is_ascii_uppercase()) {
            return Err(bad("Choose a three-letter reporting currency"));
        }
        return Ok(code);
    }

    Ok(
        sqlx::query_scalar::<_, String>("SELECT default_currency FROM auth.users WHERE id=$1")
            .bind(id)
            .fetch_optional(&a.db)
            .await?
            .unwrap_or_else(|| "INR".into()),
    )
}

pub async fn summary(a: &App, id: Uuid, p: &Params) -> Result<Value> {
    let (start, end) = dates(p, true)?;
    let preferred = report_currency(a, id, &Params::new()).await?;
    let currency = if p.contains_key("currency") {
        report_currency(a, id, p).await?
    } else {
        preferred.clone()
    };
    let sql = format!(
        "{} , totals AS (
             SELECT currency,
                    coalesce(sum(report_amount) FILTER (WHERE report_type='INCOME'),0) AS income,
                    coalesce(sum(report_amount) FILTER (WHERE report_type='EXPENSE'),0) AS expense,
                    count(*) AS entries
             FROM reporting WHERE user_id=$1
               AND ($2::timestamp IS NULL OR created_at >= $2)
               AND ($3::timestamp IS NULL OR created_at < $3)
             GROUP BY currency
         ), selected AS (
             SELECT income, expense, entries FROM totals WHERE currency=$4
         )
         SELECT jsonb_build_object(
             'currency', $4::text,
             'totalIncome', coalesce((SELECT income FROM selected),0),
             'totalExpense', coalesce((SELECT expense FROM selected),0),
             'netBalance', coalesce((SELECT income-expense FROM selected),0),
             'totalCount', coalesce((SELECT entries FROM selected),0),
             'byCurrency', coalesce((
                 SELECT jsonb_agg(jsonb_build_object('currency', currency, 'totalIncome', income::text,
                         'totalExpense', expense::text, 'netBalance', (income-expense)::text, 'totalCount', entries)
                         ORDER BY (currency=$5) DESC, currency)
                 FROM totals
             ), '[]'::jsonb)
         )",
        reporting()
    );
    Ok(sqlx::query_scalar(&sql)
        .bind(id)
        .bind(start)
        .bind(end)
        .bind(currency)
        .bind(preferred)
        .fetch_one(&a.db)
        .await?)
}
