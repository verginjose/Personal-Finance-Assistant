use super::{
    rate_limit::{AdmissionError, active_user, is_local_test, rate},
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
    let skip_rate_limit = is_local_test(&headers) && !app.home_safe;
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
    let thermal_hold = if app.home_safe && path.trim_end_matches('/') != "/api/auth/logout" {
        use redis::AsyncCommands;
        let state: Option<String> = app
            .redis
            .clone()
            .get("pfa:home-safe:thermal")
            .await
            .map_err(Error::internal)?;
        let ceiling = match state.as_deref() {
            Some("normal") => 50,
            Some("warm" | "recovery") => 25,
            _ => 10,
        };
        let limit = f64::from(ceiling.min(app.home_public_rps));
        rate(&app, "home:global", limit, limit).await?;
        ceiling < 50
    } else {
        false
    };
    if path.starts_with("/api/auth/") {
        let ip = headers
            .get("x-real-ip")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<std::net::IpAddr>().ok())
            .map(|v| v.to_string())
            .unwrap_or_else(|| "unknown".into());
        let credentials = path == "/api/auth/login" || path == "/api/auth/register";
        if app.home_safe {
            let (group, replenish, burst) = match path.trim_end_matches('/') {
                "/api/auth/login" => ("login", 5. / 60., 5.),
                "/api/auth/register" => ("register", 3. / 60., 3.),
                "/api/auth/logout" => return Ok(StatusCode::OK.into_response()),
                _ => ("auth", 2., 5.),
            };
            rate(&app, &format!("home:ip:{ip}:{group}"), replenish, burst).await?;
        } else if !skip_rate_limit {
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
            "/api/upsert/health",
            "/api/analytics/health",
            "/api/bill/health",
        ]
        .contains(&path)
    {
        return Ok(StatusCode::OK.into_response());
    }
    let stream = path.starts_with("/api/upsert/notifications/stream");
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
    let policy = if path.starts_with("/api/analytics/") {
        Some(("analytics", 10., 20.))
    } else if path.starts_with("/api/upsert/") && !path.starts_with("/api/upsert/notifications/") {
        if method == "GET" {
            Some(("read", 50., 100.))
        } else {
            Some(("write", 20., 40.))
        }
    } else {
        None
    };
    if app.home_safe {
        let analytics = path.starts_with("/api/analytics/");
        let ocr = method == "POST"
            && (path.starts_with("/api/bill/process/")
                || path.starts_with("/api/bill/batch-process/"));
        if thermal_hold && (ocr || analytics) {
            return Err(AdmissionError::unavailable(
                "Expensive work temporarily paused",
                15,
            ));
        }
        let (group, replenish, burst) = if ocr {
            ("ocr", 2. / 60., 2.)
        } else if stream {
            ("stream", 6. / 60., 3.)
        } else if analytics {
            ("analytics", 1., 3.)
        } else if method == "GET" || method == "HEAD" {
            ("read", 5., 10.)
        } else {
            ("write", 2., 5.)
        };
        rate(
            &app,
            &format!("home:{group}:{}", claims.user_id),
            replenish,
            burst,
        )
        .await?;
        if ocr {
            rate(&app, "home:ocr", 3. / 60., 3.).await?;
        }
        if analytics {
            rate(&app, "home:analytics", 5., 5.).await?;
        }
        if !stream && !path.starts_with("/api/upsert/notifications") {
            active_user(&app, &claims.user_id).await?;
        }
    } else if let Some((group, r, b)) = policy
        && !skip_rate_limit
    {
        rate(&app, &format!("{group}:{}", claims.user_id), r, b).await?;
    }
    let mut response = StatusCode::OK.into_response();
    response.headers_mut().insert(
        "x-user-id",
        HeaderValue::from_str(&claims.user_id).map_err(Error::internal)?,
    );
    Ok(response)
}
