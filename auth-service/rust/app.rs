//! Shared application state cloned cheaply into request handlers.

use redis::aio::ConnectionManager;
use std::collections::HashSet;
use std::sync::Arc;
use tokio::sync::Semaphore;

#[derive(Clone)]
pub(crate) struct App {
    pub(crate) redis: ConnectionManager,
    pub(crate) db: sqlx::PgPool,
    pub(crate) key: Vec<u8>,
    pub(crate) mailer: Option<crate::auth::Mailer>,
    pub(crate) hash_slots: Arc<Semaphore>,
    pub(crate) metrics: metrics_exporter_prometheus::PrometheusHandle,
    // Load-test switch: when set, the per-IP/per-user token buckets in
    // `/internal/verify` are skipped so a capacity test measures the services
    // rather than the limiter. Off unless RATE_LIMIT_DISABLED=true.
    pub(crate) rate_limit_disabled: bool,
    pub(crate) home_safe: bool,
    pub(crate) home_public_rps: u32,
    pub(crate) home_active_users: u32,
    // Opt-in fault-injection switch for alert testing: lowercased emails or
    // user IDs configured via ALERT_TEST_5XX_USERS receive HTTP 503 on
    // authenticated `/internal/verify` calls without affecting other users.
    pub(crate) alert_test_5xx_users: Arc<HashSet<String>>,
}
