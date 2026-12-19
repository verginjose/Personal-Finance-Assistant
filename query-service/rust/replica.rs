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

pub(crate) async fn wait_replica(a: &App, scopes: &[String]) -> Result<()> {
    use redis::AsyncCommands;
    let keys: Vec<_> = scopes.iter().map(|s| format!("finance:wal:{s}")).collect();
    let wals: Vec<Option<String>> = match a.redis.clone().mget(keys).await {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!(error=%e,"replica watermark unavailable");
            return Ok(());
        }
    };
    // All scopes refer to the same replica; reaching the highest LSN implies
    // reaching every lower watermark. Compare numeric halves, not strings.
    let Some(wal) = wals.into_iter().flatten().max_by_key(|wal| wal_order(wal)) else {
        return Ok(());
    };
    let deadline = std::time::Instant::now() + Duration::from_secs(1);
    let mut delay = Duration::from_millis(10);
    loop {
        if replica_reached(a, &wal).await? || std::time::Instant::now() >= deadline {
            break;
        }
        tokio::time::sleep(
            delay.min(deadline.saturating_duration_since(std::time::Instant::now())),
        )
        .await;
        delay = (delay * 2).min(Duration::from_millis(100));
    }
    Ok(())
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
    use super::wal_order;

    #[test]
    fn wal_order_is_numeric_across_hex_boundaries() {
        assert!(wal_order("0/FF") < wal_order("0/100"));
        assert!(wal_order("0/FFFFFFFF") < wal_order("1/0"));
        assert_eq!(wal_order("invalid"), u64::MAX);
    }
}
