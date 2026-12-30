> **Historical reference.** This describes a retired deployment. Use the [A1 guide](../../k8s/a1/README.md) for current operations.

# Varavu on OCI

The private development deployment and the public deployment use the same
PostgreSQL server. The restored database is `pfa_oci`. The old development
database, Redis volume and MinIO volume stay isolated. The development
account is absent from the restored data. Treat the laptop as a historical
snapshot after cutover. Starting its tunnel again could split writes.

On the VM, work in `~/varavu`. The mode-0600 `.env` selects the base,
OCI dev and OCI live Compose files. Check the running deployment with
`sudo docker compose --profile public --profile oci-monitoring ps`.
Use `sudo docker compose --profile public --profile oci-monitoring up -d --no-build --pull never`
to resume the installed images. The three Rust images are prebuilt locally
for x86-64. Keep `OCR_ENABLED=false` on this host. The single database
and the boot disk are single points of failure.

Only the Cloudflare connector serves public requests. SSH is restricted
to the laptop's public IP at setup time. If it changes, update the dedicated
OCI security list with the new /32 before reconnecting. Keep the source
installation stopped and disable its automatic startup with
`sudo systemctl disable varavu.service`. For a rollback, first stop the
OCI connector, reconcile new records and uploads, and only then activate
another origin.

## Monitoring

The dedicated [dashboard](https://peacefulpenguin2735.grafana.net/d/varavu-oci-overview)
uses the Varavu - OCI folder, `runtime="oci"`, and the `oci_` metric prefix.
The Cloud tenant, data sources and allowances are shared. The live VM's
`integrations/oci.yml` uses the metrics writer from the encrypted laptop
installation with only the three backends, edge router, Prometheus and
oci-host targets. The local sampler publishes container state and checks
the public auth health endpoint once a minute. The timer also forwards
filtered Docker logs. Check `sudo journalctl -u varavu-oci.service` and
`curl -fsS http://localhost:9090/api/v1/targets`.

To stage the monitoring scripts again, copy the files in this directory
and the parent directory's container-metrics.py and compose-loki.py to
`~/varavu/monitor`. Use the OCI runtime_spec.py. The OCI copy of
compose-loki.py must label streams with runtime oci. Run
`bash ~/varavu/monitor/monitor.sh`. Keep credentials out of the repository.

Run `python3 -B observability/grafana/cloud/oci_rules.py --apply` locally
with a Grafana rule provisioning token to install the separate rules.
They use existing notification policies. Check the PagerDuty route before
depending on it. No automated off-host OCI database or file backup has
been configured. The laptop snapshot covers only pre-cutover data.

## Cluster Test

Every five minutes the app VM starts a disposable Python container in the
router's network namespace. Two rotating pairs (four users) draw from twenty
synthetic accounts spaced five seconds apart. Each run leads with the next
pair, and the two accounts exchange roles after ten runs so every account leads
once per twenty runs. Each login creates a fresh session. The first pair tests
ledger and bulk changes, goals, budgets, recurring entries, directory search,
friendships, group spending and settlement (plus recovery checks once per ten
minutes and a five-receipt CloudAMQP + Modal GPU OCR batch per
hour). The second pair registers one disposable UTC-timestamped account
(`oci_<UTC>_<hex>`) via the local test listener, verifies `/api/auth/me`, logs
out, and exercises dashboards and reports. All pairs exercise login, reports,
inbox cleanup and logout. A failure in any pair fails the run. Both VMs run an
adaptive `Nice=19` CPU floor (`cpu-floor.py`) to stay above Oracle's 20% CPU
baseline without competing with live requests.
The shared test module runs in separate Python processes to isolate sessions
and results. The timer skips password
rotation and persistent uploads. The hourly OCR probe submits the same synthetic
receipt five times with two uploads in flight. As soon as one upload is accepted,
the next starts without waiting for OCR. The probe then polls for all five receipt IDs.
Each result must contain the expected amount within 180 seconds of batch start.
Grafana shows five timings in submission order. Each clock starts at its own upload and stops when the probe sees the matching result. This includes queue time and notification polling. The separate `ocr_seconds` gauge measures the whole batch.
It reports latency separately from
functional failures. The runner has 224 MiB of memory and 0.50 CPU. The single
systemd service times out after 240 seconds and prevents overlapping runs. Check `systemctl list-timers varavu-oci-test.timer`
and `sudo journalctl -u varavu-oci-test.service`. The OCI sampler exports
the most recent result from the systemd state directory. To reinstall, stage
`journey.py`, `sample.py`, both `varavu-oci-test.*` units, `install-test.sh`
and the shared `k8s/cluster-test/{check.py,routes.txt}` together on the VM.
Run `bash install-test.sh` from that directory. Keep the seed on the VM.

The CPU panel estimates a seven-day percentile using available Linux
guest samples. Check OCI Monitoring's CpuUtilization for the provider view.
These functional checks do not guarantee a minimum CPU utilization.


### Synthetic data retention

Every 30 minutes the data VM starts a separate, disposable PostgreSQL client
container. It uses the running PostgreSQL image and its loopback interface.
The cleanup transaction selects only the 20 accounts derived from the app
seed plus expired disposable `oci_<UTC>_<hex>` accounts whose email HMAC
matches `/opt/varavu-data/cleanup-key`. It retains the 20 persistent accounts
and friendships, the last two hours of test activity, and unprocessed outbox
records. Transaction dates can be backdated, so eligibility uses the last
update time. The journey skips uploads.

From the laptop, refresh the allowlist and cleanup verification key after
provisioning the test users. Only the synthetic email addresses and derived
verification key cross the SSH pipe.

```bash
set -eo pipefail
ssh varavu-oci 'sudo -n env CREDENTIALS_DIRECTORY=/etc/varavu-oci python3 -IB /opt/varavu-oci-test/journey.py --cleanup-users' |
  ssh varavu-data 'sudo -n tee /opt/varavu-data/synthetic-users.next >/dev/null'
ssh varavu-oci 'sudo -n env CREDENTIALS_DIRECTORY=/etc/varavu-oci python3 -IB /opt/varavu-oci-test/journey.py --cleanup-key' |
  ssh varavu-data 'sudo -n tee /opt/varavu-data/cleanup-key.next >/dev/null'
tar czf - -C scripts/oci cleanup.sh cleanup.sql varavu-test-cleanup.{service,timer} |
  ssh varavu-data 'sudo -n tar xzf - -C /opt/varavu-data --no-same-owner'
```

On the data VM, verify the dry run ends in `ROLLBACK` before enabling the timer.

```bash
cd /opt/varavu-data
chmod 600 synthetic-users.next cleanup-key.next
mv synthetic-users.next synthetic-users
mv cleanup-key.next cleanup-key
chmod 700 cleanup.sh
./cleanup.sh
install -m644 varavu-test-cleanup.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now varavu-test-cleanup.timer
journalctl -u varavu-test-cleanup.service -n 30 --no-pager
```
