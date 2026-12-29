[Understand Varavu](../README.md) / Network / [Next · DNS and TLS](dns-and-tls.md)

# Which network path does a request take?

A working home page verifies the static UI. To check the backend, request `/api/query/health` as well. The Worker serves assets and proxies the API to the connector on whichever deployment currently owns the tunnel.

```mermaid
flowchart LR
    Web["Browser"] --> Worker["Cloudflare Worker"]
    Worker -->|Static files| Assets["Workers Static Assets"]
    Worker -->|API| Origin["api.verginjose.cloud"]
    Origin --> Tunnel["Active tunnel connector"]
    Tunnel --> Router["edge-router:8080"]
    Router --> Auth["Auth"]
    Router --> Cmd["Command"]
    Router --> Query["Query"]
```

| Entry path | Where the API enters | What to check |
|---|---|---|
| Public OCI | Tunnel on the app VM → Compose router | `varavu oci doctor`, then the private data VM connection |
| Public Fedora Compose | Tunnel container → router on the Docker bridge | `sudo varavu doctor` and the Compose network aliases |
| Public Fedora K3s | Tunnel pod → router Service | Endpoints, [NetworkPolicy](../../../k8s/apps/network-policies.yaml) and [mesh admission](../../../k8s/apps/mesh-policies.yaml) |
| Local K3s | [Ingress](../../../k8s/edge/ingress.yaml) for `/api/` → router Service | Host rule and controller availability |
| Local development | Local web proxy or direct API listener | Configured origin and host port mapping |

The next chapters follow the K3s branch into the pod network. For the two Compose deployments, use the [platform comparison](../00-start/architecture.md#compare-the-three-platforms) to identify the corresponding containers.

## Reading order

Read these nine guides in sequence from the outer internet edge down to the in-cluster L3/L4 and L7 policy boundaries:

1. [DNS and TLS](dns-and-tls.md) — How domain names resolve and where TLS certificates terminate across Cloudflare, PostgreSQL, the OCI registry, and Istio.
2. [Cloudflare Tunnel](cloudflare-tunnel.md) — Why the laptop opens outbound connections on port 7844 instead of opening inbound router ports, and how `verginjose.cloud`, `grafana.verginjose.cloud`, and `argocd.verginjose.cloud` split.
3. [Wi-Fi, NAT, and conntrack](wifi-nat-conntrack.md) — How residential router NAT, laptop Wi-Fi roaming, Linux connection tracking (`conntrack`), and `firewalld` affect long-lived tunnels and Server-Sent Events (SSE) streams.
4. [Linux packet path](linux-packet-path.md) — Step-by-step packet traversal across `dummy0`, `veth` pairs, `cni0`, `flannel.1`, `kube-proxy`, and Envoy `iptables` redirects, contrasting same-node vs cross-node flows.
5. [CoreDNS and Kubernetes Services](coredns-services.md) — How `ndots:5`, `coredns-custom`, Tailscale MagicDNS suppression, and `ClusterIP` vs `NodePort` Services translate names to pod endpoints.
6. [Ingress and local development](ingress-and-nginx.md) — Compare local Kubernetes routing with the public Worker and the development proxy.
7. [Traefik API gateway (`edge-router`)](traefik-api.md) — Why Varavu runs a second, dedicated Traefik instance in namespace `pfa` for header sanitization, `ForwardAuth`, prefix stripping, circuit breakers, and SSE flushing.
8. [Istio and Envoy sidecars](istio-envoy.md) — Control plane (`istiod`) vs data plane (Envoy), SPIFFE identities, `PeerAuthentication`, `AuthorizationPolicy`, and why `forwarded-hosts` `VirtualService` prevents `503 UC` on `PassthroughCluster`.
9. [Kubernetes NetworkPolicies](network-policies.md) — Default-deny L3/L4 isolation across `pfa` and `pfa-system`, cross-namespace rules, CI/registry exceptions, and how `NetworkPolicy` complements Istio.

## Prerequisites and related runbooks

- Read [Architecture and service boundaries](../00-start/architecture.md) first if you are unfamiliar with Varavu's six application workloads.
- For day-to-day cluster operations and incident checklists, keep [k8s/RUNBOOK.md](../../../k8s/RUNBOOK.md), [k8s/README.md](../../../k8s/README.md), and [argocd/istio/README.md](../../../argocd/istio/README.md) open alongside these guides.
- Live runtime facts—such as your current ISP-assigned WAN IP, active Cloudflare dashboard tunnel routes, live pod IPs, and host `firewalld` state—cannot be inferred from Git alone. Each guide flags those runtime-only checks explicitly and provides read-only commands to inspect them on the host or cluster.

## Trace a failed save

1. Open the Network tab and identify the failing request. A successful `GET /` can coexist with a failing API because the Worker serves the static bundle independently.
2. Compare the public API health response with the router’s local response. If only the public call fails, check the [Worker](../../../frontend/worker.js), tunnel hostname and connector.
3. If only writes fail, follow the request to Command. A successful Query health response tests a different service. On OCI, check the private path to the database. On K3s, check the Service endpoints and the mesh policy for the calling workload.
4. If the write succeeded but the screen looks stale, follow the [summary read](../00-start/architecture.md#trace-a-stale-total) before retrying a write.

## Read-only orientation commands

```bash
export KUBECONFIG="$HOME/.kube/k3s.yaml"
kubectl -n pfa get pods,svc,ingress -o wide
kubectl -n pfa get networkpolicies,peerauthentications,authorizationpolicies,virtualservices
kubectl -n kube-system get pods -l 'app.kubernetes.io/name in (traefik,coredns)' -o wide
```

---

Next: [DNS and TLS](dns-and-tls.md)
