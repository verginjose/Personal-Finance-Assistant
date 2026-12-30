[Understand Varavu](../README.md) / [End-to-end flows](README.md) / [Previous · Account switching](account-switching.md) / [Next · Live sync validation](live-sync-validation.md)

# How do code changes deploy to k3s and how are PostgreSQL backups verified?

## From source to a running service

| Environment | Image path | Deployment |
|---|---|---|
| [Laptop](../../../scripts/README.md#local-k3s) | Working tree → Docker → K3s containerd | Recreate the pod to pick up the imported local tag |
| [OCI A1](../../../scripts/README.md#release) | Merged master → Fedora runner → private ARM64 registry | Verify the build run, request a promotion PR and check Argo CD after merge |

The [image workflow](../../../.github/workflows/build.yml) separates building from promotion. Check the commit and image digests before deploying. [Web and OCR](../../../scripts/README.md#external-services) have independent publishing commands.

Both [local](../../../k8s/local/apps/kustomization.yaml) and [A1](../../../k8s/a1/apps/kustomization.yaml) overlays replace the base Istio canary steps. Inspect the rendered overlay, then check the running pods, Prometheus targets and an authenticated API request. A synced manifest alone cannot confirm routing.

## Host backup and restore checks

These checks apply to hosts with the timers installed. Confirm the timers and latest successful restore on the intended host before relying on them.

1. **Scheduled backups (`varavu-backup.timer`)**: [varavu-backup.timer](../../../k8s/host/varavu-backup.timer) triggers [backup-postgres.sh](../../../k8s/host/backup-postgres.sh) at `00:00` and `12:00` daily (`Persistent=true` catches up missed slots after laptop sleep; `--before-stop` also runs before shutting down the Finance host).
   - Uses `umask 077` and `flock -w 1800` on `$HOME/pfa-backups/.backup.lock` to serialize concurrent runs.
   - Streams `kubectl -n pfa exec postgres-primary-0 -c postgres -- sh -ec 'pg_dump --no-password -U "$POSTGRES_USER" "$POSTGRES_DB"'` into a temporary file, verifies the footer `-- PostgreSQL database dump complete` in the last 12 lines, atomically moves it to `pfa-<UTC-timestamp>-<rand>.sql`, and updates `/var/lib/varavu-backup/last-success` for `varavu-laptop-metrics.service` Prometheus alerts.
2. **Automated restore verification (`varavu-restore-check.timer`)**: Every Sunday at `12:30` (`Persistent=true`, [varavu-restore-check.timer](../../../k8s/host/varavu-restore-check.timer)), `varavu-restore-check.service` runs [test-postgres-restore.sh](../../../k8s/host/test-postgres-restore.sh):
   - Selects the newest completed `pfa-*.sql` dump, verifies its completion trailer, and computes its SHA-256 checksum.
   - Launches an ephemeral rootless Podman container using the exact pinned PostgreSQL 15.20 digest (`--network none --user postgres --cap-drop=all --security-opt=no-new-privileges --read-only --tmpfs /tmp:size=1g`).
   - Streams the dump on `stdin`, verifies `DUMP_SHA` inside the container, initializes a fresh cluster with `initdb`, creates cluster-wide grant roles (`pfa_auth`, `pfa_query`, `pfa_command`, `pfa_grafana`), replays the SQL with `psql -v ON_ERROR_STOP=1` (suppressing SQL row details from systemd journals on error), runs sanity counts against `auth.users`, `finance.transaction_entries`, and `groups.group_members`, and cleanly stops and removes the container (`--rm`).

## Failure cases and edge behavior

| Failure condition | Behavior |
|---|---|
| `pg_dump` truncated mid-backup | Trailer check (`^-- PostgreSQL database dump complete`) fails, `EXIT` trap deletes the temp file, and `/var/lib/varavu-backup/last-success` is not updated so backup-staleness alerts fire. |
| Sunday restore check fails on schema or SQL error | Exits non-zero (systemd marks `varavu-restore-check.service` failed) while keeping table data out of system logs. |
