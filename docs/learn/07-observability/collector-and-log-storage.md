[Understand Varavu](../README.md) / [Previous · Signal map](README.md) / [Next · Grafana](grafana-and-alerts.md)

# Where does a line from Command end up?

In Kubernetes the [Vector DaemonSet](../../../k8s/system/vector.yaml) reads node files under /var/log/pods. It sends selected, masked records to [VictoriaLogs](../../../k8s/infrastructure/victorialogs.yaml) in the pfa namespace. Vector itself runs in pfa-system.

```mermaid
flowchart TD
  CRI[Container log files] --> Parse[Parse and normalize]
  Parse --> Noise[Drop routine noise]
  Noise --> Mask[Mask sensitive fields]
  Mask --> Batch[Compressed JSON lines]
  Batch --> Store[VictoriaLogs 9428]
  Noise --> Errors[ERROR only]
  Errors --> Counter[Vector metrics 9090]
```

Only pods labelled `app.kubernetes.io/part-of=personal-finance-assistant` enter this source. The exclude_self filter also drops Vector itself and events before PFA_LOG_START_TIME. Check these conditions first when an infrastructure pod is absent.

## Follow a line

A Rust log may contain fields.message and fields.status. The parser flattens these into the message and keeps a timestamp fallback. Plain text uses level detection. A matching Cloudflare client cancellation is classified as WARN. Other connector errors can remain ERROR. This distinction matters because only ERROR increments the service-labelled counter.

The noise filter excludes routine health checks. The masking transform targets bearer strings, emails, password fields and stream tickets. It operates on the message and cannot guarantee that arbitrary payloads are safe. Keep sensitive data out of the producer.

The HTTP sink sends gzip batches of up to 1,048,576 bytes with a 30-second timeout for filling a batch. Service, pod, compose_project and container identify the stream. In Kubernetes compose_project carries the namespace. In Grafana Explore select VictoriaLogs and try this bounded LogsQL example.

```text
_time:5m service:="command-service" level:="ERROR" | stats count()
```

An illustrative count of 3 means three matching stored lines. Retries can generate multiple lines per request. Empty results can reflect a filter, ingestion delay or the wrong service label. Compare with local logs and the Vector pod's own output, which is excluded from its collection path.

## What survives a restart?

The Vector data directory uses emptyDir. A replacement pod can lose checkpoints. The configuration declares no durable disk buffer for the HTTP sink. Backpressure and rotated source files can cause gaps during a prolonged outage. Re-reading files can duplicate records. The sink health check is disabled, so readiness alone cannot prove ingestion.

VictoriaLogs requests a 2 GiB volume mounted at /victoria-logs-data and sets seven-day retention. Capacity can constrain that window. Compare stored volume growth over a day with host disk-write counters. Compression, compaction and other workloads make physical writes differ from message bytes.

The [ClickHouse schema](../../../observability/clickhouse/init/02_logs.sql) describes a separate MergeTree table with daily partitions and four-day expiry. Its SQL does not query this Kubernetes sink. [Compose Vector](../../../observability/vector/vector.yaml) starts with Docker labels, so always check the environment first.
