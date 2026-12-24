[Understand Varavu](../README.md) / [Async](README.md) / [Previous · Recurring jobs](recurring-jobs.md) / [Next · GPU OCR](gpu-ocr.md)

# How does Varavu store and authorize private receipts without exposing MinIO?

`command-service` owns every upload and download route (`/api/receipt/upload/{id}`, `/api/profile/upload`, `/api/bill/process/{id}`, `/api/bill/batch-process/{id}`, and `/api/storage/{bucket}/{*name}`). MinIO is kept strictly private inside the cluster: at startup `command-service` deletes any legacy public-read policy on both buckets, signs all S3 requests itself with AWS Signature Version 4, and enforces per-user and accepted-group-member access checks before streaming a receipt back to the browser or Android client.

Historically, uploads lived in a separate `storage-service`; those routes now live under [command-service/rust/storage/](../../../command-service/rust/storage/mod.rs), while retaining the sealed Secret name `storage-service-secrets` (because Sealed Secrets ciphertext is bound to the Secret name).

```mermaid
flowchart LR
  Client["Browser or Android"] -->|"Multipart POST\n(max 12 MiB)"| Edge["edge-router (ForwardAuth)"]
  Edge -->|"x-user-id verified"| Cmd["command-service storage"]
  Cmd -->|"Semaphore (2 slots)\nMagic bytes + pixel re-encode"| Cmd
  Cmd -->|"AWS SigV4 PUT"| MinIO["MinIO (private buckets)"]
  Cmd -->|"Bill routes only"| RMQ["RabbitMQ ocr-jobs"]
  Client -->|"GET /api/storage/receipts/..."| Edge
  Edge --> Cmd
  Cmd -->|"Ownership / group member SQL"| PG["PostgreSQL"]
  Cmd -->|"SigV4 GET stream + nosniff/CSP"| Client
```

The diagram shows the upload and download control flow from [storage/upload.rs](../../../command-service/rust/storage/upload.rs), [storage/download.rs](../../../command-service/rust/storage/download.rs), [storage/access.rs](../../../command-service/rust/storage/access.rs), and [storage/object_store.rs](../../../command-service/rust/storage/object_store.rs). Live MinIO disk usage and bucket policies must be verified on the cluster.

## Startup hardening and bucket layout

During `Storage::new()` ([storage/backend.rs](../../../command-service/rust/storage/backend.rs)), `command-service`:

1. Connects to RabbitMQ and declares the OCR exchanges/queues.
2. Checks MinIO (`MINIO_ENDPOINT`, default `http://minio:9000`) for two buckets: `receipts` (`MINIO_BUCKET`) and `profiles` (`MINIO_PROFILE_BUCKET`), creating either if it returns `404`.
3. Issues a signed `DELETE /<bucket>?policy=` request on **both** buckets to strip any legacy public-read bucket policy before the HTTP listener opens. If MinIO rejects the policy deletion (other than `404`), `command-service` fails startup rather than serving with an unknown policy.
4. Implements `Storage::ready()` by checking `GET <endpoint>/minio/health/ready` and ensuring the RabbitMQ channel is connected.

In Kubernetes ([minio.yaml](../../../k8s/infrastructure/minio.yaml)), MinIO runs as a single-replica `StatefulSet` (`cgr.dev/chainguard/minio@sha256:...`, 10 GiB PVC, API port `9000`, console port `9001`, memory limit `256Mi`). In [docker-compose.yml](../../../docker-compose.yml), MinIO binds `127.0.0.1:9000` and `127.0.0.1:9001` with `MINIO_ROOT_USER=admin`.

## Upload validation, image normalization, and backpressure

Every upload goes through six defenses in [upload.rs](../../../command-service/rust/storage/upload.rs), [validation.rs](../../../command-service/rust/storage/validation.rs), and [backpressure.rs](../../../command-service/rust/storage/backpressure.rs):

1. **Identity match:** `upload_user` checks `x-user-id` (injected by `edge-router` after Auth's ForwardAuth check) and ensures the `{id}` path suffix matches that UUID on receipt and bill routes (returning `403` on mismatch).
2. **Concurrency semaphore:** Each `command-service` pod holds `Semaphore::new(2)` (`uploads`). A third concurrent upload immediately triggers `reject_busy_upload`: it returns `429 Too Many Requests` (`Retry-After: 1`, `Connection: close`) while draining the incoming multipart stream for up to 5 seconds so Nginx/edge-router does not hit a broken-pipe `502`.
3. **Media type and size cap:** Streams the `file` part into a temporary file, capping raw size at **12 MiB** (`413 Payload Too Large`), hashing with SHA-256 on the fly, and capturing the first 512 bytes.
   - Images (`png`, `jpeg`, `gif`, `webp`) are accepted on all upload routes.
   - `application/pdf` and `text/csv` are accepted only on `/api/bill/**` routes.
   - `valid_magic` verifies real file headers (`\x89PNG\r\n\x1a\n`, `\xff\xd8\xff`, `GIF87a`/`GIF89a`, `RIFF....WEBP`, `%PDF`, or non-empty NUL-free CSV) and reconciles mismatched filename extensions (such as phone `.jpg` files containing PNG bytes).
4. **Pixel-only image normalization:** Images are decoded on a blocking thread (`spawn_blocking`) with hard decoder limits (`4096×4096` max dimensions, `128 MiB` max allocation) to defeat decompression bombs and strip EXIF metadata or polyglot trailing bytes:
   - Profile photos resize down to fit `512×512` and re-encode as PNG.
   - Receipt JPEGs re-encode as JPEG (quality 92); other receipt image formats re-encode as PNG. Normalized output is capped at **24 MiB**.
5. **Key naming:**
   - Profile photo: `<uuid>.png` in bucket `profiles`
   - Single receipt/bill: `<userId>/<uuid>.<ext>` in bucket `receipts`
   - Batch statement: `<userId>-batch-<batchUuid>/<uuid>-<safe_filename>` in bucket `receipts`
6. **Signed upload & atomic rejection cleanup:** `object_store.rs` signs the `PUT` with AWS Signature Version 4 (`AWS4-HMAC-SHA256`, region `MINIO_REGION` default `us-east-1`). For `/api/bill/**`, if RabbitMQ rejects the job with a NACK (`429`), `command-service` immediately sends a signed `DELETE` to MinIO to avoid orphaned objects.

## Private download authorization and security headers

When a client calls `GET /api/storage/{bucket}/{*name}` ([download.rs](../../../command-service/rust/storage/download.rs)):

- Path traversal (`..`, `\`, empty names) and unknown buckets are rejected.
- For the `receipts` bucket, `can_read_receipt` ([access.rs](../../../command-service/rust/storage/access.rs)) requires a valid `x-user-id` and allows access **only** if at least one of three checks passes (returning `404 Not Found` otherwise to avoid existence leaks):
  1. The URL begins with `/api/storage/receipts/<userId>/` or `/api/storage/receipts/<userId>-batch-` (uploader owns unattached uploads).
  2. An active (`deleted_at IS NULL`) row in `finance.transaction_entries` references `receipt_url` for that `user_id`.
  3. A shared expense in `groups.shared_expenses` references `receipt_url` in a non-deleted group where the user is an `ACCEPTED` member in `groups.group_members` (removing a member revokes access on the next request; see [docs/private-receipt-migration.md](../../../docs/private-receipt-migration.md)).
- Every streamed download adds defense-in-depth headers: `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, `X-Frame-Options: DENY`, `Cache-Control: private, max-age=300`, and `Content-Disposition: inline` (for images) or `attachment` (for PDFs/CSVs).

## Worked example: sharing a receipt in a group, then leaving the group

1. Alice uploads a receipt via `POST /api/receipt/upload/<alice-uuid>`. `command-service` normalizes the photo, stores `receipts/<alice-uuid>/<file-uuid>.jpg` in MinIO, and returns `{"url": "/api/storage/receipts/<alice-uuid>/<file-uuid>.jpg"}`.
2. Before Alice attaches it to a group expense, only Alice passes `belongs_to`; Bob receives `404`.
3. Alice attaches the URL to a shared expense in group 42 where Bob is an `ACCEPTED` member. Bob's `GET /api/storage/receipts/...` now passes the third SQL check in `can_read_receipt` and streams the image with `sandbox` Content Security Policy (CSP).
4. Later, Bob is removed from group 42. On his next request, `can_read_receipt` returns `false` and `download.rs` returns `404`—no MinIO object rename or bucket policy change is needed.

## Realistic failure case: proxy `502` on bursty uploads if early 429 did not drain

Suppose four users upload 8 MiB receipt photos at the same second to one `command-service` pod. Two acquire the `Semaphore::new(2)` permits; uploads 3 and 4 are rejected with `429`. If `command-service` immediately dropped the TCP socket without reading the incoming multipart bytes, an HTTP/1.1 reverse proxy still writing the request body could see a TCP reset and convert the retryable `429` into a `502 Bad Gateway`. `drain_rejected_upload` avoids this by discarding the incoming stream for up to 5 seconds (without allocating disk spools or holding a semaphore slot) and sending `Connection: close` so the proxy does not reuse that socket.

## Safe read-only verification

Run the Rust image-normalization and validation unit tests locally:

```bash
cargo test --locked --manifest-path command-service/Cargo.toml --lib storage::validation::tests
```

On a live cluster, verify MinIO readiness and confirm receipt objects are stored under user prefixes without exposing credentials:

```bash
kubectl -n pfa get pods -l app=minio
kubectl -n pfa exec minio-0 -c minio -- ls /data/receipts | head -n 10
```
