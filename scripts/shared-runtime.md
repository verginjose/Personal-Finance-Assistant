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

## CI while K3s is off

The optional [Compose runner and shared registry](../k8s/ci/README.md#run-ci-with-k3s-paused)
run separately from the app. Prepare them before pausing K3s. Stop Compose CI
with `sudo python3 -I scripts/compose-ci.py down` before switching back to K3s.
The registry uses its existing local-path claim and stays outside the app backup.

## Credential storage

The installer sends each input directly to systemd-creds on stdin. The host
key supports unattended restarts on this machine. Preflight and varavu.service
decrypt into a private tmpfs directory at /run/varavu. Systemd removes it when
the unit stops. Preserve the host key separately for disaster recovery or
regenerate credentials from K3s on a replacement host. Host root and Docker
administrators remain trusted. Docker can persist container environment
variables in its own metadata. Keep Docker storage and backups protected.
The installer refuses legacy plaintext files in /etc/varavu.

## Unified CLI (`varavu`)

Fresh installs place the CLI at `/usr/local/bin/varavu`. On an existing host,
install or refresh managed host files from the repository root with:

```bash
sudo ./scripts/varavu update --check   # preview changes without writing
sudo ./scripts/varavu update           # install/update scripts, units and CLI
```

`varavu update` validates runtime parity, syntax-checks all managed Bash and
Python files, installs only changed files atomically, rolls back on failure,
and reloads systemd without restarting running workloads.

For the independent VM, use [the OCI CLI commands](../docs/learn/06-operations/oci-compose.md#daily-operations)
from your normal user account. Run `varavu switch oci|compose|k3s` without `sudo`
so it can coordinate both Fedora (`sudo`) and OCI (`ssh varavu-oci`), syncing the
latest K3s-deployed images and PostgreSQL + MinIO data across hosts.

Daily commands:

```bash
varavu status                          # Fedora runtimes, timers, and OCI status
varavu urls                            # public and local Varavu endpoints
varavu parity                          # verify K3s, Compose and Prometheus parity
varavu switch oci                      # stop Fedora, sync latest images + data, start OCI
varavu switch compose                  # sync from OCI (if active) or K3s, start Compose
varavu switch k3s                      # sync from OCI (if active) or Compose, start K3s
varavu oci sync-images                 # push latest K3s-deployed app images to OCI
varavu grafana sync [--check]          # push repo dashboards & runtime-gated alerts to Grafana Cloud
sudo varavu doctor                     # check live storage, images, targets and routes
sudo varavu ps                         # list running Varavu pods or containers
sudo varavu stats [--sort cpu|mem]     # Varavu workload + platform usage (excludes host OS)
sudo varavu boot compose|k3s|off       # choose which runtime auto-starts on boot (or off)
sudo varavu stop                       # stop the active Fedora runtime (whole node on K3s)
sudo varavu logs [service] [-n N] [-f] # recent or live-streamed stack/service logs
sudo varavu restart <service>          # restart one Compose service
sudo varavu backups                    # list PostgreSQL dumps and offline archives
sudo varavu backup                     # online PostgreSQL dump for active runtime
sudo varavu backup --full              # offline verified archive of /srv/varavu
sudo varavu restore <archive>          # stage and verify an offline archive
sudo varavu restore <archive> --activate  # atomic swap, retaining prior data
```

## Operation and recovery

- Check `varavu status` and `sudo varavu logs` (or `sudo journalctl -u varavu -b --no-pager`).
- For preparation failures correct the reported problem and rerun. If staging
  fails, the installer attempts to resume the original K3s workloads. Do not
  delete staging directories or overwrite any existing `/srv/varavu`.
- After the service is installed use `sudo systemctl restart varavu` to retry
  Compose. Use `sudo varavu switch k3s` for K3s recovery. Its pre-start hook
  mounts the current data over the original PVC directories. Never bypass the
  hook, delete the PVCs, or restore older data over new writes. The two
  services conflict in systemd. Docker must remain available for ownership
  checks. Do not start an independent copy of the stack.
- To switch back run `sudo varavu switch compose`. This stops the entire K3s
  node and synchronizes any newly built registry images into Docker before
  starting Compose. Compose remains the boot default after installation.
- For offline full backups, stop the stack with `sudo varavu stop` and run
  `sudo varavu backup --full` (writes to `/srv/varavu-backups`), or pass
  `BACKUP_DIR=/path/on/another/disk` to `/opt/varavu-compose/scripts/runtime.sh backup`.
  Back up credentials under `/etc/varavu` and the systemd host key separately.
- To recover from a trusted root-owned full archive, stop the active runtime
  first (`sudo varavu stop`), verify with `sudo varavu restore <archive>`, and
  swap atomically with `sudo varavu restore <archive> --activate`. The previous
  `/srv/varavu` directory is preserved at the printed staging path.

## Cluster Test on Compose

For a previously migrated laptop, run `sudo ./scripts/enable-cluster-test.sh`
from the repository **while K3s is running and Compose is stopped**. Fresh
installations stage it automatically. The installer copies the test code and
bundled synthetic receipts and encrypts the existing synthetic account seed
with systemd-creds. Repeat after rotating that seed or changing the test.
No database migration or switch occurs during setup.

The next Compose start schedules the same two journeys at :00 and :30 IST
with the hourly OCR benchmark. The unprivileged systemd job calls the
loopback frontend on port 3001 and checks the public HTTPS endpoint. It writes
and cleans up synthetic fixtures like the K3s job. The timer and any running
test stop with varavu.service. A manual run with
`sudo systemctl start varavu-cluster-test.service` also uses the test accounts.
Avoid extra runs near a scheduled test because auth rate limits apply.

Check `systemctl list-timers varavu-cluster-test.timer` and
`sudo journalctl -u varavu-cluster-test.service -n 30`. The existing Compose
sampler and laptop exporter publish the five kube_cronjob metrics with
`job="workload-state"`, `namespace="pfa"`, `cronjob="cluster-test"` and the
Cloud label `runtime="compose"`. Schedule and success timestamps appear after
the first attempt and first success respectively. Creation time represents
the current Compose session. The Compose Overview and warning use a 45-minute
window from startup or last success. Test logs stay in the system journal.
