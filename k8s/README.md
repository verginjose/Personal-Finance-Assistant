# Varavu on K3s

Use the [OCI deployment runbook](oci/README.md) and [OCI release procedure](../scripts/README.md#release).

## OCI

| Argo CD source | Workloads |
|---|---|
| [Registry](oci/registry) | Private container registry and local-path storage |
| [Data](oci/data) | PostgreSQL primary and Redis |
| [Apps](oci/apps) | Edge router and Auth, Command and Query rollouts |

The [Argo CD applications](../argocd/oci) track `master`. Use them individually during bootstrap.

Check changes from the repository root.

```bash
kubectl kustomize k8s/apps >/dev/null
for layer in registry data apps; do
  kubectl kustomize "k8s/oci/$layer" >/dev/null
done
./scripts/varavu parity
```

The base supplies shared resources. OCI manifests select only the required workloads.

The [OCI tunnel manifest](oci/optional/cloudflared.yaml) is outside automated sync. Keep it off until the data and routing checks pass. Worker hosting, R2 buckets, CloudAMQP and Modal remain external.
