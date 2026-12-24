[Understand Varavu](../README.md) / [Async](README.md) / [Previous · Outbox](outbox.md) / [Next · Acks, retries and DLX](acks-retries-dlx.md)

# How are RabbitMQ exchanges, queues, policies, and credentials wired for OCR?

RabbitMQ decouples HTTP bill uploads in `command-service` from GPU-intensive document extraction in `ocr-service`. It uses two durable exchanges (`finance-events` and `finance-events-dlx`), two durable queues (`ocr-jobs` and `ocr-jobs-dead`), and server-side capacity policies applied on broker startup so waiting receipt work is strictly bounded.

In Varavu, RabbitMQ is used specifically for the asynchronous receipt and batch-statement OCR pipeline—not for live SSE fan-out (which uses Redis Pub/Sub) and not for ledger cache invalidation (which uses the PostgreSQL outbox).

```mermaid
flowchart LR
  Cmd["command-service (lapin)"] -->|"mandatory=true, delivery_mode=2\nrouting key: ocr.job"| Ex["Exchange: finance-events (topic, durable)"]
  Ex -->|"binding: ocr.job"| Q["Queue: ocr-jobs (durable)\npolicy: max-length=3, reject-publish"]
  Q -->|"prefetch_count=1"| OCR["ocr-service (aio-pika)"]
  OCR -->|"Failed parse or callback\nrouting key: ocr.job.dead"| DLX["Exchange: finance-events-dlx (direct, durable)"]
  DLX -->|"binding: ocr.job.dead"| DLQ["Queue: ocr-jobs-dead (durable)\npolicy: max-length=32, reject-publish"]
```

The diagram reflects the checked-in declarations in [broker.rs](../../../command-service/rust/storage/broker.rs), [main.py](../../../ocr-service/app/main.py), and [rabbitmq.yaml](../../../k8s/infrastructure/rabbitmq.yaml). Both the producer and consumer declare the durable topology idempotently on connection. Live message counts and policy state must be checked on the running broker.

## Exchanges, queues, and bindings

| Object | Kind / Type | Durable | Binding / Routing key | Capacity policy (Kubernetes) |
|---|---|---|---|---|
| `finance-events` | Topic exchange | Yes | Receives OCR publishes from `command-service` | — |
| `ocr-jobs` | Queue | Yes | Bound to `finance-events` with key `ocr.job` | `pfa-ocr-capacity`: `max-length: 3`, `overflow: reject-publish` |
| `finance-events-dlx` | Direct exchange | Yes | Receives parked jobs published by `ocr-service` | — |
| `ocr-jobs-dead` | Queue | Yes | Bound to `finance-events-dlx` with key `ocr.job.dead` | `pfa-ocr-dead-capacity`: `max-length: 32`, `overflow: reject-publish` |

Notice an important detail in the implementation: `ocr-jobs` is **not** declared with `x-dead-letter-exchange` queue arguments. Instead, `ocr-service` explicitly publishes unrecoverable or undeliverable messages to `finance-events-dlx` with routing key `ocr.job.dead` and adds diagnostic headers (`x-ocr-parked-reason`, `x-ocr-parked-at`). That design keeps queue arguments simple and lets `ocr-service` distinguish between "retry by requeuing" and "park with a reason."

## Broker configuration and memory/disk guards

In Kubernetes ([rabbitmq.yaml](../../../k8s/infrastructure/rabbitmq.yaml)), `rabbitmq` runs as a single-replica `StatefulSet` (`replicas: 1`, 1 GiB ReadWriteOnce PersistentVolumeClaim (PVC), limits `500m` CPU and `1Gi` RAM) using the custom patched image `ghcr.io/verginjose/pfa-rabbitmq@sha256:...`. Its `rabbitmq-config` ConfigMap sets:

- `vm_memory_high_watermark.relative = 0.7` (raises the flow-control threshold above the default 0.4 on a 1 GiB cgroup limit)
- `vm_memory_high_watermark_paging_ratio = 0.5` (begins paging to disk before hitting the high watermark)
- `disk_free_limit.absolute = 2GB` (explicit absolute floor so mis-detected host memory cannot trip a permanent disk alarm)
- `management_agent.disable_metrics_collector = true` (Prometheus scrapes port `15692` instead of the deprecated management metrics collector)
- `RABBITMQ_CTL_ERL_ARGS="+S 1:1 +A 2"` (keeps short-lived `rabbitmqctl` / `rabbitmq-diagnostics` Erlang VMs small under the `500m` CPU quota)

## Service-account reconciliation (`postStart` hook)

RabbitMQ's `RABBITMQ_DEFAULT_USER` and `RABBITMQ_DEFAULT_PASS` environment variables only initialize an **empty** Mnesia database. On a persistent volume that already existed from an older deployment, RabbitMQ silently ignores those environment variables.

To prevent credential drift (documented in [docs/ocr-rabbitmq-recovery.md](../../../docs/ocr-rabbitmq-recovery.md)), [rabbitmq.yaml](../../../k8s/infrastructure/rabbitmq.yaml) runs a `postStart` hook (`/etc/rabbitmq/ensure-service-user.sh`) that:

1. Waits up to 60 seconds (`30` attempts × `2` seconds) for `rabbitmqctl --timeout 10 await_startup`.
2. Tests `rabbitmqctl authenticate_user` with the Secret-backed credentials (`rabbitmq-secrets`).
3. Creates the user if missing or updates its password if stale, without deleting existing queues or messages and without printing passwords.
4. Grants `'.*' '.*' '.*'` permissions on vhost `/` and re-verifies authentication.
5. Applies the two queue capacity policies (`pfa-ocr-capacity` and `pfa-ocr-dead-capacity`).

## Kubernetes defaults vs. local Docker Compose

| Aspect | Kubernetes ([rabbitmq.yaml](../../../k8s/infrastructure/rabbitmq.yaml)) | Local Compose ([docker-compose.yml](../../../docker-compose.yml)) |
|---|---|---|
| Credentials | Sealed `rabbitmq-secrets` reconciled on every start by `ensure-service-user.sh`; `command-service` reads `storage-service-secrets`, `ocr-service` reads `ocr-service-secrets` | Default RabbitMQ image settings (`256M` memory limit, localhost ports `5672` and `15672`); `ensure-service-user.sh` is not mounted |
| Queue capacity policies | Applied automatically by `ensure-service-user.sh` (`max-length: 3` on `ocr-jobs`, `32` on `ocr-jobs-dead`) | Not applied automatically unless configured manually |
| Network isolation | [k8s/apps/network-policies.yaml](../../../k8s/apps/network-policies.yaml) restricts AMQP `5672` access to authorized workloads; outside Istio sidecar injection | Shared Compose `finance-network` |

## Worked example: routing a batch statement job

When a user posts a CSV bank statement to `POST /api/bill/batch-process/{userId}?targetCurrency=USD`:

1. `command-service` (`Storage::publish` in [broker.rs](../../../command-service/rust/storage/broker.rs)) verifies its cached `lapin` connection and channel are still connected, reconnecting and re-declaring the exchanges/queues if needed.
2. It publishes a persistent (`delivery_mode = 2`), `application/json`, `mandatory = true` payload to exchange `finance-events` with routing key `ocr.job`:

```json
{
  "userId": "00000000-0000-4000-8000-000000000001",
  "receiptId": "00000000-0000-4000-8000-000000000099",
  "objectName": "00000000-0000-4000-8000-000000000001-batch-.../uuid-statement.csv",
  "bucket": "receipts",
  "isBatch": "true",
  "targetCurrency": "USD"
}
```
*(Illustrative payload with synthetic identifiers.)*

3. RabbitMQ routes `ocr.job` through `finance-events` into `ocr-jobs`. If `ocr-jobs` already has 3 waiting messages, `overflow: reject-publish` triggers a publisher NACK instead of dropping older receipts.

## Realistic failure case: `ACCESS_REFUSED` on a persisted PVC

In the 2026-11-09 incident recorded in [docs/ocr-rabbitmq-recovery.md](../../../docs/ocr-rabbitmq-recovery.md), Kubernetes Secrets matched across RabbitMQ, the upload gateway, and `ocr-service`, yet RabbitMQ's persisted volume still held only the legacy `guest` user. `ocr-service` logged repeated `ACCESS_REFUSED` errors and `ocr-jobs` sat at `consumers=0`.

With the `postStart` hook in place, restarting `rabbitmq-0` reconciles the user automatically. If you ever see `ACCESS_REFUSED` again, check whether `rabbitmq-secrets`, `storage-service-secrets` (consumed by `command-service`), and `ocr-service-secrets` (consumed by `ocr-service`) were sealed from the same `.env` values via `./k8s/seal-secrets.sh`.

## Safe read-only verification

Run the mocked RabbitMQ infrastructure unit tests locally:

```bash
python3 -I -m unittest discover -s k8s/infrastructure/tests -v
```

With an authorized cluster context, inspect queues, bindings, and policies without changing broker state:

```bash
kubectl -n pfa exec rabbitmq-0 -c rabbitmq -- rabbitmqctl list_queues name durable messages_ready messages_unacknowledged consumers
kubectl -n pfa exec rabbitmq-0 -c rabbitmq -- rabbitmqctl list_policies -p /
kubectl -n pfa exec rabbitmq-0 -c rabbitmq -- rabbitmqctl list_bindings -p /
```

*Illustrative* healthy output for `list_queues`:

```text
Timeout: 60.0 seconds ...
Listing queues for vhost / ...
name           durable  messages_ready  messages_unacknowledged  consumers
ocr-jobs       true     0               0                        1
ocr-jobs-dead  true     0               0                        0
```
