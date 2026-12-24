use super::changes::{self, parse_cursor};
use super::events::StreamFrame;
use super::{session_header, user_header};
use crate::{App, JsonBody, Params, Result, bad, idempotency, ts};
use axum::{
    Json,
    extract::{Path, Query, State},
    http::{HeaderMap, HeaderValue},
    response::{
        IntoResponse, Response,
        sse::{Event, Sse},
    },
};
use futures_util::stream;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::convert::Infallible;
use std::time::Duration;
use tokio::sync::mpsc;

pub(super) async fn stream_notifications(
    State(a): State<App>,
    h: HeaderMap,
    Query(q): Query<Params>,
) -> Result<Response> {
    let user = user_header(&h)?;
    let sid = session_header(&h);
    let cursor = match q.get("cursor").map(String::as_str) {
        Some(raw) if !raw.trim().is_empty() => {
            Some(parse_cursor(raw).ok_or_else(|| bad("Invalid change cursor"))?)
        }
        _ => None,
    };

    // Subscribe BEFORE querying replay so live events cannot fall into the gap.
    let (conn_id, mut subscriber) = a.events.subscribe(user, sid).await;
    let replay = match cursor {
        Some(cursor_id) => match changes::replay_since(&a.db, user, cursor_id, 200).await {
            Ok(page) => Some(page),
            Err(error) => {
                a.events.unsubscribe(user, conn_id).await;
                return Err(error);
            }
        },
        None => None,
    };
    let latest = if cursor.is_none() {
        changes::latest_cursor(&a.db, user).await.ok().flatten()
    } else {
        None
    };

    let (tx, rx) = mpsc::channel::<std::result::Result<Event, Infallible>>(64);
    let events_hub = a.events.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(15));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let connect_data = latest.unwrap_or_else(|| "connected".into());
        if tx
            .send(Ok(Event::default().event("ping").data(connect_data)))
            .await
            .is_err()
        {
            events_hub.unsubscribe(user, conn_id).await;
            return;
        }

        let mut seen_replay_ids: HashSet<String> = HashSet::new();
        if let Some(page) = replay {
            if page.resync_required {
                let reason = json!({
                    "reason": "cursor-expired",
                    "nextCursor": page.next_cursor,
                })
                .to_string();
                if tx
                    .send(Ok(Event::default().event("resync-required").data(reason)))
                    .await
                    .is_err()
                {
                    events_hub.unsubscribe(user, conn_id).await;
                    return;
                }
            } else {
                for ev in page.events {
                    seen_replay_ids.insert(ev.event_id.clone());
                    let data = serde_json::to_string(&ev).unwrap_or_default();
                    if tx
                        .send(Ok(Event::default().event("change").data(data)))
                        .await
                        .is_err()
                    {
                        events_hub.unsubscribe(user, conn_id).await;
                        return;
                    }
                }
                if page.has_more {
                    let more = json!({
                        "reason": "replay-truncated",
                        "nextCursor": page.next_cursor,
                    })
                    .to_string();
                    let _ = tx
                        .send(Ok(Event::default().event("resync-required").data(more)))
                        .await;
                }
            }
        }

        loop {
            tokio::select! {
                received = subscriber.recv() => match received {
                    Some(StreamFrame::Notification(message)) => {
                        if tx.send(Ok(Event::default().event("notification").data(message))).await.is_err() {
                            break;
                        }
                    }
                    Some(StreamFrame::Change(message)) => {
                        if !seen_replay_ids.is_empty()
                            && let Ok(parsed) = serde_json::from_str::<Value>(&message)
                            && let Some(eid) = parsed["eventId"].as_str()
                            && seen_replay_ids.remove(eid)
                        {
                            continue;
                        }
                        if tx.send(Ok(Event::default().event("change").data(message))).await.is_err() {
                            break;
                        }
                    }
                    Some(StreamFrame::ResyncRequired(reason)) => {
                        if tx.send(Ok(Event::default().event("resync-required").data(reason))).await.is_err() {
                            break;
                        }
                    }
                    Some(StreamFrame::Close) | None => break,
                },
                _ = tick.tick() => {
                    if tx.send(Ok(Event::default().event("ping").data("heartbeat"))).await.is_err() {
                        break;
                    }
                }
            }
        }
        events_hub.unsubscribe(user, conn_id).await;
    });
    let body = stream::unfold(rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    });
    let mut response = Sse::new(body).into_response();
    response.headers_mut().insert(
        "cache-control",
        HeaderValue::from_static("no-cache, no-store, must-revalidate"),
    );
    response
        .headers_mut()
        .insert("x-accel-buffering", HeaderValue::from_static("no"));
    Ok(response)
}

pub(super) async fn list_changes(
    State(a): State<App>,
    h: HeaderMap,
    Query(q): Query<Params>,
) -> Result<Json<Value>> {
    let user = user_header(&h)?;
    let limit: i64 = q
        .get("limit")
        .map(|v| v.parse().unwrap_or(100))
        .unwrap_or(100)
        .clamp(1, 200);
    let cursor = match q.get("cursor").map(String::as_str) {
        Some(raw) if !raw.trim().is_empty() => {
            Some(parse_cursor(raw).ok_or_else(|| bad("Invalid change cursor"))?)
        }
        _ => None,
    };
    let Some(cursor_id) = cursor else {
        let next_cursor = changes::latest_cursor(&a.db, user).await?;
        return Ok(Json(json!({
            "events": [],
            "nextCursor": next_cursor,
            "hasMore": false,
            "resyncRequired": true,
        })));
    };
    let page = changes::replay_since(&a.db, user, cursor_id, limit).await?;
    Ok(Json(serde_json::to_value(page).unwrap_or_else(|_| {
        json!({
            "events": [],
            "nextCursor": null,
            "hasMore": false,
            "resyncRequired": true,
        })
    })))
}

#[derive(Debug, sqlx::FromRow)]
struct NotificationRow {
    id: i64,
    status: String,
    event: Option<String>,
    message: String,
    group_id: Option<i64>,
    payload: Option<String>,
    created_at: chrono::NaiveDateTime,
    read_at: Option<chrono::NaiveDateTime>,
}

fn notification_json(n: &NotificationRow) -> Value {
    json!({
        "id": n.id,
        "status": n.status,
        "event": n.event,
        "message": n.message,
        "groupId": n.group_id,
        "payload": n.payload,
        "createdAt": ts(&n.created_at),
        "readAt": n.read_at.as_ref().map(ts),
    })
}

fn parse_excluded_events(raw: Option<&str>) -> Vec<String> {
    raw.unwrap_or("")
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 60)
        .take(20)
        .map(str::to_string)
        .collect()
}

pub(super) async fn inbox(
    State(a): State<App>,
    h: HeaderMap,
    Query(q): Query<Params>,
) -> Result<Json<Value>> {
    let user = user_header(&h)?;
    let page: i64 = q
        .get("page")
        .map(|v| v.parse().unwrap_or(0))
        .unwrap_or(0)
        .max(0);
    let size: i64 = q
        .get("size")
        .map(|v| v.parse().unwrap_or(30))
        .unwrap_or(30)
        .clamp(1, 100);
    let excluded = parse_excluded_events(q.get("excludeEvents").map(String::as_str));
    let unread_only = q
        .get("filter")
        .is_some_and(|v| v.eq_ignore_ascii_case("unread"));

    let rows = sqlx::query_as::<_, NotificationRow>(
        "SELECT id,status,event,message,group_id,payload,created_at,read_at \
         FROM finance.notifications \
         WHERE user_id=$1 \
           AND (cardinality($2::text[]) = 0 OR event IS NULL OR NOT (event = ANY($2::text[]))) \
           AND (NOT $3 OR read_at IS NULL) \
         ORDER BY created_at DESC, id DESC LIMIT $4 OFFSET $5",
    )
    .bind(user)
    .bind(&excluded)
    .bind(unread_only)
    .bind(size)
    .bind(page.saturating_mul(size))
    .fetch_all(&a.db)
    .await?;

    let total: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM finance.notifications \
         WHERE user_id=$1 \
           AND (cardinality($2::text[]) = 0 OR event IS NULL OR NOT (event = ANY($2::text[]))) \
           AND (NOT $3 OR read_at IS NULL)",
    )
    .bind(user)
    .bind(&excluded)
    .bind(unread_only)
    .fetch_one(&a.db)
    .await?;

    let unread: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM finance.notifications \
         WHERE user_id=$1 AND read_at IS NULL \
           AND (cardinality($2::text[]) = 0 OR event IS NULL OR NOT (event = ANY($2::text[])))",
    )
    .bind(user)
    .bind(&excluded)
    .fetch_one(&a.db)
    .await?;

    let friend_request_unread: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM finance.notifications \
         WHERE user_id=$1 AND read_at IS NULL \
           AND event IN ('friend-invite', 'friend-invite-accepted')",
    )
    .bind(user)
    .fetch_one(&a.db)
    .await?;

    let total_pages = (total + size - 1) / size;
    Ok(Json(json!({
        "items": rows.iter().map(notification_json).collect::<Vec<_>>(),
        "unread": unread,
        "total": total,
        "friendRequestUnread": friend_request_unread,
        "page": page,
        "totalPages": total_pages,
        "observedMutationProtocol": 1,
    })))
}

pub(super) async fn mark_read(
    State(a): State<App>,
    h: HeaderMap,
    Path(id): Path<i64>,
) -> Result<Json<Value>> {
    let user = user_header(&h)?;
    let mut tx = a.db.begin().await?;
    sqlx::query(
        "UPDATE finance.notifications SET read_at=now() \
         WHERE id=$1 AND user_id=$2 AND read_at IS NULL",
    )
    .bind(id)
    .bind(user)
    .execute(&mut *tx)
    .await?;
    let changes = changes::record_change(
        &mut tx,
        &[user],
        "notification-inbox",
        "read",
        &id.to_string(),
        None,
        None,
        None,
    )
    .await?;
    tx.commit().await?;
    a.events.publish_changes(changes).await;
    Ok(Json(json!({"message":"Notification marked read"})))
}

pub(super) async fn mark_all_read(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>> {
    let user = user_header(&h)?;
    let mut tx = a.db.begin().await?;
    sqlx::query(
        "UPDATE finance.notifications SET read_at=now() WHERE user_id=$1 AND read_at IS NULL",
    )
    .bind(user)
    .execute(&mut *tx)
    .await?;
    let changes = changes::record_change(
        &mut tx,
        &[user],
        "notification-inbox",
        "read-all",
        "all",
        None,
        None,
        None,
    )
    .await?;
    tx.commit().await?;
    a.events.publish_changes(changes).await;
    Ok(Json(json!({"message":"All notifications marked read"})))
}

pub(super) async fn clear_all(State(a): State<App>, h: HeaderMap) -> Result<Json<Value>> {
    let user = user_header(&h)?;
    let mut tx = a.db.begin().await?;
    let removed = sqlx::query("DELETE FROM finance.notifications WHERE user_id=$1")
        .bind(user)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    let changes = changes::record_change(
        &mut tx,
        &[user],
        "notification-inbox",
        "clear",
        "all",
        None,
        None,
        None,
    )
    .await?;
    tx.commit().await?;
    a.events.publish_changes(changes).await;
    tracing::info!(user = %user, removed, "cleared notifications");
    Ok(Json(
        json!({"message":"Notifications cleared","removed":removed}),
    ))
}

#[derive(Clone, Copy, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "snake_case")]
enum ObservedAction {
    Read,
    Clear,
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ObservedMutation {
    action: ObservedAction,
    ids: Vec<i64>,
}

impl ObservedMutation {
    fn normalize(&mut self) -> Result<()> {
        if self.ids.is_empty() || self.ids.len() > 100 || self.ids.iter().any(|&id| id <= 0) {
            return Err(bad("Supply 1 to 100 positive notification IDs"));
        }
        self.ids.sort_unstable();
        self.ids.dedup();
        Ok(())
    }
}

pub(super) async fn mutate_observed(
    State(a): State<App>,
    h: HeaderMap,
    JsonBody(mut body): JsonBody<ObservedMutation>,
) -> Result<Json<Value>> {
    let user = user_header(&h)?;
    let key = idempotency::online_key(&h)?
        .filter(|key| key.starts_with("varavu-notifications:"))
        .ok_or_else(|| bad("A notification operation key is required"))?;
    body.normalize()?;
    let mut tx = a.db.begin().await?;
    if let Some(response) =
        idempotency::claim(&mut tx, user, Some(key), "notification.observed", &body).await?
    {
        tx.commit().await?;
        return Ok(Json(response));
    }
    let statement = match body.action {
        ObservedAction::Read => {
            "UPDATE finance.notifications SET read_at=now()
             WHERE user_id=$1 AND id=ANY($2) AND read_at IS NULL"
        }
        ObservedAction::Clear => {
            "DELETE FROM finance.notifications WHERE user_id=$1 AND id=ANY($2)"
        }
    };
    let affected = sqlx::query(statement)
        .bind(user)
        .bind(&body.ids)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    let op = match body.action {
        ObservedAction::Read => "read",
        ObservedAction::Clear => "clear",
    };
    let changes = changes::record_change(
        &mut tx,
        &[user],
        "notification-inbox",
        op,
        "observed",
        None,
        None,
        Some(key),
    )
    .await?;
    let response = json!({ "affected": affected });
    idempotency::finish(&mut tx, user, Some(key), &response).await?;
    tx.commit().await?;
    a.events.publish_changes(changes).await;
    Ok(Json(response))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_an_explicit_notification_set() {
        let mut body: ObservedMutation =
            serde_json::from_value(json!({"action":"read","ids":[8,2,8]})).unwrap();
        body.normalize().unwrap();
        assert_eq!(body.ids, [2, 8]);
    }

    #[test]
    fn rejects_missing_invalid_and_oversized_targets() {
        assert!(serde_json::from_value::<ObservedMutation>(json!({"action":"clear"})).is_err());
        for ids in [vec![], vec![0], vec![-1], vec![1; 101]] {
            let mut body = ObservedMutation {
                action: ObservedAction::Clear,
                ids,
            };
            assert!(body.normalize().is_err());
        }
    }

    #[test]
    fn parses_excluded_events_list() {
        assert_eq!(
            parse_excluded_events(Some(" friend-invite , friend-invite-accepted , ")),
            vec!["friend-invite", "friend-invite-accepted"]
        );
        assert!(parse_excluded_events(None).is_empty());
    }
}
