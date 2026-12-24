//! Aggregated initial dashboard read model with bounded concurrency and independent optional sections.

use crate::app::App;
use crate::error::Result;
use crate::request::{Params, dates, integer};
use crate::{analytics, ledger, planning};
use serde_json::{Value, json};
use uuid::Uuid;

fn parse_recent_limit(p: &Params) -> i64 {
    p.get("size")
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(3)
        .clamp(1, 20)
}

fn previous_summary_params(p: &Params) -> Option<Params> {
    let start = p.get("prevStartDate")?.trim();
    let end = p.get("prevEndDate")?.trim();
    if start.is_empty() || end.is_empty() {
        return None;
    }
    let mut prev = Params::new();
    prev.insert("startDate".into(), start.to_string());
    prev.insert("endDate".into(), end.to_string());
    if let Some(tz) = p.get("tzOffsetMinutes") {
        prev.insert("tzOffsetMinutes".into(), tz.clone());
    }
    if let Some(c) = p.get("currency") {
        prev.insert("currency".into(), c.clone());
    }
    Some(prev)
}

pub async fn dashboard(a: &App, id: Uuid, p: &Params) -> Result<Value> {
    let _ = integer(p, "tzOffsetMinutes", 0)?.clamp(-1080, 1080);
    let _ = dates(p, false)?;

    let mut recent_params = Params::new();
    recent_params.insert("page".into(), "0".into());
    recent_params.insert("size".into(), parse_recent_limit(p).to_string());
    for key in [
        "startDate",
        "endDate",
        "startUtc",
        "endUtc",
        "tzOffsetMinutes",
        "currency",
    ] {
        if let Some(v) = p.get(key) {
            recent_params.insert(key.into(), v.clone());
        }
    }

    let mut cat_params = Params::new();
    cat_params.insert("transactionFilter".into(), "EXPENSE".into());
    cat_params.insert("timelineType".into(), "MONTHLY".into());
    if let Some(start) = p.get("startDate") {
        cat_params.insert(
            "startDate".into(),
            if start.len() == 10 {
                format!("{start}T00:00:00")
            } else {
                start.clone()
            },
        );
    }
    if let Some(end) = p.get("endDate") {
        cat_params.insert(
            "endDate".into(),
            if end.len() == 10 {
                format!("{end}T23:59:59.999")
            } else {
                end.clone()
            },
        );
    }
    for key in ["tzOffsetMinutes", "currency"] {
        if let Some(v) = p.get(key) {
            cat_params.insert(key.into(), v.clone());
        }
    }

    let prev_params = previous_summary_params(p);
    let scopes = [format!("user:{id}")];

    let summary_fut = crate::cache::get_or_compute(
        a,
        crate::cache::CacheSpec {
            scopes: &scopes,
            route: "/query/summary",
            params: p,
            viewer: None,
            ttl_secs: crate::cache::ANALYTICS_TTL_SECS,
            force_refresh: false,
        },
        || ledger::summary(a, id, p),
    );
    let recent_fut = ledger::entries(a, id, &recent_params, None, false, None);
    let category_fut = crate::cache::get_or_compute(
        a,
        crate::cache::CacheSpec {
            scopes: &scopes,
            route: "/query/analytics/category-pie-chart",
            params: &cat_params,
            viewer: None,
            ttl_secs: crate::cache::ANALYTICS_TTL_SECS,
            force_refresh: false,
        },
        || analytics::category(a, id, &cat_params),
    );
    let subs_fut = planning::subscriptions(a, id, p);
    let prev_fut = async {
        match prev_params.as_ref() {
            Some(prev) => Some(
                crate::cache::get_or_compute(
                    a,
                    crate::cache::CacheSpec {
                        scopes: &scopes,
                        route: "/query/summary",
                        params: prev,
                        viewer: None,
                        ttl_secs: crate::cache::ANALYTICS_TTL_SECS,
                        force_refresh: false,
                    },
                    || ledger::summary(a, id, prev),
                )
                .await,
            ),
            None => None,
        }
    };

    let (summary_res, recent_res, category_res, subs_res, prev_res) =
        tokio::join!(summary_fut, recent_fut, category_fut, subs_fut, prev_fut);

    let summary = summary_res?;
    let recent_entries = recent_res?;
    let mut partial_errors = Vec::new();
    let previous_summary = match prev_res {
        Some(Ok(v)) => Some(v),
        Some(Err(_)) => {
            partial_errors.push("previousSummary");
            None
        }
        None => None,
    };
    let category_breakdown = match category_res {
        Ok(v) => Some(v),
        Err(_) => {
            partial_errors.push("categoryBreakdown");
            None
        }
    };
    let subscriptions = match subs_res {
        Ok(v) => Some(v),
        Err(_) => {
            partial_errors.push("subscriptions");
            None
        }
    };

    Ok(json!({
        "summary": summary,
        "previousSummary": previous_summary,
        "recentEntries": recent_entries,
        "categoryBreakdown": category_breakdown,
        "subscriptions": subscriptions,
        "partialErrors": partial_errors,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clamps_recent_entry_limit_and_requires_both_previous_dates() {
        let mut p = Params::new();
        assert_eq!(parse_recent_limit(&p), 3);
        p.insert("size".into(), "50".into());
        assert_eq!(parse_recent_limit(&p), 20);
        p.insert("size".into(), "0".into());
        assert_eq!(parse_recent_limit(&p), 1);

        p.insert("prevStartDate".into(), "2026-11-01".into());
        assert!(previous_summary_params(&p).is_none());
        p.insert("prevEndDate".into(), "2026-11-24".into());
        let prev = previous_summary_params(&p).unwrap();
        assert_eq!(
            prev.get("startDate").map(String::as_str),
            Some("2026-11-01")
        );
        assert_eq!(prev.get("endDate").map(String::as_str), Some("2026-11-24"));
    }
}
