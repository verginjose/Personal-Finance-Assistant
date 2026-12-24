[Understand Varavu](../README.md) / [07 · Observability](README.md) / [Previous · Retention, privacy and cost](retention-privacy-and-cost.md) / [Next · End-to-end flows](../08-flows/README.md)

# How do you walk through the 13 most common Varavu incidents?

Use these 13 read-only investigation drills whenever a symptom appears in production or during synthetic testing. Every lab separates **what to check first**, **illustrative expected evidence** (live cluster outputs were not run for this guide), **alternate explanations**, and **safe verification**—without exposing secrets or triggering external alert tests.

```mermaid
flowchart TD
  Sym["1. Observe symptom & UTC window"] --> Layer{"Which signal layer?"}
  Layer -->|"HTTP 4xx/5xx or proxy"| Net["Labs 1-4: Auth, 429, 502-504, Cloudflare"]
  Layer -->|"Stale UI, sync or DB"| Data["Labs 5-8: SSE, balance, replica lag, OCR"]
  Layer -->|"Crash, rollout or disk"| Infra["Labs 9-12: OOM, missing logs, rollout, disk"]
  Layer -->|"Red graph, no page"| Alert["Lab 13: Silent alert"]
  Net --> Verify["Verify with synthetic action & read-only query"]
  Data --> Verify
  Infra --> Verify
  Alert --> Verify
```

Start every lab by recording a tight **UTC window** (for example, `12:00Z–12:15Z`), reproducing with a **synthetic test account** where applicable, and redacting tokens, stream tickets, emails, and financial details before sharing any output.

---

## Lab 1 · Unexpected `401` or `403` responses

- **Symptom**: Authenticated API requests fail with `401 Unauthorized` or `403 Forbidden` (including `RBAC: access denied`).
- **First query** (Grafana Explore → `Prometheus`):
  ```promql
  sum by (destination_workload, response_code) (
    increase(istio_requests_total{job="istio-proxy",reporter="destination",destination_workload_namespace="pfa",response_code=~"401|403"}[5m])
  ) > 0
  ```
- **Expected evidence** *(illustrative)*:
  - `401`: `auth-service` (`http_server_requests_seconds_count{job="auth-service",status="401"}`) rises alongside `edge-router` `401`; VictoriaLogs shows `service:="auth-service" "uri=/internal/verify" "status=401"` (logged at `INFO`).
  - `403` from Istio mesh policy: destination `istio_requests_total{response_code="403"}` rises while the target Rust service's `http_server_requests_seconds_count` does **not** increment.
- **Alternate explanations**: Expired/revoked JWT or Redis session, missing SSE `?ticket=` query parameter, wrong `X-Internal-Token` between `ocr-service` and `command-service`, user removed from a group (app-level `403` from Command/Query), or mismatched ServiceAccount in [`k8s/apps/mesh-policies.yaml`](../../../k8s/apps/mesh-policies.yaml).
- **Next check**:
  ```text
  # VictoriaLogs
  _time:15m service:in("frontend","auth-service","command-service","query-service") (" 401 " OR " 403 " OR "status=401" OR "status=403" OR "wrong token")
  ```
  ```sh
  kubectl -n pfa get authorizationpolicies,peerauthentications
  ```
- **Mitigation**: For app `401`, re-authenticate the synthetic account and verify Redis session storage is healthy; for mesh `403`, match the caller Deployment's `serviceAccountName` against [`k8s/apps/mesh-accounts.yaml`](../../../k8s/apps/mesh-accounts.yaml) and [`k8s/apps/mesh-policies.yaml`](../../../k8s/apps/mesh-policies.yaml) and reconcile via GitOps.
- **Verification**: Repeat one synthetic read/write and confirm `200`/`201` in `frontend` logs with zero new `401`/`403` increments in `istio_requests_total`.

---

## Lab 2 · `429 Too Many Requests` (rate limit or home-safe thermal cap)

- **Symptom**: Clients receive `429` (or `503` with `Retry-After` on analytics/OCR under `home-safe`).
- **First query** (Grafana Explore → `Prometheus`):
  ```promql
  sum by (uri, status) (
    increase(http_server_requests_seconds_count{job="auth-service",status=~"429|503"}[5m])
  ) > 0
  ```
- **Expected evidence** *(illustrative)*: `auth-service` records `uri="/internal/verify", status="429"` spikes, and VictoriaLogs shows `service:="auth-service" "uri=/internal/verify" "status=429"` at `INFO`.
- **Alternate explanations**: Credential brute-force or tight login/register bucket (`5/min` in `home-safe`, `5 rps` burst `20` normally), analytics bucket (`10 rps`), read (`50 rps`) / write (`20 rps`), `PFA_HOME_SAFE=true` thermal guard throttling (`warm`/`recovery` = `25 rps`, `hot` or expired 12s Redis key = `10 rps`), or shared NAT/proxy IP hitting per-IP limits.
- **Next check**: Check whether `PFA_HOME_SAFE` is active, inspect the thermal guard unit on Fedora, and check `frontend` logs to see which path is being hammered:
  ```sh
  journalctl -u varavu-thermal-guard.service --since "15m ago" --utc -n 30 --no-pager
  ```
  ```text
  # VictoriaLogs
  _time:15m service:="frontend" (" 429 " OR "/api/auth/")
  ```
- **Mitigation**: Cool down the host or fix a stopped `varavu-thermal-guard.service` if `home-safe` degraded to `10 rps`; back off runaway client retry loops; avoid disabling rate limits in production.
- **Verification**: Confirm `http_server_requests_seconds_count{job="auth-service",status="429"}` returns to `0` over 5 minutes and synthetic requests succeed with `200`.

---

## Lab 3 · `502`, `503`, or `504` gateway/upstream errors

- **Symptom**: Users or synthetic probes see `502 Bad Gateway`, `503 Service Unavailable`, or `504 Gateway Timeout`.
- **First query** (Grafana Explore → `Prometheus`):
  ```promql
  sum by (source_workload, destination_workload, response_code, response_flags) (
    increase(istio_requests_total{job="istio-proxy",reporter="source",source_workload_namespace="pfa",response_code=~"5.."}[5m])
  ) > 0
  ```
- **Expected evidence** *(illustrative)*:
  - `UC` on `PassthroughCluster` → forwarded `Host` header missing from [`k8s/apps/mesh-routes.yaml`](../../../k8s/apps/mesh-routes.yaml).
  - `UF` → connection refused, dead backend, or silent Kubernetes NetworkPolicy drop.
  - `UH` → zero ready endpoints behind Service.
  - `UT` → upstream response exceeded timeout (`edge-router` `responseHeaderTimeout` 15s/45s/120s).
- **Alternate explanations**: Traefik circuit breaker opened (`NetworkErrorRatio() > 0.9` auth or `> 0.95` command/query → `503`), `ALERT_TEST_5XX_USERS` left set on `auth-service-config`, `ocr-service` GPU rollout gap, or Cloudflare Tunnel disconnected (edge `530`/`502`).
- **Next check**:
  ```text
  # VictoriaLogs
  _time:15m service:in("frontend","edge-router","auth-service","command-service","query-service") (" 502 " OR " 503 " OR " 504 " OR "status=5" OR "intentional 5xx")
  ```
  ```sh
  kubectl -n pfa get pods,endpoints
  kubectl -n pfa get configmap auth-service-config -o yaml | grep ALERT_TEST || true
  ```
- **Mitigation**: Restore missing/crashing pods or add the missing Host alias to [`mesh-routes.yaml`](../../../k8s/apps/mesh-routes.yaml); remove `ALERT_TEST_5XX_USERS` if left behind; resolve slow downstream DB queries causing `504`.
- **Verification**: Run read-only public health probe (`curl -sS -o /dev/null -w '%{http_code}\n' https://verginjose.cloud/api/query/health`) and verify `istio_requests_total{response_code=~"5.."}` stops increasing.

---

## Lab 4 · Cloudflare context cancellation warnings

- **Symptom**: `cloudflared` logs lines like `ERR Request failed error="Incoming request ended abruptly: context canceled"` or `stream ... canceled by remote with error code 0`.
- **First query** (Grafana Explore → `VictoriaLogs`):
  ```text
  _time:30m service:="cloudflared" level:in("WARN","ERROR") | stats by (level) count()
  ```
- **Expected evidence** *(illustrative)*: Matching client-cancellation lines appear at `level="WARN"` (downgraded by [`k8s/system/vector.yaml`](../../../k8s/system/vector.yaml) so they do **not** increment `pfa_log_errors_total`), while genuine origin/DNS/tunnel errors remain `level="ERROR"`.
- **Alternate explanations**: Mobile browser sleeping/backgrounding an SSE stream, user closing a tab mid-load, or a real upstream timeout causing users to hit reload before `frontend` answers.
- **Next check**: Cross-check `frontend` status codes and `edge-router` p99 latency in the exact same UTC window:
  ```text
  _time:30m service:="cloudflared" level:="ERROR"
  ```
  ```promql
  histogram_quantile(0.99, sum by (le) (rate(traefik_service_request_duration_seconds_bucket{job="edge-router",service!="notifications@file"}[5m]))) * 1000
  ```
- **Mitigation**: If only `WARN` client cancellations appear and `frontend`/`edge-router` latency is normal, no action is needed (expected SSE/mobile lifecycle). If `level="ERROR"` rises or `edge-router` p99 spikes, follow Lab 3 (`502`/`503`/`504`).
- **Verification**: Confirm `laptop_website_up{job="laptop"} == 1` across all four probed routes and `pfa_log_errors_total{service="cloudflared"}` stays flat.

---

## Lab 5 · Missed SSE event (live update never reaches second screen)

- **Symptom**: Device B edits shared expense Dinner from ₹500 to ₹700, but Device A still displays ₹500 without reloading.
- **First query** (Grafana Explore → `VictoriaLogs`):
  ```text
  _time:15m service:in("command-service","redis","frontend") ("pubsub" OR "notifications" OR "outbox" OR "failed to persist")
  ```
- **Expected evidence** *(illustrative)*: Either `command-service` logs `"redis live pubsub stream ended"` / `"redis live publish failed"`, or Prometheus shows `sse_queue_drops_total` / `sse_pubsub_reconnects_total` incrementing, or `outbox_oldest_eligible_age_seconds` climbing.
- **Alternate explanations**: Device B's write returned `409` or never committed; Device A lost its `/api/command/notifications/stream` connection (check browser DevTools Network tab); Device A received a silent change event (remember: self-notifications are intentionally omitted, and silent changes refresh state without a toast); or replica lag served ₹500 after reconnect (Lab 7).
- **Next check**:
  ```promql
  sum by (pod) (sse_active_streams{job="command-service"})
  sum by (pod) (increase(sse_queue_drops_total{job="command-service"}[15m]))
  max(outbox_oldest_eligible_age_seconds{job="command-service"})
  ```
  Verify the committed business row and outbox/change tables on `postgres-primary` (read-only SQL):
  ```sql
  SELECT id, status, attempt, last_error, created_at, processed_at
  FROM finance.outbox_events ORDER BY id DESC LIMIT 10;
  ```
- **Mitigation**: Restore Redis connectivity or stalled Command outbox/Pub/Sub listener (rollout restart only after capturing logs); fix client reconnect/cursor handling if server metrics are clean.
- **Verification**: Repeat the synthetic edit and deletion across two sessions without reloading (see [Live-sync validation](../08-flows/live-sync-validation.md)) and confirm immediate UI convergence.

---

## Lab 6 · Stale balance after a confirmed write

- **Symptom**: A transaction or group edit returns `200`/`201`, but the dashboard or group balance continues showing the old total.
- **First query** (Grafana Explore → `Prometheus`):
  ```promql
  sum by (outcome) (increase(pfa_query_replica_wait_seconds_count{job="query-service"}[15m]))
  ```
- **Expected evidence** *(illustrative)*: High `watermark_unavailable` or `timeout` counts indicate Redis watermark failures or replica lag; normal `caught_up` with stale UI points to Redis cache invalidation failure or client-side offline cache staleness.
- **Alternate explanations**: `command-service` failed to publish Redis cache invalidation (`"could not publish cache invalidation"` or `"could not read primary WAL position"`), `query-service` served a stale cached response, browser/Android displayed an un-replayed offline ledger snapshot, or `postgres-replica` lagged beyond the 30 ms guard window (Lab 7).
- **Next check**:
  ```text
  # VictoriaLogs
  _time:30m service:in("command-service","query-service") ("WAL position" OR "cache invalidation" OR "replica watermark" OR "query failed")
  ```
  Compare the authoritative row on `postgres-primary` vs `postgres-replica` (read-only `SELECT` on a synthetic test entry).
- **Mitigation**: Fix Redis connectivity if cache invalidation or WAL watermarks are failing; resolve replica lag (Lab 7) if replica rows trail primary; inspect DevTools/IndexedDB or Android SQLCipher sync queue if API responses already show the updated balance.
- **Verification**: Execute one synthetic write followed immediately by a read and confirm the new balance matches `postgres-primary` on the first fetch.

---

## Lab 7 · PostgreSQL replica lag

- **Symptom**: `Postgres replication lag high` or `Postgres replica disconnected` fires, or reads frequently fall back to primary (`pfa_query_replica_wait_seconds{outcome="timeout"}`).
- **First query** (Grafana Explore → `Postgres` datasource on primary):
  ```sql
  SELECT application_name, state, sync_state,
         pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn) AS replay_lag_bytes,
         extract(epoch FROM replay_lag) AS replay_lag_seconds
  FROM pg_stat_replication;
  ```
- **Expected evidence** *(illustrative)*: Either zero rows (`replica disconnected`), or `state='streaming'` with `replay_lag_seconds > 5` and large `replay_lag_bytes`.
- **Alternate explanations**: Heavy write burst on primary saturating NVMe I/O, long-running read query on `postgres-replica` holding back WAL replay (hot-standby conflict), `postgres-replica-0` restarting or re-running `basebackup`, or expired/mismatched `postgres-tls` / `postgres-replica-secrets`.
- **Next check**:
  ```text
  # VictoriaLogs
  _time:30m service:in("postgres-primary","postgres-replica") ("replication" OR "recovery" OR "conflict" OR "FATAL" OR "ERROR")
  ```
  ```sh
  kubectl -n pfa describe pod postgres-replica-0
  ```
- **Mitigation**: Wait out transient write bursts if lag is shrinking; terminate runaway read queries on replica if hot-standby replay is blocked; repair TLS/secret mismatch or network policy if the replication stream dropped.
- **Verification**: Re-run the `pg_stat_replication` SQL query and confirm `state='streaming'`, `replay_lag_bytes` near `0`, and `pfa_query_replica_wait_seconds{outcome="timeout"}` stops rising.

---

## Lab 8 · OCR backlog or parked receipts

- **Symptom**: Uploaded receipts stay pending, new uploads fail with rejection, or `RabbitMQ backlog growing` alerts.
- **First query** (Grafana Explore → `Prometheus` + read-only `rabbitmqctl`):
  ```promql
  rabbitmq_queue_messages_ready{job="rabbitmq"}
  sum by (mode, outcome) (increase(ocr_job_duration_seconds_count{job="ocr-service"}[30m]))
  ```
  ```sh
  kubectl -n pfa exec rabbitmq-0 -c rabbitmq -- \
    rabbitmqctl list_queues name messages_ready messages_unacknowledged consumers
  ```
- **Expected evidence** *(illustrative)*: `ocr-jobs` sitting at `messages_ready=3` (its `max-length: 3` cap in [`rabbitmq.yaml`](../../../k8s/infrastructure/rabbitmq.yaml), triggering publisher NACKs on further uploads), `consumers=0` (`ocr-service` down or not ready), or growing `ocr-jobs-dead` (max 32).
- **Alternate explanations**: `PFA_HOME_SAFE=true` thermal admission holding `ocr-service` paused on `/internal/ocr-admission` (holds 1 unacked message silently), single GPU worker restarting during a Rollout (`maxSurge: 0, maxUnavailable: 1`), `command-service` rejecting `/internal/ocr-complete` callbacks (`401`/`5xx` → parked after 4 retries), or RabbitMQ memory/disk alarm blocking publishes.
- **Next check**:
  ```text
  # VictoriaLogs
  _time:1h service:in("ocr-service","rabbitmq","command-service") ("Parked OCR job" OR "OCR callback" OR "Bill parsing failed" OR "alarm" OR "RabbitMQ consumer failed")
  ```
  ```sh
  kubectl -n pfa describe pod -l app=ocr-service
  ```
- **Mitigation**: Restore `ocr-service` GPU pod or RabbitMQ connectivity; resolve `INTERNAL_API_TOKEN` or Command errors causing callback failures; let host cool down if thermal admission paused processing; inspect and replay parked messages from `ocr-jobs-dead` per [`docs/ocr-rabbitmq-recovery.md`](../../ocr-rabbitmq-recovery.md).
- **Verification**: Confirm `ocr-jobs` shows `consumers=1`, `messages_ready=0`, and a synthetic receipt upload completes with `outcome="success"` in `ocr_job_duration_seconds_count`.

---

## Lab 9 · Pod OOM kill (`OOMKilled`)

- **Symptom**: `Repeated container restarts in pod` or `Pod memory usage high` fires, and a workload drops connections or restarts abruptly.
- **First query** (read-only `kubectl` + `Prometheus`):
  ```sh
  kubectl -n pfa get pods -o custom-columns='POD:.metadata.name,RESTARTS:.status.containerStatuses[*].restartCount,REASON:.status.containerStatuses[*].lastState.terminated.reason,EXIT:.status.containerStatuses[*].lastState.terminated.exitCode'
  ```
  ```promql
  100 * sum by (namespace, pod) (container_memory_working_set_bytes{namespace=~"pfa|pfa-system",container!="",container!="POD"})
  / sum by (namespace, pod) (container_spec_memory_limit_bytes{namespace=~"pfa|pfa-system",container!="",container!="POD"} > 0)
  ```
- **Expected evidence** *(illustrative)*: `REASON=OOMKilled`, `EXIT=137` (for example, `cloudflared` spiking during route refresh or `redis` hitting its 256 MiB limit with `maxmemory=0`), plus a matching kernel cgroup OOM line in `journalctl -k`.
- **Alternate explanations**: Host-wide RAM exhaustion (`Laptop memory usage high`) killing pods below their container limit, liveness probe timeout (`EXIT=143` SIGTERM, not `137`), or `ocr-service` GPU/CPU memory spike on a large PDF.
- **Next check**:
  ```sh
  journalctl -k --since "1 hour ago" --utc --no-pager | grep -iE 'oom|killed process'
  kubectl -n pfa logs "$POD" -c "$CONTAINER" --previous --tail=60
  ```
- **Mitigation**: Identify the leaking or unbounded allocation (e.g., Redis keys without TTL, large CSV export, or tight Go `GOMEMLIMIT`); adjust memory limits or cache bounds in Git manifests and verify via `kubectl kustomize`.
- **Verification**: Observe container working-set memory staying comfortably below 85% of its limit on the **Pods** dashboard with zero new restarts over 30 minutes.

---

## Lab 10 · Missing logs in Grafana / VictoriaLogs

- **Symptom**: **Logs — Investigation** shows zero lines for a service, a specific CronJob, or the entire cluster.
- **First query** (Grafana Explore → `VictoriaLogs` + read-only `kubectl`):
  ```text
  _time:15m | stats by (service) count()
  ```
  ```sh
  kubectl -n pfa-system logs ds/vector --since=15m --tail=50
  kubectl -n pfa logs statefulset/victorialogs --since=15m --tail=50
  ```
- **Expected evidence** *(illustrative)*:
  - One service missing: pod lacks `app.kubernetes.io/part-of=personal-finance-assistant` (known for `kube-system`, `istio-system`, `argocd`, `argo-rollouts`, `registry-gc`, `buildkit-prune`), or it is `vector` itself (`exclude_self`), or the line matched `filter_noise`.
  - All services missing: Vector logs HTTP connection/timeout errors to `victorialogs.pfa.svc.cluster.local:9428`, or `victorialogs` PVC (2 GiB) is full, or `PFA_LOG_START_TIME` in `pfa-log-reset-checkpoint` is set in the future.
- **Alternate explanations**: Up to **30-second batching delay** (`timeout_secs: 30` in [`k8s/system/vector.yaml`](../../../k8s/system/vector.yaml)), wrong UTC time picker in Grafana, or looking for a Rust `fields.*` attribute that Vector's `del(.fields)` removed.
- **Next check**:
  ```sh
  kubectl -n pfa get pod "$POD" --show-labels
  kubectl -n pfa-system get configmap pfa-log-reset-checkpoint --ignore-not-found -o yaml
  kubectl -n pfa exec statefulset/victorialogs -- df -h /victoria-logs-data
  ```
- **Mitigation**: Use `kubectl logs` for intentionally unlabeled namespaces; clear/fix a broken `victorialogs` pod, NetworkPolicy, or full PVC; wait 35 seconds after a synthetic log line before declaring ingestion broken.
- **Verification**: Trigger one synthetic API request (non-health path), wait 35 seconds, and confirm the matching line appears in VictoriaLogs with the expected `service` and `pod` labels.

---

## Lab 11 · Failed or stalled Argo Rollout

- **Symptom**: A new image commit merged to `master`, but the Rollout stays `Degraded`, `Paused`, or `Aborted` (and traffic stays on the old revision).
- **First query** (read-only `kubectl`):
  ```sh
  kubectl -n pfa get rollouts.argoproj.io
  kubectl -n pfa get analysisruns --sort-by=.metadata.creationTimestamp | tail -10
  kubectl -n pfa describe analysisrun <latest-run-name>
  ```
- **Expected evidence** *(illustrative)*:
  - `rust-canary-health` aborted because 3 consecutive 15s samples exceeded `2%` HTTP 5xx or `500 ms` p95 on destination Envoy metrics for `revision=<new-hash>`.
  - Or `Inconclusive` (paused) because `< 10` requests reached the canary or the `canary-traffic` Job failed.
  - Or `frontend-preview` failed its `/manifest.webmanifest` or `/service-worker.js` check.
- **Alternate explanations**: `pfa-apps` Argo CD sync error, `ImagePullBackOff` from `127.0.0.1:30500`, missing `istio-proxy` 5s canary scrape target (`Ready workload missing Envoy target`), or Prometheus unreachable from `argo-rollouts`.
- **Next check**:
  ```text
  # VictoriaLogs (canary traffic Job & new revision pod)
  _time:30m service:="cluster-test" level:in("WARN","ERROR")
  ```
  ```sh
  kubectl -n argo-rollouts logs deploy/argo-rollouts --since=30m --tail=60
  kubectl -n argocd get app pfa-apps -o wide
  ```
- **Mitigation**: Abort the bad canary (`kubectl argo rollouts abort <service> -n pfa` if stuck paused) and revert the bad image digest in Git so Argo CD restores the known-good revision cleanly.
- **Verification**: Confirm `kubectl -n pfa get rollouts.argoproj.io` reports `Healthy`, `forwarded-hosts` weight is `100` stable / `0` canary, and `up{job=~"auth-service|command-service|query-service"}` shows all expected replicas up.

---

## Lab 12 · Disk pressure on the laptop or PVCs

- **Symptom**: `Laptop disk space low` (>85%) fires, RabbitMQ triggers `disk_free_limit.absolute = 2GB`, or pods get evicted with `DiskPressure`.
- **First query** (Grafana Explore → `Prometheus` + read-only host checks):
  ```promql
  100 * (1 - laptop_fs_available_bytes{job="laptop"} / laptop_fs_size_bytes{job="laptop"})
  ```
  ```sh
  df -h / /home /var/lib/rancher/k3s
  ```
  *(Note: `/`, `/home`, and `/var/lib/rancher/k3s` may share one Btrfs filesystem—do not add their sizes together.)*
- **Expected evidence** *(illustrative)*: Root filesystem >85% full; inspecting largest consumers points to `~/pfa-backups` (never auto-pruned), `buildkit-cache` PVC (40 GiB request, no hard `local-path` quota, `buildkit-prune` suspended), `registry-data` (50 GiB), `/var/log/journal`, or containerd image store.
- **Alternate explanations**: One specific PVC hit its logical budget (`victorialogs` 2 GiB, `prometheus` 2 GiB, `postgres-primary` 5 GiB) while the host filesystem still has free space, or a runaway log storm filled `/var/log/pods`.
- **Next check**:
  ```sh
  journalctl --disk-usage
  du -sh ~/pfa-backups 2>/dev/null || true
  kubectl -n pfa get jobs | grep -E 'registry-gc|buildkit-prune'
  kubectl describe node | grep -A 6 Conditions:
  ```
- **Mitigation**: Move/archive old SQL dumps off the laptop from `~/pfa-backups` (always keeping recent verified dumps); trigger/verify `registry-gc` or BuildKit pruning when no CI build is running; vacuum oversized host journal if needed (`journalctl --vacuum-size=...` only when authorized).
- **Verification**: Confirm `laptop_fs_available_bytes / laptop_fs_size_bytes` climbs above 15% free, node `DiskPressure` is `False`, and RabbitMQ clears any disk alarm.

---

## Lab 13 · Silent alert (red graph, zero notification)

- **Symptom**: A Grafana dashboard panel clearly breaches a threshold, yet no notification arrived at the contact point.
- **First query** (Grafana Explore → `Prometheus` + `VictoriaLogs`):
  ```promql
  grafana_alerting_alerts{job="grafana"}
  ```
  ```text
  _time:1h service:="grafana" ("alert" OR "notif" OR "webhook" OR "telegram" OR level:in("WARN","ERROR"))
  ```
- **Expected evidence** *(illustrative)*:
  - `grafana_alerting_alerts{state="pending"}` > 0 → rule has not yet satisfied its `for` pending window (`1m`–`15m` in [`rules.yml`](../../../observability/grafana/provisioning/alerting/rules.yml)).
  - `grafana_alerting_alerts{state="alerting"}` == 0 → threshold condition did not match the panel's query, data was missing on a rule with `noDataState: OK`, or the rule is paused.
  - `grafana_alerting_alerts{state="alerting"}` > 0 with Grafana `WARN`/`ERROR` delivery logs → contact point token, DNS, or HTTPS egress failure.
- **Alternate explanations**: An active silence or mute timing suppressed routing; the UI-managed default notification policy points to the wrong receiver (contact points are intentionally absent from git); or `GF_UNIFIED_ALERTING_STATE_HISTORY_ENABLED=false` ([`grafana.yaml`](../../../k8s/infrastructure/grafana.yaml)) made the state history tab look empty even though the rule *did* fire transiently.
- **Next check**: Open Grafana Alerting UI (read-only—do **not** send an external test alert unless authorized) and verify rule state, evaluation error text, active silences, and contact point health. Also verify Grafana's NetworkPolicy allows `TCP 443` egress ([`k8s/apps/network-policies.yaml`](../../../k8s/apps/network-policies.yaml)) and CoreDNS is healthy (`up{job="coredns"} == 1`).
- **Mitigation**: Unpause or un-silence the rule if unintentional; fix a broken UI-managed contact point or egress/DNS outage; sync any drifted rule ConfigMap (`k8s/config/infra/grafana-alerting.yaml`) from [`observability/grafana/provisioning/alerting/rules.yml`](../../../observability/grafana/provisioning/alerting/rules.yml).
- **Verification**: Confirm `up{job="grafana"} == 1`, zero rule evaluation errors in Grafana Alerting UI, and clean Grafana logs (`service:="grafana" level:="ERROR"` empty over 15 minutes).

---

## Summary

Every Varavu incident narrows down quickly when you pair the right signal with the right layer: Envoy `response_flags` for mesh/gateway faults, VictoriaLogs + `kubectl logs` for app/worker errors, PostgreSQL `pg_stat_*` and business tables for data truth, `journalctl` for host/kernel faults, and `grafana_alerting_alerts` for alert pipeline health. Continue to [End-to-end flows](../08-flows/README.md) to trace complete user journeys across the stack.
