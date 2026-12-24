use crate::Result;
use serde::{Deserialize, Serialize};
use sqlx::{PgPool, Postgres, Transaction};
use std::collections::HashSet;
use uuid::Uuid;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChangeEvent {
    pub schema_version: u8,
    pub event_id: String,
    pub cursor: String,
    pub entity: String,
    pub operation: String,
    pub entity_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_id: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mutation_id: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplayPage {
    pub events: Vec<ChangeEvent>,
    pub next_cursor: Option<String>,
    pub has_more: bool,
    pub resync_required: bool,
}

#[derive(sqlx::FromRow)]
struct ChangeRow {
    id: i64,
    entity: String,
    operation: String,
    entity_id: String,
    group_id: Option<i64>,
    revision: Option<i64>,
    mutation_id: Option<String>,
}

pub fn format_cursor(id: i64) -> String {
    format!("v1:{id}")
}

pub fn parse_cursor(raw: &str) -> Option<i64> {
    let id = raw.trim().strip_prefix("v1:")?.parse::<i64>().ok()?;
    (id >= 0).then_some(id)
}

fn build_event(
    id: i64,
    entity: String,
    operation: String,
    entity_id: String,
    group_id: Option<i64>,
    revision: Option<i64>,
    mutation_id: Option<String>,
) -> ChangeEvent {
    ChangeEvent {
        schema_version: 1,
        event_id: format!("evt-{id}"),
        cursor: format_cursor(id),
        entity,
        operation,
        entity_id,
        group_id,
        revision,
        mutation_id,
    }
}

/// Record durable per-account change events inside the mutation transaction so
/// replay cursors follow commit order rather than uncommitted sequence allocation.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn record_change(
    tx: &mut Transaction<'_, Postgres>,
    users: &[Uuid],
    entity: &str,
    operation: &str,
    entity_id: &str,
    group_id: Option<i64>,
    revision: Option<i64>,
    mutation_id: Option<&str>,
) -> Result<Vec<(Uuid, ChangeEvent)>> {
    let mut seen = HashSet::new();
    let unique: Vec<Uuid> = users
        .iter()
        .copied()
        .filter(|id| seen.insert(*id))
        .collect();
    if unique.is_empty() {
        return Ok(Vec::new());
    }
    let rows: Vec<(i64, Uuid)> = sqlx::query_as(
        "INSERT INTO finance.change_events \
         (user_id,entity,operation,entity_id,group_id,revision,mutation_id,created_at) \
         SELECT u,$2,$3,$4,$5,$6,$7,now() FROM unnest($1::uuid[]) AS t(u) \
         RETURNING id, user_id",
    )
    .bind(&unique)
    .bind(entity)
    .bind(operation)
    .bind(entity_id)
    .bind(group_id)
    .bind(revision)
    .bind(mutation_id)
    .fetch_all(&mut **tx)
    .await?;

    Ok(rows
        .into_iter()
        .map(|(id, user_id)| {
            (
                user_id,
                build_event(
                    id,
                    entity.to_string(),
                    operation.to_string(),
                    entity_id.to_string(),
                    group_id,
                    revision,
                    mutation_id.map(str::to_string),
                ),
            )
        })
        .collect())
}

pub(crate) async fn latest_cursor(db: &PgPool, user: Uuid) -> Result<Option<String>> {
    let max_id: Option<i64> = sqlx::query_scalar(
        "SELECT COALESCE(MAX(id), 0) FROM finance.change_events \
         WHERE user_id=$1 AND xid < pg_snapshot_xmin(pg_current_snapshot())",
    )
    .bind(user)
    .fetch_optional(db)
    .await?
    .flatten();
    Ok(max_id.map(format_cursor))
}

pub(crate) async fn replay_since(
    db: &PgPool,
    user: Uuid,
    cursor_id: i64,
    limit: i64,
) -> Result<ReplayPage> {
    let bounded = limit.clamp(1, 200);
    let min_retained: Option<i64> = sqlx::query_scalar("SELECT MIN(id) FROM finance.change_events")
        .fetch_one(db)
        .await?;
    let seq_last: i64 = sqlx::query_scalar(
        "SELECT COALESCE((SELECT last_value FROM finance.change_events_id_seq), 0)",
    )
    .fetch_one(db)
    .await
    .unwrap_or(0);

    // If the cursor predates retained history or exceeds the primary sequence,
    // instruct the client to perform a scoped snapshot resync.
    let expired = (cursor_id > 0 && min_retained.is_some_and(|min_id| cursor_id + 1 < min_id))
        || (cursor_id > 0 && min_retained.is_none() && seq_last > cursor_id)
        || (cursor_id > seq_last && seq_last > 0);
    if expired {
        let next = latest_cursor(db, user)
            .await?
            .or_else(|| Some(format_cursor(seq_last)));
        return Ok(ReplayPage {
            events: Vec::new(),
            next_cursor: next,
            has_more: false,
            resync_required: true,
        });
    }

    let mut rows = sqlx::query_as::<_, ChangeRow>(
        "SELECT id,entity,operation,entity_id,group_id,revision,mutation_id \
         FROM finance.change_events \
         WHERE user_id=$1 AND id>$2 AND xid < pg_snapshot_xmin(pg_current_snapshot()) \
         ORDER BY id ASC LIMIT $3",
    )
    .bind(user)
    .bind(cursor_id)
    .bind(bounded + 1)
    .fetch_all(db)
    .await?;

    let has_more = rows.len() as i64 > bounded;
    if has_more {
        rows.truncate(bounded as usize);
    }
    let events: Vec<ChangeEvent> = rows
        .into_iter()
        .map(|row| {
            build_event(
                row.id,
                row.entity,
                row.operation,
                row.entity_id,
                row.group_id,
                row.revision,
                row.mutation_id,
            )
        })
        .collect();
    let next_cursor = events
        .last()
        .map(|e| e.cursor.clone())
        .or_else(|| Some(format_cursor(cursor_id)));

    Ok(ReplayPage {
        events,
        next_cursor,
        has_more,
        resync_required: false,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_and_parses_versioned_cursors() {
        assert_eq!(format_cursor(0), "v1:0");
        assert_eq!(format_cursor(42), "v1:42");
        assert_eq!(parse_cursor("v1:0"), Some(0));
        assert_eq!(parse_cursor(" v1:123 "), Some(123));
        assert_eq!(parse_cursor("v1:-1"), None);
        assert_eq!(parse_cursor("v2:123"), None);
        assert_eq!(parse_cursor("123"), None);
    }
}
