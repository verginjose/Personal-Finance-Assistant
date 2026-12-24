[Understand Varavu](../README.md) / [07 · Observability](README.md) / [Previous · Database and queue logs](database-and-queue-logs.md) / [Next · Prometheus and exporters](prometheus-and-exporters.md)

# Where does a line from Command end up?

In Kubernetes the [Vector DaemonSet](../../../k8s/system/vector.yaml) reads node files under `/var/log/pods`. It parses, filters, masks, and ships compressed JSON lines to [VictoriaLogs](../../../k8s/infrastructure/victorialogs.yaml) in the `pfa` namespace, while exporting an error counter for Prometheus. Vector itself runs in `pfa-system` (exempt from Baseline Pod Security Admission so it can mount `/var/log/pods` read-only as UID 0).

```mermaid
flowchart TD
  CRI["/var/log/pods (part-of=personal-finance-assistant)"] --> Excl["exclude_self (drop vector & before PFA_LOG_START_TIME)"]
  Excl --> Parse["parse_logs (JSON / regex / service rules)"]
  Parse --> Noise["filter_noise (drop probes & known spam)"]
  Noise --> Mask["mask_pii (Bearer, email, password, ticket=)"]
  Mask --> Batch["HTTP sink (gzip JSONLine, 1 MiB / 30s batch)"]
  Batch --> Store["VictoriaLogs (pfa:9428, 7d / 2 GiB PVC)"]
  Noise --> Errors["filter_errors (level == ERROR)"]
  Errors --> Counter["log_to_metric (pfa_log_errors_total :9090)"]
```

Only pods labelled `app.kubernetes.io/part-of=personal-finance-assistant` enter this source. The `exclude_self` filter also drops Vector itself (`app != "vector"`) and any event older than `PFA_LOG_START_TIME` (optional ConfigMap `pfa-log-reset-checkpoint` used after a production reset so old kubelet files cannot repopulate VictoriaLogs). Check those two conditions first whenever a pod is absent from Grafana Logs.

## Follow a line through Vector's transforms

1. **Stream metadata (`parse_logs`)**: Vector sets `service` (`pod_labels.app`), `pod` (`pod_name`), `compose_project` (`pod_namespace` in Kubernetes!), `container` (`container_name`), plus `logger` and `thread`.
2. **Rust JSON vs plain text (`parse_logs`)**:
   - Rust services emit JSON with an RFC 3339 string `timestamp` and nested `fields.*`. Vector saves the kubelet timestamp as a fallback, parses the string timestamp, and flattens **only** `fields.message`, `fields.method`, `fields.uri`, `fields.status`, `fields.elapsed_ms`, and `fields.error` into `.message`, then runs `del(.fields)`. Any other Rust structured field (such as `id` or `user`) is dropped here.
   - Plain-text logs (Nginx, Uvicorn/OCR, Registry, PostgreSQL, Redis, RabbitMQ) use a case-insensitive regex to extract a level token, normalized into five dashboard labels (`TRACE`/`DEBUG`/`INFO`/`WARN`/`ERROR`/`FATAL`, mapping `WARNING→WARN`, `NOTICE`/`LOG→INFO`, `CRITICAL`/`PANIC→FATAL`).
   - Service-specific level overrides prevent noisy alerts:
     - `cloudflared`: `ERR` lines become `ERROR`, except client cancellations (`context canceled`, `stream ... canceled by remote with error code 0`), which are downgraded to `WARN`.
     - `cluster-test`: classified by leading tag (`ERROR `, `FAIL `, `FAILED STEP `, `SLOW `, `MISSING `, Python `Traceback` → `ERROR`; `WARN `, `RETRY ` → `WARN`; `HTTP `, `PASS ` → `INFO`) so expected 4xx test payloads do not trigger error alerts.
     - `grafana`: Prometheus `context canceled` and `/apis/quotas.grafana.app/` `501` downgrade to `WARN`.
     - `registry`: `HEAD` `404` `blob unknown`/`manifest unknown` downgrades to `INFO`.
     - `ci-runner`: `BrokerServer` `CancellationToken` socket exception downgrades to `INFO`.
3. **Noise filtering (`filter_noise`)**: Drops routine probes (`kube-probe`, `GET /health`, `actuator/health`, `actuator/prometheus`, `GET /v2/`), registry duplicate `"response completed"` and TCP-probe `"TLS handshake error from"`, MinIO `"Detected GOMAXPROCS"`, Grafana duplicate `"plugin xychart is already registered"`, and Command/Query `"Received internal cache evict request"`.
4. **PII masking (`mask_pii`)**: Regex-redacts `Bearer <token>`, email addresses, `"password":"..."`, and `ticket=...` query strings on `.message`. It cannot guarantee that arbitrary custom fields or payloads are safe—keep sensitive data out of producers. Note also that `filter_errors` taps `filter_noise` directly (to count errors), so `pfa_log_errors_total` exposes only the `service` label and never message text.

## Batching, buffering, backpressure, and restarts

| Mechanism | Configured setting in [`k8s/system/vector.yaml`](../../../k8s/system/vector.yaml) | Operational consequence |
|---|---|---|
| **Sink protocol** | HTTP `http://victorialogs.pfa.svc.cluster.local:9428/insert/jsonline` with `compression: gzip`, `newline_delimited` JSON | Stream fields are `service,pod,compose_project,container`; `_msg_field=message`; `_time_field=timestamp` |
| **Batching** | `max_bytes: 1048576` (1 MiB), `timeout_secs: 30` | A new log line can take up to **30 seconds** to appear in VictoriaLogs under low traffic |
| **Buffering & retries** | Default in-memory buffer (no `buffer.type: disk` configured); default Vector HTTP retry behavior on 5xx/network errors | Backpressure during a prolonged VictoriaLogs outage stalls ingestion and drops lines in memory if Vector restarts or OOMs (512 MiB limit) |
| **Checkpoints** | `/var/lib/vector` mounted on `emptyDir: {}` | Replacing the Vector pod loses file read checkpoints; Vector may re-read unrotated kubelet files (creating duplicates) or miss already-rotated files |
| **Sink health check** | `healthcheck.enabled: false` | Vector starts and stays Ready even if VictoriaLogs is unreachable; readiness alone cannot prove ingestion |

## VictoriaLogs storage, schema, and retention

[`k8s/infrastructure/victorialogs.yaml`](../../../k8s/infrastructure/victorialogs.yaml) runs `victoriametrics/victoria-logs:v1.56.0` as a single-replica StatefulSet with:
- `-storageDataPath=/victoria-logs-data` on a **2 GiB** `ReadWriteOnce` PVC
- `-retentionPeriod=7d`
- `-memory.allowedPercent=60` (against a 256 MiB container limit)
- `-loggerLevel=WARN`

VictoriaLogs indexes streams by the four `_stream_fields` (`service`, `pod`, `compose_project`, `container`) and full-text tokenizes `_msg`. In Grafana Explore select `VictoriaLogs` and try a bounded LogsQL query:

```text
_time:5m service:="command-service" level:="ERROR" | stats count()
```

An illustrative count of `3` means three matching stored lines. Retries can generate multiple lines per request; empty results can reflect a noise filter, up to 30 seconds of batching delay, the wrong `service` label, or an unlabeled pod. Compare with `kubectl logs` and with Vector's own logs (which are excluded from VictoriaLogs):

```sh
kubectl -n pfa-system logs ds/vector --since=15m --tail=50
kubectl -n pfa logs statefulset/victorialogs --since=15m --tail=50
```

## Historical ClickHouse vs active VictoriaLogs

The repository still contains [the ClickHouse log schema](../../../observability/clickhouse/init/02_logs.sql) (`MergeTree`, daily partitions, `ORDER BY (service, level, timestamp)`, 4-day TTL) and legacy ClickHouse comments/sealed secrets (`k8s/sealed/clickhouse-secrets*.yaml`). **ClickHouse is historical and inactive in the K3s stack**: both [`k8s/system/vector.yaml`](../../../k8s/system/vector.yaml) and [`observability/vector/vector.yaml`](../../../observability/vector/vector.yaml) (Docker Compose) ship exclusively to **VictoriaLogs** (`:9428/insert/jsonline`). Do not use ClickHouse SQL to query live Kubernetes logs, and note that [Compose Vector](../../../observability/vector/vector.yaml) uses `docker_logs` labels rather than `kubernetes_logs` (and lacks the `ticket=` regex present in K3s Vector).

## Summary

Vector turns raw `/var/log/pods` streams from labeled pods into searchable, masked VictoriaLogs streams plus `pfa_log_errors_total` error counters. Remember its three operational boundaries: unlabeled pods and Vector itself are excluded, `/var/lib/vector` uses `emptyDir` with no disk buffer, and VictoriaLogs retains 7 days within a 2 GiB PVC. Next, inspect how numerical metrics are scraped in [Prometheus and exporters](prometheus-and-exporters.md).
