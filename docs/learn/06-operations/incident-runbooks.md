[Understand Varavu](../README.md) / [Operations](README.md) / [Previous · Capacity and NVMe](capacity-and-nvme.md) / [Next · Observability](../07-observability/README.md)

# Which runbook and triage steps should you follow when something breaks in Varavu?

Start every incident by narrowing **which layer failed**—edge/ingress, application pods/mesh, data/async stores, CI/registry, or host/K3s—using read-only checks before mutating anything. Never paste credentials, stream ticket URLs, or real financial records into issues or logs.

This page indexes Varavu's operational failure modes and connects them directly to the authoritative repository runbooks ([k8s/RUNBOOK.md](../../../k8s/RUNBOOK.md), [k8s/START-STOP.md](../../../k8s/START-STOP.md), [k8s/CHEATSHEET.md](../../../k8s/CHEATSHEET.md), [argocd/istio/README.md](../../../argocd/istio/README.md), [argocd/rollouts/README.md](../../../argocd/rollouts/README.md), [docs/ocr-rabbitmq-recovery.md](../../../docs/ocr-rabbitmq-recovery.md), and [k8s/ci/README.md](../../../k8s/ci/README.md)), noting where older runbook snippets refer to retired names (`api-gateway`, ClickHouse) that have been replaced by `edge-router` and VictoriaLogs.

```mermaid
flowchart TB
  Alert["User report, uptime failure,\nor Grafana alert"] --> L1{"1. Reachable?\nNode & pods up?"}
  L1 -->|"k3s down / pods Pending"| Host["Check k3s, journalctl,\nNVMe space, GPU plugin"]
  L1 -->|"Pods ImagePullBackOff"| Reg["Check registry mTLS\n& 127.0.0.1:30500"]
  L1 -->|"Pods Running/Ready"| L2{"2. HTTP 502/503/403\nor canary abort?"}
  L2 -->|"503 UC / 403"| Mesh["Check Istio VirtualService\nforwarded-hosts & AuthZ policy"]
  L2 -->|"Canary degraded"| Roll["Inspect AnalysisRun;\nabort Rollout & revert Git"]
  L2 -->|"Async/OCR/sync stuck"| L3["Check Postgres primary/replica,\nRabbitMQ queues, Redis, Outbox"]
  L3 --> Obs["Correlate logs & metrics\n(07-observability)"]
```

The decision tree summarizes the triage order across Varavu's operational layers. Every live command below assumes an authorized `KUBECONFIG="$HOME/.kube/k3s.yaml"` context and produces no cluster mutations unless explicitly noted in the recovery steps.

## First-60-seconds read-only triage bundle

Run these commands first to capture a complete snapshot without changing state:

```bash
./k8s/ci/debug.sh
kubectl -n pfa get pods,rollouts.argoproj.io
kubectl -n pfa-system get pods
kubectl -n argocd get applications
kubectl -n pfa get events --sort-by=.lastTimestamp | tail -n 25
```

## Incident quick-reference matrix

| Symptom | Most likely causes in Varavu | Read-only check | Authoritative fix / runbook |
|---|---|---|---|
| **Pods stuck `ImagePullBackOff` on `127.0.0.1:30500/...`** | Registry pod not ready yet after reboot, or host `/etc/rancher/k3s/registries.yaml` / mTLS certs out of sync | `curl --cacert .certs/ca.crt --cert .certs/client.crt --key .certs/client.key -fsS https://127.0.0.1:30500/v2/` (expect `{}`) | Wait ~60 s after `start.sh`; if registry answers `{}` but kubelet still fails, re-run `sudo ./k8s/ci/setup-registry.sh` ([k8s/ci/README.md](../../../k8s/ci/README.md)) |
| **CI push fails with HTTP `405 Method Not Allowed`** | Interrupted `registry-gc` CronJob left `REGISTRY_STORAGE_MAINTENANCE_READONLY={enabled: true}` | `kubectl -n pfa get deploy registry -o jsonpath='{.spec.template.spec.containers[0].env}'; echo` | Restore write mode: `kubectl -n pfa set env deploy/registry 'REGISTRY_STORAGE_MAINTENANCE_READONLY={enabled: false}'` ([k8s/RUNBOOK.md](../../../k8s/RUNBOOK.md)) |
| **OCR uploads return `429` or never complete** | `ocr-jobs` full (`max-length=3`), `ocr-service` consumer not ready (`ACCESS_REFUSED` or `/ready` 503), `INTERNAL_API_TOKEN` mismatch parking jobs on `ocr-jobs-dead`, or `home-safe` thermal pause | `kubectl -n pfa exec rabbitmq-0 -c rabbitmq -- rabbitmqctl list_queues name messages_ready messages_unacknowledged consumers` and `kubectl -n pfa exec svc/ocr-service -c ocr-service -- wget -qO- http://localhost:8100/ready` | Verify `rabbitmq-secrets` / `storage-service-secrets` / `ocr-service-secrets` alignment, check `ocr-jobs-dead`, check thermal guard if `home-safe` is enabled ([docs/ocr-rabbitmq-recovery.md](../../../docs/ocr-rabbitmq-recovery.md)) |
| **Browser gets `503 UC` on `PassthroughCluster` while pod health is `200`** | Forwarded `Host` header missing from `VirtualService/forwarded-hosts` | `kubectl -n pfa exec svc/frontend -c frontend -- wget -qO- --header='Host: verginjose.cloud' http://edge-router:8080/api/query/health` and inspect `istio-proxy` logs | Add missing host alias in `k8s/apps/mesh-routes.yaml`, render with `kubectl kustomize k8s/apps`, commit & sync ([argocd/istio/README.md](../../../argocd/istio/README.md)) |
| **Canary Rollout paused (`Inconclusive`) or aborted (`Degraded`)** | Insufficient canary traffic (<10 req/window), Prometheus scrape issue, >2% 5xx, or >500 ms p95 latency | `kubectl -n pfa get analysisruns` and `kubectl -n pfa describe analysisrun <name>` | Abort bad release with `kubectl argo rollouts abort <svc> -n pfa` and `git revert` the image-promotion commit ([argocd/rollouts/README.md](../../../argocd/rollouts/README.md)) |
| **Argo Application `OutOfSync` or `Unknown`** | Expired repo credential, webhook HMAC mismatch, or failing server-side diff | `kubectl -n argocd get app pfa-apps -o jsonpath='{.status.sync.status} {.status.health.status}{"\n"}'` and `kubectl -n argocd logs deploy/argocd-repo-server --tail=40` | Re-run `./argocd/apply.sh` after refreshing SSH deploy key / App / `ARGOCD_WEBHOOK_SECRET` in `.env` ([argocd/apply.sh](../../../argocd/apply.sh)) |
| **Public URL returns `502`, local pod health is `200`** | `cloudflared` disconnected, Traefik/firewalld dropping `10.42.0.0/16` or `10.43.0.0/16`, or `home-safe` shedding | `kubectl -n pfa logs deploy/cloudflared --tail=30` and `kubectl -n kube-system logs deploy/traefik --tail=30` | Check `firewalld` trusted pod/service CIDRs or restart `deploy/cloudflared` ([k8s/RUNBOOK.md](../../../k8s/RUNBOOK.md)) |
| **Grafana login rejects rotated password (`401`)** | `grafana-secrets` only initializes an empty Grafana DB | Confirm `SealedSecret/grafana-secrets` is `Synced: True` | Run `kubectl -n pfa exec deploy/grafana -- grafana cli admin reset-admin-password '<new>'` ([k8s/RUNBOOK.md](../../../k8s/RUNBOOK.md)) |
| **Stale reads or missing shared expenses** | PostgreSQL replica lag, stopped replication, or `FAILED` rows in `finance.outbox_events` | Check `pg_stat_replication` on `postgres-primary-0` and `SELECT status, count(*) FROM finance.outbox_events GROUP BY status;` | Inspect `postgres-replica-0` logs and outbox `last_error` ([outbox.md](../05-async/outbox.md), [read-after-write.md](../04-data/read-after-write.md)) |
| **CI promotion PR stays open / auto-merge fails** | Branch protection evaluation disabled on `master`, CodeQL check failing, or dead runner holding `pfa-host-intensive` lock | `gh api repos/verginjose/Personal-Finance-Assistant/branches/master/protection` | Re-enable branch protection on `master` or use single-service `recover_stalled_run: true` dispatch ([k8s/ci/README.md](../../../k8s/ci/README.md)) |

## Historical terminology drift to watch for in older runbook sections

While [k8s/RUNBOOK.md](../../../k8s/RUNBOOK.md) and [k8s/CHEATSHEET.md](../../../k8s/CHEATSHEET.md) remain the primary operator references, a few older sections retain retired names from earlier iterations:

- **`api-gateway` → `edge-router`:** The Rust edge router (`k8s/apps/edge-router.yaml`) replaced the older Spring `api-gateway`. Use `deploy/edge-router` and `/api/*/health` rather than `deploy/api-gateway` or `/actuator/health` where applicable.
- **`clickhouse-0` → `victorialogs-0`:** [k8s/infrastructure/victorialogs.yaml](../../../k8s/infrastructure/victorialogs.yaml) replaced ClickHouse for log storage (see [Collector and log storage](../07-observability/collector-and-log-storage.md)).
- **`deploy/<svc>` → `rollouts.argoproj.io/<svc>`:** `auth-service`, `command-service`, `query-service`, `frontend`, and `ocr-service` are now Argo `Rollout` resources, not `Deployment` resources. Check them with `kubectl -n pfa get rollouts.argoproj.io` and `kubectl -n pfa logs -l app=<svc> -c <svc>`.
- **Clean production reset:** `scripts/reset-production-data.py` is strictly an inventory tool by default; it never deletes data unless passed both `--execute` and `--acknowledge-delete-all-pfa-data`, and must never be run while a CI build or test is active.

## Worked example: triaging a failed canary rollout on `query-service`

1. A promotion PR merges `query-service:<sha>` into `master`. Ten minutes later, `pfa-apps` shows `Degraded` or `Suspended`.
2. Run `kubectl -n pfa get rollouts.argoproj.io query-service` and `kubectl -n pfa get analysisruns`.
3. Run `kubectl -n pfa describe analysisrun <latest-run>` to see whether it failed on HTTP 5xx (>2%), p95 latency (>500 ms), or went `Inconclusive` (<10 requests / missing scrape).
4. If the canary image itself is faulty, run `kubectl argo rollouts abort query-service -n pfa` (returning 100% traffic to stable immediately), then `git revert` the promotion commit on `master` so Argo CD does not re-attempt the broken digest.
5. Verify steady state: 2/2 ready pods on stable revision and healthy Prometheus targets (`up{job="query-service"} == 1`).

## Realistic failure case: `k3s` stopped manually without `k3s-killall.sh`

An operator runs `sudo systemctl stop k3s` directly instead of `./stop.sh --yes --all`. Because the `k3s` systemd unit uses `KillMode=process`, old `containerd-shim` containers stay alive holding host ports and pod IPs. When `./start.sh` runs later, new pods fail with address-in-use or CNI conflicts.

**Recovery:** Check `pgrep -af 'rancher/k3s.*containerd-shim' | wc -l`. If non-zero while `k3s` is stopped, run `sudo /usr/local/bin/k3s-killall.sh`, confirm the count drops to `0`, and then run `./start.sh`.

## Safe read-only verification

Verify host boot history, kernel errors, and container status without modifying any resource:

```bash
journalctl --list-boots | tail -n 5
journalctl -u k3s --utc -n 30 --no-pager
kubectl -n pfa get pods -o wide
kubectl -n istio-system get pods
```

Continue to [Observability](../07-observability/README.md) to correlate Prometheus targets, VictoriaLogs queries, and Grafana dashboards during deeper investigations.
