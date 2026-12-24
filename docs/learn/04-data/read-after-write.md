[Understand Varavu](../README.md) / [Data layer](README.md) / [Previous · Replication & lag](replication-and-lag.md) / [Next · Redis keys & TTL](redis-keys-and-ttl.md)

# Why might a deleted expense briefly return?

The writer commits on the PostgreSQL primary. A replica can answer a read before it has applied that commit. Varavu publishes the primary's progress in Redis so Query can wait briefly before reading.

```mermaid
flowchart LR
  P[Primary commit] --> W[Inserted WAL position]
  W --> R[Redis group marker]
  P -. replicate .-> S[Standby replay]
  R --> Q{Replay reached marker?}
  S --> Q
  Q -->|Yes| Read[Read replica]
  Q -->|No| Wait[Bounded 30 ms wait]
  Wait -->|Caught up| Read
  Wait -->|Timeout or Redis error| Primary[Fallback to primary]
```

Write-ahead logging (WAL) records database changes for recovery. A log sequence number (LSN) is a position in that log. The primary's insert position advances as soon as WAL is generated, even with asynchronous commit. A replica can receive, write and flush those bytes before replay makes the changes visible. A checkpoint writes dirty pages and moves the recovery starting point. It is independent of the browser refresh.

1. After deleting 456, [publish_tokens](../../../command-service/rust/cache.rs) reads `pg_current_wal_insert_lsn`. This can include other commits by the time it runs.
2. The Redis script increments `finance:gen:group:42` and stores a newer position in `finance:wal:group:42` for 30 seconds. Corresponding user keys cover personal views. The generation changes which cached results are reusable. The position expresses how fresh a database read should be.
3. [Query routing](../../../query-service/rust/routes.rs) builds the read scopes. [fallback_required](../../../query-service/rust/replica.rs) fetches the markers together and compares their numeric halves. For example, hexadecimal `0/100` comes after `0/FF`. It polls replica replay every 10 ms up to a 30 ms deadline (`WAIT_LIMIT`) and records `pfa_query_replica_wait_seconds`.
4. If the deadline expires or Redis is unavailable, Query switches that request to its primary pool instead of serving stale replica rows. Missing markers (for instance if publishing failed or expired after 30 seconds) or a late browser response can still surface stale data unless the caller passes `consistency=primary`, which routes directly to the primary.

On a test primary, inspect replication stages without selecting customer rows.

```sql
SELECT state, sync_state, sent_lsn, write_lsn, flush_lsn, replay_lsn
FROM pg_stat_replication;
```

A replay position behind the flush position points to work left to apply. No rows means this connection sees no replication senders. Check which database you connected to before drawing conclusions. A Redis marker cannot restore an expense or reconstruct a notification.
