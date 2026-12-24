[Understand Varavu](../README.md) / [Previous · Replica lag](../04-data/read-after-write.md) / [Next · Outbox](outbox.md)

# What happens in Varavu after an HTTP request returns?

Not every task belongs inside a synchronous HTTP response. Varavu finishes the authoritative PostgreSQL write or object upload first, then delegates cache invalidation, shared-expense fan-out, recurring bill generation, Optical Character Recognition (OCR), inbox notifications, and live device catch-up to background workers and message queues.

This section sits after [Read after write and replica lag](../04-data/read-after-write.md) and before [Operations](../06-operations/README.md). It traces every asynchronous path owned by `command-service` and `ocr-service`, along with RabbitMQ, MinIO, Redis, and PostgreSQL.

```mermaid
flowchart LR
  Client["Browser or Android"] -->|"HTTP write or upload"| Cmd["command-service"]
  Cmd -->|"Commit + outbox + change_events"| PG["PostgreSQL primary"]
  PG -. "pg_notify pfa_outbox" .-> Outbox["Outbox worker"]
  Outbox -->|"WAL watermark + gen bump"| Redis["Redis"]
  Cmd -->|"Private object PUT"| MinIO["MinIO"]
  Cmd -->|"Confirmed AMQP publish"| RMQ["RabbitMQ ocr-jobs"]
  RMQ -->|"prefetch=1"| OCR["ocr-service (GPU)"]
  OCR -->|"POST /internal/ocr-complete"| Cmd
  Cmd -. "Redis Pub/Sub" .-> Redis
  Redis -. "SSE frames" .-> Client
```

The diagram shows the intended asynchronous topology in `command-service` and `ocr-service`. Database-backed side effects (`finance.outbox_events`, `finance.change_events`, `finance.notifications`) commit alongside ledger rows in PostgreSQL, while binary receipt extraction moves through MinIO and RabbitMQ so slow GPU inference never blocks HTTP threads. Actual queue depths, consumer counts, and GPU utilization require live cluster inspection.

## Prerequisites

- Familiarity with the service boundaries in [Architecture and service boundaries](../00-start/architecture.md)
- Understanding of primary writes versus replica reads in [Read after write and replica lag](../04-data/read-after-write.md)
- For local verification commands: Rust toolchain (`cargo`), Python 3, or an authorized Kubernetes context (`KUBECONFIG`)

## Reading order

1. [Transactional outbox and cache invalidation](outbox.md) — How `command-service` wakes on `LISTEN pfa_outbox`, claims rows with `FOR UPDATE SKIP LOCKED`, retries with jittered backoff, and updates Redis Write-Ahead Log (WAL) watermarks.
2. [RabbitMQ topology and routing](rabbitmq-routing.md) — How `finance-events`, `ocr-jobs`, `finance-events-dlx`, and `ocr-jobs-dead` are declared, secured, and capacity-bounded.
3. [Acknowledgements, retries, and the dead-letter exchange](acks-retries-dlx.md) — How publisher confirms, bounded queues, callback retries, and dead-letter parking protect receipts from silent loss.
4. [Recurring transactions, subscriptions, and daily maintenance](recurring-jobs.md) — How hourly occurrence generation, calendar clamping, subscription reconciliation, and retention pruning stay idempotent.
5. [Private receipt and profile storage](receipt-storage.md) — How `command-service` validates magic bytes, normalizes images, signs MinIO requests, enforces ownership, and applies upload backpressure.
6. [GPU OCR worker and deterministic receipt parsing](gpu-ocr.md) — How `ocr-service` isolates PaddleOCR in a disposable spawned process, checks home-safe thermal admission, parses receipts, and calls back `command-service`.
7. [Notification inbox and durable change records](notification-inbox.md) — How user-facing notifications differ from silent `change_events`, and how observed-set mutations work safely offline.
8. [Stream delivery and reconnect](sse-and-reconnect.md) — How Server-Sent Events (SSE) combine Redis Pub/Sub with PostgreSQL cursor replay so a second device catches up without skipping deletes.

## Scope and evidence boundaries

| Area | Checked-in source of truth | Runtime facts not verifiable from Git alone |
|---|---|---|
| Outbox, recurring jobs, maintenance | [jobs.rs](../../../command-service/rust/jobs.rs), [schedule.rs](../../../command-service/rust/schedule.rs), [subscriptions.rs](../../../command-service/rust/subscriptions.rs) | Current `PENDING`/`FAILED` row counts and oldest outbox age |
| Storage and broker publishing | [storage/mod.rs](../../../command-service/rust/storage/mod.rs), [storage/broker.rs](../../../command-service/rust/storage/broker.rs), [rabbitmq.yaml](../../../k8s/infrastructure/rabbitmq.yaml), [minio.yaml](../../../k8s/infrastructure/minio.yaml) | Live queue depth, consumer count, and MinIO bucket policy state |
| OCR worker and parser | [main.py](../../../ocr-service/app/main.py), [ocr_runtime.py](../../../ocr-service/app/ocr_runtime.py), [receipt_parser.py](../../../ocr-service/app/receipt_parser.py) | Live GPU memory pressure, inference latency, and active thermal state |
| Notifications and SSE | [notifications/mod.rs](../../../command-service/rust/notifications/mod.rs), [notifications/inbox.rs](../../../command-service/rust/notifications/inbox.rs), [notifications/changes.rs](../../../command-service/rust/notifications/changes.rs) | Active SSE connection count and Redis Pub/Sub reconnect count |

## Worked example: one receipt upload across three async mechanisms

Suppose a user uploads a restaurant receipt photo via `POST /api/bill/process/{userId}`:

1. **Object storage + message queue:** `command-service` validates the JPEG magic bytes, re-encodes the pixels, uploads the private object to MinIO `receipts/<userId>/<uuid>.jpg`, and publishes a durable JSON message to RabbitMQ exchange `finance-events` with routing key `ocr.job` (returning `202 Accepted` only after a broker publisher confirm).
2. **GPU worker + internal callback:** `ocr-service` consumes the single message (`prefetch_count=1`), downloads the object from MinIO, runs PaddleOCR in its spawned worker process, extracts vendor/amount/date/category, and posts the result to `command-service` at `POST /internal/ocr-complete`.
3. **Inbox + live stream:** `command-service` inserts a row into `finance.notifications` and a silent `receipt` row into `finance.change_events`, then publishes both over Redis Pub/Sub (`pfa:live:events`) so connected devices update immediately and disconnected devices catch up on reconnect.

## Realistic failure case: broker healthy on startup, zero OCR consumers later

A fresh `kubectl -n pfa get pods` can show both `rabbitmq-0` and `ocr-service` running while uploads stall in `ocr-jobs` or return `429 Too Many Requests`. Common causes include a missing RabbitMQ service account on an existing persistent volume (addressed by the post-start hook in [rabbitmq.yaml](../../../k8s/infrastructure/rabbitmq.yaml)), an expired or mismatched `INTERNAL_API_TOKEN` rejecting `/internal/ocr-complete` callbacks, or an active `home-safe` thermal pause where `GET /internal/ocr-admission` returns `503`.

## Safe read-only verification

Run these local unit checks from the repository root without touching a cluster:

```bash
cargo test --manifest-path command-service/Cargo.toml --lib schedule::tests
python3 -I -m unittest discover -s ocr-service/tests -v
python3 -I -m unittest discover -s k8s/infrastructure/tests -v
```

With an authorized cluster context (`KUBECONFIG="$HOME/.kube/k3s.yaml"`), inspect queue health and worker readiness without modifying state:

```bash
kubectl -n pfa exec rabbitmq-0 -c rabbitmq -- rabbitmqctl list_queues name messages_ready messages_unacknowledged consumers
kubectl -n pfa exec svc/ocr-service -c ocr-service -- wget -qO- http://localhost:8100/ready
```
