[Understand Varavu](../README.md) / [Operations](README.md) / [Previous · Systemd creds & hardening](systemd-creds-and-hardening.md) / [Next · Capacity and NVMe](capacity-and-nvme.md)

# How do single-source specs and CI generators prevent configuration drift across Varavu?

When one repository spans Kubernetes manifests, Docker Compose overrides, Prometheus scrape configs, Grafana Cloud dashboards/alerts, SQL migrations, and an offline web/Android client, hand-editing parallel files guarantees drift. Varavu solves this with a consistent engineering pattern across the codebase: **define one authoritative source, generate or cross-check derived artifacts in Python, and enforce zero drift on every pull request in [native-validation.yml](../../../.github/workflows/native-validation.yml)**.

```mermaid
flowchart LR
  subgraph Sources["Authoritative Sources (edit these)"]
    Spec["scripts/runtime_spec.py"]
    ObsSrc["observability/ (Prometheus, Vector,<br/>Grafana dashboards & rules)"]
    SQL["db-init/001..029*.sql"]
    Offline["docs/offline-capability-matrix.md"]
  end

  subgraph Generators["Generators & Verifiers (CI-enforced)"]
    Parity["scripts/varavu parity"]
    Render["observability/grafana/cloud/render.py --check<br/>+ inventory.py + runtime_rules.py + compose_dashboards.py"]
    PGTest["test_postgres_init.py"]
    OffCheck["scripts/check-offline-capabilities.py"]
  end

  subgraph Targets["Derived / Cross-checked Targets"]
    Dual["k8s/apps/*.yaml <-> docker-compose.yml<br/>+ compose.shared.yml + render-cloud.py"]
    Cloud["k8s/optional/grafana-cloud*-cutover/<br/>+ k8s/config/infra/*.yaml"]
    PGCM["k8s/config/infra/postgres-init.yaml"]
    Routes["edge-router/routes.yaml + Rust routes<br/>+ k8s/cluster-test/routes.txt"]
  end

  Spec --> Parity --> Dual
  ObsSrc --> Render --> Cloud
  SQL --> PGTest --> PGCM
  Offline --> OffCheck --> Routes
```

---

## The four drift-prevention contracts in this repository

| Contract | Source of truth | Verifier / Generator | What it catches before merge |
|---|---|---|---|
| **1. Dual-runtime parity** | [scripts/runtime_spec.py](../../../scripts/runtime_spec.py) | `python3 -B scripts/varavu parity` + [test_varavu.py](../../../scripts/test_varavu.py) | Missing Compose service, mismatched readiness probe port/path, broken image-digest mapping (`prepare-runtime.py`), mismatched `/srv/varavu/<name>` mount between K3s and Compose, or missing Prometheus scrape job / `metrics_path`. |
| **2. Observability & Cloud cutover** | `observability/` + base `k8s/infrastructure/` & `k8s/system/` | [render.py](../../../observability/grafana/cloud/render.py) (`--check`), [inventory.py](../../../observability/grafana/cloud/inventory.py), [runtime_rules.py](../../../observability/grafana/cloud/runtime_rules.py), [compose_dashboards.py](../../../observability/grafana/cloud/compose_dashboards.py), `observability/grafana/tests/` | Unregenerated Kustomize cutover overlays, metrics dropped by `remote_write` relabeling that an alert still queries, missing critical alert UIDs, or unrendered `k8s/config/infra/grafana-*.yaml` ConfigMaps. |
| **3. Offline capability & route inventory** | [docs/offline-capability-matrix.md](../../offline-capability-matrix.md) + Rust route files | [check-offline-capabilities.py](../../../scripts/check-offline-capabilities.py) + [test_cluster_test.py](../../../k8s/infrastructure/tests/test_cluster_test.py) | A new HTTP endpoint added in Rust without classifying its offline behavior (Android SQLCipher / browser vault / online-only) or updating the synthetic `cluster-test` route index. |
| **4. Database schema ConfigMap** | `db-init/001`–`029*.sql` | [test_postgres_init.py](../../../k8s/infrastructure/tests/test_postgres_init.py) + live PostgreSQL 15 init job in CI | A SQL migration added to `db-init/` that wasn't synced into `k8s/config/infra/postgres-init.yaml`, or invalid DDL/index definitions on a fresh PostgreSQL 15 instance. |

---

## Why this pattern matters for maintainability

1. **Zero manual checklists to remember:** Every cross-cutting invariant is executable code that fails fast in `deployment-contracts` (~1 minute on `ubuntu-latest`) before Argo CD or your laptop ever sees the change.
2. **Safe refactoring:** Because `scripts/varavu update` runs `parity()` *before* copying any file into `/opt/varavu-compose`, a broken local edit cannot be installed onto the host.
3. **Readable code over heavy frameworks:** Every generator and verifier is plain Python (`unittest` + `PyYAML` + `json`), making it easy to inspect, debug, and extend without learning a separate DSL.

---

## Run all four contract checks locally

```bash
python3 -B scripts/varavu parity
python3 scripts/check-offline-capabilities.py
python3 observability/grafana/cloud/render.py --check
python3 observability/grafana/cloud/inventory.py
python3 -B -m unittest discover -s scripts -p 'test_*.py'
python3 -B -m unittest discover -s observability/grafana/cloud
python3 -B -m unittest discover -s observability/grafana/tests -p 'test_*.py'
python3 -B -m unittest discover -s k8s/infrastructure/tests -p 'test_*.py'
```

---

Previous: [Systemd creds & hardening](systemd-creds-and-hardening.md) · Next: [Capacity and NVMe](capacity-and-nvme.md)
