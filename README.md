# Varavu

*Personal finance, kept straight.*

[![Rust](https://img.shields.io/badge/rust-1.100-000000?style=for-the-badge&logo=rust)](https://www.rust-lang.org/)
[![JavaScript](https://img.shields.io/badge/javascript-ES6+-F7DF1E?style=for-the-badge&logo=javascript&logoColor=black)](https://developer.mozilla.org/en-US/docs/Web/JavaScript)
[![HTML5](https://img.shields.io/badge/html5-Vanilla-E34F26?style=for-the-badge&logo=html5&logoColor=white)](https://developer.mozilla.org/en-US/docs/Web/HTML)
[![Axum](https://img.shields.io/badge/axum-0.8-1F425F?style=for-the-badge)](https://github.com/tokio-rs/axum)
[![Docker](https://img.shields.io/badge/docker-24.0.5-2496ED?style=for-the-badge&logo=docker)](https://www.docker.com/)
[![PostgreSQL]( https://img.shields.io/badge/postgresql-15-336791?style=for-the-badge&logo=postgresql)](https://www.postgresql.org/)
[![Redis](https://img.shields.io/badge/redis-7-DC382D?style=for-the-badge&logo=redis&logoColor=white)](https://redis.io/)
[![RabbitMQ](https://img.shields.io/badge/rabbitmq-3-FF6600?style=for-the-badge&logo=rabbitmq&logoColor=white)](https://www.rabbitmq.com/)
[![MinIO](https://img.shields.io/badge/minio-RELEASE-C7202C?style=for-the-badge&logo=minio&logoColor=white)](https://minio.io/)
[![Groq](https://img.shields.io/badge/groq-LLM-F55036?style=for-the-badge)](https://groq.com/)
[![ClickHouse](https://img.shields.io/badge/clickhouse-24.8-FFCC01?style=for-the-badge&logo=clickhouse&logoColor=white)](https://clickhouse.com/)
[![Vector](https://img.shields.io/badge/vector-0.41.1-000000?style=for-the-badge&logo=vector&logoColor=white)](https://vector.dev/)
[![Grafana](https://img.shields.io/badge/grafana-11.1.4-F46800?style=for-the-badge&logo=grafana)](https://grafana.com/)

A comprehensive, production-ready personal finance platform built on a microservices architecture. Varavu (Tamil *varavu*, the credit side of a ledger) enables users to track income and expenses, manage split bills, define savings goals, automatically extract structured data from scanned receipts, and receive AI-generated financial insights. 

A browser reaches the HTML and JavaScript frontend through Traefik, or through
the Cloudflare Tunnel on the public instance. Traefik authenticates API requests
with Auth and routes them to Command or Query.

---
## Architecture Overview

```mermaid
flowchart LR
    Browser["Browser · Home, Groups, ledger"]
    Cloudflare["Cloudflare"]
    subgraph Cluster["Local k3s · Finance"]
        Tunnel["Cloudflare Tunnel connector"]
        Edge["Traefik edge router"]
        Frontend["Nginx frontend"]
        Auth["Rust Auth"]
        Command["Rust Command · writes, uploads, SSE"]
        Query["Rust Query · reads and analytics"]
        Primary["PostgreSQL primary"]
        Replica["PostgreSQL streaming replica"]
        Redis["Redis · sessions, WAL markers, spending cache"]
        Broker["RabbitMQ · OCR jobs"]
        Objects["MinIO · private receipt storage"]
        OCR["Python OCR worker"]
        Vector["Vector · pod logs"]
        ClickHouse["ClickHouse"]
        Prometheus["Prometheus"]
        Grafana["Grafana"]
        GitOps["Argo CD"]
    end
    GitHub["GitHub Actions · image builds and promotion"]
    Browser --> Cloudflare --> Tunnel --> Edge
    Edge --> Frontend
    Edge -->|"ForwardAuth"| Auth
    Edge -->|"Mutations, uploads, notifications"| Command
    Edge -->|"Ledger, group and analytics reads"| Query
    Auth --> Primary
    Auth --> Redis
    Command --> Primary
    Command --> Redis
    Primary -->|"WAL replication"| Replica
    Query --> Replica
    Query --> Redis
    Command --> Objects
    Command -->|"OCR upload job"| Broker --> OCR
    OCR --> Objects
    OCR -->|"OCR result"| Command
    Command -.->|"SSE via edge"| Browser
    Command -.-> Vector
    Query -.-> Vector
    Vector --> ClickHouse --> Grafana
    Prometheus -->|"Scrape metrics"| Command
    Prometheus -->|"Scrape metrics"| Query
    Prometheus --> Grafana
    GitHub -->|"Merge image-promotion PR"| GitOps
    GitOps -->|"Reconcile manifests"| Frontend
```

---
## Key Features

- **Income and expense tracking** lets you record, categorize, and search transactions by name or note. From Home, choose Personal or an active group when adding a transaction.
- **Subscriptions** track recurring charges and upcoming dates. Compare the next charge with estimated daily and monthly costs, or change the billing frequency.
- **Savings Goals**: Users can define target amounts and deadlines for specific goals (e.g., "Vacation Fund"). The platform tracks progress and calculates required monthly contributions.
- **Category Budgets**: Set hard spending limits across different categories (e.g., "Food", "Entertainment"). Real-time analytics track your burn rate to prevent overspending.
- **Group expenses** support equal, percentage, and exact-amount splits. Spending shows one pie for the selected month or all time, with named shares and a currency selector where needed. The Expenses feed labels recorded settlements, and outstanding amounts you owe are shown in amber.
- **AI-Powered Financial Insights**: Aggregates your transaction history and feeds it securely into the Groq LLM API to generate personalized, actionable insights.
- **OCR Receipt Parsing**: Upload an image of a receipt, and the backend uses PaddleOCR to instantly extract the merchant, total amount, and date for one-click ingestion.

---
## System Architecture & Data Flow

This platform is engineered as a highly scalable, event-driven microservices ecosystem following CQRS (Command Query Responsibility Segregation) patterns.

### 1. Client Application (Frontend)
The user interface is engineered as a lightning-fast Single Page Application (SPA).
- **Zero-Dependency Core**: Built purely with Vanilla JavaScript (ES6 Modules) and native HTML5/CSS3 to guarantee near-instant load times.
- **Server-Sent Events (SSE)**: Establishes a real-time, persistent connection with the backend to receive instant UI updates (e.g., when a background AI batch job finishes).

### 2. Edge: Traefik + Rust Auth and Storage
All API traffic passes through **Traefik** (`edge-router:8080`).
- **Routing**: `/api/auth/**` goes to Rust auth; writes under `/api/upsert/**`
  go to Command, reads go to Query; `/api/analytics/**` goes to Query.
- **Authentication**: Traefik strips client identity headers and calls Rust
  ForwardAuth, which checks JWT signatures, expiry, Redis revocation and session
  versions, then provides the trusted `X-User-Id`. Redis rate limits are shared
  across edge replicas. Short-lived stream tickets authenticate SSE only.
- **Storage**: the Rust storage module in `command-service:8081` spools bounded uploads to disk, checks
  media signatures, stores private objects in MinIO, and confirms durable OCR
  jobs through RabbitMQ. Receipt reads check ownership/group access in Command.
- **Compatibility**: Rust auth retains the existing `auth.users` schema, BCrypt
  passwords, JWT claims, refresh cookies and Redis session keys. Concurrent
  refreshes converge on one session pair during the 60-second grace period.
- **Management endpoints** run on private port 9090 for the Rust services.

### 3. Core Business Services (CQRS Pattern)
- **Auth Service**: See §2 — a Rust/Axum service (`auth-service:8082`)
  with its own database schema and the same JWT secret as storage.
- **Command Service**: Rust/Axum (`command-service:8081`), the primary operational engine. It executes every mutation (transactions, budgets, goals, shared group bills), persists canonical state to the **PostgreSQL primary**, and publishes cache-invalidation tokens to Redis.
- **Query Service**: Rust/Axum (`query-service:8084`), reading from the streaming **PostgreSQL replica**. It serves the ledger, analytics, goals and group reads, and provides AI-powered insights through the configured LLM provider.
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
- **Receipt OCR.** Command stores an uploaded receipt in private MinIO storage
  and publishes an OCR job to RabbitMQ. The OCR worker downloads and parses it,
  then returns the result to Command. The UI receives an update through SSE.

### 5. Telemetry & Observability Pipeline
A robust, enterprise-grade observability stack monitors the entire cluster.
- **Log Aggregation (Vector & ClickHouse)**: Every microservice outputs structured JSON logs. **Vector** acts as an ultra-fast, lightweight log aggregator that reads Kubernetes pod logs, sanitizes the payloads (redacting PII like emails and passwords), and ships the logs in bulk to **ClickHouse**—a columnar database optimized for massive analytical queries.
- **Metrics Scraping (Prometheus)**: Every backend service exposes `/actuator/prometheus`. **Prometheus** periodically scrapes these endpoints to collect HTTP latencies, connection-pool statuses and process metrics. It also scrapes kubelet's **cAdvisor** endpoint (`/metrics/cadvisor`), which is where per-pod CPU, memory and restart metrics come from. Additionally, Vector computes real-time error rates from the log streams and exposes them as native Prometheus metrics.
- **Visualization (Grafana)**: **Grafana** serves as the single pane of glass. It is pre-configured with ClickHouse and Prometheus data sources and four dashboards: *Finance Assistant — Overview & Debug*, *Pods — CPU / memory / restarts*, *Redis — Debug & Runbook*, and *Postgres — Debug & Runbook*.

---

## Learn this system

| If you want to… | Read |
|---|---|
| Understand the concepts (gateway, JWT, CQRS, SSE, event flow) | this file, §Architecture |
| Look up **one service or pod**: what it does, its port, config, health check, logs, debug commands, common failures | [`k8s/SERVICES.md`](k8s/SERVICES.md) |
| Operate it day to day: deploy, access, debug, Grafana, data queries | [`k8s/RUNBOOK.md`](k8s/RUNBOOK.md) |
| Start/stop safely and prove no data was lost | [`k8s/START-STOP.md`](k8s/START-STOP.md) |
| Understand CI/CD and how a push becomes a running pod | [`k8s/README.md`](k8s/README.md) and [`k8s/ci/README.md`](k8s/ci/README.md) |

---
## Quick Start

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
| `clickhouse` | 8123 | internal only |

### 3. Verify System Health
```bash
curl http://localhost:8080/actuator/health          # API Gateway
curl http://localhost:8080/api/auth/health          # Auth Service (through the gateway)
kubectl -n pfa get pods                             # k3s: all workloads
```

### 4. Execute the Golden Test
```bash
python3 requests/run_golden_test.py --users 50
```
The golden test performs a full system validation and load test: identity,
realistic transaction history, daily/weekly/monthly subscriptions (outbox and
recurring scheduler), security races, OCR receipt ingestion, split expenses
(EQUAL / PERCENTAGE / EXACT), cache eviction and read-model consistency.
Expected outcome: `PASS` with every check green. See
`requests/GOLDEN_TEST_PLAN.md` for the full coverage map.

Against the k3s cluster, port-forward the gateway first and point the test at it:
```bash
kubectl port-forward -n pfa svc/edge-router 18090:8080 &
cd requests
python3 run_golden_test.py --users 100 --groups 10 --think-time 1.0 \
  --bills 10 --base-url http://localhost:18090 \
  --out golden-report.myrun.json --csv golden-users.myrun.csv
```
The exit code is **0 = PASS, 1 = FAIL**; the verdict is also printed at the end
and stored as `"verdict"` in the report. Without `--out` / `--csv` the test
writes `golden-report.json` and `golden-users.csv` into `requests/`. Defaults
are 50 users; `--seed 11` (the default) makes the generated data deterministic.

| Flag | Meaning |
|---|---|
| `--users`, `--groups`, `--members-per-group` | load shape |
| `--txns`, `--months`, `--deletes` | personal transaction history per user |
| `--expenses` | shared expenses per member |
| `--bills` | OCR uploads per user (sampled from the 200-image dataset) |
| `--think-time` | pause between a user's requests (`1.0` is realistic) |
| `--cache-timeout` | how long the cache-consistency stages wait to converge (default 45 s) |
| `--realistic` | spread arrivals and trim synthetic bursts so percentiles model real traffic (see `requests/GOLDEN_TEST_PLAN.md`) |
| `--ramp-seconds` | realistic mode: window over which each stage's users start (default 20) |
| `--refresh-race-fraction` | realistic mode: share of users that run the 4-way refresh race (default 5%) |
| `--base-url` | gateway URL, or set `GATEWAY_URL` in the environment |

For a sustained soak (one full run every 10 minutes for 5 hours, keeping the
port-forward alive between runs):
```bash
cd requests && ./golden_soak.sh
```
Progress goes to `golden-soak-<timestamp>.log`; each run writes its own
`golden-report.soak-<timestamp>-runNN.json` plus a one-line summary.

---
## Kubernetes Deployment (local k3s)

The local [k3s](https://k3s.io) cluster runs one Finance deployment, with
application workloads in `pfa` and platform services in `pfa-system`. Argo CD
manages both namespaces from `master`.

```text
Merge source PR → GitHub Actions on the in-cluster runner
                → on-demand BuildKit builds the changed service images
                → push images to the in-cluster registry
                → merge the image-promotion PR
                → Argo CD syncs the Deployment image references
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

# 6. infrastructure, services and ingress
./k8s/apply.sh

# 7. install Argo CD and hand over
./argocd/apply.sh

# 8. first image build (the manifests pin images in the in-cluster registry)
gh workflow run build-and-deploy -f service=all
#    no gh? GitHub → Actions → build-and-deploy → Run workflow → service: all
#    The runner from step 7 registers within a minute. Until the build finishes
#    the service pods sit in ImagePullBackOff and then start on their own.

# 9. verify
./k8s/ci/debug.sh
kubectl -n argocd get applications                  # six, all Synced/Healthy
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
- AI-driven insight generation and cache eviction workflows via Kafka.
- Analytics generation and complex aggregation workflows.

The suite can be executed locally using the commands outlined above. Continuous Integration pipelines are configured to execute this script on every push to ensure system integrity. The Rust services are checked with `cargo clippy --locked` and `cargo build --locked`; the Python golden suite is the end-to-end gate.
Rust development: [code structure and test crates](docs/rust-code-guide.md).
