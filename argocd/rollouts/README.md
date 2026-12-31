# Application rollouts on OCI

[Argo CD](../oci/apps.yaml) reconciles `k8s/oci/apps` from `master`. Argo Rollouts manages [Auth](../../k8s/apps/auth-service.yaml), [Command](../../k8s/apps/command-service.yaml) and [Query](../../k8s/apps/query-service.yaml). The [edge router](../../k8s/apps/edge-router.yaml) uses a Kubernetes Deployment. The Worker and Modal publish separately.

Each backend uses the canary strategy with one replica, `maxSurge: 1` and `maxUnavailable: 0`. There are no weighted steps or Prometheus analysis gates. The node needs capacity for an extra pod during replacement. A pending replacement can leave the old version serving requests.

## Verification

The [installer](install.sh) installs the controller and CRDs during bootstrap. After [promoting an image](../../scripts/README.md#release), check the cluster context and inspect the running revision.

```sh
kubectl -n argocd get applications
kubectl -n pfa get rollouts.argoproj.io
kubectl -n pfa rollout status deployment/edge-router
kubectl -n pfa get pods -o wide
kubectl -n pfa get events --sort-by=.metadata.creationTimestamp
```

Compare running image IDs with the promoted digests. Check [Prometheus targets](../../observability/prometheus/README.md), then exercise sign-in, a read, a write and a receipt download through the public hostname. If a release fails, inspect readiness and scheduling events. To revert an image through Git, confirm the previous digest is still available and compatible with the current schema before reverting the promotion.
