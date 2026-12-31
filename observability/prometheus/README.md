# OCI Prometheus targets

The optional [Prometheus Agent](../../k8s/oci/optional/prometheus-agent.yaml) scrapes every 30 seconds and sends metrics to Grafana Cloud with `runtime="oci"` and `cluster="varavu-oci"`. Its init container renders the destination from the `pfa/grafana-cloud-metrics` Secret with keys `url`, `username` and `token`.

| Job | Service port | Path |
|---|---|---|
| auth-service | 9090 | `/actuator/prometheus` |
| command-service | 8081 | `/actuator/prometheus` |
| query-service | 8084 | `/actuator/prometheus` |
| edge-router | 9090 | `/metrics` |
| oci-node | 9100 | `/metrics` on [node-exporter](../../k8s/oci/optional/node-exporter.yaml) in `pfa-system` |

After a rollout, query `up{runtime="oci",cluster="varavu-oci"}` in Grafana Cloud. Compare the returned jobs with the table and verify fresh samples with value 1. A missing series needs investigation even if every visible target is up. Check agent logs, Service ports, DNS and network policies. Verify a real request through the public API separately.

The [shared scrape configuration](prometheus.yml) and [rendered ConfigMap](../../k8s/config/infra/prometheus-config.yaml) are separate from the OCI agent. Keep the shared pair synchronized when editing them. See [Grafana Cloud](../grafana/cloud/README.md) for dashboards and alerts.
