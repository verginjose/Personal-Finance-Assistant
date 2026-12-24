[Understand Varavu](../README.md) / [Network](README.md) / [Previous · Ingress and Nginx](ingress-and-nginx.md) · [Next · Istio and Envoy sidecars](istio-envoy.md)

# Why does Varavu run a second Traefik instance (`edge-router`) inside namespace `pfa`?

K3s already ships Traefik as its cluster Ingress controller in `kube-system`, so it is easy to confuse the two. They do completely different jobs: **K3s Traefik** is a host-level Kubernetes Ingress router for `finance.local`, `grafana.verginjose.cloud`, and `argocd.verginjose.cloud`, whereas **`edge-router`** in namespace `pfa` is Varavu's dedicated **API (Application Programming Interface) gateway** (which replaced Spring Cloud Gateway). `edge-router` uses static file-provider configs baked into its image ([edge-router/traefik.yaml](../../../edge-router/traefik.yaml) and [edge-router/routes.yaml](../../../edge-router/routes.yaml)) so the exact same routing, header sanitization, `ForwardAuth` authentication, prefix stripping, SSE (Server-Sent Events) flushing, and circuit breakers run identically in K3s and Docker Compose.

```mermaid
flowchart LR
  Front["frontend Nginx (pfa/frontend)"] -->|"HTTP:8080 (Envoy STRICT mTLS)"| EP["edge-router :8080 (web entryPoint)"]
  LocalTest["kubectl port-forward (127.0.0.1:8085)"] -->|"Pod loopback only"| EPL["edge-router 127.0.0.1:8085 (local-test)"]

  EP --> San["1. sanitize (strip spoofed X-User-* / CF-Connecting-IP)"]
  EPL --> SanL["1. sanitize + local-test-marker (X-PFA-Local-Test: 1)"]
  San --> AuthMW["2. authenticate (ForwardAuth -> auth-service:8082/internal/verify)"]
  SanL --> AuthMW

  AuthMW -->|"Adds X-User-Id, X-Session-Id"| Split{"Route match"}
  Split -->|"/api/auth/*"| AuthSvc["auth-service:8082 (auth-breaker >0.9)"]
  Split -->|"/api/command/notifications* (priority 200)"| Notif["command-service:8081 (strip /api/command, flush -1ms)"]
  Split -->|"/api/command/* + POST/PUT/PATCH/DELETE"| CmdSvc["command-service:8081 (strip /api, command-breaker >0.95)"]
  Split -->|"/api/query/* + GET"| QrySvc["query-service:8084 (strip /api, query-breaker >0.95)"]
  Split -->|"/api/receipt|profile|bill|storage/*"| StorSvc["command-service:8081 (no strip, 120s header timeout)"]
```

Every API request enters `edge-router` through either `:8080` (`web`) or pod-loopback `127.0.0.1:8085` (`local-test`), passes through header sanitization first, calls `auth-service:8082/internal/verify` via Traefik `ForwardAuth`, and only then reaches the owning Rust microservice with trusted `X-User-Id` and `X-Session-Id` headers.

## Two Traefik roles compared

| Dimension | K3s Ingress Traefik (`kube-system`) | Varavu `edge-router` (`pfa`) |
|---|---|---|
| **Namespace & deployment** | `kube-system` (managed by K3s HelmChart) | `pfa` ([k8s/apps/edge-router.yaml](../../../k8s/apps/edge-router.yaml), 1 replica Deployment) |
| **Configuration source** | Kubernetes `Ingress` objects (`k8s/edge/`, `argocd/ingress.yaml`) | Static files baked into image: `traefik.yaml` + `routes.yaml` (`providers.file.watch: false`) |
| **Ports** | Host `:80` / `:443` via `svclb-traefik` | `ClusterIP` `:8080` (`web`), `:9090` (`management`: `/ping`, `/metrics`), pod-only `127.0.0.1:8085` (`local-test`) |
| **Istio mesh membership** | Outside mesh (uninjected) | Inside mesh (`sidecar.istio.io/inject: "true"`, ServiceAccount `pfa/edge-router`, `STRICT` mTLS) |
| **Primary responsibility** | Hostname routing into `frontend`, `grafana`, `argocd-server` | API security boundary (`sanitize`, `ForwardAuth`), CQRS method splitting, circuit breakers, SSE flushing, ms-granularity Prometheus histograms |

## EntryPoints, middleware chain, and routes

### EntryPoints ([edge-router/traefik.yaml](../../../edge-router/traefik.yaml))

- `web` (`:8080`): Main API listener. `aliasHeadersStrategy: reject` rejects ambiguous duplicate headers; `respondingTimeouts` sets `readTimeout: 120s`, `writeTimeout: 0s` (so SSE never cuts off mid-stream), `idleTimeout: 180s`.
- `local-test` (`127.0.0.1:8085`): Bound strictly to pod loopback with **no Kubernetes Service**. Reachable only via `kubectl port-forward`, where it injects `X-PFA-Local-Test: 1` after stripping any client-supplied copy.
- `management` (`:9090`): Serves `/ping` for `startupProbe`/`readinessProbe`/`livenessProbe` and `/metrics` for Prometheus with fine histogram buckets `[0.005, 0.01, ..., 10]` seconds. Access logs drop `RequestPath`, `RequestLine`, `RequestAddr`, `ClientAddr`, `ClientHost`, and all headers by default to avoid logging sensitive tokens or query tickets.

### Middleware execution order ([edge-router/routes.yaml](../../../edge-router/routes.yaml))

1. **`sanitize` (always first):** Blanks out `X-PFA-Local-Test`, `X-User-Id`, `X-Session-Id`, `X-User-Email`, `X-User-Role`, `X-Forwarded-Uri`, `X-Forwarded-Method`, and `CF-Connecting-IP` on the incoming request so no external caller can spoof internal auth headers. Adds `X-Content-Type-Options: nosniff` and `X-Frame-Options: DENY` to responses.
2. **`authenticate` (`forwardAuth`):** Sends a subrequest to `http://auth-service:8082/internal/verify` (`trustForwardHeader: false`), forwarding only `Authorization`, `X-Real-IP`, and `X-PFA-Local-Test`. On HTTP `2xx`, Traefik copies `X-User-Id` and `X-Session-Id` from Auth's response onto the upstream request. On `401`/`403`/`429`/`503`, `edge-router` short-circuits and returns Auth's response directly to the client.
3. **Path rewriting:** `strip-api` strips `/api` for `writes` and `query`; `strip-notifications` strips `/api/command` so `/api/command/notifications` becomes `/notifications` at `command-service:8081`. Note that `notifications` has `priority: 200` so it matches before `writes` (and matches `GET` for SSE, whereas `writes` restricts to `POST|PUT|PATCH|DELETE`).
4. **Circuit breakers & transport timeouts:**
   - `auth-breaker` (`NetworkErrorRatio() > 0.9`), `command-breaker` (`> 0.95`), `query-breaker` (`> 0.95`) return `503`. As noted in `routes.yaml`, `query-breaker` was raised from `0.8` to `0.95` and `dialTimeout` from `5s` to `15s` so brief SYN-backlog spikes under 500-user load do not trip an 8.6-second hard outage.
   - `storage` routes (`/api/receipt/`, `/api/profile/`, `/api/bill/`, `/api/storage/`) point to `command-service:8081` with a `120s` `responseHeaderTimeout` (no prefix strip) while preserving the `storage@file` Prometheus route label for dashboard visibility.
   - `notifications` sets `flushInterval: -1ms` (immediate flush) and `responseHeaderTimeout: 1800s` for SSE.

## Worked example: `POST /api/command/transactions` vs `GET /api/command/transactions`

- **`POST /api/command/transactions`:**
  1. `frontend` proxies to `http://edge-router:8080/api/command/transactions`.
  2. `edge-router` matches router `writes` (`PathPrefix('/api/command/') && Method('POST')`).
  3. `sanitize` strips any caller-forged `X-User-Id`.
  4. `authenticate` calls `http://auth-service:8082/internal/verify` (over Envoy mTLS). Auth validates the JWT (JSON Web Token) / session in Redis and returns `200` with `X-User-Id` and `X-Session-Id`.
  5. `strip-api` rewrites the path to `/command/transactions`, and `edge-router` forwards it to `http://command-service:8081/command/transactions` (over Envoy mTLS).
- **`GET /api/command/transactions`:** Does **not** match `writes` (method is `GET`, not `POST|PUT|PATCH|DELETE`) and does not match `notifications` -> Traefik rejects it at the gateway with `404 Not Found`, enforcing CQRS (Command Query Responsibility Segregation) at the edge before traffic ever reaches `command-service`.

## Realistic failure case: `edge-router` returns `503` when `auth-service` is unhealthy or `query-breaker` trips

Because **every** route—including `/api/auth/`, `/api/query/`, `/api/command/`, `/api/command/notifications`, and `/api/bill/`—runs the `authenticate` `ForwardAuth` middleware, a down or overloaded `auth-service` (or an Istio policy blocking `pfa/edge-router -> pfa/auth-service:8082`) causes all API endpoints to fail with `502`/`503`/`504` even when `command-service` and `query-service` are completely healthy. Separately, if `query-service` experiences sustained dial failures exceeding 95% (`NetworkErrorRatio() > 0.95`), `query-breaker` opens and returns `503` directly from `edge-router` without dialing `query-service`.

## Safe read-only verification commands

```bash
export KUBECONFIG="$HOME/.kube/k3s.yaml"

# 1. Check edge-router pod readiness (expect 2/2 with Envoy sidecar) and GOMEMLIMIT
kubectl -n pfa get deploy,pods -l app=edge-router -o wide

# 2. Check Traefik ping and route-level Prometheus metrics via port 9090
kubectl -n pfa exec deploy/edge-router -c edge-router -- wget -qO- http://127.0.0.1:9090/ping
kubectl -n pfa exec deploy/edge-router -c edge-router -- wget -qO- http://127.0.0.1:9090/metrics | grep -E 'traefik_service_requests_total|traefik_service_open_connections' | head -n 20

# 3. Inspect recent JSON logs for ForwardAuth or upstream dial errors
kubectl -n pfa logs deploy/edge-router -c edge-router --tail=30
```

Illustrative `/ping` response:

```text
OK
```

---

Previous: [Ingress and Nginx](ingress-and-nginx.md) · Next: [Istio and Envoy sidecars](istio-envoy.md)
