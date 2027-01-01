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

/// Traefik strips this header on every public request and sets it only on
/// the NetworkPolicy-isolated cluster-test listener (:8086).
pub fn is_cluster_test(headers: &HeaderMap) -> bool {
    headers
        .get("x-pfa-cluster-test")
        .is_some_and(|value| value == "1")
}

pub(crate) async fn rate(
    app: &App,
    key: &str,
    replenish: f64,
    burst: f64,
) -> Result<(), AdmissionError> {
    if app.rate_limit_disabled {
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
