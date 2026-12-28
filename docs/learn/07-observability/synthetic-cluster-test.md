[Understand Varavu](../README.md) / [07 · Observability](README.md) / [Previous · Grafana Cloud](grafana-cloud.md) / [Next · Delivery and admin logs](delivery-and-admin-logs.md)

# How does Varavu prove the live app works end-to-end across K3s, Compose, and the public internet?

For the separate OCI VM, see [OCI monitoring](../06-operations/oci-compose.md#5-install-separate-oci-monitoring) and [Cluster Test and CPU thresholds](../06-operations/oci-compose.md#6-run-cluster-test-and-assess-cpu).

A green `Ready` pod or `Up` Docker container only proves a process answered its local health probe—it does **not** prove Cloudflare Tunnel routing, Istio VirtualService host matching, Traefik ForwardAuth, PostgreSQL read-after-write consistency, Redis session rotation, or GPU OCR receipt parsing actually work together. Varavu layers **three independent synthetic probes** so broken user journeys are caught within minutes regardless of which runtime is active.

```mermaid
flowchart TB
  subgraph External["1. External black-box uptime (every 5m)"]
    GHA[".github/workflows/uptime.yml<br/>(GitHub Actions cloud runner)"] -->|"HTTPS GET"| CF["https://verginjose.cloud"]
  end

  subgraph HostProbe["2. Host public route probe (every 60s)"]
    WP["varavu-website-probe.timer<br/>(k8s/host/website_probe.py)"] -->|"HTTPS GET 4 routes"| CF
    WP -->|"writes website.prom"| Prom["Prometheus -> Grafana Cloud"]
  end

  subgraph Synthetic["3. Authenticated synthetic journey (:00 & :30 IST)"]
    K3sJob["K3s: CronJob/cluster-test<br/>(k8s/cluster-test/check.py)"]
    CompJob["Compose: varavu-cluster-test.timer<br/>(scripts/cluster-test-runner.py -> check.py)"]
    K3sJob -->|"kube-state-metrics"| Prom
    CompJob -->|"touch scheduled/success -> varavu-sampler"| Prom
  end

  K3sJob -->|"Full auth + CRUD + split + hourly OCR"| App["Varavu Stack"]
  CompJob -->|"127.0.0.1:3001 + public HTTPS"| App
```

---

## 1. Why three layers of probes?

| Layer | Schedule | What it tests | What it catches that others miss |
|---|---|---|---|
| **GitHub Actions `uptime.yml`** | Every 5 min | External HTTPS availability from outside your home network | Home WAN outage, laptop power loss, Cloudflare DNS/Tunnel disconnect. |
| **`varavu-website-probe.timer`** ([website_probe.py](../../../k8s/host/website_probe.py)) | Every 60s | Public HTTPS status & latency for `/`, `/api/query/health`, `/api/query/analytics/health`, `/api/bill/health` | Fast detection (60s) of Cloudflare/Traefik/frontend regressions in Grafana Cloud dashboards. |
| **`cluster-test`** ([k8s/cluster-test/check.py](../../../k8s/cluster-test/check.py)) | `:00` & `:30` IST | Authenticated multi-step user journeys (login, ledger writes/reads, group splits, hourly GPU OCR receipt benchmark) + automatic cleanup | Broken JWT/ForwardAuth, PostgreSQL write/replica lag bugs, RabbitMQ/MinIO/OCR stalls, Istio route mismatches. |

---

## 2. Testing production safely without polluting real data

Running synthetic writes against a live personal finance database requires strict guardrails:

1. **Deterministic synthetic accounts:** Test credentials are derived from a private `SEED` (stored in a Kubernetes Secret on K3s and encrypted with `systemd-creds` at `/etc/varavu/cluster-test-seed.cred` on Compose). Real user accounts are never touched.
2. **Self-cleaning fixtures:** Every created transaction, group expense, and uploaded receipt fixture is cleaned up by the journey itself (backed up by the daily `test-data-cleanup` CronJob on K3s).
3. **Rate-limit awareness:** Because `cluster-test` goes through the real Traefik + `auth-service` rate limits, avoid triggering extra manual runs right next to `:00` or `:30` IST.
4. **Route-inventory drift guard:** [k8s/cluster-test/routes.txt](../../../k8s/cluster-test/routes.txt) and [test_cluster_test.py](../../../k8s/infrastructure/tests/test_cluster_test.py) verify in CI that newly added API routes are accounted for in the synthetic test suite.

---

## 3. Running the exact same test and metrics on both K3s and Compose

Rather than maintaining two different test scripts or two different sets of Grafana alerts:

- **Same test code:** On Compose, [scripts/enable-cluster-test.sh](../../../scripts/enable-cluster-test.sh) stages `check.py`, `routes.txt`, and `receipt.png` into `/usr/local/lib/varavu-cluster-test/`. [scripts/cluster-test-runner.py](../../../scripts/cluster-test-runner.py) (10 lines) loads `cluster-test-seed` from `$CREDENTIALS_DIRECTORY` and executes `check.py` unchanged inside the heavily sandboxed [varavu-cluster-test.service](../../../scripts/systemd/varavu-cluster-test.service).
- **Same Prometheus metric names (`kube_cronjob_*`):**
  - On K3s, `kube-state-metrics` (`workload-state`) naturally emits `kube_cronjob_status_last_schedule_time`, `kube_cronjob_status_last_successful_time`, `kube_cronjob_created`, etc.
  - On Compose, `varavu-cluster-test.service` runs `ExecStartPre=/usr/bin/touch /var/lib/varavu-cluster-test/scheduled` and `ExecStartPost=/usr/bin/touch /var/lib/varavu-cluster-test/success`. Every 30s, `varavu-sampler.timer` ([scripts/container-metrics.py](../../../scripts/container-metrics.py)) reads those marker timestamps and emits the **exact same five `kube_cronjob_*` metrics** with `job="workload-state"`, `namespace="pfa"`, `cronjob="cluster-test"`, and `runtime="compose"`.
  - Result: Grafana Cloud dashboards and the 45-minute stale/failure alert work identically on both platforms.

---

## Safe read-only verification commands

```bash
# Run Cluster Test contract tests locally (no cluster required)
python3 -B -m unittest discover -s k8s/infrastructure/tests -p test_cluster_test.py
python3 -B -m unittest scripts/test_compose_cluster_test.py

# On the host: check K3s CronJob or Compose timer history
kubectl -n pfa get cronjob,jobs -l app=cluster-test 2>/dev/null || true
systemctl list-timers varavu-cluster-test.timer --all --no-pager
sudo journalctl -u varavu-cluster-test.service -n 30 --no-pager
```

---

Previous: [Grafana Cloud](grafana-cloud.md) · Next: [Delivery and admin logs](delivery-and-admin-logs.md)
