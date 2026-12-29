[Varavu](../../README.md) / Understand Varavu

# Understand Varavu

Where does a transaction go when you tap Save? Start with the [three deployment diagrams](../../README.md#architecture-overview), then [trace one write and its next read](00-start/architecture.md). The browser uses the same API on OCI, Fedora Compose and Fedora K3s. The database, queue and network paths depend on the active platform.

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
| **Running the public site on OCI** | [Free Micro setup, SSH and Termius, migration, monitoring and recovery](06-operations/oci-compose.md) |
| **Learning Kubernetes & Linux networking on a single-node laptop** | [01 · Network](01-network/README.md) → [02 · Host & K3s](02-host-and-k3s/README.md) → [06 · Operations](06-operations/README.md) |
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
| `06-operations` | [06 · Operations](06-operations/README.md) | 12 | [OCI Micro](06-operations/oci-compose.md), BuildKit & local registry, GitHub Actions, Argo CD sync, Sealed Secrets & rotation, Android release, start/stop & recovery, [Dual-runtime & `varavu` CLI](06-operations/dual-runtime-and-cli.md), [Systemd creds & hardening](06-operations/systemd-creds-and-hardening.md), [Parity & generators](06-operations/parity-and-generators.md), capacity & NVMe health, incident runbooks |
| `07-observability` | [07 · Observability](07-observability/README.md) | 15 | Signal map, host/kernel logs, K3s/container logs, network/proxy logs, app logs, DB/queue logs, Vector & VictoriaLogs, Prometheus & exporters, Grafana & alerts, [Grafana Cloud Free cutover](07-observability/grafana-cloud.md), [Synthetic Cluster Test](07-observability/synthetic-cluster-test.md), delivery/admin logs, request correlation, retention/privacy/cost, 13 troubleshooting labs + layered **Logging Coverage Matrix** |
| `08-flows` | [08 · End-to-End Flows](08-flows/README.md) | 18 | Complete [Route & job index](08-flows/route-and-job-index.md), 16 user/ops walkthroughs, and [Live sync validation](08-flows/live-sync-validation.md) |

## Companion repository docs

These existing engineering documents stay authoritative for their deep-dive topics and are linked from the relevant guides:

- Operations: [scripts/shared-runtime.md](../../scripts/shared-runtime.md), [scripts/portainer.md](../../scripts/portainer.md), [k8s/README.md](../../k8s/README.md), [k8s/SERVICES.md](../../k8s/SERVICES.md), [k8s/RUNBOOK.md](../../k8s/RUNBOOK.md), [k8s/START-STOP.md](../../k8s/START-STOP.md), [k8s/CHEATSHEET.md](../../k8s/CHEATSHEET.md)
- Mesh & progressive delivery: [argocd/istio/README.md](../../argocd/istio/README.md), [argocd/rollouts/README.md](../../argocd/rollouts/README.md)
- Offline & data contracts: [Offline capability matrix](../offline-capability-matrix.md), [Offline ledger reliability](../offline-ledger-reliability.md), [Transaction accounting](../transaction-accounting.md), [OCR RabbitMQ recovery](../ocr-rabbitmq-recovery.md)
- Code & mobile: [Rust module layout](../rust-module-layout.md), [Rust code guide](../rust-code-guide.md), [frontend/README.md](../../frontend/README.md), [mobile/README.md](../../mobile/README.md), [observability/grafana/README.md](../../observability/grafana/README.md), [observability/grafana/cloud/README.md](../../observability/grafana/cloud/README.md)

## Coverage and verification status

Each guide distinguishes **checked-in defaults** from **local Compose**, **optional components**, **historical files**, and **live runtime state** that requires cluster, host, or Cloudflare access.

| Area | Status | Checked-in evidence | Unverified / environment-dependent |
|---|---|---|---|
| Application & API routes (90 public + internal) | Documented | `auth-service/rust/`, `command-service/rust/`, `query-service/rust/`, `ocr-service/app/`, `edge-router/routes.yaml`, `k8s/cluster-test/routes.txt` | Live production traffic rates and error ratios |
| Database schema, WAL, replication & backups | Documented | `db-init/001`–`029`, `k8s/infrastructure/postgres-*.yaml`, `k8s/host/backup-postgres.sh`, `k8s/host/test-postgres-restore.sh`, `scripts/varavu` | Live replication lag bytes, checkpoint frequency, actual backup archive sizes |
| Live sync, notifications & conflicts | Documented | `command-service/rust/notifications/`, `frontend/js/utils/{live-sync,notifications-center}.js`, `frontend/browser/live-sync.mjs` | Installed Android APK on physical device, two-pod live Redis failover |
| Networking, K3s host & Istio mesh | Documented | `k8s/apps/`, `k8s/host/`, `k8s/infrastructure/coredns-custom.yaml`, `argocd/istio/` | Cloudflare dashboard tunnel origins/Access rules, host Wi-Fi/NAT/conntrack counters, live pod IPs & cert expiry |
| Optional components | Documented (labeled optional) | `k8s/optional/cloudflared.yaml`, `k8s/optional/ocr-local/`, `k8s/home-safe/` | Whether each optional manifest is applied in the active cluster |
| Historical remnants | Documented (labeled historical) | `observability/clickhouse/init/02_logs.sql`, `k8s/sealed/clickhouse-secrets*.yaml`, `k8s/ci/buildkit-prune-cron.yaml` (`suspend: true`) | Confirm no legacy ClickHouse PVCs remain on host disk |
| Observability & alerting | Documented | `k8s/system/vector.yaml`, `k8s/infrastructure/victorialogs.yaml`, `k8s/config/infra/{prometheus-config,grafana-datasources,grafana-dashboards,grafana-alerting}.yaml` | Grafana UI-managed contact points & mute timings, live daily VictoriaLogs ingestion rate & NVMe SMART counters |
| Background push (FCM / Web Push) | Not implemented (future work) | Foreground SSE + Android local notifications only | Requires separate opt-in, credentials, and privacy design |

## Maintenance checklist for future changes

When modifying Varavu, keep these guides accurate alongside the code:

1. **New or changed HTTP route**: update `docs/offline-capability-matrix.md`, `scripts/check-offline-capabilities.py`, `k8s/cluster-test/{routes.py,check.py,routes.txt}`, `k8s/apps/cluster-test-script.yaml`, and [08-flows/route-and-job-index.md](08-flows/route-and-job-index.md).
2. **New service-to-service call**: check both ends of [k8s/apps/network-policies.yaml](../../k8s/apps/network-policies.yaml) and [k8s/apps/mesh-policies.yaml](../../k8s/apps/mesh-policies.yaml), then update [01-network/network-policies.md](01-network/network-policies.md) and [01-network/istio-envoy.md](01-network/istio-envoy.md).
3. **Database migration**: add numbered SQL in `db-init/`, re-render `k8s/config/infra/postgres-init.yaml`, run `test_postgres_init.py`, and update [04-data/postgres-schema.md](04-data/postgres-schema.md).
4. **Observability change**: update source under `observability/` AND rendered ConfigMaps under `k8s/config/infra/`, run `observability/grafana/tests`, and update the matrix in [07-observability/README.md](07-observability/README.md) plus `prometheus-and-exporters.md` / `grafana-and-alerts.md`.
5. **Before committing docs**: verify zero broken relative links, valid Mermaid diagrams, and zero real credentials, JWTs, or personal financial payloads.
