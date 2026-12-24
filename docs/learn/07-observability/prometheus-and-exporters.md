[Understand Varavu](../README.md) / [Signal map](README.md) / [Next · Dashboards](grafana-and-alerts.md)

# Does a green scrape mean Dinner reached the phone?

Prometheus periodically asks each target for numbers. A successful scrape means the exporter answered. A working notification stream also needs a valid session, a subscribed Command process, event delivery and a rendered update.

```mermaid
flowchart LR
  Pods[Pod discovery] --> Filter[Keep matching ports]
  Filter --> P[Prometheus]
  Static[Static targets] --> P
  P --> Disk[(Time series)]
  Disk --> G[Grafana]
  G --> Rules[Alert evaluation]
```

Compare the [source](../../../observability/prometheus/prometheus.yml) with the [cluster ConfigMap](../../../k8s/config/infra/prometheus-config.yaml). The default scrape and evaluation intervals are 30 seconds (`laptop` overrides to 15 seconds). Grafana's provisioned alert groups evaluate every minute.

| Job | Interval | Endpoint or source |
|---|---|---|
| argo-rollouts | 30 s | Argo Rollouts controller, /metrics |
| edge-router | 30 s | Running pod, 9090 /metrics |
| auth-service | 30 s | Running pod, 9090 /actuator/prometheus |
| command-service | 30 s | Running pod, 8081 /actuator/prometheus |
| query-service | 30 s | Running pod, 8084 /actuator/prometheus |
| ocr-service | 30 s | Running pod, 8100 /metrics |
| istio-proxy | 30 s | Envoy, 15090 /stats/prometheus |
| workload-state | 30 s | Local sidecar, 8080 /metrics |
| grafana | 30 s | Service, 3000 /metrics |
| rabbitmq | 30 s | Broker, 15692 /metrics |
| vector | 30 s | pfa-system Service, 9090 /metrics |
| kubelet-cadvisor | 30 s | Kubelet /metrics/cadvisor |
| laptop | 15 s | Named metrics port on running exporter pods |
| coredns | 30 s | CoreDNS /metrics |

The [Prometheus workload](../../../k8s/infrastructure/prometheus.yaml) mounts /prometheus and requests 2 GiB. The manifest does not pin a time retention flag. Confirm effective flags and disk use before promising a history window. Direct PostgreSQL and Redis panels use separate data sources. Check host exporter series for actual GPU or disk sensor availability.

## Try a five-minute window

Use the Prometheus data source in Grafana Explore. These examples were checked against the configuration, with live results unverified.

- `sum by (job) (up)` counts responding targets. Compare the Command count with the number of pods expected to serve streams.
- `max by (job) (scrape_duration_seconds)` shows the slowest scrape per job in seconds.
- `sum by (service) (rate(pfa_log_errors_total[5m]))` estimates matching error lines per second. A missing counter can also mean no matching lines have initialized it.

A long-lived stream distorts ordinary request-duration graphs. The Command scrape drops samples labelled with the stream URI. Inspect [active streams and queue drops](../../../command-service/rust/notifications/events.rs) separately. Check exported metric names before writing alerts. Avoid user IDs and transaction IDs in labels because every unique label set creates another time series.

If Command is missing, check pod phase, port selection, mesh certificates and target errors. If Command is up, test a synthetic edit through the gateway. Use [the browser exercise](../08-flows/live-sync-validation.md) to isolate client failures.
