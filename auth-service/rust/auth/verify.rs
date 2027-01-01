use super::{
    rate_limit::{AdmissionError, enforced_rate, is_cluster_test, is_local_test, rate},
    tokens::{bearer, validate},
};
use crate::app::App;
use crate::error::Error;
use axum::extract::State;
use axum::http::StatusCode;
use axum::http::{HeaderMap, HeaderValue};
use axum::response::IntoResponse;
use axum::response::Response;
use uuid::Uuid;

pub(crate) async fn verify(
    State(app): State<App>,
    headers: HeaderMap,
) -> Result<Response, AdmissionError> {
    // This endpoint is reachable only by the edge proxy (NetworkPolicy).
    let skip_rate_limit = is_local_test(&headers) || is_cluster_test(&headers);
    let uri = headers
        .get("x-forwarded-uri")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(Error::unauthorized)?;
    let method = headers
        .get("x-forwarded-method")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("GET");
    let url =
        url::Url::parse(&format!("http://edge{uri}")).map_err(|_| Error::bad("Invalid URI"))?;
    let path = url.path();
    for (k, v) in url.query_pairs() {
        if k == "userId" && !v.is_empty() && Uuid::parse_str(&v).is_err() {
            return Err(Error::bad("userId must be a valid UUID").into());
        }
    }
    if path.starts_with("/api/auth/") {
        let ip = headers
            .get("x-real-ip")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<std::net::IpAddr>().ok())
            .map(|v| v.to_string())
            .unwrap_or_else(|| "unknown".into());
        if method == "POST"
            && (path.starts_with("/api/auth/password/")
                || path.starts_with("/api/auth/recovery/")
                || path == "/api/auth/register/otp"
                || (path == "/api/auth/register" && !skip_rate_limit))
        {
            // Strict global and trusted-edge IP limits apply even during a load test.
            enforced_rate(&app, "recovery:global", 5., 20.).await?;
            enforced_rate(&app, &format!("recovery:ip:{ip}"), 20. / 600., 20.).await?;
            return Ok(StatusCode::OK.into_response());
        }
        let credentials = path == "/api/auth/login" || path == "/api/auth/register";
        if !skip_rate_limit {
            rate(
                &app,
                &format!("ip:{ip}:{path}"),
                if credentials { 5.0 } else { 100.0 },
                if credentials { 20.0 } else { 200.0 },
            )
            .await?;
        }
        return Ok(StatusCode::OK.into_response());
    }
    if path.starts_with("/api/storage/profiles/")
        || [
            "/api/query/health",
            "/api/query/analytics/health",
            "/api/bill/health",
        ]
        .contains(&path)
    {
        return Ok(StatusCode::OK.into_response());
    }
    let stream = path.starts_with("/api/command/notifications/stream");
    let query_ticket = url
        .query_pairs()
        .find(|(k, _)| k == "ticket")
        .map(|(_, v)| v.into_owned());
    let token = bearer(&headers)
        .ok()
        .map(str::to_owned)
        .or(if stream { query_ticket } else { None })
        .ok_or_else(Error::unauthorized)?;
    let claims = validate(&app, &token, stream).await?;
    if headers.get("authorization").is_none() && claims.purpose.as_deref() != Some("stream") {
        return Err(Error::unauthorized().into());
    }
    let analytics = path.starts_with("/api/query/analytics/");
    let policy = if analytics {
        Some(("analytics", 10., 20.))
    } else if path.starts_with("/api/query/")
        || (path.starts_with("/api/command/") && !path.starts_with("/api/command/notifications/"))
    {
        if method == "GET" {
            Some(("read", 50., 100.))
        } else {
            Some(("write", 20., 40.))
        }
    } else {
        None
    };
    if let Some((group, r, b)) = policy
        && !skip_rate_limit
    {
        rate(&app, &format!("{group}:{}", claims.user_id), r, b).await?;
    }
    let mut response = StatusCode::OK.into_response();
    response.headers_mut().insert(
        "x-user-id",
        HeaderValue::from_str(&claims.user_id).map_err(Error::internal)?,
    );
    response.headers_mut().insert(
        "x-session-id",
        HeaderValue::from_str(&claims.sid.to_string()).map_err(Error::internal)?,
    );
    Ok(response)
}
