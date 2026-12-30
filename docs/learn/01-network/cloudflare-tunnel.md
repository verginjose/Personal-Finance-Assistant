[Network](README.md) / OCI connector

# Public API routing

The external Worker serves the web interface. Its API origin is `api.verginjose.cloud`. Keep the [OCI connector](../../../k8s/a1/optional/cloudflared.yaml) outside automatic sync until cutover. Provision its token directly for the A1 cluster. A sealed secret from the retired laptop cluster will not work.

The origin route must reach `http://edge-router.pfa.svc.cluster.local:8080`. Verify [connector egress](../../../k8s/a1/apps/tunnel-egress.yaml) and the [A1 ingress patch](../../../k8s/a1/apps/kustomization.yaml). Check authentication, a read and a private receipt download before declaring the route healthy.

The Worker and R2 remain separate Cloudflare services. The laptop does not run a tunnel pod.
