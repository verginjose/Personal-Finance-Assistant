[Understand Varavu](../README.md) / [Async](README.md) / [Previous · Receipt storage](receipt-storage.md) / [Next · Notification inbox](notification-inbox.md)

# How does `ocr-service` extract receipts on a single GPU without leaking memory or overheating the laptop?

## Where the receipt runs

On **OCI**, Command publishes a receipt to CloudAMQP and calls the Modal wake endpoint. The [GPU worker](../../../ocr-service/modal_app.py) reads the inline receipt from `ocr-jobs` and publishes the result to `ocr-results`. Command consumes it and delivers the notification. Two workers can run concurrently, each taking one job at a time. A five-image upload can therefore finish out of order. Match results by receipt ID. See the [OCI check](../06-operations/oci-compose.md#6-run-cluster-test-and-assess-cpu).

## Fedora Compose and K3s

The local deployments use the laptop GPU. The following diagram shows the K3s worker and its health probes.

`ocr-service` is a Python FastAPI application ([main.py](../../../ocr-service/app/main.py)) that consumes jobs one at a time (`prefetch_count=1`) from RabbitMQ `ocr-jobs`, downloads the uploaded image/PDF/CSV from MinIO, runs PaddleOCR inside a **disposable spawned child process** ([ocr_runtime.py](../../../ocr-service/app/ocr_runtime.py)), parses vendor/amount/date/category deterministically ([receipt_parser.py](../../../ocr-service/app/receipt_parser.py)), and posts the structured draft back to `command-service`.

In Varavu, `ocr-service` is the only GPU-accelerated workload (`nvidia.com/gpu: 1` in [ocr-service.yaml](../../../k8s/apps/ocr-service.yaml)). Running inference in a spawned worker process that auto-unloads after 5 idle minutes keeps the FastAPI process lightweight, frees CUDA/native memory when idle, and lets health/readiness probes answer without ever importing PaddleOCR or CUDA.

```mermaid
flowchart LR
  RMQ["RabbitMQ ocr-jobs\n(prefetch=1)"] --> Consumer["FastAPI consumer loop\n(main.py)"]
  Consumer -. "If PFA_HOME_SAFE=true:\nGET /internal/ocr-admission" .-> CmdAdm["command-service -> Redis\npfa:home-safe:thermal"]
  Consumer -->|"read_object()"| MinIO["MinIO receipts"]
  Consumer -->|"Pipe (spawn)"| Worker["Disposable OCR worker\n(PaddleOCR / CUDA)"]
  Worker -->|"Reconstructed text"| Parser["receipt_parser.py\n+ document_parser.py"]
  Parser -->|"POST /internal/ocr-complete\n(X-Internal-Token)"| CmdCb["command-service"]
  Worker -. "Idle >= 300s\nreaper thread" .-> Unload["Dispose process\n(free RAM + VRAM)"]
```

The diagram shows the runtime architecture in [main.py](../../../ocr-service/app/main.py), [ocr_runtime.py](../../../ocr-service/app/ocr_runtime.py), and [ocr-service.yaml](../../../k8s/apps/ocr-service.yaml). Actual GPU utilization, inference time, and whether `PFA_HOME_SAFE` is active depend on the deployed cluster configuration.

## Process isolation, idle unloading, and Kubernetes probes

[ocr_runtime.py](../../../ocr-service/app/ocr_runtime.py) implements `OCRRuntime` with strict resource hygiene:

- **Spawn, never fork:** Uses `multiprocessing.get_context('spawn')` because CUDA contexts and native OpenMP/MKL threads cannot be safely forked from the API process.
- **Lazy startup and idle reaping:** Neither `/health` nor `/ready` imports PaddleOCR. The worker process spawns on the first `predict(image)` call (unless `OCR_PRELOAD=true` and `PFA_HOME_SAFE` is false). A daemon reaper thread checks every ≤5 seconds and terminates the worker group (`os.killpg` `SIGTERM`, then `SIGKILL`) once `OCR_IDLE_SECONDS` (default `300` seconds) elapse with no active job.
- **Inference timeout:** Each prediction waits up to `OCR_INFERENCE_TIMEOUT_SECONDS` (default `180` seconds). On timeout or worker crash, `_dispose()` kills the entire process group (including any native helper or optional Tesseract subprocess) so hung native code cannot wedge the pod.
- **Separate `/health` vs. `/ready` probes:**
  - `GET /health` is used by Kubernetes `startupProbe` and `livenessProbe` so a temporary RabbitMQ outage does **not** kill the pod or force GPU model reloads.
  - `GET /ready` ([readiness.py](../../../ocr-service/app/readiness.py)) returns `503` unless `mq_subscribed` is true, `mq_consumer_task` is running, and `mq_connection` is open and connected.
- **Zero-surge Rollout:** [ocr-service.yaml](../../../k8s/apps/ocr-service.yaml) uses an Argo Rollout with `replicas: 1`, `maxSurge: 0`, `maxUnavailable: 1`, `FLAGS_fraction_of_gpu_memory_to_use: "0.65"`, a 5 GiB ReadWriteOnce PVC (`paddle-model-cache` mounted at `/root/.paddleocr`), and `OCR_CACHE_TTL_SECONDS: "0"` (disabling the in-memory 24h SHA-256 text cache so scheduled Cluster Test runs exercise real inference).

## Home-safe thermal admission (optional overlay)

In the default [k8s/apps/ocr-service.yaml](../../../k8s/apps/ocr-service.yaml), `PFA_HOME_SAFE` is unset (`false`). When the optional [k8s/home-safe](../../../k8s/home-safe/kustomization.yaml) overlay is applied, `PFA_HOME_SAFE=true` activates two guards:

1. Before starting each consumed RabbitMQ message, `wait_for_thermal_admission()` polls `GET http://command-service:8081/internal/ocr-admission` every 5 seconds until it receives `204 No Content`. Inside [notifications/ocr.rs](../../../command-service/rust/notifications/ocr.rs), `ocr_admission` reads Redis key `pfa:home-safe:thermal` (published by the host thermal guard with a 12-second TTL) and returns `204` **only** when the value equals `"normal"` (otherwise `503`). While paused, the worker holds at most one unacknowledged delivery, which RabbitMQ redelivers if the pod disconnects.
2. Synchronous debug OCR via `POST /ocr` is disabled (`503`, `Retry-After: 15`) so all GPU work passes through the bounded queue.

## Deterministic extraction and review warnings

Once text is extracted (directly for UTF-8 CSV, via `pdf_layout.extract_pdf_text` for PDFs, or via `reconstruct_receipt` for images), `parse_file_text` and `parse_document` ([receipt_parser.py](../../../ocr-service/app/receipt_parser.py)) run pure, network-free Python logic (exchange rates from Frankfurter are fetched once at startup and cached in `rate_cache` for display estimates only):

- **Vendor, exact `Decimal` amount, date, and currency:** Uses layout-aware rules, Indian fiscal identifiers (`FISCAL_INDIA_RE`), symbol/ISO-code conflict checks, and ambiguous numeric date detection (for example `04/05/2026` under `OCR_DATE_ORDER=auto` sets `date=None` and adds warning `date_ambiguous`).
- **Accounting classification:** Distinguishes `STANDARD` expenses/income from `TRANSFER`, `INVESTMENT`, `REFUND`, and `REIMBURSEMENT` (`transactionKind`), scoring merchant name, header lines, and extracted line items against `CATEGORY_RULES` plus an optional lexical/vector fallback (`category_search.py`).
- **Explicit review flags:** Produces `warnings` (such as `no_amount`, `amount_tax_mismatch`, `amount_low_ocr_confidence`, `currency_conflict`, `date_ambiguous`) and `reviewFields` / `needsReview` so the UI asks the user to confirm uncertain fields instead of silently posting bad numbers.
- **Prometheus metrics:** [metrics.py](../../../ocr-service/app/metrics.py) exposes zero-dependency histogram `ocr_job_duration_seconds{mode,outcome}` at `GET /metrics` with buckets from `0.05s` to `120s`.

## Worked example: image receipt to `command-service` callback

1. `ocr-service` pops a message for `receipts/<userId>/<uuid>.jpg` (`isBatch="false"`, `targetCurrency="INR"`).
2. `read_object` ([object_store.py](../../../ocr-service/app/object_store.py)) reads the bytes from MinIO and closes/releases the HTTP connection even if the task is cancelled.
3. `_extract_text_from_image_bytes` decodes the image with OpenCV and calls `ocr_engine.predict(img)`, spawning the PaddleOCR worker if it was unloaded.
4. `parse_document` extracts `vendor`, `Decimal` `amount`, `date`, `category`, and `warnings`, then `_amount_for_review` checks `0 < amount <= 9999999999.99` with at most 2 decimal places.
5. `_process_and_notify_with_outcome` posts `{"userId": ..., "receiptId": ..., "status": "SUCCESS", "data": {...}}` with `X-Internal-Token` to `http://command-service:8081/internal/ocr-complete`, records `ocr_job_duration_seconds{mode="single",outcome="success"}`, and ACKs the RabbitMQ message.

## Realistic failure case: thermal guard expires or `INTERNAL_API_TOKEN` is missing

- **Thermal pause in `home-safe` mode:** If the Fedora host thermal guard stops or reports `warm`/`hot`, `pfa:home-safe:thermal` expires after 12 seconds or changes from `normal`. `GET /internal/ocr-admission` returns `503`. The OCR pod stays `Ready` (its RabbitMQ connection is alive) while holding 1 unacked message; up to 3 more queue up before `command-service` returns `429`. Once the host cools for its two 3-minute cooldown windows and publishes `normal`, processing resumes automatically.
- **Unset `INTERNAL_API_TOKEN`:** Both [main.py](../../../ocr-service/app/main.py) and [notifications/ocr.rs](../../../command-service/rust/notifications/ocr.rs) fail closed (`503` if unset, `401` on mismatch). Callbacks fail all 4 retries and park on `ocr-jobs-dead` until the sealed secrets match.

## Safe read-only verification

Run the standard-library OCR unit tests (no CUDA or GPU required):

```bash
python3 -I -m unittest discover -s ocr-service/tests -v
```

On a live cluster, verify GPU visibility, readiness, and Prometheus histogram output:

```bash
kubectl -n pfa get rollouts.argoproj.io ocr-service
kubectl -n pfa exec svc/ocr-service -c ocr-service -- wget -qO- http://localhost:8100/ready
kubectl -n pfa exec svc/ocr-service -c ocr-service -- wget -qO- http://localhost:8100/metrics | head -n 25
kubectl -n pfa exec svc/ocr-service -c ocr-service -- nvidia-smi --query-gpu=name,memory.used,temperature.gpu --format=csv
```
