# Grafana Cloud metrics, dashboards and alerts (opt-in)

This migration is intentionally not deployed by a normal merge. It starts a
single Alloy collector on the existing K3s cluster, sends *new* metrics
to Grafana Cloud and imports the repository's dashboards and alert rules.
No historical Prometheus data is transferred. Metrics buffering uses RAM
rather than a PVC. Keep the cloud stack on the desired Free plan and check
actual usage before cutting over: application and Envoy label cardinality,
scrape frequency and series churn affect usage. There is no hard bill cap in
this manifest. If usage is too high, stop the Alloy app and trim unused
metrics only after checking dashboard/alert queries.

## 1. Credentials and collector

In Grafana Cloud, choose **Connect Prometheus metrics → existing instance →
send metrics → Alloy**. Create a stack-scoped access policy token with
`metrics:write` only. Copy the remote-write URL and numeric metrics instance ID.
On the laptop from the updated repo root:

```sh
# Fedora: install python3-pyyaml if PyYAML is missing.
python3 observability/grafana/cloud/credentials.py
kubectl -n argocd get app pfa-infra pfa-apps pfa-system
kubectl kustomize k8s/optional/grafana-cloud >/dev/null
kubectl apply --dry-run=server -k k8s/optional/grafana-cloud
kubectl apply -f argocd/optional/grafana-cloud.yaml
kubectl -n pfa rollout status deploy/alloy --timeout=180s
kubectl -n pfa logs deploy/alloy -c alloy --tail=100
```

Ensure the existing pfa-infra, pfa-apps and pfa-system applications are
Synced/Healthy first (updated ingress rules are required). The opt-in
pfa-grafana-cloud app is independently managed by Argo CD and does not change
the normal app-of-apps. There is no public Alloy Service. It reuses
the existing Prometheus service account, Istio mTLS certificates,
K3s discovery, workload-state sidecar and laptop/Vector exporters.
The PostgreSQL exporter uses the existing read-only monitoring role and TLS
`verify-full` inside the cluster. Only three numerical replication/connection
statistics are exported, not transaction rows or SQL text.
Raw logs and traces are **not** uploaded; Vector still exports error counts.

The access token belongs only in the Kubernetes Secret (or use your normal
SealedSecret procedure). Do not paste it in a PR/chat or use
`kubectl get secret -o yaml` in screenshots. Rotate using the same credentials
script, then restart Alloy if the reloader did not do so. Recreate the Secret
after a cluster restore. An expired token stops uploads. A RAM-only WAL is
bounded by its volume size; a pod deletion or long WAN outage can lose queued
samples. No local history is promised.

Allow several scrapes, and open Grafana Cloud Explore with the built-in
Prometheus source. Verify all core targets, TLS, and query results:

```promql
count by(job) (up)
up{job="alloy"}
up{job="laptop"}
up{job="workload-state"}
up{job="kubelet-cadvisor"}
pg_up{job="postgres-health"}
pfa_postgres_connections_percent{job="postgres-health"}
pfa_postgres_streaming_replicas{job="postgres-health"}
pfa_postgres_replay_lag_seconds{job="postgres-health"}
prometheus_remote_storage_samples_pending{job="alloy"}
count({__name__=~".+"})
```

The last query estimates currently queryable series, **not** the billing
measurement. Check actual active/billable series and plan limits in the
Cloud usage page. Each target used by existing alerts must be present;
readiness alone does not prove remote-write delivery. Inspect the Alloy UI
locally with `kubectl -n pfa port-forward deploy/alloy 12345:12345` (bind to
localhost) and compare the original dashboard queries. Scrape and WAL
resource requests are starting estimates, not measured savings.

## 2. Import dashboards and alert rules

Find the built-in **Prometheus** data source UID (Connections → Data sources
→ open it; UID is in the URL). Create a separate, temporary **Grafana
service account token** in the Cloud stack with permissions to read the data
source, and edit dashboards, folders and alert rules. This is not the metrics
write token. Keep it on the laptop only.

```sh
python3 observability/grafana/cloud/import_cloud.py --metrics-uid YOUR_UID
export GRAFANA_CLOUD_URL=https://YOUR_STACK.grafana.net
read -rsp 'Grafana service account token: ' GRAFANA_CLOUD_ADMIN_TOKEN; echo
export GRAFANA_CLOUD_ADMIN_TOKEN
python3 observability/grafana/cloud/import_cloud.py --metrics-uid YOUR_UID --apply
```

The importer uses the Grafana dashboard and legacy alerting provisioning HTTP
APIs (still supported) and starts all rules **paused**. It preserves dashboard
and rule UIDs, titles, evaluation intervals, thresholds, severity and existing
rule conditions. The folder is Varavu Production. It maps SQL-based health
panels and three PostgreSQL alerts to the local SQL exporter metrics, replaces
local Grafana availability checks with Alloy and adds a cloud heartbeat
alert. The alert state lists are native to Cloud; the local firing-count
metric is replaced with a link to the Cloud alert list.

The five dashboards are imported. Since raw logs are not sent, log panels
and the Logs Explorer display a clear unavailable notice; application
error-rate alerts still work. If a privately connected VictoriaLogs
data source is already configured and working in your cloud stack, add
`--victorialogs-uid YOUR_LOGS_UID` to retain the original LogsQL panels.
Do not expose VictoriaLogs, Redis or PostgreSQL publicly. Cloud dashboard
links to the unprovisioned Postgres/Redis debug dashboards are removed.

Test the graphs, recent query windows, alert rule previews and contact point
delivery. Recreate Telegram/email/PagerDuty contact points and the notification
policy in Cloud manually (secrets are intentionally not in Git). Set any
scheduled downtime mute timings if you stop K3s nightly. Confirm a notification
reaches you, then unpause Cloud alerts:

```sh
python3 observability/grafana/cloud/import_cloud.py --metrics-uid YOUR_UID --apply --activate-alerts
unset GRAFANA_CLOUD_ADMIN_TOKEN
```

Use the same optional logs UID on both imports. A rerun updates the
repository's dashboards/rules; it will refuse existing unrelated folder or rule
UIDs and unexpected rules in the groups. Do not rerun without
`--activate-alerts` after cutover unless intentionally pausing them. Changes
are not atomic across the cloud API; inspect the results and rerun if a request
fails. Revoke the temporary service account token when done. Remove duplicate
local notifications only after Cloud notifications are confirmed.

## 3. Cut over local storage (active on K3s)

Once Cloud has working dashboards/alerts and usage fits the Free plan, cut
over using the two Kustomize patch overlays (no `RepeatedResourceWarning` in
Argo CD because Kustomize merges the patches before handing manifests to Argo):

- `argocd/apps/10-infra.yaml` points at `k8s/optional/grafana-cloud-cutover`
  (patches `k8s/infrastructure`: scales `Deployment/grafana` and
  `StatefulSet/victorialogs` to `0`, and switches `Deployment/prometheus` to
  a **RAM-backed, 2h / 128 MB** local canary query engine strictly for Argo
  Rollouts and optional Kiali). The canary uses 16 MiB chunk segments so
  compaction can preallocate a segment on the 256 MiB tmpfs. The default
  512 MiB allocation exceeds the mount capacity even when empty.
- `argocd/apps/25-system.yaml` points at `k8s/optional/grafana-cloud-logs-cutover`
  (patches `k8s/system`: switches `DaemonSet/vector` to RAM-only checkpoints,
  ships redacted logs to Grafana Cloud Loki, and retains `pfa_log_errors_total`
  on `:9090` for Alloy in a single pod).

All existing PVCs (`prometheus-data`, `grafana-data`, `data-victorialogs-0`),
Services, RBAC, exporters and databases stay unchanged and unmounted for
instant rollback, with **zero observability PVC disk writes**.

Measured steady-state memory on K3s (`kubectl top pods`, 2026-12-26):
- **Before (local stack):** `grafana` 355 MiB + `prometheus` 212 MiB +
  `victorialogs` 62 MiB + `vector` 56 MiB = **685 MiB**
- **After (Cloud cutover):** `alloy` 230 MiB + canary `prometheus` 77 MiB +
  `vector` 62 MiB = **369 MiB** (**-316 MiB / ~46% RAM saved**, zero
  observability disk writes).

```sh
kubectl kustomize k8s/optional/grafana-cloud-cutover >/dev/null
kubectl kustomize k8s/optional/grafana-cloud-logs-cutover >/dev/null
kubectl apply --dry-run=server -k k8s/optional/grafana-cloud-cutover
kubectl apply --dry-run=server -k k8s/optional/grafana-cloud-logs-cutover
kubectl -n pfa rollout status deploy/prometheus --timeout=180s
kubectl -n pfa exec deploy/prometheus -c prometheus -- promtool query instant http://localhost:9090 'count(up{job="istio-proxy"})'
kubectl -n pfa get pods -l 'app in (grafana,victorialogs,prometheus,alloy)'
kubectl -n pfa-system get pods -l app=vector
kubectl -n pfa top pods -l 'app in (prometheus,alloy)'
```

Do not cut over during an active rollout. Wait for several scrapes and
verify the next canary analysis. Existing volumes are kept unmounted for
rollback; they occupy disk space but get no new writes. Remove the old
`grafana.verginjose.cloud` Cloudflare public hostname after cutover and use
the Cloud stack URL instead. Avoid standalone `k8s/apply-observability.sh`
or other manual commands that restore base local monitoring while the cutover
overlays are active.

**Notification routing tip (during 14-day Cloud trial):** leave the Default
notification policy routed to `empty` so Grafana Cloud's auto-provisioned
trial `knowledge-graph` (`Asserts*`) rules never page you, and attach nested
policies matching `category =~ availability|http-5xx|http-4xx|logs|latency|pods|laptop`
for Telegram (with *Continue matching* ON) and PagerDuty (`severity = critical`).

**Rollback:** point `argocd/apps/10-infra.yaml` back to `k8s/infrastructure`
and `argocd/apps/25-system.yaml` back to `k8s/system`, then sync `pfa-root` /
`pfa-infra` / `pfa-system` to remount the retained PVCs. Once local dashboards
and alerts are confirmed, pause Cloud rules (`import_cloud.py --apply --pause-alerts`),
then delete `argocd/optional/grafana-cloud.yaml` and the Cloud Secrets.

## Free-tier budget, filtering and outage coverage

Grafana Cloud Free allowances (verify post-trial limits in the Cloud Portal
before cutover): 10,000 billable series, 50 GB/month logs, 14-day retention
and 3 active users. Billable series are computed as
`max(active_series, total_dpm / included_dpm)` (1 DPM/series baseline = 60s
resolution). Target at most **80% of each allowance** (<= 8,000 billable
series; <= 8,000 DPM conservative initial engineering ceiling; 4,000–5,000
active series steady state).

`observability/grafana/cloud/render.py` applies Cloud-only filtering while
keeping local `k8s/config/infra/prometheus-config.yaml` and
`k8s/optional/grafana-cloud-cutover/canary-prometheus.yml` unchanged:

- **Source fix (`query-service/rust/observability.rs`):** normalizes
  `/query/goals/{id}` and unknown paths to bounded templates (eliminates the
  unbounded goal-ID label leak).
- **Cloud-only drops:** `istio_request_duration_milliseconds_bucket` and
  `istio_tcp_sent_bytes_total` (stay local for Argo Rollouts canary analysis
  and Kiali), `istio_requests_total{reporter="destination"}` (local canary
  only), `http_server_requests_seconds_sum`, `uri="/actuator/prometheus"`,
  unused `outbox_processing_seconds_*` / `pfa_query_replica_wait_seconds_*`,
  non-idle `node_cpu_seconds_total` modes, `node_scrape_collector_success`,
  `container_network_*`, and `scrape_*` self-metrics.
- **Scrape cadence & labels:** `laptop` stays at **15s** (required for 8
  samples in 2m on `pfa-laptop-nvme-temp`), gateway/mesh/infra critical jobs
  stay at **30s**, local canary keeps **5s / 4s timeout / 270s window**, and
  `auth-service`, `command-service`, `query-service`, `kubelet-cadvisor`, and
  `coredns` scrape at **60s** in Cloud (~5,450 DPM steady state, ~55% of the
  10,000 Free DPM cap with rollout headroom). `prometheus.relabel "postgres"`
  normalizes `integrations/postgres` → `job="postgres-health"`.

If Cloud quota warnings (`pfa-cloud-active-series-high`, `pfa-cloud-dpm-high`,
`pfa-cloud-remote-write-failing`, `pfa-cloud-remote-write-lag`) fire:

1. Disable optional dashboard-only uploads first (e.g., `coredns` or
   `http_server_requests_seconds_bucket` panels) — never silence critical
   alerts to meet a quota.
2. Remember that a WAN outage, expired token, or Cloud rejection prevents
   Alloy from pushing `samples_failed_total` to Cloud. Cloud catches total
   stoppage via `pfa-cloud-collector-missing` (`for: 2m`), and complete host
   failure is independently monitored by `.github/workflows/uptime.yml`
   (every 5 minutes via GitHub Actions).
3. **Residual risk (WAN loss + local thermal/host faults):** Cloud cannot
   evaluate fresh laptop sensor readings while the laptop has no internet.
   Keep local hardware/thermal protection active on the Fedora host, and keep
   local monitoring running (do not apply the cutover overlay) until 24h–7d
   Cloud billing headroom, notification delivery, and fallback behavior are
   verified.

### Check delivery to Cloud

The cutover Vector sends one synthetic heartbeat per minute through the same
Loki sink as the redacted logs. Check `{namespace="pfa-system",service="vector-heartbeat"}`
in Loki and `vector_component_received_events_total{job="vector",component_id="grafana_cloud_loki"}`
in Prometheus after the Vector rollout. The heartbeat checks the sink. The
application volume rule checks the separate Kubernetes log collection path.

With the credentials from the import step, refresh only the collector group:

```sh
python3 observability/grafana/cloud/import_cloud.py --collector-only \
  --metrics-uid YOUR_METRICS_UID --loki-uid YOUR_LOKI_UID --apply --activate-alerts
```

The Loki UID enables the log rules. Missing heartbeat or sink telemetry for
five minutes starts a two-minute pending period. Sink errors and discarded
events use five-minute counters. A new counter already above zero counts
immediately. The drop alert can fire on the next evaluation. For the RAM
buffer, inspect Vector's Loki sink logs and check HTTP 429 responses before
raising ingestion limits.

The two volume warnings compare the last five minutes of Alloy samples sent
and `pfa` logs received with the preceding hour, independently. A rate below
20% of its baseline for ten minutes triggers a warning. Compare traffic and
recent CI runs with the heartbeat before treating a quiet period as an outage.

## Optional: Export logs to Grafana Cloud Loki

Raw logs stay local in VictoriaLogs by default. To also export redacted logs
to Grafana Cloud Loki (Free allowance: **50 GB/month**, 14-day retention;
measured local rate ~5.76 GB/30 days):

1. Create a **separate** stack-scoped access policy token with `logs:write`
   only (do not reuse the metrics token).
2. Create the dedicated `pfa-system/grafana-cloud-logs` Secret and deploy the
   opt-in Argo CD app (VictoriaLogs stays untouched for rollback):

```sh
python3 observability/grafana/cloud/credentials.py --logs
kubectl kustomize k8s/optional/grafana-cloud-logs >/dev/null
kubectl apply --dry-run=server -k k8s/optional/grafana-cloud-logs
kubectl apply -f argocd/optional/grafana-cloud-logs.yaml
kubectl -n pfa-system rollout status ds/vector-cloud-logs --timeout=180s
```

`k8s/optional/grafana-cloud-logs/vector.yaml` is generated from
`k8s/system/vector.yaml` so the exact `parse_logs`, `filter_noise`, and
`mask_pii` redaction pipeline runs before upload, using RAM-only checkpoints
and bounded Loki stream labels (`service`, `level`, `namespace`, `container`).
Re-import dashboards with your Cloud Loki datasource UID to enable LogQL
panels and the Logs Explorer:

```sh
python3 observability/grafana/cloud/import_cloud.py --metrics-uid YOUR_METRICS_UID --loki-uid YOUR_LOKI_UID --apply
```

To disable Cloud log forwarding without affecting local VictoriaLogs, delete
the opt-in app (`kubectl delete -f argocd/optional/grafana-cloud-logs.yaml`)
and the `pfa-system/grafana-cloud-logs` Secret.

## Maintaining the configs

After modifying the base Prometheus scrape config, or the Prometheus/Grafana
workload manifests, run:

```sh
python3 observability/grafana/cloud/render.py
python3 observability/grafana/cloud/render.py --check
python3 observability/grafana/cloud/inventory.py
python3 -m unittest discover -s observability/grafana/tests -p 'test_*.py'
python3 observability/grafana/cloud/test_promql_fixtures.py | \
  kubectl -n pfa exec -i deploy/prometheus -c prometheus -- env TMPDIR=/dev/shm promtool test rules /dev/stdin
```

Keep the generated Alloy config and canary override in sync. Before deploying,
validate the native config with the pinned Alloy image (Podman example;
dummy values are used for config validation only):

```sh
podman run --rm -v "$PWD/k8s/optional/grafana-cloud:/etc/alloy:ro,Z" \
  -e GRAFANA_CLOUD_REMOTE_WRITE_URL=https://prometheus-example.grafana.net/api/prom/push \
  -e GRAFANA_CLOUD_METRICS_USER=1 -e GRAFANA_CLOUD_METRICS_TOKEN=placeholder \
  -e POSTGRES_DS_USER=monitor -e POSTGRES_DS_PASSWORD=placeholder -e POSTGRES_DS_DB=finance \
  grafana/alloy:v1.21.2 validate /etc/alloy/config.alloy
```

References: [Alloy scrape](https://grafana.com/docs/alloy/latest/reference/components/prometheus/prometheus.scrape/),
[remote write](https://grafana.com/docs/alloy/latest/reference/components/prometheus/prometheus.remote_write/),
[alert provisioning](https://grafana.com/docs/grafana/latest/developer-resources/api-reference/http-api/api-legacy/alerting_provisioning/).
