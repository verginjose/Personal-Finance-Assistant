[Understand Varavu](../README.md) / [End-to-end flows](README.md) / [Previous · Recurring expenses](recurring-expenses.md) / [Next · Notification actions](notification-actions.md)

# How does a receipt photo travel through MinIO, RabbitMQ, GPU OCR, and SSE?

Uploading a receipt in Scan receipt (`/bill-scanner`) streams the file to `command-service`, which verifies its magic bytes, normalizes images, stores the object in MinIO, publishes a persistent, publisher-confirmed job to RabbitMQ (`finance-events` -> `ocr-jobs`), and returns `202 Accepted` immediately. The Python `ocr-service` consumes one job at a time (`prefetch_count=1`), downloads the object from MinIO, runs PaddleOCR (and PDF/CSV layout parsing) on the Graphics Processing Unit (GPU), and posts the parsed fields back to `command-service /internal/ocr-complete` using a shared `X-Internal-Token` so `command-service` persists a notification and pushes the result to the user's screen over Server-Sent Events (SSE).

Nothing is written to your ledger automatically: the parsed result populates an editable review form in [bill-scanner.js](../../../frontend/js/views/bill-scanner.js), and only clicking Save posts `POST /command/create` (or `POST /command/groups/:id/expenses` / `POST /command/create/bulk`).

```mermaid
sequenceDiagram
  participant UI as "Client (bill-scanner.js / transactions.js)"
  participant Cmd as "command-service (storage/upload.rs)"
  participant MinIO as "MinIO (receipts bucket)"
  participant RMQ as "RabbitMQ (ocr-jobs / dlx)"
  participant OCR as "ocr-service (main.py)"
  participant Redis as "Redis Pub/Sub"
  UI->>Cmd: "POST /api/bill/process/uid?targetCurrency=INR (multipart)"
  Cmd->>Cmd: "Validate size<=12MiB, magic bytes, normalize image"
  Cmd->>MinIO: "PUT /receipts/uid/uuid.ext"
  Cmd->>RMQ: "basic_publish(finance-events, ocr.job, mandatory=true) + confirm"
  Cmd-->>UI: "202 Accepted {receiptId, url}"
  RMQ->>OCR: "Deliver message (prefetch_count=1)"
  opt "PFA_HOME_SAFE=true"
    OCR->>Cmd: "GET /internal/ocr-admission (wait for 204)"
  end
  OCR->>MinIO: "GET object bytes"
  OCR->>OCR: "PaddleOCR / PDF / CSV parse + Frankfurter FX + category_search"
  OCR->>Cmd: "POST /internal/ocr-complete (X-Internal-Token, 4x retry)"
  Cmd->>Redis: "Persist finance.notifications + change_events + PUBLISH SSE"
  Redis-->>UI: "SSE notification (ocr-completed) + receipt change"
```

Publisher confirms (`confirm_select` + `mandatory: true`) ensure `command-service` never returns `202 Accepted` unless RabbitMQ durably accepted the job, while `ocr-service` never acknowledges (`ack`) a message until either `command-service` returns 2xx or the job is parked safely on the Dead-Letter Exchange (DLX).

## Step 1: Upload, validation, MinIO write, and confirmed RabbitMQ publish

1. **Client capture & crop**: [bill-scanner.js](../../../frontend/js/views/bill-scanner.js) enforces a 10 MiB client cap (12 MiB server/Nginx cap), runs local preview/crop via `cropReceipt` (and Capacitor `Camera.takePhoto` on Android), and posts multipart `file` to `POST /api/bill/process/<userId>` (or `POST /api/bill/batch-process/<userId>` from the CSV/statement batch importer in [transactions.js](../../../frontend/js/views/transactions.js)).
2. **Backpressure & media validation**: `storage::upload` ([upload.rs](../../../command-service/rust/storage/upload.rs)):
   - Verifies path `:id == X-User-Id` (`upload_user` in [access.rs](../../../command-service/rust/storage/access.rs), `403` on mismatch).
   - Acquires a bounded upload semaphore permit (`s.uploads.try_acquire_owned()`, returning busy rejection if saturated).
   - Checks media type (`image/*`, plus `application/pdf` and `text/csv` for `/api/bill/*`), streams up to `12 MiB` (`413` if exceeded) into a `NamedTempFile`, verifies leading 512 bytes via `valid_magic` (`415` on spoofing), and re-encodes images on a blocking thread (`normalize_receipt`, capped at 24 MiB normalized).
3. **MinIO storage**: Uploads the verified object to the `receipts` bucket under `<userId>/<uuid>.<ext>` (or `<userId>-batch-<uuid>/<uuid>-<file>` for batch).
4. **Confirmed AMQP publish**: `Storage::publish` ([broker.rs](../../../command-service/rust/storage/broker.rs)) declares durable exchanges `finance-events` (topic) and `finance-events-dlx` (direct), durable queues `ocr-jobs` (`ocr.job`) and `ocr-jobs-dead` (`ocr.job.dead`), enables publisher confirms (`confirm_select`), and publishes persistent (`delivery_mode = 2`) JSON `{ userId, receiptId, objectName, bucket, isBatch, targetCurrency }` with `mandatory: true`.
   - If RabbitMQ returns `Nack` (e.g., queue length limit hit), `confirmed_publish` returns `429 The receipt reader is busy. Please try again in 15 seconds.` (`Retry-After: 15`) and `upload.rs` **deletes the uploaded MinIO object** so rejected uploads never leak storage.
5. **Immediate response**: Returns `202 Accepted` with `{ message, receiptId, url }`.

## Step 2: GPU OCR consumption and thermal admission

In [ocr-service/app/main.py](../../../ocr-service/app/main.py):
1. **Consumer setup**: `start_rabbitmq_consumer` connects via `aio_pika.connect_robust`, sets `prefetch_count = 1` (preventing GPU memory spikes), declares the DLX and `ocr-jobs`, and flips `mq_subscribed = True` so `GET /ready` returns `200 OK` (otherwise `503`).
2. **Home-safe thermal admission**: When `PFA_HOME_SAFE=true`, before processing each message the worker polls `GET http://command-service:8081/internal/ocr-admission` every 5 seconds (keeping the message unacknowledged) until `command-service` reads Redis `pfa:home-safe:thermal == "normal"` and returns `204 No Content` ([ocr.rs](../../../command-service/rust/notifications/ocr.rs)).
3. **Extraction & parsing**: `process_mq_message` reads the object from MinIO (`read_object`), runs SHA-256 cached image decoding + PaddleOCR (`reconstruct_receipt`), PDF text/image fallback (`extract_pdf_text`), or UTF-8 CSV decode, then calls `parse_file_text` with lexical `CategorySearch`, Frankfurter exchange-rate conversion (`_convert_currency`), and `_amount_for_review` validation.
4. **Internal callback with retries**: `_process_and_notify_with_outcome` posts `{ userId, receiptId, status: "SUCCESS"|"ERROR", data, message }` with header `X-Internal-Token` to `http://command-service:8081/internal/ocr-complete` (or `/internal/batch-ocr-complete`), retrying up to **4 attempts** (`OCR_CALLBACK_ATTEMPTS`) with exponential backoff starting at **2 seconds** (`2s -> 4s -> 8s`).

## Step 3: Callback notification, live refresh, and DLX recovery

1. **Command callback (`ocr::ocr_complete` / `batch_ocr_complete`)**: [ocr.rs](../../../command-service/rust/notifications/ocr.rs) verifies `X-Internal-Token` (`503` if unconfigured, `401` if wrong), persists the notification in `finance.notifications` and publishes it over Redis `pfa:live:events` via `send_raw`, and commits a `finance.change_events` row (`entity = "receipt"`, `operation = "ocr-completed" | "batch-ocr-completed" | "ocr-failed"`).
2. **Client reception & confirmation**: `SseManager` in [api.js](../../../frontend/js/utils/api.js) dispatches `ocr-completed` (or `batch-ocr-completed`) and `app-notification`. [bill-scanner.js](../../../frontend/js/views/bill-scanner.js) matches `receiptId`, populates the editable review form with the scanned receipt preview, and prevents accidental navigation away while edited (`before-view-change` confirmation). Saving sends an idempotent `POST /command/create` (`ocr-confirm:` key namespace, 30-day retention) referencing the stored `receiptUrl`.
3. **Viewing receipts later (`GET /api/storage/:bucket/:name`)**: `storage::download` ([download.rs](../../../command-service/rust/storage/download.rs)) authorizes `receipts` via `can_read_receipt` (owner prefix, owned non-deleted entry, or accepted member of a non-deleted group expense referencing that URL) and streams from MinIO with `Content-Security-Policy: default-src 'none'; sandbox` and `X-Content-Type-Options: nosniff`.
4. **Dead-Letter Exchange (DLX) parking & recovery**: If `process_mq_message` raises an exception or all 4 callback attempts fail, `_park_unparsed` publishes the original body as a persistent message to `finance-events-dlx` (`routing_key = "ocr.job.dead"`, queue `ocr-jobs-dead`) with headers `x-ocr-parked-reason` and `x-ocr-parked-at`, then acks the original message. If even publishing to the DLX fails, it sleeps 5s and raises so `message.process(requeue=True)` returns the job to `ocr-jobs` instead of dropping it. See [ocr-rabbitmq-recovery.md](../../ocr-rabbitmq-recovery.md) for manual replay from `ocr-jobs-dead`.

## Failure cases and edge behavior

| Failure condition | Behavior |
|---|---|
| File >12 MiB or spoofed extension/magic bytes | `413 Payload Too Large` or `415 Unsupported Media Type` before MinIO upload. |
| RabbitMQ queue full / broker Nack | `429` with `Retry-After: 15`; uploaded MinIO object is deleted immediately. |
| Thermal guard reports `warm`/`recovery` in `home_safe` mode | ForwardAuth rejects new `/api/bill/*` uploads with `503` (`Retry-After: 15`), and `ocr-service` pauses in-flight queue consumption at `/internal/ocr-admission`. |
| Document unreadable (<10 chars text) | `ocr-service` still sends `status: "ERROR"` callback to `command-service`, which pushes an error notification to the user and acks the MQ job cleanly. |
| `command-service` unreachable for all 4 callback retries | Job is parked on `ocr-jobs-dead` via `finance-events-dlx` with `x-ocr-parked-reason` so an operator can replay it once `command-service` recovers. |
