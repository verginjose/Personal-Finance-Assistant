# Observability

[All sections](../README.md) · [Previous](../06-operations/README.md) · [Next](../08-flows/README.md)

Start with the failing request and its timestamp. Compare [synthetic checks](../../../k8s/cluster-test/README.md), Kubernetes state and [Grafana Cloud](../../../observability/grafana/cloud/README.md).

| Symptom | First checks |
|---|---|
| Public health fails while internal API calls succeed | Worker forwarding, API hostname, tunnel connector and edge ingress |
| Sign-in fails | Auth logs, PostgreSQL connectivity and Redis availability |
| Writes succeed but receipts stall | Command logs, CloudAMQP queues and Modal wake or execution errors |
| Dashboard stops updating | [Agent targets](../../../observability/prometheus/README.md), remote write and query labels |
| Release stalls | [Rollout status](../../../argocd/rollouts/README.md#verification), pod events and node capacity |

```sh
kubectl -n pfa get pods
kubectl -n pfa get events --sort-by=.metadata.creationTimestamp
kubectl -n pfa logs -l app=command-service --prefix --since=15m
```

The [optional agents](../../../k8s/oci/optional) send metrics and pod logs to Grafana Cloud. Confirm collection before relying on a dashboard. Redact personal data, cookies and tokens before sharing logs.

## Background reading

Some chapters describe earlier deployments. Use the [OCI runbook](../../../k8s/oci/README.md) for current operating instructions.

- [Application logs](application-logs.md)
- [Collector and log storage](collector-and-log-storage.md)
- [Database and queue logs](database-and-queue-logs.md)
- [Delivery and admin logs](delivery-and-admin-logs.md)
- [Grafana and alerts](grafana-and-alerts.md)
- [Grafana cloud](grafana-cloud.md)
- [Host and kernel logs](host-and-kernel-logs.md)
- [K3s and container logs](k3s-and-container-logs.md)
- [Network and proxy logs](network-and-proxy-logs.md)
- [Prometheus and exporters](prometheus-and-exporters.md)
- [Request correlation](request-correlation.md)
- [Retention privacy and cost](retention-privacy-and-cost.md)
- [Signal map](signal-map.md)
- [Synthetic cluster test](synthetic-cluster-test.md)
- [Troubleshooting labs](troubleshooting-labs.md)
