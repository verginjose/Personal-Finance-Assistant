//! Sample Redis off the request path using the existing connection.
use crate::App;
use std::time::Duration;

pub(crate) async fn collect(app: App) {
    let mut timer = tokio::time::interval(Duration::from_secs(60));
    timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        timer.tick().await;
        let redis = tokio::time::timeout(Duration::from_secs(5), redis_stats(&app)).await;
        metrics::gauge!("pfa_redis_sample_ok").set(if matches!(redis, Ok(true)) {
            1.0
        } else {
            0.0
        });
    }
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
