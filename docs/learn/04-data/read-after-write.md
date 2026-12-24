[Understand Varavu](../README.md) / [Previous · Dinner](../00-start/follow-one-expense.md) / [Next · Streaming](../05-async/sse-and-reconnect.md)

# Why might a deleted expense briefly return?

The writer commits on the PostgreSQL primary. A replica can answer a read before it has applied that commit. Varavu publishes the primary's progress in Redis so Query can wait briefly before reading.

```mermaid
flowchart LR
  P[Primary commit] --> W[Flushed WAL position]
  W --> R[Redis group marker]
  P -. replicate .-> S[Standby replay]
  R --> Q{Replay reached marker?}
  S --> Q
  Q -->|Yes| Read[Read rows]
  Q -->|No| Wait[Bounded wait]
  Wait --> Read
```

Write-ahead logging (WAL) records database changes for recovery. A log sequence number (LSN) is a position in that log. The primary's flush position tells you how far it has persisted WAL locally. A replica can receive, write and flush those bytes before replay makes the changes visible. A checkpoint writes dirty pages and moves the recovery starting point. It is independent of the browser refresh.

1. After deleting 456, [publish_tokens](../../../command-service/rust/cache.rs) reads pg_current_wal_flush_lsn. This can include other commits by the time it runs.
2. The Redis script increments `finance:gen:group:42` and stores a newer position in `finance:wal:group:42` for 30 seconds. Corresponding user keys cover personal views. The generation changes which cached results are reusable. The position expresses how fresh a database read should be.
3. [Query routing](../../../query-service/rust/routes.rs) builds the read scopes. [wait_replica](../../../query-service/rust/replica.rs) fetches the markers together and compares their numeric halves. For example, hexadecimal 0/100 comes after 0/FF. It checks replay with delays starting at 10 ms and capped at 100 ms, with a one-second deadline.
4. Missing markers, Redis errors and a wait that runs out can still allow a stale read. A late response can also overwrite fresher UI state. Compare identical authorized reads in a test environment with and without `consistency=primary`. The latter setting explicitly chooses the primary.

On a test primary, inspect replication stages without selecting customer rows.

```sql
SELECT state, sync_state, sent_lsn, write_lsn, flush_lsn, replay_lsn
FROM pg_stat_replication;
```

A replay position behind the flush position points to work left to apply. No rows means this connection sees no replication senders. Check which database you connected to before drawing conclusions. A Redis marker cannot restore an expense or reconstruct a notification.
