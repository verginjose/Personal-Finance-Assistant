# Fedora runtime migration

Status: pre-cutover. Do not start the shared overlay directly. The systemd
units coordinate ownership. A stopped K3s server can leave pods running.

1. On the original host run `scripts/migrate-storage.sh plan` and save its
   output outside Git. Review all six PV names, Retain policies and image
   digests. Take and restore-test independent backups before maintenance.
2. Prepare rootful Docker with Compose v2 and NVIDIA support. Install a
   reviewed root-owned checkout at /opt/varavu without local secrets. Prepare
   /etc/varavu (0700) with compose.env, metrics/ as described in
   ../observability/prometheus/README.md and postgres-tls/ from postgres-tls.
   The postgres UID 999 must read the private key (0600) and certs.
   Match the live JWT, internal token, database, Redis, MinIO and RabbitMQ
   credentials. PFA_RABBITMQ_URL must include encoded credentials. Verify
   Cloudflare origin routing and PostgreSQL host authentication rules on a
   disposable restore. Production K3s uses an external pg_hba.conf. Check the
   data directory's own rules before using Compose. Never allow host trust.
3. Build and pull images before stopping the cluster, including the local OCR
   base. Use the same project name, files and environment as the dc array in
   runtime.sh. Validate the stack on an isolated restore before proceeding.
4. During maintenance stop ingress and writers, drain queues, check replication,
   suspend Argo reconciliation and gracefully stop stateful workloads. Disable
   K3s boot and stop the server. Verify no shims or pod mounts remain. Run
   `scripts/migrate-storage.sh stage PLAN` as root. It refuses an existing
   destination. Keep the original data until the migration is verified.
5. Install scripts/k3s-varavu.conf in /etc/systemd/system/k3s.service.d/ and
   scripts/varavu.service in /etc/systemd/system/. Reload systemd. The K3s
   pre-start hook bind-mounts the new directories over the old PVC paths.
   Never delete those PVCs or bypass the hook. Keep Docker available for
   ownership checks even in K3s mode. Check SELinux access in both modes.
6. Enable and start varavu.service. Verify real login, reads, writes, receipt
   retrieval, replication, RabbitMQ queues, Redis, all eight scrape targets and
   remote write. Reboot and repeat. Check backups and scheduled jobs separately
   since Kubernetes CronJobs are offline while Compose runs.
7. Use scripts/runtime.sh status, stop, compose or k3s. Before switching back
   to Compose, repeat the graceful workload shutdown. After stopping both
   runtimes, set BACKUP_DIR on a separate disk and run scripts/runtime.sh backup
   as root. Protect credentials separately.

Before new writes, rollback can use the original unmounted directories.
After new writes, resume K3s with the bind hook and current shared data.
Removing the hook or restoring the initial copies would lose later writes.
