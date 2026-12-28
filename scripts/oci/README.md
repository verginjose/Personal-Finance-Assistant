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

The OCI timer runs a dedicated synthetic user through the local `edge-router` health
endpoints, login and refresh, ledger writes, cleanup, reports and logout every
15 minutes. It skips OCR and email. Latency is recorded separately from
functional failures. Check `systemctl list-timers varavu-oci-test.timer`
and `sudo journalctl -u varavu-oci-test.service`. The OCI sampler exports
the most recent result from the systemd state directory. To reinstall, stage
`journey.py`, `sample.py`, both `varavu-oci-test.*` units, `install-test.sh`
and the shared `k8s/cluster-test/{check.py,routes.txt}` together on the VM.
Run `bash install-test.sh` from that directory. Keep the seed on the VM.

The CPU panel estimates a seven-day percentile using available Linux
guest samples. Check OCI Monitoring's CpuUtilization for the provider view.
These functional checks do not guarantee a minimum CPU utilization.
