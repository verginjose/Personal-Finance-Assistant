//! Assemble public API routes and private management routes.

use crate::{
    App, JsonBody, Params, Result, entries, forbidden, groups,
    health::{health, health_service, live, metrics_handler},
    idempotency, notifications,
    observability::observe,
    planning,
    request::{header_user, query_user, same_user},
    storage,
};
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    middleware,
    response::{IntoResponse, Response},
    routing as rt,
};
use serde_json::{Value, json};

async fn create(
    State(a): State<App>,
    h: HeaderMap,
    JsonBody(body): JsonBody<entries::EntryRequest>,
) -> Result<Response> {
    let uid = same_user(&h, body.user_id)?;
    let key = idempotency::key(&h)?;
    if key.is_some_and(|k| {
        k.starts_with("varavu-offline:") && !k.starts_with("varavu-offline:create:")
    }) {
        return Err(crate::bad("Invalid offline transaction key"));
    }
    let value = entries::create(&a, uid, body, key).await?;
    Ok((StatusCode::CREATED, Json(value)).into_response())
}

async fn create_bulk(
    State(a): State<App>,
    h: HeaderMap,
    JsonBody(body): JsonBody<Vec<entries::EntryRequest>>,
) -> Result<Response> {
    let uid = header_user(&h)?;
    if body.is_empty() {
        return Ok(Json(Vec::<Value>::new()).into_response());
    }
    for item in &body {
        if item.user_id != Some(uid) {
            return Err(forbidden("Access denied: User ID mismatch"));
        }
    }
    let value = entries::create_bulk(&a, uid, body, idempotency::online_key(&h)?).await?;
    Ok((StatusCode::CREATED, Json(value)).into_response())
}

fn offline_headers<'a>(
    h: &'a HeaderMap,
    prefix: &str,
) -> Result<(Option<&'a str>, Option<&'a str>)> {
    let key = idempotency::key(h)?;
    let version = h.get("x-entry-version").and_then(|v| v.to_str().ok());
    match (key, version) {
        (None, None) => Ok((None, None)),
        // Legacy Android queues and online clients may omit the version. New
        // mobile operations supply it. A supplied version must still belong to
        // this operation so a stale key cannot be replayed across kinds.
        (Some(key), None) => Ok((Some(key), None)),
        (Some(key), Some(version)) if key.starts_with(prefix) => Ok((Some(key), Some(version))),
        _ => Err(crate::bad("Invalid offline transaction headers")),
    }
}

#[cfg(test)]
mod tests {
    use super::offline_headers;
    use axum::http::{HeaderMap, HeaderValue};

    fn headers(key: Option<&str>, version: Option<&str>) -> HeaderMap {
        let mut map = HeaderMap::new();
        if let Some(key) = key {
            map.insert("x-idempotency-key", HeaderValue::from_str(key).unwrap());
        }
        if let Some(version) = version {
            map.insert("x-entry-version", HeaderValue::from_str(version).unwrap());
        }
        map
    }

    #[test]
    fn accepts_queued_offline_writes_without_a_version() {
        for (key, prefix) in [
            ("varavu-offline:update:abc", "varavu-offline:update:"),
            ("varavu-offline:delete:abc", "varavu-offline:delete:"),
        ] {
            assert_eq!(
                offline_headers(&headers(Some(key), None), prefix).unwrap(),
                (Some(key), None)
            );
        }
    }

    #[test]
    fn keeps_rejecting_mismatched_or_version_without_key() {
        assert!(
            offline_headers(
                &headers(None, Some("2026-12-04T10:00:00")),
                "varavu-offline:update:"
            )
            .is_err()
        );
        assert!(
            offline_headers(
                &headers(
                    Some("varavu-offline:delete:abc"),
                    Some("2026-12-04T10:00:00")
                ),
                "varavu-offline:update:"
            )
            .is_err()
        );
        assert_eq!(
            offline_headers(
                &headers(
                    Some("varavu-offline:update:abc"),
                    Some("2026-12-04T10:00:00")
                ),
                "varavu-offline:update:"
            )
            .unwrap(),
            (
                Some("varavu-offline:update:abc"),
                Some("2026-12-04T10:00:00")
            )
        );
    }
}

async fn update(
    State(a): State<App>,
    h: HeaderMap,
    JsonBody(body): JsonBody<entries::EntryRequest>,
) -> Result<Response> {
    let uid = same_user(&h, body.user_id)?;
    let (key, version) = offline_headers(&h, "varavu-offline:update:")?;
    Ok(Json(entries::update(&a, uid, body, key, version).await?).into_response())
}

#[derive(serde::Deserialize)]
struct PatchAmount {
    amount: Value,
}

async fn patch_amount(
    State(a): State<App>,
    h: HeaderMap,
    Path(id): Path<i64>,
    Query(q): Query<Params>,
    JsonBody(body): JsonBody<PatchAmount>,
) -> Result<Response> {
    let uid = query_user(&h, &q)?;
    let (key, version) =
        if idempotency::key(&h)?.is_some_and(|key| key.starts_with("varavu-offline:amount:")) {
            let (key, version) = offline_headers(&h, "varavu-offline:amount:")?;
            if version.is_none() {
                return Err(crate::bad(
                    "An offline amount edit requires an entry version",
                ));
            }
            (key, version)
        } else {
            (idempotency::online_key(&h)?, None)
        };
    Ok(Json(entries::patch_amount(&a, id, uid, body.amount, key, version).await?).into_response())
}

async fn delete_entry(
    State(a): State<App>,
    h: HeaderMap,
    Path(id): Path<i64>,
    Query(q): Query<Params>,
) -> Result<Response> {
    let uid = query_user(&h, &q)?;
    let (key, version) = offline_headers(&h, "varavu-offline:delete:")?;
    entries::delete(&a, id, uid, key, version).await?;
    Ok(Json(json!({"message":"Entry deleted successfully"})).into_response())
}

async fn bulk_delete(
    State(a): State<App>,
    h: HeaderMap,
    Query(q): Query<Params>,
    JsonBody(ids): JsonBody<Vec<i64>>,
) -> Result<Response> {
    let uid = query_user(&h, &q)?;
    let response = entries::delete_bulk(&a, uid, &ids, idempotency::online_key(&h)?).await?;
    Ok(Json(response).into_response())
}

pub(crate) fn routers(app: App) -> (Router, Router) {
    let router = Router::new()
        .merge(storage::routes().layer(axum::extract::DefaultBodyLimit::max(12 * 1024 * 1024)))
        .merge(groups::routes())
        .merge(planning::routes())
        .merge(notifications::routes())
        .route("/upsert/create", rt::post(create))
        .route("/upsert/create/bulk", rt::post(create_bulk))
        .route("/upsert/update", rt::put(update))
        .route("/upsert/entries/{id}/amount", rt::patch(patch_amount))
        .route("/upsert/delete/{id}", rt::delete(delete_entry))
        .route("/upsert/delete/bulk", rt::post(bulk_delete))
        .route("/upsert/health", rt::get(health_service))
        .route("/actuator/health", rt::get(health))
        .route("/actuator/health/readiness", rt::get(health))
        .route("/actuator/health/liveness", rt::get(live))
        .route("/actuator/prometheus", rt::get(metrics_handler))
        .layer(middleware::from_fn(observe))
        .layer(tower::limit::ConcurrencyLimitLayer::new(200))
        .with_state(app.clone());

    let management = Router::new()
        .route("/actuator/health", rt::get(health))
        .route("/actuator/health/readiness", rt::get(health))
        .route("/actuator/health/liveness", rt::get(live))
        .route("/actuator/prometheus", rt::get(metrics_handler))
        .with_state(app);

    (router, management)
}
