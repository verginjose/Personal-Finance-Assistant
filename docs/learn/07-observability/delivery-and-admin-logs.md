[Understand Varavu](../README.md) / [07 · Observability](README.md) / [Previous · Grafana and alerts](grafana-and-alerts.md) / [Next · Request correlation](request-correlation.md)

# How do you trace a broken release from a Git commit to a running pod and its backups?

Deploying a code change in Varavu crosses two worlds—**GitHub Actions SaaS** and **in-cluster GitOps** (`ci-runner`, `buildkitd`, `registry`, Argo CD, and Argo Rollouts)—plus host-scheduled PostgreSQL backups. Logs for these delivery and admin components are split across GitHub, VictoriaLogs, kubelet-only namespaces, and the Fedora user journal.

```mermaid
flowchart LR
  Git["Git commit (master)"] --> GHA["GitHub Actions UI (SaaS logs)"]
  GHA --> Run["ci-runner (pfa to VictoriaLogs)"]
  Run -->|"mTLS :1234"| BK["buildkitd (pfa-system to VictoriaLogs)"]
  BK -->|"registry-proxy :5001"| Reg["registry (pfa to VictoriaLogs)"]
  GHA -. "PR updates image digest" .-> Argo["Argo CD (argocd, kubectl only)"]
  Argo --> Roll["Argo Rollouts (argo-rollouts, kubectl + Prom)"]
  Roll --> Pod["Pod (rollouts-pod-template-hash to VictoriaLogs)"]
```

Notice the two visibility breaks: GitHub Actions step logs stay on GitHub, while `argocd`, `argo-rollouts`, `registry-gc`, and `buildkit-prune` Job pods are **not** collected by Vector and must be inspected via `kubectl` (or the Argo UI) before short pod TTLs expire.

## Correlating commit → image digest → rollout revision → pod → UTC window

When a regression starts right after a deploy, link all five artifacts using read-only commands:

1. **Git commit & promotion PR**: Look up the commit that updated the manifest under `k8s/apps/*.yaml`. Every app Rollout pins an exact tag + digest, such as `127.0.0.1:30500/finance/command-service:<short-sha>@sha256:<digest>` ([`command-service.yaml`](../../../k8s/apps/command-service.yaml)).
2. **GitHub Actions build & push**: Inspect the matching `.github/workflows/build.yml` run on GitHub to confirm which commit SHA produced that `sha256` digest.
3. **Argo CD sync**: Check when `pfa-apps` (or `pfa-infra`) synced that Git commit:
   ```sh
   kubectl -n argocd get applications pfa-apps pfa-infra pfa-system pfa-ci -o wide
   kubectl -n argocd logs deploy/argocd-application-controller --since=1h --tail=60
   ```
4. **Argo Rollouts revision & canary analysis**: Map the Rollout revision to its `rollouts-pod-template-hash` and `AnalysisRun` verdict (`rust-canary-health` for Rust services, `frontend-preview` for Nginx):
   ```sh
   kubectl -n pfa get rollouts.argoproj.io
   kubectl -n pfa get pods -L app,rollouts-pod-template-hash,release-track -o custom-columns='POD:.metadata.name,HASH:.metadata.labels.rollouts-pod-template-hash,IMAGE:.spec.containers[0].image,START:.status.startTime'
   kubectl -n pfa get analysisruns --sort-by=.metadata.creationTimestamp | tail -10
   kubectl -n pfa describe analysisrun <run-name>
   ```
5. **Logs & metrics scoped to that revision and UTC window**:
   - In **Prometheus**, `auth-service`, `command-service`, `query-service`, and `istio-proxy` scrapes carry a `revision` label mapped from `rollouts-pod-template-hash` ([`prometheus-config.yaml`](../../../k8s/config/infra/prometheus-config.yaml)):
     ```promql
     sum by (destination_app, revision, response_code) (
       increase(istio_requests_total{job="istio-proxy",reporter="destination",response_code=~"5.."}[10m])
     )
     ```
   - In **VictoriaLogs**, filter by the exact pod name (which contains the hash) and UTC time window:
     ```text
     _time:30m pod:~"command-service-<hash>-.*" level:in("WARN","ERROR")
     ```

## Delivery, maintenance, and admin log locations

| Component | Where logs live | Collected by Vector? | Key failure modes & caveats |
|---|---|---|---|
| **GitHub Actions** (`.github/workflows/build.yml`, `uptime.yml`, `security-scan.yml`) | GitHub Actions UI / API | No | `.github/workflows/uptime.yml` runs on a GitHub-hosted runner every 5 minutes (retries once after 2 minutes); alerts go via GitHub notifications, not Grafana |
| **`ci-runner`** ([`runner.yaml`](../../../k8s/ci/runner.yaml)) | `pfa`, containers `runner` + native sidecar `mint-registration-token` | Yes (`service:="ci-runner"`) | Check `mint-registration-token` logs if the runner cannot register (`token refresh failed`); Vector downgrades routine `BrokerServer` cancellation socket errors to `INFO` |
| **`buildkitd`** ([`buildkit.yaml`](../../../k8s/system/buildkit.yaml)) | `pfa-system` (scales `replicas: 0` when idle; 40 GiB `buildkit-cache` PVC) | Yes (`service:="buildkitd"`, `compose_project:="pfa-system"`) | Scaled on demand by CI; `buildkit-prune` CronJob ([`buildkit-prune-cron.yaml`](../../../k8s/ci/buildkit-prune-cron.yaml)) is currently `suspend: true` and its pod template omits `part-of` |
| **`registry` & `registry-gc`** ([`registry.yaml`](../../../k8s/ci/registry.yaml), [`registry-gc-cron.yaml`](../../../k8s/ci/registry-gc-cron.yaml)) | `pfa` (`registry` Deployment + hourly `:17` CronJob) | `registry`: Yes; **`registry-gc`: No!** | `registry-gc` pod template omits `app.kubernetes.io/part-of=personal-finance-assistant` and sets `ttlSecondsAfterFinished: 180` — inspect failed GC jobs immediately via `kubectl -n pfa get jobs` (`failedJobsHistoryLimit: 3`). Registry switches briefly to read-only during GC; active CI jobs cause GC to defer |
| **`cluster-test` & canary traffic Jobs** ([`cluster-test.yaml`](../../../k8s/apps/cluster-test.yaml), [`canary-analysis.yaml`](../../../k8s/apps/canary-analysis.yaml)) | `pfa` (every 30m IST + per canary step) | Yes (`service:="cluster-test"`) | Vector classifies levels by leading prefix (`FAIL `, `ERROR `, `PASS `, `HTTP `); pods expire after 180s/600s, so VictoriaLogs is the persistent record |
| **Argo CD & Argo Rollouts** (`argocd`, `argo-rollouts`) | Unlabeled system namespaces | **No** (logs); Rollouts metrics scraped via `argo-rollouts` job | Check `kubectl -n argo-rollouts logs deploy/argo-rollouts` and `kubectl -n argocd logs deploy/argocd-application-controller` for sync or analysis provider errors |
| **Backups & weekly restore checks** ([`backup-postgres.sh`](../../../k8s/host/backup-postgres.sh), [`test-postgres-restore.sh`](../../../k8s/host/test-postgres-restore.sh)) | Fedora user journal (`--user`) | **No** (freshness timestamp only via `laptop_backup_success_seconds`) | Grafana alerts after 24h without a backup; weekly Sunday restore checks are **not alerted in Grafana** and intentionally suppress SQL error text so user rows never enter the journal |

## Watching the monitoring stack itself

When observability breaks, dashboards go blank or stale. Check the monitoring components directly via `kubectl`:

- **Vector (`pfa-system`)**: Excluded from its own pipeline (`exclude_self`), and `victorialogs` sink has `healthcheck.enabled: false`. Inspect `kubectl -n pfa-system logs ds/vector --since=15m` for HTTP 4xx/5xx push errors, OOM restarts, or VRL parse failures.
- **VictoriaLogs (`pfa`)**: Runs at `-loggerLevel=WARN`. Check `kubectl -n pfa logs statefulset/victorialogs` and PVC fill (`kubectl -n pfa exec statefulset/victorialogs -- df -h /victoria-logs-data`) if ingestion stalls.
- **Prometheus & `workload-state` (`pfa`)**: Check `kubectl -n pfa logs deploy/prometheus -c prometheus` and `-c workload-state`, plus `-c istio-proxy` if mTLS cert rotation (`OUTPUT_CERTS`) fails and breaks all four app scrapes simultaneously.
- **Grafana (`pfa`)**: Runs at `GF_LOG_LEVEL=warn`. Check `kubectl -n pfa logs deploy/grafana` for provisioning errors, datasource timeouts, or alert contact-point failures.

```sh
# Read-only health snapshot of the observability and delivery control planes
kubectl -n pfa-system get pods
kubectl -n pfa get pods -l 'app in (victorialogs,prometheus,grafana,ci-runner,registry)'
kubectl -n argo-rollouts get pods
kubectl -n argocd get pods
```

## Summary

Correlating a bad deploy relies on linking Git commit → pinned `sha256` image digest → Rollout `rollouts-pod-template-hash` (`revision` label in Prometheus) → pod name in VictoriaLogs. Remember the three delivery blind spots—GitHub Actions, Argo controllers, and unlabeled `registry-gc`/`buildkit-prune` CronJob pods—and always inspect Vector and Prometheus directly via `kubectl` when dashboards look strangely empty. Next, see how far you can trace one user request across services in [Request correlation](request-correlation.md).
