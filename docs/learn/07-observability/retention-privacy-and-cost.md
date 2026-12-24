[Understand Varavu](../README.md) / [07 · Observability](README.md) / [Previous · Request correlation](request-correlation.md) / [Next · Troubleshooting labs](troubleshooting-labs.md)

# How long are signals kept, what gets redacted, and what do they cost the SSD?

Running a full observability stack on a single Fedora laptop with a consumer NVMe drive forces deliberate trade-offs: **short retention windows, aggressive metric allowlists, WAL-mode SQLite with alert state history disabled, strict PII/credential redaction, and clear loss boundaries** when pods restart or disks fill.

```mermaid
flowchart LR
  subgraph Sources["Producers & redaction"]
    App["Nginx ($uri), Traefik (drop paths/headers), Rust (route templates)"]
    Vec["Vector mask_pii (Bearer, email, password, ticket=)"]
  end

  subgraph Disk["NVMe / Btrfs storage paths"]
    VL["VictoriaLogs PVC (2 GiB, 7d)"]
    Prom["Prometheus PVC (2 GiB, unpinned TTL)"]
    Graf["Grafana PVC (1 GiB, SQLite WAL)"]
    Kube["/var/log/pods & /var/log/journal"]
    Bak["~/pfa-backups (manual retention)"]
  end

  subgraph Cost["Write amplification & cardinality"]
    SSD["LUKS + Btrfs + WAL + TSDB + compaction"]
    Card["Strict metric allowlists & low-cardinality labels"]
  end

  App --> Vec --> VL --> SSD
  Prom --> SSD
  Graf --> SSD
  Kube --> SSD
  Bak --> SSD
  Card --> Prom
```

Every disk-backed layer shares the same physical NVMe drive on the Fedora host. Measuring both logical storage inside PVCs and physical host block writes (`node_disk_written_bytes_total`) prevents silent SSD wear.

## Retention, rotation, disk paths, and loss boundaries

| Layer / store | Configured retention / rotation | Disk path & PVC / capacity | Access control | Loss boundary |
|---|---|---|---|---|
| **VictoriaLogs** ([`victorialogs.yaml`](../../../k8s/infrastructure/victorialogs.yaml)) | `-retentionPeriod=7d` | `/victoria-logs-data`, **2 GiB** `local-path` PVC (`pfa`) | NetworkPolicy: ingress only from `vector` (`pfa-system`) and `grafana` (`pfa`); no public ingress | Oldest segments drop at 7d or when 2 GiB fills; unshipped lines in Vector's in-memory batch are lost on abrupt Vector crash/power cut |
| **Vector** ([`vector.yaml`](../../../k8s/system/vector.yaml)) | No local log storage; in-memory sink buffer only | `/var/lib/vector` on `emptyDir: {}` (node RAM/ephemeral disk); reads `/var/log/pods` read-only | Runs in `pfa-system` (UID 0 to read kubelet files, `readOnlyRootFilesystem: true`, `capabilities.drop: [ALL]`) | Pod restart wipes `emptyDir` checkpoints; prolonged VictoriaLogs outage causes backpressure drops or duplicate re-reads |
| **Prometheus** ([`prometheus.yaml`](../../../k8s/infrastructure/prometheus.yaml)) | Retention flag **not pinned** in manifest (Prometheus default is 15d; verify live flags) | `/prometheus`, **2 GiB** `local-path` PVC (`pfa`) | NetworkPolicy: ingress only from `grafana`, `argo-rollouts`, and `kiali`; no public ingress | Disk-full stops TSDB head compaction/ingestion; 2 GiB cap can shorten effective retention under high cardinality |
| **Grafana** ([`grafana.yaml`](../../../k8s/infrastructure/grafana.yaml)) | Dashboards/rules provisioned from git; **alert state history disabled** (`GF_UNIFIED_ALERTING_STATE_HISTORY_ENABLED=false`) | `/var/lib/grafana`, **1 GiB** `local-path` PVC (`pfa`) | `GF_AUTH_ANONYMOUS_ENABLED=false`, admin password Secret, public route `grafana.verginjose.cloud` behind Cloudflare Access ([`ui-access.yaml`](../../../k8s/edge/ui-access.yaml)); **caution**: Postgres & Redis datasources can read application data (and Redis plugin allows writes) | Alert state transitions are not retained in SQLite; UI-managed contact points/silences live only on this PVC |
| **Kubelet `/var/log/pods`** | K3s node rotation defaults (**unverified** on live node) | Host `/var/log/pods` on root filesystem | Host root + `vector` read-only mount | Deleted when pod is removed or CronJob TTL expires (`180s` for `cluster-test`, `registry-gc`, `buildkit-prune`) |
| **Kubernetes Events** | K3s API default (~1h; **unverified** live) | K3s datastore (`/var/lib/rancher/k3s`) | Cluster RBAC | Vanishes after short TTL; never exported to VictoriaLogs |
| **Host systemd journal** | Host `/etc/systemd/journald.conf` (**unverified**; not in git) | `/var/log/journal` (if persistent) or `/run/log/journal` (volatile) | Local root / `systemd-journal` group | Lost on reboot if volatile; rotated by host size limit |
| **PostgreSQL `outbox_events` & backups** | Outbox pruned after `OUTBOX_RETENTION_DAYS` (default **30d**, [`jobs.rs`](../../../command-service/rust/jobs.rs)); **`~/pfa-backups` has NO auto-deletion** | Primary PVC 5 GiB; host `~/pfa-backups` (`umask 077`, owner-only) | Peer/SCRAM TLS in cluster; owner-only file mode on host | Unpruned host backups grow forever until manually pruned or moved off-device |
| **CI Registry & BuildKit** | `registry-gc` trims to 2 tags/repo hourly; `buildkitd` GC rules expire build layers after 48h, `nvidia/cuda` after 336h, 60 GB LRU backstop | `registry-data` 50 GiB PVC, `buildkit-cache` 40 GiB PVC (note: `local-path` PVCs do not enforce hard filesystem quotas!) | mTLS (`ci-tls-registry`, `ci-tls-client`) | `buildkit-prune` CronJob is currently `suspend: true`; unpruned local-path PVCs share the host root disk |

## Redaction and privacy boundaries

Varavu layers privacy controls at both the **producer** and the **collector**, but no regex filter is airtight:

1. **Producer-side redaction (strongest protection)**:
   - `frontend` [`nginx.conf`](../../../frontend/nginx.conf) logs `$uri`, deliberately omitting query strings such as SSE `?ticket=...`.
   - `edge-router` [`traefik.yaml`](../../../edge-router/traefik.yaml) drops all HTTP headers (`defaultMode: drop`) plus `RequestPath`, `RequestLine`, `RequestAddr`, `ClientAddr`, and `ClientHost`.
   - Rust services log matched route templates (`/query/groups/{id}`, `/internal/verify`), omitting request bodies, passwords, and JWT headers.
   - `ocr-service` never logs `RABBITMQ_URL` (which embeds credentials), and [`test-postgres-restore.sh`](../../../k8s/host/test-postgres-restore.sh) suppresses SQL error text so user rows never enter the Fedora journal.
   - `laptop_metrics.py` exports top-10 process executable names only—never PIDs or command-line arguments.
2. **Collector-side masking (`mask_pii` in [`k8s/system/vector.yaml`](../../../k8s/system/vector.yaml))**:
   - Redacts `Bearer <token>`, email addresses (`[EMAIL_REDACTED]`), `"password":"..."`, and `ticket=...` on `.message`.
   - **Limits**: Operates only on `.message`, does not redact raw `kubectl logs` on the node, and does not mask UUIDs (`user_id`), receipt filenames, or custom financial strings if a developer accidentally logs them.
3. **Datasources with elevated sensitivity**:
   - Grafana's `Postgres` datasource (`pfa_grafana`) is read-only but **can read application tables including sensitive columns**, and the `Redis` plugin can execute Redis CLI commands ([`grafana-datasources.yaml`](../../../k8s/config/infra/grafana-datasources.yaml)). Keep Grafana behind authentication + Cloudflare Access and never share raw Explore exports without redaction.

## Logical bytes vs physical SSD writes (and how to measure)

On this laptop, every 1 MiB of logical log or metric data does **not** equal 1 MiB of NAND flash writes. Physical writes are shaped by **gzip compression** (which shrinks VictoriaLogs payloads) vs **write amplification** (LUKS disk encryption, Btrfs copy-on-write metadata, PostgreSQL WAL + checkpoints, Redis AOF rewrites, Prometheus TSDB WAL/compaction, kubelet CRI files written *before* Vector reads them, and Grafana SQLite).

That is why [`k8s/infrastructure/grafana.yaml`](../../../k8s/infrastructure/grafana.yaml) explicitly enables `GF_DATABASE_WAL=true`, `GF_DATABASE_CACHE_MODE=private`, `GF_UNIFIED_ALERTING_STATE_HISTORY_ENABLED=false`, and `GF_LOG_LEVEL=warn`—to avoid per-minute rollback-journal fsync storms on Btrfs/NVMe during 1-minute alert evaluations.

Measure both sides with read-only queries and host commands (results depend on live workload and are **unverified** here):

```promql
# Physical host disk writes per second (bytes/sec) from node-exporter
sum by (device) (rate(node_disk_written_bytes_total{job="laptop",device=~"nvme.*"}[15m]))

# Daily physical bytes written to NVMe (GiB over 24h)
sum(increase(node_disk_written_bytes_total{job="laptop",device=~"nvme.*"}[24h])) / 1073741824

# NVMe drive wear & available spare from UDisks2 SMART helper
laptop_nvme_percent_used{job="laptop"}
laptop_nvme_avail_spare{job="laptop"}
```

Compare physical NVMe writes against logical PVC usage inside the monitoring pods:

```sh
kubectl -n pfa exec statefulset/victorialogs -- df -h /victoria-logs-data
kubectl -n pfa exec deploy/prometheus -c prometheus -- df -h /prometheus
kubectl -n pfa exec deploy/grafana -- df -h /var/lib/grafana
journalctl --disk-usage
du -sh ~/pfa-backups 2>/dev/null || true
```

## Low-cardinality metric label discipline

Prometheus allocates memory and TSDB index space per **unique label set** (series). Varavu stays inside Prometheus's `GOMEMLIMIT=384MiB` / 512 MiB limit through strict discipline:

- **Route templates, never raw IDs**: `query-service` normalizes `/query/groups/<id>` to `/query/groups/{id}` ([`query-service/rust/observability.rs`](../../../query-service/rust/observability.rs)); `auth-service` and `command-service` use Axum `MatchedPath`.
- **Bounded enum labels**: `ocr_job_duration_seconds` uses only `mode` (`single`, `batch`, `http`) and `outcome` (`success`, `parse_error`, `callback_error`, `error`). `pfa_query_replica_wait_seconds` uses five fixed `outcome` strings. `laptop_metrics.py` caps process metrics at the top 10 executable names.
- **Explicit scrape allowlists**: [`prometheus-config.yaml`](../../../k8s/config/infra/prometheus-config.yaml) drops all non-essential series from `argo-rollouts`, `edge-router`, `istio-proxy`, `grafana`, `rabbitmq`, `kubelet-cadvisor`, `laptop`, `coredns`, and `workload-state` (`--metric-allowlist`).
- **Never put these in Prometheus labels**: `user_id`, `email`, `group_id`, `transaction_id`, `receipt_id`, `session_id`, `client_ip`, or unbounded URL query strings. Those belong in PostgreSQL tables or (carefully redacted) log lines.

## Summary

Short retention (7d VictoriaLogs, 2 GiB PVCs), producer-side redaction, strict Prometheus allowlists, SQLite WAL without alert state history, and low-cardinality labels are what let Varavu run full observability on one laptop without burning through RAM or NVMe endurance. Next, put every guide in this section into practice across 13 real incident drills in [Troubleshooting labs](troubleshooting-labs.md).
