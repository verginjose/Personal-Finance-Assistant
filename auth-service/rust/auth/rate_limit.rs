//! Redis token buckets and the trusted loopback test-listener exemption.

use crate::{app::App, error::Error};
use axum::{
    http::{HeaderMap, HeaderValue, StatusCode, header::RETRY_AFTER},
    response::{IntoResponse, Response},
};

pub(crate) struct AdmissionError(Error, Option<u64>);

impl AdmissionError {
    pub(crate) fn into_error(self) -> Error {
        self.0
    }

    pub(crate) fn unavailable(message: &str, delay: u64) -> Self {
        Self(
            Error(StatusCode::SERVICE_UNAVAILABLE, message.into()),
            Some(delay),
        )
    }
}

impl From<Error> for AdmissionError {
    fn from(error: Error) -> Self {
        let retry = (error.0 == StatusCode::SERVICE_UNAVAILABLE).then_some(1);
        Self(error, retry)
    }
}

impl IntoResponse for AdmissionError {
    fn into_response(self) -> Response {
        let mut response = self.0.into_response();
        if let Some(delay) = self.1 {
            response
                .headers_mut()
                .insert(RETRY_AFTER, HeaderValue::from(delay));
        }
        response
    }
}

/// Traefik strips this header on every public request and sets it only on
/// its loopback-only test listener. /internal/verify admits only edge traffic.
pub fn is_local_test(headers: &HeaderMap) -> bool {
    headers
        .get("x-pfa-local-test")
        .is_some_and(|value| value == "1")
}

pub(crate) async fn rate(
    app: &App,
    key: &str,
    replenish: f64,
    burst: f64,
) -> Result<(), AdmissionError> {
    if app.rate_limit_disabled && !app.home_safe {
        return Ok(());
    }
    enforced_rate(app, key, replenish, burst).await
}

// Recovery limits must not be bypassed by a capacity test or local listener.
pub(crate) async fn enforced_rate(
    app: &App,
    key: &str,
    replenish: f64,
    burst: f64,
) -> Result<(), AdmissionError> {
    let wait: u64 = redis::Script::new(r#"
        local t=redis.call('TIME'); local now=tonumber(t[1])+tonumber(t[2])/1000000
        local data=redis.call('HMGET',KEYS[1],'tokens','at'); local tokens=tonumber(data[1]) or tonumber(ARGV[2]); local at=tonumber(data[2]) or now
        tokens=math.min(tonumber(ARGV[2]),tokens+math.max(0,now-at)*tonumber(ARGV[1])); local wait=0
        if tokens>=1 then tokens=tokens-1 else wait=math.ceil((1-tokens)/tonumber(ARGV[1])) end
        redis.call('HSET',KEYS[1],'tokens',tokens,'at',now); redis.call('EXPIRE',KEYS[1],math.ceil(2*tonumber(ARGV[2])/tonumber(ARGV[1]))); return wait
    "#).key(format!("native_rate:{key}")).arg(replenish).arg(burst).invoke_async(&mut app.redis.clone()).await.map_err(Error::internal)?;
    if wait > 0 {
        return Err(AdmissionError(
            Error(StatusCode::TOO_MANY_REQUESTS, "Rate limit exceeded".into()),
            Some(wait),
        ));
    }
    Ok(())
}

// A single Redis sorted set bounds the number of distinct active accounts.
pub(crate) async fn active_user(app: &App, id: &str) -> Result<(), AdmissionError> {
    let wait: u64 = redis::Script::new(
        r#"
        local t = redis.call('TIME')
        local now = tonumber(t[1]) + tonumber(t[2]) / 1000000
        redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
        if not redis.call('ZSCORE', KEYS[1], ARGV[1]) and redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[2]) then
            local first = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
            return math.max(1, math.ceil(tonumber(first[2]) - now))
        end
        redis.call('ZADD', KEYS[1], now + 120, ARGV[1])
        redis.call('EXPIRE', KEYS[1], 120)
        return 0
    "#,
    )
    .key("native_home_safe:active")
    .arg(id)
    .arg(app.home_active_users)
    .invoke_async(&mut app.redis.clone())
    .await
    .map_err(Error::internal)?;
    if wait > 0 {
        return Err(AdmissionError(
            Error(
                StatusCode::SERVICE_UNAVAILABLE,
                "Active user capacity reached".into(),
            ),
            Some(wait),
        ));
    }
    Ok(())
}
