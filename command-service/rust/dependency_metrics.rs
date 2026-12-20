//! Sample dependencies off the request path using existing connections.
use crate::App;
use std::time::Duration;

pub(crate) async fn collect(app: App) {
    let mut timer = tokio::time::interval(Duration::from_secs(60));
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        timer.tick().await;
        let database = tokio::time::timeout(Duration::from_secs(5), postgres(&app));
        let cache = tokio::time::timeout(Duration::from_secs(5), redis_stats(&app));
        let (db, redis) = tokio::join!(database, cache);
        metrics::gauge!("pfa_postgres_sample_ok").set(if matches!(db, Ok(Ok(()))) {
            1.0
        } else {
            0.0
        });
        metrics::gauge!("pfa_redis_sample_ok").set(if matches!(redis, Ok(true)) {
            1.0
        } else {
            0.0
        });
    }
}

async fn postgres(app: &App) -> sqlx::Result<()> {
    // replay_lag can be NULL on an idle, fully caught-up replica.
    let (connections, streaming, lag): (f64, i64, Option<f64>) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM pg_stat_activity WHERE backend_type='client backend')
                    * 100.0::float8 / current_setting('max_connections')::int,
                count(*) FILTER (WHERE state='streaming'),
                max(CASE WHEN replay_lsn >= pg_current_wal_lsn() THEN 0
                         ELSE extract(epoch FROM replay_lag) END)
                  FILTER (WHERE state='streaming')::float8
         FROM pg_stat_replication",
    )
    .fetch_one(&app.db)
    .await?;
    metrics::gauge!("pfa_postgres_connections_percent").set(connections);
    metrics::gauge!("pfa_postgres_streaming_replicas").set(streaming as f64);
    metrics::gauge!("pfa_postgres_replay_lag_seconds").set(lag.unwrap_or(-1.0));
    Ok(())
}

async fn redis_stats(app: &App) -> bool {
    let mut connection = app.redis.clone();
    let Ok(info) = redis::cmd("INFO")
        .arg("memory")
        .arg("stats")
        .query_async::<String>(&mut connection)
        .await
    else {
        return false;
    };
    let field = |key: &str| {
        info.lines().find_map(|line| {
            let (name, value) = line.split_once(':')?;
            (name == key).then(|| value.parse::<f64>().ok()).flatten()
        })
    };
    let (Some(used), Some(limit), Some(evicted)) = (
        field("used_memory"),
        field("maxmemory"),
        field("evicted_keys"),
    ) else {
        return false;
    };
    metrics::gauge!("pfa_redis_used_bytes").set(used);
    metrics::gauge!("pfa_redis_maxmemory_bytes").set(limit);
    metrics::gauge!("pfa_redis_evicted_keys_total").set(evicted);
    true
}
