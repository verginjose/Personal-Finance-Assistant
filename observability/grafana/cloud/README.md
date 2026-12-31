# Grafana Cloud for OCI

[Sync code](sync_all.py) publishes [overview](oci-dashboard.json), [data](oci-data-dashboard.json) and [logs](oci-logs-dashboard.json) dashboards to folder UID `varavu-oci`. [OCI rules](oci_rules.py) define the alerts. Verify the target stack, folder and data sources before syncing. Dashboard publication does not install collectors.

## Preview and publish

From the repository root, set `GRAFANA_CLOUD_URL` to the intended stack URL. Supply a service account token at the private prompt. The preview reads the live organization and, for alerts, existing rules. It lists selected dashboards even when unchanged.

```sh
python3 -B observability/grafana/cloud/sync_all.py --oci-only --check
```

Review the folder, dashboard UIDs and rule changes. Save the current definitions before overwriting dashboards. To publish the reviewed scope, run the following.

```sh
python3 -B observability/grafana/cloud/sync_all.py --oci-only
```

Add `--dashboards-only` or `--alerts-only` to both commands to narrow the change. The broader `varavu grafana sync --check` also considers shared dashboards and rules.

## Verify collection

Check [Prometheus targets](../../prometheus/README.md) and recent logs from the [optional Loki agent](../../../k8s/oci/optional/loki-agent.yaml). The latter reads `pfa-system/grafana-cloud-logs` with keys `url`, `username` and `token`. Keep ingestion credentials separate from the Grafana API token.

If a panel is empty, inspect its query and compare its job labels with actual samples. The agent defines five scrape jobs. Additional host or data series referenced by a dashboard require a matching producer. Check a real API request alongside telemetry before declaring a rollout healthy.
