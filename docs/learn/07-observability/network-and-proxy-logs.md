[Understand Varavu](../README.md) / [07 · Observability](README.md) / [Previous · K3s and container logs](k3s-and-container-logs.md) / [Next · Application logs](application-logs.md)

# Which proxy saw the request, and why did it return 502, 503, or 504?

A public request crosses up to five network hops before reaching a Rust handler: **Cloudflare edge** → **`cloudflared`** → **`frontend` (Nginx)** → **`edge-router` (Traefik)** → **Envoy sidecars (Istio mTLS)**. Each hop logs differently—and two critical enforcement layers (**Envoy access logs** and **Kubernetes NetworkPolicy drops**) produce **no per-request log lines at all** in the checked-in manifests.

```mermaid
flowchart LR
  Client["Browser or Android"] --> CF["Cloudflare Edge (external)"]
  CF -->|"QUIC/TCP 7844"| CFD["cloudflared (pfa)"]
  CFD -->|"HTTP :80 (PERMISSIVE)"| FE["frontend Nginx + Envoy"]
  FE -->|"mTLS :8080"| ER["edge-router Traefik + Envoy"]
  ER -->|"mTLS ForwardAuth :8082"| Auth["auth-service + Envoy"]
  ER -->|"mTLS :8081 / :8084"| Svc["command / query + Envoy"]
  K3sIng["K3s Traefik Ingress (kube-system)"] -. "finance.local & grafana" .-> FE
  DNS["CoreDNS (kube-system)"] -. "UDP/TCP 53" .-> ER
```

The diagram shows the live traffic path from [`k8s/apps/network-policies.yaml`](../../../k8s/apps/network-policies.yaml), [`k8s/apps/mesh-policies.yaml`](../../../k8s/apps/mesh-policies.yaml), and [`k8s/apps/mesh-routes.yaml`](../../../k8s/apps/mesh-routes.yaml). Local access to `finance.local` or `grafana.verginjose.cloud` also passes through K3s's built-in Traefik Ingress in `kube-system` ([`k8s/edge/ingress.yaml`](../../../k8s/edge/ingress.yaml), [`k8s/edge/ui-access.yaml`](../../../k8s/edge/ui-access.yaml)).

## Visibility at every network hop

| Hop | Access logs enabled? | What is logged / dropped | Collected by Vector? | How to inspect |
|---|---|---|---|---|
| **Cloudflare Edge** | Managed externally (not in repo) | Ray ID, WAF/Access blocks, edge 52x/530 errors — exact retention **unknown** | No | Cloudflare dashboard (external) |
| **`cloudflared`** ([`cloudflared.yaml`](../../../k8s/a1/optional/cloudflared.yaml)) | Connector errors & tunnel lifecycle | Plain-text `ERR` / `WRN` / `INF` lines; Vector downgrades client cancels (`context canceled`, `stream ... canceled by remote with error code 0`) from `ERROR` to `WARN` and masks `ticket=` | Yes (`service:="cloudflared"`) | `_time:15m service:="cloudflared" level:in("WARN","ERROR")` |
| **CoreDNS** ([`coredns-custom.yaml`](../../../k8s/infrastructure/coredns-custom.yaml)) | **Query logs off**; `errors` enabled on Tailscale NXDOMAIN block | Error lines + Prometheus metrics (`coredns_dns_responses_total`, latency buckets, cache misses) | Logs: **No** (`kube-system` unlabeled); Metrics: Yes | `kubectl -n kube-system logs -l k8s-app=kube-dns --since=15m` |
| **K3s Ingress Traefik** (`kube-system`) | Depends on K3s node defaults (**unknown** from repo) | Ingress routing for `finance.local` and `grafana.verginjose.cloud` | **No** (`kube-system` unlabeled) | `kubectl -n kube-system logs -l app.kubernetes.io/name=traefik --since=15m` |
| **`frontend` Nginx** ([`frontend/nginx.conf`](../../../frontend/nginx.conf)) | **Yes** (`pfa_access` format) | Logs `$remote_addr [$time_local] "$request_method $uri $server_protocol" $status $body_bytes_sent` — uses `$uri` so query strings (`?ticket=...`) are excluded; error log captures upstream timeouts/refusals | Yes (`service:="frontend"`, `container:="frontend"`) | `_time:15m service:="frontend" container:="frontend" (" 502 " OR " 503 " OR " 504 " OR "upstream")` |
| **`edge-router` Traefik** ([`edge-router/traefik.yaml`](../../../edge-router/traefik.yaml)) | **Yes** (JSON `accessLog` + `log` at `INFO`) | Explicitly drops all headers (`defaultMode: drop`) plus `RequestPath`, `RequestLine`, `RequestAddr`, `ClientAddr`, `ClientHost`; keeps status, router/service name, duration | Yes (`service:="edge-router"`, `container:="edge-router"`) | `_time:15m service:="edge-router" container:="edge-router" ("DownstreamStatus\":5" OR "level\":\"error")` |
| **Envoy sidecar (`istio-proxy`)** ([`istiod.yaml`](../../../argocd/istio/istiod.yaml)) | **Disabled** (`meshConfig.accessLogFile` is not set) | Only Envoy operational warnings/errors appear in logs; per-request failures appear in Prometheus (`istio_requests_total` with `response_flags`) | Operational logs: Yes (`container:="istio-proxy"`); Metrics: Yes (`istio-proxy` job) | PromQL on `istio_requests_total{response_flags!=""}` and `kubectl -n pfa logs <pod> -c istio-proxy` |
| **`istiod` & `istio-cni-node`** (`istio-system`) | Control-plane logs only | xDS push errors, certificate signing/rotation, webhook errors | **No** (`istio-system` unlabeled) | `kubectl -n istio-system logs deploy/istiod --since=15m` |
| **Kubernetes NetworkPolicy** ([`network-policies.yaml`](../../../k8s/apps/network-policies.yaml)) | **Disabled** (K3s kube-router enforces silently) | Blocked packets are dropped silently at L3/L4 with zero log output | No | Inspect manifests + `kubectl -n pfa get networkpolicy` |

> **Important**: Envoy per-request access logs are **not configured** in [`argocd/istio/istiod.yaml`](../../../argocd/istio/istiod.yaml). Do not expect to find individual HTTP requests in `container:="istio-proxy"` logs—use Envoy's Prometheus `response_flags` metrics instead.

## How to tell failure modes apart

Five very different problems can look identical from a browser screenshot. Use this table to separate them fast:

| Root cause | What the browser / client sees | What `cloudflared` / `frontend` / `edge-router` log | What Envoy metrics (`istio_requests_total`) show | How to confirm |
|---|---|---|---|---|
| **Client cancellation** (tab closed, phone slept, SSE reconnect) | Request aborted locally | `cloudflared`: `Incoming request ended abruptly: context canceled` or `stream ... canceled by remote with error code 0` (Vector sets `level="WARN"`); `frontend`: `499` | Often `response_flags="DC"` (Downstream Connection Termination) | Check `_time:15m service:="cloudflared" level:="WARN" "canceled"` — normal during mobile sleep or reload |
| **Upstream timeout** (slow SQL, saturated pool, hung worker) | `504 Gateway Timeout` | `edge-router` hits `serversTransports` timeout (`responseHeaderTimeout`: 15s auth/command, 45s query, 120s storage, 1800s notifications; `dialTimeout`: 15s/5s in [`routes.yaml`](../../../edge-router/routes.yaml)); `frontend` logs `504` | `response_flags="UT"` (Upstream Request Timeout) | Compare `traefik_service_request_duration_seconds_bucket` vs Rust `http_server_requests_seconds` |
| **Connection refused / dead process** (container crashed or not listening) | `502 Bad Gateway` or `503 Service Unavailable` | `edge-router` / `frontend` error log mentions `connection refused` or `EOF`; circuit breaker opens at `NetworkErrorRatio() > 0.9` (auth) or `> 0.95` (command/query) returning `503` | `response_flags="UF"` (Upstream Connection Failure) or `UC` (Upstream Reset) | Check `kubectl -n pfa get pods` and `--previous` container logs |
| **Policy denial — L3/L4 NetworkPolicy** | `502`/`504` after dial timeout | Silent packet drop until `dialTimeout` expires — **no policy log anywhere** | `response_flags="UF"` (timeout dialing destination IP) | Check **both** source egress and destination ingress in [`k8s/apps/network-policies.yaml`](../../../k8s/apps/network-policies.yaml) and [`k8s/system/network-policies.yaml`](../../../k8s/system/network-policies.yaml) |
| **Policy denial — L7 Istio AuthorizationPolicy / mTLS** | `403 Forbidden` (body: `RBAC: access denied`) or `503` mTLS failure | Calling proxy receives `403` directly from destination Envoy without reaching the Rust container | Destination `istio_requests_total{response_code="403"}` increases while Rust `http_server_requests_seconds_count` does **not** | Check source ServiceAccount and allowed port/path in [`k8s/apps/mesh-policies.yaml`](../../../k8s/apps/mesh-policies.yaml) |
| **Unavailable endpoint or missing Host alias** | `503 Service Unavailable` | `frontend` or `edge-router` logs `503`; no backend log line | `response_flags="UH"` (No Healthy Upstream), `NR` (No Route), or **`UC` on `PassthroughCluster`** (Host header not in [`forwarded-hosts`](../../../k8s/apps/mesh-routes.yaml)!) | Check `kubectl -n pfa get endpoints` and verify the `Host` header is listed in [`mesh-routes.yaml`](../../../k8s/apps/mesh-routes.yaml) |

## Read-only PromQL and CLI checks

Check Envoy upstream routing failures (same query used by the `Istio upstream routing failures` alert):

```promql
sum by (source_workload, destination_workload, response_code, response_flags) (
  increase(istio_requests_total{job="istio-proxy",reporter="source",source_workload_namespace="pfa",response_code=~"5.."}[5m])
) > 0
```

Check CoreDNS error responses (`SERVFAIL`, `NXDOMAIN` spikes):

```promql
sum by (rcode) (rate(coredns_dns_responses_total{job="coredns"}[5m]))
```

Verify active Istio routing, policies, and service endpoints without modifying state:

```sh
kubectl -n pfa get endpoints frontend edge-router auth-service command-service query-service ocr-service
kubectl -n pfa get peerauthentications,authorizationpolicies,virtualservices
kubectl -n istio-system logs deploy/istiod --since=15m --tail=40
```

## Summary

Every hop from Cloudflare to Envoy contributes a distinct clue: `cloudflared` and `frontend` show public edge behavior, `edge-router` tracks gateway status and circuit breakers (while redacting paths and headers), and Envoy Prometheus `response_flags` (`UC`, `UF`, `UH`, `NR`, `UT`) fill the gap left by disabled Envoy access logs and silent NetworkPolicy drops. Next, see what the clients and backend services log inside the application layer in [Application logs](application-logs.md).
