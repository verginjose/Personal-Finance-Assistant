[Understand Varavu](../README.md) / [07 · Observability](README.md) / Grafana Cloud Free & Zero-Disk-Write Cutover

# How does Varavu run observability on Grafana Cloud Free with zero local disk writes?

On a single-node Fedora laptop with an NVMe SSD and Btrfs, running local Prometheus TSDB (WAL + 2-hour block compactions), local Grafana SQLite (1-minute alert evaluations), and local VictoriaLogs (log chunks + indexes) causes continuous steady-state NVMe write amplification and consumes ~685 MiB of RAM.

Varavu moves **metrics storage, log storage, dashboards, and alerting** to **Grafana Cloud Free** (10,000 billable series, 50 GB/month logs, 14-day retention) while keeping **two small RAM-only pods** on the laptop so there are **zero observability PVC disk writes** and **no internet dependency for Argo Rollouts canary gates**.

> **Note on Grafana Alloy:** An earlier iteration of the Cloud migration ran a separate Grafana Alloy pod alongside a minimal canary Prometheus. PR #496 consolidated `remote_write` and PostgreSQL metric export directly into the unified RAM-only `prometheus` Deployment, so **Alloy is no longer deployed**.

```mermaid
flowchart LR
  subgraph Laptop["Fedora K3s node (RAM-only observability, zero PVC writes)"]
    Apps["App, Envoy, host & K8s exporters"] --> Prom["Unified Prometheus pod (pfa, RAM 2h/128MB)<br/>+ workload-state + postgres-exporter + istio-proxy"]
    PG["PostgreSQL primary :5432"] -->|"TLS verify-full (3 stats)"| Prom
    Pods["Labeled K3s pods"] --> Vector["Vector DaemonSet (pfa-system, RAM checkpoints)"]
    Vector -->|"pfa_log_errors_total + Loki sink metrics :9090"| Prom
    Prom -->|"Local PromQL (5s istio-proxy)"| Rollouts["Argo Rollouts canary gates"]
  end

  subgraph Cloud["Grafana Cloud Free (14-day retention)"]
    Prom -->|"remote_write (~5,450 DPM, filtered)"| CloudProm["Hosted Prometheus"]
    Vector -->|"mask_pii + bounded labels + 60s heartbeat"| CloudLoki["Hosted Loki (~5.8 GB/mo)"]
    CloudProm --> CloudGrafana["Grafana Cloud (5 dashboards + 55 alerts)"]
    CloudLoki --> CloudGrafana
    CloudGrafana -. "UI-managed policies" .-> Notify["Telegram + PagerDuty"]
  end
```

The diagram shows the active K3s production topology after cutover. Local `Deployment/grafana` and `StatefulSet/victorialogs` are scaled to `0` with their PVCs retained unmounted for instant rollback. On the Fedora dual-runtime **Docker Compose** stack (`varavu.service`), observability also pushes to Grafana Cloud Free with `runtime="compose"` (see Section 8 below); only the standalone local dev `docker-compose.yml` uses local Prometheus, VictoriaLogs, and Grafana.

---

## 1. The two local RAM-only pods

| Pod | Namespace | Containers | Storage | Why it stays on the laptop |
|---|---|---|---|---|
| `Deployment/prometheus` | `pfa` | `prometheus` (`prom/prometheus:v3.17.0`), `workload-state` (`kube-state-metrics:v2.21.0`), `postgres-exporter` (`v0.17.1`), `istio-proxy` (mTLS certs only), plus `render-prometheus-config` initContainer (`busybox:1.36`) | RAM-only TSDB (`emptyDir: Memory`, `256Mi` cap, `2h` / `128MB` retention, `16MB` chunk segments) + `1Mi` RAM rendered config | Scrapes all cluster/host targets, serves local PromQL for Argo Rollouts canary gates ([canary-analysis.yaml](../../../k8s/apps/canary-analysis.yaml)) with zero WAN dependency, exports Postgres health over TLS, and pushes filtered metrics to Grafana Cloud via `remote_write`. |
| `DaemonSet/vector` | `pfa-system` | `vector` | RAM-only checkpoints (`emptyDir: Memory`, `32Mi` data + `16Mi` tmp) | Tails `/var/log/pods`, drops stale logs older than 5m on cold start, runs `parse_logs` + `filter_noise` + `mask_pii` redaction, ships bounded-label streams + a 60s heartbeat to Grafana Cloud Loki, and exposes `pfa_log_errors_total` + Loki sink health metrics on `:9090` for Prometheus. |

Local `Deployment/grafana` and `StatefulSet/victorialogs` are patched to `replicas: 0` in the cutover overlay. Their PVCs (`prometheus-data`, `grafana-data`, `data-victorialogs-0`) stay intact and unmounted on disk with **0 B/s** observability PVC writes.

---

## 2. How metrics export works end-to-end

1. **Startup config rendering (`render-prometheus-config` initContainer):**
   - Reads the template ConfigMap `canary-prometheus-config` (generated from [canary-prometheus.yml](../../../k8s/optional/grafana-cloud-cutover/canary-prometheus.yml)).
   - Substitutes `__GRAFANA_CLOUD_REMOTE_WRITE_URL__` and `__GRAFANA_CLOUD_METRICS_USER__` from Secret `pfa/grafana-cloud-metrics` into `/run/prometheus/prometheus.yml` (in-memory volume).
   - Mounts the `metrics:write` API token from `pfa/grafana-cloud-metrics` at `/etc/grafana-cloud/token`, referenced by `basic_auth.password_file`.
2. **Scraping & mTLS discovery:**
   - The `istio-proxy` sidecar runs with inbound/outbound traffic interception disabled (`includeInboundPorts: ""`, `includeOutboundIPRanges: ""`) strictly to rotate Istio mTLS certificates into `/etc/prom-certs` so Prometheus can scrape meshed pods.
   - Scrapes 15 jobs: `argo-rollouts`, `edge-router`, `auth-service`, `command-service`, `query-service`, `ocr-service`, `istio-proxy`, `workload-state`, `rabbitmq`, `vector`, `kubelet-cadvisor`, `laptop`, `coredns`, `postgres-health`, and `prometheus` self-metrics.
3. **Local TSDB vs. Cloud `remote_write` split:**
   - **Kept locally (2h RAM TSDB):** Full `istio-proxy` metrics (including 5s canary scraping, `istio_request_duration_milliseconds_bucket`, `istio_tcp_sent_bytes_total`, and destination `istio_requests_total`) stay in local Prometheus so Argo Rollouts canary analysis works even during a WAN outage.
   - **Pushed to Grafana Cloud:** `remote_write.write_relabel_configs` drops `scrape_.*`, `istio_tcp_sent_bytes_total`, `istio_request_duration_milliseconds_bucket`, and destination `istio_requests_total` before pushing over HTTPS (`TCP 443`, explicitly allowed for `app: prometheus` in [network-policies.yaml](../../../k8s/apps/network-policies.yaml)) with `max_shards: 4`, `capacity: 2500`, `max_samples_per_send: 500`.

---

## 3. Staying inside Grafana Cloud Free (10k series / 10k DPM / 50 GB logs)

Grafana Cloud calculates billable metrics usage as:

$$\text{billable\_series} = \max\left(\text{active\_series},\; \frac{\text{total\_dpm}}{\text{included\_dpm}}\right)$$

With the standard **1 DPM/series** (60s) baseline, **both** active series and total data points per minute (DPM) must stay safely below **10,000** (engineering target: **≤ 80%**, with headroom for canary rollouts).

Before filtering, the local baseline measured **8,908 active series** and **17,982 DPM** (180% of the Free cap). Four targeted changes brought it into budget without silencing any critical alert:

1. **Source fix for unbounded route cardinality ([query-service/rust/observability.rs](../../../query-service/rust/observability.rs)):**
   `normalize_route()` maps `/query/goals/*` → `/query/goals/{id}` and unknown paths → `"unmatched"`, eliminating an unbounded goal-ID label leak (~184 unique URIs / ~2,576 leaked series).
2. **Cloud-only metric allowlists ([render.py](../../../observability/grafana/cloud/render.py)):**
   - `remote_write.write_relabel_configs` drops `istio_request_duration_milliseconds_bucket` (1,380 series), `istio_tcp_sent_bytes_total` (25 series), destination `istio_requests_total`, and `scrape_*` self-metrics before upload (the Istio metrics remain local in Prometheus for canary gates).
   - Per-job `metric_relabel_configs` drop unused `http_server_requests_seconds_sum`, `uri="/actuator/prometheus"`, `pfa_query_replica_wait_seconds_*`, `outbox_processing_seconds_*`, non-idle `node_cpu_seconds_total` modes (112 series / 448 DPM at 15s), `node_scrape_collector_success`, and `container_network_*`.
3. **Selective 60s scrape cadence:**
   - **`15s` preserved:** `laptop` (required for the 8-samples-in-2m NVMe thermal rule).
   - **`5s` preserved locally:** `istio-proxy` canary scraping via pod relabeling.
   - **`30s` preserved:** `edge-router`, `istio-proxy` (steady state), `workload-state`, `argo-rollouts`, `postgres-health`, `ocr-service`, `rabbitmq`, `vector`, `prometheus`.
   - **`60s`:** `auth-service`, `command-service`, `query-service`, `kubelet-cadvisor`, `coredns` — cuts backend API DPM in half while preserving every 5m `rate()` alert and 1m outbox check, bringing steady-state Cloud usage to **~5,450 DPM** (~55% of 10k).
4. **Bounded Loki stream labels ([k8s/optional/grafana-cloud-logs-cutover/vector.yaml](../../../k8s/optional/grafana-cloud-logs-cutover/vector.yaml)):**
   Only `service`, `level`, `namespace`, and `container` are Loki stream labels (`pod`, `logger`, `trace_id` stay inside the JSON log body). Cold-start logs older than 5 minutes are dropped (`exclude_self`), and the Loki sink uses a `10,000`-event memory buffer. Measured log rate is ~5.8 GB/month (~11.5% of the 50 GB/month Free allowance).

---

## 4. PostgreSQL health without exposing the database

Local Grafana previously queried `postgres-primary:5432` directly with SQL. Grafana Cloud cannot reach private cluster services, so the unified `prometheus` pod runs a **`postgres-exporter` sidecar** (`127.0.0.1:9187`) using the existing read-only monitoring role (`postgres-grafana-secrets`) and **TLS `verify-full`** (`postgres-ca` ConfigMap) with [postgres-queries.yaml](../../../k8s/optional/grafana-cloud-cutover/postgres-queries.yaml).

- Exports only **3 aggregate numeric gauges** (`pfa_postgres_connections_percent`, `pfa_postgres_streaming_replicas`, `pfa_postgres_replay_lag_seconds`) plus `pg_up` and `pg_exporter_last_scrape_error`—no application rows or SQL text ever leave the cluster.
- NetworkPolicy in [network-policies.yaml](../../../k8s/apps/network-policies.yaml) explicitly permits `app: prometheus` egress to `app: postgres-primary` on TCP `5432`.
- `import_cloud.py` converts `pfa-pg-lag`, `pfa-pg-replica`, and `pfa-pg-connections` to PromQL expressions joined with `pg_up == 1` so `NaN` lag, disconnected replicas, or a failed scrape (`pg_up == 0`) all trigger `noDataState: Alerting`.

---

## 5. Dashboards, 55 alerts, and automated verification

- **Import pipeline ([import_cloud.py](../../../observability/grafana/cloud/import_cloud.py)):**
  - Imports all **5 dashboards** into folder `Varavu Production` with LogsQL panels and `logs-explorer` variables converted to **LogQL** (`--loki-uid grafanacloud-logs`, using `{namespace=~".+", service=~"${service:raw}", level=~"${level:raw}"}`).
  - Imports **55 alert rules** total: **44 base rules** + **11 `cloud-collector` rules**:
    - **Metrics delivery (6 rules, `job="prometheus"`):**
      - `pfa-cloud-collector-missing` (**critical**, `for: 2m`, alerts if Prometheus heartbeat stops)
      - `pfa-cloud-active-series-high` (warning > 8,000 active series)
      - `pfa-cloud-dpm-high` (warning > 8,000 samples/min)
      - `pfa-cloud-remote-write-failing` (warning on `prometheus_remote_storage_samples_failed_total`; intentionally excludes `samples_dropped_total` because `write_relabel_configs` increments it for intentionally filtered metrics)
      - `pfa-cloud-remote-write-lag` (warning when queue lags > 120s)
      - `pfa-cloud-metrics-volume-low` (warning when 5m sample rate falls > 80% below the preceding hour)
    - **Log delivery (5 rules, enabled with `--loki-uid`):**
      - `pfa-cloud-loki-missing` (**critical**, `for: 2m`, checks Vector's 60s `vector-heartbeat` stream in Loki)
      - `pfa-cloud-loki-errors` (warning on `vector_component_errors_total`)
      - `pfa-cloud-loki-drops` (**critical**, `for: 0s`, alerts on buffer or component discarded log events)
      - `pfa-cloud-loki-monitor-missing` (warning if Vector Loki sink metrics disappear)
      - `pfa-cloud-logs-volume-low` (warning when 5m `pfa` log rate falls > 80% below the preceding hour)
  - Refuses to accidentally re-pause already-active Cloud rules on a routine import unless `--pause-alerts` is explicitly passed.
- **Machine-checked inventory & PromQL fixtures:**
  - [inventory.py](../../../observability/grafana/cloud/inventory.py) verifies all 16 required critical UIDs + `pfa-cloud-collector-missing` and asserts that every metric/label selector survives Cloud relabeling.
  - [test_promql_fixtures.py](../../../observability/grafana/cloud/test_promql_fixtures.py) verifies heartbeat loss, exporter failure, NVMe 8-sample/2m + missed scrape, Postgres `NaN`/`pg_up=0`, remote-write failures/lag, Loki sink errors/drops, and volume-drop rules using `promtool test rules`.

---

## 6. Deployment architecture: Kustomize overlays, Argo CD, and file map

Varavu keeps the **base local monitoring manifests** (`k8s/infrastructure/` and `k8s/system/`) intact for 1-PR rollback and layers **Kustomize patch overlays** on top of them. Because Kustomize merges the patches before Argo CD sees the manifests, every resource appears once (**zero `RepeatedResourceWarning`**).

### Argo CD applications

| Argo CD Application | Source path(s) | What it deploys |
|---|---|---|
| [argocd/apps/10-infra.yaml](../../../argocd/apps/10-infra.yaml) (`pfa-infra`) | `k8s/optional/grafana-cloud-cutover` + `k8s/config/infra` | Base `k8s/infrastructure` patched with RAM-only unified `Deployment/prometheus` (+ `postgres-exporter` + `remote_write`), `Deployment/grafana` at `replicas: 0`, `StatefulSet/victorialogs` at `replicas: 0`, and `ConfigMap/canary-prometheus-config`. |
| [argocd/apps/25-system.yaml](../../../argocd/apps/25-system.yaml) (`pfa-system`) | `k8s/optional/grafana-cloud-logs-cutover` | Base `k8s/system` patched with RAM-only `DaemonSet/vector`, `grafana-cloud-logs` Secret env vars, Loki sink + heartbeat + `:9090` exporter in `ConfigMap/vector-config`, and updated NetworkPolicy allowing HTTPS egress to Loki + `:9090` scrape from `prometheus`. |

### Generator & repository file inventory

[observability/grafana/cloud/render.py](../../../observability/grafana/cloud/render.py) is the single source-of-truth generator (with `--check` drift enforcement used by [test_cloud.py](../../../observability/grafana/tests/test_cloud.py) and [inventory.py](../../../observability/grafana/cloud/inventory.py)):

| Role | Files |
|---|---|
| **Base inputs (edit these)** | [k8s/config/infra/prometheus-config.yaml](../../../k8s/config/infra/prometheus-config.yaml), [k8s/infrastructure/prometheus.yaml](../../../k8s/infrastructure/prometheus.yaml), [grafana.yaml](../../../k8s/infrastructure/grafana.yaml), [victorialogs.yaml](../../../k8s/infrastructure/victorialogs.yaml), [k8s/system/vector.yaml](../../../k8s/system/vector.yaml), [k8s/optional/grafana-cloud/postgres-queries.yaml](../../../k8s/optional/grafana-cloud/postgres-queries.yaml) |
| **Active metrics cutover overlay (generated)** | [k8s/optional/grafana-cloud-cutover/kustomization.yaml](../../../k8s/optional/grafana-cloud-cutover/kustomization.yaml), [workloads.yaml](../../../k8s/optional/grafana-cloud-cutover/workloads.yaml), [canary-prometheus.yml](../../../k8s/optional/grafana-cloud-cutover/canary-prometheus.yml), [postgres-queries.yaml](../../../k8s/optional/grafana-cloud-cutover/postgres-queries.yaml) |
| **Active logs cutover overlay (generated)** | [k8s/optional/grafana-cloud-logs-cutover/kustomization.yaml](../../../k8s/optional/grafana-cloud-logs-cutover/kustomization.yaml), [workloads.yaml](../../../k8s/optional/grafana-cloud-logs-cutover/workloads.yaml), [vector.yaml](../../../k8s/optional/grafana-cloud-logs-cutover/vector.yaml), [network-policy.yaml](../../../k8s/optional/grafana-cloud-logs-cutover/network-policy.yaml) |
| **Cloud tooling & tests** | [render.py](../../../observability/grafana/cloud/render.py), [credentials.py](../../../observability/grafana/cloud/credentials.py), [import_cloud.py](../../../observability/grafana/cloud/import_cloud.py), [inventory.py](../../../observability/grafana/cloud/inventory.py), [test_promql_fixtures.py](../../../observability/grafana/cloud/test_promql_fixtures.py), [test_cloud.py](../../../observability/grafana/tests/test_cloud.py) |
| **Network policies** | [k8s/apps/network-policies.yaml](../../../k8s/apps/network-policies.yaml) (`prometheus` egress to `postgres-primary:5432` and public TCP `443`) |
| **Legacy / unused opt-in manifests** | `k8s/optional/grafana-cloud/` (`alloy.yaml`, `config.alloy`), `argocd/optional/grafana-cloud.yaml`, `k8s/optional/grafana-cloud-logs/`, `argocd/optional/grafana-cloud-logs.yaml` — superseded by the unified cutover overlays above and not deployed. |

After modifying any base Prometheus or Vector config, regenerate and validate:

```sh
python3 observability/grafana/cloud/render.py
python3 observability/grafana/cloud/render.py --check
python3 observability/grafana/cloud/inventory.py
python3 -m unittest discover -s observability/grafana/tests -p 'test_*.py'
kubectl kustomize k8s/optional/grafana-cloud-cutover >/dev/null
kubectl kustomize k8s/optional/grafana-cloud-logs-cutover >/dev/null
```

---

## 7. Outage behavior, notification routing, secrets, and rollback

- **WAN loss / host down:**
  - Cloud catches metrics upload stoppage via `pfa-cloud-collector-missing` (`for: 2m`) and log stoppage via `pfa-cloud-loki-missing` (`for: 2m`).
  - Complete host/public-route outage is independently checked every 5 minutes by `.github/workflows/uptime.yml`.
  - Cloud cannot read fresh laptop sensors while WAN is down; local host thermal protection remains the fallback.
- **Notification policies (UI-managed, never in Git):**
  - Default policy routes to `empty` so Grafana Cloud's auto-provisioned trial `knowledge-graph` (`Asserts*`) rules never page.
  - Nested policies route `category =~ availability|http-5xx|http-4xx|logs|latency|pods|laptop` to **Telegram** (with *Continue matching* ON) and critical alerts to **PagerDuty**.
- **Secrets:** Stored only in Kubernetes Secrets (`pfa/grafana-cloud-metrics` with a `metrics:write` token, `pfa-system/grafana-cloud-logs` with a separate `logs:write` token) created via [credentials.py](../../../observability/grafana/cloud/credentials.py).
- **Rollback:** Point [argocd/apps/10-infra.yaml](../../../argocd/apps/10-infra.yaml) back to `k8s/infrastructure` and [argocd/apps/25-system.yaml](../../../argocd/apps/25-system.yaml) back to `k8s/system`, sync Argo CD to remount the retained `prometheus-data`, `grafana-data`, and `data-victorialogs-0` PVCs, pause Cloud rules (`import_cloud.py --apply --pause-alerts`), and remove the Cloud Secrets.

For exact operator commands and maintenance checks, see [observability/grafana/cloud/README.md](../../../observability/grafana/cloud/README.md) and [observability/grafana/cloud/runtime-monitoring.md](../../../observability/grafana/cloud/runtime-monitoring.md).

---

## 8. Dual-runtime Compose observability on Grafana Cloud

When running Varavu under Docker Compose (`varavu.service`), the same Grafana Cloud Free workspace receives metrics, logs, dashboards, and alerts tagged with `runtime="compose"` so K3s and Compose never cross-trigger each other's alerts:

- **Metrics (`compose.monitoring.yml` + `compose.grafana-cloud.yml`):** A RAM-only Prometheus container rendered by [observability/prometheus/render-cloud.py](../../../observability/prometheus/render-cloud.py) scrapes the 9 shared jobs (`auth-service`, `command-service`, `query-service`, `edge-router`, `ocr-service`, `prometheus`, `postgres-health`, `rabbitmq`, `laptop`) and `remote_write`s with `runtime="compose"`. `varavu-sampler.timer` ([scripts/container-metrics.py](../../../scripts/container-metrics.py)) exports container health and `cluster-test` job state (`kube_cronjob_*` with `job="workload-state"`).
- **Logs (`varavu-loki.timer`):** [scripts/compose-loki.py](../../../scripts/compose-loki.py) forwards filtered Compose container logs every 30s to Grafana Cloud Loki using encrypted systemd credentials (`/etc/varavu/`).
- **Synthetic Cluster Test (`varavu-cluster-test.timer`):** [scripts/cluster-test-runner.py](../../../scripts/cluster-test-runner.py) runs the same `:00` / `:30` IST journeys and hourly OCR benchmark against Compose so Grafana Cloud dashboards and alerts see identical `cluster-test` signals on both runtimes.
- **Runtime-scoped dashboards & alert rules:** [observability/grafana/cloud/compose_dashboards.py](../../../observability/grafana/cloud/compose_dashboards.py) renders linked Compose dashboards (application, host, containers, metric delivery), and [observability/grafana/cloud/runtime_rules.py](../../../observability/grafana/cloud/runtime_rules.py) scopes alert rules by `runtime` so only the currently active platform fires alerts.
