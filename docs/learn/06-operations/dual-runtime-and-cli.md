[Understand Varavu](../README.md) / [Operations](README.md) / [Previous · Start, stop, and recovery](start-stop-and-recovery.md) / [Next · Systemd creds & hardening](systemd-creds-and-hardening.md)

# How does Varavu run both K3s and Docker Compose on one laptop without losing data or alerts?

For a move to or from the [two OCI VMs](oci-compose.md), run the CLI as your SSH user. The Fedora service conflict below protects only the local mounts. See [what moves when you switch](../00-start/architecture.md#what-moves-when-you-switch).

Varavu solves a classic homelab tension: **Kubernetes (K3s + Argo CD + Istio + BuildKit)** is great for GitOps, canary rollouts, in-cluster image builds, and learning production infrastructure, while **Docker Compose** uses far less CPU and memory for 24/7 single-instance hosting. Instead of choosing only one—or maintaining two separate databases—Varavu runs a **single-host, dual-runtime architecture** where **both platforms share the exact same physical data directories on disk**, and **only one platform runs at a time**.

```mermaid
flowchart TB
  User["Operator / Boot"] --> CLI["varavu CLI (/usr/local/bin/varavu)<br/>status · doctor · switch · update · backup · restore"]
  CLI --> Switch["systemd mutual exclusion<br/>(Conflicts= + /run/varavu-switch.lock)"]
  Switch -->|"Dev / CI / GitOps"| K3s["k3s.service<br/>Argo CD · Istio · Rollouts · BuildKit<br/>runtime.sh bind -> PVC bind mounts"]
  Switch -->|"24/7 low-overhead"| Compose["varavu.service (Docker Compose)<br/>Single-instance apps + cloudflared<br/>systemd-creds -> tmpfs /run/varavu"]
  K3s --> Storage[("/srv/varavu/<br/>postgres-primary · postgres-replica<br/>redis · rabbitmq · minio · paddle-model-cache")]
  Compose --> Storage
  K3s -. "runtime=k3s" .-> Cloud["Grafana Cloud Free<br/>Metrics · Logs · Runtime-scoped alerts"]
  Compose -. "runtime=compose" .-> Cloud
```

The diagram shows the core mental model: **one host, one dataset (`/srv/varavu`), two mutually exclusive runtimes, and one CLI (`varavu`)**.

---

## 1. Shared storage: how K3s PVCs and Compose bind mounts see the same files

Originally, K3s stored stateful data in local-path PVC directories under `/var/lib/rancher/k3s/storage/pvc-...`. During the one-time offline migration ([scripts/migrate-storage.sh](../../../scripts/migrate-storage.sh)), those six application directories were copied with checksum verification into `/srv/varavu/` and recorded in `/srv/varavu/storage.map`.

Now both runtimes point to `/srv/varavu/` in two different ways:

| Runtime | How it reaches `/srv/varavu/<name>` | Config file |
|---|---|---|
| **Docker Compose** | Direct container bind mounts (`/srv/varavu/<name>:<dest>:z`) | [compose.shared.yml](../../../compose.shared.yml) |
| **K3s** | `k3s.service.d/varavu.conf` runs `ExecStartPre=/opt/varavu-compose/scripts/runtime.sh bind`, which bind-mounts each `/srv/varavu/<name>` directory *over* its original `/var/lib/rancher/k3s/storage/pvc-...` path before K3s starts | [scripts/systemd/k3s-varavu.conf](../../../scripts/systemd/k3s-varavu.conf) |

**Why data cannot be corrupted by both runtimes mounting at once:**
1. **Systemd `Conflicts=`:** `varavu.service` declares `Conflicts=k3s.service` and `k3s.service.d/varavu.conf` declares `Conflicts=varavu.service`.
2. **Exclusive locks:** Switching, updates, and restores acquire non-blocking `flock` locks on `/run/varavu-switch.lock` and `/run/varavu-migration.lock`.
3. **Clean K3s teardown:** Switching from K3s to Compose runs `/usr/local/bin/k3s-killall.sh` and verifies zero surviving `containerd-shim` processes before Compose starts.

---

## 2. Encrypted credentials without plaintext on disk

K3s stores secrets in Kubernetes `Secret` objects, which Compose cannot read directly. Rather than writing plaintext `.env` files under `/opt/varavu-compose/`, the installer pipes each secret into `systemd-creds encrypt` under `/etc/varavu/*.cred` (bound to the host's systemd key).

When `varavu.service` starts:
1. Systemd creates a private in-memory `tmpfs` directory at `/run/varavu` (`RuntimeDirectoryMode=0700`, `UMask=0077`).
2. Secrets are decrypted only into `/run/varavu` for the active startup.
3. When `varavu.service` stops, systemd automatically wipes `/run/varavu`.

---

## 3. Keeping container images in sync between K3s and Compose

All five backend application images (`edge-router`, `auth-service`, `command-service`, `query-service`, `ocr-service`) are built by BuildKit inside K3s and promoted by SHA-256 digest in `k8s/apps/*.yaml`. (The static frontend is deployed separately to Cloudflare Workers Static Assets via `wrangler.jsonc`.)

When you run `sudo varavu switch compose` after a new build:
1. [scripts/prepare-runtime.py](../../../scripts/prepare-runtime.py) reads the deployed image digests from K3s.
2. Each registry digest (`127.0.0.1:30500/finance/<app>@sha256:<hex>`) is mapped to a deterministic local Docker tag (`varavu/<app>:<hex>`).
3. Only changed digests are imported into Docker via `skopeo` over mTLS before K3s shuts down, so Compose always runs the exact same binaries as K3s without rebuilding.

---

## 4. How the `varavu` CLI and `runtime_spec.py` prevent drift

Dual-runtime setups usually break when Kubernetes manifests, Compose files, and Prometheus configs slowly drift apart. Varavu prevents this with two small Python files:

- **[scripts/runtime_spec.py](../../../scripts/runtime_spec.py) (Single Source of Truth):** Lists the 5 backend apps and their readiness probes, the 6 shared storage mounts, the 9 shared Prometheus scrape jobs, and the public API health endpoints. Its `parity()` function runs in CI (`.github/workflows/native-validation.yml`) and before every `varavu update`, failing immediately if a K3s manifest, Compose mount, port mapping, or Prometheus scrape job disagrees.
- **[scripts/varavu](../../../scripts/varavu) (Unified Host CLI):** Installed at `/usr/local/bin/varavu` (`#!/usr/bin/python3 -IB`). It wraps day-to-day operations across Fedora (K3s/Compose), OCI, and Grafana Cloud into one consistent interface:
  - `varavu status` / `varavu urls` / `sudo varavu doctor` / `sudo varavu ps` — inspect Fedora + OCI states, endpoints, running pods/containers, live storage bindings, image digests, Prometheus `up == 1` targets, and public HTTPS routes.
  - `sudo varavu stats [--sort cpu|mem]` — normalized Varavu workload + platform (`k3s.service` / `docker + containerd`) CPU and memory usage, excluding host OS and desktop processes.
  - `sudo varavu logs [service] [-n N] [-f]` / `sudo varavu restart <service>` — inspect or stream logs on either runtime, or restart one Compose service.
  - `varavu switch oci|compose|k3s` / `sudo varavu stop` — safe runtime transitions (syncing latest K3s images and PostgreSQL + MinIO data between Fedora and OCI).
  - `varavu grafana sync [--check] [--oci-only]` — push repo dashboard and alert query edits directly to Grafana Cloud while preserving runtime gates.
  - `sudo varavu update [--check]` — syntax-checks and atomically copies only changed managed files from the repo into `/opt/varavu-compose`, `/etc/systemd/system`, and `/usr/local/bin/varavu`, rolling back on any failure without restarting workloads.
  - `sudo varavu backups` / `sudo varavu backup [--full]` — list available backups, run online `pg_dump` for whichever runtime is active, or create a verified offline full archive of `/srv/varavu`.
  - `sudo varavu restore <archive> [--activate]` — verifies the archive offline in a sibling staging directory, checks `findmnt` to confirm nothing is mounted, and uses Linux `renameat2(..., RENAME_EXCHANGE)` to atomically swap `/srv/varavu` with the staged restore while preserving your previous data at the staging path.

---

## 5. Runtime-aware observability on Grafana Cloud

Switching platforms used to trigger false PagerDuty alerts (for example, K3s pod alerts firing while K3s was intentionally stopped). Now both runtimes push to the same Grafana Cloud Free workspace with an explicit `runtime` label:

| Signal | K3s (`runtime="k3s"`) | Compose (`runtime="compose"`) |
|---|---|---|
| **Metrics** | RAM-only `Deployment/prometheus` (`remote_write`) | RAM-only Compose Prometheus (`render-cloud.py`) + `varavu-sampler.timer` (`container-metrics.py`) |
| **Logs** | `DaemonSet/vector` → Grafana Cloud Loki | `varavu-loki.timer` (`compose-loki.py`) → Grafana Cloud Loki (every 30s) |
| **Synthetic checks** | `CronJob/cluster-test` (`:00`, `:30` IST) | `varavu-cluster-test.timer` (`cluster-test-runner.py`, `:00`, `:30` IST) |
| **Alerts & dashboards** | Scoped by `runtime="k3s"` | Scoped by `runtime="compose"` (`runtime_rules.py`, `compose_dashboards.py`) |

Because all Compose timers declare `PartOf=varavu.service`, stopping Compose automatically stops the sampler, Loki forwarder, and Cluster Test timer cleanly.

---

## Worked example: editing a script and switching to Compose

1. You update a helper script in the repo and verify parity locally:
   ```bash
   varavu parity
   ```
2. Preview and apply the host update without interrupting live traffic:
   ```bash
   sudo ./scripts/varavu update --check
   sudo ./scripts/varavu update
   ```
3. Switch from K3s to Docker Compose and confirm everything is healthy:
   ```bash
   sudo varavu switch compose
   sudo varavu doctor
   ```

## Realistic failure cases

- **Skipping `varavu update` after editing a repo script:** Systemd runs the installed copies under `/opt/varavu-compose/scripts/`, not your git checkout. Always run `sudo varavu update` so `/opt/varavu-compose` and `/usr/local/bin/varavu` stay in sync with the repo.
- **Starting `docker compose up` manually against `docker-compose.yml`:** Never run the base dev Compose file against `/srv/varavu` while K3s or `varavu.service` is active—always go through `varavu switch` or `systemctl` so locks and `Conflicts=` protect your databases.

---

Previous: [Start, stop, and recovery](start-stop-and-recovery.md) · Next: [Systemd creds & hardening](systemd-creds-and-hardening.md)
