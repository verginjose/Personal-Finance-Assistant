[Understand Varavu](../README.md) / [Previous · Validation](../08-flows/live-sync-validation.md) / [Next · Log storage](collector-and-log-storage.md)

# Where should I look when an update disappears?

Start with a UTC time window, the affected screen and a synthetic action. A metric tells you how often something happened. Logs can explain an individual failure. Kubernetes events describe scheduling and container lifecycle. The database holds the business result.

```mermaid
flowchart LR
  Pods[Container output] --> V[Vector]
  V --> VL[VictoriaLogs]
  V -->|Error counters| P[Prometheus]
  Apps[Scrape endpoints] --> P
  P --> G[Grafana]
  VL --> G
  G --> R[Alert rules]
  R -. UI policy .-> Contact[Contact point]
  K[Kubernetes events] --> CLI[kubectl]
  Host[Host services] --> J[Journal]
```

Kubernetes logs use [Vector and VictoriaLogs](collector-and-log-storage.md). For metrics, check [scrape targets](prometheus-and-exporters.md). For graphs, use the [dashboard and alert index](grafana-and-alerts.md). The manifests do not establish a continuous distributed trace. A populated trace field in one log line says nothing about propagation through a queue.

## First checks

Use an authorized test context. Inspect logs locally and redact ticket URLs, authorization headers, identities and financial details before sharing.

```sh
journalctl --list-boots
journalctl -b -1 -u k3s --utc -n 40 --no-pager
journalctl -k --since '10 minutes ago' --utc -n 40 --no-pager
kubectl -n pfa get events --sort-by=.metadata.creationTimestamp | tail -20
kubectl -n pfa get pods
kubectl -n pfa logs deployment/command-service -c command-service --since=5m --tail=40
```

For a restarted pod, set POD to its actual name and check the prior container. Inspect the sidecar only on an injected pod.

```sh
kubectl -n pfa logs "$POD" -c command-service --previous --tail=40
kubectl -n pfa logs "$POD" -c istio-proxy --since=5m --tail=40
```

If no previous boot appears, the journal may have rotated or lack persistent storage. A deleted pod can disappear from kubectl while its collected lines remain searchable. A log query can miss a line during batching.

## Work a missed Dinner update

1. Verify A can still read group 42. If a primary read reports ₹500, inspect B's write response and any 409 first.
2. If the primary reports ₹700 but a normal read returns ₹500, inspect [replication](../04-data/read-after-write.md). If both return ₹700, compare the actual view request and response generation.
3. When no request followed the write, check stream heartbeats, reconnects, change cursor and per-process queue drops. Compare both Command instances only in a deployment that has two.
4. Compare the [notification handler](../../../frontend/js/utils/notifications-center.js) with the silent change handler. No self-notice is expected. Verify recovery by repeating the edit and deletion without reloading.

A sample Prometheus expression is `min by (job) (up)`. A value of 0 indicates at least one known target for that job failed its scrape. An absent series may mean failed discovery. Check the [scrape configuration](../../../k8s/config/infra/prometheus-config.yaml) before concluding a service is down. Live query results and delivery destinations were unavailable for this guide.
