use super::changes::ChangeEvent;
use crate::App;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::sync::{Mutex, mpsc};
use uuid::Uuid;

pub const LIVE_EVENTS_CHANNEL: &str = "pfa:live:events";
pub const LIVE_CONTROL_CHANNEL: &str = "pfa:live:control";
const SUBSCRIBER_QUEUE_CAPACITY: usize = 64;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StreamFrame {
    Notification(String),
    Change(String),
    ResyncRequired(String),
    Close,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PubSubEnvelope {
    pub kind: String,
    pub user_id: Uuid,
    pub payload: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlEnvelope {
    pub kind: String,
    pub user_id: Uuid,
    pub sid: Option<Uuid>,
    #[serde(default)]
    pub all_sessions: bool,
}

struct Subscriber {
    conn_id: u64,
    sid: Option<Uuid>,
    tx: mpsc::Sender<StreamFrame>,
}

/// Per-user live SSE subscribers across replicas via Redis Pub/Sub.
/// Notifications are persisted first and only published after DB commit.
#[derive(Clone)]
pub struct Events {
    subscribers: Arc<Mutex<HashMap<Uuid, Vec<Subscriber>>>>,
    next_conn_id: Arc<AtomicU64>,
    redis: Option<redis::aio::ConnectionManager>,
}

impl Default for Events {
    fn default() -> Self {
        Self::new()
    }
}

impl Events {
    pub fn new() -> Self {
        Self {
            subscribers: Arc::new(Mutex::new(HashMap::new())),
            next_conn_id: Arc::new(AtomicU64::new(1)),
            redis: None,
        }
    }

    pub fn with_redis(redis: redis::aio::ConnectionManager) -> Self {
        Self {
            subscribers: Arc::new(Mutex::new(HashMap::new())),
            next_conn_id: Arc::new(AtomicU64::new(1)),
            redis: Some(redis),
        }
    }

    pub async fn subscribe(
        &self,
        user: Uuid,
        sid: Option<Uuid>,
    ) -> (u64, mpsc::Receiver<StreamFrame>) {
        let conn_id = self.next_conn_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel(SUBSCRIBER_QUEUE_CAPACITY);
        let mut map = self.subscribers.lock().await;
        map.entry(user)
            .or_default()
            .push(Subscriber { conn_id, sid, tx });
        let total: usize = map.values().map(Vec::len).sum();
        metrics::gauge!("sse.active_streams").set(total as f64);
        (conn_id, rx)
    }

    pub async fn unsubscribe(&self, user: Uuid, conn_id: u64) {
        let mut map = self.subscribers.lock().await;
        if let Some(list) = map.get_mut(&user) {
            list.retain(|sub| sub.conn_id != conn_id);
            if list.is_empty() {
                map.remove(&user);
            }
        }
        let total: usize = map.values().map(Vec::len).sum();
        metrics::gauge!("sse.active_streams").set(total as f64);
    }

    pub async fn deliver_local(&self, user: Uuid, frame: StreamFrame) {
        let mut map = self.subscribers.lock().await;
        let Some(list) = map.get_mut(&user) else {
            return;
        };
        let mut drop_count = 0_u64;
        let mut delivered = 0_u64;
        let mut closed = false;
        list.retain(|sub| match sub.tx.try_send(frame.clone()) {
            Ok(()) => {
                delivered += 1;
                true
            }
            Err(mpsc::error::TrySendError::Full(_)) => {
                // Dropping the sender ends this stream after the queued frames.
                // Reconnect replays the gap instead of leaving a stale client Live.
                drop_count += 1;
                closed = true;
                false
            }
            Err(mpsc::error::TrySendError::Closed(_)) => {
                closed = true;
                false
            }
        });
        if list.is_empty() {
            map.remove(&user);
        }
        if closed {
            let total: usize = map.values().map(Vec::len).sum();
            metrics::gauge!("sse.active_streams").set(total as f64);
        }
        if delivered > 0 {
            metrics::counter!("sse.events_delivered_total").increment(delivered);
        }
        if drop_count > 0 {
            metrics::counter!("sse.queue_drops_total").increment(drop_count);
        }
    }

    pub async fn close_sessions(&self, user: Uuid, sid: Option<Uuid>, all_sessions: bool) {
        let mut map = self.subscribers.lock().await;
        let Some(list) = map.get_mut(&user) else {
            return;
        };
        for sub in list.iter() {
            if all_sessions || (sid.is_some() && sub.sid == sid) {
                let _ = sub.tx.try_send(StreamFrame::Close);
            }
        }
        if all_sessions {
            list.clear();
            map.remove(&user);
        } else if let Some(target_sid) = sid {
            list.retain(|sub| sub.sid != Some(target_sid));
            if list.is_empty() {
                map.remove(&user);
            }
        }
        let total: usize = map.values().map(Vec::len).sum();
        metrics::gauge!("sse.active_streams").set(total as f64);
    }

    pub async fn broadcast_resync_all(&self, reason: &str) {
        let payload = json!({ "reason": reason }).to_string();
        let frame = StreamFrame::ResyncRequired(payload);
        let mut map = self.subscribers.lock().await;
        for list in map.values_mut() {
            list.retain(|sub| match sub.tx.try_send(frame.clone()) {
                Ok(()) => true,
                Err(mpsc::error::TrySendError::Full(_)) => {
                    metrics::counter!("sse.queue_drops_total").increment(1);
                    false
                }
                Err(mpsc::error::TrySendError::Closed(_)) => false,
            });
        }
        map.retain(|_, list| !list.is_empty());
        let total: usize = map.values().map(Vec::len).sum();
        metrics::gauge!("sse.active_streams").set(total as f64);
    }

    pub async fn apply_pubsub_message(&self, channel: &str, payload: &str) {
        if channel == LIVE_EVENTS_CHANNEL {
            if let Ok(env) = serde_json::from_str::<PubSubEnvelope>(payload) {
                let frame = match env.kind.as_str() {
                    "notification" => StreamFrame::Notification(env.payload),
                    "change" => StreamFrame::Change(env.payload),
                    _ => return,
                };
                self.deliver_local(env.user_id, frame).await;
            }
        } else if channel == LIVE_CONTROL_CHANNEL
            && let Ok(ctrl) = serde_json::from_str::<ControlEnvelope>(payload)
            && ctrl.kind == "session-revoked"
        {
            self.close_sessions(ctrl.user_id, ctrl.sid, ctrl.all_sessions)
                .await;
        }
    }

    async fn publish_envelope(&self, env: PubSubEnvelope, fallback_frame: StreamFrame) {
        if let Some(redis) = &self.redis {
            let encoded = serde_json::to_string(&env).unwrap_or_default();
            let mut conn = redis.clone();
            match redis::AsyncCommands::publish::<_, _, i64>(
                &mut conn,
                LIVE_EVENTS_CHANNEL,
                encoded,
            )
            .await
            {
                Ok(_) => return,
                Err(error) => {
                    tracing::warn!(%error, "redis live publish failed; falling back to local subscribers");
                }
            }
        }
        self.deliver_local(env.user_id, fallback_frame).await;
    }

    pub async fn publish_notification(&self, user: Uuid, message: String) {
        self.publish_envelope(
            PubSubEnvelope {
                kind: "notification".into(),
                user_id: user,
                payload: message.clone(),
            },
            StreamFrame::Notification(message),
        )
        .await;
    }

    pub async fn publish_change(&self, user: Uuid, event: &ChangeEvent) {
        let payload = serde_json::to_string(event).unwrap_or_default();
        self.publish_envelope(
            PubSubEnvelope {
                kind: "change".into(),
                user_id: user,
                payload: payload.clone(),
            },
            StreamFrame::Change(payload),
        )
        .await;
    }

    pub async fn publish_changes(&self, changes: Vec<(Uuid, ChangeEvent)>) {
        for (user, event) in changes {
            self.publish_change(user, &event).await;
        }
    }
}

pub fn spawn_pubsub_listener(redis_url: String, events: Events) {
    tokio::spawn(async move {
        let mut backoff_ms: u64 = 500;
        let mut had_disconnect = false;
        loop {
            let client = match redis::Client::open(redis_url.as_str()) {
                Ok(c) => c,
                Err(error) => {
                    tracing::warn!(%error, "invalid redis url for live pubsub");
                    return;
                }
            };
            match client.get_async_pubsub().await {
                Ok(mut pubsub) => {
                    if let Err(error) = pubsub
                        .subscribe(&[LIVE_EVENTS_CHANNEL, LIVE_CONTROL_CHANNEL])
                        .await
                    {
                        tracing::warn!(%error, "failed subscribing to live pubsub channels");
                    } else {
                        backoff_ms = 500;
                        if had_disconnect {
                            metrics::counter!("sse.pubsub_reconnects_total").increment(1);
                            events.broadcast_resync_all("pubsub-recovered").await;
                        }
                        let mut stream = pubsub.into_on_message();
                        while let Some(msg) = stream.next().await {
                            let channel = msg.get_channel_name().to_string();
                            if let Ok(payload) = msg.get_payload::<String>() {
                                events.apply_pubsub_message(&channel, &payload).await;
                            }
                        }
                        tracing::warn!("redis live pubsub stream ended");
                    }
                }
                Err(error) => {
                    tracing::warn!(%error, "redis live pubsub connection failed");
                }
            }
            had_disconnect = true;
            let jitter = (std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.subsec_nanos() as u64 % 250)
                .unwrap_or(0))
            .min(250);
            tokio::time::sleep(Duration::from_millis(backoff_ms + jitter)).await;
            backoff_ms = (backoff_ms * 2).min(15_000);
        }
    });
}

/// Persist a notification and broadcast it only when persistence succeeds.
pub async fn send_fields(
    a: &App,
    user: Uuid,
    status: &str,
    event: Option<&str>,
    message: &str,
    group: Option<i64>,
    payload: Value,
) {
    let payload_text = serde_json::to_string(&payload).unwrap_or_default();
    let inserted = sqlx::query_scalar::<_, i64>(
        "INSERT INTO finance.notifications \
         (user_id,status,event,message,group_id,payload,created_at) \
         VALUES ($1,$2,$3,$4,$5,$6,now()) RETURNING id",
    )
    .bind(user)
    .bind(status)
    .bind(event)
    .bind(message)
    .bind(group)
    .bind(&payload_text)
    .fetch_one(&a.db)
    .await;
    let id = match inserted {
        Ok(id) => id,
        Err(e) => {
            tracing::warn!(error = %e, %user, "failed to persist notification; skipping live publish");
            return;
        }
    };
    let mut outbound = payload;
    if outbound.is_object() {
        outbound["notificationId"] = json!(id);
    }
    let text = serde_json::to_string(&outbound).unwrap_or_default();
    a.events.publish_notification(user, text).await;
}

pub struct BatchNotification {
    pub user: Uuid,
    pub status: String,
    pub event: Option<String>,
    pub message: String,
    pub group: Option<i64>,
    pub payload: Value,
}

/// Persist many notifications in one multi-row INSERT, then publish each SSE
/// event. Returns nothing; failures are logged and skipped cleanly.
pub async fn send_batch(a: &App, items: Vec<BatchNotification>) {
    if items.is_empty() {
        return;
    }
    let users: Vec<Uuid> = items.iter().map(|i| i.user).collect();
    let statuses: Vec<String> = items.iter().map(|i| i.status.clone()).collect();
    let events: Vec<Option<String>> = items.iter().map(|i| i.event.clone()).collect();
    let messages: Vec<String> = items.iter().map(|i| i.message.clone()).collect();
    let groups: Vec<Option<i64>> = items.iter().map(|i| i.group).collect();
    let payloads: Vec<String> = items
        .iter()
        .map(|i| serde_json::to_string(&i.payload).unwrap_or_default())
        .collect();
    let inserted: Vec<(i64, Uuid)> = match sqlx::query_as(
        "INSERT INTO finance.notifications (user_id,status,event,message,group_id,payload,created_at) \
         SELECT u,s,e,m,g,p,now() \
         FROM unnest($1::uuid[],$2::text[],$3::text[],$4::text[],$5::bigint[],$6::text[]) AS t(u,s,e,m,g,p) \
         RETURNING id, user_id",
    )
    .bind(&users)
    .bind(&statuses)
    .bind(&events)
    .bind(&messages)
    .bind(&groups)
    .bind(&payloads)
    .fetch_all(&a.db)
    .await
    {
        Ok(v) => v,
        Err(e) => {
            tracing::warn!(error = %e, "failed to persist notifications");
            return;
        }
    };
    let mut ids: std::collections::HashMap<Uuid, i64> =
        inserted.into_iter().map(|(id, u)| (u, id)).collect();
    for item in items {
        let user = item.user;
        let mut outbound = item.payload;
        if let Some(id) = ids.remove(&user)
            && outbound.is_object()
        {
            outbound["notificationId"] = json!(id);
        }
        let text = serde_json::to_string(&outbound).unwrap_or_default();
        a.events.publish_notification(user, text).await;
    }
}

pub async fn send_raw(a: &App, user: Uuid, payload: Value) {
    let status = payload["status"].as_str().unwrap_or("INFO").to_string();
    let event = payload["event"].as_str().map(str::to_string);
    let message = payload["message"]
        .as_str()
        .map(str::to_string)
        .unwrap_or_else(|| payload.to_string());
    let group = payload["groupId"]
        .as_i64()
        .or_else(|| payload["groupId"].as_str().and_then(|s| s.parse().ok()));
    send_fields(a, user, &status, event.as_deref(), &message, group, payload).await;
}
