//! Request logging and latency metrics.

use axum::{extract::Request, middleware::Next, response::Response};

/// Map every request path to a bounded route template so dynamic IDs or
/// unknown 404 paths never create unbounded Prometheus label cardinality.
pub fn normalize_route(path: &str) -> &'static str {
    match path {
        "/actuator/health" => "/actuator/health",
        "/actuator/health/readiness" => "/actuator/health/readiness",
        "/actuator/health/liveness" => "/actuator/health/liveness",
        "/actuator/prometheus" => "/actuator/prometheus",
        "/query/health" => "/query/health",
        "/query/analytics/health" => "/query/analytics/health",
        "/query/dashboard" => "/query/dashboard",
        "/query/ledger/snapshot" => "/query/ledger/snapshot",
        "/query/summary" => "/query/summary",
        "/query/entries" => "/query/entries",
        "/query/entries/export" => "/query/entries/export",
        "/query/search" => "/query/search",
        "/query/recurring" => "/query/recurring",
        "/query/goals" => "/query/goals",
        "/query/budgets" => "/query/budgets",
        "/query/subscriptions" => "/query/subscriptions",
        "/query/groups" => "/query/groups",
        "/query/groups/friends" => "/query/groups/friends",
        "/query/groups/shared-people" => "/query/groups/shared-people",
        "/query/groups/members" => "/query/groups/members",
        "/query/analytics/category-pie-chart" => "/query/analytics/category-pie-chart",
        "/query/analytics/timeline-chart" => "/query/analytics/timeline-chart",
        "/query/analytics/comprehensive" => "/query/analytics/comprehensive",
        "/query/analytics/transaction-entries" => "/query/analytics/transaction-entries",
        "/query/analytics/transactions/by-type" => "/query/analytics/transactions/by-type",
        "/query/analytics/transactions/income-by-category" => {
            "/query/analytics/transactions/income-by-category"
        }
        "/query/analytics/budgets/trends" => "/query/analytics/budgets/trends",
        "/query/analytics/ai-insights" => "/query/analytics/ai-insights",
        _ if path.starts_with("/query/goals/") => "/query/goals/{id}",
        _ if path.starts_with("/query/groups/") => "/query/groups/{id}",
        _ if path.starts_with("/query/entries/") => "/query/entries/{id}",
        _ if path.starts_with("/query/analytics/goals/") => "/query/analytics/goals/{id}/forecast",
        _ => "unmatched",
    }
}

pub async fn observe(req: Request, next: Next) -> Response {
    let now = std::time::Instant::now();
    let route = normalize_route(req.uri().path());
    let method = req.method().to_string();
    let r = next.run(req).await;
    let status = r.status().as_u16();
    let elapsed_ms = now.elapsed().as_millis() as u64;
    if route.starts_with("/actuator/") {
        // Probes and scrapes are constant background noise; keep them at debug.
        tracing::debug!(method = %method, uri = %route, status, elapsed_ms, "request");
    } else if status >= 500 {
        tracing::error!(method = %method, uri = %route, status, elapsed_ms, "request failed");
    } else {
        tracing::info!(method = %method, uri = %route, status, elapsed_ms, "request");
    }
    metrics::histogram!(
        "http_server_requests_seconds",
        "uri" => route,
        "method" => method,
        "status" => status.to_string()
    )
    .record(now.elapsed().as_secs_f64());
    r
}

#[cfg(test)]
mod tests {
    use super::normalize_route;

    #[test]
    fn normalizes_dynamic_and_unknown_routes() {
        assert_eq!(normalize_route("/query/goals"), "/query/goals");
        assert_eq!(normalize_route("/query/goals/12345"), "/query/goals/{id}");
        assert_eq!(
            normalize_route("/query/goals/550e8400-e29b-41d4-a716-446655440000"),
            "/query/goals/{id}"
        );
        assert_eq!(
            normalize_route("/query/groups/42/expenses"),
            "/query/groups/{id}"
        );
        assert_eq!(
            normalize_route("/query/groups/members"),
            "/query/groups/members"
        );
        assert_eq!(
            normalize_route("/query/entries/export"),
            "/query/entries/export"
        );
        assert_eq!(normalize_route("/query/entries/99"), "/query/entries/{id}");
        assert_eq!(
            normalize_route("/query/analytics/goals/7/forecast"),
            "/query/analytics/goals/{id}/forecast"
        );
        assert_eq!(normalize_route("/query/unknown/12345"), "unmatched");
        assert_eq!(normalize_route("/random-probe"), "unmatched");
    }
}
