[Understand Varavu](../README.md) / [07 · Observability](README.md) / [Previous · Signal map](signal-map.md) / [Next · K3s and container logs](k3s-and-container-logs.md)

# What does the Fedora laptop log before Kubernetes even sees it?

Varavu runs on a single Fedora laptop hosting K3s alongside desktop processes. Power cuts, Wi-Fi switches, lid-suspend loops, kernel OOM kills, SELinux denials, NVMe thermal spikes, and scheduled backups happen **outside** pods and are **not collected by Vector**. When pods vanish simultaneously or K3s stops answering, the Fedora `systemd` journal is your primary source of truth.

```mermaid
flowchart TD
  Kernel["Linux kernel (OOM, NVMe, GPU, thermal)"] --> Journal["systemd-journald (/var/log/journal)"]
  Units["Host units (k3s, logind, NetworkManager, thermal-guard)"] --> Journal
  UserUnits["User timers (varavu-backup, varavu-restore-check)"] --> Journal
  Audit["SELinux AVC denials"] --> AuditLog["/var/log/audit/audit.log & journal"]
  Helper["varavu-laptop-metrics & website-probe"] -->|"textfile .prom"| NE["laptop-metrics DaemonSet"]
  NE -->|"15s scrape"| Prom["Prometheus & Laptop dashboard"]
  Journal --> CLI["journalctl (read-only CLI)"]
```

Hardware counters flow into Prometheus through [`laptop-metrics`](../../../k8s/system/laptop-metrics.yaml) and [`laptop_metrics.py`](../../../k8s/host/laptop_metrics.py), so Grafana alerts on high temperatures, disk fill, battery drain, and overdue backups. The explanatory event logs for *why* the host throttled, rebooted, dropped Wi-Fi, or failed a backup stay exclusively on the Fedora host.

## Boot IDs and correlating previous boots with pod restarts

Every boot gets a unique boot ID (`0` is current, `-1` is the previous boot). If all pods in `pfa` show identical `start_time_seconds` or sudden restarts without `OOMKilled`, check whether the laptop rebooted, suspended, or was stopped cleanly via [`stop-finance-host.sh`](../../../k8s/host/stop-finance-host.sh).

```sh
# List recorded boots with start/end timestamps
journalctl --list-boots

# Inspect the last 60 lines of the previous boot in UTC
journalctl -b -1 --utc -n 60 --no-pager

# Check whether K3s stopped cleanly or crashed in the previous boot
journalctl -b -1 -u k3s --utc -n 50 --no-pager
```

> **Unverified runtime note**: Whether previous boots appear depends on persistent journal storage (`/var/log/journal`) and host `/etc/systemd/journald.conf` size limits, which are managed on the Fedora host outside git. [`laptop_metrics.py`](../../../k8s/host/laptop_metrics.py) measures `/var/log/journal/*/*.journal*` (`laptop_journal_bytes`), which assumes persistent storage is enabled, but verify with `journalctl --disk-usage`.

## Host units installed by this repository

| Unit | Scope | Script / manifest | What it does | How to inspect |
|---|---|---|---|---|
| `k3s-node-ip.service` | System | [`k3s-node-ip.service`](../../../k8s/host/k3s-node-ip.service) | Creates `dummy0` with `10.99.99.1/32` before K3s starts so Wi-Fi IP changes do not break cluster endpoints | `journalctl -u k3s-node-ip.service --utc -n 30` |
| `varavu-laptop-metrics.service` | System | [`varavu-laptop-metrics.service`](../../../k8s/host/varavu-laptop-metrics.service), [`laptop_metrics.py`](../../../k8s/host/laptop_metrics.py) | Writes `/run/varavu-laptop-metrics/host.prom` every 15s (NVMe SMART via UDisks2, optional NVIDIA temp, filesystem space, top-10 processes, backup freshness) | `journalctl -u varavu-laptop-metrics.service --since "1h ago" --utc` |
| `varavu-website-probe.timer` / `.service` | System | [`varavu-website-probe.timer`](../../../k8s/host/varavu-website-probe.timer), [`website_probe.py`](../../../k8s/host/website_probe.py) | Probes 4 public HTTPS routes every 60s and writes `/run/varavu-laptop-metrics/website.prom` | `systemctl status varavu-website-probe.timer` and `journalctl -u varavu-website-probe.service -n 30 --utc` |
| `varavu-thermal-guard.service` | System | [`varavu-thermal-guard.service`](../../../k8s/host/varavu-thermal-guard.service) | Optional home-safe guard polling CPU/GPU/NVMe/RAM every 3s and writing `pfa:home-safe:thermal` (12s TTL) to Redis | `journalctl -u varavu-thermal-guard.service --since "30m ago" --utc` |
| `varavu-backup.timer` / `.service` | User (`--user`) | [`varavu-backup.timer`](../../../k8s/host/varavu-backup.timer), [`backup-postgres.sh`](../../../k8s/host/backup-postgres.sh) | Runs `pg_dump` at 00:00 and 12:00 local time (persistent catch-up) into `~/pfa-backups` and updates `/var/lib/varavu-backup/last-success` | `journalctl --user -u varavu-backup.service -n 40 --utc` |
| `varavu-restore-check.timer` / `.service` | User (`--user`) | [`varavu-restore-check.timer`](../../../k8s/host/varavu-restore-check.timer), [`test-postgres-restore.sh`](../../../k8s/host/test-postgres-restore.sh) | Sundays 12:30 local time: restores latest dump into isolated rootless Podman PostgreSQL; suppresses SQL details to avoid leaking user data into journal | `journalctl --user -u varavu-restore-check.service -n 40 --utc` |

## What to check for specific host failures

### 1. Lid suspend and scheduled downtime
Closed-lid laptops can repeatedly attempt suspend and spin `systemd-logind` CPU. [`fix-lid-suspend.sh`](../../../k8s/host/fix-lid-suspend.sh) installs `/etc/systemd/logind.conf.d/99-always-on.conf` (`HandleLidSwitch*=ignore`, `IdleAction=ignore`) and checks for suspend-error loops. Planned shutdowns via [`stop-finance-host.sh`](../../../k8s/host/stop-finance-host.sh) run a pre-stop PostgreSQL backup before stopping K3s and reaping shims.

```sh
journalctl -u systemd-logind --since "2 hours ago" --utc --no-pager
bash k8s/host/fix-lid-suspend.sh --check
```

### 2. Wi-Fi switches, DNS, and firewall
When the laptop moves across Wi-Fi networks, DHCP hands out a new IP and DNS resolver. `k3s-node-ip.service` keeps the K3s node IP pinned to `10.99.99.1`, and [`coredns-custom.yaml`](../../../k8s/infrastructure/coredns-custom.yaml) pins cluster DNS upstream to `1.1.1.1` / `8.8.8.8`. Host-level outages or firewall changes still appear in `NetworkManager` and `firewalld`:

```sh
journalctl -u NetworkManager -u firewalld --since "1 hour ago" --utc -n 50 --no-pager
ip -4 addr show dummy0
```

### 3. Kernel OOM kills, SELinux denials, GPU, thermal, and NVMe
- **OOM kills**: A pod hitting its container memory limit triggers a cgroup OOM kill in the kernel log (`Memory cgroup out of memory: Killed process ...`), while host-wide RAM exhaustion kills arbitrary desktop or cluster processes.
- **SELinux denials**: Fedora runs SELinux in Enforcing mode. Rootless BuildKit uses `seLinuxOptions.type: spc_t` ([`buildkit.yaml`](../../../k8s/system/buildkit.yaml)) and `install-laptop-metrics.sh` labels `/run/varavu-laptop-metrics` for container reads. Mislabelled mounts fail with `Permission denied` inside pods and `avc: denied` on the host.
- **Thermal, GPU, and NVMe**: CPU throttling increments `node_cpu_core_throttles_total`; GPU temperature requires [`install-laptop-metrics.sh --gpu-temperature`](../../../observability/grafana/README.md#optional-nvidia-temperature) and only samples while PCI runtime status is `active` (suspended GPUs leave blank chart gaps by design). OEM Samsung NVMe drives (e.g., PM9B1) can report false `80.85 °C` spikes under APST deep idle; see [`observability/grafana/README.md`](../../../observability/grafana/README.md#nvme-smart-and-installation) for the `nvme_core.default_ps_max_latency_us=0` mitigation and why Grafana alerts require 8 consecutive samples over 2 minutes above threshold.

```sh
# Kernel OOM, thermal, NVMe, and GPU/NVIDIA messages
journalctl -k --since "2 hours ago" --utc --no-pager | grep -iE 'oom|killed process|thermal|throttl|nvme|nvidia|xid'

# Recent SELinux AVC denials (read-only)
journalctl -t audit --since "1 hour ago" --utc --no-pager | grep -i 'avc'
```

## Correlating a host event with a pod restart

1. Record the pod's restart timestamp in UTC from `kubectl -n pfa describe pod <pod>` (`Last State: Terminated ... Finished`).
2. Compare that timestamp against `journalctl --list-boots` to see if the entire laptop rebooted.
3. Run `journalctl -k --since "<T-2m>" --until "<T+2m>" --utc` for OOM or hardware resets.
4. Check the **Laptop — Temperature & resources** dashboard ([`laptop.json`](../../../observability/grafana/dashboards/laptop.json)) over the exact same UTC window for CPU/GPU/NVMe temperature spikes, RAM exhaustion, or AC power loss.

## Summary

Prometheus and Grafana watch the laptop's vital signs every 15 seconds, but host event logs stay in `systemd-journald` and `/var/log/audit`. Always check boot IDs, kernel OOM/thermal/NVMe messages, SELinux AVCs, and host unit journals whenever multiple pods restart together or backups/probes go stale. Next, move one layer up to [K3s and container logs](k3s-and-container-logs.md).
