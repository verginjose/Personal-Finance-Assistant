[Understand Varavu](../README.md) / [07 · Observability](README.md) / [Previous · Observability hub](README.md) / [Next · Host and kernel logs](host-and-kernel-logs.md)

# How do logs, metrics, events, and alerts move through Varavu?

Varavu separates operational visibility into four active signal pipelines—**logs**, **metrics**, **Kubernetes events**, and **alerts**—while **distributed tracing is not deployed end-to-end**. Each signal answers a different question, takes a different storage path, and has a different blind spot when parts of the laptop or cluster fail.

```mermaid
flowchart LR
  subgraph Producers["1. Signal producers"]
    Apps["Rust, OCR, Nginx, Traefik, Infra"]
    Envoy["Envoy sidecars (15090)"]
    Host["Fedora host & helper scripts"]
    Kube["K3s kubelet & controllers"]
  end

  subgraph Collect["2. Collection & parsing"]
    Vec["Vector DaemonSet (pfa-system)"]
    Prom["Prometheus + kube-state-metrics (pfa)"]
    NE["node-exporter (pfa-system)"]
    Jrn["systemd-journald (host)"]
  end

  subgraph Store["3. Storage"]
    VL["VictoriaLogs (7d / 2Gi PVC)"]
    TSDB["Prometheus TSDB (2Gi PVC)"]
    PG["PostgreSQL & Redis (live state)"]
    API["K3s API / host journal"]
  end

  subgraph Consume["4. Query, view & notify"]
    Graf["Grafana (5 dashboards)"]
    Rules["Unified Alerting (4 groups, 1m)"]
    CLI["kubectl & journalctl"]
    CP["UI-managed contact point"]
  end

  Apps -->|"stdout/stderr"| Vec
  Vec -->|"gzip JSONLine"| VL
  Vec -->|"pfa_log_errors_total"| Prom
  Apps -->|"mTLS scrapes"| Prom
  Envoy -->|"plaintext 15090"| Prom
  Host --> NE --> Prom
  Host --> Jrn --> CLI
  Kube -->|"cAdvisor + API"| Prom
  Kube --> API --> CLI
  VL --> Graf
  TSDB --> Graf
  Prom --> TSDB
  PG -->|"Direct plugins"| Graf
  Graf --> Rules
  Rules -. "UI policy" .-> CP
```

Every signal follows a strict path: producer → collection/parsing → storage → query → dashboard or alert. Notice that Vector bridges logs into metrics (`pfa_log_errors_total`), Grafana queries PostgreSQL and Redis directly alongside Prometheus and VictoriaLogs, and host/control-plane logs never leave the Fedora node.

## The five signal types in Varavu

| Signal | Primary producer(s) | Collection & parsing | Storage & retention | Query language / UI | Used in alerts? |
|---|---|---|---|---|---|
| **Logs** | Labeled pods (`app.kubernetes.io/part-of=personal-finance-assistant`), host systemd units, kernel | [`vector`](../../../k8s/system/vector.yaml) tails `/var/log/pods`, parses JSON/plain text, drops noise, masks PII; host stays in `journald` | [`victorialogs`](../../../k8s/infrastructure/victorialogs.yaml) (`-retentionPeriod=7d`, 2 GiB PVC); host journal (retention unverified) | LogsQL in Grafana Explore & **Logs — Investigation**; `kubectl logs` & `journalctl` | Indirectly via Vector's `pfa_log_errors_total` counter (`Application error log rate high`) |
| **Metrics** | Rust services, Traefik, OCR, Envoy, RabbitMQ, Vector, CoreDNS, Argo Rollouts, `kube-state-metrics`, cAdvisor, `node-exporter` + [`laptop_metrics.py`](../../../k8s/host/laptop_metrics.py) | [`prometheus`](../../../k8s/infrastructure/prometheus.yaml) scrapes on 30s default (15s `laptop`, 5s canary Envoy) with explicit allowlists | Prometheus TSDB on 2 GiB PVC (retention flag not pinned in manifest; Prometheus default is 15d unless disk-bounded) | PromQL in Grafana Explore & 4 metric dashboards | Yes — primary source for 3 of 4 alert groups and most of `production-health` |
| **Live DB / Cache queries** | `postgres-primary` system views (`pg_stat_replication`, `pg_stat_activity`), `redis` `INFO` | Queried directly by Grafana plugins ([`grafana-datasources.yaml`](../../../k8s/config/infra/grafana-datasources.yaml)) and by Command's 60s sampler ([`dependency_metrics.rs`](../../../command-service/rust/dependency_metrics.rs)) | Live state only (no historical storage in Postgres/Redis; Command's samples land in Prometheus) | SQL (`postgres-ds`) & Redis CLI (`redis-ds`) in Grafana | Yes — Postgres lag, replica disconnect, and connection pressure rules run SQL directly |
| **Kubernetes events** | Kubelet, scheduler, Rollouts controller, ReplicaSet/StatefulSet controllers | None (no event exporter) | K3s API datastore (short default TTL, ~1 hour; unverified live) | `kubectl get events` / `kubectl describe` | No (alerts infer failures from pod readiness and restart counters) |
| **Distributed traces** | **Not configured** | Vector parser still maps legacy `traceId`/`spanId` JSON keys (from the retired Spring stack), and Envoy injects internal mesh headers, but no OpenTelemetry collector, Jaeger, or Tempo exists | None | None | No |

## Why trace fields look empty

In [`k8s/system/vector.yaml`](../../../k8s/system/vector.yaml), the `parse_logs` VRL transform still contains `.trace_id = string(.traceId) ?? ""` and `.span_id = string(.spanId) ?? ""`. Those lines are leftovers from the earlier Spring Boot LogstashEncoder pipeline (also visible in [`observability/vector/vector.yaml`](../../../observability/vector/vector.yaml)).

The current Rust services ([`auth-service/rust/startup.rs`](../../../auth-service/rust/startup.rs), [`command-service/rust/startup.rs`](../../../command-service/rust/startup.rs), [`query-service/rust/startup.rs`](../../../query-service/rust/startup.rs)) initialize plain `tracing_subscriber::fmt().json()` with no OpenTelemetry layer and no HTTP trace-header propagation. Seeing an empty `trace_id` is normal; do not expect trace continuity across services. See [Request correlation](request-correlation.md) for what you *can* correlate.

## End-to-end route for one alertable failure

Follow how a single backend 500 error becomes visible across signals:

1. **Producer**: `command-service` middleware ([`command-service/rust/observability.rs`](../../../command-service/rust/observability.rs)) emits a JSON line at `ERROR` (`"request failed"`, `method`, `uri`, `status`, `elapsed_ms`) and increments `http_server_requests_seconds` with `status="500"`.
2. **Proxy layer**: `edge-router` logs a JSON access line (with `RequestPath` dropped) and increments `traefik_entrypoint_requests_total{code="500"}`. Envoy records `istio_requests_total{response_code="500"}` on both source and destination proxies.
3. **Collection**:
   - Vector tails `/var/log/pods`, flattens `fields.*` into `message`, increments `pfa_log_errors_total{service="command-service"}`, and flushes a gzipped batch to VictoriaLogs within 30 seconds.
   - Prometheus scrapes `command-service`, `edge-router`, `istio-proxy`, and `vector` within their next 30-second (or 5-second canary) scrape intervals.
4. **Evaluation and display**:
   - Grafana dashboards (**Production Overview**, **System health**, **Logs — Investigation**) immediately show the spike when queried.
   - Provisioned alert rules ([`rules.yml`](../../../observability/grafana/provisioning/alerting/rules.yml)) evaluate every 1 minute and wait for their `for` pending window (`2m` for 5xx rate, `3m` for error logs) before firing through the UI-managed notification policy.

## Quick read-only signal verification

```sh
# 1. Check all Prometheus scrape targets via promtool inside the Prometheus pod
kubectl -n pfa exec deploy/prometheus -c prometheus -- \
  promtool query instant http://localhost:9090 'min by (job) (up)'

# 2. Check recent Kubernetes events in pfa
kubectl -n pfa get events --sort-by=.metadata.creationTimestamp | tail -20

# 3. Check Vector's own health (excluded from VictoriaLogs)
kubectl -n pfa-system logs ds/vector --since=10m --tail=40
```

LogsQL check in Grafana Explore (`VictoriaLogs` data source):

```text
_time:10m | stats by (service) count()
```

An illustrative result lists each active `service` label and its ingested line count over the last 10 minutes. An absent service means either it logged nothing (after noise filtering), its pod lacks `app.kubernetes.io/part-of=personal-finance-assistant`, or Vector/VictoriaLogs stopped ingesting.

## Summary

Keep each tool in its lane: use **Prometheus** to spot rates, latency, saturation, and missing targets; **VictoriaLogs** for per-request and worker errors across labeled pods; **`kubectl`** for events, pod phases, and unlabeled namespaces; **`journalctl`** for the Fedora host and K3s itself; and **PostgreSQL** to verify what actually committed. Next, inspect what the host records before Kubernetes even boots in [Host and kernel logs](host-and-kernel-logs.md).
