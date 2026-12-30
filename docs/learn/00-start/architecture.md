[Understand Varavu](../README.md) / [Start](README.md) / [Repository map](repo-map.md)

# Where does a saved expense go?

The browser loads the external Worker. Android uses its bundled client. Both send requests to the same API. The [deployment diagram](../../../README.md#architecture-overview) shows the OCI boundary.

```mermaid
sequenceDiagram
    participant Client
    participant Edge
    participant Auth
    participant Command
    participant PostgreSQL
    participant Redis
    participant Query
    Client->>Edge: Save expense
    Edge->>Auth: Validate session
    Edge->>Command: Forward authenticated write
    Command->>PostgreSQL: Commit expense and outbox entry
    Command->>Redis: Invalidate cached data
    Client->>Edge: Refresh list
    Edge->>Query: Read authenticated view
    Query->>PostgreSQL: Read primary on cache miss
    Query-->>Client: Updated list through Edge
```

A1 uses one PostgreSQL primary. Private uploads live in external R2 buckets after migration. The queue and OCR worker run outside the cluster. The laptop can go offline after builds and cutover.

See [operations](../06-operations/README.md) for the difference between merging a source change and promoting its images.
