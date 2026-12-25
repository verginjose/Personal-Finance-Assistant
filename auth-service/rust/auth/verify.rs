use super::{
    rate_limit::{AdmissionError, active_user, enforced_rate, is_local_test, rate},
    tokens::{bearer, validate_with_optional_key},
};
use crate::app::App;
use crate::error::Error;
use axum::extract::State;
use axum::http::StatusCode;
use axum::http::{HeaderMap, HeaderValue};
use axum::response::IntoResponse;
use axum::response::Response;
use std::collections::HashSet;
use uuid::Uuid;

pub(crate) fn parse_alert_test_5xx_users(raw: &str) -> HashSet<String> {
    raw.split(',')
        .map(|entry| entry.trim().to_ascii_lowercase())
        .filter(|entry| !entry.is_empty())
        .collect()
}

pub(crate) fn should_inject_alert_test_5xx(
    configured: &HashSet<String>,
    email: &str,
    user_id: &str,
) -> bool {
    if configured.is_empty() {
        return false;
    }
    configured.contains(&email.to_ascii_lowercase())
        || configured.contains(&user_id.to_ascii_lowercase())
}

async fn apply_thermal_hold(app: &App, state: Option<String>) -> Result<bool, AdmissionError> {
    let ceiling = match state.as_deref() {
        Some("normal") => 50,
        Some("warm" | "recovery") => 25,
        _ => 10,
    };
    let limit = f64::from(ceiling.min(app.home_public_rps));
    rate(app, "home:global", limit, limit).await?;
    Ok(ceiling < 50)
}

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
    if path.starts_with("/api/auth/") {
        if app.home_safe && path.trim_end_matches('/') != "/api/auth/logout" {
            use redis::AsyncCommands;
            let state: Option<String> = app
                .redis
                .clone()
                .get("pfa:home-safe:thermal")
                .await
                .map_err(Error::internal)?;
            apply_thermal_hold(&app, state).await?;
        }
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
            "/api/query/health",
            "/api/query/analytics/health",
            "/api/bill/health",
        ]
        .contains(&path)
    {
        if app.home_safe {
            use redis::AsyncCommands;
            let state: Option<String> = app
                .redis
                .clone()
                .get("pfa:home-safe:thermal")
                .await
                .map_err(Error::internal)?;
            apply_thermal_hold(&app, state).await?;
        }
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
    // Batch the read-only thermal state lookup with token validation in home-safe mode.
    let (claims, thermal_state) = validate_with_optional_key(
        &app,
        &token,
        stream,
        app.home_safe.then_some("pfa:home-safe:thermal"),
    )
    .await?;
    let thermal_hold = if app.home_safe {
        apply_thermal_hold(&app, thermal_state).await?
    } else {
        false
    };
    if headers.get("authorization").is_none() && claims.purpose.as_deref() != Some("stream") {
        return Err(Error::unauthorized().into());
    }
    if should_inject_alert_test_5xx(&app.alert_test_5xx_users, &claims.sub, &claims.user_id) {
        tracing::error!(
            user_id = %claims.user_id,
            path = %path,
            method = %method,
            "intentional 5xx fault injection for alert test account"
        );
        return Err(AdmissionError::unavailable(
            "Intentional 5xx fault injection for alert testing",
            1,
        ));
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
    if app.home_safe {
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
        if !stream && !path.starts_with("/api/command/notifications") {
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
    if let Some(sid) = claims.sid {
        response.headers_mut().insert(
            "x-session-id",
            HeaderValue::from_str(&sid.to_string()).map_err(Error::internal)?,
        );
    }
    Ok(response)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_alert_test_5xx_users_trims_and_lowercases() {
        let parsed = parse_alert_test_5xx_users(" AlertTest@Example.com , , 1234-ABCD ");
        assert_eq!(parsed.len(), 2);
        assert!(parsed.contains("alerttest@example.com"));
        assert!(parsed.contains("1234-abcd"));
        assert!(parse_alert_test_5xx_users("  , ").is_empty());
    }

    #[test]
    fn should_inject_matches_email_or_user_id_only_when_configured() {
        let empty = parse_alert_test_5xx_users("");
        assert!(!should_inject_alert_test_5xx(
            &empty,
            "alert-test@example.com",
            "00000000-0000-0000-0000-000000000001"
        ));

        let configured = parse_alert_test_5xx_users("Alert-Test@Example.com");
        assert!(should_inject_alert_test_5xx(
            &configured,
            "alert-test@example.com",
            "00000000-0000-0000-0000-000000000001"
        ));
        assert!(!should_inject_alert_test_5xx(
            &configured,
            "real-user@example.com",
            "00000000-0000-0000-0000-000000000002"
        ));
    }
}
