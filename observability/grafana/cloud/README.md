# Grafana Cloud metrics, logs, dashboards, and alerts

Varavu exports K3s metrics and logs to **Grafana Cloud Free** using two
RAM-only local pods so there are **zero observability PVC disk writes** and
**no internet dependency for Argo Rollouts canary gates**:

- **`Deployment/prometheus` (`pfa`):** Unified RAM-only Prometheus (`2h` / `128MB`
  on a `256Mi` `emptyDir: Memory` volume) with `workload-state` and
  `postgres-exporter` sidecars. Serves local PromQL for Argo Rollouts (including
  5s `istio-proxy` canary scrapes) and pushes filtered metrics directly to
  Grafana Cloud via `remote_write`.
- **`DaemonSet/vector` (`pfa-system`):** RAM-only checkpoints (`32Mi` `emptyDir: Memory`),
  runs `parse_logs` + `filter_noise` + `mask_pii`, drops stale logs > 5m old on
  cold start, ships bounded-label streams + a 60s heartbeat to Grafana Cloud Loki,
  and exposes `pfa_log_errors_total` + Loki sink health metrics on `:9090` for
  Prometheus.

> **Legacy Alloy manifests:** PR #496 consolidated `remote_write` and PostgreSQL
> metric export directly into `Deployment/prometheus`. The older opt-in Alloy
> manifests (`k8s/optional/grafana-cloud/` and `argocd/optional/grafana-cloud.yaml`)
> are superseded and not deployed.

No historical Prometheus or VictoriaLogs data is transferred. Keep the Cloud
stack on the Free plan and verify actual usage in the Cloud Portal: label
cardinality, scrape frequency, and series churn affect usage. There is no hard
bill cap in the manifests.

---

## 1. Credentials

Create two separate stack-scoped access policy tokens in Grafana Cloud:
1. **Metrics token** (`metrics:write` only) → Secret `pfa/grafana-cloud-metrics`
2. **Logs token** (`logs:write` only) → Secret `pfa-system/grafana-cloud-logs`

On the laptop from the repo root:

```sh
# Fedora: install python3-pyyaml if PyYAML is missing.
python3 observability/grafana/cloud/credentials.py
python3 observability/grafana/cloud/credentials.py --logs
```

Tokens belong only in Kubernetes Secrets (never in Git, PRs, or screenshots).
Rotate using the same script, then restart `deploy/prometheus` (`pfa`) or
`ds/vector` (`pfa-system`) if Reloader does not trigger automatically. Recreate
the Secrets after a cluster restore.

---

## 2. Deployment architecture (Kustomize overlays + Argo CD)

Base local manifests (`k8s/infrastructure/` and `k8s/system/`) remain untouched
for 1-PR rollback. Argo CD deploys two Kustomize patch overlays (zero
`RepeatedResourceWarning` because Kustomize merges patches before handing
manifests to Argo CD):

- **`argocd/apps/10-infra.yaml` (`pfa-infra`)** →
  `k8s/optional/grafana-cloud-cutover` + `k8s/config/infra`
  - Patches `Deployment/prometheus` to RAM-only TSDB (`2h` / `128MB`, `16MB`
    chunk segments so compaction fits on the `256Mi` tmpfs), adds the
    `render-prometheus-config` initContainer (substitutes remote-write URL and
    user from `pfa/grafana-cloud-metrics` into `/run/prometheus/prometheus.yml`)
    and the `postgres-exporter` sidecar (`127.0.0.1:9187`, TLS `verify-full` to
    `postgres-primary:5432`).
  - Scales `Deployment/grafana` and `StatefulSet/victorialogs` to `replicas: 0`
    while keeping `prometheus-data`, `grafana-data`, and `data-victorialogs-0`
    PVCs unmounted for instant rollback.
- **`argocd/apps/25-system.yaml` (`pfa-system`)** →
  `k8s/optional/grafana-cloud-logs-cutover`
  - Patches `DaemonSet/vector` to RAM-only `emptyDir` volumes, injects
    `pfa-system/grafana-cloud-logs` env vars, replaces `ConfigMap/vector-config`
    with the Loki sink + 60s `loki_heartbeat` + `:9090` exporter, and updates
    Vector's NetworkPolicy for Loki egress and `:9090` scrapes from `prometheus`.

### Sync repo dashboard & alert edits to Grafana Cloud

Dashboards are organized into three platform folders in Grafana Cloud:
- **`Varavu - OCI`** (`varavu-oci`): App VM dashboard (`varavu-oci-overview`, 8 containers, Outbox, Redis, Cluster Test, CPU p95 + Total CPU %, Traefik p99), Data VM dashboard (`varavu-oci-data`, PostgreSQL + MinIO, CPU p95 + Total CPU %), OCI Logs dashboard (`varavu-oci-logs`), and the 3-runtime Active Runtime overview.
- **`Varavu - Docker Compose`** (`varavu-compose`): 6 Compose dashboards scoped to `runtime="compose"`.
- **`Varavu - Kubernetes`** (`varavu-k3s`): 5 K3s dashboards (`Overview`, `System health`, `Pods`, `Laptop`, `Logs`).

Edit dashboard or alert queries once in the repo (`observability/grafana/dashboards/`,
`observability/grafana/cloud/oci-dashboard.json`, `observability/grafana/cloud/oci-data-dashboard.json`, or `observability/grafana/provisioning/alerting/rules.yml`),
then push everything to Grafana Cloud with one CLI command (preserves all `runtime_rules.py` gates):

```sh
varavu grafana sync --check   # preview changes without writing
varavu grafana sync           # push K3s + OCI dashboards and runtime-gated alerts
varavu grafana sync --oci-only
```

### Validate and verify rollout

```sh
kubectl kustomize k8s/optional/grafana-cloud-cutover >/dev/null
kubectl kustomize k8s/optional/grafana-cloud-logs-cutover >/dev/null
kubectl apply --dry-run=server -k k8s/optional/grafana-cloud-cutover
kubectl apply --dry-run=server -k k8s/optional/grafana-cloud-logs-cutover

kubectl -n pfa rollout status deploy/prometheus --timeout=180s
kubectl -n pfa-system rollout status ds/vector --timeout=180s

kubectl -n pfa get pods -l 'app in (grafana,victorialogs,prometheus)'
kubectl -n pfa-system get pods -l app=vector
kubectl -n pfa exec deploy/prometheus -c prometheus -- \
  promtool query instant http://localhost:9090 'count(up{job="istio-proxy"})'
```

Allow several scrapes, then verify metrics delivery in Grafana Cloud Explore:

```promql
count by(job) (up)
up{job="prometheus"}
up{job="laptop"}
up{job="workload-state"}
up{job="kubelet-cadvisor"}
pg_up{job="postgres-health"}
pfa_postgres_connections_percent{job="postgres-health"}
pfa_postgres_streaming_replicas{job="postgres-health"}
pfa_postgres_replay_lag_seconds{job="postgres-health"}
prometheus_remote_storage_samples_pending{job="prometheus"}
vector_component_received_events_total{job="vector",component_id="grafana_cloud_loki"}
count({__name__=~".+"})
```

Verify log delivery in Grafana Cloud Loki Explore:

```logql
{namespace="pfa-system",service="vector-heartbeat"}
```

Note: `count({__name__=~".+"})` estimates currently queryable series, **not**
the billing measurement. Check actual active/billable series and DPM on the
Grafana Cloud Billing & Usage page.

---

## 3. Import dashboards and alert rules

Find the built-in **Prometheus** and **Loki** data source UIDs (Connections →
Data sources → open each; UID is in the URL). Create a temporary **Grafana
service account token** in the Cloud stack with permissions to read data sources
and edit dashboards, folders, and alert rules (not the `metrics:write` token).

```sh
python3 observability/grafana/cloud/import_cloud.py --metrics-uid YOUR_METRICS_UID --loki-uid YOUR_LOKI_UID
export GRAFANA_CLOUD_URL=https://YOUR_STACK.grafana.net
read -rsp 'Grafana service account token: ' GRAFANA_CLOUD_ADMIN_TOKEN; echo
export GRAFANA_CLOUD_ADMIN_TOKEN
python3 observability/grafana/cloud/import_cloud.py --metrics-uid YOUR_METRICS_UID --loki-uid YOUR_LOKI_UID --apply
```

The importer provisions **5 dashboards** and **53 alert rules** (44 base rules +
9 `cloud-collector` rules: 5 Prometheus metrics rules + 4 Loki log rules) into
folder `Varavu Production`, converting LogsQL panels to LogQL and SQL-based
Postgres panels/alerts to `postgres-health` PromQL.

Test graphs, alert rule previews, and UI-managed contact points, then activate:

```sh
python3 observability/grafana/cloud/import_cloud.py \
  --metrics-uid YOUR_METRICS_UID --loki-uid YOUR_LOKI_UID --apply --activate-alerts
unset GRAFANA_CLOUD_ADMIN_TOKEN
```

To refresh only the 9 `cloud-collector` rules without touching other groups:

```sh
python3 observability/grafana/cloud/import_cloud.py --collector-only \
  --metrics-uid YOUR_METRICS_UID --loki-uid YOUR_LOKI_UID --apply --activate-alerts
```

A rerun refuses to re-pause already-active Cloud rules unless `--pause-alerts`
is explicitly passed. Revoke the temporary service account token when done.

**Notification routing tip (UI-managed, never in Git):** leave the Default
notification policy routed to `empty` so Grafana Cloud's auto-provisioned
`knowledge-graph` (`Asserts*`) rules never page you, and attach nested policies
matching `category =~ availability|http-5xx|http-4xx|logs|latency|pods|laptop`
for Telegram (`category =~ availability|http-5xx|http-4xx|logs|latency|pods|laptop`).

---

## 4. Free-tier budget, filtering, and outage coverage

Grafana Cloud Free allowances: **10,000 billable series**, **50 GB/month logs**,
**14-day retention**, and 3 active users. Billable series are computed as
`max(active_series, total_dpm / included_dpm)` (1 DPM/series baseline = 60s).
Target at most **80%** of each allowance (`<= 8,000` active series and
`<= 8,000` DPM).

`observability/grafana/cloud/render.py` generates `k8s/optional/grafana-cloud-cutover/canary-prometheus.yml`
from `k8s/config/infra/prometheus-config.yaml` with Cloud-friendly filtering:

- **Source fix (`query-service/rust/observability.rs`):** normalizes
  `/query/goals/{id}` and unknown paths to bounded templates.
- **Dropped on `remote_write` only (kept in local 2h RAM TSDB for Argo Rollouts):**
  `istio_request_duration_milliseconds_bucket`, `istio_tcp_sent_bytes_total`,
  `istio_requests_total{reporter="destination"}`, and `scrape_*`.
- **Dropped by per-job `metric_relabel_configs`:**
  `http_server_requests_seconds_sum`, `uri="/actuator/prometheus"`,
  `outbox_processing_seconds_*`, `pfa_query_replica_wait_seconds_*`, non-idle
  `node_cpu_seconds_total` modes, `node_scrape_collector_success`, and
  `container_network_*`.
- **Scrape cadence:** `laptop` at **15s** (8 samples in 2m for NVMe thermal),
  local `istio-proxy` canary at **5s**, critical infra/gateway jobs at **30s**,
  and `auth-service`, `command-service`, `query-service`, `kubelet-cadvisor`,
  `coredns` at **60s** (~5,450 DPM steady state, ~55% of 10k).
- **Loki logs:** Bounded stream labels (`service`, `level`, `namespace`,
  `container`), 5m stale-log drop on cold start, `10,000`-event memory buffer,
  ~5.8 GB/month (~11.5% of 50 GB/month).

### Delivery and outage alerts
- The [development runtime profile](runtime-monitoring.md) requires continuing Loki heartbeats to page for missing metrics. The following defaults describe the single-folder import.
- A WAN outage, expired token, or Cloud rejection prevents Prometheus from
  pushing `samples_failed_total`. Cloud catches total stoppage via
  `pfa-cloud-collector-missing` (`for: 2m`) and `pfa-cloud-loki-missing`
  (`for: 2m`); complete host failure is independently monitored every 5 minutes
  by `.github/workflows/uptime.yml`.
- `pfa-cloud-remote-write-failing` monitors
  `prometheus_remote_storage_samples_failed_total` (excluding
  `samples_dropped_total`, which Prometheus increments for samples intentionally
  dropped by `write_relabel_configs`).
- Heartbeats and delivery errors detect failures even when traffic varies.
- **Residual risk (WAN loss + local thermal/host faults):** Cloud cannot
  evaluate fresh laptop sensors while WAN is down; keep local Fedora thermal
  protection active.

---

## 5. Rollback to local monitoring

1. Point `argocd/apps/10-infra.yaml` back to `k8s/infrastructure` and
   `argocd/apps/25-system.yaml` back to `k8s/system`.
2. Sync `pfa-root` / `pfa-infra` / `pfa-system` to remount the retained
   `prometheus-data`, `grafana-data`, and `data-victorialogs-0` PVCs.
3. Once local dashboards and alerts are confirmed, pause Cloud rules
   (`import_cloud.py --metrics-uid ... --loki-uid ... --apply --pause-alerts`)
   and delete the `pfa/grafana-cloud-metrics` and `pfa-system/grafana-cloud-logs`
   Secrets.

Avoid running standalone `k8s/apply-observability.sh` while the cutover overlays
are active, as it restores base local monitoring.

---

## 6. Maintaining the configs

After modifying `k8s/config/infra/prometheus-config.yaml`,
`k8s/infrastructure/{prometheus,grafana,victorialogs}.yaml`, or
`k8s/system/vector.yaml`, regenerate and verify:

```sh
python3 observability/grafana/cloud/render.py
python3 observability/grafana/cloud/render.py --check
python3 observability/grafana/cloud/inventory.py
python3 -m unittest discover -s observability/grafana/tests -p 'test_*.py'
python3 observability/grafana/cloud/test_promql_fixtures.py | \
  kubectl -n pfa exec -i deploy/prometheus -c prometheus -- env TMPDIR=/dev/shm promtool test rules /dev/stdin
```

References:
- [Prometheus remote_write](https://prometheus.io/docs/prometheus/latest/configuration/configuration/#remote_write)
- [Grafana legacy alerting provisioning API](https://grafana.com/docs/grafana/latest/developer-resources/api-reference/http-api/api-legacy/alerting_provisioning/)
