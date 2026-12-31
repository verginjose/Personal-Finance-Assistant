# Data and consistency

[All sections](../README.md) · [Previous](../03-app/README.md) · [Next](../05-async/README.md)

The [data overlay](../../../k8s/oci/data/kustomization.yaml) selects [PostgreSQL primary](../../../k8s/infrastructure/postgres-primary.yaml) and [Redis](../../../k8s/infrastructure/redis.yaml). The [Query manifest](../../../k8s/apps/query-service.yaml) explicitly sets `DB_HOST=postgres-primary`. Read and write handlers are separate, but they use the same database.

For a stale balance, compare the committed rows with the authenticated Query response. Check Redis cache invalidation and the client’s offline snapshot. For a group expense, also check whether the outbox has created the linked personal entries.

[Database initialization](../../../db-init) defines the schema. Refresh sessions persist in PostgreSQL. Redis supports revocation, throttling and caching. Private receipts and profiles live in R2, so a database restore alone cannot recover the files. See [cutover checks](../../../k8s/oci/README.md#cutover-gates).

## Background reading

Some chapters describe earlier deployments. Use the [OCI runbook](../../../k8s/oci/README.md) for current operating instructions.

- [Backup and restore](backup-and-restore.md)
- [Cache invalidation](cache-invalidation.md)
- [Indexes and plans](indexes-and-plans.md)
- [PostgreSQL schema](postgres-schema.md)
- [Read after write](read-after-write.md)
- [Redis keys and TTL](redis-keys-and-ttl.md)
- [Redis persistence](redis-persistence.md)
- [Replication and lag (background)](replication-and-lag.md)
- [Transactions and locks](transactions-and-locks.md)
- [WAL and checkpoints](wal-and-checkpoints.md)
