# Varavu monitoring

Use the [Grafana Cloud guide](cloud/README.md) for OCI dashboards and alert updates. The three [Argo CD applications](../../argocd/oci) manage the registry, data and apps. They do not install a Grafana server or monitoring agents.

| Signal | Source | First check |
|---|---|---|
| Service metrics | [Prometheus Agent](../../k8s/oci/optional/prometheus-agent.yaml) | [Expected targets](../prometheus/README.md) |
| Node resources | [Node Exporter](../../k8s/oci/optional/node-exporter.yaml) | Check the `oci-node` job |
| Pod logs | [Loki agent](../../k8s/oci/optional/loki-agent.yaml) | Compare recent Cloud logs with `kubectl logs` |
| API behavior | [Synthetic journeys](../../k8s/cluster-test/README.md) | Compare the public check with internal API results |

The [shared dashboards](dashboards) and [provisioning sources](provisioning) have corresponding [rendered ConfigMaps](../../k8s/config/infra). Update both when changing shared provisioning. OCI dashboard JSON and rules live in [cloud](cloud) and sync through the Grafana API.
