use super::App;
use crate::{cache, entries, notifications, schedule, subscriptions};
use chrono::{NaiveDateTime, Utc};
use rust_decimal::Decimal;
use std::collections::HashSet;
use std::time::Duration;
use uuid::Uuid;

pub fn spawn_all(a: App) {
    tokio::spawn(recurring(a.clone()));
    tokio::spawn(outbox(a.clone()));
    tokio::spawn(maintenance(a.clone()));
    tokio::spawn(subscription_refresh(a));
}

#[derive(Debug, sqlx::FromRow)]
struct RecurringRow {
    user_id: Uuid,
    name: String,
    amount: Decimal,
    #[sqlx(rename = "type")]
    r#type: String,
    category: Option<String>,
    currency: String,
    description: Option<String>,
    recurring_period: Option<String>,
    transaction_kind: Option<String>,
    subcategory: Option<String>,
    next_run_date: Option<NaiveDateTime>,
    created_at: NaiveDateTime,
}

async fn recurring(a: App) {
    let mut tick = tokio::time::interval(Duration::from_secs(3600));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tick.tick().await;
        if let Err(e) = process_recurring(&a).await {
            tracing::error!(error = %e, "recurring transaction pass failed");
        }
    }
}

async fn process_recurring(a: &App) -> sqlx::Result<()> {
    let mut batches = 0;
    let mut after_id = i64::MIN;
    loop {
        let rows = sqlx::query_scalar::<_, i64>(
            "SELECT id FROM finance.transaction_entries \
             WHERE recurring AND deleted_at IS NULL AND next_run_date <= now() \
             AND id > $1 ORDER BY id LIMIT 500",
        )
        .bind(after_id)
        .fetch_all(&a.db)
        .await?;
        if rows.is_empty() {
            break;
        }
        for id in rows {
            // A failed row is retried next scheduled pass, not in a tight loop.
            after_id = id;
            if let Err(e) = process_one(a, id).await {
                tracing::error!(error = %e, id, "recurring transaction failed");
            }
        }
        batches += 1;
        if batches >= 100 {
            break;
        }
    }
    Ok(())
}

async fn process_one(a: &App, id: i64) -> sqlx::Result<()> {
    if let Some((user, notifications, changes, backlogged)) =
        process_source(&a.db, id, Utc::now().naive_utc()).await?
    {
        metrics::counter!("recurring.occurrences").increment(notifications.len() as u64);
        if backlogged {
            metrics::counter!("recurring.backlogged_sources").increment(1);
        }
        for payload in notifications {
            a.events
                .publish_notification(user, payload.to_string())
                .await;
        }
        a.events.publish_changes(changes).await;
    }
    Ok(())
}

type CommittedOccurrences = (
    Uuid,
    Vec<serde_json::Value>,
    Vec<(Uuid, notifications::changes::ChangeEvent)>,
    bool,
);

async fn process_source(
    db: &sqlx::PgPool,
    id: i64,
    now: NaiveDateTime,
) -> sqlx::Result<Option<CommittedOccurrences>> {
    let mut tx = db.begin().await?;
    let current = sqlx::query_as::<_, RecurringRow>(
        "SELECT user_id,name,amount,type::text AS type,category::text AS category,\
         currency,description,recurring_period::text AS recurring_period,\
         transaction_kind::text AS transaction_kind,subcategory,next_run_date,created_at \
         FROM finance.transaction_entries WHERE id=$1 AND recurring AND deleted_at IS NULL FOR UPDATE",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(current) = current else {
        tx.commit().await?;
        return Ok(None);
    };
    let Some(mut due) = current.next_run_date.filter(|date| *date <= now) else {
        return Ok(None);
    };
    let period = current.recurring_period.as_deref().unwrap_or("");
    if crate::currency::require_supported(&current.currency).is_err()
        || !entries::supports_recurrence(
        current.transaction_kind.as_deref().unwrap_or("STANDARD"),
        current.category.as_deref(),
    ) || current.created_at.date() >= due.date()
        || sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS(SELECT 1 FROM groups.expense_transaction_links WHERE transaction_entry_id=$1) \
             OR EXISTS(SELECT 1 FROM finance.transaction_goal_allocations WHERE transaction_id=$1)",
        )
        .bind(id)
        .fetch_one(&mut *tx)
        .await?
    {
        tracing::warn!(id, "recurring transaction requires operator review");
        return Ok(None);
    }

    let mut notifications = Vec::new();
    let mut changes = Vec::new();
    for _ in 0..32 {
        if due > now {
            break;
        }
        let Some(next) = schedule::advance(due.date(), current.created_at.date(), period)
            .and_then(|date| date.and_hms_opt(0, 0, 0))
            .filter(|next| *next > due)
        else {
            tracing::warn!(id, "recurring schedule cannot advance");
            return Ok(None);
        };
        let entry_id: Option<i64> = sqlx::query_scalar(
            "INSERT INTO finance.transaction_entries \
             (user_id,name,amount,type,category,currency,description,created_at,updated_at,\
              recurring,transaction_kind,subcategory,recurring_source_id,scheduled_occurrence) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now(),false,$9,$10,$11,$8::timestamp::date) \
             ON CONFLICT (recurring_source_id,scheduled_occurrence) DO NOTHING RETURNING id",
        )
        .bind(current.user_id)
        .bind(&current.name)
        .bind(current.amount)
        .bind(&current.r#type)
        .bind(&current.category)
        .bind(&current.currency)
        .bind(&current.description)
        .bind(due)
        .bind(&current.transaction_kind)
        .bind(&current.subcategory)
        .bind(id)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(entry_id) = entry_id {
            sqlx::query(
                "INSERT INTO finance.outbox_events (user_id,event_type,entity_id,status,created_at) \
                 VALUES ($1,'CREATE',$2,'PENDING',now())",
            )
            .bind(current.user_id)
            .bind(entry_id)
            .execute(&mut *tx)
            .await?;

            let event = "recurring-processed";
            let message = format!(
                "Recurring transaction '{}' of {} {} was logged automatically.",
                current.name, current.currency, current.amount
            );
            let mut payload = serde_json::json!({
                "status": "INFO", "event": event, "message": message,
                "amount": current.amount.to_string(), "currency": current.currency,
                "transactionId": entry_id,
            });
            let notification_id: i64 = sqlx::query_scalar(
                "INSERT INTO finance.notifications (user_id,status,event,message,payload) \
                 VALUES ($1,'INFO',$2,$3,$4) RETURNING id",
            )
            .bind(current.user_id)
            .bind(event)
            .bind(message)
            .bind(payload.to_string())
            .fetch_one(&mut *tx)
            .await?;
            payload["notificationId"] = notification_id.into();
            notifications.push(payload);
            let change_id: i64 = sqlx::query_scalar(
                "INSERT INTO finance.change_events \
                 (user_id,entity,operation,entity_id,created_at) \
                 VALUES ($1,'transaction','create',$2,now()) RETURNING id",
            )
            .bind(current.user_id)
            .bind(entry_id.to_string())
            .fetch_one(&mut *tx)
            .await?;
            changes.push((
                current.user_id,
                notifications::changes::ChangeEvent {
                    schema_version: 1,
                    event_id: format!("evt-{change_id}"),
                    cursor: notifications::changes::format_cursor(change_id),
                    entity: "transaction".into(),
                    operation: "create".into(),
                    entity_id: entry_id.to_string(),
                    group_id: None,
                    revision: None,
                    mutation_id: None,
                },
            ));
        }
        due = next;
    }
    sqlx::query("SELECT pg_notify('pfa_outbox', '')")
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE finance.transaction_entries SET next_run_date=$2 WHERE id=$1")
        .bind(id)
        .bind(due)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;

    Ok(Some((current.user_id, notifications, changes, due <= now)))
}

async fn outbox(a: App) {
    // LISTEN before scanning, so a commit cannot be missed between an empty
    // scan and starting to wait. The table remains the source of truth.
    let retention_days = std::env::var("OUTBOX_RETENTION_DAYS")
        .ok()
        .and_then(|value| value.parse::<i32>().ok())
        .filter(|days| *days > 0)
        .unwrap_or(30);
    let mut listener = None;
    let mut housekeeping = std::time::Instant::now();
    loop {
        if housekeeping.elapsed() >= Duration::from_secs(60) {
            housekeeping = std::time::Instant::now();
            if let Err(error) = prune_outbox(&a.db, retention_days).await {
                tracing::warn!(%error, "outbox cleanup failed");
            }
            if let Err(error) = measure_outbox(&a.db).await {
                tracing::warn!(%error, "outbox metrics query failed");
            }
        }
        if listener.is_none() {
            let connected = tokio::time::timeout(Duration::from_secs(3), async {
                let mut connection = sqlx::postgres::PgListener::connect_with(&a.db).await?;
                connection.listen("pfa_outbox").await?;
                Ok::<_, sqlx::Error>(connection)
            })
            .await;
            if let Ok(Ok(connection)) = connected {
                listener = Some(connection);
            }
        }
        let lease = Uuid::new_v4();
        let events = match claim_outbox(&a.db, lease).await {
            Ok(v) => v,
            Err(e) => {
                tracing::warn!(error = %e, "failed to claim outbox events");
                tokio::time::sleep(Duration::from_secs(1)).await;
                continue;
            }
        };
        let full_batch = events.len() == 16;
        for (id, user, kind, entity, attempt) in events {
            let started = std::time::Instant::now();
            if attempt > 1 {
                metrics::counter!("outbox.retried").increment(1);
            }
            let failure = if attempt > 12 {
                Some("delivery lease expired")
            } else {
                match tokio::time::timeout(
                    Duration::from_secs(5),
                    deliver_outbox(&a, user, &kind, entity),
                )
                .await
                {
                    Ok(result) => result.err(),
                    Err(_) => Some("delivery timed out"),
                }
            };
            let status = match failure {
                None => "PROCESSED",
                Some(_) if attempt >= 12 => "FAILED",
                Some(_) => "PENDING",
            };
            let delay = retry_delay(attempt, lease.as_u128() as u64 ^ id as u64);
            let result = sqlx::query(
                "UPDATE finance.outbox_events SET status=$3, last_error=$4, lease_token=NULL,
                    next_attempt_at=now()+make_interval(secs=>$5),
                    processed_at=CASE WHEN $3='PROCESSED' THEN now() ELSE NULL END,
                    failed_at=CASE WHEN $3='FAILED' THEN now() ELSE NULL END
                 WHERE id=$1 AND lease_token=$2",
            )
            .bind(id)
            .bind(lease)
            .bind(status)
            .bind(failure)
            .bind(f64::from(delay))
            .execute(&a.db)
            .await;
            if let Err(error) = result {
                tracing::warn!(%error, id, "outbox acknowledgement failed");
            } else if status == "FAILED" {
                metrics::counter!("outbox.failed").increment(1);
                tracing::warn!(id, attempt, "outbox retry budget exhausted");
            }
            metrics::histogram!("outbox.processing_seconds")
                .record(started.elapsed().as_secs_f64());
        }
        if full_batch {
            continue;
        }
        if let Some(connection) = listener.as_mut() {
            // Periodic reconciliation protects older writers and lost notifications.
            match tokio::time::timeout(Duration::from_secs(5), connection.try_recv()).await {
                Ok(Ok(Some(_))) | Err(_) => {}
                Ok(Ok(None)) | Ok(Err(_)) => {
                    listener = None;
                    tokio::time::sleep(Duration::from_secs(1)).await;
                }
            }
        } else {
            // Keep the old delivery cadence if LISTEN is unavailable.
            tokio::time::sleep(Duration::from_secs(1)).await;
        }
    }
}

type ClaimedEvent = (i64, Uuid, String, i64, i32);

async fn claim_outbox(db: &sqlx::PgPool, lease: Uuid) -> sqlx::Result<Vec<ClaimedEvent>> {
    sqlx::query_as(
        "WITH eligible AS (
                SELECT id FROM finance.outbox_events
                WHERE status='PENDING' AND next_attempt_at <= now()
                ORDER BY next_attempt_at,id LIMIT 16 FOR UPDATE SKIP LOCKED
             )
             UPDATE finance.outbox_events e SET
                lease_token=$1, next_attempt_at=now()+interval '2 minutes',
                attempt_count=least(attempt_count+1,13), last_attempt_at=now()
             FROM eligible WHERE e.id=eligible.id
             RETURNING e.id,user_id,event_type,entity_id,attempt_count",
    )
    .bind(lease)
    .fetch_all(db)
    .await
}

fn retry_delay(attempt: i32, jitter: u64) -> u32 {
    let ceiling = (5 * 2_u32.pow((attempt - 1).clamp(0, 8) as u32)).min(900);
    let floor = ceiling / 2;
    floor + (jitter % u64::from(ceiling - floor + 1)) as u32
}

async fn deliver_outbox(a: &App, user: Uuid, kind: &str, entity: i64) -> Result<(), &'static str> {
    let mut users = HashSet::from([user]);
    let mut groups = HashSet::new();
    let group = match kind {
        "FANOUT" => {
            crate::groups::fanout_expense(a, entity)
                .await
                .map_err(|_| "expense fan-out failed")?;
            sqlx::query_scalar("SELECT group_id FROM groups.shared_expenses WHERE id=$1")
                .bind(entity)
                .fetch_optional(&a.db)
                .await
                .map_err(|_| "group scope lookup failed")?
        }
        "GROUP_CACHE" => Some(entity),
        _ => None,
    };
    if let Some(group) = group {
        groups.insert(group);
        users.extend(
            sqlx::query_scalar::<_, Uuid>(
                "SELECT user_id FROM groups.group_members WHERE group_id=$1 AND user_id IS NOT NULL",
            )
            .bind(group)
            .fetch_all(&a.db)
            .await
            .map_err(|_| "group member lookup failed")?,
        );
    }
    cache::publish_tokens(a, &users, &groups)
        .await
        .then_some(())
        .ok_or("cache publication failed")
}

async fn prune_outbox(db: &sqlx::PgPool, retention_days: i32) -> sqlx::Result<()> {
    for _ in 0..8 {
        let count = sqlx::query(
            "WITH expired AS (
                SELECT id FROM finance.outbox_events WHERE status='PROCESSED'
                  AND (coalesce(processed_at,created_at)) < now()-make_interval(days=>$1)
                ORDER BY coalesce(processed_at,created_at),id LIMIT 250 FOR UPDATE SKIP LOCKED
             )
             DELETE FROM finance.outbox_events e USING expired WHERE e.id=expired.id",
        )
        .bind(retention_days)
        .execute(db)
        .await?
        .rows_affected();
        if count < 250 {
            break;
        }
    }
    Ok(())
}

async fn measure_outbox(db: &sqlx::PgPool) -> sqlx::Result<()> {
    let (pending, failed, oldest): (i64, i64, f64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM finance.outbox_events WHERE status='PENDING'),
                (SELECT count(*) FROM finance.outbox_events WHERE status='FAILED'),
                (SELECT coalesce(extract(epoch FROM now()-min(created_at)),0)::double precision
                 FROM finance.outbox_events WHERE status='PENDING' AND next_attempt_at<=now())",
    )
    .fetch_one(db)
    .await?;
    metrics::gauge!("outbox.pending").set(pending as f64);
    metrics::gauge!("outbox.failed_current").set(failed as f64);
    metrics::gauge!("outbox.oldest_eligible_age_seconds").set(oldest.max(0.0));
    Ok(())
}

async fn maintenance(a: App) {
    loop {
        if let Err(e) = sqlx::query(
            "DELETE FROM finance.idempotency_records WHERE created_at < now() - interval '24 hours'
             AND NOT starts_with(idempotency_key, 'varavu-offline:')
             AND NOT starts_with(idempotency_key, 'ocr-confirm:')
             AND NOT starts_with(idempotency_key, 'ocr-batch:')
             AND NOT starts_with(idempotency_key, 'varavu-group:')
             AND COALESCE(operation,'') <> 'notification.observed'
             AND NOT starts_with(COALESCE(operation,''), 'planning.')
             AND NOT starts_with(COALESCE(operation,''), 'group.expense.')",
        )
        .execute(&a.db)
        .await
        {
            tracing::warn!(error = %e, "idempotency cleanup failed");
        }
        if let Err(e) = sqlx::query(
            "UPDATE finance.idempotency_records SET response=NULL, transaction_id=NULL
             WHERE expires_at <= now() AND (starts_with(idempotency_key, 'varavu-offline:')
                    OR starts_with(idempotency_key, 'ocr-confirm:') OR starts_with(idempotency_key, 'ocr-batch:')
                    OR starts_with(idempotency_key, 'varavu-group:') OR starts_with(COALESCE(operation,''), 'group.expense.')
                    OR operation='notification.observed' OR starts_with(COALESCE(operation,''), 'planning.'))
               AND (response IS NOT NULL OR transaction_id IS NOT NULL)",
        )
        .execute(&a.db)
        .await
        {
            tracing::warn!(error = %e, "offline idempotency outcome cleanup failed");
        }
        if let Err(e) = sqlx::query(
            "DELETE FROM finance.notifications WHERE created_at < now() - interval '30 days'",
        )
        .execute(&a.db)
        .await
        {
            tracing::warn!(error = %e, "notification prune failed");
        }
        if let Err(e) = sqlx::query(
            "DELETE FROM finance.change_events WHERE created_at < now() - interval '24 hours'",
        )
        .execute(&a.db)
        .await
        {
            tracing::warn!(error = %e, "change events prune failed");
        }
        tokio::time::sleep(Duration::from_secs(24 * 3600)).await;
    }
}

async fn subscription_refresh(a: App) {
    if let Err(e) = refresh_subscriptions(&a).await {
        tracing::warn!(error = %e, "startup subscription refresh failed");
    }
    loop {
        tokio::time::sleep(Duration::from_secs(24 * 3600)).await;
        if let Err(e) = refresh_subscriptions(&a).await {
            tracing::warn!(error = %e, "daily subscription refresh failed");
        }
    }
}

async fn refresh_subscriptions(a: &App) -> sqlx::Result<()> {
    let mut after = i64::MIN;
    loop {
        let sources: Vec<i64> = sqlx::query_scalar(
            "SELECT e.id FROM finance.transaction_entries e WHERE e.id > $1
             AND ((e.recurring AND e.deleted_at IS NULL AND e.type='EXPENSE')
                  OR EXISTS (SELECT 1 FROM finance.subscriptions s WHERE s.source_entry_id=e.id))
             ORDER BY e.id LIMIT 200",
        )
        .bind(after)
        .fetch_all(&a.db)
        .await?;
        if sources.is_empty() {
            return Ok(());
        }
        for source in sources {
            after = source;
            if let Err(error) = subscriptions::reconcile(&a.db, source, false).await {
                tracing::warn!(%error, source, "subscription reconciliation failed");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(value: &str) -> NaiveDateTime {
        crate::datetime(value).unwrap()
    }

    async fn test_db() -> sqlx::PgPool {
        let url = std::env::var("PFA_AUDIT_DATABASE_URL")
            .expect("set PFA_AUDIT_DATABASE_URL to the disposable audit database");
        let pool = sqlx::PgPool::connect(&url).await.unwrap();
        let database: String = sqlx::query_scalar("select current_database()")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(database, "pfa_audit_test");
        pool
    }

    async fn source(db: &sqlx::PgPool, user: Uuid, period: &str, currency: &str) -> i64 {
        sqlx::query_scalar(
            "INSERT INTO finance.transaction_entries
             (user_id,name,amount,type,category,currency,description,created_at,
              recurring,recurring_period,next_run_date)
             VALUES ($1,'Synthetic bill',12.34,'EXPENSE','RENT',$2,$3,'2024-01-31',true,$4,
                     CASE WHEN $4='DAILY' THEN '2024-02-01'::timestamp ELSE '2024-02-29'::timestamp END)
             RETURNING id",
        ).bind(user).bind(currency).bind("💷".repeat(500)).bind(period)
         .fetch_one(db).await.unwrap()
    }

    #[tokio::test]
    #[ignore = "requires a disposable PostgreSQL database with db-init applied"]
    async fn concurrent_workers_commit_one_occurrence_per_billing_date() {
        let db = test_db().await;
        let user = Uuid::new_v4();
        let id = source(&db, user, "MONTHLY", "USD").await;
        let now = at("2024-04-30");
        let (first, second) =
            tokio::join!(process_source(&db, id, now), process_source(&db, id, now));
        let notifications: Vec<_> = [first.unwrap(), second.unwrap()]
            .into_iter()
            .flatten()
            .flat_map(|(_, payloads, _, _)| payloads)
            .collect();
        assert_eq!(notifications.len(), 3);
        assert!(
            notifications
                .iter()
                .all(|p| p["currency"] == "USD" && p["amount"] == "12.34")
        );

        let rows: Vec<(NaiveDateTime, Decimal, i32)> = sqlx::query_as(
            "SELECT created_at, sum(amount)::numeric, max(length(description))
             FROM finance.transaction_entries WHERE user_id=$1 GROUP BY created_at ORDER BY created_at",
        ).bind(user).fetch_all(&db).await.unwrap();
        assert_eq!(
            rows,
            ["2024-01-31", "2024-02-29", "2024-03-31", "2024-04-30"]
                .map(|date| (at(date), Decimal::new(1234, 2), 500))
                .to_vec()
        );
        let counts: (i64, i64) = sqlx::query_as(
            "SELECT (SELECT count(*) FROM finance.outbox_events WHERE user_id=$1),
                    (SELECT count(*) FROM finance.notifications WHERE user_id=$1)",
        )
        .bind(user)
        .fetch_one(&db)
        .await
        .unwrap();
        assert_eq!(counts, (3, 3));

        // Simulate replay from the same schedule after a generated row was hidden.
        sqlx::query(
            "UPDATE finance.transaction_entries SET deleted_at=now()
            WHERE recurring_source_id=$1 AND scheduled_occurrence='2024-02-29'",
        )
        .bind(id)
        .execute(&db)
        .await
        .unwrap();
        sqlx::query(
            "UPDATE finance.transaction_entries SET next_run_date='2024-02-29' WHERE id=$1",
        )
        .bind(id)
        .execute(&db)
        .await
        .unwrap();
        let (_, notifications, _, _) = process_source(&db, id, now).await.unwrap().unwrap();
        assert!(notifications.is_empty());
    }

    #[tokio::test]
    #[ignore = "requires a disposable PostgreSQL database with db-init applied"]
    async fn worker_uses_locked_row_and_catches_up_in_bounded_transactions() {
        let db = test_db().await;
        let user = Uuid::new_v4();
        let id = source(&db, user, "MONTHLY", "GBP").await;
        let mut edit = db.begin().await.unwrap();
        sqlx::query(
            "UPDATE finance.transaction_entries SET recurring_period='DAILY',
            next_run_date='2024-02-01', amount=25.70 WHERE id=$1",
        )
        .bind(id)
        .execute(&mut *edit)
        .await
        .unwrap();
        let mut worker = Box::pin(process_source(&db, id, at("2024-04-01")));
        // Poll the worker while the writer owns the row, then let it continue.
        tokio::select! {
            biased;
            done = &mut worker => panic!("worker must wait for the edit: {done:?}"),
            result = async {
                loop {
                    let blocked: bool = sqlx::query_scalar(
                        "SELECT EXISTS(SELECT 1 FROM pg_stat_activity
                         WHERE cardinality(pg_blocking_pids(pid)) > 0
                           AND query LIKE '%next_run_date,created_at%FOR UPDATE%')"
                    ).fetch_one(&db).await.unwrap();
                    if blocked { break; }
                    tokio::task::yield_now().await;
                }
            } => result,
            _ = tokio::time::sleep(Duration::from_secs(5)) => panic!("worker did not reach the lock"),
        }
        edit.commit().await.unwrap();
        let (_, notifications, _, backlogged) = worker.await.unwrap().unwrap();
        assert_eq!(notifications.len(), 32);
        assert!(backlogged);
        assert!(
            notifications
                .iter()
                .all(|p| p["currency"] == "GBP" && p["amount"] == "25.70")
        );
        let (_, notifications, _, backlogged) = process_source(&db, id, at("2024-04-01"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(notifications.len(), 29);
        assert!(!backlogged);
    }

    #[tokio::test]
    #[ignore = "requires a disposable PostgreSQL database with db-init applied"]
    async fn outbox_skips_deferred_events_reclaims_leases_and_retains_failures() {
        let db = test_db().await;
        let user = Uuid::new_v4();
        let mut lock = db.acquire().await.unwrap();
        sqlx::query("SELECT pg_advisory_lock(417032)")
            .execute(&mut *lock)
            .await
            .unwrap();

        // Quarantine events left by other tests so claim assertions are deterministic.
        let mut tx = db.begin().await.unwrap();
        sqlx::query(
            "UPDATE finance.outbox_events SET next_attempt_at=now()+interval '1 hour'
                    WHERE status='PENDING'",
        )
        .execute(&mut *tx)
        .await
        .unwrap();
        sqlx::query("INSERT INTO finance.outbox_events
                    (user_id,event_type,entity_id,status,created_at,next_attempt_at,attempt_count)
                    SELECT $1,'FANOUT',n,'PENDING',now()-interval '40 days',now()+interval '1 hour',3
                    FROM generate_series(1,220) n").bind(user).execute(&mut *tx).await.unwrap();
        let eligible: i64 = sqlx::query_scalar("INSERT INTO finance.outbox_events
            (user_id,event_type,entity_id,status,created_at) VALUES ($1,'CREATE',1,'PENDING',now()) RETURNING id")
            .bind(user).fetch_one(&mut *tx).await.unwrap();
        tx.commit().await.unwrap();

        let (a, b) = tokio::join!(
            claim_outbox(&db, Uuid::new_v4()),
            claim_outbox(&db, Uuid::new_v4())
        );
        let claimed: Vec<_> = a.unwrap().into_iter().chain(b.unwrap()).collect();
        assert_eq!(claimed.len(), 1);
        assert_eq!(claimed[0].0, eligible);
        sqlx::query(
            "UPDATE finance.outbox_events SET next_attempt_at=now()-interval '1 second'
            WHERE id=$1",
        )
        .bind(eligible)
        .execute(&db)
        .await
        .unwrap();
        let retry = claim_outbox(&db, Uuid::new_v4()).await.unwrap();
        assert_eq!(retry[0].4, 2);
        sqlx::query(
            "UPDATE finance.outbox_events SET status='FAILED',created_at=now()-interval '40 days'
            WHERE id=$1",
        )
        .bind(eligible)
        .execute(&db)
        .await
        .unwrap();
        let processed: i64 = sqlx::query_scalar("INSERT INTO finance.outbox_events
            (user_id,event_type,entity_id,status,created_at) VALUES ($1,'CREATE',1,'PROCESSED',now()-interval '40 days') RETURNING id")
            .bind(user).fetch_one(&db).await.unwrap();
        prune_outbox(&db, 30).await.unwrap();
        let status: Vec<String> =
            sqlx::query_scalar("SELECT status FROM finance.outbox_events WHERE id IN ($1,$2)")
                .bind(processed)
                .bind(eligible)
                .fetch_all(&db)
                .await
                .unwrap();
        assert_eq!(status, ["FAILED"]);
        assert_eq!(retry_delay(1, 0), 2);
        assert_eq!(retry_delay(12, 450), 900);
    }
}
