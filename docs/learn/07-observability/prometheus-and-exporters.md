[Understand Varavu](../README.md) / [07 · Observability](README.md) / [Previous · Collector and log storage](collector-and-log-storage.md) / [Next · Grafana and alerts](grafana-and-alerts.md)

# Does a green scrape mean Dinner reached the phone?

Prometheus periodically asks each target for numbers. A successful scrape (`up == 1`) means the exporter answered. A working notification stream also needs a valid session, a subscribed Command process, Redis Pub/Sub delivery, and a rendered update on the device.

```mermaid
flowchart LR
  Pods["Pod discovery (pfa & pfa-system)"] --> Filter["Keep running pods & matching ports"]
  Filter -->|"mTLS or plaintext"| P["Prometheus + workload-state sidecar"]
  Static["Static targets (Rollouts, Grafana, RabbitMQ, Vector, CoreDNS)"] --> P
  P --> Disk[("TSDB on 2 GiB PVC")]
  Disk --> G["Grafana"]
  G --> Rules["Alert evaluation (1m)"]
```

Compare the [source configuration](../../../observability/prometheus/prometheus.yml) with the [cluster ConfigMap](../../../k8s/config/infra/prometheus-config.yaml)—keep both in sync whenever you change scrapes. The default scrape and evaluation intervals are **30 seconds** (`laptop` overrides to **15 seconds**, and `istio-proxy` accelerates to **5 seconds** with a 4-second timeout on pods labelled `release-track=canary`). Grafana's provisioned alert groups evaluate every minute.

## Scrape jobs and transport

| Job | Interval | Transport & auth | Endpoint or source | Key filtering / relabeling |
|---|---|---|---|---|
| `argo-rollouts` | 30 s | Plaintext static | `argo-rollouts-metrics.argo-rollouts.svc.cluster.local:8090/metrics` | Keeps `rollout_info(_replicas_(desired\|available))?` |
| `edge-router` | 30 s | HTTPS mTLS (Istio SPIFFE cert, `insecure_skip_verify: true`) | Running pod, port 9090 `/metrics` | Keeps `traefik_(service_requests_total\|service_request_duration_seconds_bucket\|entrypoint_requests_total)` |
| `auth-service` | 30 s | HTTPS mTLS (Istio cert) | Running pod, port 9090 `/actuator/prometheus` | Adds `revision` label from `rollouts-pod-template-hash` |
| `command-service` | 30 s | HTTPS mTLS (Istio cert) | Running pod, port 8081 `/actuator/prometheus` | Adds `revision`; drops `uri=/notifications/stream`; exports `pfa_redis_*`, `outbox_*`, `sse.*` |
| `query-service` | 30 s | HTTPS mTLS (Istio cert) | Running pod, port 8084 `/actuator/prometheus` | Adds `revision`; exports `pfa_query_replica_wait_seconds` |
| `ocr-service` | 30 s | HTTPS mTLS (Istio cert) | Running pod, port 8100 `/metrics` | Exports `ocr_job_duration_seconds{mode,outcome}` |
| `istio-proxy` | 30 s (5 s canary) | Plaintext (NetworkPolicy-restricted) | Running injected pods, port 15090 `/stats/prometheus` | Keeps `istio_requests_total`, `istio_tcp_sent_bytes_total`, and destination `istio_request_duration_milliseconds_bucket` |
| `workload-state` | 30 s | Loopback HTTP | Local `kube-state-metrics` sidecar, `127.0.0.1:8080/metrics` | Scoped to `pfa` Deployments, StatefulSets, Pods, CronJobs (explicit allowlist) |
| `grafana` | 30 s | Plaintext static | `grafana:3000/metrics` | Keeps `grafana_alerting_alerts` only |
| `rabbitmq` | 30 s | Plaintext static | `rabbitmq:15692/metrics` | Keeps `rabbitmq_queue_messages_ready` only |
| `vector` | 30 s | Plaintext static (`honor_timestamps: false`) | `vector.pfa-system.svc.cluster.local:9090/metrics` | Exposes `pfa_log_errors_total{service}` |
| `kubelet-cadvisor` | 30 s | HTTPS with ServiceAccount bearer token | Node kubelet `/metrics/cadvisor` | Keeps selected `container_*` series in `pfa`, `pfa-system`, `istio-system` |
| `laptop` | 15 s | Plaintext pod discovery | `laptop-metrics` DaemonSet in `pfa-system` (`:9100`) | Keeps selected `node_*` and `laptop_*` hardware, filesystem, SMART, backup, and website probe metrics |
| `coredns` | 30 s | Plaintext static | `kube-dns.kube-system.svc.cluster.local:9153/metrics` | Keeps DNS latency, response codes, cache misses, proxy duration |

The [Prometheus workload](../../../k8s/infrastructure/prometheus.yaml) runs with a certificate-only Istio sidecar (`OUTPUT_CERTS: /etc/istio-output-certs`, inbound/outbound interception disabled so scrapes hit pod IPs directly using rotating mTLS certs), mounts `/prometheus` on a **2 GiB** PVC, and sets `GOMEMLIMIT=384MiB` under a 512 MiB limit. The manifest does **not** pin `--storage.tsdb.retention.time` or `--storage.tsdb.retention.size` (Prometheus defaults to 15 days unless disk space constrains it). Confirm effective runtime flags and disk usage before promising a history window. Direct PostgreSQL and Redis panels in Grafana use separate data sources rather than Prometheus exporters.

## Try a five-minute window

Use the `Prometheus` data source in Grafana Explore (or `promtool query instant` inside the Prometheus pod). These examples are verified against the scrape config; live cluster outputs were unverified.

- `sum by (job) (up)` — counts responding targets. Compare `command-service`, `auth-service`, and `query-service` counts against their expected 2 replicas (or 1 in `k8s/home-safe`).
- `max by (job) (scrape_duration_seconds)` — shows the slowest scrape per job in seconds.
- `sum by (service) (rate(pfa_log_errors_total[5m]))` — estimates matching `ERROR` log lines per second from Vector. A missing series can mean zero error lines have initialized that counter since Vector started.
- `sum by (outcome) (rate(pfa_query_replica_wait_seconds_count[5m]))` — tracks read-your-writes replica wait vs primary fallback outcomes.

A long-lived SSE stream distorts ordinary request-duration graphs, so the `command-service` scrape drops samples labelled `uri="/notifications/stream"`. Inspect [active streams and queue drops](../../../command-service/rust/notifications/events.rs) separately. Always keep labels low-cardinality (avoid user IDs, group IDs, or transaction IDs in metric labels because every unique label tuple creates a new time series).

If Command is missing from `up`, check pod phase, port selection, Istio certificates (`15012` discovery egress), and NetworkPolicy rules. If Command is up, test a synthetic edit through the gateway and use [the live-sync browser validation](../08-flows/live-sync-validation.md) to isolate client failures.

## Summary

Prometheus covers 14 tightly filtered scrape jobs across the mesh, host, and control-plane proxies while keeping TSDB memory and disk bounded for a single laptop. Use `up`, `scrape_duration_seconds`, Envoy `istio_requests_total`, and dependency gauges (`pfa_redis_*`, `outbox_*`, `laptop_*`) together before concluding a feature works. Next, see how Grafana turns these series and VictoriaLogs into dashboards and alerts in [Grafana and alerts](grafana-and-alerts.md).
