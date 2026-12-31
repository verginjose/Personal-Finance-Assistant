# Network

[All sections](../README.md) · [Previous](../00-start/README.md) · [Next](../02-host-and-k3s/README.md)

A browser request to `https://verginjose.cloud/api/query/health` passes through the [Worker](../../../frontend/worker.js), `api.verginjose.cloud`, the [Cloudflare Tunnel connector](../../../k8s/oci/optional/cloudflared.yaml) and the [Traefik router](../../../edge-router/README.md). The connector targets `edge-router.pfa.svc.cluster.local:8080`. Kubernetes DNS resolves internal Service names. No Istio sidecars participate.

For a new call, check the Service port and selectors, then inspect both ends in [base policies](../../../k8s/apps/network-policies.yaml). Review [OCI patches](../../../k8s/oci/apps/kustomization.yaml), [tunnel egress](../../../k8s/oci/apps/tunnel-egress.yaml) and [Command external access](../../../k8s/oci/apps/external.yaml). Command uses TCP 443 for HTTPS and 5671 for AMQPS.

If the public check fails, compare it with an internal [synthetic journey](../../../k8s/cluster-test/README.md). An internal success narrows the search to the public route and differences between the requests.

## Background reading

Some chapters describe earlier deployments. Use the [OCI runbook](../../../k8s/oci/README.md) for current operating instructions.

- [Cloudflare tunnel](cloudflare-tunnel.md)
- [CoreDNS and Kubernetes Services](coredns-services.md)
- [DNS and TLS](dns-and-tls.md)
- [Web hosting and API ingress](ingress-and-nginx.md)
- [Istio and Envoy (historical)](istio-envoy.md)
- [Linux packet path](linux-packet-path.md)
- [Network policies](network-policies.md)
- [Traefik API](traefik-api.md)
- [Wi-Fi, NAT and conntrack (historical)](wifi-nat-conntrack.md)
