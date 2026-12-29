# Varavu

**[Run Varavu on Fedora & OCI](scripts/shared-runtime.md)** · One CLI for K3s, Docker Compose, OCI Micro, and Grafana Cloud sync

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
[![PostgreSQL](https://img.shields.io/badge/postgresql-primary%20%2B%20replica-336791?style=for-the-badge&logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![Redis](https://img.shields.io/badge/redis-cache%20%26%20sessions-DC382D?style=for-the-badge&logo=redis&logoColor=white)](https://redis.io/)
[![RabbitMQ](https://img.shields.io/badge/rabbitmq-4.2-FF6600?style=for-the-badge&logo=rabbitmq&logoColor=white)](https://www.rabbitmq.com/)
[![MinIO](https://img.shields.io/badge/minio-object%20storage-C7202C?style=for-the-badge&logo=minio&logoColor=white)](https://minio.io/)
[![VictoriaLogs](https://img.shields.io/badge/victorialogs-1.56-621773?style=for-the-badge)](https://docs.victoriametrics.com/victorialogs/)
[![Vector](https://img.shields.io/badge/vector-0.63.0-000000?style=for-the-badge&logo=vector&logoColor=white)](https://vector.dev/)
[![Prometheus](https://img.shields.io/badge/prometheus-3.17-E6522C?style=for-the-badge&logo=prometheus&logoColor=white)](https://prometheus.io/)
[![Grafana](https://img.shields.io/badge/grafana-dashboards%20%26%20alerts-F46800?style=for-the-badge&logo=grafana&logoColor=white)](https://grafana.com/)

A comprehensive, production-ready personal finance platform built on a microservices architecture. Varavu (Tamil *varavu*, the credit side of a ledger) enables users to track income and expenses, manage split bills, define savings goals, automatically extract structured data from scanned receipts, and receive AI-generated financial insights. 

The [Cloudflare Worker](frontend/worker.js) serves the web app at [verginjose.cloud](https://verginjose.cloud). It forwards `/api/*` to `api.verginjose.cloud` through the active deployment’s Cloudflare Tunnel. Android bundles the UI in the APK. Both clients use the same API.

## Architecture Overview

Choose one backend at a time. [OCI](#oci--two-cloud-vms) keeps the site online with the laptop off. [Fedora Compose](#fedora--docker-compose) runs the services directly on the laptop. [Fedora K3s](#fedora--k3s) adds Kubernetes rollouts and mesh policies. Solid arrows show application and data flows. Dotted arrows show monitoring and deployment paths.

### OCI — two cloud VMs

```mermaid
flowchart LR
  API["Cloudflare Tunnel"] --> Edge
  subgraph App["App VM · varavu-oci"]
    Edge["Traefik :8080"] -->|ForwardAuth| Auth["Auth"]
    Edge -->|Writes and streams| Cmd["Command"]
    Edge -->|Reads| Q["Query"]
    Auth --> Cache[(Redis)]
    Cmd --> Cache
    Q --> Cache
  end
  subgraph Data["Data VM · varavu-data"]
    DB[(PostgreSQL primary)]
    Files[(MinIO)]
  end
  Auth --> DB
  Cmd --> DB
  Q --> DB
  Cmd --> Files
  Cmd -->|Receipt jobs| MQ["CloudAMQP"]
  MQ --> GPU["Modal GPU"]
  GPU -->|Results| MQ
  MQ -->|Completion| Cmd
  subgraph Obs["OCI monitoring"]
    Targets["API, router and VM exporters"] -.-> Prom["Prometheus"]
    Logs["App VM container logs"] -.-> Ship["OCI log forwarder"]
  end
  Prom -.->|Remote write| Cloud["Grafana Cloud · metrics and Loki"]
  Ship -.->|Logs| Cloud
  Cloud -.-> View["Dashboards and alerts"]
```

Both Query pools use the same primary across the private network. Command stores the receipt on the data VM in MinIO and wakes a Modal worker to drain the queue. [OCI operations and recovery](docs/learn/06-operations/oci-compose.md)

### Fedora — Docker Compose

```mermaid
flowchart LR
  API["Cloudflare Tunnel"] --> Edge
  subgraph Host["Fedora · varavu.service"]
    Edge["Traefik :8080"] -->|ForwardAuth| Auth["Auth"]
    Edge --> Cmd["Command"]
    Edge --> Q["Query"]
    Auth --> P[(PostgreSQL primary)]
    Cmd --> P
    P -->|WAL| R[(Replica)]
    Q --> R
    Q -->|Fresh reads| P
    Cmd --> Store[(MinIO)]
    Cmd --> MQ["RabbitMQ"] --> GPU["Local OCR worker"]
    GPU --> Store
    GPU -->|Result| Cmd
    Auth --> Redis[(Redis)]
    Cmd --> Redis
    Q --> Redis
    subgraph Obs["Compose monitoring"]
      Targets["Services, laptop and PostgreSQL exporters"] -.-> Prom["Prometheus"]
      Logs["Docker logs"] -.-> Ship["varavu-loki timer"]
    end
  end
  Prom -.->|Remote write| Cloud["Grafana Cloud · metrics and Loki"]
  Ship -.->|Logs| Cloud
  Cloud -.-> View["Dashboards and alerts"]
```

The managed Compose stack runs one instance of each app service. Docker mounts the laptop’s shared data directories under `/srv/varavu`. [Compose setup and storage](scripts/shared-runtime.md)

### Fedora — K3s

```mermaid
flowchart LR
  API["Cloudflare Tunnel"] --> Edge
  subgraph Node["Single Fedora node · k3s.service"]
    Edge["Traefik edge-router"] -->|ForwardAuth| Auth["Auth × 2"]
    Edge --> Cmd["Command × 2"]
    Edge --> Q["Query × 2"]
    subgraph PG["PostgreSQL · 2 pods"]
      P[("postgres-primary-0")] -->|WAL streaming| R[("postgres-replica-0")]
    end
    Auth --> P
    Cmd --> P
    Q -->|Replica reads| R
    Q -->|Fresh reads| P
    Cmd --> MQ["RabbitMQ"] --> GPU["OCR pod · laptop GPU"]
    GPU -->|Result| Cmd
    Cmd --> Store[(MinIO)]
    GPU --> Store
    Auth --> Cache[(Redis)]
    Cmd --> Cache
    Q --> Cache
    subgraph Obs["K3s monitoring"]
      Targets["Apps, Istio, node and database exporters"] -.-> Prom["Prometheus"]
      Logs["Pod logs"] -.-> Vector["Vector DaemonSet"]
    end
  end
  Prom -.->|Remote write| Cloud["Grafana Cloud · metrics and Loki"]
  Vector -.->|Logs| Cloud
  Cloud -.-> View["Dashboards and alerts"]
  Git["GitHub master"] -.-> Argo["Argo CD and Rollouts"]
  Prom -.->|Canary metrics| Argo
  Argo -.-> Cmd
```

Auth, Command and Query each have two desired pods. PostgreSQL has **two pods total** on the same Fedora node. The [primary](k8s/infrastructure/postgres-primary.yaml) handles writes and fresh reads. The [standby](k8s/infrastructure/postgres-replica.yaml) receives write-ahead log (WAL) records and serves eligible reads. Each has its own persistent volume.

Argo CD reconciles Git changes. Argo Rollouts uses local Prometheus metrics to evaluate canaries. [K3s deployment](k8s/README.md)

**Before switching**, run `varavu status` as your laptop user. Fedora Compose and K3s take turns using the same storage. Moving between Fedora and OCI requires a database and object transfer. Keep just one writer active and verify a recent transaction and receipt after cutover. [Compare the three platforms](docs/learn/00-start/architecture.md)

---

### Operate the three platforms

[Varavu CLI reference](scripts/README.md) · Build images with `varavu build SERVICE`.
Choose a successful run with `varavu runs build`. Only `varavu deploy RUN_ID`
requests a release of that batch.

On an existing shared-storage Fedora installation, run `./scripts/varavu install`
as your usual user. It requests sudo when needed and stops any previous CI
session. Use [the CLI guide](scripts/shared-runtime.md#switching-safely) for
data-source selection, switching, live diagnostics and recovery.

```bash
varavu switch k3s --check
varavu debug host
varavu ci start
varavu ci status
varavu ci stop
```

[Manual CI sessions](k8s/ci/README.md#start-and-stop-manually) reuse the
active registry. [Portainer](scripts/portainer.md) shows Fedora application
and CI containers together at https://127.0.0.1:9443.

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

This platform is engineered as a highly scalable, event-driven microservices ecosystem following CQRS (Command Query Responsibility Segregation) patterns.

### 1. Client Application (Frontend)
The user interface is engineered as a lightning-fast Single Page Application (SPA).
- **Zero-Dependency Core**: Built purely with Vanilla JavaScript (ES6 Modules) and native HTML5/CSS3 to guarantee near-instant load times.
- **Server-Sent Events (SSE)**: Establishes a real-time, persistent connection with the backend to receive instant UI updates (e.g., when a background AI batch job finishes).

### 2. Edge: Traefik + Rust Auth and Storage
All API traffic passes through **Traefik** (`edge-router:8080`).
- **Routing** sends `/api/auth/**` to Auth, `GET /api/query/**` (including
  `/api/query/analytics/**`) to Query, and writes and notifications under
  `/api/command/**` to Command. Update clients and services together.
  The old read and write routes have been retired.
- **Authentication**: Traefik strips client identity headers and calls Rust
  ForwardAuth, which checks JWT signatures, expiry, Redis revocation and session
  versions, then provides the trusted `X-User-Id`. Redis rate limits are shared
  across edge replicas. Short-lived stream tickets authenticate SSE only.
- **Storage**: the Rust storage module in `command-service:8081` spools bounded uploads to disk, checks
  media signatures, stores private objects in MinIO, and confirms OCR job
  publication through local RabbitMQ or CloudAMQP. Command checks receipt ownership and group access on reads.
- **Compatibility**: Rust auth retains the existing `auth.users` schema, BCrypt
  passwords, JWT claims, refresh cookies and Redis session keys. Concurrent
  refreshes converge on one session pair during the 60-second grace period.
- **Management endpoints** run on private port 9090 for the Rust services.

### 3. Core Business Services (CQRS Pattern)
- **Auth Service**: See §2 — a Rust/Axum service (`auth-service:8082`)
  with its own database schema and the same JWT secret as storage.
- **Command Service**: Rust/Axum (`command-service:8081`), the primary operational engine. It executes every mutation (transactions, budgets, goals, shared group bills), persists canonical state to the **PostgreSQL primary**, and publishes cache-invalidation tokens to Redis.
- **Query Service**: Rust/Axum (`query-service:8084`) serves ledger and analytics reads. Fedora can use a streaming replica and fall back to the primary for freshness. OCI uses the primary for both pools.
- **OCR Service**: A Python/FastAPI ML worker. It uses **PaddleOCR** and the shared in-house deterministic parser for receipts and structured CSV imports, with local vector category fallback.

### 4. Transaction entry, search, and events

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
- **Receipt OCR.** Command stores the receipt in MinIO. The Fedora worker reads the object locally. On OCI, Command includes the receipt in the queued job so Modal can process it without access to the private VM. Command delivers the completion notification over SSE.

### 5. Telemetry & Observability Pipeline
All three platforms send metrics to Grafana Cloud Prometheus and logs to Grafana Cloud Loki. Grafana Cloud hosts the dashboards and alert rules. The collectors depend on the active platform.

| Platform | Metrics | Logs |
|---|---|---|
| [OCI](scripts/oci/README.md) | App VM Prometheus scrapes APIs, Traefik and host metrics. The data VM sampler collects container and disk statistics. | The OCI monitoring timer forwards filtered Docker logs. |
| [Fedora Compose](scripts/shared-runtime.md) | Prometheus scrapes services, PostgreSQL and laptop metrics, including container counters from the host sampler. | The [Loki service](scripts/systemd/varavu-loki.service) forwards Docker logs. |
| [Fedora K3s](k8s/optional/grafana-cloud-cutover/canary-prometheus.yml) | Prometheus scrapes workloads, Envoy, cAdvisor, PostgreSQL and Vector. It serves local canary queries and forwards selected series through remote write. | Vector reads pod logs, redacts sensitive fields and forwards them to Loki. |

See the [Grafana Cloud setup](observability/grafana/cloud/README.md) and [observability guides](docs/learn/07-observability/README.md).

---

## Learn this system

| If you want to… | Read |
|---|---|
| Learn the whole system visually, layer by layer (network, K3s, Rust/web/Android, Postgres/Redis, async, CI/CD, logging & flows) | **[Understand Varavu](docs/learn/README.md)** |
| Look up **one service or pod**: what it does, its port, config, health check, logs, debug commands, common failures | [`k8s/SERVICES.md`](k8s/SERVICES.md) |
| Operate it day to day: deploy, access, debug, Grafana, data queries | [`k8s/RUNBOOK.md`](k8s/RUNBOOK.md) |
| Start/stop safely and prove no data was lost | [`k8s/START-STOP.md`](k8s/START-STOP.md) |
| Understand CI/CD and how a push becomes a running pod | [`k8s/README.md`](k8s/README.md) and [`k8s/ci/README.md`](k8s/ci/README.md) |
| Explore Grafana dashboards, laptop telemetry, backups, and alerting | [`observability/grafana/README.md`](observability/grafana/README.md) |
| Build, sign, or test the offline-first Android app or web vault | [`mobile/README.md`](mobile/README.md) and [`frontend/README.md`](frontend/README.md) |

---
## Quick Start

Use these steps for an isolated development stack. For an existing installation, use the [runtime CLI](scripts/shared-runtime.md) or the [OCI runbook](docs/learn/06-operations/oci-compose.md#daily-operations).

### Prerequisites
- Docker and Docker Compose (v24 or newer)
- Rust 1.100+ / Cargo (optional, for local compilation and `cargo clippy`)

### 1. Clone the Repository
```bash
git clone https://github.com/verginjose/Personal-Finance-Assistant.git
cd Personal-Finance-Assistant
```

### 2. Start the Infrastructure Stack
```bash
docker compose up -d
```
This command initializes PostgreSQL, Redis, RabbitMQ, MinIO, the six
microservices and the observability stack.

Services and their in-network ports (see `docker-compose.yml` and
[`k8s/SERVICES.md`](k8s/SERVICES.md#application-services)):

| Service | Port | Exposed locally |
|---|---|---|
| `frontend` (nginx) | 80 | http://localhost:3001 |
| `edge-router` | 8080 | http://localhost:8080 |
| `auth-service` | 8082 | internal only (reached through the gateway) |
| `command-service` | 8081 | internal only |
| `query-service` | 8084 | internal only |
| `ocr-service` | 8100 | internal only |
| `grafana` | 3000 | http://localhost:3000 |
| `prometheus` | 9090 | http://localhost:9090 |
| `victorialogs` | 9428 | http://127.0.0.1:9428 |

#### Switching an existing shared-storage host from K3s to Compose

For hosts already using [encrypted systemd credentials](scripts/shared-runtime.md#credential-storage),
update the installed scripts once from the repository root after pulling this change.
If your host still uses plaintext credentials, these two commands alone cannot upgrade it.
Skip this step on new installations. Do not rerun the storage migration.

```bash
sudo test -s /etc/varavu/live.json.cred &&
  sudo install -m 644 scripts/prepare-runtime.py /opt/varavu-compose/scripts/prepare-runtime.py &&
  sudo install -m 755 scripts/runtime.sh /opt/varavu-compose/scripts/runtime.sh
```

Wait for image promotion and rollout completion, then run the normal switch.

```bash
sudo /opt/varavu-compose/scripts/runtime.sh compose
```

While K3s is active, the switch reads the six application image digests from the
Rollouts and edge-router Deployment. It copies changed or missing images from the
local registry to Docker, validates the Compose configuration in private tmpfs,
and atomically replaces the encrypted credential before pausing K3s. If refresh fails, fix the reported problem and retry the switch.
The previous configuration stays in place. A build awaiting promotion is not
selected. Starting Compose with K3s already stopped reuses the last local images.
This refresh preserves existing secrets, infrastructure images and Compose settings.

### 3. Verify System Health
```bash
curl http://localhost:8080/actuator/health          # API Gateway
curl http://localhost:8080/api/auth/health          # Auth Service (through the gateway)
kubectl -n pfa get pods                             # k3s: all workloads
```

### 4. Run the load test

[One wrapper script](requests/run_load_test.sh) sets up a pinned `uv`
Python 3.14 virtualenv, port-forwards `deployment/edge-router` to
`127.0.0.1:18090`, and runs [`requests/run_load_test.py`](requests/run_load_test.py)
under [`requests/laptop_guard.py`](requests/laptop_guard.py). It exercises the
ledger, goals, budgets, recurring entries, groups, three split methods,
settlement, cache eviction, identity, authorization and OCR at each rate.
Accounts, transactions and receipts persist in the selected cluster. See
[coverage and reports](requests/LOAD_TEST.md).

From the repository root with `uv` and `kubectl` configured for the target
cluster:

```bash
./requests/run_load_test.sh
```

Override defaults with flags or environment variables:

```bash
./requests/run_load_test.sh --stages 100,200 --ocr-rps 5
./requests/run_load_test.sh --ocr-rps 0
BASE_URL=https://verginjose.cloud ./requests/run_load_test.sh --stages 100 --ocr-rps 1
```

Loopback skips Cloudflare and the frontend. The gateway authenticates users
and exempts local tests from normal application rate limits unless
`PFA_HOME_SAFE` is enabled. Public limits stay in place. The rates cover
background traffic. The ten scenario users and receipt uploads add traffic on
top. Set `--ocr-rps` from `0` (disabled) to `5`.

The [Cluster Test](k8s/cluster-test/README.md) runs every 30 minutes (`0,30 * * * *`)
through the internal frontend and checks the full public route inventory.

---
## Kubernetes Deployment (local k3s)

**[Istio sidecar runbook](argocd/istio/README.md)** · Application pods opt in to Envoy sidecars and
dedicated service accounts. Internal application calls require strict mTLS. Frontend
port 80 accepts existing ingress traffic. Prometheus collects Envoy metrics for
cluster health alerting.
Use the runbook for installation order and rollback.

The local [k3s](https://k3s.io) cluster runs one Finance deployment, with
application workloads in `pfa` and platform services in `pfa-system`. Argo CD
manages both namespaces from `master`, and Argo Rollouts manages canary promotion for Auth, Command, Query, Frontend, and OCR (`edge-router` remains a Deployment).

```text
Merge source PR → GitHub Actions on the in-cluster runner
                → on-demand BuildKit builds the changed service images
                → push images to the in-cluster registry
                → merge the image-promotion PR
                → Argo CD syncs the Rollout / Deployment image references
```

Argo also syncs infrastructure, observability manifests, and encrypted secrets.
See [What Argo manages](k8s/README.md#what-argo-manages) for ownership and
[Start and stop](k8s/START-STOP.md) for local lifecycle details.

### Start and stop

| Command | Effect |
|---|---|
| `./start.sh` | Start k3s if needed, restore Finance, and open UI port forwards |
| `./start.sh --no-port-forward` | Start and check Finance without opening forwards |
| `./start.sh --secrets` | Print credentials and exit |
| `./stop.sh --yes` | Stop Finance, retain its volumes, and leave k3s running |
| `./stop.sh --yes --all` | Also stop k3s and the cluster controllers |

The public instance is at [verginjose.cloud](https://verginjose.cloud). For
local access, run `kubectl -n pfa port-forward svc/frontend 3001:80` and open
`http://localhost:3001`. Use `./k8s/ci/debug.sh` for application, CI, and Argo
health.

### Apply transaction search indexes

For an existing database, run
[`013_transaction_search.sql`](db-init/013_transaction_search.sql) on the
PostgreSQL primary with `psql` in its default autocommit mode. The script uses
concurrent index builds so writes can continue, and streaming replication
carries the indexes to the read replica. If initialization ran before the
ledger table was restored, run the same script after restoring the schema.

```bash
kubectl -n pfa exec -i postgres-primary-0 -c postgres -- \
  sh -c 'exec psql -X -v ON_ERROR_STOP=1 -U pfa_admin -d "$POSTGRES_DB"' \
  < db-init/013_transaction_search.sql
```

### Friends database migration

Before deploying the Friends feature to an existing database, apply
[`014_friend_expenses.sql`](db-init/014_friend_expenses.sql) to the PostgreSQL
primary. For a new database initialized before the groups schema is restored,
run the same script after restoring the schema.

```bash
kubectl -n pfa exec -i postgres-primary-0 -c postgres -- \
  sh -c 'exec psql -X -v ON_ERROR_STOP=1 -U pfa_admin -d "$POSTGRES_DB"' \
  < db-init/014_friend_expenses.sql
```

### Update a secret (`.env`)

`.env` is gitignored and never reaches the cluster directly. Secrets are
committed **encrypted** in `k8s/sealed/`; Argo applies them and Reloader
restarts the pods that use them.

```bash
# 1. edit .env
./k8s/seal-secrets.sh          # re-encrypt into k8s/sealed/*.yaml
git add k8s/sealed && git commit -m 'chore(secrets): rotate X' && git push
# Argo applies it, the controller decrypts, Reloader restarts the affected pods
```

Add `--apply` to put it live immediately without waiting for Argo. Sealing is
randomised, so the script always produces a diff.

**Do not `kubectl edit secret`** — the controller reverts it within about a
second. Editing `.env` and re-sealing is the only change path.

**Back up the private key once.** Without it, every file in `k8s/sealed/` is
unreadable on a rebuilt cluster:

```bash
kubectl -n kube-system get secret \
  -l sealedsecrets.bitnami.com/sealed-secrets-key -o yaml \
  > ~/sealed-secrets-key.backup.yaml
```

Keep it out of git.

### New machine from scratch

Prerequisites: Linux with systemd, `git`, `kubectl`, network access. A GPU is
optional — only OCR needs it.

```bash
# 1. k3s
curl -sfL https://get.k3s.io | sh -
mkdir -p ~/.kube
sudo cp /etc/rancher/k3s/k3s.yaml ~/.kube/k3s.yaml
sudo chown "$USER" ~/.kube/k3s.yaml
export KUBECONFIG="$HOME/.kube/k3s.yaml"

# 2. clone and configure
git clone https://github.com/verginjose/Personal-Finance-Assistant.git
cd Personal-Finance-Assistant
cp .env.example .env && chmod 600 .env
$EDITOR .env                                   # replace every CHANGE-ME

# 3. install kubeseal (single binary; match the vendored controller version)
curl -sSLo /tmp/kubeseal.tgz \
  https://github.com/bitnami-labs/sealed-secrets/releases/download/v0.41.2/kubeseal-0.41.2-linux-amd64.tar.gz
tar -xzf /tmp/kubeseal.tgz -C /tmp kubeseal && sudo install -m 0755 /tmp/kubeseal /usr/local/bin/kubeseal

# 4. install the secret and reload controllers
kubectl apply -f k8s/sealed-secrets/controller.yaml
kubectl apply -f k8s/reloader/reloader.yaml
kubectl -n kube-system rollout status deploy/sealed-secrets-controller

# 5. seal the secrets for THIS cluster (its key is new)
./k8s/seal-secrets.sh
git add k8s/sealed      # commit the regenerated files if you keep this cluster

# 6. bootstrap Argo CD, Istio sidecars
./k8s/apply.sh

# 7. register the repository and hand over to the Argo CD root
./argocd/apply.sh

# 8. Build, then explicitly promote a successful master run.
gh workflow run build.yml --ref master -f service=all
gh run watch
# Use the build run ID and attempt shown by GitHub in Application images with operation=deploy.
# On a prepared Fedora host see scripts/README.md for varavu deploy.

# 9. verify
./k8s/ci/debug.sh
kubectl -n argocd get applications                  # check PFA and Istio sync and health
```

Two host-level steps are not Kubernetes objects and stay manual:

- **Registry mirror** — containerd must treat `127.0.0.1:30500` as plain HTTP.
  Write `/etc/rancher/k3s/registries.yaml`, then `sudo systemctl restart k3s`
  (see [`k8s/ci/README.md`](k8s/ci/README.md), step 1).
- **Stable addresses** — kubelet pulls from the NodePort on loopback
  (`127.0.0.1:30500`); BuildKit pushes to the registry Service
  (`registry.pfa.svc:5000`). No LAN IP is hardcoded, so a DHCP address change
  does not break builds or image pulls.
- **GPU (optional)** — `./k8s/setup-k3s-nvidia.sh` for OCR.

Details: [`k8s/README.md`](k8s/README.md) (setup, fallbacks),
[`k8s/RUNBOOK.md`](k8s/RUNBOOK.md) (operations),
[`k8s/CHEATSHEET.md`](k8s/CHEATSHEET.md) (commands),
[`env/README.md`](env/README.md) (per-service env files).

---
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
