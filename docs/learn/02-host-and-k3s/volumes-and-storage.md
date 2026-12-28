[Understand Varavu](../README.md) / [Host and K3s](README.md) / [Previous · Probes, hooks, and Argo Rollouts](probes-and-rollouts.md) · [Next · NVIDIA GPU runtime and OCR](gpu-runtime.md)

# Where does persistent data actually live on disk, and how do volumes and backups survive restarts?

Every stateful pod in Varavu stores its durable files on a **PVC (PersistentVolumeClaim)** provisioned by K3s's built-in `local-path-provisioner`. On this single-node Fedora laptop, each PVC maps directly to a host directory under `/var/lib/rancher/k3s/storage/pvc-<uuid>_<namespace>_<claim-name>/` on the laptop's NVMe (Non-Volatile Memory Express) SSD. Stopping K3s (`./stop.sh --yes --all`) or rebooting the laptop stops containers without touching `/var/lib/rancher/k3s/storage/`, while automated twice-daily `pg_dump` backups and weekly rootless Podman restore checks protect PostgreSQL against accidental data loss or corruption.

```mermaid
flowchart TB
  subgraph Pods["Stateful & read-only pods"]
    PG1["postgres-primary-0 (UID 999)"]
    PG2["postgres-replica-0 (UID 999)"]
    Redis["redis-0 (UID 999)"]
    RMQ["rabbitmq-0 (UID 100)"]
    MinIO["minio-0 (UID 1000)"]
    VLogs["victorialogs-0 (UID 1000)"]
    Prom["prometheus (UID 65534)"]
    Graf["grafana (UID 472)"]
    OCR["ocr-service (UID 0)"]
    Reg["registry (UID 1000)"]
    BK["buildkitd (pfa-system, UID 1000)"]
  end

  subgraph Disk["Fedora NVMe SSD (/var/lib/rancher/k3s/storage/)"]
    PVCs["local-path PVs (ReadWriteOnce, host directories, NO hard filesystem quota!)"]
  end

  subgraph HostBackup["Fedora user backups (~/pfa-backups/)"]
    Timer["varavu-backup.timer (00:00 & 12:00) + start.sh/stop.sh hooks"]
    SQL["Private plain SQL dumps (UMask 0077)"]
    Podman["varavu-restore-check.timer (Sun 12:30): isolated rootless Podman + 1 GiB tmpfs"]
  end

  Pods -->|"PVC mounts"| PVCs
  PG1 -. "kubectl exec pg_dump" .-> Timer
  Timer --> SQL
  SQL --> Podman
```

One crucial property of `local-path` volumes is noted in [k8s/system/buildkit.yaml](../../../k8s/system/buildkit.yaml): **`local-path` is a host directory with no filesystem quota enforcement.** A `5Gi` or `40Gi` PVC request is advisory only—every PVC shares the laptop's root filesystem capacity, which is why BuildKit sets explicit `gcpolicy` rules, VictoriaLogs sets `-retentionPeriod=7d`, and `laptop_metrics.py` monitors free space on `/`, `/home`, and `/var/lib/rancher/k3s`.

## Complete PVC inventory across `pfa` and `pfa-system`

| PVC name | Namespace | Requested size | Access mode | Mounted by | What it stores |
|---|---|---|---|---|---|
| `data-postgres-primary-0` | `pfa` | `5Gi` | `ReadWriteOnce` | `postgres-primary-0` (`/var/lib/postgresql/data`) | Primary PostgreSQL 15.20 Alpine `pgdata` |
| `data-postgres-replica-0` | `pfa` | `5Gi` | `ReadWriteOnce` | `postgres-replica-0` (`/var/lib/postgresql/data`) | Streaming read-replica `pgdata` (seeded once via `basebackup` initContainer) |
| `data-redis-0` | `pfa` | `1Gi` | `ReadWriteOnce` | `redis-0` (`/data`) | Redis AOF (`--appendonly yes`) sessions & cache |
| `data-rabbitmq-0` | `pfa` | `1Gi` | `ReadWriteOnce` | `rabbitmq-0` (`/var/lib/rabbitmq`) | Queues, users, Erlang cookie |
| `data-minio-0` | `pfa` | `10Gi` | `ReadWriteOnce` | `minio-0` (`/data`) | Uploaded `receipts` and `profiles` buckets |
| `data-victorialogs-0` | `pfa` | `2Gi` | `ReadWriteOnce` | `victorialogs-0` (`/victoria-logs-data`) | 7-day compressed JSON logs shipped by Vector |
| `prometheus-data` | `pfa` | `2Gi` | `ReadWriteOnce` | `prometheus` (`/prometheus`) | Prometheus TSDB time-series blocks |
| `grafana-data` | `pfa` | `1Gi` | `ReadWriteOnce` | `grafana` (`/var/lib/grafana`) | Grafana SQLite DB (`grafana.db` with WAL enabled) |
| `paddle-model-cache` | `pfa` | `5Gi` | `ReadWriteOnce` | `ocr-service` (`/root/.paddleocr`) | Downloaded PaddleOCR models |
| `registry-data` | `pfa` | `50Gi` | `ReadWriteOnce` | `registry` (`/var/lib/registry`) | In-cluster OCI image blobs & manifests |
| `synthetic-receipts` | `pfa` | `50Mi` | `ReadWriteOnce` | `cluster-test` (`/receipts`, read-only) | Sample receipt fixture for synthetic checks |
| `buildkit-cache` | `pfa-system` | `40Gi` | `ReadWriteOnce` | `buildkitd` (`/home/user/.local/share/buildkit`) | OCI/Cargo build layer cache |

All 12 PVCs are `ReadWriteOnce` (RWO) and node-bound. That is why Deployments mounting a PVC (`registry`, `prometheus`, `grafana`, `buildkitd`) use `strategy.type: Recreate` and `ocr-service` uses `maxSurge: 0, maxUnavailable: 1`: two pods must never fight over the same exclusive volume or lock file.

## Shared host storage (`/srv/varavu/`) for dual-runtime K3s + Compose

On a migrated Fedora host ([scripts/shared-runtime.md](../../../scripts/shared-runtime.md)), the **six application data volumes** are migrated once with checksum verification ([scripts/migrate-storage.sh](../../../scripts/migrate-storage.sh)) into `/srv/varavu/`, which becomes the authoritative storage for both K3s and Docker Compose:

| K3s PVC (`pfa`) | Shared host directory | Container mount path |
|---|---|---|
| `data-postgres-primary-0` | `/srv/varavu/postgres-primary` | `/var/lib/postgresql/data` |
| `data-postgres-replica-0` | `/srv/varavu/postgres-replica` | `/var/lib/postgresql/data` |
| `data-redis-0` | `/srv/varavu/redis` | `/data` |
| `data-rabbitmq-0` | `/srv/varavu/rabbitmq` | `/var/lib/rabbitmq` |
| `data-minio-0` | `/srv/varavu/minio` | `/data` |
| `paddle-model-cache` | `/srv/varavu/paddle-model-cache` | `/root/.paddleocr` |

- **On Compose:** [compose.shared.yml](../../../compose.shared.yml) bind-mounts `/srv/varavu/<name>:<mount>:z` directly into each container.
- **On K3s:** [k3s-varavu.conf](../../../scripts/systemd/k3s-varavu.conf) runs `ExecStartPre=/opt/varavu-compose/scripts/runtime.sh bind`, which reads `/srv/varavu/storage.map` and bind-mounts each `/srv/varavu/<name>` directory over its original `/var/lib/rancher/k3s/storage/pvc-...` path before `k3s.service` starts.
- **Safety:** `k3s.service` and `varavu.service` declare `Conflicts=` in systemd and lock `/run/varavu-switch.lock`, so both runtimes never touch `/srv/varavu` at the same time. K3s-only PVCs (`registry-data`, `buildkit-cache`, `synthetic-receipts`, and retained observability PVCs) remain under `/var/lib/rancher/k3s/storage/`.

## Non-volume mounts: `emptyDir`, `ConfigMap`, `Secret`, and `hostPath`

Because Varavu's workloads enforce `readOnlyRootFilesystem: true`, containers cannot write temp files, caches, or Unix sockets to their container layer. Look at the four ephemeral/config mount patterns used across the repo:

1. **`emptyDir` for writable scratch & Unix sockets:**
   - Rust services and `edge-router` mount `emptyDir` at `/tmp`.
   - `frontend` Nginx mounts three `emptyDir` volumes at `/var/cache/nginx`, `/var/run`, and `/tmp`.
   - `ocr-service` mounts `emptyDir` at `/root/.cache`, `/root/.nv`, and `/tmp` so Paddle and CUDA caches work under a read-only rootfs.
   - `postgres-primary` and `postgres-replica` mount `emptyDir` at `/var/run/postgresql` (local Unix socket) and `/local-user` (an initContainer generates a custom `/etc/passwd` mapping UID `999` to `pfa_operator` for Alpine peer auth without mutating the DB PVC).
   - `prometheus` mounts an **in-memory** `emptyDir` (`medium: Memory`) for `istio-certs` so rotating private mTLS keys never touch disk!
2. **`fsGroupChangePolicy: OnRootMismatch` + `volume-permissions` initContainers:**
   - `local-path` creates new directories owned by `root:root`. StatefulSets (`minio`, `rabbitmq`) and `buildkitd` run a tiny `initContainer` (`stat -c %u` check -> `chown` only if needed), paired with `fsGroupChangePolicy: OnRootMismatch` so `kubelet` does not waste minutes recursively `chown`ing a 40 GiB BuildKit cache or 50 GiB registry on every restart.
3. **`subPath` vs directory ConfigMap mounts:**
   - Notice in [k8s/ci/registry.yaml](../../../k8s/ci/registry.yaml): `config.yml` is mounted as a whole directory (`/etc/registry`), whereas `prometheus.yml` and `rabbitmq.conf` use `subPath`. Kubernetes **never** auto-updates `subPath` ConfigMap mounts inside a running container, which is why Reloader annotations or `./k8s/apply-observability.sh` restarts are mandatory after editing them.
4. **Host mounts (`hostPath`, restricted to `pfa-system`):**
   - `vector` mounts `/var/log/pods` and `/var/log/containers` (read-only) to tail container logs.
   - `laptop-metrics` mounts specific read-only `/proc/*`, `/sys/*`, and `/run/varavu-laptop-metrics` paths.

## PostgreSQL backups and weekly automated restore verification

Configured by [k8s/host/install-backup.sh](../../../k8s/host/install-backup.sh) and documented in [k8s/START-STOP.md](../../../k8s/START-STOP.md):

- **Scheduled + lifecycle dumps ([backup-postgres.sh](../../../k8s/host/backup-postgres.sh)):**
  - Runs at `00:00` and `12:00` via `varavu-backup.timer` (`Persistent=true` catches up after sleep/power-off), plus `./start.sh` (`--if-overdue`) and `./stop.sh` (`--before-stop`).
  - Serialized with `flock` on `~/pfa-backups/.backup.lock`, written atomically via temp file + `mv` with `umask 077`, verified for the trailing `-- PostgreSQL database dump complete` footer, and records its epoch timestamp in `/var/lib/varavu-backup/last-success`.
  - **Retention warning:** Nothing automatically deletes old dumps in `~/pfa-backups`, and dumps live on the same laptop—keep off-device copies and watch disk space.
- **Weekly logical restore test ([test-postgres-restore.sh](../../../k8s/host/test-postgres-restore.sh)):**
  - Runs every Sunday at `12:30` via `varavu-restore-check.timer`.
  - Streams the newest dump into an isolated rootless Podman container (`--network none`, `--read-only`, `--cap-drop=all`, `--tmpfs /tmp:size=1g`) running the exact pinned `postgres:15.20-alpine3.24` digest, verifies the SHA-256 transfer hash, creates the scoped roles (`pfa_auth`, `pfa_query`, `pfa_command`, `pfa_grafana`), restores with `ON_ERROR_STOP=1`, and queries `auth.users`, `finance.transaction_entries`, and `groups.group_members`.
  - Note that this proves logical SQL restorability—it does not back up role passwords, MinIO receipt objects, or the K3s cluster state.

## Worked example: why `postgres-primary` uses `synchronous_commit=off` and what survives crashes

As explained in [k8s/infrastructure/postgres-primary.yaml](../../../k8s/infrastructure/postgres-primary.yaml), LUKS encryption + consumer NVMe made each synchronous WAL (Write-Ahead Log) `fsync` cost ~4.6 ms (~110 TPS cap). Setting `synchronous_commit=off` lets `COMMIT` return once the WAL record hits the Linux page cache (flushed every ~200–600 ms):

- **Pod crash, OOMKill, or `./stop.sh`:** Zero committed transactions lost—the host Linux page cache survives container restarts and flushes cleanly to the NVMe `local-path` PVC.
- **Sudden power cut or kernel panic:** At most the last few hundred milliseconds of committed transactions could be lost (with zero database corruption).

## Realistic failure case: `postgres-replica-0` fails to re-initialize or `test-postgres-restore.sh` runs out of tmpfs

1. **First-boot-only init scripts (`db-init/` and `basebackup`):** Both `postgres-primary`'s `/docker-entrypoint-initdb.d` SQL scripts and `postgres-replica`'s `pg_basebackup` `initContainer` check whether `$PGDATA/PG_VERSION` already exists and skip if non-empty. Editing a file in `db-init/` has **no effect** on an existing PVC; schema changes must be applied as migrations to the running database.
2. **Backup restore exceeds 1 GiB tmpfs:** `test-postgres-restore.sh` allocates `--tmpfs /tmp:...,size=1g` to hold both `/tmp/restore.sql` and the restored `/tmp/pgdata`. As the ledger grows past ~400–500 MiB of SQL + indexes, the weekly restore test will fail with `No space left on device` until the `size=1g` limit in [test-postgres-restore.sh](../../../k8s/host/test-postgres-restore.sh) is raised.

## Safe read-only verification commands

```bash
export KUBECONFIG="$HOME/.kube/k3s.yaml"

# 1. List all PVCs across pfa and pfa-system and their bound PVs
kubectl get pvc -A
kubectl get pv -o custom-columns='PV:.metadata.name,CLAIM:.spec.claimRef.name,CAPACITY:.spec.capacity.storage,PATH:.spec.local.path,HOSTPATH:.spec.hostPath.path'

# 2. Check actual host disk usage under K3s storage and backups (read-only)
df -h / /home /var/lib/rancher/k3s
sudo du -sh /var/lib/rancher/k3s/storage/* 2>/dev/null | sort -h

# 3. Inspect recent PostgreSQL backup dumps and systemd user timer history
ls -lht ~/pfa-backups/pfa-*.sql 2>/dev/null | head -n 5
journalctl --user -u varavu-backup.service -u varavu-restore-check.service -n 20 --no-pager
```

---

Previous: [Probes, lifecycle hooks, and Argo Rollouts](probes-and-rollouts.md) · Next: [NVIDIA GPU runtime and OCR scheduling](gpu-runtime.md)
