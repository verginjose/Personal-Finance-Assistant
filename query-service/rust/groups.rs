use crate::app::App;
use crate::data::list;
use crate::error::{Error, Result, bad};
use crate::ledger::{decimal, money};
use crate::replica::replica_reached;
use crate::request::{Params, paging};
use crate::serialization::{camel, page};
use axum::http::StatusCode;
use redis::{AsyncCommands, aio::ConnectionManager};
use rust_decimal::Decimal;
use serde_json::{Value, json};
use std::time::Duration;
use tokio::time::timeout;
use uuid::Uuid;

// Aggregate each group's expenses once, rather than repeating the scans for
// every member. Both totals keep PostgreSQL numeric arithmetic and the same
// settlement treatment as the previous lateral aggregates.
const BALANCES_SQL: &str = r#"
WITH paid AS (
    SELECT paid_by AS user_id, sum(amount) AS paid,
           sum(amount) FILTER (WHERE split_type <> 'SETTLEMENT') AS spent
    FROM groups.shared_expenses WHERE group_id = $1 GROUP BY paid_by
), owed AS (
    SELECT s.user_id, sum(s.amount) AS owed
    FROM groups.expense_splits s
    JOIN groups.shared_expenses e ON e.id = s.shared_expense_id
    WHERE e.group_id = $1 GROUP BY s.user_id
)
SELECT jsonb_build_object(
    'userId', m.user_id, 'userName', m.name,
    'totalPaid', round(coalesce(p.paid, 0), 2),
    'totalSpent', round(coalesce(p.spent, 0), 2),
    'totalOwed', round(coalesce(o.owed, 0), 2),
    'netBalance', round(coalesce(p.paid, 0) - coalesce(o.owed, 0), 2)
)
FROM groups.group_members m
LEFT JOIN paid p ON p.user_id = m.user_id
LEFT JOIN owed o ON o.user_id = m.user_id
WHERE m.group_id = $1
"#;
const SPENDING_CACHE_TTL: u64 = 60;
const SPENDING_CACHE_TIMEOUT: Duration = Duration::from_millis(100);

const SPENDING_SQL: &str = r#"
WITH expenses AS (
    SELECT e.id, e.amount, to_char(coalesce(e.expense_date, e.created_at), 'YYYY-MM') AS month,
           upper(trim(e.currency)) AS currency
    FROM groups.shared_expenses e
    WHERE e.group_id = $1 AND e.split_type <> 'SETTLEMENT'
), totals AS (
    SELECT month, currency, sum(amount) AS total_spent
    FROM expenses
    GROUP BY month, currency
), shares AS (
    SELECT e.month, e.currency, s.user_id, sum(s.amount) AS amount,
           max(nullif(trim(s.user_name), '')) AS recorded_name
    FROM expenses e
    JOIN groups.expense_splits s ON s.shared_expense_id = e.id
    GROUP BY e.month, e.currency, s.user_id
)
SELECT jsonb_build_object(
    'month', t.month, 'currency', t.currency, 'totalSpent', t.total_spent,
    'myShare', coalesce(max(s.amount) FILTER (WHERE s.user_id = $2), 0),
    'memberShares', coalesce(jsonb_agg(jsonb_build_object(
        'userId', s.user_id, 'name', coalesce(nullif(trim(m.name), ''), s.recorded_name),
        'amount', s.amount
    ) ORDER BY s.user_id) FILTER (WHERE s.amount > 0), '[]'::jsonb)
)
FROM totals t
LEFT JOIN shares s ON s.month = t.month AND s.currency = t.currency
LEFT JOIN groups.group_members m ON m.group_id = $1 AND m.user_id = s.user_id
GROUP BY t.month, t.currency, t.total_spent
ORDER BY t.month, t.currency
"#;
async fn spending_cache_entry(
    redis: &mut ConnectionManager,
    group: i64,
    viewer: Uuid,
) -> Option<(String, String, Option<Vec<Value>>)> {
    let (generation, wal): (Option<i64>, Option<String>) = redis
        .mget(&[
            format!("finance:gen:group:{group}"),
            format!("finance:wal:group:{group}"),
        ])
        .await
        .ok()?;
    let wal = match (generation, wal) {
        (_, Some(wal)) => wal,
        // Older groups may never have published a replication marker.
        (None, None) => "0/0".to_owned(),
        // Command has bumped the group generation but hasn't published its WAL.
        (Some(_), None) => return None,
    };
    let generation = generation.unwrap_or_default();
    // Each payload includes the viewer's share. Both tokens version it while
    // Command publishes the generation and replay position in separate writes.
    let key = format!("finance:query:v2:group-spending:{group}:{viewer}:{generation}:{wal}");
    let payload: Option<String> = redis.get(&key).await.ok()?;
    let rows = payload.and_then(|json| serde_json::from_str(&json).ok());
    Some((key, wal, rows))
}

async fn spending(a: &App, viewer: Uuid, group: i64) -> Result<Value> {
    let mut redis = a.redis.clone();
    let entry = timeout(
        SPENDING_CACHE_TIMEOUT,
        spending_cache_entry(&mut redis, group, viewer),
    )
    .await
    .ok()
    .flatten();
    let fill_key = match entry {
        Some((_, _, Some(rows))) => return Ok(Value::Array(rows)),
        // A replica that times out in the read-your-writes guard can still answer,
        // but its result must not populate the cache for the new version.
        Some((key, wal, None)) if replica_reached(a, &wal).await.unwrap_or(false) => Some(key),
        _ => None,
    };
    let rows: Vec<Value> = sqlx::query_scalar(SPENDING_SQL)
        .bind(group)
        .bind(viewer)
        .fetch_all(&a.db)
        .await?;
    let value = Value::Array(rows);
    if let Some(key) = fill_key {
        let _ = timeout(
            SPENDING_CACHE_TIMEOUT,
            redis.set_ex::<_, _, ()>(key, value.to_string(), SPENDING_CACHE_TTL),
        )
        .await;
    }
    Ok(value)
}
pub async fn membership(a: &App, id: Uuid, g: i64, accepted: bool) -> Result<()> {
    let ok=sqlx::query_scalar::<_,bool>("SELECT EXISTS(SELECT 1 FROM groups.group_members m JOIN groups.expense_groups g ON g.id=m.group_id WHERE m.user_id=$1 AND m.group_id=$2 AND NOT g.is_deleted AND (NOT $3 OR m.status='ACCEPTED'))").bind(id).bind(g).bind(accepted).fetch_one(&a.db).await?;
    if !ok {
        return Err(Error(
            StatusCode::FORBIDDEN,
            "Group membership required".into(),
        ));
    }
    Ok(())
}
async fn members(a: &App, viewer: Uuid, g: i64) -> Result<Vec<Value>> {
    let rows = sqlx::query_scalar::<_, Value>(
        "SELECT (to_jsonb(m)-'is_archived') || jsonb_build_object(
            'archived', m.is_archived, 'admin', m.role='ADMIN',
            'username', u.username, 'profile_picture', u.profile_picture)
         FROM groups.group_members m
         JOIN groups.expense_groups g ON g.id=m.group_id AND NOT g.is_deleted
         JOIN groups.group_members viewer ON viewer.group_id=g.id
             AND viewer.user_id=$2 AND viewer.status='ACCEPTED'
         LEFT JOIN auth.users u ON u.id=m.user_id
             AND (m.status='ACCEPTED' OR m.user_id=$2)
         WHERE m.group_id=$1",
    )
    .bind(g)
    .bind(viewer)
    .fetch_all(&a.db)
    .await?;
    Ok(rows.into_iter().map(camel).collect())
}
pub async fn balances(a: &App, id: Uuid, g: i64) -> Result<Value> {
    membership(a, id, g, true).await?;
    let group = sqlx::query_scalar::<_, Value>(
        "SELECT to_jsonb(g) FROM groups.expense_groups g WHERE id=$1",
    )
    .bind(g)
    .fetch_one(&a.db)
    .await?;
    let members: Vec<Value> = sqlx::query_scalar(BALANCES_SQL)
        .bind(g)
        .fetch_all(&a.db)
        .await?;
    let mut debts: Vec<(String, String, Decimal)> = Vec::new();
    let mut credits = Vec::new();
    let mut spent = Decimal::ZERO;
    for m in &members {
        let net = decimal(&m["netBalance"]).unwrap_or_default();
        spent += decimal(&m["totalSpent"]).unwrap_or_default();
        let v = (
            m["userId"].as_str().unwrap_or("").to_string(),
            m["userName"].as_str().unwrap_or("").to_string(),
            net.abs(),
        );
        if net < Decimal::ZERO {
            debts.push(v)
        } else if net > Decimal::ZERO {
            credits.push(v)
        }
    }
    debts.sort_by(|a, b| b.2.cmp(&a.2).then(a.0.cmp(&b.0)));
    credits.sort_by(|a, b| b.2.cmp(&a.2).then(a.0.cmp(&b.0)));
    let mut suggestions = Vec::new();
    let (mut di, mut ci) = (0, 0);
    while di < debts.len() && ci < credits.len() {
        let amount = debts[di].2.min(credits[ci].2);
        suggestions.push(json!({"fromUserId":debts[di].0,"fromUserName":debts[di].1,"toUserId":credits[ci].0,"toUserName":credits[ci].1,"amount":money(amount),"currency":group["currency"]}));
        debts[di].2 -= amount;
        credits[ci].2 -= amount;
        if debts[di].2.is_zero() {
            di += 1
        }
        if credits[ci].2.is_zero() {
            ci += 1
        }
    }
    Ok(
        json!({"groupId":g,"groupName":group["name"],"memberBalances":members,"simplifiedDebts":suggestions,"totalSpend":money(spent)}),
    )
}
fn group_shape(mut value: Value) -> Value {
    if let Some(o) = value.as_object_mut()
        && let Some(deleted) = o.remove("isDeleted")
    {
        o.insert("deleted".into(), deleted);
    }
    value
}
// Both catalog views and single-group reads use the same member-scoped shape.
const GROUP_FIELDS: &str = r#"
(to_jsonb(g) - 'friend_pair') || jsonb_build_object(
    'is_archived', m.is_archived,
    'current_user_status', m.status,
    'current_user_role', coalesce(m.role, 'MEMBER'),
    'friend', CASE WHEN peer.user_id IS NOT NULL THEN jsonb_build_object(
        'user_id', peer.user_id, 'name', peer.name, 'status', peer.status,
        'profile_picture', CASE WHEN m.status='ACCEPTED' AND peer.status='ACCEPTED'
            THEN peer_account.profile_picture END
    ) END
)
"#;
const GROUP_MEMBERS: &str = r#"
FROM groups.expense_groups g
JOIN groups.group_members m ON m.group_id=g.id AND m.user_id=$1
LEFT JOIN groups.group_members peer ON g.friend_pair IS NOT NULL
    AND peer.group_id=g.id AND peer.user_id<>$1
LEFT JOIN auth.users peer_account ON peer_account.id=peer.user_id
    AND m.status='ACCEPTED' AND peer.status='ACCEPTED'
"#;
const GROUP_NET_BALANCE: &str = r#"
coalesce((SELECT sum(amount) FROM groups.shared_expenses
    WHERE group_id=g.id AND paid_by=$1), 0)
- coalesce((SELECT sum(s.amount) FROM groups.expense_splits s
    JOIN groups.shared_expenses e ON e.id=s.shared_expense_id
    WHERE e.group_id=g.id AND s.user_id=$1), 0)
"#;

// A settlement is a payment from the debtor with a split assigned to the
// recipient, so it reduces the pair's balance using the same signed arithmetic.
const SHARED_PEOPLE_SQL: &str = r#"
WITH shared AS (
    SELECT g.id, g.name, g.currency
    FROM groups.expense_groups g
    JOIN groups.group_members mine ON mine.group_id = g.id
    WHERE mine.user_id = $1 AND mine.status = 'ACCEPTED'
      AND NOT g.is_deleted AND g.friend_pair IS NULL
), people AS (
    SELECT peer.user_id, min(peer.name) AS name, count(*) AS group_count,
           jsonb_agg(g.name ORDER BY g.name, g.id) AS group_names
    FROM shared g
    JOIN groups.group_members peer ON peer.group_id = g.id
    WHERE peer.status = 'ACCEPTED' AND peer.user_id <> $1
    GROUP BY peer.user_id
), balances AS (
    SELECT CASE WHEN e.paid_by = $1 THEN s.user_id ELSE e.paid_by END AS peer_id,
           upper(trim(coalesce(nullif(e.currency, ''), g.currency))) AS currency,
           round(sum(CASE WHEN e.paid_by = $1 THEN s.amount ELSE -s.amount END), 2) AS amount
    FROM shared g
    JOIN groups.shared_expenses e ON e.group_id = g.id
    JOIN groups.expense_splits s ON s.shared_expense_id = e.id
    WHERE e.paid_by <> s.user_id AND (e.paid_by = $1 OR s.user_id = $1)
    GROUP BY 1, 2
)
SELECT jsonb_build_object(
    'userId', p.user_id, 'name', p.name, 'sharedGroupCount', p.group_count, 'sharedGroups', p.group_names,
    'balances', coalesce((SELECT jsonb_agg(jsonb_build_object('currency', b.currency, 'amount', b.amount)
        ORDER BY b.currency) FROM balances b WHERE b.peer_id = p.user_id AND b.amount <> 0), '[]'::jsonb)
)
FROM people p ORDER BY lower(p.name), p.user_id
"#;

pub async fn handle(a: &App, id: Uuid, path: &str, p: &Params) -> Result<Value> {
    if matches!(path, "/upsert/groups" | "/upsert/groups/friends") {
        let friends = path == "/upsert/groups/friends";
        let rows = sqlx::query_scalar::<_, Value>(&format!(
            "SELECT {GROUP_FIELDS} || jsonb_build_object('current_user_net_balance', {GROUP_NET_BALANCE})
             {GROUP_MEMBERS}
             WHERE NOT g.is_deleted AND (g.friend_pair IS NOT NULL) = $2
             ORDER BY g.created_at DESC"
        ))
        .bind(id)
        .bind(friends)
        .fetch_all(&a.db)
        .await?;
        return Ok(Value::Array(
            rows.into_iter()
                .map(|row| group_shape(camel(row)))
                .collect(),
        ));
    }
    if path == "/upsert/groups/shared-people" {
        return Ok(Value::Array(list(&a.db, SHARED_PEOPLE_SQL, id).await?));
    }
    if path == "/upsert/groups/members" {
        let raw = p
            .get("groupIds")
            .ok_or_else(|| bad("Supply 1 to 50 positive group IDs"))?;
        let ids = if raw.is_empty() {
            Vec::new()
        } else {
            raw.split(',')
                .map(|s| s.parse().map_err(|_| bad("Invalid group ID")))
                .collect::<Result<Vec<i64>>>()?
        };
        if ids.is_empty() || ids.len() > 50 || ids.iter().any(|g| *g <= 0) {
            return Err(bad("Supply 1 to 50 positive group IDs"));
        }
        let mut out = serde_json::Map::new();
        for g in ids {
            membership(a, id, g, true).await?;
            out.insert(g.to_string(), Value::Array(members(a, id, g).await?));
        }
        return Ok(Value::Object(out));
    }
    let parts: Vec<_> = path
        .trim_start_matches("/upsert/groups/")
        .split('/')
        .collect();
    let g = parts[0]
        .parse::<i64>()
        .map_err(|_| bad("Invalid group ID"))?;
    membership(a, id, g, parts.len() > 1).await?;
    if parts.len() == 1 {
        let row = sqlx::query_scalar::<_, Value>(&format!(
            "SELECT {GROUP_FIELDS} || jsonb_build_object('current_user_net_balance', null)
             {GROUP_MEMBERS} WHERE g.id=$2 AND NOT g.is_deleted"
        ))
        .bind(id)
        .bind(g)
        .fetch_one(&a.db)
        .await?;
        return Ok(group_shape(camel(row)));
    }
    match parts[1] {
        "members" => Ok(Value::Array(members(a, id, g).await?)),
        "balances" => balances(a, id, g).await,
        "spending" => spending(a, id, g).await,
        "expenses" | "activity" => {
            let (n, size) = paging(p, 20)?;
            let activity = parts[1] == "activity";
            let table = if activity {
                "activity.group_activities"
            } else {
                "groups.shared_expenses"
            };
            let sql = if activity {
                format!(
                    "SELECT to_jsonb(e) FROM {table} e WHERE group_id=$1 ORDER BY created_at DESC,id DESC LIMIT $2 OFFSET $3"
                )
            } else {
                "SELECT to_jsonb(e)||jsonb_build_object('my_share',(SELECT sum(amount) FROM groups.expense_splits WHERE shared_expense_id=e.id AND user_id=$4),'splits',(SELECT coalesce(jsonb_agg(jsonb_build_object('user_id',s.user_id,'amount',s.amount) ORDER BY s.id),'[]'::jsonb) FROM groups.expense_splits s WHERE s.shared_expense_id=e.id),'paid_by_name',(SELECT name FROM groups.group_members WHERE group_id=e.group_id AND user_id=e.paid_by LIMIT 1),'settlement_to_name',(SELECT user_name FROM groups.expense_splits WHERE shared_expense_id=e.id AND user_id<>e.paid_by AND e.split_type='SETTLEMENT' ORDER BY id DESC LIMIT 1)) FROM groups.shared_expenses e WHERE group_id=$1 ORDER BY COALESCE(expense_date,created_at) DESC,id DESC LIMIT $2 OFFSET $3".into()
            };
            let query = sqlx::query_scalar::<_, Value>(&sql)
                .bind(g)
                .bind(size)
                .bind(n.saturating_mul(size));
            let rows = if activity {
                query.fetch_all(&a.db).await?
            } else {
                query.bind(id).fetch_all(&a.db).await?
            };
            let count = sqlx::query_scalar::<_, i64>(&format!(
                "SELECT count(*) FROM {table} WHERE group_id=$1"
            ))
            .bind(g)
            .fetch_one(&a.db)
            .await?;
            Ok(page(rows.into_iter().map(camel).collect(), count, n, size))
        }
        _ => Err(Error(StatusCode::NOT_FOUND, "Not found".into())),
    }
}
