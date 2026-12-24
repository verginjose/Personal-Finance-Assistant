[Understand Varavu](../README.md) / [Operations](README.md) / [Previous · Start, stop and recovery](start-stop-and-recovery.md) / [Next · Incident runbooks](incident-runbooks.md)

# How does Varavu monitor laptop thermals, RAM, and NVMe health—and shed load before hardware degrades?

Running PostgreSQL, Redis, RabbitMQ, MinIO, VictoriaLogs, Prometheus, Grafana, Istio, BuildKit, and a GPU OCR worker on a single Fedora laptop requires active hardware stewardship. Varavu layers **three distinct mechanisms**: continuous read-only host telemetry (`laptop_metrics.py` + the `laptop-metrics` DaemonSet), a fail-closed local load-test watchdog (`requests/laptop_guard.py`), and an optional runtime thermal guard (`requests/home_thermal_guard.py` + `k8s/home-safe/`).

Together they track CPU/GPU/Non-Volatile Memory Express (NVMe) temperatures, NVMe Self-Monitoring, Analysis and Reporting Technology (SMART) wear, memory pressure, swap-outs, and backup recency—shedding non-essential traffic before heat or swapping can harm the laptop.

```mermaid
flowchart LR
  HostSys["Fedora host:\n/sys, /proc, UDisks2 SMART,\n/var/lib/varavu-backup"] --> LM["varavu-laptop-metrics.service\n(laptop_metrics.py, every 15s/60s)"]
  LM -->|"Atomic write\n/run/varavu-laptop-metrics/host.prom"| NE["DaemonSet: laptop-metrics\n(pfa-system, node_exporter :9100)"]
  NE -->|"Prometheus scrape"| Prom["Prometheus & Grafana"]

  HostSys -->|"Optional home-safe\n(every 3s)"| TG["varavu-thermal-guard.service\n(home_thermal_guard.py)"]
  TG -->|"ACL user: pfa-thermal\nSET pfa:home-safe:thermal EX 12"| Redis["Redis"]
  Redis --> Auth["auth-service\n(50 / 25 / 10 RPS budget)"]
  Redis --> CmdAdm["command-service\n/internal/ocr-admission"]
  CmdAdm --> OCR["ocr-service\n(pause before next job)"]
```

The diagram reflects [k8s/host/laptop_metrics.py](../../../k8s/host/laptop_metrics.py), [k8s/system/laptop-metrics.yaml](../../../k8s/system/laptop-metrics.yaml), [requests/home_thermal_guard.py](../../../requests/home_thermal_guard.py), and [k8s/home-safe/README.md](../../../k8s/home-safe/README.md). Live temperatures, NVMe `percent_used`, and whether `varavu-thermal-guard.service` is installed must be verified on the host.

## 1. Always-on host & NVMe telemetry (`laptop_metrics.py` + `laptop-metrics`)

Instead of giving a Kubernetes pod privileged host access or `nvidia-smi` binaries, Varavu splits collection cleanly across two unprivileged components:

- **Host collector ([k8s/host/laptop_metrics.py](../../../k8s/host/laptop_metrics.py), installed by [install-laptop-metrics.sh](../../../k8s/host/install-laptop-metrics.sh)):** Runs as system user `varavu-metrics` under `varavu-laptop-metrics.service` with no listening socket. Every 15 seconds (and every 60 seconds for slow checks), it atomically writes `/run/varavu-laptop-metrics/host.prom` containing:
  - **NVMe SMART health (via UDisks2 D-Bus `busctl`, no raw block access):** `laptop_nvme_percent_used`, `avail_spare`, `spare_thresh`, `media_errors`, `unsafe_shutdowns`, `warning_temp_time`, `critical_temp_time`, `critical_warning`, and `updated_seconds`.
  - **Filesystem headroom:** `laptop_fs_size_bytes` and `laptop_fs_available_bytes` for `/`, `/home`, and `/var/lib/rancher/k3s`, plus `laptop_journal_bytes` for `/var/log/journal`.
  - **Physical network counters:** `laptop_net_{rx,tx}_{bytes,errors,dropped}_total` restricted to physical PCI interfaces (`device` exists, excluding `cni0`/`veth`/`flannel` double-counting).
  - **Power, CPU, and top-10 processes:** Intel RAPL package watts (`laptop_cpu_package_watts`), battery health/state, average CPU frequency, top 10 processes by CPU/RSS (executable name only, never command-line arguments), `laptop_backup_success_seconds`, and opt-in `laptop_gpu_temperature_celsius` (enabled only with `--gpu-temperature` and skipped unless the NVIDIA PCI device's `power/runtime_status == "active"`, so polling never wakes a sleeping GPU).
- **In-cluster exporter ([k8s/system/laptop-metrics.yaml](../../../k8s/system/laptop-metrics.yaml)):** A non-root (`uid 65534`), read-only `DaemonSet` running `prom/node-exporter:v1.13.1` in `pfa-system` on `:9100` with no ServiceAccount token and no host network. It mounts only narrow read-only host paths (`/proc/stat`, `meminfo`, `loadavg`, `diskstats`, `pressure`, `/sys/class/hwmon`, `devices`, `power_supply`, and `/run/varavu-laptop-metrics`), filtering hwmon chips to Intel cores, NVMe, DDR5 DIMMs (`spd5118`/`jc42`), and ThinkPad/Lenovo/Legion fans.

## 2. Fail-closed load-test watchdog (`requests/laptop_guard.py`)

Local load tests (`./requests/run_load_test.sh`) run under [requests/laptop_guard.py](../../../requests/laptop_guard.py) (`--local-sensors`), which enforces hardcoded, non-relaxable hardware limits:

| Limit category | CPU temp | GPU temp | NVMe composite temp | Available RAM | Host CPU % | Other immediate aborts |
|---|---|---|---|---|---|---|
| Preflight start (`START`, must stay cool for **60 s**) | `≤ 85 °C` | `≤ 55 °C` | `≤ 85 °C` | `≥ 8 GiB` | `≤ 50%` | Stale sample (>3 s), missing sensor, `memory_pressure_full > 1%`, any swap-out |
| Runtime (`LIMITS`, confirmed over 2 s CPU/GPU or 5 s SSD) | `< 90 °C` | `< 65 °C` | `< 90 °C` | `≥ 6 GiB` | `< 80%` | 10-minute hard runtime limit, any `pswpout` increment |
| Immediate critical (`CRITICAL`, 0 s grace) | `≥ 90 °C` | `≥ 75 °C` | `≥ 90 °C` | — | — | Sensor failure never defaults to 0 °C |

> **Historical note:** [requests/laptop_guard.py](../../../requests/laptop_guard.py) still contains a `serve` mode with `/arm`, `/disarm`, and `/trip` endpoints that patched `ocr-service/scale` to 0. As documented in [k8s/RUNBOOK.md](../../../k8s/RUNBOOK.md), the in-cluster `laptop-health` service and its OCR-scaling RBAC have been removed; local load runs now use `--local-sensors` without changing `ocr-service` replicas.

## 3. Optional `k8s/home-safe` thermal guard and capacity profile

The opt-in [k8s/home-safe](../../../k8s/home-safe/README.md) overlay pairs a tighter application footprint (1 replica each for Auth/Query/Command/OCR, smaller DB pools `5`/`10`/`8` + `3`, `TOKIO_WORKER_THREADS=2`, `RATE_LIMIT_DISABLED=false`) with `varavu-thermal-guard.service` ([requests/home_thermal_guard.py](../../../requests/home_thermal_guard.py), installed by [k8s/host/install-thermal-guard.sh](../../../k8s/host/install-thermal-guard.sh)):

- **Scoped Redis ACL:** Uses a dedicated Redis user `pfa-thermal` allowed **only** to `SET pfa:home-safe:thermal` (with a **12-second TTL** refreshed every 3 seconds).
- **State machine (`ThermalState`):**
  - Starts in **`hot`** (fail-closed). Any invalid sensor, `cpu_c >= 85`, `gpu_c >= 75`, `available_gib < 6`, or `swapout_pages > 0` transitions immediately to **`hot`**.
  - Sustained elevated readings (`cpu_c >= 80` for 30 s, `gpu_c >= 65` for 5 s, `ssd_c >= 65` for 30 s, `cpu_percent >= 75` for 60 s) transition to **`warm`**.
  - Recovery requires **3 minutes (`180s`)** of cool samples (`cpu_c < 75`, `gpu_c < 60`, `ssd_c < 60`, `available_gib >= 8`, `cpu_percent < 60`) to move to **`recovery`**, and another **3 minutes** to reach **`normal`**.
- **Runtime shedding when `PFA_HOME_SAFE=true`:**
  - `auth-service` enforces a shared Redis public budget: **50 RPS** (`normal`), **25 RPS** (`warm`/`recovery`), **10 RPS** (`hot` or expired/stale key). Analytics and OCR submissions return `503` with `Retry-After` whenever telemetry is degraded; logout stays exempt.
  - `ocr-service` polls `GET /internal/ocr-admission` before starting each queued receipt and pauses until `pfa:home-safe:thermal == "normal"`.

## Storage and NVMe write budgets across the cluster

| Persistent volume / path | Size / retention | How write amplification is bounded |
|---|---|---|
| `buildkit-cache` (`pfa-system`) | 40 GiB PVC | `buildkitd` scales to `0` at rest; `build.yml` prunes `ocr-base` layers after every build; `max-parallelism = 1` and `cpu: "2"` limit build heat |
| `registry-data` (`pfa`) | 50 GiB PVC | Hourly `registry-gc` CronJob keeps 2 tags per `finance/*` repo (plus deployed tags) and collects untagged blobs |
| `cargo-cache` (`pfa`) | 4 GiB PVC | Pull-through Nginx cache (`inactive=90d`) avoids re-downloading crates |
| `victorialogs` (`pfa`) | 7-day retention (`-retentionPeriod=7d`) | Vector drops noisy health-probe log lines before storage |
| `minio` (`pfa`) | 10 GiB PVC | Uploads capped at 12 MiB raw / 24 MiB normalized; rejected OCR uploads deleted immediately |
| `~/pfa-backups/` (host) | Unbounded | Manual pruning / off-device archival required; monitored via `laptop_fs_available_bytes` |

## Worked example: laptop heats up during a heavy OCR + build window under `home-safe`

1. GPU reaches `66 °C` for 5 seconds while a user is uploading receipts under `k8s/home-safe`.
2. `home_thermal_guard.py` transitions from `normal` to `warm` and executes `SET pfa:home-safe:thermal warm EX 12`.
3. `auth-service` immediately steps down its public rate limit from 50 RPS to 25 RPS and returns `503` (`Retry-After`) to new OCR/analytics submissions.
4. `ocr-service` finishes its single in-flight receipt, then pauses before starting the next queued job because `/internal/ocr-admission` now returns `503`.
5. After the GPU drops below `60 °C` (and CPU/SSD/RAM stay cool) for 3 minutes, the guard enters `recovery` (still 25 RPS); 3 minutes later it restores `normal` (50 RPS) and OCR resumes automatically.

## Realistic failure case: thermal guard service stopped while `k8s/home-safe` is active

If `varavu-thermal-guard.service` is stopped or loses connectivity to Redis while `pfa-apps` is running the `k8s/home-safe` overlay, the `pfa:home-safe:thermal` key expires after 12 seconds. Both `auth-service` and `command-service`'s `/internal/ocr-admission` treat a missing key as **fail-closed degraded (`hot`)**: public traffic drops to 10 RPS and OCR/analytics return `503`. Always switch `pfa-apps` back to `k8s/apps` *before* disabling `varavu-thermal-guard.service`.

## Safe read-only verification

Run the guard and laptop-metrics unit tests locally:

```bash
python3 -I -m unittest discover -s requests -p 'test_*guard*.py' -v
python3 -I -m unittest discover -s k8s/host -p 'test_laptop_metrics.py' -v
```

On the Fedora host and cluster, inspect live metrics without changing state:

```bash
head -n 30 /run/varavu-laptop-metrics/host.prom 2>/dev/null || echo "host metrics file not present"
kubectl -n pfa-system get pods -l app=laptop-metrics
kubectl -n pfa top pods
```
