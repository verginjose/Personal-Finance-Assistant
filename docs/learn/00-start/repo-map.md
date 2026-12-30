[Understand Varavu](../README.md) / [00 · Start](README.md) / [Previous · Architecture](architecture.md) / [Next · Glossary](glossary.md)

# Which directory and file should I open first?

Varavu is organized by runtime boundary: client apps (`frontend/`, `mobile/`), Rust and Python services (`auth-service/`, `command-service/`, `query-service/`, `ocr-service/`), edge routing (`edge-router/`), database schema (`db-init/`), cluster and host operations (`k8s/`, `argocd/`), telemetry (`observability/`), and load/validation tooling (`requests/`, `scripts/`).

```mermaid
flowchart TB
  Root["Personal-Finance-Assistant"]
  Root --> Client["Clients: frontend/ · mobile/"]
  Root --> Edge["Edge: edge-router/"]
  Root --> Svc["Services: auth-service/ · command-service/ · query-service/ · ocr-service/"]
  Root --> Schema["Schema: db-init/"]
  Root --> Infra["Cluster & GitOps: k8s/ · argocd/ · .github/workflows/"]
  Root --> Obs["Observability: observability/ · k8s/config/infra/"]
  Root --> Test["Verification: requests/ · scripts/ · k8s/cluster-test/"]
```

Each top-level folder maps cleanly to one responsibility. When a feature crosses boundaries—for example adding a new query route—you touch the service handler, the edge/frontend caller, the offline capability matrix, and the synthetic cluster-test route inventory together.

## Top-level repository map

| Directory | Status | Owns | Open these files first |
|---|---|---|---|
| `frontend/` | Active (Web + Android bundle source) | Vanilla ES-module Single Page Application (SPA), Nginx proxy config, service worker, encrypted browser vault, Vitest & Playwright suites | [app.js](../../../frontend/js/app.js), [api.js](../../../frontend/js/utils/api.js), [live-sync.js](../../../frontend/js/utils/live-sync.js), [notifications-center.js](../../../frontend/js/utils/notifications-center.js), [nginx.conf](../../../frontend/nginx.conf) |
| `mobile/` | Active (Android APK) | Capacitor wrapper, asset bundler, native Java plugins (SQLCipher offline ledger, notifications, appearance, back button), release versioning | [build-web.mjs](../../../mobile/build-web.mjs), [build-android.sh](../../../mobile/build-android.sh), [MainActivity.java](../../../mobile/native/MainActivity.java), [VaravuNotificationsPlugin.java](../../../mobile/native/VaravuNotificationsPlugin.java) |
| `edge-router/` | Active (API gateway) | Traefik v3 dynamic routing, ForwardAuth wiring, header sanitization, SSE stream buffering rules, local-test router | [routes.yaml](../../../edge-router/routes.yaml) |
| `auth-service/` | Active (Rust / Axum) | Login, registration, JWT signing/verification, HttpOnly refresh rotation, Redis rate limiting, ForwardAuth `/api/auth/verify`, stream tickets, user directory | [lib.rs](../../../auth-service/rust/lib.rs), [routes.rs](../../../auth-service/rust/routes.rs), [verify.rs](../../../auth-service/rust/auth/verify.rs), [sessions.rs](../../../auth-service/rust/auth/sessions.rs) |
| `command-service/` | Active (Rust / Axum) | All ledger/group/planning mutations, PostgreSQL primary writes, transactional outbox, Redis cache invalidation & WAL watermarks, MinIO receipt storage, RabbitMQ OCR publish, SSE stream hub & durable change feed | [lib.rs](../../../command-service/rust/lib.rs), [routes.rs](../../../command-service/rust/routes.rs), [expenses.rs](../../../command-service/rust/groups/expenses.rs), [jobs.rs](../../../command-service/rust/jobs.rs), [events.rs](../../../command-service/rust/notifications/events.rs), [changes.rs](../../../command-service/rust/notifications/changes.rs) |
| `query-service/` | Active (Rust / Axum) | Read-only ledger, dashboard, group balances/spending, analytics, planning reads, streaming replica WAL guard with primary fallback, Redis query cache | [lib.rs](../../../query-service/rust/lib.rs), [routes.rs](../../../query-service/rust/routes.rs), [replica.rs](../../../query-service/rust/replica.rs), [dashboard.rs](../../../query-service/rust/dashboard.rs), [groups.rs](../../../query-service/rust/groups.rs) |
| `ocr-service/` | Active (Python / FastAPI) | RabbitMQ consumer, MinIO download, PaddleOCR GPU extraction, deterministic receipt parser, Prometheus metrics | [main.py](../../../ocr-service/app/main.py), [receipt_parser.py](../../../ocr-service/app/receipt_parser.py), [metrics.py](../../../ocr-service/app/metrics.py) |
| `db-init/` | Active (PostgreSQL 15 DDL) | Ordered SQL migrations `001`–`029` across `auth`, `finance`, `groups`, and `activity` schemas (rendered into `k8s/config/infra/postgres-init.yaml`) | [001_create_schemas.sql](../../../db-init/001_create_schemas.sql), [021_expense_revisions.sql](../../../db-init/021_expense_revisions.sql), [026_outbox_delivery.sql](../../../db-init/026_outbox_delivery.sql), [029_recovery_email.sql](../../../db-init/029_recovery_email.sql) |
| `k8s/` | Active (local K3s cluster) | Namespaces, application Rollouts/Deployments, NetworkPolicies, Istio policies, Postgres/Redis/RabbitMQ/MinIO/VictoriaLogs/Prometheus/Grafana, rendered ConfigMaps, in-cluster CI/registry, host systemd units, synthetic Cluster Test | [Kustomization](../../../k8s/apps/Kustomization), [network-policies.yaml](../../../k8s/apps/network-policies.yaml), [mesh-policies.yaml](../../../k8s/apps/mesh-policies.yaml), [start.sh](../../../k8s/start.sh), [RUNBOOK.md](../../../k8s/RUNBOOK.md) |
| `argocd/` | Active (GitOps) | Root app-of-apps, wave-ordered Argo CD Applications (`05-secrets` → `40-edge`), opt-in Istio installer, Argo Rollouts installer | [root.yaml](../../../argocd/root.yaml), [20-apps.yaml](../../../argocd/apps/20-apps.yaml), [argocd/istio/README.md](../../../argocd/istio/README.md), [argocd/rollouts/README.md](../../../argocd/rollouts/README.md) |
| `observability/` | Active + historical | Source configs for Vector, Prometheus, Grafana dashboards & alert rules (rendered to `k8s/config/infra/`). `observability/clickhouse/` is **historical** only. | [vector.yaml](../../../observability/vector/vector.yaml), [prometheus.yml](../../../observability/prometheus/prometheus.yml), [rules.yml](../../../observability/grafana/provisioning/alerting/rules.yml) |
| `requests/` & `scripts/` | Active (host CLI, dual-runtime & validation) | Unified `varavu` host CLI, shared runtime spec & parity verifier, Compose/K3s switching & systemd units (`scripts/systemd/`), optional Portainer CE setup, thermal-guarded load generator, offline capability checker | [varavu](../../../scripts/varavu), [runtime_spec.py](../../../scripts/runtime_spec.py), [shared-runtime.md](../../../scripts/shared-runtime.md), [run_load_test.sh](../../../requests/run_load_test.sh), [check-offline-capabilities.py](../../../scripts/check-offline-capabilities.py) |
| `.github/workflows/` | Active (CI/CD) | Rust & Python validation, Android preview/release APK builds, in-cluster image build & promotion PRs, CodeQL, Trivy/security scans, 5-minute uptime check | [native-validation.yml](../../../.github/workflows/native-validation.yml), [build.yml](../../../.github/workflows/build.yml), [android-preview.yml](../../../.github/workflows/android-preview.yml) |

## Repository defaults vs. shared-runtime Compose vs. dev Compose

| Item | Checked-in default (K3s) | Fedora 24/7 Compose (`compose.shared.yml` + `compose.monitoring.yml` + `compose.grafana-cloud.yml`) | Standalone dev Compose (`docker-compose.yml`) |
|---|---|---|---|
| Metrics & alerts | RAM-only Prometheus (`remote_write`, `runtime="k3s"`) → Grafana Cloud | RAM-only Prometheus (`remote_write`, `runtime="compose"`) + `varavu-sampler.timer` → Grafana Cloud | Local Prometheus & Grafana |
| Log storage | Vector DaemonSet → Grafana Cloud Loki (local VictoriaLogs scaled to `0`) | `varavu-loki.timer` (`compose-loki.py`) → Grafana Cloud Loki | Local VictoriaLogs (`127.0.0.1:9428`) |
| Persistent data | `/srv/varavu/*` bind-mounted over K3s PVCs (`runtime.sh bind`) | `/srv/varavu/*` mounted directly (`:z`) | Named Docker volumes |
| Public tunnel | Optional (`k8s/a1/optional/cloudflared.yaml`) | Included (`cloudflared` service, encrypted token) | Optional (`cloudflared` service) |
| Service mesh | Opt-in Istio sidecars (`argocd/istio/install.sh`) | Not used | Not used |
| App replicas | Auth/Command/Query = 2 (`Rollout`), Frontend/OCR = 1 (`Rollout`), Edge = 1 (`Deployment`) | 1 container per service (synced from registry by digest) | 1 container per service |

> `observability/clickhouse/` and `k8s/sealed/clickhouse-secrets*.yaml` are **historical** remnants only. Optional local management UI on Compose is provided by `compose.portainer.yml` + [scripts/portainer.md](../../../scripts/portainer.md).

## Worked example: adding a new Query read endpoint

If you add `GET /api/query/groups/{group_id}/expenses/{expense_id}`, you touch five places:

1. Handler in [groups.rs](../../../query-service/rust/groups.rs) (enforce membership first).
2. Frontend caller in [split.js](../../../frontend/js/views/split.js).
3. Offline classification in [offline-capability-matrix.md](../../offline-capability-matrix.md) and [check-offline-capabilities.py](../../../scripts/check-offline-capabilities.py).
4. Synthetic route inventory in [routes.py](../../../k8s/cluster-test/routes.py), [check.py](../../../k8s/cluster-test/check.py), [routes.txt](../../../k8s/cluster-test/routes.txt), and [cluster-test-script.yaml](../../../k8s/apps/cluster-test-script.yaml).
5. Verification via `cargo test` in `query-service/`, `python3 scripts/check-offline-capabilities.py`, and `python3 -m unittest discover -s k8s/infrastructure/tests -p test_cluster_test.py`.

## Common failure when editing the wrong copy

Observability configs have **two** files: source files under `observability/` (and `db-init/`) and rendered Kubernetes ConfigMaps under `k8s/config/infra/`. Editing only `observability/grafana/provisioning/alerting/rules.yml` without syncing `k8s/config/infra/grafana-alerting.yaml` causes CI tests in `observability/grafana/tests/` to fail and leaves Argo CD deploying the old rule set.

## Verify locally

```bash
git status --short
python3 scripts/check-offline-capabilities.py
kubectl kustomize k8s/apps | grep -E '^(kind:|  name:)' | head -30
```
