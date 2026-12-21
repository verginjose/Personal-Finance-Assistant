# Working on Varavu

- Rust entry points live in auth-service, command-service and query-service under rust/. Run Cargo checks from the affected service directory. Preserve HTTP contracts across the edge router and clients.
- The Kubernetes deployment uses Istio sidecars. Keep injection opt-in. Follow [the mesh runbook](argocd/istio/README.md) for bootstrap, verification and rollback.
- For a new service call check both endpoints in k8s/apps/network-policies.yaml and the destination service account rules in k8s/apps/mesh-policies.yaml. Match the source identity to its Deployment and mesh-accounts.yaml. Preserve the frontend ingress exception.
- Maintain both observability sources and rendered ConfigMaps in k8s/config/infra. Check Prometheus targets and actual service requests after a rollout. Pod readiness alone cannot verify routing.
- Render application changes with `kubectl kustomize k8s/apps`. With an authorized cluster, also run `kubectl apply --dry-run=server -k k8s/apps`. Argo CD tracks master. The standalone chart applications use argocd/istio/install.sh.
- Keep local credentials, kubeconfigs, unsealed secrets and unrelated files out of commits. Preserve user changes.
