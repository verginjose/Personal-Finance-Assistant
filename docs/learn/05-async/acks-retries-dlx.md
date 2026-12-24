[Understand Varavu](../README.md) / [Async](README.md) / [Previous · RabbitMQ routing](rabbitmq-routing.md) / [Next · Recurring jobs](recurring-jobs.md)

# How do acknowledgements, retries, and dead-letter parking prevent lost receipts?

Varavu treats every uploaded bill as a two-sided reliability contract: `command-service` never returns `202 Accepted` until RabbitMQ confirms the message is routed and accepted, and `ocr-service` never acknowledges (ACKs) a message until either `command-service` accepts the completion callback with HTTP `2xx` or the job is safely parked on the Dead-Letter Queue (DLQ) `ocr-jobs-dead`.

This guide explains every failure boundary between the client's upload button and the final inbox notification, covering publisher confirms, queue overflow rejections, consumer prefetch, callback retries, and manual replay.

```mermaid
sequenceDiagram
  participant Client as "Client"
  participant Cmd as "command-service"
  participant MinIO as "MinIO"
  participant RMQ as "RabbitMQ"
  participant OCR as "ocr-service"

  Client->>Cmd: "POST /api/bill/process/{userId}"
  Cmd->>MinIO: "PUT receipts/object"
  Cmd->>RMQ: "basic_publish (mandatory=true, confirm)"
  alt "Queue full (max-length=3)"
    RMQ-->>Cmd: "Publisher NACK"
    Cmd->>MinIO: "DELETE receipts/object (cleanup)"
    Cmd-->>Client: "429 Too Many Requests (Retry-After: 15)"
  else "Accepted"
    RMQ-->>Cmd: "Publisher ACK"
    Cmd-->>Client: "202 Accepted"
    RMQ->>OCR: "Deliver 1 message (prefetch=1)"
    OCR->>Cmd: "POST /internal/ocr-complete (up to 4 attempts)"
    alt "Callback returns 2xx"
      OCR->>RMQ: "ACK ocr-jobs"
    else "Callback fails all 4 attempts or unhandled error"
      OCR->>RMQ: "Publish to finance-events-dlx (ocr.job.dead)"
      alt "DLX publish succeeds"
        OCR->>RMQ: "ACK original message"
      else "DLX publish fails"
        OCR->>RMQ: "NACK with requeue=True (after 5s sleep)"
      end
    end
  end
```

The diagram summarizes the code paths in [upload.rs](../../../command-service/rust/storage/upload.rs), [broker.rs](../../../command-service/rust/storage/broker.rs), and [main.py](../../../ocr-service/app/main.py). Live retry rates and dead-letter counts require inspecting the running cluster and Prometheus metrics.

## Producer side: publisher confirms and rollback cleanup

When `command-service` opens a RabbitMQ channel in `Storage::connect_rabbit` ([broker.rs](../../../command-service/rust/storage/broker.rs)), it enables publisher confirms (`channel.confirm_select(...)`). Every publish uses:

- `mandatory: true` — RabbitMQ returns an unroutable message rather than silently dropping it if bindings are missing.
- `delivery_mode: 2` — Marks the message persistent on disk.
- `confirmed_publish` — Maps broker confirmations explicitly:
  - `Confirmation::Ack(None)` → succeeds; `upload.rs` returns `202 Accepted`.
  - `Confirmation::Nack(_)` → happens when `ocr-jobs` hits its `max-length: 3` + `overflow: reject-publish` policy. `command-service` maps this to HTTP `429 Too Many Requests` (`Retry-After: 15`), deletes the just-uploaded MinIO object so rejected uploads do not leak storage, and drains the remaining multipart body for up to 5 seconds ([backpressure.rs](../../../command-service/rust/storage/backpressure.rs)) with `Connection: close` so the reverse proxy does not turn an early close into a `502 Bad Gateway`.
  - Any other confirmation (such as `Ack(Some(returned))` on an unroutable message) → fails with HTTP `500` ("OCR job was not routed and confirmed").

## Consumer side: `prefetch=1`, callback retries, and DLX parking

In [main.py](../../../ocr-service/app/main.py), `start_rabbitmq_consumer` calls `await channel.set_qos(prefetch_count=1)` so the single GPU worker holds at most one unacknowledged message at a time. Combined with `max-length: 3` on `ocr-jobs`, the entire system bounds OCR work to **1 in flight + 3 waiting**.

Each message runs inside `async with message.process(requeue=True):` in `process_mq_message`:

1. **Parse error vs. infrastructure error:** If `_parse_bill` raises an exception (for example, unreadable receipt text under 10 characters), `_process_and_notify_with_outcome` does **not** immediately dead-letter the message—it constructs an `ERROR` notification payload (`{"status": "ERROR", "message": "Failed to parse bill: ..."}`) and sends it to `command-service` so the user actually sees the failure in their inbox.
2. **Callback retry loop:** `ocr-service` posts the `SUCCESS` or `ERROR` payload to `/internal/ocr-complete` (or `/internal/batch-ocr-complete`) with header `X-Internal-Token`. It retries up to `OCR_CALLBACK_ATTEMPTS` (default `4`) times with exponential backoff starting at `OCR_CALLBACK_BACKOFF_SECONDS` (default `2` seconds: waits `2s`, `4s`, `8s` between attempts, 10-second HTTP timeout per attempt).
3. **Parking on the Dead-Letter Exchange (DLX):** If `command-service` still rejects or fails to answer after all 4 attempts—or if an exception occurs outside `_parse_bill` (such as a MinIO download failure or malformed JSON)—`process_mq_message` calls `_park_unparsed(message, reason)`. That function publishes the original message body persistently to `finance-events-dlx` (`ocr.job.dead`) with two added headers:
   - `x-ocr-parked-reason`
   - `x-ocr-parked-at` (UTC ISO-8601 timestamp)
4. **Last-resort requeue:** Only when `_park_unparsed` returns `True` does `message.process` exit cleanly and ACK the original message from `ocr-jobs`. If parking itself fails (for example, the broker connection broke mid-job or `ocr-jobs-dead` hit its `max-length: 32` cap), the handler sleeps 5 seconds and raises `RuntimeError`, causing `message.process(requeue=True)` to NACK and requeue the original message.
5. **Graceful shutdown:** On pod termination (`terminationGracePeriodSeconds: 5` in [ocr-service.yaml](../../../k8s/apps/ocr-service.yaml)), `lifespan` cancels `mq_consumer_task` and closes `mq_connection`. Any unacknowledged message (including one paused waiting on `home-safe` thermal admission) is returned to `ocr-jobs` by RabbitMQ for redelivery.

## Worked example: `command-service` restarts mid-OCR

Suppose a receipt takes 12 seconds on the GPU, and right as `ocr-service` finishes, `command-service` is mid-rollout or its `INTERNAL_API_TOKEN` is temporarily mismatched:

1. Attempt 1 to `POST http://command-service:8081/internal/ocr-complete` gets `HTTP 401` (or a connection error). `ocr-service` logs a warning and sleeps `2s`.
2. Attempts 2, 3, and 4 also fail after `4s` and `8s` delays. `_process_and_notify_with_outcome` returns `(False, "callback_error")` and records `ocr_job_duration_seconds{mode="single",outcome="callback_error"}`.
3. `_park_unparsed` publishes the original JSON payload to `finance-events-dlx` / `ocr.job.dead` with `x-ocr-parked-reason: command-service callback failed`.
4. The original message is ACKed off `ocr-jobs` so it does not spin in an infinite poison-message loop, and the MinIO object remains intact for later replay once the callback issue is fixed.

## Realistic failure case: DLQ fills to 32 messages during an extended callback outage

Because `rabbitmq.yaml` caps `ocr-jobs-dead` at `max-length: 32` with `overflow: reject-publish`, an unmonitored token mismatch across 32+ failed jobs will eventually cause `_park_unparsed` to fail. When that happens:

- `process_mq_message` sleeps 5 seconds and requeues the message back onto `ocr-jobs`.
- `ocr-jobs` stops draining and fills up to 3 waiting messages.
- New uploads immediately fail fast with `429 Too Many Requests` (`Retry-After: 15`) and clean up their MinIO objects instead of silently losing receipts or exhausting disk.

## Safe read-only verification

Inspect unit tests for publisher confirmation and OCR callback/DLX behavior locally:

```bash
cargo test --manifest-path command-service/Cargo.toml --lib storage::
python3 -I -m unittest discover -s ocr-service/tests -v
```

On a live cluster, inspect `ocr-jobs-dead` without removing messages (`ackmode=ack_requeue_true`, using the configured service credentials from `.env` rather than legacy `guest`):

```bash
kubectl -n pfa exec rabbitmq-0 -c rabbitmq -- rabbitmqctl list_queues name messages_ready messages_unacknowledged consumers
kubectl -n pfa logs -l app=ocr-service -c ocr-service --tail=50 | grep -E 'Parked OCR job|OCR callback attempt' || true
```

> **Legacy note:** [k8s/RUNBOOK.md](../../../k8s/RUNBOOK.md) contains an older `rabbitmqadmin --username guest --password guest` snippet for peeking at `ocr-jobs-dead`. On a cluster running [rabbitmq.yaml](../../../k8s/infrastructure/rabbitmq.yaml), use the configured `RABBITMQ_USER` / `RABBITMQ_PASSWORD` credentials (never paste them into logs or issues). To replay a parked job after fixing the root cause, republish its payload to exchange `finance-events` with routing key `ocr.job`.
