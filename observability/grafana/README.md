# Grafana dashboards

Start with **Finance Assistant — Production Overview**: backend scrape health,
incoming gateway traffic, gateway errors and latency, then service trends.
The four expected backend targets are edge-router, auth-service, command-service
and query-service. Storage handler metrics are included in Command. Scrape health indicates metric endpoint reachability, not
end-to-end application availability. No traffic or missing metrics can display
“No data”; this is not a healthy zero.

The overview separates **Traefik-to-service p99** from **application handler
p95/p99**. The former is measured by Traefik while processing the backend
request; the latter is recorded inside the service handler. The gateway value
can be higher when time is spent outside the handler, so a low service p99 does
not imply the gateway request completed equally quickly. Traefik p99 is hidden
below 1 request/second because a few samples make a noisy percentile.

Use the navigation links for investigation:

- **Pods**: CPU, memory, and restarts across `pfa` and `pfa-system`, grouped by
  workload (`pfa-apps`, `ci`, or `infra`) using pod names. Current CPU and memory
  tables are sorted highest first; percentage graphs compare each pod to its
  resource limit.
- **Logs**: service options come from logs in the selected time range. Level and
  Search narrow matching logs; error and warning totals deliberately ignore Level.
- **Data**: current database and cache health, with deeper diagnostics collapsed.
- **Postgres / Redis**: service-scoped logs and resource pressure; expand the
  runbook when needed. There is no service wildcard on these pages.

Dashboard JSON files in `dashboards/` are the source. Docker Compose mounts them;
`k8s/apply.sh` generates the cluster ConfigMap from the same directory. Keep
`k8s/config/infra/grafana-dashboards.yaml` synchronized for manifest consumers.
Existing dashboard UIDs are preserved so saved links remain valid.

These changes take effect after the normal deployment/provisioning cycle.
Prometheus scraping is configured separately and is unchanged by dashboard edits.

## Laptop — Temperature & resources

Open **Laptop** from Overview or Pods, or go to `/d/pfa-laptop`. Select the
K3s node and a time range. The dashboard includes desktop applications,
background processes and containers on the same Fedora host. It requires
K3s pod discovery. Docker Compose alone does not provide this target.

- **Hottest core** shows the latest Intel core reading and its label.
  **Peak core in range** uses every stored core sample in the selected
  window. The 15-second scrape can miss shorter spikes. The package
  temperature is independent. Orange at 80 °C and red at 90 °C are visual
  cues and do not change the thermal guard.
- **CPU usage** measures non-idle time across logical CPUs. Compare the
  busiest thread with load, thermal throttling, and Linux pressure stall
  information to distinguish CPU demand from memory or storage waits.
- **RAM used** excludes memory Linux estimates is available. Swap can
  include Fedora zram. NVMe, DIMM, battery, fan and throttling panels depend
  on what the kernel and firmware expose. Missing sensors stay blank.

### K3s deployment

After merge, Argo CD syncs the exporter and ingress policy in `pfa-system`,
the Prometheus egress rule in `pfa`, and the two provisioned ConfigMaps.
Reloader picks up the ConfigMap changes. The exporter uses selected read-only
host mounts, runs without an API token and has no Service or published port.
The laptop job discovers the metrics port using Prometheus's existing pod
list/watch permissions. Check the target in Grafana Explore with
`up{job="laptop"}`. A value of 1 means a successful scrape. To check individual
collectors, use `node_scrape_collector_success{job="laptop"}`.

### Optional Fedora helper for disk space and network traffic

Run once on the laptop from the updated repo root. Repeat when the helper
changes. The main CPU, RAM, thermal, battery and NVMe activity panels work
without this service.

```bash
sudo bash k8s/host/install-laptop-metrics.sh
systemctl status varavu-laptop-metrics.service
sudo kubectl -n pfa-system rollout status daemonset/laptop-metrics
```

The service uses a temporary system user to read filesystem capacity and
physical interface counters every 15 seconds. It opens no network listener.
It replaces `/run/varavu-laptop-metrics/host.prom` atomically for the
exporter's textfile collector. The service labels that dedicated runtime
directory for container access on SELinux systems. The dashboard hides
snapshots older than a minute. If these panels are empty, check the service
journal and `node_textfile_scrape_error{job="laptop"}` before changing any
permissions.

The network panels exclude virtual bridges and tunnels to avoid double
counting. Disk space for `/`, `/home` and the K3s data directory may refer
to one filesystem. Do not add these values. Inaccessible paths are omitted.
To turn off the helper, run
`sudo systemctl disable --now varavu-laptop-metrics.service`.

### Optional NVIDIA temperature

To add a GPU temperature line to **CPU and GPU temperatures**, use the
following command in place of the standard helper install. It also works
as an upgrade.

```bash
sudo bash k8s/host/install-laptop-metrics.sh --gpu-temperature
```

This enables the host helper to use the NVIDIA control device and
`/dev/nvidia0` on a single-GPU laptop. It queries only `temperature.gpu`
with `nvidia-smi` when PCI runtime status is active. A suspended device,
an unknown power state or an unavailable driver reading leaves a gap.
The chart shows the latest reading and the maximum in the selected
time range. Check `laptop_gpu_temperature_celsius{job="laptop"}` in
Grafana Explore while the GPU is active.

Rerun the installer without the flag to remove the override and restore
device isolation. No change to the OCR GPU allocation or thermal guard
is required.

## Production alerting

Provisioned Grafana Unified Alerting rules live in
`provisioning/alerting/rules.yml` and are synchronized to
`k8s/config/infra/grafana-alerting.yaml` for Argo CD (`pfa-infra`) and mounted
at `/etc/grafana/provisioning/alerting` in `k8s/infrastructure/grafana.yaml`.

Rule groups (folder **Production Alerts**):

- **production-http-and-errors**: scrape target down (`edge-router`,
  `auth-service`, `command-service`, `query-service`, `vector`, `laptop`),
  gateway 5xx/4xx, service 5xx/4xx, Vector `pfa_log_errors_total` spikes, and
  gateway p99 latency.
- **production-pods**: running pod count (`pfa-apps` < 9, `pfa-infra` < 8),
  container restarts (15m), memory > 85% of limit, and CPU > 90% of limit across
  `pfa` and `pfa-system`.
- **production-laptop-host**: CPU temp (> 85 °C), NVMe composite temp
  (> 80 °C), RAM temp (> 70 °C), sustained thermal throttling, host memory
  (> 85%), disk space (> 85%), and low battery while discharging (< 20%).

Contact points (such as Telegram) and the default notification policy are
intentionally left UI-managed in Grafana so bot tokens and chat IDs stay out of
git while all provisioned rules route through the configured default policy.

### Testing 5xx and error-log alerts safely

The edge proxy is Traefik (`edge-router`) backed by `auth-service` ForwardAuth
(`/internal/verify`). To trigger intentional HTTP 503 responses and `ERROR`
logs for a single test account without affecting other users, temporarily set
`ALERT_TEST_5XX_USERS` on `auth-service-config` (Reloader restarts
`auth-service` automatically):

```bash
kubectl -n pfa patch configmap auth-service-config \
  --type merge -p '{"data":{"ALERT_TEST_5XX_USERS":"your-test-account@example.com"}}'
```

Log in as that test account and make a few API requests; remove the key when
finished:

```bash
kubectl -n pfa patch configmap auth-service-config \
  --type json -p '[{"op":"remove","path":"/data/ALERT_TEST_5XX_USERS"}]'
```
