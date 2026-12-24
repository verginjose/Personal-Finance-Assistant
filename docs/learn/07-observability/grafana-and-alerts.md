[Understand Varavu](../README.md) / [Previous · Log storage](collector-and-log-storage.md) / [Back to the signal map](README.md)

# Why did a red graph produce no alert?

A dashboard displays queries. Grafana evaluates separate rules, waits for a condition to persist and applies notification policies. A failed scrape, missing data, a paused rule and a muted destination are different failure modes.

```mermaid
flowchart LR
  Source[Data source] --> Panel[Dashboard panel]
  Source --> Eval[Rule evaluation]
  Eval --> Pending[Pending duration]
  Pending --> Firing[Firing]
  Firing --> Policy[Grouping and silences]
  Policy --> Receiver[Contact point]
```

For example, when a workload disappears, compare the time range and labels in the Health dashboard with the Metrics endpoint unavailable rule. Inspect the expression in the [source rules](../../../observability/grafana/provisioning/alerting/rules.yml) and the [rendered ConfigMap](../../../k8s/config/infra/grafana-alerting.yaml). A target that disappeared can leave no series. A target returning errors can still produce a series with value zero.

## Pick a dashboard

These are the checked-in [data sources](../../../k8s/config/infra/grafana-datasources.yaml). Open the linked JSON to inspect the queries and variables. Compare identical UTC ranges before drawing conclusions across panels.

- [Data — Overview](../../../observability/grafana/dashboards/data-explorer.json) uses PostgreSQL, Redis. Start with **Database size** and **Connections used / limit**.
- [Finance Assistant — Production Overview](../../../observability/grafana/dashboards/finance-assistant.json) uses Prometheus. Start with **Backend services with all scrapes up / 4** and **Incoming requests / min**.
- [Varavu — System health](../../../observability/grafana/dashboards/health.json) uses PostgreSQL, Prometheus. Start with **Public website and APIs** and **Application replica shortfall**.
- [Istio • Service traffic](../../../observability/grafana/dashboards/istio.json) uses Prometheus. Start with **Inbound requests per second** and **Transport security • requests per second**.
- [Laptop — Temperature & resources](../../../observability/grafana/dashboards/laptop.json) uses Prometheus. Start with **Exporter** and **Hottest core**.
- [Logs — Investigation](../../../observability/grafana/dashboards/logs-explorer.json) uses VictoriaLogs. Start with **Matched lines** and **Errors**.
- [Pods — App, CI & Infrastructure](../../../observability/grafana/dashboards/pods.json) uses Prometheus. Start with **CPU used (cores)** and **Memory used**.
- [Postgres — Health & Diagnostics](../../../observability/grafana/dashboards/postgres-debug.json) uses PostgreSQL, Prometheus, VictoriaLogs. Start with **Database size** and **Connections used / limit**.
- [Redis — Health & Diagnostics](../../../observability/grafana/dashboards/redis-debug.json) uses Prometheus, Redis, VictoriaLogs. Start with **Used memory** and **Connected clients**.

## Follow the rule state

Each table comes from a rendered rule group. Pending is how long the condition must hold. The two state columns describe missing data and an evaluation error. Check live rule history for overrides.

### production-http-and-errors · every 1m

| Rule | Pending | No data | Error | Severity |
|---|---|---|---|---|
| Metrics endpoint unavailable | 2m | Alerting | Error | critical |
| Istio upstream routing failures | 2m | OK | Error | warning |
| Ready workload missing Envoy target | 2m | OK | Error | warning |
| edge-router HTTP 5xx rate high | 2m | OK | Error | critical |
| edge-router HTTP 4xx rate high | 5m | OK | Error | warning |
| Backend API HTTP 5xx rate high | 2m | OK | Error | critical |
| Backend API HTTP 4xx rate high | 5m | OK | Error | warning |
| Application error log rate high | 3m | OK | Error | warning |
| edge-router upstream p99 latency high | 5m | OK | Error | warning |

### production-pods · every 1m

| Rule | Pending | No data | Error | Severity |
|---|---|---|---|---|
| Application pod availability low | 2m | OK | Error | critical |
| Infrastructure pod availability low | 2m | OK | Error | critical |
| Repeated container restarts in pod | 1m | OK | Error | warning |
| Pod memory usage high | 5m | OK | Error | warning |
| Pod CPU usage high | 5m | OK | Error | warning |

### production-laptop-host · every 1m

| Rule | Pending | No data | Error | Severity |
|---|---|---|---|---|
| Laptop CPU temperature high | 2m | OK | Error | critical |
| Laptop NVMe sustained high temperature | 0s | OK | Error | critical |
| Laptop NVMe SMART warning | 0s | OK | Error | critical |
| Laptop NVMe new errors or thermal events | 0s | OK | Error | warning |
| Laptop NVMe SMART data stale | 2m | OK | Error | warning |
| Laptop RAM temperature high | 2m | OK | Error | warning |
| Laptop sustained thermal throttling | 3m | OK | Error | warning |
| Laptop memory usage high | 5m | OK | Error | warning |
| Laptop disk space low | 5m | OK | Error | critical |
| Laptop battery low while discharging | 2m | OK | Error | warning |

### production-health · every 1m

| Rule | Pending | No data | Error | Severity |
|---|---|---|---|---|
| Public route check failed | 2m | Alerting | Error | critical |
| Postgres replication lag high | 5m | Alerting | Error | critical |
| Postgres replica disconnected | 2m | Alerting | Error | critical |
| Postgres connection pressure | 5m | Alerting | Error | warning |
| Redis memory pressure | 5m | Alerting | Error | warning |
| Redis evictions detected | 2m | OK | Error | warning |
| RabbitMQ backlog growing | 10m | Alerting | Error | warning |
| Outbox processing delayed | 0s | OK | Error | critical |
| Laptop CPU busy | 10m | Alerting | Error | warning |
| Process using a full CPU core | 15m | OK | Error | warning |
| Laptop AC disconnected | 2m | Alerting | Error | warning |
| Host collector missing or stale | 2m | Alerting | Error | warning |
| Postgres backup missing or overdue | 2m | Alerting | Error | critical |
| Redis or outbox sampling failed | 2m | Alerting | Error | warning |

## Verify delivery without sending a test alert

In Grafana Alerting, inspect the rule history for a firing and subsequent recovery. Match its labels to the notification policy, group interval and mute timings. Check active silences and the selected contact point's delivery history. Record only the destination type and redacted delivery status.

The repository intentionally omits contact points and the default policy. Actual recipients, grouping intervals, planned downtime and recovery notifications remain unknown here. A silence suppresses matching notifications while evaluation continues. A paused rule stops evaluating. Check both before treating silence as recovery.
