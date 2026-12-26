# Varavu Cluster Test

The pfa/cluster-test CronJob runs at :00 and :30 IST with `dnsConfig`
`ndots: 1`. It runs the full 97-route journey in-cluster against
`http://frontend.pfa.svc.cluster.local.` over keep-alive HTTP (enforcing the
200 ms ordinary backend SLA without ISP hairpin latency), plus a lightweight
`public-edge` check against `https://verginjose.cloud` over keep-alive HTTPS
(1,500 ms budget) to verify Cloudflare Edge and the `cloudflared` tunnel
end-to-end. It has no API token or mesh sidecar. The `cluster-test-client`
NetworkPolicy permits egress to cluster DNS, `frontend:80` for in-cluster
journeys and Argo Rollouts canary jobs, and outbound TCP 443 for the public
edge check. Backend calls keep the frontend mesh identity.

Each scheduled job runs two full journeys sequentially with distinct fixture
IDs and the same test accounts. A failed journey gets up to three attempts
with fresh fixture IDs. Retries pause for 10 and 20 seconds. The job fails
if either journey exhausts its attempts.
Only the first journey of the :00 job runs image OCR.

Each journey checks the app shell, manifest, worker, health endpoints, login,
refresh, current identity, notification stream ping, inbox, logout and
revocation. Reads exercise entries, summary, snapshot, planning, group lists,
reports, charts, filtered transactions and insights. A 200 response can still
fail because of incorrect values, a stale cache or a latency violation.

Recovery checks and duplicate registration run once per Job after login.
Their seven POSTs share an IP rate limit. Subsequent attempts reuse only
observed auth coverage. A failure or missing auth route still fails the Job,
even when both journeys otherwise succeed.

Every run executes the full route inventory in [routes.txt](routes.txt).
Missing method/path combinations fail the Job separately from value and
timing assertions. Register creates the two test accounts on first use and
checks duplicate rejection afterwards. No new accounts are needed per run.

| Journey | Steps on every run |
| --- | --- |
| Ledger | Warm summary, create and replay, edit, patch, read primary, search, export, delete and verify summary and search eviction |
| Planning | Create goal, contribute, inspect allocated transactions, forecast, create budget, replay offline operation, remove fixtures and check reads |
| Recurring | Create subscription, check and update amount, deactivate, delete |
| Bulk | Create income and expense, verify IDs, delete and check search |
| Account | Profile, password change and restoration, directory, SSE ping, notification read, mutation and clear, logout and revocation |
| Groups | Invite, reject, accept, change roles, race expenses, import Splitwise, settle, archive, remove member, verify denied reads, delete |
| Storage and processing | Upload and download profile and receipt images, parse single and batch documents and verify callback amounts |

At the top of each hour in India time, the first journey submits the bundled
`receipt.png` and requires a successful callback with amount 10 within 30 seconds.
After this check passes, the Job benchmarks 10–20 random warm images from
`/receipts` on the read-only `synthetic-receipts` PVC. It starts new samples
only during the first 60 seconds of the benchmark. The benchmark runs at most
once per Job. Failed samples and
an empty dataset produce warnings. Only successful samples contribute to warm
p50, p95 and max. Compare `warm_count` with `warm_requested` for incomplete batches.
Benchmark requests do not satisfy route coverage or fail latency assertions.
Both processing endpoints run every journey. `ocr-service-config` sets
`OCR_CACHE_TTL_SECONDS: "0"` to exercise real inference.
See [the validation run](coverage.md) for per-route timings. With 12–24 hours of uptime, the
CronJob schedules 24–48 runs per day. Small objects,
soft-deleted records and logs accumulate even after API cleanup.

Seed the `synthetic-receipts` PVC once after deploying it:

```sh
bash k8s/cluster-test/seed-receipts.sh
```

This copies all images from `requests/large-receipt-image-dataset-SRD` (or an
optional folder argument) via a temporary baseline-compliant pod and sets
world-readable permissions (`0755`/`0644`) so the non-root CronJob pod can read
them on `local-path` storage.

Group races release two threads together. Both participants read expenses
and balances repeatedly. Compare expected amounts, debt direction and the
primary expense list after concurrent creates, write versus delete, parallel
deletes, duplicate creates and deletes, and edit versus delete. Replaying the
same key with different data must return 409. A fresh delete of a missing
expense must return 404. Require two consecutive correct reads within the
bounded retry sequence. A failed stage keeps that attempt failed even if
later stages recover. The checks exercise observable cache behavior through HTTP.
They do not inspect Redis keys, drive a browser or test every UI state.

## Timings and troubleshooting

HTTP timings measure the request and reading the response over a per-client
keep-alive connection pool (including cold connection setup on new or replaced
sockets), up to the first ping for streaming. The homepage GET logs elapsed
time without a latency
threshold. Its six-second socket timeout, HTTP success and Varavu content
checks still apply. Log WARN above 200 ms and fail above 200 ms for
ordinary requests. Exceptions allow 500 ms for analytics, exports and queries
immediately following a write, 1 s for storage,
bill endpoints and opening the stream, and 1.5 s for password operations.
Allow 10 seconds for CSV completion, 30 seconds for the cold-start image OCR
and 15 seconds per warm image in the hourly batch. The first image can load the
separate OCR model into memory. The 48 MiB limit applies only to the test
container. Jobs time out after ten minutes, including retries.
CronJob concurrency policy forbids scheduled overlap. Manual clones must
mount the same local receipts PVC. The script takes an exclusive nonblocking
lock on its directory before making requests. A concurrent clone exits with
a failure before accessing shared accounts. The lock releases on process exit.

```sh
kubectl -n pfa get cronjob cluster-test
kubectl -n pfa get jobs -l app=cluster-test --sort-by=.metadata.creationTimestamp
kubectl -n pfa logs -l app=cluster-test --prefix --tail=500 | grep -E 'WARN|SLOW|FAIL|RETRY|requests='
```

Grafana uses the existing workload-state collector. The warning condition
is 45 minutes since the last successful run, or creation before first success,
with a one-minute hold. Check for missing samples and inspect job logs.
No extra monitoring server runs. The CronJob retains one success and two
failures for up to three minutes. Use `--full` to force image OCR on a one-off Job only when no scheduled test
will overlap. Scheduled tests share the same users.

Argo starts a separate light probe for each Rust canary step. It uses a
dedicated synthetic account per service, overrides `TARGET_URL` to in-cluster
`http://frontend.pfa.svc.cluster.local.` with `ndots: 1`, and sends 300
authenticated GET requests through the active frontend at up to two per second.
It does not run the full journey or load the OCR model.

## Test data

The cluster-scoped encryption key for Sealed Secrets protects a randomly
generated seed. Two deterministic, unprivileged example.invalid users are
registered on first use. Keep the same sealed seed across redeployments.
Never supply personal credentials. The pair and friendship persist.
The script removes fixtures through the API where supported. Soft-deleted
history, audit records, idempotency records and small uploaded objects may
remain. A timeout or failed cleanup can leave synthetic fixtures. Do not run
a database-wide reset. The script logs URLs, timing, status and check labels. It redacts stream
tickets and login, refresh and ticket responses. It summarizes binary bodies
and replaces request or response bodies over 16 KiB with their byte count
before shipping to Loki. Assertions still use the original responses. Test traffic contributes to application metrics.

Kustomize generates the test code ConfigMap from `check.py`. After editing
routes or the fixture, run `k8s/cluster-test/render.sh`. Run
`python3 -m unittest discover -s k8s/infrastructure/tests` from the repo root.
