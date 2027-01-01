# Synthetic API checks

The [CronJob](../apps/cluster-test.yaml) runs at :00 and :30 in Asia/Kolkata. [check.py](check.py) uses `http://edge-router.pfa.svc.cluster.local.:8080` for API journeys. A separate public check fetches the web shell and `/api/query/health` from `https://verginjose.cloud`. A passing internal journey alone cannot verify the Worker and tunnel.

Provision the `synthetic-credentials` Secret with key `seed` in `pfa`. The job writes real fixtures with dedicated accounts. Keep the seed private.

Each scheduled job runs two full journeys sequentially with distinct fixture
IDs and the same test accounts. A failed journey gets up to three attempts
with fresh fixture IDs. Retries pause for 10 and 20 seconds. The job fails
if either journey exhausts its attempts.
Every journey runs image OCR. Only the first journey of the :00 job runs the additional warm benchmark.

Each journey checks the public shell, health endpoints, login,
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
| Storage and processing | Upload and download profile and receipt images, verify the receipt amount and check batch upload validation |

Journey one submits `receipt.png` (10.00) and journey two submits
`1000-receipt.jpg` (56.50). Each must return the expected amount within 30 seconds.
The images have different content to avoid reusing the first OCR result.
Retries reuse their journey fixture and can hit the cache. The random benchmark
excludes both fixture names and samples without replacement.
The batch endpoint must reject SVG with HTTP 415 before enqueueing. This tests upload validation only. Successful CSV batch processing is outside this check.
At the top of each hour, the first successful image check triggers three
concurrent bursts of 5, 10 and 20 distinct receipts. Each burst has a 60-second
budget. Uploads start together. Only HTTP 429 responses are retried, twice at
most, honoring Retry-After with two concurrent retry slots. This keeps normal
upload limits unchanged. One reader matches notifications by exact receipt ID.
The OCI overview shows each burst below the first-image time. First-image
timing alone cannot confirm a GPU cold start. Each `ocr_burst` line reports
initial admissions and throttling, retry requests, successes, failures,
throughput and completion percentiles. Latencies run from the burst start
through notification creation and include retry time. Partial throughput uses
the observed test duration. Missing results count as failures.
Provide at least 55 distinct images up to 192 KiB each for all three bursts
and the full sequential sample. Smaller sets with fewer than 35 eligible images
skip the bursts. Benchmark requests are separate from API availability checks.

The Job then benchmarks 10–20 random remaining warm images from
`/receipts` on the read-only `synthetic-receipts` PVC. It starts new samples
only during the first 60 seconds of the benchmark. The benchmark runs at most
once per Job. Failed samples and
an empty dataset produce warnings. Only successful samples contribute to warm
p50, p95 and max. Compare `warm_count` with `warm_requested` for incomplete batches.
Benchmark requests do not satisfy route coverage or fail latency assertions.
Image OCR depends on R2, CloudAMQP and Modal. Check both `ocr-jobs` and `ocr-results` when completion stalls.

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

The job has a ten-minute deadline and forbids overlapping scheduled runs. Completed Jobs have a 180-second TTL. Inspect logs promptly and distinguish public connectivity failures from API assertions and missing route coverage.

```sh
kubectl -n pfa get cronjob cluster-test
kubectl -n pfa get jobs -l app=cluster-test --sort-by=.metadata.creationTimestamp
kubectl -n pfa logs -l app=cluster-test --prefix --tail=500 | grep -E 'WARN|SLOW|FAIL|RETRY|requests='
```

[Kustomize](Kustomization) packages the Python code. After changing route fixtures, review [render.sh](render.sh) and check both [application renders](../README.md).
