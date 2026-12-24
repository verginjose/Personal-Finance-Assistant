use crate::app::App;
use crate::cache::{ANALYTICS_TTL_SECS, CacheSpec, TIME_SENSITIVE_TTL_SECS, get_or_compute};
use crate::error::{Error, Result, bad};
use crate::request::{Params, dates, integer};
use crate::{ledger, planning};
use axum::http::StatusCode;
use serde_json::{Value, json};
use uuid::Uuid;

fn dataset(label: &str, data: Vec<Value>) -> Value {
    json!({"label":label,"data":data,"backgroundColor":null,"borderColor":null,"borderWidth":1})
}

async fn categories(a: &App, id: Uuid, p: &Params, currency: &str) -> Result<Vec<Value>> {
    let (start, end) = dates(p, true)?;
    let sql = format!(
        "{} SELECT jsonb_build_object('category',category,'amount',sum(report_amount),'count',count(*)) FROM reporting WHERE user_id=$1 AND ($2::timestamp IS NULL OR created_at>=$2) AND ($3::timestamp IS NULL OR created_at<$3) AND ($4::text IS NULL OR report_type=$4) AND currency=$5 GROUP BY category ORDER BY sum(report_amount) DESC",
        ledger::reporting()
    );
    Ok(sqlx::query_scalar(&sql)
        .bind(id)
        .bind(start)
        .bind(end)
        .bind(
            p.get("transactionFilter")
                .map(String::as_str)
                .or(Some("EXPENSE")),
        )
        .bind(currency)
        .fetch_all(&a.db)
        .await?)
}

async fn category_with_currency(a: &App, id: Uuid, p: &Params, currency: &str) -> Result<Value> {
    let rows = categories(a, id, p, currency).await?;
    let negative = rows
        .iter()
        .any(|r| ledger::decimal(&r["amount"]).is_some_and(|d| d.is_sign_negative()));
    let labels: Vec<_> = rows.iter().map(|r| r["category"].clone()).collect();
    let data = rows.iter().map(|r| r["amount"].clone()).collect();
    let title = p
        .get("transactionFilter")
        .map(|s| format!("{s} Category Distribution"))
        .unwrap_or_else(|| "Category Distribution".into());
    Ok(
        json!({"chartType":if negative{"bar"}else{"pie"},"title":title,"currency":currency,"labels":labels,"datasets":[dataset("Amount",data)]}),
    )
}

pub(crate) async fn category(a: &App, id: Uuid, p: &Params) -> Result<Value> {
    let currency = ledger::report_currency(a, id, p).await?;
    category_with_currency(a, id, p, &currency).await
}

async fn timeline_with_currency(a: &App, id: Uuid, p: &Params, currency: &str) -> Result<Value> {
    let (start, end) = dates(p, true)?;
    let offset = integer(p, "tzOffsetMinutes", 0)?.clamp(-1080, 1080);
    let zone = p.get("timeZone");
    if let Some(zone) = zone {
        let valid: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pg_timezone_names WHERE name=$1)")
                .bind(zone)
                .fetch_one(&a.db)
                .await?;
        if !valid {
            return Err(bad("Invalid time zone"));
        }
    }
    let local_time = "CASE WHEN $6::text IS NULL THEN created_at + $4 * interval '1 minute' ELSE timezone($6, created_at AT TIME ZONE 'UTC') END";
    let kind = p
        .get("timelineType")
        .map(|v| v.to_uppercase())
        .unwrap_or_else(|| "MONTHLY".into());
    let (unit, format, name) = match kind.as_str() {
        "DAILY" => ("day", "YYYY-MM-DD", "Daily"),
        "WEEKLY" => ("week", "IYYY-\"W\"IW", "Weekly"),
        "YEARLY" => ("year", "YYYY", "Yearly"),
        _ => ("month", "YYYY-MM", "Monthly"),
    };
    let sql = format!(
        "{} SELECT jsonb_build_object('label',to_char(date_trunc('{unit}',{local_time}),'{format}'),'income',coalesce(sum(report_amount) FILTER(WHERE report_type='INCOME'),0),'expense',coalesce(sum(report_amount) FILTER(WHERE report_type='EXPENSE'),0)) FROM reporting WHERE user_id=$1 AND ($2::timestamp IS NULL OR created_at>=$2) AND ($3::timestamp IS NULL OR created_at<$3) AND currency=$5 GROUP BY date_trunc('{unit}',{local_time}) ORDER BY date_trunc('{unit}',{local_time})",
        ledger::reporting()
    );
    let rows: Vec<Value> = sqlx::query_scalar(&sql)
        .bind(id)
        .bind(start)
        .bind(end)
        .bind(offset as i32)
        .bind(currency)
        .bind(zone)
        .fetch_all(&a.db)
        .await?;
    let mut ds = vec![];
    let filter = p.get("transactionFilter").map(String::as_str);
    if filter.is_none() || filter == Some("INCOME") {
        ds.push(dataset(
            "Income",
            rows.iter().map(|r| r["income"].clone()).collect(),
        ))
    }
    if filter.is_none() || filter == Some("EXPENSE") {
        ds.push(dataset(
            "Expense",
            rows.iter().map(|r| r["expense"].clone()).collect(),
        ))
    }
    Ok(
        json!({"chartType":"line","title":format!("{}{name} Transaction Trends",filter.map(|s|format!("{s} ")).unwrap_or_default()),"currency":currency,"labels":rows.iter().map(|r|r["label"].clone()).collect::<Vec<_>>(),"datasets":ds}),
    )
}

async fn timeline(a: &App, id: Uuid, p: &Params) -> Result<Value> {
    let currency = ledger::report_currency(a, id, p).await?;
    timeline_with_currency(a, id, p, &currency).await
}

async fn comprehensive(a: &App, id: Uuid, p: &Params) -> Result<Value> {
    let mut params = p.clone();
    params.remove("transactionFilter");
    let currency = ledger::report_currency(a, id, &params).await?;
    let mut income = params.clone();
    income.insert("transactionFilter".into(), "INCOME".into());
    let mut expense = params.clone();
    expense.insert("transactionFilter".into(), "EXPENSE".into());
    let empty = Params::new();
    let (totals, income_chart, expense_chart, timeline_chart, rows) = tokio::try_join!(
        ledger::summary(a, id, &params),
        category_with_currency(a, id, &income, &currency),
        category_with_currency(a, id, &expense, &currency),
        timeline_with_currency(a, id, &params, &currency),
        ledger::analytics_entries(a, id, &empty, true),
    )?;
    Ok(json!({
        "totalIncome": totals["totalIncome"],
        "totalExpense": totals["totalExpense"],
        "netAmount": totals["netBalance"],
        "currency": totals["currency"],
        "byCurrency": totals["byCurrency"],
        "incomeByCategory": income_chart,
        "expenseByCategory": expense_chart,
        "timelineTrends": timeline_chart,
        "recentTransactions": rows,
        "transactionCount": totals["totalCount"],
    }))
}

pub async fn handle(a: &App, id: Uuid, path: &str, p: &Params) -> Result<Value> {
    let scopes = [format!("user:{id}")];
    let spec = |ttl_secs, force_refresh| CacheSpec {
        scopes: &scopes,
        route: path,
        params: p,
        viewer: None,
        ttl_secs,
        force_refresh,
    };
    match path {
        "/query/analytics/category-pie-chart" => {
            get_or_compute(a, spec(ANALYTICS_TTL_SECS, false), || category(a, id, p)).await
        }
        "/query/analytics/timeline-chart" => {
            get_or_compute(a, spec(ANALYTICS_TTL_SECS, false), || timeline(a, id, p)).await
        }
        "/query/analytics/comprehensive" => {
            get_or_compute(a, spec(ANALYTICS_TTL_SECS, false), || {
                comprehensive(a, id, p)
            })
            .await
        }
        "/query/analytics/transaction-entries"
        | "/query/analytics/transactions/by-type"
        | "/query/analytics/transactions/income-by-category" => {
            let mut params = p.clone();
            if path.ends_with("income-by-category") {
                params.insert("type".into(), "INCOME".into());
            }
            ledger::analytics_entries(a, id, &params, false).await
        }
        "/query/analytics/budgets/trends" => {
            get_or_compute(a, spec(TIME_SENSITIVE_TTL_SECS, false), || {
                planning::trends(a, id)
            })
            .await
        }
        "/query/analytics/ai-insights" => {
            let force_refresh = p.get("refresh").is_some_and(|v| v == "true");
            get_or_compute(a, spec(TIME_SENSITIVE_TTL_SECS, force_refresh), || {
                planning::insights(a, id, p)
            })
            .await
        }
        _ => {
            if let Some(v) = path
                .strip_prefix("/query/analytics/goals/")
                .and_then(|v| v.strip_suffix("/forecast"))
            {
                let goal_id = v.parse().map_err(|_| bad("Invalid goal ID"))?;
                get_or_compute(a, spec(TIME_SENSITIVE_TTL_SECS, false), || {
                    planning::forecast(a, id, goal_id)
                })
                .await
            } else {
                Err(Error(StatusCode::NOT_FOUND, "Not found".into()))
            }
        }
    }
}
