# Varavu on K3s

For laptop development use the [local overlays](local/apps) and [local K3s guide](../scripts/README.md#local-k3s). For production use the [A1 deployment runbook](a1/README.md) and [OCI release procedure](../scripts/README.md#release).

## OCI A1

| Argo CD source | Workloads |
|---|---|
| [Registry](a1/registry) | Private container registry and local-path storage |
| [Data](a1/data) | PostgreSQL primary and Redis |
| [Apps](a1/apps) | Edge router and Auth, Command and Query rollouts |

The [Argo CD applications](../argocd/a1) track `master`. Use them individually during bootstrap. The old Fedora root Application includes local CI and additional infrastructure and must stay off A1.

Check changes from the repository root.

```bash
kubectl kustomize k8s/apps >/dev/null
for layer in registry data apps; do
  kubectl kustomize "k8s/a1/$layer" >/dev/null
done
./scripts/varavu parity
```

The base supplies shared resources. A1 overlays select only the required workloads. Mesh injection stays opt-in. See the [mesh runbook](../argocd/istio/README.md) before enabling it.

The [OCI tunnel manifest](a1/optional/cloudflared.yaml) is outside automated sync. Keep it off until the data and routing checks pass. Worker hosting, R2 buckets, CloudAMQP and Modal remain external.

The old laptop scripts are retained for migration reference only. Do not use them for A1 installation or recovery.
