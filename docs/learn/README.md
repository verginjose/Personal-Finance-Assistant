[Varavu](../../README.md) / Understand Varavu

# Understand Varavu

Start with the [A1 architecture](../../README.md#architecture-overview) and [follow a write](00-start/architecture.md). OCI K3s runs the backend. Fedora provides CI. Earlier laptop networking, storage and GPU examples are retained for historical context.

These guides explain every layer of Varavu from the repository source and manifests. Start at `00-start`, or jump straight to the layer you are learning or debugging.

```mermaid
flowchart LR
  S0["00 · Start"] --> S1["01 · Network"]
  S1 --> S2["02 · Host & K3s"]
  S2 --> S3["03 · App"]
  S3 --> S4["04 · Data"]
  S4 --> S5["05 · Async"]
  S5 --> S6["06 · Operations"]
  S6 --> S7["07 · Observability"]
  S7 --> S8["08 · Flows"]
```

The diagram shows the recommended learning order from network packets and Linux host plumbing up through application logic, storage, delivery pipelines, telemetry, and end-to-end user journeys.

## Choose a reading path

| Goal | Start here |
|---|---|
| **New reader learning Varavu end-to-end** | [00 · Start Here](00-start/README.md) → [Architecture](00-start/architecture.md) → [Repo map](00-start/repo-map.md) → [Follow one expense](00-start/follow-one-expense.md) |
| **Running the public site on OCI** | [A1 installation and data cutover](../../k8s/a1/README.md) |
| **Learning Kubernetes & Linux networking on a single node** | [01 · Network](01-network/README.md) → [02 · Host & K3s](02-host-and-k3s/README.md) → [06 · Operations](06-operations/README.md) |
| **Working on Rust services, offline sync, or PostgreSQL/Redis** | [03 · App](03-app/README.md) → [04 · Data](04-data/README.md) → [05 · Async](05-async/README.md) |
| **Debugging an incident or finding logs/metrics/alerts** | [07 · Observability & Logging Matrix](07-observability/README.md) → [Troubleshooting labs](07-observability/troubleshooting-labs.md) → [k8s/RUNBOOK.md](../../k8s/RUNBOOK.md) |
| **Tracing a specific API route, job, or user journey** | [08 · End-to-End Flows](08-flows/README.md) → [Route & job index](08-flows/route-and-job-index.md) |

## Complete section inventory

| Section | Landing page | Guides | Focus |
|---|---|---:|---|
| `00-start` | [00 · Start Here](00-start/README.md) | 4 | [Architecture](00-start/architecture.md), [Repo map](00-start/repo-map.md), [Glossary](00-start/glossary.md), [Follow one expense](00-start/follow-one-expense.md) |
| `01-network` | [01 · Network](01-network/README.md) | 9 | DNS/TLS, Cloudflare Tunnel, Wi-Fi/NAT/conntrack, Linux packet path, CoreDNS, Ingress/Nginx, Traefik API, Istio/Envoy, NetworkPolicies |
| `02-host-and-k3s` | [02 · Host & K3s](02-host-and-k3s/README.md) | 10 | Fedora systemd, `dummy0` node IP & routing, K3s control plane, containerd & pods, Flannel CNI, scheduling & limits, probes & Argo Rollouts, PVCs/storage, [Linux bind mounts, SELinux & `renameat2`](02-host-and-k3s/linux-storage-and-atomicity.md), NVIDIA GPU runtime |
| `03-app` | [03 · App](03-app/README.md) | 10 | Web startup, Android Capacitor & Java plugins, Rust Axum/Tokio, Auth & sessions, Authorization, Rate limits & Home-Safe, CQRS, Offline ledgers, Conflicts & replay, [Email recovery](03-app/email-recovery.md) |
| `04-data` | [04 · Data](04-data/README.md) | 10 | PostgreSQL schema, transactions & locks, indexes & plans, WAL & checkpoints, replication & lag, [Read after write](04-data/read-after-write.md), Redis keys & TTL, cache invalidation, Redis persistence, backup & restore |
| `05-async` | [05 · Async](05-async/README.md) | 8 | Transactional outbox, RabbitMQ routing, acks/retries/DLX, recurring jobs, MinIO receipt storage, GPU OCR worker, notification inbox, [SSE & reconnect](05-async/sse-and-reconnect.md) |
| `06-operations` | [06 · Operations](06-operations/README.md) | 12 | Fedora builds, OCI registry, GitOps, releases and recovery |
| `07-observability` | [07 · Observability](07-observability/README.md) | 15 | Signal map, host/kernel logs, K3s/container logs, network/proxy logs, app logs, DB/queue logs, Vector & VictoriaLogs, Prometheus & exporters, Grafana & alerts, [Grafana Cloud Free cutover](07-observability/grafana-cloud.md), [Synthetic Cluster Test](07-observability/synthetic-cluster-test.md), delivery/admin logs, request correlation, retention/privacy/cost, 13 troubleshooting labs + layered **Logging Coverage Matrix** |
| `08-flows` | [08 · End-to-End Flows](08-flows/README.md) | 18 | Complete [Route & job index](08-flows/route-and-job-index.md), 16 user/ops walkthroughs, and [Live sync validation](08-flows/live-sync-validation.md) |

## Operational references

- [A1 runbook](../../k8s/a1/README.md)
- [Fedora CLI](../../scripts/README.md)
- [Application sources](../../argocd/a1)
