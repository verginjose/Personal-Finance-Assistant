[Understand Varavu](../README.md) / Network / [Next · DNS and TLS](dns-and-tls.md)

# How does a packet reach a Varavu pod and return safely?

Every user action in Varavu crosses two distinct topologies at the same time: a **logical HTTP (Hypertext Transfer Protocol) path** between application components and a **physical packet path** across Wi-Fi, NAT (Network Address Translation), Linux virtual interfaces, kernel netfilter rules, and Envoy sidecar proxies. Understanding both layers lets you pinpoint whether a broken screen is a DNS (Domain Name System) issue, a firewall drop, an Nginx header mismatch, a Traefik route rule, an Istio mTLS (mutual Transport Layer Security) rejection, or a Kubernetes `NetworkPolicy` block.

```mermaid
flowchart LR
  subgraph Logical["Logical HTTP path (public web)"]
    Client["Browser (HTTPS)"] --> CF["Cloudflare Edge (TLS 1.3)"]
    CF --> Tunnel["cloudflared (pfa)"]
    Tunnel --> Front["frontend Nginx (pfa:80)"]
    Front --> Edge["edge-router Traefik (pfa:8080)"]
    Edge --> Auth["auth-service (pfa:8082)"]
    Edge --> Cmd["command-service (pfa:8081)"]
    Edge --> Qry["query-service (pfa:8084)"]
  end

  subgraph Physical["Physical transport boundaries"]
    W["Outbound QUIC/TCP 7844"] --> NAT["Home router NAT + Fedora Wi-Fi"]
    NAT --> Veth["veth / cni0 / iptables (10.42.0.0/16)"]
    Veth --> Sidecar["Envoy sidecars (STRICT mTLS)"]
  end

  Tunnel -. "initiated outward via" .-> W
  Front -. "travels inside" .-> Veth
  Edge -. "authenticated by" .-> Sidecar
```

The top subgraph shows the logical request sequence for a public browser hitting `https://verginjose.cloud`: TLS terminates at Cloudflare, `cloudflared` forwards plaintext HTTP inside the cluster to `frontend:80`, Nginx proxies `/api/` to `edge-router:8080`, and `edge-router` calls `auth-service`, `command-service`, or `query-service`. The bottom subgraph highlights that the physical transport runs in reverse at the WAN edge (the laptop initiates outbound connections to Cloudflare so no home router port forwarding is required) and crosses Linux virtual Ethernet pairs (`veth`), the `cni0` bridge, kernel packet filters, and Envoy sidecars inside the single-node K3s host.

## Four ways traffic enters Varavu

Not every request follows the public Cloudflare path. Compare which layers each entry path crosses:

| Entry path | Client & origin | First cluster listener | TLS termination | Crosses `frontend` Nginx? | Crosses `edge-router`? | Status in repo |
|---|---|---|---|---|---|---|
| Public web | Browser at `https://verginjose.cloud` | `cloudflared` pod (outbound tunnel) | Cloudflare Edge | Yes (`http://frontend:80`) | Yes (`/api/*`) | Optional (`k8s/optional/cloudflared.yaml`); Cloudflare dashboard config is external |
| Android app | Capacitor WebView (`https://mobile.verginjose.cloud`) | `cloudflared` pod via public API origin | Cloudflare Edge | Yes (CORS headers in `frontend/nginx.conf`) | Yes (`/api/*`) | Mobile config in [capacitor.config.json](../../../mobile/capacitor.config.json) |
| Local K3s Ingress | Browser or `curl` at `http://finance.local` | K3s Traefik Ingress (`kube-system`, port 80) | None (plaintext local) | Yes ([ingress.yaml](../../../k8s/edge/ingress.yaml)) | Yes (`/api/*`) | Default in K3s via `k8s/edge/` |
| Local port-forward | Browser at `http://localhost:3001` | `kubectl` -> K3s API server -> kubelet -> pod loopback | K3s API TLS tunnel | Yes (`svc/frontend` 3001:80) | Yes (`Host: localhost` mapped to `127.0.0.1` for Envoy) | Started by [start.sh](../../../k8s/start.sh) |
| Local Docker Compose | Browser on host | Docker port mapping on `127.0.0.1` | None (local dev) | Yes (`docker-compose.yml`) | Yes (`finance-network` bridge) | Separate dev stack; no Istio, K3s Ingress, or `NetworkPolicy` |

## Reading order

Read these nine guides in sequence from the outer internet edge down to the in-cluster L3/L4 and L7 policy boundaries:

1. [DNS and TLS](dns-and-tls.md) — How domain names resolve and where TLS certificates terminate across Cloudflare, PostgreSQL, the OCI registry, and Istio.
2. [Cloudflare Tunnel](cloudflare-tunnel.md) — Why the laptop opens outbound connections on port 7844 instead of opening inbound router ports, and how `verginjose.cloud`, `grafana.verginjose.cloud`, and `argocd.verginjose.cloud` split.
3. [Wi-Fi, NAT, and conntrack](wifi-nat-conntrack.md) — How residential router NAT, laptop Wi-Fi roaming, Linux connection tracking (`conntrack`), and `firewalld` affect long-lived tunnels and Server-Sent Events (SSE) streams.
4. [Linux packet path](linux-packet-path.md) — Step-by-step packet traversal across `dummy0`, `veth` pairs, `cni0`, `flannel.1`, `kube-proxy`, and Envoy `iptables` redirects, contrasting same-node vs cross-node flows.
5. [CoreDNS and Kubernetes Services](coredns-services.md) — How `ndots:5`, `coredns-custom`, Tailscale MagicDNS suppression, and `ClusterIP` vs `NodePort` Services translate names to pod endpoints.
6. [Ingress and Nginx](ingress-and-nginx.md) — The role of K3s's built-in Traefik Ingress controller versus `frontend` Nginx static hosting, Android CORS, SSE proxy tuning, and the `$mesh_host` mapping.
7. [Traefik API gateway (`edge-router`)](traefik-api.md) — Why Varavu runs a second, dedicated Traefik instance in namespace `pfa` for header sanitization, `ForwardAuth`, prefix stripping, circuit breakers, and SSE flushing.
8. [Istio and Envoy sidecars](istio-envoy.md) — Control plane (`istiod`) vs data plane (Envoy), SPIFFE identities, `PeerAuthentication`, `AuthorizationPolicy`, and why `forwarded-hosts` `VirtualService` prevents `503 UC` on `PassthroughCluster`.
9. [Kubernetes NetworkPolicies](network-policies.md) — Default-deny L3/L4 isolation across `pfa` and `pfa-system`, cross-namespace rules, CI/registry exceptions, and how `NetworkPolicy` complements Istio.

## Prerequisites and related runbooks

- Read [Architecture and service boundaries](../00-start/architecture.md) first if you are unfamiliar with Varavu's six application workloads.
- For day-to-day cluster operations and incident checklists, keep [k8s/RUNBOOK.md](../../../k8s/RUNBOOK.md), [k8s/README.md](../../../k8s/README.md), and [argocd/istio/README.md](../../../argocd/istio/README.md) open alongside these guides.
- Live runtime facts—such as your current ISP-assigned WAN IP, active Cloudflare dashboard tunnel routes, live pod IPs, and host `firewalld` state—cannot be inferred from Git alone. Each guide flags those runtime-only checks explicitly and provides read-only commands to inspect them on the host or cluster.

## Quick worked orientation

Suppose a browser on mobile data loads `https://verginjose.cloud/` and then creates a transaction (`POST /api/command/transactions`). The HTML and JavaScript bundle stops at `frontend` Nginx after crossing Cloudflare and `cloudflared`. The `POST` request continues past Nginx through Envoy mTLS to `edge-router:8080`, triggers an internal `ForwardAuth` check to `auth-service:8082/internal/verify`, and finally reaches `command-service:8081/command/transactions` after `strip-api` removes `/api`.

## Common failure boundary check

When a request fails with HTTP `502` or `503`, resist guessing—identify which layer returned the status code first:

- **Cloudflare branded 502/530 page**: tunnel disconnected or `cloudflared` cannot reach `frontend:80` / K3s Traefik.
- **Nginx 502 Bad Gateway**: `frontend` could not connect to `edge-router:8080` (check `edge-router` readiness, `NetworkPolicy`, or Istio `forwarded-hosts`).
- **Envoy 503 with `UC` (Upstream Connection termination)**: sidecar rejected plaintext or fell through to `PassthroughCluster`.
- **Traefik 503 from `edge-router`**: circuit breaker tripped (`command-breaker`, `query-breaker`, `auth-breaker`) or backend pod unready.

## Read-only orientation commands

```bash
export KUBECONFIG="$HOME/.kube/k3s.yaml"
kubectl -n pfa get pods,svc,ingress -o wide
kubectl -n pfa get networkpolicies,peerauthentications,authorizationpolicies,virtualservices
kubectl -n kube-system get pods -l 'app.kubernetes.io/name in (traefik,coredns)' -o wide
```

---

Next: [DNS and TLS](dns-and-tls.md)
