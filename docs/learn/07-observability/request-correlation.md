[Understand Varavu](../README.md) / [07 · Observability](README.md) / [Previous · Delivery and admin logs](delivery-and-admin-logs.md) / [Next · Retention, privacy and cost](retention-privacy-and-cost.md)

# How far can you follow one request before correlation breaks?

Varavu does **not** have end-to-end distributed tracing or a propagated `X-Request-Id` header across services. You can correlate a synthetic request across layers using **UTC timestamps, matched route paths, HTTP status codes, and durable business IDs**—and you must know the exact points where correlation breaks so you never invent false continuity.

```mermaid
sequenceDiagram
  participant UI as Synthetic Browser / Android
  participant FE as frontend Nginx
  participant ER as edge-router Traefik
  participant AU as auth-service
  participant CM as command-service
  participant PG as PostgreSQL Primary
  participant RD as Redis Pub/Sub
  participant OCR as RabbitMQ & ocr-service

  UI->>FE: POST /api/command/... (X-Idempotency-Key)
  Note over FE: Logs $uri & status (no request ID)
  FE->>ER: Proxy to edge-router:8080
  Note over ER: Drops RequestPath & headers in accessLog
  ER->>AU: ForwardAuth /internal/verify
  Note over AU: Logs uri=/internal/verify (no downstream path)
  AU-->>ER: 200 + X-User-Id, X-Session-Id
  ER->>CM: POST /command/... (stripped /api)
  Note over CM: Logs method, uri, status, elapsed_ms (Vector drops id & user)
  CM->>PG: Commit row + finance.outbox_events + finance.change_events
  CM-->>UI: 200/201 JSON (entry id, version)
  PG-->>CM: LISTEN pfa_outbox (async worker, new lease UUID)
  CM->>RD: PUBLISH pfa:live:events (user_id, payload)
  RD-->>CM: All Command replicas to SSE frame
  CM-->>OCR: RabbitMQ ocr-jobs (userId, receiptId, objectName)
  OCR-->>CM: POST /internal/ocr-complete (receiptId)
```

Every solid arrow in the diagram has a clear local log or durable row, while every `Note` marks a boundary where request-level IDs change or disappear. Never assume a `trace_id` field links these hops—in the current Rust + Python stack, `trace_id` and `span_id` are empty strings in VictoriaLogs.

## What actually propagates—and where correlation breaks

| Hop or artifact | Identifiers that **do** propagate | What breaks or gets dropped |
|---|---|---|
| **Client → `frontend` (Nginx)** | HTTP method, `$uri`, status, `X-Idempotency-Key` (on offline/retryable writes), `X-Entry-Version` / `X-Expense-Revision` (optimistic concurrency) | Nginx [`pfa_access`](../../../frontend/nginx.conf) logs `$remote_addr`, time, method, `$uri`, status, bytes—**no** query string (`ticket=` omitted), **no** `X-Request-Id`, **no** user ID |
| **`frontend` → `edge-router` (Traefik)** | `Authorization`, `X-Idempotency-Key`, `X-Real-IP`, `Host` | Traefik [`accessLog`](../../../edge-router/traefik.yaml) drops **all headers**, `RequestPath`, `RequestLine`, `ClientAddr`, and `ClientHost`—you can match only by timestamp, router/service name, status, and duration |
| **`edge-router` → `auth-service` (`/internal/verify`)** | `Authorization`, `X-Real-IP`, `X-Forwarded-Uri`, `X-Forwarded-Method` (injected by Traefik); returns `X-User-Id`, `X-Session-Id` | Auth logs `uri=/internal/verify`, status, and `elapsed_ms`—it does **not** log `X-Forwarded-Uri`, `X-User-Id`, or `X-Session-Id` (except `user_id` on `ALERT_TEST_5XX_USERS`, which Vector's `del(.fields)` still drops!) |
| **`edge-router` → `command-service` / `query-service`** | `X-User-Id`, `X-Session-Id`, `X-Idempotency-Key`, version headers | Rust logs matched route template (`uri`), `method`, `status`, `elapsed_ms`, and `error` on failures. Custom Rust fields (`id`, `user`, `group`) are present in raw `kubectl logs` JSON, **stripped by Vector** before VictoriaLogs |
| **Envoy sidecars (`istio-proxy`)** | Istio mTLS SPIFFE identity (`pfa/frontend`, `pfa/edge-router`, etc.) | Per-request Envoy access logs are **disabled** ([`istiod.yaml`](../../../argocd/istio/istiod.yaml)); Envoy provides aggregated counters/histograms (`istio_requests_total`) by workload, revision, response code, and `response_flags`, not individual request IDs |
| **Command write → Outbox → Redis Pub/Sub → SSE** | PostgreSQL `finance.outbox_events` (`id`, `entity_id`, `user_id`, `status`, `attempt`, `last_error`), `finance.change_events`, `finance.notifications` (`notificationId`), Redis `PubSubEnvelope` (`userId`) | Async processing runs on a separate background loop with a fresh per-claim `lease` UUID ([`jobs.rs`](../../../command-service/rust/jobs.rs)); no HTTP request ID links the original `POST` to the outbox delivery or SSE frame |
| **Command upload → MinIO → RabbitMQ → `ocr-service` → Command callback** | `userId`, `receiptId`, `objectName`, `bucket` in RabbitMQ JSON message and `/internal/ocr-complete` callback ([`main.py`](../../../ocr-service/app/main.py)) | `receiptId` is the strongest cross-service business correlation key in the whole system—visible in `ocr-service` plain-text logs, `ocr-jobs-dead` payloads, and Command's callback—though Command's `"OCR completion notification"` log fields (`user`, `status`, `batch`) get stripped by Vector's `del(.fields)` |

## Walk through one synthetic correlation exercise

Suppose a synthetic test account edits shared expense Dinner from ₹500 to ₹700 at **`2026-12-24T12:00:05Z`** and the second device does not update:

1. **Pin the exact UTC window**: Record browser DevTools Network timestamp in UTC (e.g., `12:00:04Z`–`12:00:10Z`), HTTP method/path (`PATCH` or `PUT`), status code, and returned `id`/revision.
2. **Check the proxy chain in VictoriaLogs** over `±30s` (accounts for Vector's 30s batch flush):
   ```text
   _time:[2026-12-24T11:59:35Z, 2026-12-24T12:00:40Z] service:in("frontend","edge-router","auth-service","command-service","query-service")
   ```
   Match the `frontend` line (shows `$uri` and status), the `auth-service` `/internal/verify` line (200 vs 401/429/503), and the `command-service` route line (`status=200`, `elapsed_ms`).
3. **Check raw Rust JSON if you need entity `id` or `user`** (within the pod's recent stdout before rotation):
   ```sh
   kubectl -n pfa logs -l app=command-service -c command-service --since=5m | grep -E 'transaction|outbox|pubsub'
   ```
4. **Follow the async handoff in PostgreSQL** (read-only SQL via Grafana `Postgres` datasource or `psql` on primary):
   ```sql
   SELECT id, status, attempt, last_error, created_at, processed_at, failed_at
   FROM finance.outbox_events
   ORDER BY id DESC
   LIMIT 10;
   ```
5. **Check SSE delivery and Pub/Sub health in Prometheus**:
   ```promql
   sum by (pod) (sse_active_streams{job="command-service"})
   sum by (pod) (increase(sse_queue_drops_total{job="command-service"}[15m]))
   sum by (pod) (increase(sse_pubsub_reconnects_total{job="command-service"}[15m]))
   ```
   *(Verify exact exported metric names in Grafana Explore autocomplete if the exporter preserves or normalizes dots to underscores.)*

## Time zones, clock skew, retries, and duplicates

- **Time zones**: VictoriaLogs, Vector (`%Y-%m-%dT%H:%M:%S%.3fZ`), Rust `tracing_subscriber`, and PostgreSQL `now()` use **UTC**. Watch out for three local-time surfaces:
  - `frontend` Nginx `$time_local` (container timezone),
  - `cluster-test` CronJob schedule (`timeZone: Asia/Kolkata`),
  - Fedora user timers (`varavu-backup.timer` at `00,12:00:00` local time) and default `journalctl` output unless you pass **`--utc`**.
- **Clock skew**: All K3s pods share the single Fedora laptop kernel clock, so inter-pod clock skew inside the cluster is effectively zero. Skew only exists between the laptop clock and **external devices** (phones, browsers, Cloudflare edge, GitHub-hosted runners)—allow at least ±5 seconds when matching a phone screenshot against cluster logs.
- **Retries and duplicates**:
  - Offline/mobile writes reuse `X-Idempotency-Key` so retries do not create duplicate ledger rows, though each HTTP retry emits its own access/request log line.
  - Outbox deliveries retry up to 12 times with exponential backoff (`outbox.retried`), and OCR callbacks retry up to 4 times (`OCR_CALLBACK_ATTEMPTS=4`), producing multiple `WARN` log lines for one logical operation.
  - Vector restarting with its `emptyDir` checkpoint can ingest the same kubelet log file twice, inflating VictoriaLogs line counts without any duplicate request actually occurring.

## Summary

Without OpenTelemetry tracing or a propagated request ID, Varavu correlation is **time-window + route + business-ID correlation**: use `frontend` logs for URLs, `edge-router` for gateway status/timeouts, raw `kubectl logs` when you need Rust `id`/`user` fields stripped by Vector, `receiptId` for OCR, and PostgreSQL outbox/notification tables for async delivery. Next, understand how long these signals last and what they cost the laptop in [Retention, privacy and cost](retention-privacy-and-cost.md).
