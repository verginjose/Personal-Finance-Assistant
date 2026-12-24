[Understand Varavu](../README.md) / [07 · Observability](README.md) / [Previous · Network and proxy logs](network-and-proxy-logs.md) / [Next · Database and queue logs](database-and-queue-logs.md)

# What do the web app, Android app, Rust services, and OCR worker actually log?

Client apps (web browser and Android) keep all diagnostics **local to the device** with zero remote crash reporting. Inside Kubernetes, the three Rust services emit structured JSON logs via `tracing_subscriber`, while `ocr-service` emits plain-text Python `logging` lines—and Vector drops Rust JSON fields outside a small five-key allowlist when forwarding to VictoriaLogs.

```mermaid
flowchart LR
  Web["Web SPA (DevTools console)"] -. "Local only" .-> Dev["Browser DevTools"]
  And["Android Capacitor + SQLCipher"] -. "Local only" .-> Logcat["adb logcat"]
  Auth["auth-service (Rust JSON)"] --> Vec["Vector (flatten 5 fields)"]
  Cmd["command-service (Rust JSON + jobs)"] --> Vec
  Qry["query-service (Rust JSON)"] --> Vec
  OCR["ocr-service (Python plain text)"] --> Vec
  Vec --> VL["VictoriaLogs"]
  Vec -->|"level=ERROR"| Prom["Prometheus (pfa_log_errors_total)"]
```

Notice the hard boundary at the device: if a browser tab fails to parse an SSE frame or Android SQLCipher fails an offline sync replay, nothing enters VictoriaLogs unless an HTTP request actually reached the cluster.

## Client-side logs (web and Android)

### Web console (`frontend/js/`)
- There is **no** remote error collector (no Sentry, no RUM beacon beyond optional Cloudflare Web Analytics allowed in CSP).
- Inspect failures in Browser DevTools (**Console** and **Network** tabs). For example, [`frontend/js/utils/api.js`](../../../frontend/js/utils/api.js) logs `console.error('Failed to parse SSE notification', err)` and `console.error('Failed to parse SSE change event', err)` when a malformed stream frame arrives.
- For offline-first edits and replay queues, inspect browser IndexedDB / Application storage alongside Network requests (`POST`/`PATCH`/`DELETE` carrying `X-Idempotency-Key`, `X-Entry-Version`, or `X-Expense-Revision`).

### Android Logcat and native bridge (`mobile/native/`)
- The Android app wraps the shared web bundle inside a Capacitor WebView ([`MainActivity.java`](../../../mobile/native/MainActivity.java)) with three native plugins: `VaravuLedgerPlugin` (encrypted SQLCipher database), `VaravuNotificationsPlugin`, and `VaravuAppearancePlugin`.
- The custom Java plugin classes do **not** emit custom `android.util.Log` diagnostics—errors are returned to JavaScript via `call.reject(...)` (for example, `"Invalid notification ID"` in [`VaravuNotificationsPlugin.java`](../../../mobile/native/VaravuNotificationsPlugin.java)).
- Device-side troubleshooting therefore relies on Capacitor's WebView console bridge, Chromium messages, and SQLCipher/Android runtime errors in `adb logcat`:

```sh
# Read-only Android device log capture (synthetic test device)
adb logcat -d -t 200 -s Capacitor:V Capacitor/Console:V Chromium:W AndroidRuntime:E
```

## Rust backend services (`auth-service`, `command-service`, `query-service`)

All three Rust services initialize JSON logging to `stdout` in their `startup.rs` modules ([`auth-service/rust/startup.rs`](../../../auth-service/rust/startup.rs), [`command-service/rust/startup.rs`](../../../command-service/rust/startup.rs), [`query-service/rust/startup.rs`](../../../query-service/rust/startup.rs)) using `tracing_subscriber::fmt().json()` with default `RUST_LOG=info`.

### HTTP request lifecycle and severity

| Condition | Emitted level | Message & fields | Code source |
|---|---|---|---|
| Ordinary HTTP response (`status < 500`, including `401`, `403`, `409`, `429`) | `INFO` | `"request"` with `method`, `uri` (matched route template), `status`, `elapsed_ms` | [`auth-service/rust/observability.rs`](../../../auth-service/rust/observability.rs), [`command-service/rust/observability.rs`](../../../command-service/rust/observability.rs), [`query-service/rust/observability.rs`](../../../query-service/rust/observability.rs) |
| Server error (`status >= 500`) | `ERROR` | `"request failed"` with `method`, `uri`, `status`, `elapsed_ms` | Same three `observability.rs` files |
| Health probes & Prometheus scrapes (`/actuator/*`) | `DEBUG` on Command & Query (`INFO` on Auth, then dropped by Vector noise filter) | `"request"` — excluded from stdout at default `info` level on Command/Query | [`command-service/rust/observability.rs`](../../../command-service/rust/observability.rs), [`query-service/rust/observability.rs`](../../../query-service/rust/observability.rs) |
| Dependency error (DB, Redis, Storage) | `ERROR` | `"dependency failure"` (Auth), `"database operation failed"` / `"redis operation failed"` / `"storage dependency failure"` (Command), `"query failed"` (Query) | Each service's `error.rs` |

> **Critical Vector flattening caveat**: Rust `tracing_subscriber` nests structured attributes inside `.fields`. In [`k8s/system/vector.yaml`](../../../k8s/system/vector.yaml), `parse_logs` copies only `fields.message`, `fields.method`, `fields.uri`, `fields.status`, `fields.elapsed_ms`, and `fields.error` into `.message` and then runs **`del(.fields)`**. Extra structured fields emitted by Rust (such as `id`, `user`, `attempt`, `host`, `port`, or `user_id` on alert-test injection) are visible in `kubectl logs` raw JSON, **not** in VictoriaLogs!

### Session rejection, rate limits, and ForwardAuth (`auth-service`)
- Every API call enters `auth-service` via Traefik ForwardAuth (`http://auth-service:8082/internal/verify`, [`verify.rs`](../../../auth-service/rust/auth/verify.rs)).
- Missing/invalid JWTs, revoked Redis sessions, expired stream tickets (`401`), and Redis token-bucket or home-safe thermal limits (`429` / `503`) return cleanly through middleware:
  - `401`/`403`/`429` log at **`INFO`** (`uri=/internal/verify status=401` or `status=429`) without logging the JWT, password, or rejection reason.
  - Only `5xx` responses (including intentional `ALERT_TEST_5XX_USERS` fault injection and DB/Redis outages) log at **`ERROR`**.
- Because `uri` is `/internal/verify` for every ForwardAuth call, you cannot tell *which* downstream API path triggered a `401` or `429` from Auth's request log alone—correlate by timestamp with `frontend` Nginx logs.

### SSE disconnects, Pub/Sub reconnects, and background jobs (`command-service`)
- **SSE streams and Redis Pub/Sub** ([`command-service/rust/notifications/events.rs`](../../../command-service/rust/notifications/events.rs)):
  - Live subscriber count, delivered events, queue drops (64-frame per-subscriber buffer overflow), and Pub/Sub reconnects are exported as Prometheus metrics (`sse.active_streams`, `sse.events_delivered_total`, `sse.queue_drops_total`, `sse.pubsub_reconnects_total` — Prometheus renders dots as underscores when exported; verify exact metric names via `promtool` or Explore).
  - Redis publish failures, Pub/Sub disconnects, and notification insert failures log at `WARN` (e.g., `"redis live publish failed; falling back to local subscribers"`, `"redis live pubsub stream ended"`).
  - `/notifications/stream` latency samples are dropped by Prometheus relabeling so long-lived streams do not skew p99 latency.
- **Background jobs** ([`command-service/rust/jobs.rs`](../../../command-service/rust/jobs.rs)):
  - **Outbox worker**: listens on PostgreSQL `LISTEN pfa_outbox` with 5s fallback polling, claims batches of 16, retries up to 12 attempts, logs `WARN` on claim/ack errors or `"outbox retry budget exhausted"`, and exports `outbox_oldest_eligible_age_seconds` (alerted by `Outbox processing delayed`).
  - **Recurring transactions**: logs `ERROR` on pass/row failures and `WARN` on `"recurring transaction requires operator review"` or `"recurring schedule cannot advance"`.
  - **Housekeeping & subscriptions**: logs `WARN` on idempotency, notification, change-event pruning, or subscription reconciliation failures.
  - **Dependency sampler** ([`dependency_metrics.rs`](../../../command-service/rust/dependency_metrics.rs)): polls Redis `INFO memory stats` every 60s and updates `pfa_redis_sample_ok` (silent in logs; surfaced via metrics/alerts).
- **Read-your-writes watermark fallback** ([`query-service/rust/replica.rs`](../../../query-service/rust/replica.rs)):
  - Logs `WARN` `"replica watermark unavailable"` if Redis `MGET finance:wal:*` fails, and records `pfa_query_replica_wait_seconds{outcome=...}` (`no_watermark`, `caught_up`, `watermark_unavailable`, `timeout`, `probe_error`).

## OCR worker (`ocr-service`)

[`ocr-service/app/main.py`](../../../ocr-service/app/main.py) uses Python's standard `logging.basicConfig(level=logging.INFO)` (plain text, not JSON) alongside FastAPI/Uvicorn and a zero-dependency Prometheus histogram (`ocr_job_duration_seconds{mode, outcome}` in [`ocr-service/app/metrics.py`](../../../ocr-service/app/metrics.py)):

- **Job intake**: `INFO` `"Received OCR job from RabbitMQ for user ..., receipt ...: s3://.../..."` (note: contains `user_id` and `receipt_id`; `RABBITMQ_URL` is deliberately never logged).
- **Parse failure**: `ERROR` `"Bill parsing failed: ..."` followed by callback delivery of `status="ERROR"` to Command so the user sees the failure.
- **Callback retries**: 4 attempts with exponential backoff (`OCR_CALLBACK_BACKOFF_SECONDS`, default `2s`), logging `WARNING` per failed attempt and `ERROR` `"Could not deliver OCR result for receipt ... after 4 attempts"`.
- **Dead-letter parking**: Unprocessed or undeliverable jobs are published to `finance-events-dlx` → `ocr-jobs-dead` with `ERROR` `"Parked OCR job on ocr-jobs-dead ..."`.
- **Thermal admission**: When `PFA_HOME_SAFE=true`, the worker polls Command's `/internal/ocr-admission` every 5s while holding at most one unacknowledged message (no log emitted while paused).

## Sample LogsQL queries (Grafana Explore → VictoriaLogs)

```text
# Backend 5xx errors across all three Rust services
_time:30m service:in("auth-service","command-service","query-service") level:="ERROR"

# Outbox, Pub/Sub, or replica watermark warnings
_time:1h service:in("command-service","query-service") ("outbox" OR "pubsub" OR "watermark")

# OCR parsing, callback, or dead-letter parking failures
_time:1h service:="ocr-service" level:in("WARN","ERROR")
```

To see Rust structured fields that Vector strips (such as `id` or `user`), inspect raw pod output directly for recent events:

```sh
kubectl -n pfa logs deploy/command-service -c command-service --since=10m --tail=50
```

## Summary

Client bugs live exclusively in Browser DevTools and Android Logcat; backend HTTP errors, background jobs, SSE Pub/Sub warnings, and OCR dead-letter events flow into VictoriaLogs via Vector. Always remember Vector's `del(.fields)` step when you need Rust `id` or `user` fields, and remember that `401`/`429` rejections in `auth-service` log at `INFO` rather than `ERROR`. Next, inspect stateful dependencies in [Database and queue logs](database-and-queue-logs.md).
