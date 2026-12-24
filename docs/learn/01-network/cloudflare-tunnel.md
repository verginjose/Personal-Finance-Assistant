[Understand Varavu](../README.md) / [Network](README.md) / [Previous · DNS and TLS](dns-and-tls.md) · [Next · Wi-Fi, NAT, and conntrack](wifi-nat-conntrack.md)

# How does Cloudflare Tunnel publish Varavu from a laptop without opening router ports?

Your laptop sits behind a residential router performing NAT (Network Address Translation), and its Wi-Fi IP changes whenever you move networks or your ISP (Internet Service Provider) renews DHCP (Dynamic Host Configuration Protocol). Instead of exposing an inbound port on your router or maintaining dynamic DNS, Varavu runs an optional `cloudflared` Deployment inside namespace `pfa` ([k8s/optional/cloudflared.yaml](../../../k8s/optional/cloudflared.yaml)). `cloudflared` dials **outward** from the cluster to Cloudflare's global edge, establishes persistent encrypted tunnel connections, and then acts as a local reverse proxy inside Kubernetes when Cloudflare sends public HTTP (Hypertext Transfer Protocol) requests back down those connections.

```mermaid
sequenceDiagram
  participant User as Browser / Android
  participant CF as Cloudflare Edge (443)
  participant Access as Cloudflare Access (Zero Trust)
  participant CFD as cloudflared pod (pfa)
  participant Front as frontend svc (pfa:80)
  participant Traefik as K3s Traefik (kube-system:80)

  Note over CFD,CF: Tunnel setup (initiated OUTBOUND by cloudflared)
  CFD->>CF: Outbound QUIC UDP/7844 (fallback TCP/7844) + HTTPS 443 control
  CF-->>CFD: Authenticated tunnel active (remote ingress rules downloaded)

  Note over User,Front: Public app request (verginjose.cloud)
  User->>CF: HTTPS GET https://verginjose.cloud/api/query/health
  CF->>CFD: Multiplexed request over existing tunnel
  CFD->>Front: Plaintext HTTP GET http://frontend:80/api/query/health (Host: verginjose.cloud)
  Front-->>CFD: HTTP 200 JSON
  CFD-->>CF: Multiplexed response
  CF-->>User: HTTPS 200 JSON

  Note over User,Traefik: Operator UI request (grafana / argocd)
  User->>CF: HTTPS GET https://grafana.verginjose.cloud/
  CF->>Access: Enforce email/SSO policy
  Access-->>CF: Allowed
  CF->>CFD: Multiplexed request over same tunnel
  CFD->>Traefik: Plaintext HTTP GET http://traefik.kube-system.svc.cluster.local:80 (Host: grafana.verginjose.cloud)
  Traefik-->>CFD: Proxied Grafana response
  CFD-->>User: HTTPS response
```

The critical distinction is **who initiates the transport connection**. Physically, `cloudflared` is always the client at the WAN boundary (outbound UDP/TCP `7844` and TCP `443`); logically, it serves HTTP requests to two internal targets depending on the public hostname: `frontend:80` for the Varavu app and K3s Traefik (`traefik.kube-system.svc.cluster.local:80`) for operator UIs (`grafana.verginjose.cloud` and `argocd.verginjose.cloud`).

## What lives in Git vs what lives in the Cloudflare dashboard

`cloudflared` is **optional** and **outside Argo CD** (`k8s/optional/cloudflared.yaml` is applied via `./k8s/apply.sh --with-cloudflared` or `./k8s/pipeline.sh` when `cloudflared-secrets` exists; see [k8s/README.md](../../../k8s/README.md)).

| Piece | Where it lives | Details |
|---|---|---|
| Pod Deployment & security posture | [k8s/optional/cloudflared.yaml](../../../k8s/optional/cloudflared.yaml) | Image `cloudflare/cloudflared:2026.12.2` (digest-pinned), `replicas: 1`, `args: ["tunnel", "--no-autoupdate", "run"]`, non-root UID/GID `65532`, `readOnlyRootFilesystem: true`, `automountServiceAccountToken: false` |
| Resource limits | [k8s/optional/cloudflared.yaml](../../../k8s/optional/cloudflared.yaml) | Requests `10m` CPU / `32Mi` RAM; limits `200m` CPU / `256Mi` RAM (raised from `128Mi` after an observed `OOMKilled` during reconnect/route refresh) |
| Tunnel token | SealedSecret -> `cloudflared-secrets` (`CLOUDFLARE_TUNNEL_TOKEN`) | Reloaded automatically via `secret.reloader.stakater.com/reload: "cloudflared-secrets"` |
| Egress firewall | [k8s/apps/network-policies.yaml](../../../k8s/apps/network-policies.yaml) (`cloudflared-egress`) | Allows only: `app: frontend` TCP `80`; `kube-system` TCP `80` and `8000` (K3s Traefik); `0.0.0.0/0` UDP `7844`, TCP `7844`, TCP `443` (plus shared `allow-dns-egress` to CoreDNS) |
| Ingress admission at `frontend` | [k8s/apps/network-policies.yaml](../../../k8s/apps/network-policies.yaml) & [mesh-policies.yaml](../../../k8s/apps/mesh-policies.yaml) | `frontend-ingress` allows `app: cloudflared` on TCP `80`; `frontend` `PeerAuthentication` marks port `80` `PERMISSIVE` so non-meshed `cloudflared` can speak plaintext HTTP |
| Public hostname routing & Access policies | Cloudflare Zero Trust dashboard (**runtime-only**) | Routes `verginjose.cloud -> http://frontend:80` (or `frontend.pfa.svc.cluster.local:80`) and `grafana.verginjose.cloud` / `argocd.verginjose.cloud -> http://traefik.kube-system.svc.cluster.local:80` behind Cloudflare Access |

> **Runtime fact requiring live Cloudflare verification:** Because `cloudflared` runs with `TUNNEL_TOKEN` (remotely managed tunnel), the exact public hostname table, protocol preference (QUIC vs HTTP/2), and Cloudflare Access policy rules are stored in the Cloudflare Zero Trust dashboard, not in this repository. Inspect the Cloudflare dashboard or `cloudflared` startup logs to verify the active remote config.

## Why operator UIs route through K3s Traefik instead of directly

As documented in [k8s/RUNBOOK.md](../../../k8s/RUNBOOK.md), [k8s/edge/ui-access.yaml](../../../k8s/edge/ui-access.yaml), and [argocd/ingress.yaml](../../../argocd/ingress.yaml):

- `grafana.verginjose.cloud` and `argocd.verginjose.cloud` each get their own root hostname because Grafana and Argo CD assume they own `/` (path prefixes break Argo CD gRPC streams without `--rootpath`).
- Pointing both hostnames at `http://traefik.kube-system.svc.cluster.local:80` lets Kubernetes `Ingress` objects in namespaces `pfa` and `argocd` control which backend service receives traffic—matching `cloudflared-egress`, which allows `cloudflared` to reach `kube-system` ports `80` and `8000` rather than opening direct egress to `grafana` or `argocd-server`.
- Both hostnames **must** sit behind a Cloudflare Access email/SSO policy before being added to the tunnel, especially `argocd.verginjose.cloud` where `argocd-server` runs with `server.insecure=true` behind TLS termination and holds cluster-admin permissions.

## Connection reuse and protocol details

- **QUIC (UDP 7844) vs HTTP/2 (TCP 7844):** `cloudflared` opens multiple redundant connections (`connIndex=0..3`) to Cloudflare edge PoPs, preferring QUIC over UDP `7844` and falling back to HTTP/2 over TCP `7844` if a hotel or corporate Wi-Fi blocks UDP. Both are permitted in `cloudflared-egress`.
- **Host header preservation:** `cloudflared` preserves `Host: verginjose.cloud` when calling `frontend:80`. That exact header flows through Nginx into Envoy, which is why `verginjose.cloud` must appear in the `forwarded-hosts` `VirtualService` ([k8s/apps/mesh-routes.yaml](../../../k8s/apps/mesh-routes.yaml)).
- **Header sanitization:** Nginx explicitly overwrites `CF-Connecting-IP ""` before proxying to `edge-router`, and `edge-router` also strips `CF-Connecting-IP` in its `sanitize` middleware ([edge-router/routes.yaml](../../../edge-router/routes.yaml)), preventing unvalidated header trust until trusted end-to-end client IP validation is enabled.
- **No `cloudflared` in default local dev:** In `docker-compose.yml`, local development normally reaches services directly on `127.0.0.1` without starting a tunnel.

## Worked example: cold-start reconnection after `./k8s/start.sh`

When the laptop boots and `./k8s/start.sh` runs:

1. K3s starts and schedules `cloudflared` in namespace `pfa`.
2. `cloudflared` reads `TUNNEL_TOKEN` from `cloudflared-secrets`, queries CoreDNS (`10.43.0.10:53` -> `1.1.1.1`/`8.8.8.8`) for Cloudflare tunnel edge addresses, and dials outbound UDP `7844`.
3. Cloudflare registers the tunnel connectors and pushes the remote ingress rules to `cloudflared`.
4. Notice in [k8s/start.sh](../../../k8s/start.sh) lines 549–557: `start.sh` probes `https://verginjose.cloud/` up to 6 times with a 5-second delay because a single probe right after pod startup can catch the brief window before tunnel registration finishes and return a transient `502`.

## Realistic failure case: `cloudflared` OOMKilled or stuck on stale DNS

Two real failure modes have appeared in this repo's history (visible right in the manifests):

1. **Memory spike on reconnect:** In [k8s/optional/cloudflared.yaml](../../../k8s/optional/cloudflared.yaml), a comment notes that a `128Mi` memory limit caused an `OOMKilled` restart and brief outage during route refresh/reconnection; the limit is now `256Mi`.
2. **Client cancellation log noise vs real errors:** When a browser closes a tab mid-request or drops an SSE stream, `cloudflared` logs `ERR` with `Incoming request ended abruptly: context canceled` or `stream ... canceled by remote with error code 0`. Vector explicitly downgrades those lines from `ERROR` to `WARN` in [k8s/system/vector.yaml](../../../k8s/system/vector.yaml) so benign browser disconnects do not trigger false alerts—while real DNS or upstream `502` errors remain `ERROR`.

## Safe read-only verification commands

```bash
export KUBECONFIG="$HOME/.kube/k3s.yaml"

# 1. Check whether the optional cloudflared Deployment is running and restart count
kubectl -n pfa get deploy,pods -l app=cloudflared -o wide

# 2. Inspect tunnel registration connections (look for "Registered tunnel connection")
kubectl -n pfa logs deploy/cloudflared --tail=40

# 3. Verify the egress NetworkPolicy allows frontend:80, kube-system:80/8000, and 7844/443
kubectl -n pfa get networkpolicy cloudflared-egress -o yaml

# 4. Probe public endpoints read-only (mirrors k8s/host/website_probe.py)
curl -s -o /dev/null -w '%{http_code} %{time_total}s\n' https://verginjose.cloud/
curl -s -o /dev/null -w '%{http_code} %{time_total}s\n' https://verginjose.cloud/api/query/health
```

Illustrative healthy `cloudflared` log snippet:

```text
INF Registered tunnel connection connIndex=0 event=0 ip=<cloudflare-edge-ip> location=<iata> protocol=quic
INF Updated to new configuration config="{\"ingress\":[...]}" version=1
```

---

Previous: [DNS and TLS](dns-and-tls.md) · Next: [Wi-Fi, NAT, and conntrack](wifi-nat-conntrack.md)
