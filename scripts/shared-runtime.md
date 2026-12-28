# Varavu on one Fedora host

From the repository root run `sudo ./scripts/install-compose.sh`.
The optional `--prepare-only` flag stops before workload shutdown. Preparation
installs missing packages with dnf, starts Docker, configures its NVIDIA runtime
if needed, encrypts credentials under /etc/varavu, imports the six live
app images through the mTLS registry and tests GPU access. It requires the local
K3s cluster, NVIDIA Container Toolkit, a working registry and the existing
Grafana Cloud secrets. Do not run the base Compose file against shared data.

The full run starts downtime automatically. It dumps PostgreSQL to
/root/pfa-backups, pauses Finance and Argo reconciliation, disables K3s boot,
then runs k3s-killall.sh. This stops **all workloads on the node**. It copies
six local PVCs to /srv/varavu with checksum verification and creates a local
archive in /srv/varavu-backups. Both backups are on this host. Keep an off-host
backup separately. The systemd service checks HTTP endpoints and replication
before starting the public tunnel. The installer checks Prometheus targets.
Check a login, receipt, transaction, public URL and remote Grafana samples
afterwards and again after reboot. Kubernetes CronJobs stay paused. Monitor
certificate expiry and arrange ongoing backups independently.

## Credential storage

The installer sends each input directly to systemd-creds on stdin. The host
key supports unattended restarts on this machine. Preflight and varavu.service
decrypt into a private tmpfs directory at /run/varavu. Systemd removes it when
the unit stops. Preserve the host key separately for disaster recovery or
regenerate credentials from K3s on a replacement host. Host root and Docker
administrators remain trusted. Docker can persist container environment
variables in its own metadata. Keep Docker storage and backups protected.
The installer refuses legacy plaintext files in /etc/varavu.

## Operation and recovery

- Check `sudo /opt/varavu-compose/scripts/runtime.sh status` and
  `sudo journalctl -u varavu -b --no-pager`.
- For preparation failures correct the reported problem and rerun. If staging
  fails, the installer attempts to resume the original K3s workloads. Do not
  delete staging directories or overwrite any existing /srv/varavu.
- After the service is installed use `sudo systemctl restart varavu` to retry
  Compose. Use `sudo /opt/varavu-compose/scripts/runtime.sh k3s` for K3s recovery.
  Its pre-start hook mounts the current data over the original PVC directories.
  Never bypass the hook, delete the PVCs, or restore older data over new writes.
  The two services conflict in systemd. Docker must remain available for
  ownership checks. Do not start an independent copy of the stack.
- To switch back run `sudo /opt/varavu-compose/scripts/runtime.sh compose`. This also
  stops the entire K3s node. Compose remains the boot default after installation.
- With both services stopped, use
  `sudo BACKUP_DIR=/path/on/another/disk /opt/varavu-compose/scripts/runtime.sh backup`
  to create and compare a private offline archive. Back up credentials separately.
