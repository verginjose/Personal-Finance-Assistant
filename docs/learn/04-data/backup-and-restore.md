[Understand Varavu](../README.md) / [Data layer](README.md) / [Previous · Redis persistence](redis-persistence.md) / [Next · Async & streaming](../05-async/README.md)

# How are PostgreSQL backups taken, verified, and restored?

Varavu backs up `postgres-primary` off-cluster onto the laptop host twice every day (`00:00` and `12:00`, plus before host shutdowns and when overdue after sleep) using logical `pg_dump` over `kubectl exec`, and automatically verifies the latest dump every Sunday at `12:30` by restoring it into a disposable, network-isolated, read-only rootless Podman PostgreSQL 15 container.

A backup you have never restored is only a hypothesis. Separating backup capture ([backup-postgres.sh](../../../k8s/host/backup-postgres.sh)) from isolated restore rehearsal ([test-postgres-restore.sh](../../../k8s/host/test-postgres-restore.sh)) catches truncated dumps, schema/grant errors, and missing roles before an actual outage.

```mermaid
flowchart LR
  Timer1["systemd user timer: varavu-backup.timer (00:00 & 12:00, Persistent=true)"] --> Script1["backup-postgres.sh (flock + umask 077)"]
  Script1 -->|"kubectl -n pfa exec postgres-primary-0 -- pg_dump"| Primary[("postgres-primary-0")]
  Primary -->|"Stream SQL -> temp file + check dump-complete trailer"| Atomic["Atomic mv -> ~/pfa-backups/pfa-<UTC>-<rand>.sql"]
  Atomic --> Marker["Update /var/lib/varavu-backup/last-success (epoch timestamp)"]
  Timer2["systemd user timer: varavu-restore-check.timer (Sun 12:30, Persistent=true)"] --> Script2["test-postgres-restore.sh"]
  Atomic -->|"stdin pipe + SHA-256 verify"| Podman["Rootless Podman (postgres:15.20-alpine, --network none, --read-only, tmpfs /tmp)"]
  Podman --> Checks["CREATE ROLE pfa_* -> psql -v ON_ERROR_STOP=1 -> row-count smoke queries"]
```

The diagram shows the automated host backup and weekly restore-verification pipelines installed by `k8s/host/install-backup.sh`.

## 1. Installing and scheduling the host timers

[k8s/host/install-backup.sh](../../../k8s/host/install-backup.sh) verifies `~/.kube/k3s.yaml`, `/var/lib/varavu-backup` (writable marker directory created by the laptop metrics helper), and `podman`, then installs both scripts into `~/.local/lib/varavu/` and enables two systemd user timers:

- **[varavu-backup.timer](../../../k8s/host/varavu-backup.timer)** + **[varavu-backup.service](../../../k8s/host/varavu-backup.service)**: Runs `backup-postgres.sh` at `00:00` and `12:00` (`OnCalendar=*-*-* 00,12:00:00`, `Persistent=true` so a missed slot while the laptop was off runs on wake), with `UMask=0077`, `TimeoutStartSec=30min`, and `Restart=on-failure` after 30 minutes.
- **[varavu-restore-check.timer](../../../k8s/host/varavu-restore-check.timer)** + **[varavu-restore-check.service](../../../k8s/host/varavu-restore-check.service)**: Runs `test-postgres-restore.sh` every Sunday at `12:30` (`OnCalendar=Sun *-*-* 12:30:00`, `Persistent=true`, `After=varavu-backup.service`).

## 2. How `backup-postgres.sh` avoids corrupt or racing dumps

Look at the safety guards in [k8s/host/backup-postgres.sh](../../../k8s/host/backup-postgres.sh):

1. **Private permissions & serialization**: Sets `umask 077` so financial dumps are readable only by the host user, and acquires an exclusive file lock (`flock -w 1800 9` on `$directory/.backup.lock`) so scheduled runs, `--if-overdue` startup runs, and `--before-stop` shutdown hooks never overlap.
2. **Idempotent modes & dual-runtime support**:
   - `--k3s` (default) dumps via `kubectl -n pfa exec postgres-primary-0 -c postgres`; `--compose` verifies the `com.docker.compose.project=varavu` label and dumps via `docker exec postgres-primary`. `sudo varavu backup` selects the active runtime automatically.
   - `--before-stop` skips cleanly if `statefulset/postgres-primary` is already stopped.
   - `--if-overdue` checks whether the latest `pfa-*.sql` file is newer than the most recent 12-hour boundary (`00:00` or `12:00`) and carries the completion trailer.
3. **Temp-file + trailer verification + atomic publish**: Streams `pg_dump --no-password -U "$POSTGRES_USER" "$POSTGRES_DB"` from `postgres-primary-0` into a hidden temp file (`mktemp "$directory/.postgres-XXXXXXXX"` with an `EXIT` cleanup trap). Only if the last 12 lines contain `-- PostgreSQL database dump complete` does it `mv` the file to `~/pfa-backups/pfa-<YYYYMMDDTHHMMSSZ>-<rand>.sql`. Partial or interrupted dumps are never published as `pfa-*.sql`.
4. **Freshness metric marker**: Atomically writes the current Unix epoch to `/var/lib/varavu-backup/last-success` so host metrics and Grafana alerts can detect stale backups without reading backup contents.

## 3. How `test-postgres-restore.sh` verifies dumps safely

[k8s/host/test-postgres-restore.sh](../../../k8s/host/test-postgres-restore.sh) tests the newest `~/pfa-backups/pfa-*.sql` without touching the live Kubernetes cluster or leaking financial data into systemd journals:

1. Checks the `-- PostgreSQL database dump complete` trailer and computes its `sha256sum` on the host.
2. Launches a disposable rootless Podman container pinned to the exact PostgreSQL 15 digest (`docker.io/library/postgres:15.20-alpine3.24@sha256:...`) with `--network none`, `--user postgres`, `--cap-drop=all`, `--security-opt=no-new-privileges`, `--read-only`, and a `1g` in-memory `--tmpfs /tmp`.
3. Pipes the dump via `stdin`, verifies the SHA-256 inside the container, initializes a temporary database with `initdb`, and starts PostgreSQL on a Unix socket only (`listen_addresses=`) with `log_min_error_statement=panic` so SQL data values are never logged on error.
4. **Pre-creates cluster-wide roles**: Because `pg_dump` dumps a single database (`pfa`) and omits cluster-wide roles referenced by `GRANT` statements, the script first runs:
   ```sql
   CREATE ROLE pfa_auth; CREATE ROLE pfa_query; CREATE ROLE pfa_command; CREATE ROLE pfa_grafana;
   ```
5. Restores with `psql -X -q -v ON_ERROR_STOP=1 -f /tmp/restore.sql` (suppressing detailed SQL errors to keep customer rows out of `journalctl`), then runs smoke queries verifying `auth.users`, `finance.transaction_entries`, and `groups.group_members` are queryable before stopping PostgreSQL and removing the container (`--rm`).

## 4. What this backup pipeline covers—and what it does NOT

| Item | Covered by `backup-postgres.sh`? | Notes for real recovery |
|---|---|---|
| All PostgreSQL tables, constraints, indexes, sequences, and grants in database `pfa` | **Yes** (point-in-time snapshot at dump start via `pg_dump` MVCC snapshot) | Up to 12 hours of RPO (Recovery Point Objective) between scheduled dumps unless `--before-stop` ran. |
| Cluster-wide PostgreSQL roles & passwords (`pfa_auth`, `pfa_command`, `pfa_query`, `pfa_grafana`, `pfa_replicator`) | **No** (`pg_dump` is database-scoped, not `pg_dumpall`) | Must exist (or be provisioned with their secrets) before restoring into a fresh PostgreSQL cluster. |
| Sub-minute Point-In-Time Recovery (PITR) | **No** (no continuous WAL archiving to object storage) | Restores recover to a completed `pfa-*.sql` snapshot, not to an arbitrary second in between. |
| Receipt images and profile avatars in MinIO | **No** | Stored on MinIO's PVC separately from PostgreSQL; back up MinIO buckets independently if preserving uploaded receipts. |
| Redis sessions, rate limits, and caches | **No** | Ephemeral/reconstructible; users simply sign in again after a full disaster recovery. |
| Off-machine / offsite copy | **Host-local only (`~/pfa-backups`)** | Protects against accidental drops or cluster PVC corruption, not laptop theft or total host drive failure unless synced offsite with encryption. |

When restoring manually into a freshly provisioned primary cluster, stop `command-service`, `auth-service`, and `query-service` writes first, verify the cluster roles exist, restore the verified `.sql` dump with `psql -v ON_ERROR_STOP=1`, re-seed `postgres-replica` (delete its old PVC or data directory so `pg_basebackup` runs fresh against the restored timeline), and then resume application traffic and verify queries.

## 5. Offline full-storage backups and atomic restore (`varavu`)

For the dual-runtime shared storage directory (`/srv/varavu`, covering PostgreSQL primary/replica, Redis, RabbitMQ, MinIO receipts, PaddleOCR cache, and `storage.map`), [scripts/varavu](../../../scripts/varavu) provides offline full-archive backup and restore:

- **Create & verify an offline archive:** Stop the active runtime (`sudo varavu stop`), then run `sudo varavu backup --full` (writes a private tar archive with `--numeric-owner --acls --xattrs --selinux` under `/srv/varavu-backups/` and immediately runs `tar --compare`).
- **Stage & verify before touching live data:** `sudo varavu restore <archive>` confirms both runtimes and all containers are stopped, validates archive ownership and path safety, extracts + compares into a sibling staging directory, and verifies `storage.map` plus PostgreSQL/Redis/RabbitMQ/MinIO markers without modifying `/srv/varavu`.
- **Atomic activation:** `sudo varavu restore <archive> --activate` checks `findmnt` to confirm no mounts remain under `/srv/varavu` or its mapped PVC paths, then calls Linux `renameat2(..., RENAME_EXCHANGE)` to atomically swap the live and restored directories while retaining the previous `/srv/varavu` copy at the staging path. Back up `/etc/varavu/*.cred` and the systemd host key separately.
