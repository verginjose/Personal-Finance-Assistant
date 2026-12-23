//! Shared generation-tagged Redis read cache for analytics, summaries, and group aggregates.
//!
//! Writes increment `finance:gen:<scope>` and publish a short-lived WAL watermark
//! `finance:wal:<scope>`. Cache keys embed the current generation for every relevant
//! scope, so writes invalidate cached reads immediately without `KEYS`/`SCAN` eviction.
//! Entries are only written to Redis when served from primary or after the replica has
//! caught up to every present WAL watermark (an expired WAL marker means the replica
//! already caught up long ago).

use crate::app::App;
use crate::error::Result;
use crate::replica::{replica_reached, wal_order};
use crate::request::Params;
use redis::AsyncCommands;
use serde_json::Value;
use std::future::Future;
use std::time::Duration;
use tokio::time::timeout;
use uuid::Uuid;

const CACHE_IO_TIMEOUT: Duration = Duration::from_millis(150);
pub(crate) const ANALYTICS_TTL_SECS: u64 = 3600;
pub(crate) const TIME_SENSITIVE_TTL_SECS: u64 = 300;

pub(crate) struct CacheSpec<'a> {
    pub(crate) scopes: &'a [String],
    pub(crate) route: &'a str,
    pub(crate) params: &'a Params,
    pub(crate) viewer: Option<Uuid>,
    pub(crate) ttl_secs: u64,
    pub(crate) force_refresh: bool,
}

struct CacheLookup {
    key: String,
    max_wal: Option<String>,
    hit: Option<Value>,
}

fn fnv1a_128_hex(input: &[u8]) -> String {
    const OFFSET_BASIS: u128 = 0x6c62272e07bb014262b821756295c58d;
    const PRIME: u128 = 0x0000000001000000000000000000013b;
    let mut hash = OFFSET_BASIS;
    for &byte in input {
        hash ^= u128::from(byte);
        hash = hash.wrapping_mul(PRIME);
    }
    format!("{hash:032x}")
}

pub(crate) fn cache_key(
    scope_gens: &[(String, u64)],
    route: &str,
    params: &Params,
    viewer: Option<Uuid>,
) -> String {
    let mut canonical = String::new();
    for (scope, generation) in scope_gens {
        canonical.push_str(scope);
        canonical.push('=');
        canonical.push_str(&generation.to_string());
        canonical.push(';');
    }
    if let Some(viewer) = viewer {
        canonical.push_str("viewer=");
        canonical.push_str(&viewer.to_string());
        canonical.push(';');
    }
    canonical.push_str(route);
    canonical.push('?');
    let mut pairs: Vec<(&String, &String)> = params
        .iter()
        .filter(|(k, _)| !matches!(k.as_str(), "userId" | "consistency" | "refresh"))
        .collect();
    pairs.sort_unstable_by(|a, b| a.0.cmp(b.0).then_with(|| a.1.cmp(b.1)));
    for (k, v) in pairs {
        canonical.push_str(k);
        canonical.push('=');
        canonical.push_str(v);
        canonical.push('&');
    }
    let scope_tag = scope_gens
        .first()
        .map(|(s, g)| format!("{s}:{g}"))
        .unwrap_or_else(|| "global:0".into());
    format!(
        "finance:read:v1:{scope_tag}:{}",
        fnv1a_128_hex(canonical.as_bytes())
    )
}

async fn lookup(
    a: &App,
    scopes: &[String],
    route: &str,
    params: &Params,
    viewer: Option<Uuid>,
    skip_read: bool,
) -> Option<CacheLookup> {
    if scopes.is_empty() {
        return None;
    }
    let mut redis = a.redis.clone();
    let mut keys = Vec::with_capacity(scopes.len() * 2);
    for scope in scopes {
        keys.push(format!("finance:gen:{scope}"));
        keys.push(format!("finance:wal:{scope}"));
    }
    let raw: Vec<Option<String>> = timeout(CACHE_IO_TIMEOUT, redis.mget(&keys))
        .await
        .ok()?
        .ok()?;
    if raw.len() != keys.len() {
        return None;
    }
    let mut scope_gens = Vec::with_capacity(scopes.len());
    let mut max_wal: Option<String> = None;
    for (idx, scope) in scopes.iter().enumerate() {
        let generation = raw[idx * 2]
            .as_deref()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);
        scope_gens.push((scope.clone(), generation));
        if let Some(wal) = raw[idx * 2 + 1].as_ref()
            && max_wal
                .as_deref()
                .is_none_or(|cur| wal_order(wal) > wal_order(cur))
        {
            max_wal = Some(wal.clone());
        }
    }
    let key = cache_key(&scope_gens, route, params, viewer);
    let hit = if skip_read {
        None
    } else {
        let payload: Option<String> = timeout(CACHE_IO_TIMEOUT, redis.get(&key))
            .await
            .ok()?
            .ok()?;
        payload.and_then(|json| serde_json::from_str(&json).ok())
    };
    Some(CacheLookup { key, max_wal, hit })
}

pub(crate) async fn get_or_compute<F, Fut>(
    a: &App,
    spec: CacheSpec<'_>,
    compute: F,
) -> Result<Value>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<Value>>,
{
    let entry = lookup(
        a,
        spec.scopes,
        spec.route,
        spec.params,
        spec.viewer,
        spec.force_refresh || a.is_primary,
    )
    .await;
    if let Some(CacheLookup { hit: Some(val), .. }) = entry {
        return Ok(val);
    }
    let value = compute().await?;
    if let Some(CacheLookup { key, max_wal, .. }) = entry {
        let cacheable = if a.is_primary {
            true
        } else if let Some(wal) = max_wal {
            replica_reached(a, &wal).await.unwrap_or(false)
        } else {
            true
        };
        if cacheable {
            let mut redis = a.redis.clone();
            let _ = timeout(
                CACHE_IO_TIMEOUT,
                redis.set_ex::<_, _, ()>(key, value.to_string(), spec.ttl_secs),
            )
            .await;
        }
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_key_ignores_control_params_and_tracks_generation_and_timezone() {
        let mut p1 = Params::new();
        p1.insert("userId".into(), "u1".into());
        p1.insert("timelineType".into(), "MONTHLY".into());
        p1.insert("tzOffsetMinutes".into(), "330".into());
        p1.insert("consistency".into(), "primary".into());

        let mut p2 = Params::new();
        p2.insert("tzOffsetMinutes".into(), "330".into());
        p2.insert("timelineType".into(), "MONTHLY".into());
        p2.insert("refresh".into(), "true".into());

        let g1 = vec![("user:u1".to_string(), 1)];
        let g2 = vec![("user:u1".to_string(), 2)];
        assert_eq!(
            cache_key(&g1, "/query/analytics/timeline-chart", &p1, None),
            cache_key(&g1, "/query/analytics/timeline-chart", &p2, None)
        );
        assert_ne!(
            cache_key(&g1, "/query/analytics/timeline-chart", &p1, None),
            cache_key(&g2, "/query/analytics/timeline-chart", &p1, None)
        );

        let mut p3 = p2.clone();
        p3.insert("tzOffsetMinutes".into(), "0".into());
        assert_ne!(
            cache_key(&g1, "/query/analytics/timeline-chart", &p1, None),
            cache_key(&g1, "/query/analytics/timeline-chart", &p3, None)
        );
    }
}
