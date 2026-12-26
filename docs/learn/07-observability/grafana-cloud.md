[Understand Varavu](../README.md) / [07 · Observability](README.md) / Grafana Cloud Free & Zero-Disk-Write Cutover

# How does Varavu run observability on Grafana Cloud Free with zero local disk writes?

On a single-node Fedora laptop with an NVMe SSD and Btrfs, running local Prometheus TSDB (WAL + 2-hour block compactions), local Grafana SQLite (1-minute alert evaluations), and local VictoriaLogs (log chunks + indexes) causes continuous steady-state NVMe write amplification and consumes ~685 MiB of RAM.

Varavu moves **metrics storage, log storage, dashboards, and alerting** to **Grafana Cloud Free** (10,000 billable series, 50 GB/month logs, 14-day retention) while keeping **three tiny RAM-only components** on the laptop so there are **zero observability PVC disk writes** and **no internet dependency for canary deployments**.

```mermaid
flowchart LR
  subgraph Laptop["Fedora K3s node (RAM-only observability, zero PVC writes)"]
    Apps["App, Envoy, host & K8s exporters"] --> Alloy["Grafana Alloy (pfa, RAM WAL)"]
    PG["PostgreSQL primary"] -->|"TLS verify-full (3 stats)"| Alloy
    Pods["Labeled K3s pods"] --> Vector["Vector (pfa-system, RAM checkpoints)"]
    Vector -->|"pfa_log_errors_total :9090"| Alloy
    EnvoyCanary["istio-proxy (5s canary) + argo-rollouts"] --> CanaryProm["Canary Prometheus (RAM 2h/128MB)"]
    CanaryProm --> Rollouts["Argo Rollouts + optional Kiali"]
  end

  subgraph Cloud["Grafana Cloud Free (14-day retention)"]
    Alloy -->|"remote_write (~5,450 DPM)"| CloudProm["Hosted Prometheus"]
    Vector -->|"mask_pii + bounded labels"| CloudLoki["Hosted Loki (~5.8 GB/mo)"]
    CloudProm --> CloudGrafana["Grafana Cloud (5 dashboards + 49 alerts)"]
    CloudLoki --> CloudGrafana
    CloudGrafana -. "Notification policies" .-> Notify["Telegram + PagerDuty"]
  end
```

The diagram shows the active K3s production topology after cutover. Local `Deployment/grafana` and `StatefulSet/victorialogs` are scaled to `0` with their PVCs retained unmounted for instant rollback. Docker Compose continues using local Prometheus, VictoriaLogs, and Grafana.

---

## 1. Why the cluster still keeps 3 small local pods

| Pod | Namespace | Storage | Measured RAM | Why it stays on the laptop |
|---|---|---|---:|---|
| `alloy` | `pfa` | RAM-only WAL (`emptyDir: Memory`, 256 MiB) | ~230 MiB | Scrapes cluster targets (reusing `pfa/prometheus` ServiceAccount + Istio mTLS cert rotation), runs the local PostgreSQL TLS exporter, filters to Free-tier budget, and pushes via `remote_write`. |
| `prometheus` | `pfa` | RAM-only TSDB (`emptyDir: Memory`, 2h / 128 MB) | ~77 MiB | Scrapes **only** `istio-proxy` (5s during canaries) and `argo-rollouts` so Argo Rollouts canary gates ([canary-analysis.yaml](../../../k8s/apps/canary-analysis.yaml)) and optional Kiali never depend on the internet. Does not upload to Cloud. |
| `vector` | `pfa-system` | RAM-only checkpoints (`emptyDir: Memory`, 32 MiB) | ~62 MiB | Tails `/var/log/pods`, runs `parse_logs` + `filter_noise` + `mask_pii` redaction, ships bounded-label streams to Grafana Cloud Loki, and serves `pfa_log_errors_total` on `:9090` for Alloy. |

**Measured savings (`kubectl top pods`, 2026-12-26):**
- **Before (local stack):** `grafana` 355 MiB + `prometheus` 212 MiB + `victorialogs` 62 MiB + `vector` 56 MiB = **685 MiB**
- **After (Cloud cutover):** `alloy` 230 MiB + canary `prometheus` 77 MiB + `vector` 62 MiB = **369 MiB** (**-316 MiB / ~46% RAM saved**, **0 B/s** observability PVC writes)

---

## 2. Staying inside Grafana Cloud Free (10k series / 10k DPM / 50 GB logs)

Grafana Cloud calculates billable metrics usage as:

$$\text{billable\_series} = \max\left(\text{active\_series},\; \frac{\text{total\_dpm}}{\text{included\_dpm}}\right)$$

With the standard **1 DPM/series** (60s) baseline, **both** active series and total data points per minute (DPM) must stay safely below **10,000** (engineering target: **≤ 80%**, with headroom for canary rollouts).

Before filtering, the local baseline measured **8,908 active series** and **17,982 DPM** (180% of the Free cap). Four targeted changes brought it into budget without silencing any critical alert:

1. **Source fix for unbounded route cardinality ([query-service/rust/observability.rs](../../../query-service/rust/observability.rs)):**
   `normalize_route()` maps `/query/goals/*` → `/query/goals/{id}` and unknown paths → `"unmatched"`, eliminating an unbounded goal-ID label leak (~184 unique URIs / ~2,576 leaked series).
2. **Cloud-only metric allowlists ([observability/grafana/cloud/render.py](../../../observability/grafana/cloud/render.py)):**
   - Drops `istio_request_duration_milliseconds_bucket` (1,380 series), `istio_tcp_sent_bytes_total` (25 series), and destination `istio_requests_total` from Cloud (all stay local in `canary-prometheus.yml` for canary gates and Kiali).
   - Drops unused `http_server_requests_seconds_sum`, `uri="/actuator/prometheus"`, `pfa_query_replica_wait_seconds_*`, `outbox_processing_seconds_*`, non-idle `node_cpu_seconds_total` modes (112 series / 448 DPM at 15s), `node_scrape_collector_success`, `container_network_*`, and `scrape_*` self-metrics.
3. **Selective 60s scrape cadence in Cloud:**
   - **`15s` preserved:** `laptop` (required for the 8-samples-in-2m NVMe thermal rule).
   - **`5s` preserved locally:** `istio-proxy` canary scraping in `canary-prometheus.yml`.
   - **`30s` preserved:** `edge-router`, `istio-proxy`, `workload-state`, `argo-rollouts`, `postgres-health`, `ocr-service`, `rabbitmq`, `vector`, `alloy`.
   - **`60s` in Cloud:** `auth-service`, `command-service`, `query-service`, `kubelet-cadvisor`, `coredns` — cuts backend API DPM in half while preserving every 5m `rate()` alert and 1m outbox check, bringing steady-state Cloud usage to **~5,450 DPM** (~55% of 10k).
4. **Bounded Loki stream labels ([k8s/optional/grafana-cloud-logs-cutover/vector.yaml](../../../k8s/optional/grafana-cloud-logs-cutover/vector.yaml)):**
   Only `service`, `level`, `namespace`, and `container` are Loki stream labels (`pod`, `logger`, `trace_id` stay inside the JSON log body). Measured log rate is ~5.8 GB/month (~11.5% of the 50 GB/month Free allowance).

---

## 3. PostgreSQL health without exposing the database

Local Grafana previously queried `postgres-primary:5432` directly with SQL. Grafana Cloud cannot reach private cluster services, so Alloy runs `prometheus.exporter.postgres` inside the cluster using the existing read-only monitoring role and **TLS `verify-full`** ([postgres-queries.yaml](../../../k8s/optional/grafana-cloud/postgres-queries.yaml)).

- Exports only **3 aggregate numeric gauges** (`pfa_postgres_connections_percent`, `pfa_postgres_streaming_replicas`, `pfa_postgres_replay_lag_seconds`) plus `pg_up`—no application rows or SQL text ever leave the cluster.
- `prometheus.relabel "postgres"` normalizes the exporter's default `job="integrations/postgres"` label to `job="postgres-health"`.
- `import_cloud.py` converts `pfa-pg-lag`, `pfa-pg-replica`, and `pfa-pg-connections` to PromQL expressions joined with `pg_up == 1` so `NaN` lag, disconnected replicas, or a failed scrape (`pg_up == 0`) all trigger `noDataState: Alerting`.

---

## 4. Dashboards, alerts, quota checks, and Kustomize overlays

- **Import pipeline ([import_cloud.py](../../../observability/grafana/cloud/import_cloud.py)):**
  - Imports all **5 dashboards** into folder `Varavu Production` with LogsQL panels and `logs-explorer` variables converted to **LogQL** (`--loki-uid grafanacloud-logs`, using `{namespace=~".+", service=~"${service:raw}", level=~"${level:raw}"}`).
  - Imports all **44 existing rules** + **5 Cloud rules** (49 total):
    - `pfa-cloud-collector-missing` (**critical**, `for: 2m`, alerts if Alloy's heartbeat stops)
    - `pfa-cloud-active-series-high` (warning > 8,000 series)
    - `pfa-cloud-dpm-high` (warning > 8,000 samples/min)
    - `pfa-cloud-remote-write-failing` (warning on failed/dropped remote-write samples)
    - `pfa-cloud-remote-write-lag` (warning when queue lags > 120s)
  - Refuses to accidentally re-pause already-active Cloud rules on a routine import unless `--pause-alerts` is explicitly passed.
- **Machine-checked inventory & PromQL fixtures:**
  - [inventory.py](../../../observability/grafana/cloud/inventory.py) verifies every required critical UID and asserts that every metric/label selector survives Alloy's Cloud relabeling.
  - [test_promql_fixtures.py](../../../observability/grafana/cloud/test_promql_fixtures.py) verifies heartbeat loss, exporter failure while Alloy stays up, NVMe 8-sample/2m + missed scrape, Postgres `NaN`/`pg_up=0`, and remote-write lag using `promtool test rules`.
- **Clean Kustomize patch overlays (zero Argo CD warnings):**
  - `argocd/apps/10-infra.yaml` → `k8s/optional/grafana-cloud-cutover` (patches `../../infrastructure`) + `k8s/config/infra`
  - `argocd/apps/25-system.yaml` → `k8s/optional/grafana-cloud-logs-cutover` (patches `../../system`)
  - `argocd/optional/grafana-cloud.yaml` → standalone opt-in Alloy Deployment (`pfa`)
  - Because Kustomize merges the patches before Argo CD sees them, every resource appears once (**zero `RepeatedResourceWarning`**), while `k8s/infrastructure` and `k8s/system` remain untouched for 1-PR rollback.

---

## 5. Outage behavior, notification routing, and rollback

- **WAN loss / host down:**
  - Cloud catches upload stoppage via `pfa-cloud-collector-missing` (`for: 2m`).
  - Complete host/public-route outage is independently checked every 5 minutes by `.github/workflows/uptime.yml`.
  - Cloud cannot read fresh laptop sensors while WAN is down; local host thermal protection remains the fallback.
- **Notification policies (UI-managed, never in Git):**
  - Default policy routes to `empty` so Grafana Cloud's auto-provisioned trial `knowledge-graph` (`Asserts*`) rules never page.
  - Nested policies route `category =~ availability|http-5xx|http-4xx|logs|latency|pods|laptop` to **Telegram** (with *Continue matching* ON) and critical alerts to **PagerDuty**.
- **Secrets:** Stored only in Kubernetes Secrets (`pfa/grafana-cloud-metrics` with a `metrics:write` token, `pfa-system/grafana-cloud-logs` with a separate `logs:write` token) via [credentials.py](../../../observability/grafana/cloud/credentials.py).
- **Rollback:** Point `argocd/apps/10-infra.yaml` back to `k8s/infrastructure` and `argocd/apps/25-system.yaml` back to `k8s/system`, sync Argo CD to remount the retained `prometheus-data`, `grafana-data`, and `data-victorialogs-0` PVCs, pause Cloud rules (`import_cloud.py --apply --pause-alerts`), and delete `argocd/optional/grafana-cloud.yaml` plus the Cloud Secrets.

For exact commands and maintenance checks, see [observability/grafana/cloud/README.md](../../../observability/grafana/cloud/README.md).
