[Understand Varavu](../README.md) / [00 · Start](README.md) / [Next · Repo map](repo-map.md)

# Which process handles a tap?

The device runs JavaScript. A web browser downloads it from Nginx. Android packages it inside a Capacitor WebView. The API router asks Auth to verify the request and forwards it to the service that owns the operation.

```mermaid
flowchart TB
  Web[Browser] --> Front[Nginx 80]
  Android[WebView] --> Origin[Configured HTTPS origin]
  Origin --> Front
  Front --> Edge[Traefik edge 8080]
  Edge -->|ForwardAuth| Auth[Auth 8082]
  Edge -->|Writes and streams| Command[Command 8081]
  Edge -->|Reads| Query[Query 8084]
  Command --> PG[(Primary)]
  Command -. queued work .-> MQ[RabbitMQ]
  MQ -. receipt work .-> OCR[OCR 8100]
  Query --> Read[(Replica or primary)]
```

The diagram shows logical connections for a frontend origin. Static assets stop at Nginx. The actual Cloudflare Tunnel origin is externally managed. Local ingress and a port forward bypass parts of the public route. The Traefik instance acting as the API router has its own [routing file](../../../edge-router/routes.yaml), independent of any ingress controller.

## Read the repository by boundary

| Question | Start here |
|---|---|
| Where does the app start? | [Web shell](../../../frontend/js/app.js) and [Android asset build](../../../mobile/build-web.mjs) |
| Why did an API request reach Auth? | [Nginx proxy](../../../frontend/nginx.conf), then the edge router's sanitize and authenticate middleware and [Auth verification](../../../auth-service/rust/auth/verify.rs) |
| Who may change an expense? | [Command routes](../../../command-service/rust/routes.rs) and the group handler's require_expense_editor |
| Where do balances come from? | [Query routes](../../../query-service/rust/routes.rs) and [balance_rows](../../../query-service/rust/groups.rs) |
| What runs asynchronously? | [Command jobs](../../../command-service/rust/jobs.rs) and [receipt recovery](../../ocr-rabbitmq-recovery.md) |
| Which environment am I looking at? | Compare [Compose](../../../docker-compose.yml) with [Kubernetes resources](../../../k8s/apps/Kustomization) |

Run `kubectl kustomize k8s/apps` locally. In this checkout, Auth, Command and Query render as two-replica Argo Rollouts, Frontend and OCR render as one-replica Rollouts, and Edge Router renders as a one-replica Deployment. Check the desired replica count separately from available pods in a test cluster. When a Ready pod returns a gateway error, check service endpoints, [network reachability](../../../k8s/apps/network-policies.yaml) and [workload identity](../../../k8s/apps/mesh-policies.yaml). An injected Envoy proxy enforces mesh policy where configured. Follow the [opt-in installation and rollback guide](../../../argocd/istio/README.md) before changing it.
