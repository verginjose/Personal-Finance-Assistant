[Understand Varavu](../README.md) / [Network](README.md) / [Previous · CoreDNS and Kubernetes Services](coredns-services.md) · [Next · Traefik API gateway (`edge-router`)](traefik-api.md)

# How do K3s Ingress and `frontend` Nginx split static files, Android CORS, and API proxying?

Two separate HTTP (Hypertext Transfer Protocol) proxies sit in front of Varavu's API gateway, and they serve very different purposes. **K3s's built-in Traefik Ingress controller** (running in namespace `kube-system`) matches hostnames on port `80` for local `http://finance.local` and public operator UIs (`grafana.verginjose.cloud`, `argocd.verginjose.cloud`). Inside namespace `pfa`, **`frontend` Nginx** is the web shell: it serves static HTML/CSS/JS directly from `/usr/share/nginx/html`, injects browser security headers and Android CORS (Cross-Origin Resource Sharing) headers, and reverse-proxies every `/api/*` request onward to `edge-router:8080`.

```mermaid
flowchart LR
  subgraph Entry["Entry paths reaching frontend:80"]
    CFD["cloudflared (verginjose.cloud)"] -->|"Plaintext HTTP:80"| FrontSvc["Service frontend:80"]
    K3sTr["K3s Traefik Ingress (kube-system:80, finance.local)"] -->|"Plaintext HTTP:80"| FrontSvc
    PF["kubectl port-forward (localhost:3001)"] -->|"Pod lo:80"| FrontPod
  end

  subgraph FrontendPod["frontend pod (Nginx :80 + Envoy sidecar)"]
    FrontSvc --> FrontPod["Envoy inbound (port 80 PERMISSIVE)"]
    FrontPod --> Nginx["Nginx (:80, UID 101)"]
    Nginx -->|"GET /, /static/*, /service-worker.js"| Static["/usr/share/nginx/html (local files)"]
    Nginx -->|"OPTIONS from mobile.verginjose.cloud"| Preflight["204 No Content (CORS preflight)"]
    Nginx -->|"location ^~ /api/"| EnvoyOut["Envoy outbound (STRICT mTLS -> edge-router:8080)"]
  end

  subgraph OperatorUIs["Operator Ingresses (bypass frontend)"]
    K3sTr -->|"Host: grafana.verginjose.cloud"| Graf["pfa/grafana:3000"]
    K3sTr -->|"Host: argocd.verginjose.cloud"| Argo["argocd/argocd-server:80"]
  end
```

Notice that `frontend` is **not** bypassed by API calls on the browser or Android paths—all `/api/*` requests land on `frontend` Nginx first so the browser enjoys same-origin cookies/security headers and Nginx can handle Android WebView CORS preflights and SSE (Server-Sent Events) unbuffered proxying before handing off to `edge-router:8080`.

## K3s Ingress resources in this repository

K3s ships its own Traefik Ingress controller in `kube-system` (plus `svclb-traefik` binding host port `80`). Three Kubernetes `Ingress` objects use it:

| Ingress object | Namespace | Hostname | Backend Service & Port | Manifest |
|---|---|---|---|---|
| `finance-app` | `pfa` | `finance.local` | `frontend:80` | [k8s/edge/ingress.yaml](../../../k8s/edge/ingress.yaml) |
| `grafana` | `pfa` | `grafana.verginjose.cloud` | `grafana:3000` | [k8s/edge/ui-access.yaml](../../../k8s/edge/ui-access.yaml) |
| `argocd-server` | `argocd` | `argocd.verginjose.cloud` | `argocd-server:80` | [argocd/ingress.yaml](../../../argocd/ingress.yaml) |

All three carry `argocd.argoproj.io/ignore-healthcheck: "true"` where managed by Argo (or are applied via `./argocd/expose.sh` for Argo CD) because a single-node K3s Ingress does not wait on an external cloud LoadBalancer IP.

## Inside `frontend/nginx.conf`: five critical rules

Every line of [frontend/nginx.conf](../../../frontend/nginx.conf) exists for a concrete operational reason:

1. **Privacy-safe access logs (`pfa_access`):** Logs `$request_method $uri` instead of `$request_uri` so query parameters—such as short-lived SSE notification tickets—are never written to container logs or shipped to VictoriaLogs.
2. **Android WebView CORS allowlist:** The bundled Capacitor Android app serves its HTML/JS locally from synthetic origin `https://mobile.verginjose.cloud` ([mobile/capacitor.config.json](../../../mobile/capacitor.config.json)) and calls the public API over HTTPS. Nginx's `map` blocks allow `Access-Control-Allow-Origin` and `Access-Control-Allow-Credentials: true` **only** for `https://mobile.verginjose.cloud`, returning `204` directly for `OPTIONS` preflight requests on `/api/`. Arbitrary third-party web origins receive an empty value (no CORS grant).
3. **`$mesh_host` mapping for port-forwards:**
   ```nginx
   map $host $mesh_host {
       default $host;
       localhost 127.0.0.1;
   }
   ```
   When you open `http://localhost:3001` via `kubectl port-forward`, the browser sends `Host: localhost:3001`. Istio expands single-label hosts in a `VirtualService` to `localhost.pfa.svc.cluster.local`, which does not match `localhost`. Mapping `localhost` to `127.0.0.1` matches the `"127.0.0.1"` host entry in [k8s/apps/mesh-routes.yaml](../../../k8s/apps/mesh-routes.yaml), keeping Envoy on the mTLS cluster instead of failing on `PassthroughCluster`.
4. **SSE and upload tuning on `location ^~ /api/`:**
   - `gzip off;`, `proxy_buffering off;`, `proxy_cache off;`, `proxy_http_version 1.1;`, `proxy_set_header Connection '';`, and `proxy_read_timeout 86400s;` ensure long-lived Server-Sent Events streams flush immediately and stay open without Nginx buffering chunks or timing out at 60 seconds.
   - `client_max_body_size 12M;` allows receipt image and bank statement uploads to reach `/api/bill/` and `/api/receipt/`.
   - `proxy_hide_header X-Content-Type-Options;` and `proxy_hide_header X-Frame-Options;` avoid duplicate headers since both `edge-router` and `frontend` set them.
   - `proxy_set_header CF-Connecting-IP "";` strips any externally supplied header before entering the API tier.
5. **Caching strategy for static assets vs SPA shell:**
   - `/index.html` and `/service-worker.js` send `Cache-Control: no-store, no-cache, must-revalidate` so clients always pick up new deployments.
   - `/static/` content-versioned assets send `Cache-Control: public, max-age=31536000, immutable` and return `404` if missing (never falling back to `index.html`).
   - Unknown paths under `/` fall back to `/index.html` for client-side Single-Page Application (SPA) routing.

## Pod security and non-root port 80

Look at [k8s/apps/frontend.yaml](../../../k8s/apps/frontend.yaml): Nginx runs as non-root UID/GID `101` with `readOnlyRootFilesystem: true`, drops `ALL` Linux capabilities, and adds back only `NET_BIND_SERVICE` so it can bind port `80` without root while staying compliant with Kubernetes Restricted Pod Security Standards. Because the root filesystem is read-only, `/var/cache/nginx`, `/var/run`, and `/tmp` are mounted as `emptyDir` volumes.

## Worked example: Android phone posting a receipt vs browser loading the web app

- **Browser (`https://verginjose.cloud/`):** Same-origin request. `GET /` serves `/usr/share/nginx/html/index.html` directly from Nginx with `Content-Security-Policy`, `X-Frame-Options: DENY`, and `no-store`. Static JS bundles under `/static/` return with `immutable` caching and gzip compression. Zero traffic reaches `edge-router`.
- **Android Capacitor WebView (`Origin: https://mobile.verginjose.cloud`):** Before sending a `POST https://verginjose.cloud/api/command/transactions` with an `Authorization` header and `X-Idempotency-Key`, WebView sends an `OPTIONS /api/command/transactions` preflight. Nginx matches `$varavu_mobile_preflight = 1`, replies `204` with `Access-Control-Allow-Origin: https://mobile.verginjose.cloud` and `Access-Control-Max-Age: 7200`, and never wakes `edge-router`. The follow-up `POST` then passes through `proxy_pass http://edge-router:8080`.

## Realistic failure case: missing `$mesh_host` or unknown `Host` header returning `503`

Suppose you test `frontend` using a custom `/etc/hosts` alias like `http://varavu.test` or forget that `Host` is forwarded unchanged to `edge-router`:

- **Symptom:** Static pages (`GET /`) return `200 OK` because Nginx serves them locally, but **every** `/api/*` request fails with `503 Service Unavailable`.
- **Root cause:** Nginx forwards `Host: varavu.test` to `edge-router:8080`. Because `varavu.test` is not listed under `hosts:` in [k8s/apps/mesh-routes.yaml](../../../k8s/apps/mesh-routes.yaml), Envoy routes the request to `PassthroughCluster` without mTLS, and `edge-router`'s `STRICT` `PeerAuthentication` resets the connection (`503 UC`).
- **Fix:** Use a registered host (`verginjose.cloud`, `finance.local`, or `localhost` -> `127.0.0.1`), or add the new domain to `forwarded-hosts` before cutting traffic over.

## Safe read-only verification commands

```bash
export KUBECONFIG="$HOME/.kube/k3s.yaml"

# 1. Inspect Ingress objects and K3s Traefik in kube-system
kubectl get ingress -A
kubectl -n kube-system get pods,svc -l app.kubernetes.io/name=traefik -o wide

# 2. Verify active vs preview frontend Services (Argo Rollouts blue-green)
kubectl -n pfa get svc frontend frontend-preview -o custom-columns='NAME:.metadata.name,SELECTOR:.spec.selector'

# 3. Test local Ingress static asset + API path with Host: finance.local
curl -sI -H 'Host: finance.local' http://127.0.0.1/ | head -n 12
curl -s -H 'Host: finance.local' http://127.0.0.1/api/query/health

# 4. Verify Android CORS preflight handling directly against local Ingress
curl -sI -X OPTIONS -H 'Host: finance.local' \
  -H 'Origin: https://mobile.verginjose.cloud' \
  -H 'Access-Control-Request-Method: POST' \
  http://127.0.0.1/api/command/transactions | grep -iE 'HTTP/|access-control|vary'
```

Illustrative CORS preflight response:

```text
HTTP/1.1 204 No Content
Access-Control-Allow-Origin: https://mobile.verginjose.cloud
Access-Control-Allow-Credentials: true
Access-Control-Allow-Methods: GET, POST, PUT, PATCH, DELETE, OPTIONS
Vary: Origin
```

---

Previous: [CoreDNS and Kubernetes Services](coredns-services.md) · Next: [Traefik API gateway (`edge-router`)](traefik-api.md)
