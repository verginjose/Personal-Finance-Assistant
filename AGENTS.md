# Working on Varavu

- Rust entry points live in auth-service, command-service and query-service under rust/. Run Cargo checks from the affected service directory. Preserve HTTP contracts across the edge router and clients.
- Production runs on single-node OCI K3s (`k8s/oci/` and `argocd/oci/`). No Istio service mesh is deployed.
- For a new service call, check both endpoints in `k8s/apps/network-policies.yaml` and any OCI-specific egress rules in `k8s/oci/apps/`.
- Observability runs on Grafana Cloud via `k8s/oci/optional/{loki-agent,prometheus-agent,node-exporter}.yaml` and `observability/grafana/cloud/`. Check Prometheus targets and actual service requests after a rollout. Pod readiness alone cannot verify routing.
- Manifests are plain YAML (no Kustomize). Argo CD (`argocd/oci/`) tracks `master` across `k8s/apps`, `k8s/infrastructure`, and `k8s/oci/registry`. Validate with `python3 -B scripts/varavu parity`.
- Keep local credentials, kubeconfigs, unsealed secrets and unrelated files out of commits. Preserve user changes.
