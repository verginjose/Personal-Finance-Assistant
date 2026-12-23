use super::App;
use std::collections::HashSet;
use uuid::Uuid;

// The halves are uint32 values and are exactly representable as Lua numbers.
const PUBLISH: &str = r#"
local function halves(lsn)
    if not lsn then return nil, nil end
    local high, low = string.match(lsn, '^(%x+)/(%x+)$')
    if not high or #high > 8 or #low > 8 then return nil, nil end
    return tonumber(high, 16), tonumber(low, 16)
end
local high, low = halves(ARGV[1])
if not high then return redis.error_reply('invalid PostgreSQL LSN') end
for i = 1, #KEYS, 2 do
    local old_high, old_low = halves(redis.call('GET', KEYS[i + 1]))
    if not old_high or high > old_high or (high == old_high and low > old_low) then
        redis.call('SET', KEYS[i + 1], ARGV[1], 'EX', 30)
    end
    redis.call('INCR', KEYS[i])
end
return 1
"#;

/// Invalidate generation-tagged reads and publish the corresponding WAL watermark.
pub(crate) async fn publish_tokens(a: &App, users: &HashSet<Uuid>, groups: &HashSet<i64>) -> bool {
    if users.is_empty() && groups.is_empty() {
        return true;
    }
    // With asynchronous commit, the flush position can precede this transaction.
    // Publish the insert position after commit so readers wait for its replay.
    let lsn: String = match sqlx::query_scalar("select pg_current_wal_insert_lsn()::text")
        .fetch_one(&a.db)
        .await
    {
        Ok(lsn) => lsn,
        Err(error) => {
            tracing::warn!(%error, "could not read primary WAL position");
            return false;
        }
    };
    let script = redis::Script::new(PUBLISH);
    let mut invocation = script.prepare_invoke();
    for scope in users
        .iter()
        .map(|id| format!("user:{id}"))
        .chain(groups.iter().map(|id| format!("group:{id}")))
    {
        invocation.key(format!("finance:gen:{scope}"));
        invocation.key(format!("finance:wal:{scope}"));
    }
    match invocation
        .arg(lsn)
        .invoke_async::<i32>(&mut a.redis.clone())
        .await
    {
        Ok(_) => true,
        Err(error) => {
            tracing::warn!(%error, "could not publish cache invalidation");
            false
        }
    }
}

/// Runs after commit, so a cache failure cannot fail a ledger write.
pub async fn evict_users(a: &App, users: &[Uuid]) {
    publish_tokens(a, &users.iter().copied().collect(), &HashSet::new()).await;
}

pub async fn evict_group(a: &App, group: i64, members: &[Uuid]) {
    publish_tokens(
        a,
        &members.iter().copied().collect(),
        &HashSet::from([group]),
    )
    .await;
}
