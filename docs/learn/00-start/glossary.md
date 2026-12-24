[Understand Varavu](../README.md) / [00 · Start](README.md) / [Previous · Repo map](repo-map.md) / [Next · Follow one expense](follow-one-expense.md)

# What do the acronyms and terms in Varavu mean?

Every infrastructure and application guide in `docs/learn/` expands acronyms on first use. Keep this glossary open whenever you encounter an unfamiliar networking, Kubernetes, PostgreSQL, or synchronization term.

```mermaid
flowchart LR
  Net["Networking: DNS · TLS · NAT · mTLS · CNI"]
  K8s["Platform: K3s · PVC · Argo CD · Rollout"]
  App["App: CQRS · JWT · SSE · SPA · Capacitor"]
  Data["Data: WAL · LSN · TTL · Outbox · DLX"]
  Net --> K8s --> App --> Data
```

Terms are grouped by layer so you can scan the area you are debugging without reading the whole page.

## Networking and security

| Term | Expansion | What it means in Varavu |
|---|---|---|
| **CNI** | Container Network Interface | Plugin stack (Flannel + Istio CNI where enabled) that creates pod network namespaces, `veth` pairs, and IP routes. |
| **conntrack** | Linux Connection Tracking | Kernel table tracking active TCP/UDP flows and NAT translations on the Fedora host. |
| **CoreDNS** | Kubernetes Cluster DNS | Resolves service names like `command-service.pfa.svc.cluster.local` to ClusterIPs inside K3s. |
| **CORS** | Cross-Origin Resource Sharing | HTTP headers configured in [nginx.conf](../../../frontend/nginx.conf) allowing the Capacitor Android origin (`https://mobile.verginjose.cloud`) to call the API. |
| **ForwardAuth** | Traefik External Authorization | Middleware in [routes.yaml](../../../edge-router/routes.yaml) that pauses each protected API request, asks Auth `/api/auth/verify`, strips client-supplied `X-User-Id` / `X-Session-Id`, and injects trusted headers. |
| **JWT** | JSON Web Token | Short-lived HMAC-signed bearer token minted by Auth; stored in memory on web (not `localStorage`). |
| **mTLS** | Mutual Transport Layer Security | Both client and server prove identity with X.509 certificates; enforced between meshed pods by Istio `PeerAuthentication` (`STRICT`) and `AuthorizationPolicy`. |
| **NAT** | Network Address Translation | Rewrites source/destination IPs and ports across Wi-Fi router, host interfaces, and Kubernetes Service IPs. |
| **SNI** | Server Name Indication | TLS handshake extension telling Cloudflare/Nginx which hostname (`verginjose.cloud`) the client wants. |
| **SPIFFE** | Secure Production Identity Framework for Everyone | Cryptographic workload URI (`spiffe://cluster.local/ns/pfa/sa/<account>`) carried inside Istio Envoy mTLS certificates. |

## Host, Kubernetes, and delivery

| Term | Expansion | What it means in Varavu |
|---|---|---|
| **Argo CD** | GitOps Continuous Delivery Controller | Reconciles `master` manifests in `argocd/` and `k8s/` into the `pfa` and `pfa-system` namespaces. |
| **Argo Rollouts** | Progressive Delivery Controller | Replaces standard Deployments for Auth, Command, Query, Frontend, and OCR so canary traffic and PromQL analysis gate rollouts. |
| **cAdvisor** | Container Advisor | Kubelet subsystem (`/metrics/cadvisor`) scraped by Prometheus for container CPU, memory, and filesystem stats. |
| **K3s** | Lightweight Kubernetes | Single-node Kubernetes distribution running on the Fedora laptop via `k3s.service` with embedded containerd and Flannel. |
| **PVC** | PersistentVolumeClaim | Kubernetes storage claim backed by K3s `local-path` host storage for Postgres, Redis, RabbitMQ, MinIO, VictoriaLogs, Prometheus, Grafana, and registry data. |
| **Sealed Secrets** | Bitnami Encrypted Kubernetes Secrets | One-way encrypted `SealedSecret` YAML files in `k8s/sealed/` decrypted only by the in-cluster controller's private key. |
| **SMART** | Self-Monitoring, Analysis, and Reporting Technology | NVMe SSD health/temperature telemetry exposed by `laptop-metrics` and watched by Grafana alerts and `laptop_guard.py`. |

## Application, offline sync, and async messaging

| Term | Expansion | What it means in Varavu |
|---|---|---|
| **Capacitor** | Native WebView App Shell | Packages `frontend/` static assets into an Android APK alongside four native Java plugins in `mobile/native/`. |
| **CQRS** | Command Query Responsibility Segregation | Separates writes (`command-service` -> Postgres primary) from reads (`query-service` -> Postgres streaming replica). |
| **DLX / DLQ** | Dead-Letter Exchange / Dead-Letter Queue | RabbitMQ routing destination (`ocr.dlx` / dead-letter queues) holding rejected or expired OCR messages for inspection and replay. |
| **Idempotency key** | Client Operation Deduplication Header | `X-Idempotency-Key` stored in `finance.idempotency_records` so retrying a create/import after a network blip returns the original result without double-charging. |
| **OCR** | Optical Character Recognition | PaddleOCR + deterministic parser in `ocr-service` extracting merchant, amount, and date from receipt images. |
| **Optimistic concurrency** | Revision Check (`X-Expense-Revision`) | Client sends the expense revision it observed (including `0`); Command rejects stale updates/deletes with HTTP `409 Conflict`. |
| **Outbox** | Transactional Outbox Pattern | Durable queue table in PostgreSQL written inside the same transaction as business data, then processed asynchronously by [jobs.rs](../../../command-service/rust/jobs.rs). |
| **SQLCipher** | Encrypted SQLite | Native encrypted database backing the Android offline ledger (`VaravuLedgerPlugin.java`). |
| **SSE** | Server-Sent Events | One-way HTTP text stream (`GET /api/command/notifications/stream`) authenticated with a short-lived ticket, delivering `ping`, `notification`, `change`, and `resync-required` frames. |

## Data and observability

| Term | Expansion | What it means in Varavu |
|---|---|---|
| **AOF / RDB** | Redis Append-Only File / Snapshot | Redis disk persistence mechanisms; see [redis-persistence.md](../04-data/redis-persistence.md) for what is actually enabled. |
| **LSN** | Log Sequence Number | 64-bit hexadecimal byte offset (`high/low`, e.g. `0/1A00420`) in PostgreSQL's WAL stream. |
| **LogsQL** | VictoriaLogs Query Language | Search language used in Grafana's *Logs — Investigation* dashboard against VictoriaLogs. |
| **PromQL** | Prometheus Query Language | Time-series query language used in Grafana dashboards, alert rules, and Argo Rollouts canary analysis. |
| **TTL** | Time To Live | Expiry duration on Redis keys (e.g., 30 s WAL watermarks, 60 s group cache) or VictoriaLogs log retention (7 days). |
| **WAL** | Write-Ahead Log | Sequential crash-recovery and replication log written by PostgreSQL primary before dirty data pages flush to disk. |

## Worked example: decoding a real Varavu sentence

> "After Command commits revision 8 to the primary, `publish_tokens` reads the WAL LSN, bumps `finance:gen:group:42` in Redis with a 30 s watermark TTL, and fans out an SSE `change` frame over Redis Pub/Sub."

Translated into plain English: Command saves version 8 of the expense in PostgreSQL, checks how far the database log has advanced, tells Redis to mark group 42's cached balances outdated for 30 seconds, and pushes a silent refresh signal through Redis so every running Command replica notifies connected phones and browsers.

## Common confusion

- **Traefik ingress vs. `edge-router`**: K3s ships with its own Traefik ingress controller, while Varavu runs a **separate** Traefik Deployment (`edge-router:8080`) configured by [edge-router/routes.yaml](../../../edge-router/routes.yaml) for API ForwardAuth and routing. See [traefik-api.md](../01-network/traefik-api.md).
- **WAL LSN vs. change-feed cursor**: PostgreSQL LSNs track database replication progress for read-after-write consistency; `v1:<id>` cursors track per-account rows in `finance.change_events` for SSE reconnect replay.

## Verify acronyms against code

```bash
grep -rn "X-Expense-Revision\|finance:wal:\|pfa:live:" command-service/rust/ query-service/rust/ frontend/js/ | head -20
```
