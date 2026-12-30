# Varavu

**[OCI K3s deployment](k8s/a1/README.md)** · [Fedora CI and CLI](scripts/README.md) · [Operations](docs/learn/06-operations/README.md)

**[Understand Varavu](docs/learn/README.md)** · Complete illustrated guide to architecture, networking, K3s, data, async jobs, operations, observability, and end-to-end flows

*Personal finance, kept straight.*

**Live Website:** [https://verginjose.cloud](https://verginjose.cloud) · **Android APK:** [GitHub Releases](https://github.com/verginjose/Personal-Finance-Assistant/releases) · **API Docs:** [`endpoints.md`](endpoints.md) / [`openapi.yaml`](openapi.yaml)

[![Live Site](https://img.shields.io/badge/live-verginjose.cloud-0F766E?style=for-the-badge&logo=cloudflare&logoColor=white)](https://verginjose.cloud)
[![Rust](https://img.shields.io/badge/rust-1.100-000000?style=for-the-badge&logo=rust)](https://www.rust-lang.org/)
[![Axum](https://img.shields.io/badge/axum-0.8-1F425F?style=for-the-badge)](https://github.com/tokio-rs/axum)
[![JavaScript](https://img.shields.io/badge/javascript-ES6+-F7DF1E?style=for-the-badge&logo=javascript&logoColor=black)](https://developer.mozilla.org/en-US/docs/Web/JavaScript)
[![Android](https://img.shields.io/badge/android-Capacitor-3DDC84?style=for-the-badge&logo=android&logoColor=black)](https://github.com/verginjose/Personal-Finance-Assistant/releases)
[![k3s](https://img.shields.io/badge/k3s-Kubernetes-326CE5?style=for-the-badge&logo=kubernetes&logoColor=white)](https://k3s.io/)
[![Argo CD](https://img.shields.io/badge/argo%20cd-GitOps-EF7B4D?style=for-the-badge&logo=argo&logoColor=white)](https://argo-cd.readthedocs.io/)
[![PostgreSQL](https://img.shields.io/badge/postgresql-primary-336791?style=for-the-badge&logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![Redis](https://img.shields.io/badge/redis-cache%20%26%20sessions-DC382D?style=for-the-badge&logo=redis&logoColor=white)](https://redis.io/)
[![RabbitMQ](https://img.shields.io/badge/rabbitmq-4.2-FF6600?style=for-the-badge&logo=rabbitmq&logoColor=white)](https://www.rabbitmq.com/)

Varavu is a personal finance app for tracking spending, splitting bills, saving toward goals and reading receipts. The web and Android clients share a Rust API.

## Architecture Overview

**OCI A1 K3s hosts production.** The [local K3s cluster](scripts/README.md#local-k3s) supports development on Fedora. Fedora builds images and runs tests. Argo CD reads the desired configuration from `master`. Keep the existing data source available until the [cutover checks](k8s/a1/README.md#cutover-gates) pass.

```mermaid
flowchart LR
    Git[GitHub master] --> CI[Fedora runner and BuildKit]
    CI -->|ARM64 images over Tailscale and mTLS| Registry
    Git --> Argo
    Browser --> Worker[Cloudflare Worker]
    Worker --> API[API hostname]
    Android --> API
    API -->|After cutover| Edge
    subgraph A1[OCI A1 single-node K3s]
        Registry[Private registry] --> Apps[Auth, Command and Query]
        Argo[Argo CD] --> Apps
        Edge[Edge router] --> Apps
        Apps --> DB[(PostgreSQL primary)]
        Apps --> Redis
    end
    Apps --> R2[Private Cloudflare R2 buckets]
    Apps --> Queue[CloudAMQP]
    Queue --> Modal[Modal OCR]
```

The [Worker](frontend/worker.js) serves the web bundle and proxies API requests. R2 stores private receipts and profiles. Both are external to K3s. Only the OCI connector should receive public API traffic after migration. The laptop needs no public tunnel.

| Change | Source |
|---|---|
| Build and image selection | [Application images](.github/workflows/build.yml) |
| Image digests | [Service manifests](k8s/apps) |
| Node-specific configuration | [A1 overlays](k8s/a1) |
| Cluster reconciliation | [A1 Argo CD applications](argocd/a1) |

## Quick Start

For laptop builds, follow [local image import, deployment and DNS recovery](scripts/README.md#local-k3s).

### OCI A1

From the trusted checkout on Fedora, install the CLI for your user. Prepare CI once using the node's Tailscale IPv4 address.

```bash
./scripts/varavu install
varavu ci prepare --a1 "$A1_IP"
varavu doctor
varavu status
varavu ci start
varavu runs build
```

[Release a build](scripts/README.md#release) by its GitHub run ID. Stopping CI leaves the cluster and private registry running.

## Key Features

- **Income and expense tracking** lets you record, categorize, and search transactions by name or note. From Home, choose Personal or an active group when adding a transaction.
- **Subscriptions** track recurring charges and upcoming dates. Compare the next charge with estimated daily and monthly costs, or change the billing frequency.
- **Savings Goals**: Users can define target amounts and deadlines for specific goals (e.g., "Vacation Fund"). The platform tracks progress and calculates required monthly contributions.
- **Category Budgets**: Set hard spending limits across different categories (e.g., "Food", "Entertainment"). Real-time analytics track your burn rate to prevent overspending.
- **Group & friend expenses** support equal, percentage, and exact-amount splits across groups and individual friends. Spending shows one pie for the selected month or all time, with named shares and a currency selector where needed. The Expenses feed labels recorded settlements, and outstanding amounts you owe are shown in amber.
- **Financial insights**: Calculates savings, budget usage, and goal progress from your records in the query service.
- **OCR Receipt Parsing**: Upload an image of a receipt, and the backend uses PaddleOCR to instantly extract the merchant, total amount, and date for one-click ingestion.
- **Offline-first Web & Android app**: Opt-in encrypted IndexedDB offline vault in the browser ([`frontend/README.md`](frontend/README.md)) and a Capacitor Android app with an encrypted SQLCipher ledger, offline queued writes/sync, native camera capture, and automated signed [GitHub Releases](https://github.com/verginjose/Personal-Finance-Assistant/releases) ([`mobile/README.md`](mobile/README.md)).
- **Real-time notifications**: Live in-app inbox over Server-Sent Events (SSE) and privacy-safe Android notifications.

---
## System Architecture & Data Flow

The edge router checks sessions with Auth. Command handles writes and private object access. Query reads the same PostgreSQL primary. Redis holds sessions and cached results. The app services expose health endpoints on the cluster network.

### Transaction entry, search, and events

- **Personal and group writes.** Home opens either the personal transaction form
  or the group expense form. Command records a group expense and its splits
  together. Its outbox worker then creates the linked personal ledger entries.
- **Transaction search.** Query searches active entries for the signed-in user
  using case-insensitive name and note fragments. PostgreSQL trigram indexes on
  both fields support selective partial matches, including the first 5–10
  letters of a name. Results retain their date ordering and page counts.
- **Group spending.** Query checks accepted membership, aggregates expense and
  split amounts by month and currency, and excludes settlements. It caches the
  named shares for 60 seconds per group and viewer. The group generation and
  WAL position version that Redis entry after a write. Query avoids caching
  results from a replica that has yet to replay the relevant WAL. The browser
  reuses the response when switching months, currencies, or all time.
- **Receipt OCR.** Command stores uploads in a private bucket, queues work through CloudAMQP and wakes Modal. The client receives completion events over SSE.

See [the request flow](docs/learn/00-start/architecture.md) and [the operations guide](docs/learn/06-operations/README.md).

## API Documentation
The comprehensive list of HTTP endpoints, including request and response schemas, is available in the companion documentation files:
- Markdown format: [`endpoints.md`](endpoints.md)
- OpenAPI specification: [`openapi.yaml`](openapi.yaml)

---
## Testing Methodology
This repository ships with a comprehensive Python-based End-to-End (E2E) test suite that exercises the entire system architecture. Coverage includes:
- Authentication, token generation, and secure session handling.
- Full CRUD operations for transactions, goals, budgets, and split-bill groups.
- End-to-end OCR bill ingestion using sample images.
- AI-driven insight generation, transactional outbox, RabbitMQ, and Redis cache-eviction workflows.
- Analytics generation and complex aggregation workflows.

The suite can be executed locally using `./requests/run_load_test.sh`. Rust CI runs separately.
Rust development: [code structure and test crates](docs/rust-code-guide.md).
