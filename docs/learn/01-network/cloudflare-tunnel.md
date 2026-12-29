[Understand Varavu](../README.md) / [Network](README.md) / [Previous · DNS and TLS](dns-and-tls.md) · [Next · Wi-Fi, NAT, and conntrack](wifi-nat-conntrack.md)

# How does Cloudflare reach the active backend?

The [Worker](../../../frontend/worker.js) handles the web origin. The tunnel connects the API origin to the running backend. A connector on the OCI app VM, Fedora Compose network or K3s node opens outbound connections. Cloudflare delivers API requests over those connections. This also works behind a residential router without opening an inbound API port.

```mermaid
sequenceDiagram
  participant Browser
  participant Worker
  participant Edge as API hostname
  participant Connector as cloudflared
  participant Router as edge-router
  Connector->>Edge: Establish outbound tunnel
  Browser->>Worker: GET /
  Worker-->>Browser: Static web app
  Browser->>Worker: GET /api/query/health
  Worker->>Edge: Forward path and query string
  Edge->>Connector: Deliver request through the tunnel
  Connector->>Router: HTTP on port 8080
  Router-->>Connector: Query health result
  Connector-->>Edge: Return response
  Edge-->>Worker: API response
  Worker-->>Browser: Health JSON
```

In Compose the origin resolves through a [network alias](../../../compose.shared.yml). In K3s it resolves through the Service. The remainder of this page covers the optional K3s connector. Use [OCI operations](../06-operations/oci-compose.md#daily-operations) when the laptop is offline.

## What lives in Git vs what lives in the Cloudflare dashboard

`cloudflared` is **optional** and **outside Argo CD** (`k8s/optional/cloudflared.yaml` is applied via `./k8s/apply.sh --with-cloudflared` or `./k8s/pipeline.sh` when `cloudflared-secrets` exists; see [k8s/README.md](../../../k8s/README.md)).

| Piece | Where it lives | Details |
|---|---|---|
| Pod Deployment & security posture | [k8s/optional/cloudflared.yaml](../../../k8s/optional/cloudflared.yaml) | Image `cloudflare/cloudflared:2026.12.2` (digest-pinned), `replicas: 1`, `args: ["tunnel", "--no-autoupdate", "run"]`, non-root UID/GID `65532`, `readOnlyRootFilesystem: true`, `automountServiceAccountToken: false` |
| Resource limits | [k8s/optional/cloudflared.yaml](../../../k8s/optional/cloudflared.yaml) | Requests `10m` CPU / `32Mi` RAM; limits `200m` CPU / `256Mi` RAM (raised from `128Mi` after an observed `OOMKilled` during reconnect/route refresh) |
| Tunnel token | SealedSecret -> `cloudflared-secrets` (`CLOUDFLARE_TUNNEL_TOKEN`) | Reloaded automatically via `secret.reloader.stakater.com/reload: "cloudflared-secrets"` |
| Network access | [Network policies](../../../k8s/apps/network-policies.yaml) and [mesh policies](../../../k8s/apps/mesh-policies.yaml) | Check connector egress and gateway ingress on port 8080, then DNS and tunnel egress. |
| Public API route | Cloudflare tunnel configuration | Verify `api.verginjose.cloud` points to the active router. Operator hostnames can have separate Access policies and ingress routes. |

> **Runtime fact requiring live Cloudflare verification:** Because `cloudflared` runs with `TUNNEL_TOKEN` (remotely managed tunnel), the exact public hostname table, protocol preference (QUIC vs HTTP/2), and Cloudflare Access policy rules are stored in the Cloudflare Zero Trust dashboard, not in this repository. Inspect the Cloudflare dashboard or `cloudflared` startup logs to verify the active remote config.

## Why operator UIs route through K3s Traefik instead of directly

As documented in [k8s/RUNBOOK.md](../../../k8s/RUNBOOK.md), [k8s/edge/ui-access.yaml](../../../k8s/edge/ui-access.yaml), and [argocd/ingress.yaml](../../../argocd/ingress.yaml):

- `grafana.verginjose.cloud` and `argocd.verginjose.cloud` each get their own root hostname because Grafana and Argo CD assume they own `/` (path prefixes break Argo CD gRPC streams without `--rootpath`).
- Pointing both hostnames at `http://traefik.kube-system.svc.cluster.local:80` lets Kubernetes `Ingress` objects in namespaces `pfa` and `argocd` control which backend service receives traffic—matching `cloudflared-egress`, which allows `cloudflared` to reach `kube-system` ports `80` and `8000` rather than opening direct egress to `grafana` or `argocd-server`.
- Both hostnames **must** sit behind a Cloudflare Access email/SSO policy before being added to the tunnel, especially `argocd.verginjose.cloud` where `argocd-server` runs with `server.insecure=true` behind TLS termination and holds cluster-admin permissions.

## Connection reuse and protocol details

- **QUIC (UDP 7844) vs HTTP/2 (TCP 7844):** `cloudflared` opens multiple redundant connections (`connIndex=0..3`) to Cloudflare edge PoPs, preferring QUIC over UDP `7844` and falling back to HTTP/2 over TCP `7844` if a hotel or corporate Wi-Fi blocks UDP. Both are permitted in `cloudflared-egress`.
- **Host header:** The Worker sets the upstream host to `api.verginjose.cloud`. Verify the tunnel’s origin settings if the backend receives an unexpected host.
- **Identity:** The [API router](../../../edge-router/routes.yaml) sanitizes caller-supplied identity headers before forwarding requests to Auth.
- **Local development:** A request sent directly to the local API skips Cloudflare.

## Worked example: cold-start reconnection after `./k8s/start.sh`

When the laptop boots and `./k8s/start.sh` runs:

1. K3s starts and schedules `cloudflared` in namespace `pfa`.
2. `cloudflared` reads `TUNNEL_TOKEN` from `cloudflared-secrets`, queries CoreDNS (`10.43.0.10:53` -> `1.1.1.1`/`8.8.8.8`) for Cloudflare tunnel edge addresses, and dials outbound UDP `7844`.
3. Cloudflare registers the tunnel connectors and pushes the remote ingress rules to `cloudflared`.
4. Check the public API as well as the static site. A successful asset fetch can precede tunnel registration.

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

# 3. Check network policy for edge-router:8080, DNS and tunnel egress.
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
