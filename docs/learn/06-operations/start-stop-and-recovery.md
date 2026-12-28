[Understand Varavu](../README.md) / [Operations](README.md) / [Previous · Android release](android-release.md) / [Next · Dual-runtime & CLI](dual-runtime-and-cli.md)

# How do start, stop, scheduled backups, and restore checks keep data safe across laptop restarts?

All stateful data in Varavu—PostgreSQL primary/replica, Redis, RabbitMQ, MinIO, VictoriaLogs, Prometheus, Grafana, the local OCI registry, BuildKit cache, and PaddleOCR models—persists on `local-path` PersistentVolumeClaims (PVCs) under `/var/lib/rancher/k3s/storage`. Stopping Varavu with `./stop.sh` (or `./k8s/stop.sh`) takes a fresh PostgreSQL backup, snapshots live resource definitions into a cluster Secret, protects PVCs and PVs with `Retain` policies, removes the running pods and Argo Applications, and leaves every data volume untouched.

On the next `./start.sh` (or `./k8s/start.sh`), Varavu starts K3s if needed, restores the saved resources before re-enabling Argo CD reconciliation, waits for workloads to become Ready, runs an overdue backup check, and re-opens local UI port-forwards.

```mermaid
flowchart TB
  Stop["./stop.sh --yes [--all]"] --> Backup["backup-postgres.sh --before-stop\n(fail-closed: aborts stop on error)"]
  Backup --> Pause["finance-deployment.py stop\n1. Skip Argo reconcile\n2. Retain PVCs & PVs\n3. Scale workloads to 0\n4. Archive gzip Secret in workspace-system\n5. Orphan-delete Argo Apps + delete workloads"]
  Pause -->|"If --all"| HostStop["stop-finance-host.sh\n(legacy Docker + k3s-killall.sh\n+ verify 0 containerd-shims)"]
  Start["./start.sh"] --> K3sUp["Ensure k3s active + node Ready"]
  K3sUp --> Restore["finance-deployment.py restore\n(reapply Apps held -> reapply resources\n-> unhold Apps -> delete snapshot)"]
  Restore --> Wait["Wait for Deployments/Rollouts/\nStatefulSets/DaemonSets Ready"]
  Wait --> Overdue["backup-postgres.sh --if-overdue\n(warn only if failed)"]
  Overdue --> PF["Start local UI port-forwards\n(frontend, Grafana, Prometheus,\nMinIO, RabbitMQ, Argo CD)"]
```

The diagram captures [k8s/stop.sh](../../../k8s/stop.sh), [k8s/start.sh](../../../k8s/start.sh), [k8s/finance-deployment.py](../../../k8s/finance-deployment.py), [k8s/host/stop-finance-host.sh](../../../k8s/host/stop-finance-host.sh), and [k8s/host/backup-postgres.sh](../../../k8s/host/backup-postgres.sh). Live PVC counts, systemd timer schedules, and backup file freshness must be verified on the host.

## Unified dual-runtime CLI (`varavu`)

On a migrated Fedora host with shared `/srv/varavu` storage, [scripts/varavu](../../../scripts/varavu) (installed at `/usr/local/bin/varavu`) is the primary operator entry point for both K3s and Docker Compose:

| Command | What it does |
|---|---|
| `varavu status` | Shows `k3s` and `varavu` systemd states plus all `varavu-*` timers |
| `varavu parity` | Offline check (also in CI) comparing K3s manifests, Compose files, mounts, probes, and Prometheus scrape jobs via [runtime_spec.py](../../../scripts/runtime_spec.py) |
| `sudo varavu doctor` | Verifies live `/srv/varavu/storage.map` bindings, deployed image digests, all 9 shared Prometheus targets (`up == 1`), and public HTTPS routes |
| `sudo varavu switch compose` | Stops K3s (`k3s-killall.sh`), syncs any newly built registry images into Docker (`prepare-runtime.py`), and starts `varavu.service` |
| `sudo varavu switch k3s` | Stops `varavu.service`, bind-mounts `/srv/varavu/*` over K3s PVCs (`runtime.sh bind`), and starts `k3s.service` |
| `sudo varavu stop` | Stops whichever runtime is active (including `k3s-killall.sh` on K3s) |
| `sudo varavu update [--check]` | Validates parity and syntax, atomically updates managed scripts/units/CLI under `/opt/varavu-compose`, `/etc/systemd/system`, and `/usr/local/bin/varavu` (with rollback on error, no workload restart) |
| `sudo varavu backups` / `backup [--full]` | Lists available dumps/archives, runs online `pg_dump` for the active runtime, or creates a verified offline tar archive of `/srv/varavu` when stopped |
| `sudo varavu restore <archive> [--activate]` | Extracts, compares, and optionally atomically swaps (`/srv/varavu` ↔ staged copy via `renameat2`) an offline full backup |
| `sudo varavu ps` / `stats [--sort cpu\|mem]` | Lists running pods/containers, or shows sorted Varavu workload + platform CPU/memory usage (excluding host OS) |
| `sudo varavu logs [service] [-n N] [-f]` / `restart <service>` / `varavu urls` | Streams/inspects logs on the active runtime, restarts one Compose service, or prints public and local URLs |

For optional web-based container management on Compose, [scripts/portainer.sh](../../../scripts/portainer.sh) and [compose.portainer.yml](../../../compose.portainer.yml) run Portainer CE locally with gated Cloudflare Tunnel attachment (see [scripts/portainer.md](../../../scripts/portainer.md)).

## Routine K3s stop vs. full host stop vs. destructive cleanup

| Command | What stops or is deleted | What is preserved |
|---|---|---|
| `./stop.sh --yes` (wraps [k8s/stop.sh](../../../k8s/stop.sh)) | Takes a `pg_dump`, archives live manifests into `workspace-system/Secret/snapshot-finance`, detaches Argo Applications (`--cascade=orphan`), deletes Finance controllers/pods in `pfa` and `pfa-system`, stops UI port-forwards | K3s, Argo CD, Istio, namespaces, **all PVCs/PVs**, and `~/pfa-backups/*.sql` |
| `./stop.sh --yes --all` | Everything above **plus** [stop-finance-host.sh](../../../k8s/host/stop-finance-host.sh): removes legacy Finance Docker containers (`com.docker.compose.project=personal-finance-assistant` or `pfa-*`), runs `sudo /usr/local/bin/k3s-killall.sh`, and verifies zero surviving `containerd-shim` processes | All `/var/lib/rancher/k3s/storage` PVCs, K3s state DB, Docker volumes, backups |
| `./k8s/cleanup.sh --app` / `--all` | **Destructive!** Deletes namespace `pfa` and PVC data (see [k8s/START-STOP.md](../../../k8s/START-STOP.md)) | Not part of normal stop/start |

Why `stop-finance-host.sh` calls `k3s-killall.sh` instead of only `systemctl stop k3s`: the `k3s` systemd unit uses `KillMode=process`, so stopping the unit alone can leave orphaned `containerd-shim` containers holding pod IPs and host ports.

## How `finance-deployment.py` protects storage during stop/restore

[k8s/finance-deployment.py](../../../k8s/finance-deployment.py) serializes calls via an exclusive file lock (`~/.local/state/pfa/deployment.lock`) and enforces four safety rails:

1. **Pre-stop backup is mandatory:** `stop()` runs `backup-postgres.sh --before-stop` with `check=True` before pausing Argo or removing pods. If PostgreSQL backup fails, teardown aborts cleanly.
2. **Storage protection (`protect_storage`):** Patches every `StatefulSet` to `persistentVolumeClaimRetentionPolicy: {whenDeleted: Retain, whenScaled: Retain}`, removes `StatefulSet`/`Pod` `ownerReferences` from PVCs (refusing to proceed if an unexpected owner is found), and sets `persistentVolumeReclaimPolicy: Retain` on bound PVs.
3. **Allowlisted resource removal:** Removes only namespaced resource kinds in `RESOURCE_KINDS`—deliberately excluding PVCs, namespaces, CRDs, cluster RBAC, and shared controllers.
4. **Crash-safe restore:** `restore()` applies saved Argo Applications *held* (`argocd.argoproj.io/skip-reconcile: "true"`), reapplies all archived workload/config objects via server-side apply, restores the original Argo annotations (root App last), and deletes `snapshot-finance` only after restore completes.

> **Do not run `sudo ./k8s/start.sh`:** [k8s/start.sh](../../../k8s/start.sh) drops back to `SUDO_USER` if invoked under `sudo`, because running `kubectl` as root breaks `$HOME/.kube/k3s.yaml` and creates root-owned port-forwards that `./stop.sh` cannot kill. It prompts for `sudo` only when starting `k3s`.

## Scheduled PostgreSQL backups and weekly Podman restore verification

Installed via `bash k8s/host/install-backup.sh` ([install-backup.sh](../../../k8s/host/install-backup.sh)) into `~/.config/systemd/user/` and `~/.local/lib/varavu/`:

- **Backup script ([backup-postgres.sh](../../../k8s/host/backup-postgres.sh)):** Runs with `umask 077` and `flock -w 1800` on `~/pfa-backups/.backup.lock`. Streams `pg_dump --no-password -U "$POSTGRES_USER" "$POSTGRES_DB"` from `postgres-primary-0` into a hidden temp file, verifies the trailing `-- PostgreSQL database dump complete` marker, atomically renames to `~/pfa-backups/pfa-<UTC-timestamp>-<rand>.sql`, and updates `/var/lib/varavu-backup/last-success` (exported to Prometheus as `laptop_backup_success_seconds`).
- **Schedules ([k8s/START-STOP.md](../../../k8s/START-STOP.md)):** User timers `varavu-backup.timer` run at **local midnight and noon** (catching up missed slots via systemd `Persistent` timers and `./start.sh`'s `--if-overdue` check). Nothing automatically deletes old dumps—keep off-device copies and watch disk space.
- **Weekly restore verification ([test-postgres-restore.sh](../../../k8s/host/test-postgres-restore.sh)):** Triggered Sundays at 12:30 (`varavu-restore-check.timer`). Streams the latest completed dump into a disposable, network-isolated (`--network none`), read-only, capability-dropped rootless Podman container running the pinned `postgres:15.20-alpine3.24@sha256:...` image on a `1 GiB` `/tmp` tmpfs. It verifies the SHA-256 transfer hash, creates roles (`pfa_auth`, `pfa_query`, `pfa_command`, `pfa_grafana`), restores with `ON_ERROR_STOP=1` (suppressing SQL details from the journal), and queries row counts from `auth.users`, `finance.transaction_entries`, and `groups.group_members`.
- **Scope boundary:** Logical `pg_dump` verifies database schema and rows, **not** cluster-wide role passwords, MinIO receipts, `.env`, `.certs/`, or K3s control-plane encryption keys. Direct OS shutdown or power loss bypasses `./stop.sh`'s pre-stop hook.

## Worked example: clean laptop shutdown and data-survival proof

Follow [k8s/START-STOP.md](../../../k8s/START-STOP.md):

1. Record a baseline count from `postgres-primary-0` (`SELECT count(*) FROM finance.transaction_entries;`).
2. Run `./stop.sh --yes --all` (or add `--cancel-runs --gc` if CI runs are active or registry space is tight). Confirm `systemctl is-active k3s` is `inactive` and `pgrep -af 'rancher/k3s.*containerd-shim' | wc -l` is `0`.
3. Boot back up and run `./start.sh`. Wait for `ok N workloads Ready`, `ok pfa-apps: Synced Healthy`, and the port-forward summary (`http://localhost:3001`, `:3000`, `:9090`, `:9001`, `:15672`, `:8080`). Note that `argocd-server` runs with `server.insecure=true`, so `start.sh` forwards `8080:80` over plain HTTP.
4. Re-query `finance.transaction_entries` and `minio-0` `/data/receipts` to confirm counts match.

## Realistic failure case: weekly restore check fails once database grows past 1 GiB tmpfs

[test-postgres-restore.sh](../../../k8s/host/test-postgres-restore.sh) mounts `--tmpfs /tmp:rw,nosuid,nodev,size=1g,mode=1777` to hold **both** `/tmp/restore.sql` and `/tmp/pgdata`. As the database grows, restore verification can fail with out-of-space errors inside tmpfs even though the dump itself is valid. Increasing the `size=1g` tmpfs option (or verifying available RAM first) resolves the check without loosening network or privilege isolation.

## Safe read-only verification

Check script syntax locally:

```bash
bash -n k8s/start.sh k8s/stop.sh k8s/host/stop-finance-host.sh k8s/host/backup-postgres.sh k8s/host/test-postgres-restore.sh scripts/*.sh
python3 -B scripts/varavu parity
python3 -B -m unittest discover -s scripts -p 'test_*.py'
python3 -I -m unittest discover -s k8s/host/tests -v
```

On the Fedora host, check runtimes, timers, latest backup timestamp, and live health without mutating anything:

```bash
varavu status
sudo varavu doctor
systemctl --user list-timers 'varavu-*'
ls -lht "$HOME/pfa-backups"/pfa-*.sql | head -n 5
```
