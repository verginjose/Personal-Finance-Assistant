[Understand Varavu](../README.md) / [Network](README.md) / [Previous · CoreDNS and Kubernetes Services](coredns-services.md) · [Next · Traefik API gateway (`edge-router`)](traefik-api.md)

# Which endpoint serves the UI and which receives the API?

The public web build lives in [Workers Static Assets](../../../wrangler.jsonc). The [Worker](../../../frontend/worker.js) checks whether the path starts with `/api/`. It serves other requests through the asset binding. The public API can run on any of the [three platforms](../00-start/architecture.md). A local development server can still serve the UI independently.

```mermaid
flowchart LR
  Browser["Public browser"] --> Worker["Cloudflare Worker"]
  Worker -->|Assets| UI["frontend/dist"]
  Worker -->|API| Tunnel["API tunnel"] --> Router["edge-router:8080"]
  Dev["K3s local client"] --> Ingress["finance.local"]
  Ingress -->|API| Router
  Local["Local frontend"] --> Proxy["Development proxy"] --> Router
```

## Follow a local K3s request

The [Ingress](../../../k8s/edge/ingress.yaml) matches the host `finance.local` and the prefix `/api/`. The cluster ingress controller forwards a matching request to the `edge-router` Service on port 8080. The application router applies [API routing and authentication](../../../edge-router/routes.yaml). A local cluster needs an ingress controller for this rule to take effect.

```bash
kubectl -n pfa get ingress,svc
kubectl -n pfa get endpointslices -l kubernetes.io/service-name=edge-router
curl -i -H 'Host: finance.local' http://127.0.0.1/api/query/health
```

Use the local ingress address if it differs from loopback. To isolate the application router from the ingress controller, run `kubectl -n pfa port-forward svc/edge-router 18080:8080`, then request `http://127.0.0.1:18080/api/query/health` from a second terminal.

## Compare a local proxy with the Worker

[frontend/nginx.conf](../../../frontend/nginx.conf) describes a standalone Nginx setup that serves local files and forwards API requests. Check the browser’s request URL to see which proxy you are exercising. A change to this Nginx file affects deployments that load the file. Public path handling lives in the Worker.

**Example.** If the public home page works but a local request for `/` returns 404, test `/api/query/health` with the correct Host header. The Ingress rule only covers the API. Use the frontend development server to test local UI assets.

Previous: [CoreDNS and Services](coredns-services.md) · Next: [Traefik API routing](traefik-api.md)
