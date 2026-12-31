# Varavu on K3s

Use the [OCI deployment runbook](oci/README.md) and [OCI release procedure](../scripts/README.md#release).

## OCI

| Argo CD source | Workloads |
|---|---|
| [Registry](oci/registry) | Private container registry and local-path storage |
| [Data](oci/data) | PostgreSQL primary and Redis |
| [Apps](oci/apps) | Edge Deployment, Auth, Command and Query Rollouts, [synthetic CronJob](cluster-test/README.md) |

The [Argo CD applications](../argocd/oci) track `master`. They enable self-healing and disable automatic pruning. Check for leftover resources after removals.

Check changes from the repository root.

```bash
kubectl kustomize k8s/apps >/dev/null
for layer in registry data apps; do
  kubectl kustomize "k8s/oci/$layer" >/dev/null
done
./scripts/varavu parity
```

Service configuration and image digests live in [apps](apps). For a new connection, check source egress and destination ingress in [network-policies.yaml](apps/network-policies.yaml) and the [OCI rules](oci/apps). The data and registry overlays filter out base resources such as the broker, runner and registry garbage collector.

The [OCI tunnel manifest](oci/optional/cloudflared.yaml) is outside automated sync. Route the API hostname to `http://edge-router.pfa.svc.cluster.local:8080` after data verification. The [monitoring agents](oci/optional) are also managed separately. Worker hosting, R2 buckets, CloudAMQP and Modal remain external.
