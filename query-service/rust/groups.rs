use crate::app::App;
use crate::error::{Error, Result, bad};
use crate::ledger::money;
use crate::replica::replica_reached;
use crate::request::{Params, paging};
use crate::serialization::{camel, page};
use axum::http::StatusCode;
use redis::{AsyncCommands, aio::ConnectionManager};
use rust_decimal::Decimal;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap};
use std::time::Duration;
use tokio::time::timeout;
use uuid::Uuid;

// Both views use the same paid and owed totals, including settlements.
const BALANCE_ROWS_SQL: &str = r#"
, paid AS (
    SELECT e.group_id, e.paid_by AS user_id, sum(e.amount) AS paid,
           sum(e.amount) FILTER (WHERE e.split_type <> 'SETTLEMENT') AS spent
    FROM selected_groups g
    JOIN groups.shared_expenses e ON e.group_id = g.id
    GROUP BY e.group_id, e.paid_by
), owed AS (
    SELECT e.group_id, s.user_id, sum(s.amount) AS owed
    FROM selected_groups g
    JOIN groups.shared_expenses e ON e.group_id = g.id
    JOIN groups.expense_splits s ON s.shared_expense_id = e.id
    GROUP BY e.group_id, s.user_id
)
SELECT g.id AS group_id, g.name AS group_name, g.currency,
       m.user_id, m.name AS user_name, m.status = 'ACCEPTED' AS accepted,
       round(coalesce(p.paid, 0), 2) AS total_paid,
       round(coalesce(p.spent, 0), 2) AS total_spent,
       round(coalesce(o.owed, 0), 2) AS total_owed,
       round(coalesce(p.paid, 0) - coalesce(o.owed, 0), 2) AS net_balance
FROM selected_groups g
JOIN groups.group_members m ON m.group_id = g.id
LEFT JOIN paid p ON p.group_id = g.id AND p.user_id = m.user_id
LEFT JOIN owed o ON o.group_id = g.id AND o.user_id = m.user_id
ORDER BY g.name, g.id
"#;

#[derive(sqlx::FromRow)]
struct MemberBalance {
    group_id: i64,
    group_name: String,
    currency: String,
    user_id: Uuid,
    user_name: String,
    accepted: bool,
    total_paid: Decimal,
    total_spent: Decimal,
    total_owed: Decimal,
    net_balance: Decimal,
}

// Use the canonical rows to distinguish a mixed-currency legacy group from debt.
const GROUP_CURRENCY_CONFLICT: &str = r#"
EXISTS (SELECT 1 FROM groups.shared_expenses e
        WHERE e.group_id=g.id AND e.currency IS DISTINCT FROM g.currency)
"#;

async fn require_group_currencies(a: &App, groups: &[i64]) -> Result<()> {
    let sql = format!(
        "SELECT EXISTS(SELECT 1 FROM groups.expense_groups g WHERE g.id = ANY($1)
                        AND {GROUP_CURRENCY_CONFLICT})"
    );
    if sqlx::query_scalar::<_, bool>(&sql)
        .bind(groups)
        .fetch_one(&a.primary)
        .await?
    {
        return Err(Error(
            StatusCode::CONFLICT,
            "This group's historical expenses use different currencies and need review".into(),
        ));
    }
    Ok(())
}

async fn balance_rows(a: &App, viewer: Uuid, group: Option<i64>) -> Result<Vec<MemberBalance>> {
    let groups = match group {
        Some(group) => vec![group],
        None => {
            sqlx::query_scalar(
                "SELECT g.id FROM groups.expense_groups g
             JOIN groups.group_members m ON m.group_id=g.id
             WHERE m.user_id=$1 AND m.status='ACCEPTED'
               AND NOT g.is_deleted AND g.friend_pair IS NULL",
            )
            .bind(viewer)
            .fetch_all(&a.primary)
            .await?
        }
    };
    require_group_currencies(a, &groups).await?;
    let sql = format!(
        "WITH selected_groups AS (
            SELECT g.id, g.name, g.currency
            FROM groups.expense_groups g
            JOIN groups.group_members mine ON mine.group_id = g.id
            WHERE mine.user_id = $1 AND mine.status = 'ACCEPTED' AND NOT g.is_deleted
              AND g.id = ANY($2)
        ) {BALANCE_ROWS_SQL}"
    );
    Ok(sqlx::query_as::<_, MemberBalance>(&sql)
        .bind(viewer)
        .bind(groups)
        .fetch_all(&a.db)
        .await?)
}

const SPENDING_CACHE_TTL: u64 = 60;
const SPENDING_CACHE_TIMEOUT: Duration = Duration::from_millis(100);

const SPENDING_SQL: &str = r#"
WITH expenses AS (
    SELECT e.id, e.amount, to_char(CASE WHEN $3::text IS NULL THEN coalesce(e.expense_date, e.created_at) + $4 * interval '1 minute' ELSE timezone($3, coalesce(e.expense_date, e.created_at) AT TIME ZONE 'UTC') END, 'YYYY-MM') AS month,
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

async fn spending(a: &App, viewer: Uuid, group: i64, params: &Params) -> Result<Value> {
    let mut redis = a.redis.clone();
    let zone = params.get("timeZone");
    let offset = crate::request::integer(params, "tzOffsetMinutes", 0)?.clamp(-1080, 1080) as i32;
    if let Some(zone) = zone {
        let valid: bool =
            sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pg_timezone_names WHERE name=$1)")
                .bind(zone)
                .fetch_one(&a.db)
                .await?;
        if !valid {
            return Err(bad("Invalid time zone"));
        }
    }
    let bypass =
        zone.is_some() || offset != 0 || params.get("consistency").is_some_and(|v| v == "primary");
    let entry = if bypass {
        None
    } else {
        timeout(
            SPENDING_CACHE_TIMEOUT,
            spending_cache_entry(&mut redis, group, viewer),
        )
        .await
        .ok()
        .flatten()
    };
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
        .bind(zone)
        .bind(offset)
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
    let ok = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(
            SELECT 1 FROM groups.group_members m
            JOIN groups.expense_groups g ON g.id=m.group_id
            WHERE m.user_id=$1 AND m.group_id=$2 AND NOT g.is_deleted
              AND (m.status='ACCEPTED' OR (NOT $3 AND m.status='PENDING'))
        )",
    )
    .bind(id)
    .bind(g)
    .bind(accepted)
    .fetch_one(&a.primary)
    .await?;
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
struct Debt<'a> {
    from: &'a MemberBalance,
    to: &'a MemberBalance,
    amount: Decimal,
}

fn simplified_debts(members: &[MemberBalance]) -> Vec<Debt<'_>> {
    let mut debts = Vec::new();
    let mut credits = Vec::new();
    for member in members {
        let net = member.net_balance;
        if net < Decimal::ZERO {
            debts.push((member, -net));
        } else if net > Decimal::ZERO {
            credits.push((member, net));
        }
    }
    debts.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.user_id.cmp(&b.0.user_id)));
    credits.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.user_id.cmp(&b.0.user_id)));

    let mut suggestions = Vec::new();
    let (mut di, mut ci) = (0, 0);
    while di < debts.len() && ci < credits.len() {
        let amount = debts[di].1.min(credits[ci].1);
        suggestions.push(Debt {
            from: debts[di].0,
            to: credits[ci].0,
            amount,
        });
        debts[di].1 -= amount;
        credits[ci].1 -= amount;
        if debts[di].1.is_zero() {
            di += 1;
        }
        if credits[ci].1.is_zero() {
            ci += 1;
        }
    }
    suggestions
}

async fn balances(a: &App, id: Uuid, g: i64) -> Result<Value> {
    let members = balance_rows(a, id, Some(g)).await?;
    let group = members
        .first()
        .ok_or_else(|| Error(StatusCode::FORBIDDEN, "Group membership required".into()))?;
    let suggestions: Vec<Value> = simplified_debts(&members)
        .into_iter()
        .map(|debt| {
            json!({
                "fromUserId": debt.from.user_id, "fromUserName": debt.from.user_name,
                "toUserId": debt.to.user_id, "toUserName": debt.to.user_name,
                "amount": money(debt.amount), "currency": group.currency,
            })
        })
        .collect();
    let member_balances: Vec<Value> = members
        .iter()
        .map(|m| {
            json!({
                "userId": m.user_id, "userName": m.user_name,
                "totalPaid": money(m.total_paid), "totalSpent": money(m.total_spent),
                "totalOwed": money(m.total_owed), "netBalance": money(m.net_balance),
            })
        })
        .collect();
    let spent = members.iter().map(|m| m.total_spent).sum();
    Ok(json!({
        "groupId": g, "groupName": group.group_name, "memberBalances": member_balances,
        "simplifiedDebts": suggestions, "totalSpend": money(spent),
    }))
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

struct SharedPerson<'a> {
    name: &'a str,
    group_names: Vec<&'a str>,
    balances: BTreeMap<String, Decimal>,
}

fn shared_people(members: &[MemberBalance], viewer: Uuid) -> Vec<Value> {
    let mut people = HashMap::new();
    for group in members.chunk_by(|a, b| a.group_id == b.group_id) {
        for member in group.iter().filter(|m| m.accepted && m.user_id != viewer) {
            let person = people
                .entry(member.user_id)
                .or_insert_with(|| SharedPerson {
                    name: &member.user_name,
                    group_names: Vec::new(),
                    balances: BTreeMap::new(),
                });
            person.name = person.name.min(&member.user_name);
            person.group_names.push(&member.group_name);
        }

        let currency = group[0].currency.trim().to_ascii_uppercase();
        for debt in simplified_debts(group) {
            let (peer, amount) = if debt.to.user_id == viewer && debt.from.accepted {
                (debt.from, debt.amount)
            } else if debt.from.user_id == viewer && debt.to.accepted {
                (debt.to, -debt.amount)
            } else {
                continue;
            };
            *people
                .get_mut(&peer.user_id)
                .expect("accepted group member")
                .balances
                .entry(currency.clone())
                .or_default() += amount;
        }
    }

    let mut people: Vec<_> = people.into_iter().collect();
    people.sort_by_cached_key(|(id, person)| (person.name.to_lowercase(), *id));
    people
        .into_iter()
        .map(|(id, person)| {
            let balances: Vec<Value> = person
                .balances
                .into_iter()
                .filter(|(_, amount)| !amount.is_zero())
                .map(|(currency, amount)| json!({"currency": currency, "amount": money(amount)}))
                .collect();
            json!({
                "userId": id, "name": person.name, "sharedGroupCount": person.group_names.len(),
                "sharedGroups": person.group_names, "balances": balances,
            })
        })
        .collect()
}

pub async fn handle(a: &App, id: Uuid, path: &str, p: &Params) -> Result<Value> {
    if matches!(path, "/upsert/groups" | "/upsert/groups/friends") {
        let friends = path == "/upsert/groups/friends";
        let scopes: Vec<(i64, String, bool)> = sqlx::query_as(&format!(
            "SELECT g.id, m.status::text, {GROUP_CURRENCY_CONFLICT} FROM groups.expense_groups g
             JOIN groups.group_members m ON m.group_id=g.id
             WHERE m.user_id=$1 AND m.status IN ('ACCEPTED','PENDING')
               AND NOT g.is_deleted AND (g.friend_pair IS NOT NULL) = $2",
        ))
        .bind(id)
        .bind(friends)
        .fetch_all(&a.primary)
        .await?;
        let mut groups = Vec::with_capacity(scopes.len());
        let mut statuses = Vec::with_capacity(scopes.len());
        let mut conflicts = Vec::with_capacity(scopes.len());
        for (group, status, conflict) in scopes {
            groups.push(group);
            statuses.push(status);
            conflicts.push(conflict);
        }
        let rows = sqlx::query_scalar::<_, Value>(&format!(
            "SELECT {GROUP_FIELDS} || jsonb_build_object('current_user_net_balance',
                CASE WHEN m.status='ACCEPTED' AND NOT scope.currency_conflict THEN {GROUP_NET_BALANCE} END,
                'currency_conflict', scope.currency_conflict)
             {GROUP_MEMBERS}
             JOIN unnest($2::bigint[],$3::text[],$4::bool[]) scope(group_id,status,currency_conflict)
                ON scope.group_id=g.id AND scope.status=m.status::text
             WHERE NOT g.is_deleted
             ORDER BY g.created_at DESC"
        ))
        .bind(id)
        .bind(groups)
        .bind(statuses)
        .bind(conflicts)
        .fetch_all(&a.db)
        .await?;
        return Ok(Value::Array(
            rows.into_iter()
                .map(|row| group_shape(camel(row)))
                .collect(),
        ));
    }
    if path == "/upsert/groups/shared-people" {
        let members = balance_rows(a, id, None).await?;
        return Ok(Value::Array(shared_people(&members, id)));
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
            "SELECT {GROUP_FIELDS} || jsonb_build_object('current_user_net_balance', null,
                                                  'currency_conflict', {GROUP_CURRENCY_CONFLICT})
             {GROUP_MEMBERS} WHERE g.id=$2 AND NOT g.is_deleted AND m.status IN ('ACCEPTED','PENDING')"
        ))
        .bind(id)
        .bind(g)
        .fetch_one(&a.primary)
        .await?;
        return Ok(group_shape(camel(row)));
    }
    match parts[1] {
        "members" => Ok(Value::Array(members(a, id, g).await?)),
        "balances" => balances(a, id, g).await,
        "spending" => spending(a, id, g, p).await,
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
                "SELECT to_jsonb(e)||jsonb_build_object('amount_decimal',e.amount::text,'my_share',(SELECT sum(amount) FROM groups.expense_splits WHERE shared_expense_id=e.id AND user_id=$4),'splits',(SELECT coalesce(jsonb_agg(jsonb_build_object('user_id',s.user_id,'amount',s.amount) ORDER BY s.id),'[]'::jsonb) FROM groups.expense_splits s WHERE s.shared_expense_id=e.id),'paid_by_name',(SELECT name FROM groups.group_members WHERE group_id=e.group_id AND user_id=e.paid_by LIMIT 1),'settlement_to_name',(SELECT user_name FROM groups.expense_splits WHERE shared_expense_id=e.id AND user_id<>e.paid_by AND e.split_type='SETTLEMENT' ORDER BY id DESC LIMIT 1)) FROM groups.shared_expenses e WHERE group_id=$1 ORDER BY COALESCE(expense_date,created_at) DESC,id DESC LIMIT $2 OFFSET $3".into()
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn friends_add_the_simplified_payments_from_each_group() {
        let [viewer, bob, carol] = [1, 2, 3].map(Uuid::from_u128);
        // In the first group, Bob owes the viewer 100 and Carol owes Bob 100.
        // The group summary simplifies that to one payment from Carol.
        let groups = [
            (1, "Dinner", "INR", [100, 0, -100]),
            (2, "Tickets", "INR", [-30, 0, 30]),
            (3, "Trip", "USD", [25, -25, 0]),
            (4, "Weekend", "INR", [50, 0, -50]),
        ];
        let mut members = Vec::new();
        for (group_id, group_name, currency, net_balances) in groups {
            for ((user_id, name), net) in [(viewer, "Viewer"), (bob, "Bob"), (carol, "Carol")]
                .into_iter()
                .zip(net_balances)
            {
                members.push(MemberBalance {
                    group_id,
                    group_name: group_name.into(),
                    currency: currency.into(),
                    user_id,
                    user_name: name.into(),
                    accepted: true,
                    total_paid: Decimal::ZERO,
                    total_spent: Decimal::ZERO,
                    total_owed: Decimal::ZERO,
                    net_balance: Decimal::from(net),
                });
            }
        }

        let people = shared_people(&members, viewer);
        assert_eq!(people[0]["userId"], json!(bob));
        assert_eq!(
            people[0]["balances"],
            json!([{"currency": "USD", "amount": 25}])
        );
        assert_eq!(people[1]["userId"], json!(carol));
        assert_eq!(
            people[1]["balances"],
            json!([{"currency": "INR", "amount": 120}])
        );
        assert_eq!(
            people[1]["sharedGroups"],
            json!(["Dinner", "Tickets", "Trip", "Weekend"])
        );
        let people = shared_people(&members[..3], bob);
        assert!(people.iter().all(|p| p["balances"] == json!([])));
    }
}
