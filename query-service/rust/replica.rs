//! Read-your-writes guard: wait briefly for the replica to reach Command’s WAL watermark.

use crate::{app::App, error::Result};
use std::time::Duration;

pub(crate) async fn replica_reached(a: &App, wal: &str) -> Result<bool> {
    Ok(sqlx::query_scalar::<_, bool>(
        "SELECT coalesce(pg_last_wal_replay_lsn()>=$1::text::pg_lsn,true)",
    )
    .bind(wal)
    .fetch_one(&a.db)
    .await?)
}

const WAIT_LIMIT: Duration = Duration::from_millis(30);
const POLL_INTERVAL: Duration = Duration::from_millis(10);

enum Replay {
    NoWatermark,
    Unavailable,
    CaughtUp,
}

// Bound the whole guard, including Redis, pool acquisition and in-flight probes.
async fn needs_primary(guard: impl Future<Output = Result<Replay>>) -> Result<bool> {
    let start = tokio::time::Instant::now();
    let (outcome, result) = match tokio::time::timeout(WAIT_LIMIT, guard).await {
        Ok(Ok(Replay::NoWatermark)) => ("no_watermark", Ok(false)),
        Ok(Ok(Replay::CaughtUp)) => ("caught_up", Ok(false)),
        Ok(Ok(Replay::Unavailable)) => ("watermark_unavailable", Ok(true)),
        Ok(Err(err)) => ("probe_error", Err(err)),
        Err(_) => ("timeout", Ok(true)),
    };
    metrics::histogram!("pfa_query_replica_wait_seconds", "outcome" => outcome)
        .record(start.elapsed().as_secs_f64());
    result
}

pub(crate) async fn fallback_required(a: &App, scopes: &[String]) -> Result<bool> {
    needs_primary(replica_ready(a, scopes)).await
}

async fn replica_ready(a: &App, scopes: &[String]) -> Result<Replay> {
    use redis::AsyncCommands;
    let keys: Vec<_> = scopes.iter().map(|s| format!("finance:wal:{s}")).collect();
    let wals: Vec<Option<String>> = match a.redis.clone().mget(keys).await {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!(error=%e,"replica watermark unavailable");
            return Ok(Replay::Unavailable);
        }
    };
    // All scopes refer to the same replica; reaching the highest LSN implies
    // reaching every lower watermark. Compare numeric halves, not strings.
    let Some(wal) = wals.into_iter().flatten().max_by_key(|wal| wal_order(wal)) else {
        return Ok(Replay::NoWatermark);
    };
    poll_replay(|| replica_reached(a, &wal)).await
}

async fn poll_replay<F, Fut>(mut probe: F) -> Result<Replay>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<bool>>,
{
    while !probe().await? {
        tokio::time::sleep(POLL_INTERVAL).await;
    }
    Ok(Replay::CaughtUp)
}

pub(crate) fn wal_order(wal: &str) -> u64 {
    let parsed = wal.split_once('/').and_then(|(high, low)| {
        Some(
            (u64::from(u32::from_str_radix(high, 16).ok()?) << 32)
                | u64::from(u32::from_str_radix(low, 16).ok()?),
        )
    });
    // Let PostgreSQL reject an invalid watermark instead of silently ignoring it.
    parsed.unwrap_or(u64::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn replica_catches_up_before_deadline() {
        let start = tokio::time::Instant::now();
        let guard = poll_replay(|| async { Ok(start.elapsed() >= POLL_INTERVAL) });
        assert!(!needs_primary(guard).await.unwrap());
        assert_eq!(start.elapsed(), POLL_INTERVAL);
    }

    #[tokio::test(start_paused = true)]
    async fn lag_and_stalled_io_fall_back_at_deadline() {
        let start = tokio::time::Instant::now();
        assert!(
            needs_primary(poll_replay(|| async { Ok(false) }))
                .await
                .unwrap()
        );
        assert_eq!(start.elapsed(), WAIT_LIMIT);
        assert!(needs_primary(std::future::pending()).await.unwrap());
        assert_eq!(start.elapsed(), WAIT_LIMIT * 2);
    }

    #[tokio::test]
    async fn unavailable_watermark_uses_primary_but_sql_errors_propagate() {
        assert!(
            needs_primary(async { Ok(Replay::Unavailable) })
                .await
                .unwrap()
        );
        assert!(
            !needs_primary(async { Ok(Replay::NoWatermark) })
                .await
                .unwrap()
        );
        assert!(
            needs_primary(async { Err(sqlx::Error::PoolClosed.into()) })
                .await
                .is_err()
        );
    }

    #[test]
    fn wal_order_is_numeric_across_hex_boundaries() {
        assert!(wal_order("0/FF") < wal_order("0/100"));
        assert!(wal_order("0/FFFFFFFF") < wal_order("1/0"));
        assert_eq!(wal_order("invalid"), u64::MAX);
    }
}
