# Traefik API edge

The [Cloudflare Worker](../frontend/worker.js) proxies `/api/` to `api.verginjose.cloud`. The [tunnel connector](../k8s/oci/optional/cloudflared.yaml) forwards to `edge-router:8080` in namespace `pfa`. The [synthetic client](../k8s/cluster-test/README.md) also calls the Service directly. This Traefik Deployment uses a [file provider](traefik.yaml) and runs independently of K3s ingress.

## Routing

[Routes and middleware](routes.yaml) handle mobile CORS, strip untrusted identity headers and call Auth at `/internal/verify` before rewriting paths. Auth needs the original URL for stream-ticket restrictions and rate limits.

| Public path | Destination |
|---|---|
| `/api/auth/*` | Auth |
| `/api/query/*` GET | Query |
| `/api/command/*` mutations | Command |
| `/api/command/notifications*` | Command with streaming support |
| `/api/receipt/*`, `/api/profile/*`, `/api/bill/*`, `/api/storage/*` | Command storage handlers |

Keep management port 9090 private. When changing routes, check [network policy](../k8s/apps/network-policies.yaml), [OCI ingress and egress](../k8s/oci/apps), client URLs and [synthetic coverage](../k8s/cluster-test/routes.txt).

Build from the repository root with `docker build -t finance/edge-router:dev edge-router`. After deployment, verify a signed-in read, a write and an SSE connection through the Worker.
