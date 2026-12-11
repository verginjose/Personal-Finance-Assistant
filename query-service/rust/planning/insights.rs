use super::{budgets, forecasts::project_goal, goals};
use crate::app::App;
use crate::error::Result;
use crate::ledger::{decimal, summary};
use crate::request::Params;
use chrono::Utc;
use rust_decimal::Decimal;
use serde_json::{Value, json};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::LazyLock;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;
use uuid::Uuid;

const CACHE_TTL: Duration = Duration::from_secs(3600);
const REFRESH_INTERVAL: Duration = Duration::from_secs(15);
static REFRESH_LOCKS: LazyLock<[Mutex<()>; 32]> =
    LazyLock::new(|| std::array::from_fn(|_| Mutex::new(())));

async fn generate_insights(a: &App, id: Uuid, p: &Params) -> Result<Value> {
    let totals = summary(a, id, p).await?;
    let currency = totals["currency"].as_str().unwrap_or_default();
    let current_budgets = budgets(a, id).await?;
    let active_goals = goals(a, id).await?;
    Ok(build_insights(
        &totals,
        currency,
        &current_budgets,
        &active_goals,
    ))
}

fn build_insights(totals: &Value, currency: &str, budgets: &Value, goals: &[Value]) -> Value {
    let income = decimal(&totals["totalIncome"]).unwrap_or_default();
    let expense = decimal(&totals["totalExpense"]).unwrap_or_default();
    let count = totals["totalCount"].as_u64().unwrap_or_default();
    let mut items = Vec::new();
    if expense > income {
        items.push(json!({"title":"Spending exceeds income","message":format!("Net spending exceeded income in {currency} for the selected dates."),"type":"WARNING","priority":1}));
    }
    if income > Decimal::ZERO {
        let rate = ((income - expense) / income * Decimal::from(100)).round_dp(1);
        items.push(json!({"title":"Savings rate","message":format!("Your savings rate for the selected dates was {rate}% in {currency}."),"type":"INFO","priority":2}));
    }
    for budget in budgets.as_array().into_iter().flatten() {
        if budget["currency"] != currency {
            continue;
        }
        let (title, priority) = match budget["status"].as_str() {
            Some("EXCEEDED") => ("Budget limit reached", 1),
            Some("WARNING") => ("Budget nearing its limit", 2),
            _ => continue,
        };
        let category = budget["expenseCategory"]
            .as_str()
            .unwrap_or("Uncategorized");
        let period = budget["period"]
            .as_str()
            .unwrap_or("current")
            .to_ascii_lowercase();
        items.push(json!({"title":title,"message":format!("{category} has reached at least {}% of its {period} budget in {currency}.", if priority == 1 {100} else {80}),"type":"WARNING","priority":priority}));
    }
    for goal in goals.iter().filter(|goal| goal["currency"] == currency) {
        let name = goal["name"].as_str().unwrap_or("Savings goal");
        let progress = decimal(&goal["progressPercentage"])
            .unwrap_or_default()
            .round_dp(1);
        let forecast = json!({
            "name": goal["name"], "currency": goal["currency"],
            "target_amount": goal["targetAmount"], "saved_amount": goal["savedAmount"],
            "created_at": goal["createdAt"], "deadline": goal["deadline"],
        });
        let projection = goal["id"]
            .as_i64()
            .and_then(|id| project_goal(&forecast, id, Utc::now().date_naive()).ok());
        let behind = projection
            .as_ref()
            .is_some_and(|result| result["onTrack"] == false);
        let mut message = format!("{progress}% of the savings target funded in {currency}.");
        if let Some(text) = projection
            .as_ref()
            .and_then(|result| result["message"].as_str())
        {
            message.push(' ');
            message.push_str(text);
        }
        items.push(json!({
            "title":name,"message":message,"type":if behind {"WARNING"} else {"INFO"},
            "priority":if behind {2} else {3}
        }));
    }
    items.sort_by(|left, right| {
        left["priority"]
            .as_u64()
            .cmp(&right["priority"].as_u64())
            .then_with(|| left["title"].as_str().cmp(&right["title"].as_str()))
            .then_with(|| left["message"].as_str().cmp(&right["message"].as_str()))
    });
    items.dedup();
    items.truncate(8);
    if items.is_empty() {
        items.push(json!({"title":"No spending or savings alerts","message":"Insights appear when your activity, budgets, or goals produce a measurable result.","type":"INFO","priority":3}));
    }
    let summary = if count == 0 {
        format!("No reportable entries in {currency} for the selected dates.")
    } else {
        format!(
            "{count} reportable entries in {currency} for the selected dates. Budgets and goals reflect current progress."
        )
    };
    json!({"insights":items,"summary":summary,"generatedAt":Utc::now().naive_utc().to_string().replace(' ', "T")})
}

pub async fn insights(a: &App, id: Uuid, p: &Params) -> Result<Value> {
    use redis::AsyncCommands;
    let tokens: redis::RedisResult<(Option<String>, Option<String>)> = a
        .redis
        .clone()
        .mget(&[
            format!("finance:gen:user:{id}"),
            format!("finance:wal:user:{id}"),
        ])
        .await;
    let Ok((Some(generation), Some(wal))) = tokens else {
        return generate_insights(a, id, p).await;
    };
    let parameters: Vec<_> = ["startDate", "endDate", "currency", "tzOffsetMinutes"]
        .map(|name| p.get(name))
        .into_iter()
        .collect();
    let key = json!([id, generation, wal, parameters]).to_string();
    let ttl = if p.get("refresh").is_some_and(|value| value == "true") {
        REFRESH_INTERVAL
    } else {
        CACHE_TTL
    };
    let mut hasher = DefaultHasher::new();
    key.hash(&mut hasher);
    let _refresh = REFRESH_LOCKS[hasher.finish() as usize % REFRESH_LOCKS.len()]
        .lock()
        .await;
    if let Some((at, value)) = a.advice.lock().await.get(&key)
        && at.elapsed() < ttl
    {
        return Ok(value.clone());
    }
    let cacheable = crate::replica::replica_reached(a, &wal)
        .await
        .unwrap_or(false);
    let value = generate_insights(a, id, p).await?;
    if !cacheable {
        return Ok(value);
    }
    let mut cache = a.advice.lock().await;
    if cache.len() >= 256
        && let Some(key) = cache
            .iter()
            .min_by_key(|(_, (at, _))| *at)
            .map(|(key, _)| key.clone())
    {
        cache.remove(&key);
    }
    cache.insert(key, (Instant::now(), value.clone()));
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn insights_use_report_currency_and_preserve_priorities() {
        let totals = json!({"totalIncome":"100.00","totalExpense":"110.01","totalCount":4});
        let budgets = json!([
            {"currency":"USD","status":"EXCEEDED","expenseCategory":"Travel"},
            {"currency":"INR","status":"WARNING","expenseCategory":"Food","period":"MONTHLY"},
            {"currency":"INR","status":"EXCEEDED","expenseCategory":"Rent","period":"MONTHLY"}
        ]);
        let goals =
            vec![json!({"currency":"INR","name":"Emergency fund","progressPercentage":"20.50"})];
        let result = build_insights(&totals, "INR", &budgets, &goals);
        let replay = build_insights(&totals, "INR", &budgets, &goals);
        assert_eq!(result["insights"], replay["insights"]);
        assert!(
            result["summary"]
                .as_str()
                .unwrap()
                .contains("4 reportable entries in INR")
        );
        let notes = result["insights"].as_array().unwrap();
        assert_eq!(notes.len(), 5);
        assert_eq!(notes[0]["priority"], 1);
        assert!(!result.to_string().contains("Travel"));
        assert!(result.to_string().contains("-10.0%"));
    }

    #[test]
    fn empty_period_does_not_calculate_savings_rate() {
        let result = build_insights(&json!({}), "INR", &json!([]), &[]);
        assert!(
            result["summary"]
                .as_str()
                .unwrap()
                .starts_with("No reportable entries")
        );
        assert_eq!(result["insights"][0]["type"], "INFO");
    }
}
