[Understand Varavu](../README.md) / [07 · Observability](README.md) / [Previous · Prometheus and exporters](prometheus-and-exporters.md) / [Next · Delivery and admin logs](delivery-and-admin-logs.md)

# Why did a red graph produce no alert?

A dashboard displays ad-hoc queries. Grafana evaluates separate alert rules every minute, waits for a condition to persist through its pending window, and routes firing alerts through UI-managed notification policies and silences. A failed scrape, missing data (`noDataState`), a paused rule, disabled state history, and a muted destination are distinct failure modes.

```mermaid
flowchart LR
  Source["Data source (Prometheus / Postgres)"] --> Panel["Dashboard panel"]
  Source --> Eval["Rule evaluation (1m)"]
  Eval --> Pending["Pending duration (for)"]
  Pending --> Firing["Firing state"]
  Firing --> Policy["Notification policy & silences (UI)"]
  Policy --> Receiver["Contact point (not in git)"]
```

For example, when a workload disappears, compare the time range and labels in **Varavu — System health** with the **Metrics endpoint unavailable** rule. Inspect the expression in both the [source rules](../../../observability/grafana/provisioning/alerting/rules.yml) and the [rendered ConfigMap](../../../k8s/config/infra/grafana-alerting.yaml). A target that disappeared can leave no series (`noDataState`), whereas a target returning errors can still produce a series with value `0`.

## Pick a dashboard

These are the five checked-in dashboards and four provisioned [data sources](../../../k8s/config/infra/grafana-datasources.yaml) (`Prometheus` default, `VictoriaLogs`, `Postgres` read-only on primary, and `Redis` standalone). Compare identical UTC ranges before drawing conclusions across panels.

- [Finance Assistant — Production Overview](../../../observability/grafana/dashboards/finance-assistant.json) uses `Prometheus`. Start with **Backend services with all scrapes up / 4** and **Incoming requests / min**.
- [Varavu — System health](../../../observability/grafana/dashboards/health.json) (default home dashboard at `/d/pfa-health`) uses `PostgreSQL` and `Prometheus`. Start with **Public website and APIs** and **Application replica shortfall**.
- [Laptop — Temperature & resources](../../../observability/grafana/dashboards/laptop.json) uses `Prometheus`. Start with **Exporter** and **Hottest core**.
- [Logs — Investigation](../../../observability/grafana/dashboards/logs-explorer.json) uses `VictoriaLogs`. Start with **Matched lines** and **Errors**.
- [Pods — App, CI & Infrastructure](../../../observability/grafana/dashboards/pods.json) uses `Prometheus`. Start with **CPU used (cores)** and **Memory used**.

## Follow the rule state

Each table comes from the provisioned rule groups in [`rules.yml`](../../../observability/grafana/provisioning/alerting/rules.yml) and [`grafana-alerting.yaml`](../../../k8s/config/infra/grafana-alerting.yaml). **Pending** is how long the condition must hold (`for`). The **No data** and **Error** columns govern missing samples and evaluation failures.

### `production-http-and-errors` · every 1m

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

### `production-pods` · every 1m

| Rule | Pending | No data | Error | Severity |
|---|---|---|---|---|
| Application pod availability low | 2m | OK | Error | critical |
| Infrastructure pod availability low | 2m | OK | Error | critical |
| Repeated container restarts in pod | 1m | OK | Error | warning |
| Pod memory usage high | 5m | OK | Error | warning |
| Pod CPU usage high | 5m | OK | Error | warning |

### `production-laptop-host` · every 1m

| Rule | Pending | No data | Error | Severity |
|---|---|---|---|---|
| Laptop CPU temperature elevated | 2m | OK | Error | warning |
| Laptop CPU temperature high | 2m | OK | Error | critical |
| Laptop GPU temperature elevated | 2m | OK | Error | warning |
| Laptop GPU temperature high | 2m | OK | Error | critical |
| Laptop NVMe sustained elevated temperature | 0s | OK | Error | warning |
| Laptop NVMe sustained high temperature | 0s | OK | Error | critical |
| Laptop NVMe SMART warning | 0s | OK | Error | critical |
| Laptop NVMe new errors or thermal events | 0s | OK | Error | warning |
| Laptop NVMe SMART data stale | 2m | OK | Error | warning |
| Laptop RAM temperature high | 2m | OK | Error | warning |
| Laptop RAM temperature critical | 2m | OK | Error | critical |
| Laptop sustained thermal throttling | 3m | OK | Error | warning |
| Laptop memory usage high | 5m | OK | Error | warning |
| Laptop disk space low | 5m | OK | Error | critical |
| Laptop battery low while discharging | 2m | OK | Error | warning |

### `production-health` · every 1m

| Rule | Pending | No data | Error | Severity |
|---|---|---|---|---|
| Public route check failed | 2m | Alerting | Error | critical |
| Postgres replication lag high | 5m | Alerting | Error | critical |
| Postgres replica disconnected | 5m | Alerting | Error | critical |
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
| Varavu Cluster Test failed or overdue | 1m | Alerting | Error | warning |
| Redis or outbox sampling failed | 2m | Alerting | Error | warning |

## Verify delivery without sending a test alert

1. **Check live alert state in Prometheus and Grafana**: [`k8s/infrastructure/grafana.yaml`](../../../k8s/infrastructure/grafana.yaml) sets `GF_UNIFIED_ALERTING_STATE_HISTORY_ENABLED=false` (to cut SQLite write amplification on Btrfs/NVMe), so historical alert state transitions are **not** stored inside Grafana's SQLite database. Instead, check the current state of rules in Grafana Alerting UI and inspect Prometheus's `grafana_alerting_alerts` series over time:
   ```promql
   grafana_alerting_alerts{job="grafana"}
   ```
2. **Check Grafana's own error logs** (remember `GF_LOG_LEVEL=warn`, so routine evaluations are quiet, but failed webhook/Telegram deliveries log warnings or errors):
   ```text
   _time:1h service:="grafana" ("alert" OR "notif" OR "webhook" OR level:="ERROR")
   ```
3. **Check policies, silences, and egress**: In Grafana Alerting UI, match the rule's labels to the default notification policy, mute timings, and active silences. Also verify Grafana's NetworkPolicy egress (`TCP 443` to `0.0.0.0/0` in [`k8s/apps/network-policies.yaml`](../../../k8s/apps/network-policies.yaml)) and CoreDNS resolution if an external contact point (such as Telegram) fails to receive deliveries.

The repository intentionally omits contact points and the default notification policy so tokens and chat IDs stay out of git. Actual recipients, grouping intervals, mute timings, and delivery status remain **unverified** in git and must be checked live in Grafana. Never fire an external test notification unless explicitly authorized; use read-only UI inspection, `grafana_alerting_alerts`, and Grafana logs first.

## Summary

A red dashboard panel does not guarantee an alert notification: check `No data` behavior, `Pending` windows, paused rules, active silences, `grafana_alerting_alerts`, and Grafana's own `WARN`/`ERROR` logs—and remember that Grafana's local alert state history is turned off to protect the NVMe drive. Next, follow how builds, rollouts, backups, and monitoring itself leave trails in [Delivery and admin logs](delivery-and-admin-logs.md).
