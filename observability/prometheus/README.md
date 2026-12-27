# Compose metrics to Grafana Cloud

Use this override with an existing Compose application on the same host. It
does not migrate data or create database roles. The exporter expects the
existing pfa_grafana role with pg_monitor and a matching password. The base
Compose database uses a private network without PostgreSQL TLS. For a TLS
database mount its CA and set verify-full and sslrootcert as in K3s.

From the repository root, prepare a private directory outside Git. Run with
shell tracing disabled. The commands below assume the existing K3s secrets
and a migrated database, and require Python 3 with PyYAML.

```bash
set -euo pipefail
umask 077
export PFA_METRICS_DIR="$HOME/.config/varavu/metrics"
install -d -m 700 "$PFA_METRICS_DIR"
read_pfa_secret() {
  kubectl -n pfa get secret "$1" -o "jsonpath={.data.$2}" | base64 --decode
}
export GRAFANA_CLOUD_REMOTE_WRITE_URL GRAFANA_CLOUD_METRICS_USER
GRAFANA_CLOUD_REMOTE_WRITE_URL=$(read_pfa_secret grafana-cloud-metrics url)
GRAFANA_CLOUD_METRICS_USER=$(read_pfa_secret grafana-cloud-metrics username)
python3 observability/prometheus/render-cloud.py > "$PFA_METRICS_DIR/prometheus.yml"
read_pfa_secret grafana-cloud-metrics token > "$PFA_METRICS_DIR/token"
read_pfa_secret postgres-grafana-secrets DB_PASSWORD > "$PFA_METRICS_DIR/postgres-password"
for file in prometheus.yml token postgres-password; do
  test -s "$PFA_METRICS_DIR/$file"
  # Non-root containers read individual mounts beneath the private directory.
  chmod 0444 "$PFA_METRICS_DIR/$file"
done
```

After the application cutover, stop the old metrics writer to avoid double
counting. Start only the metrics services from the observability profile.

```bash
docker compose -f docker-compose.yml -f compose.grafana-cloud.yml \
  --profile observability up -d postgres-exporter prometheus
curl -fsS http://127.0.0.1:9090/api/v1/targets
```

Check all eight targets, then verify `pg_up == 1` and
`pg_exporter_last_scrape_error == 0` locally. In Grafana Cloud check fresh
`up{runtime="compose"}` samples and PostgreSQL metrics. Check application
requests through the public route. Kubernetes, Istio and Vector jobs are
excluded. Re-render after changing production filters or Compose endpoints.
Prometheus retains 24 hours locally in a dedicated volume.

To roll back, use the same Compose files and profile with
`stop prometheus postgres-exporter` and restore the previous writer.
