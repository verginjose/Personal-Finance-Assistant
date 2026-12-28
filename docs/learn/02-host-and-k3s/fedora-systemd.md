[Understand Varavu](../README.md) / [Host and K3s](README.md) / [Previous · Overview](README.md) · [Next · Node IP and routing](node-ip-and-routing.md)

# What Fedora OS settings and systemd units keep the Varavu laptop running safely?

A stock Fedora workstation is tuned for desktop power saving and interactive shells, not for running 20+ containers around the clock. It suspends when you close the lid, enforces SELinux (Security-Enhanced Linux) policies that reject improperly labeled binaries and host mounts, caps root's `inotify` instances at `128`, and drops forwarded pod traffic in `firewalld`. Varavu's `k8s/host/` directory and `k8s/setup-k3s-nvidia.sh` configure Fedora declaratively through `systemd` units, user timers, `logind` drop-ins, and kernel `sysctl` parameters.

```mermaid
flowchart TB
  subgraph SystemdRoot["System-level systemd units (/etc/systemd/system/)"]
    NodeIP["k3s-node-ip.service (oneshot, Before=k3s.service)"]
    K3s["k3s.service (cluster control plane + kubelet + containerd)"]
    Metrics["varavu-laptop-metrics.service (user: varavu-metrics, -> /run/varavu-laptop-metrics/host.prom)"]
    ProbeT["varavu-website-probe.timer (every 60s) -> varavu-website-probe.service (-> website.prom)"]
    Therm["varavu-thermal-guard.service (optional, DynamicUser, -> Redis pfa:home-safe:thermal)"]
  end

  subgraph SystemdUser["User-level systemd timers (~/.config/systemd/user/)"]
    BakT["varavu-backup.timer (00:00 & 12:00, Persistent=true) -> varavu-backup.service"]
    ResT["varavu-restore-check.timer (Sun 12:30, Persistent=true) -> varavu-restore-check.service"]
  end

  subgraph HostOS["Fedora host tuning"]
    Lid["/etc/systemd/logind.conf.d/99-always-on.conf (lid/idle = ignore)"]
    Inotify["/etc/sysctl.d/99-k3s-inotify.conf (instances=8192, watches=524288)"]
    SELinux["SELinux: bin_t on /usr/local/bin/k3s, container_file_t on /run/varavu-laptop-metrics"]
  end

  NodeIP -->|"guarantees dummy0 10.99.99.1"| K3s
  Metrics -->|"textfile dir mounted into laptop-metrics DaemonSet"| K3s
  ProbeT -->|"writes website.prom alongside host.prom"| Metrics
  BakT -->|"kubectl exec pg_dump -> ~/pfa-backups"| K3s
  ResT -->|"rootless Podman offline restore test"| BakT
  HostOS -. "enables reliable operation of" .-> SystemdRoot
```

Notice the strict privilege separation: `varavu-laptop-metrics.service` and `varavu-website-probe.service` run as an unprivileged `varavu-metrics` system user with no listening sockets (they write `.prom` textfiles into `/run/varavu-laptop-metrics` for the `laptop-metrics` DaemonSet's `node_exporter` to read), `varavu-thermal-guard.service` runs under `DynamicUser=yes` with `LoadCredential=`, and PostgreSQL backups run in your **user** systemd manager using `~/.kube/k3s.yaml` and rootless Podman.

## Complete inventory of Fedora host units and scripts (`k8s/host/`)

| Unit or config | Scope | Schedule / lifecycle | What it does | Repo source |
|---|---|---|---|---|
| `k3s-node-ip.service` | System (`root`) | `oneshot`, `Before=k3s.service` | Creates `dummy0` with `10.99.99.1/32` before K3s boots | [k3s-node-ip.service](../../../k8s/host/k3s-node-ip.service) |
| `varavu-laptop-metrics.service` | System (`varavu-metrics`) | `simple` daemon (15s fast / 60s slow loop) | Writes physical NIC counters, disk free space, CPU RAPL power, battery health, NVMe SMART (via UDisks2 D-Bus), top-10 process RSS/CPU, backup timestamp, and optional GPU temp to `/run/varavu-laptop-metrics/host.prom` | [varavu-laptop-metrics.service](../../../k8s/host/varavu-laptop-metrics.service), [laptop_metrics.py](../../../k8s/host/laptop_metrics.py) |
| `50-varavu-gpu-temperature.conf` | System drop-in (**optional**) | Installed via `--gpu-temperature` | Relaxes `PrivateDevices=yes` to `DevicePolicy=closed` + `/dev/nvidiactl` & `/dev/nvidia0` so `laptop_metrics.py` reads GPU temp **only** when runtime PCI status is `active` (avoids waking a sleeping GPU) | [gpu-temperature.conf](../../../k8s/host/gpu-temperature.conf), [install-laptop-metrics.sh](../../../k8s/host/install-laptop-metrics.sh) |
| `varavu-website-probe.{timer,service}` | System (`varavu-metrics`) | Every 60s (`OnUnitActiveSec=60s`) | Probes `https://verginjose.cloud` on `/`, `/api/query/health`, `/api/query/analytics/health`, `/api/bill/health` and writes `/run/varavu-laptop-metrics/website.prom` | [varavu-website-probe.timer](../../../k8s/host/varavu-website-probe.timer), [website_probe.py](../../../k8s/host/website_probe.py) |
| `varavu-thermal-guard.service` | System (`DynamicUser`, **optional**) | `simple` daemon (3s samples, 12s Redis TTL) | Publishes host thermal/RAM/swap state to private Redis key `pfa:home-safe:thermal` using scoped ACL user `pfa-thermal` for the `k8s/home-safe/` overlay | [varavu-thermal-guard.service](../../../k8s/host/varavu-thermal-guard.service), [install-thermal-guard.sh](../../../k8s/host/install-thermal-guard.sh) |
| `varavu-backup.{timer,service}` | User (`systemctl --user`) | `00:00` and `12:00` daily (`Persistent=true`) | Runs `pg_dump` via `kubectl exec postgres-primary-0` into private `~/pfa-backups/pfa-*.sql` (`UMask=0077`) and updates `/var/lib/varavu-backup/last-success` | [varavu-backup.timer](../../../k8s/host/varavu-backup.timer), [backup-postgres.sh](../../../k8s/host/backup-postgres.sh) |
| `varavu-restore-check.{timer,service}` | User (`systemctl --user`) | Sundays `12:30` (`Persistent=true`) | Streams the latest dump into an isolated `--network none` rootless Podman `postgres:15.20-alpine3.24` container with a `1g` tmpfs and verifies core table counts | [varavu-restore-check.timer](../../../k8s/host/varavu-restore-check.timer), [test-postgres-restore.sh](../../../k8s/host/test-postgres-restore.sh) |
| `99-always-on.conf` | `systemd-logind` drop-in | Reloads `systemd-logind` | Sets `HandleLidSwitch`, `HandleLidSwitchExternalPower`, `HandleLidSwitchDocked`, and `IdleAction` to `ignore` | [fix-lid-suspend.sh](../../../k8s/host/fix-lid-suspend.sh) |

## Dual-runtime Compose units (`scripts/systemd/`)

When the host is migrated to the shared-storage dual-runtime setup (`sudo ./scripts/install-compose.sh`, kept up to date by `sudo varavu update`), five additional system units and one K3s drop-in coordinate K3s vs. Docker Compose:

| Unit or drop-in | Scope | Schedule / lifecycle | What it does | Repo source |
|---|---|---|---|---|
| `varavu.service` | System (`root`) | Boot default after migration (`Conflicts=k3s.service`) | Decrypts `/etc/varavu/*.cred` into tmpfs `/run/varavu` via `systemd-creds`, starts the Docker Compose stack over `/srv/varavu`, verifies HTTP health & PG replication, then starts `cloudflared` | [varavu.service](../../../scripts/systemd/varavu.service) |
| `k3s.service.d/varavu.conf` | System drop-in (`root`) | Attached to `k3s.service` (`Conflicts=varavu.service`) | Requires `/srv/varavu` and `/opt/varavu-compose`, and runs `ExecStartPre=/opt/varavu-compose/scripts/runtime.sh bind` so K3s PVCs mount the shared `/srv/varavu/*` directories | [k3s-varavu.conf](../../../scripts/systemd/k3s-varavu.conf) |
| `varavu-sampler.{timer,service}` | System (`root`) | Every `30s` (`PartOf=varavu.service`) | Samples running Compose containers and `cluster-test` systemd timer state into `/run/varavu-laptop-metrics/` for Prometheus | [varavu-sampler.timer](../../../scripts/systemd/varavu-sampler.timer), [container-metrics.py](../../../scripts/container-metrics.py) |
| `varavu-loki.{timer,service}` | System (`root`) | Every `30s` (`PartOf=varavu.service`) | Forwards filtered Compose container logs to Grafana Cloud Loki using encrypted systemd credentials | [varavu-loki.timer](../../../scripts/systemd/varavu-loki.timer), [compose-loki.py](../../../scripts/compose-loki.py) |
| `varavu-cluster-test.{timer,service}` | System (unprivileged service) | `:00` & `:30` `Asia/Kolkata` (`PartOf=varavu.service`, `Requisite=varavu.service`) | Runs the same synthetic journeys and hourly OCR benchmark against Compose (`127.0.0.1:3001` + public HTTPS) and feeds `kube_cronjob_*` metrics | [varavu-cluster-test.timer](../../../scripts/systemd/varavu-cluster-test.timer), [cluster-test-runner.py](../../../scripts/cluster-test-runner.py) |

## Three Fedora-specific OS requirements

1. **SELinux labels:**
   - The K3s install script moves `/usr/local/bin/k3s` out of `/tmp`, leaving it labeled `user_tmp_t` on Fedora so `systemd` fails with `status=203/EXEC`. [k8s/setup-k3s-nvidia.sh](../../../k8s/setup-k3s-nvidia.sh) fixes this with `restorecon -v /usr/local/bin/k3s || chcon -t bin_t /usr/local/bin/k3s`.
   - `varavu-laptop-metrics.service` runs `ExecStartPre=-+/usr/bin/chcon -h -t container_file_t /run/varavu-laptop-metrics` so the unprivileged `laptop-metrics` container in `pfa-system` can read `host.prom` and `website.prom` without disabling SELinux.
2. **Kernel `inotify` limits:**
   - Fedora's default `fs.inotify.max_user_instances = 128` is quickly exhausted by `kubelet`, `containerd`, the NVIDIA device plugin, Vector, and local IDEs, causing pods to fail with `too many open files`. `setup-k3s-nvidia.sh` persists `fs.inotify.max_user_instances = 8192` and `fs.inotify.max_user_watches = 524288` in `/etc/sysctl.d/99-k3s-inotify.conf`.
3. **Always-on lid behavior without masking `suspend.target`:**
   - Simply masking `suspend.target` can make `systemd-logind` spin CPU logging `Unit suspend.target is masked` every time the lid closes. [k8s/host/fix-lid-suspend.sh](../../../k8s/host/fix-lid-suspend.sh) sets the four `logind` properties to `ignore` and includes a `--check` mode that samples `systemd-logind` CPU and journal errors for 10 seconds to prove zero suspend-error churn.

> **Runtime facts requiring live host verification:** Which optional units are currently enabled (especially `varavu-thermal-guard.service` and the `--gpu-temperature` drop-in), whether `loginctl enable-linger` is set for user timers when logged out, and live SELinux mode (`getenforce`) can only be checked on the Fedora laptop itself.

## Worked example: closing the laptop lid while backups and probes continue

With `fix-lid-suspend.sh`, `install-laptop-metrics.sh`, and `install-backup.sh` applied:

1. You close the laptop lid. `systemd-logind` sees `HandleLidSwitch=ignore` and keeps the machine awake with zero suspend-error spam.
2. Every 15 seconds, `varavu-laptop-metrics.service` atomically replaces `/run/varavu-laptop-metrics/host.prom` (using `tempfile` + `os.replace` so `node_exporter` never reads a half-written file).
3. Every 60 seconds, `varavu-website-probe.timer` fires `website_probe.py`, checks the four public routes on `https://verginjose.cloud`, and writes `website.prom`.
4. At 12:00 local time, `varavu-backup.timer` invokes `backup-postgres.sh`, acquires an `flock` on `~/pfa-backups/.backup.lock` (so a manual `./stop.sh` cannot race with a scheduled dump), writes a complete `.sql` dump, and updates `/var/lib/varavu-backup/last-success`, which `laptop_metrics.py` then publishes to Prometheus as `laptop_backup_success_seconds`.

## Realistic failure case: `k3s.service` fails immediately with `status=203/EXEC` or pods log `too many open files`

- **Failure A (`status=203/EXEC`):** After manually re-downloading K3s on Fedora with SELinux enforcing, `systemctl start k3s` exits immediately before K3s logs a single line. `ls -Z /usr/local/bin/k3s` reveals `user_tmp_t` instead of `bin_t`. Restoring the context (`sudo restorecon -v /usr/local/bin/k3s`) resolves it cleanly.
- **Failure B (`too many open files` in pods):** If `/etc/sysctl.d/99-k3s-inotify.conf` is absent, pods (especially Vector tailing `/var/log/pods` or Rust/Go file watchers) crash with `EMFILE` / `too many open files` even when per-process `ulimit -n` is high, because `fs.inotify.max_user_instances` is per-UID across the entire host.

## Safe read-only verification commands

```bash
# 1. Check Fedora SELinux mode and K3s binary label
getenforce
ls -Z /usr/local/bin/k3s /run/varavu-laptop-metrics 2>/dev/null || true

# 2. Check inotify kernel parameters
sysctl fs.inotify.max_user_instances fs.inotify.max_user_watches

# 3. Verify lid-close settings and zero suspend errors (read-only --check mode)
bash k8s/host/fix-lid-suspend.sh --check

# 4. Inspect active Varavu runtimes, units, and timers
varavu status
systemctl list-units 'k3s*' 'varavu*' --all --no-pager
systemctl --user list-timers 'varavu-*' --all --no-pager
```

Illustrative `sysctl` output on a configured host:

```text
fs.inotify.max_user_instances = 8192
fs.inotify.max_user_watches = 524288
```

---

Previous: [Host and K3s overview](README.md) · Next: [Node IP and routing](node-ip-and-routing.md)
