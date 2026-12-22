# Runbook — deploy, access, debug

**[Istio sidecar runbook](../argocd/istio/README.md)** · The six application pods use Envoy and
dedicated service accounts. Internal application calls require mTLS. Frontend
port 80 accepts existing ingress traffic. Prometheus collects Envoy metrics for
the **Istio • Service traffic** Grafana dashboard and the optional Kiali graph.
Run `./start.sh --with-kiali` to enable Kiali on localhost port 20001. Use the runbook for access, installation order and rollback.

## Optional Argo CD controllers

The laptop bootstrap sets Dex, ApplicationSet and the notifications controller
to zero replicas. To introduce SSO, ApplicationSets or Argo notifications,
remove the corresponding name from the scale command in `argocd/apply.sh`
and run `kubectl -n argocd scale deployment/<name> --replicas=1`.
Grafana notifications run independently.

## Checking RabbitMQ CPU at idle

Compare `kubectl -n pfa top pod rabbitmq-0` with queue counters and the
broker process before attributing high CPU to message traffic. Each readiness
and liveness check starts an Erlang CLI process. At 10s and 30s intervals
that is eight pings per minute. Measure one ping under the current CPU limit
with the following command. Add the user and system times to estimate CPU
seconds per check.

```bash
kubectl -n pfa exec rabbitmq-0 -c rabbitmq -- bash -c 'time rabbitmq-diagnostics -q ping'
```

Everything below assumes:

```bash
export KUBECONFIG="$HOME/.kube/k3s.yaml"
cd ~/IdeaProjects/Personal-Finance-Assistant
```

Per-service reference (what a pod does, its port, config, logs, failure
modes): [`SERVICES.md`](SERVICES.md).

## URLs

| What | URL |
|---|---|
| Public app (Cloudflare tunnel) | **https://verginjose.cloud** |
| Local ingress (Traefik, needs hosts entry) | http://finance.local |
| Local via port-forward | http://localhost:3001 |
| Grafana (port-forward) | http://localhost:3000 |
| Prometheus (port-forward) | http://localhost:9090 |
| Argo CD UI (port-forward) | https://localhost:8080 |
| Grafana (public, Cloudflare Access) | https://grafana.verginjose.cloud |
| Argo CD UI (public, Cloudflare Access) | https://argocd.verginjose.cloud |
| Image registry (in-cluster, mTLS) | https://127.0.0.1:30500 (`/v2/_catalog`, client cert in `.certs/`) |
| CI runs | github.com/verginjose/Personal-Finance-Assistant/actions |

Add the local hostname once:

```bash
echo "127.0.0.1 finance.local" | sudo tee -a /etc/hosts
```

The tunnel deployment (`cloudflared`) uses the remote config from the Cloudflare
dashboard, which currently routes `verginjose.cloud → http://frontend:80`.

## Operator UIs

Grafana and Argo CD are also published under the same domain, each on its own
hostname because both assume they own the root path (Argo CD needs `--rootpath`
otherwise and breaks its gRPC streams behind a path prefix):

| Host | Backend | Defined in |
|---|---|---|
| `grafana.verginjose.cloud` | `pfa/grafana:3000` | `k8s/edge/ui-access.yaml` (applied by `apply.sh`) |
| `argocd.verginjose.cloud` | `argocd/argocd-server:80` | `argocd/ingress.yaml` (applied by `expose.sh`) |

Expose Argo CD:

```bash
./argocd/expose.sh
```

Then, **in this order**, in the Cloudflare dashboard:

1. **Zero Trust → Access → Applications** — add both hostnames to one
   self-hosted app with an email/SSO policy. Nothing else authenticates these
   UIs; the policy *is* the login.
2. **Networks → Tunnels → your tunnel → Public hostnames** — point both
   hostnames at `http://traefik.kube-system.svc.cluster.local:80`.

Reversing it: delete the two Ingress objects and the tunnel hostnames, and
`kubectl -n argocd patch cm argocd-cmd-params-cm --type merge -p '{"data":{"server.insecure":null}}'`.

Argo CD itself keeps its own login (the `admin` password from
`argocd-initial-admin-secret`) behind the Access policy — that is intentional
belt-and-braces, not a misconfiguration. The `argocd` CLI still needs the
port-forward, since Access blocks non-browser clients.

## Deploy / update

**Normal path — push code, nothing else:**

```bash
git push            # CI builds changed services → pushes to registry → commits tag
                    # → Argo CD (poll ≤3 min) applies k8s/apps on master
```

The runner builds only the service directories whose files changed. The OCR
image (~10 GB) is only rebuilt when `ocr-service/**` changes.

| Piece | Namespace | What it does |
|---|---|---|
| `ci-runner` | pfa | Self-hosted GitHub Actions agent |
| `buildkitd` | pfa | Rootless BuildKit, 40 Gi cache PVC |
| `registry` | pfa | `registry:2`, NodePort 30500, 50 Gi PVC |
| `argocd-*` | argocd | Watches `k8s/apps` on `master`, auto-syncs |

Trigger a build for one service (or all) without changing code:

```bash
TOKEN=$(sed -n 's/^GITHUB_PAT=//p' .env)
curl -s -X POST -H "Authorization: Bearer $TOKEN" \
  -H 'Accept: application/vnd.github+json' \
  https://api.github.com/repos/verginjose/Personal-Finance-Assistant/actions/workflows/build.yml/dispatches \
  -d '{"ref":"master","inputs":{"service":"all"}}'
```

`service` is one of `api-gateway`, `command-service`, `query-service`,
`auth-service`, `frontend`, `ocr-service`, or `all`.

**Manual fallback (no CI) — offline rebuild of one service:**

```bash
docker build -t finance/query-service:latest query-service
docker save finance/query-service:latest -o /tmp/q.tar
sudo k3s ctr images import /tmp/q.tar && rm /tmp/q.tar
kubectl -n pfa rollout restart deploy/query-service
kubectl -n pfa rollout status  deploy/query-service
```

Note Argo CD's `selfHeal` will revert a manual image change on the next sync;
commit the tag in `k8s/apps/` if the change should stick.

**Infrastructure** (Postgres, RabbitMQ, ClickHouse, observability) is *not*
managed by Argo — it still comes from:

```bash
./k8s/apply.sh --with-cloudflared
./k8s/pipeline.sh                 # legacy full manual pipeline (offline fallback)
```

Artifacts from every `pipeline.sh` run land in `.pipeline/<run-id>/`
(`preflight.txt`, `rendered/`, `verify.txt`, `pipeline.log`).

## Health

```bash
./k8s/start.sh             # start, wait, forward the UIs, print URLs (passwords: ./k8s/start.sh --secrets)
./k8s/stop.sh              # stop k3s cleanly (deletes nothing)
# full shutdown/restart verification (baseline → stop → start → compare data):
#   see START-STOP.md
# one-shot report: cluster, workloads, registry, buildkit, runner, Argo, CI runs
./k8s/ci/debug.sh          # non-zero exit if anything is unhealthy

kubectl -n pfa get pods -o wide
kubectl -n pfa get pvc
kubectl get node -o jsonpath='{.items[0].status.allocatable.nvidia\.com/gpu}{"\n"}'
curl -s -H 'Host: finance.local' http://127.0.0.1/api/auth/health
curl -s -o /dev/null -w '%{http_code}\n' https://verginjose.cloud/
```

## Debug

```bash
# events, newest first
kubectl -n pfa get events --sort-by=.lastTimestamp | tail -30

# why is a pod stuck?
kubectl -n pfa describe pod <pod>
kubectl -n pfa logs <pod> --previous --tail=100

# follow logs
kubectl -n pfa logs -f deploy/query-service
kubectl -n pfa logs -f deploy/ocr-service | grep -v '%|'

# run a shell in a pod
kubectl -n pfa exec -it deploy/api-gateway -- sh
kubectl -n pfa exec -it postgres-primary-0 -- psql -U "$(sed -n 's/^DB_USER=//p' .env)" -d "$(sed -n 's/^DB_NAME=//p' .env)"

# resource use
kubectl -n pfa top pods
kubectl top node

# restart / rollback
kubectl -n pfa rollout restart deploy/query-service
kubectl -n pfa rollout undo deploy/query-service
```

## Debug: CI and Argo CD

```bash
# app health, one line each
kubectl -n pfa exec deploy/api-gateway -- wget -qO- localhost:8080/actuator/health
kubectl -n pfa exec deploy/auth-service -- wget -qO- localhost:8082/actuator/health

# is the runner online?  (want: "Listening for Jobs")
kubectl -n pfa logs deploy/ci-runner --tail=40
kubectl -n pfa get pods -l app=ci-runner

# is BuildKit able to build?
kubectl -n pfa exec deploy/buildkitd -- buildctl --addr tcp://127.0.0.1:1234 debug workers

# registry reachable and populated?
curl --cacert .certs/ca.crt --cert .certs/client.crt --key .certs/client.key -fsS https://127.0.0.1:30500/v2/ && echo
curl --cacert .certs/ca.crt --cert .certs/client.crt --key .certs/client.key -fsS https://127.0.0.1:30500/v2/_catalog | jq .
kubectl -n pfa exec deploy/registry -- du -sh /var/lib/registry

# what does Argo think?
kubectl -n argocd get applications
kubectl -n argocd get application pfa-apps -o yaml | \
  yq '.status.sync, .status.health, .status.operationState.message' 2>/dev/null || \
  kubectl -n argocd get application pfa-apps -o jsonpath='{.status.sync.status} {.status.health.status}{"\n"}'

# force a sync (after committing a manifest change)
kubectl -n argocd patch application pfa-apps --type merge \
  -p '{"operation":{"initiatedBy":{"username":"manual"},"sync":{"revision":"master"}}}'

# why did a build fail?  (Actions → run → job → "Build and push")
#   or from the CLI:
TOKEN=$(sed -n 's/^GITHUB_PAT=//p' .env)
curl -s -H "Authorization: Bearer $TOKEN" \
  "https://api.github.com/repos/verginjose/Personal-Finance-Assistant/actions/runs?per_page=5" \
  | jq -r '.workflow_runs[] | "\(.id) \(.status)/\(.conclusion) \(.head_branch)"'

# image on a pod is not what you expect?
kubectl -n pfa get deploy -o custom-columns='NAME:.metadata.name,IMAGE:.spec.template.spec.containers[0].image'
```

Common CI causes are in the failure table below. If the cluster was just
restarted and pods are `ImagePullBackOff` on `127.0.0.1:30500/...`, the
registry mTLS config (or the certificates it names) is missing, or k3s has not
restarted since it was written (`k8s/ci/setup-registry.sh`).

## Data queries

```bash
DB_USER=$(sed -n 's/^DB_USER=//p' .env); DB_NAME=$(sed -n 's/^DB_NAME=//p' .env)
REDIS_PW=$(sed -n 's/^REDIS_PASSWORD=//p' .env); CH_PW=$(sed -n 's/^CLICKHOUSE_PASSWORD=//p' .env)

# Postgres primary
kubectl -n pfa exec postgres-primary-0 -- \
  psql -U "$DB_USER" -d "$DB_NAME" -c '\dt *.*' | head -40
kubectl -n pfa exec postgres-primary-0 -- \
  psql -U "$DB_USER" -d "$DB_NAME" -c 'select count(*) from finance.transactions;'

# replication health (expect state=streaming)
kubectl -n pfa exec postgres-primary-0 -- \
  psql -U "$DB_USER" -d "$DB_NAME" -c 'select client_addr, state, sync_state from pg_stat_replication;'

# read replica (should match the primary)
kubectl -n pfa exec postgres-replica-0 -- \
  psql -U "$DB_USER" -d "$DB_NAME" -c 'select count(*) from finance.transactions;'

# Redis
kubectl -n pfa exec redis-0 -- redis-cli -a "$REDIS_PW" --no-auth-warning info keyspace
kubectl -n pfa exec redis-0 -- redis-cli -a "$REDIS_PW" --no-auth-warning info replication

# RabbitMQ queues (expect ocr-jobs, consumers=1; ocr-jobs-dead should be 0)
kubectl -n pfa exec rabbitmq-0 -- rabbitmqctl list_queues name messages consumers

# OCR jobs whose result command-service could not accept are parked here
# instead of being acked away. Inspect them (ack_requeue_true leaves them in
# the queue); replay by republishing the `payload` body to exchange
# finance-events with routing key ocr.job.
kubectl -n pfa exec rabbitmq-0 -- rabbitmqadmin --username guest --password guest \
  get queue=ocr-jobs-dead count=5 ackmode=ack_requeue_true

# ClickHouse logs
kubectl -n pfa exec clickhouse-0 -- clickhouse-client --password "$CH_PW" \
  -q 'select service, level, count() from default.logs group by service, level order by count() desc limit 20'
kubectl -n pfa exec clickhouse-0 -- clickhouse-client --password "$CH_PW" \
  -q 'select timestamp, service, message from default.logs order by timestamp desc limit 20'
# The image's self-log tables (text_log/trace_log/metric_log) are disabled by
# the clickhouse-tuning ConfigMap; read server errors from the pod instead:
kubectl -n pfa logs clickhouse-0 | grep -iE 'error|exception' | tail -20

# MinIO objects
kubectl -n pfa exec minio-0 -- sh -c 'ls -la /data/receipts | head'

# Prometheus scrape health
kubectl -n pfa port-forward svc/prometheus 9090:9090 &
curl -s localhost:9090/api/v1/targets | python3 -m json.tool | grep -E 'job|health'

# Grafana
kubectl -n pfa port-forward svc/grafana 3000:3000 &
# user: admin / password: GRAFANA_ADMIN_PASSWORD in .env
```

## Grafana — dashboards and pod metrics

```bash
kubectl -n pfa port-forward svc/grafana 3000:3000 &
# http://localhost:3000 — user admin, password GRAFANA_ADMIN_PASSWORD in .env
```

If a rotated password is rejected (401), the sealed Secret only applies on
Grafana's first init. Reset the existing account:

```bash
kubectl -n pfa exec deploy/grafana -- \
  grafana cli admin reset-admin-password '<new-password>'
```

| Dashboard | What it answers |
|---|---|
| **Finance Assistant — Production Overview** | service health, traffic, 5xx and gateway/application latency |
| **Logs — Investigation** | searchable ClickHouse logs with service/level filters, matched/error/warn counts and volume over time |
| **Data — Overview** | eight summary cards for PostgreSQL and Redis, with links to their dedicated details |
| **Pods — App, CI & Infrastructure** | CPU, memory and restarts across `pfa` and `pfa-system`; Workload group and Pod filters apply together to all panels |
| **Redis — Health & Diagnostics** | keys, throughput, memory, clients, keyspace, replication, pod resources and logs; expandable prefix counts and runbook |
| **Postgres — Health & Diagnostics** | database capacity, replica lag, table sizes, outbox backlog, sessions, indexes, pod resources and logs; expandable settings and runbook |

The Finance Assistant overview includes separate request and 5xx panels for
receipt, profile, bill and storage routes. Those routes now run through
`command-service`; Prometheus scrapes Command once, while Traefik preserves the
`storage@file` route label for route-level visibility.

Pods navigation uses dashboard UID `pfa-pods`. Workload group applies directly
to panel queries even when Pod is All; choosing a specific Pod further narrows
the group. Data overview contains only summary cards. PostgreSQL and Redis
details live on their respective dashboards instead of nested diagnostic rows
inside Data overview.

Validate dashboard links, layout and filter contracts with:

```bash
python3 -m unittest discover -s observability/grafana/tests -v
```

Dashboards are files in `observability/grafana/dashboards/`. The committed
`k8s/config/infra/grafana-dashboards.yaml` ConfigMap is generated from them and
is managed by Argo CD (`pfa-infra`), so the normal path is:

```bash
kubectl create configmap grafana-dashboards -n pfa \
  --from-file=observability/grafana/dashboards --dry-run=client -o yaml \
  > k8s/config/infra/grafana-dashboards.yaml
# commit + push; Argo syncs the ConfigMap, Reloader restarts Grafana
```

For a fast local iteration without waiting for Argo, apply the ConfigMap
directly with `./k8s/apply-observability.sh dashboards`.

> Note: anything you change *inside* the Grafana UI is lost on the next
> rollout for provisioned dashboards. Change the JSON file instead.

### Clean production reset

`scripts/reset-production-data.py` inventories the dedicated PFA stores by
default. It does not erase anything without both explicit execution flags:

```bash
python3 scripts/reset-production-data.py
python3 scripts/reset-production-data.py --execute --acknowledge-delete-all-pfa-data
```

This erases all application accounts, ledger/group/planning data, receipt and
profile objects (including object versions), Redis sessions/cache, pending and
dead-letter OCR jobs, and historical ClickHouse/Prometheus data. It retains
schemas, sequence definitions, credentials, buckets/policies, dashboards,
volumes, model files, container images and the PostgreSQL read replica.
Identity sequences restart at their initial values. Existing log files are
excluded using the runtime `pfa-system/pfa-log-reset-checkpoint` ConfigMap so
Vector cannot replay them into the empty log database after restarting.

The reset holds Argo reconciliation and pauses application writers, consumers,
public ingress, monitoring and log collection before deleting data. It verifies
empty application stores and replica rows, then restores recorded replicas and
previous Argo annotations. Counts, rather than row contents or credentials,
are saved to `/tmp/pfa-production-reset-report.json`. If anything fails it
leaves services paused; inspect the report and retained state before using
`--restore-state`. Do not use this command while a test or build is running.

### Realistic load tests and OCR availability

The manual workflow runs on the existing PFA runner and serializes with builds.
It permits 5–50 virtual sessions and caps traffic at **one request/second
globally**. Only three browser journeys are active at once, with 4–12 second
think times, mostly reads, a few personal expenses and a small household split.
It has no refresh races, large fan-out or automatic transport retries. Any
unexpected HTTP response, including a 5xx, stops the scenario.

Bills are **0–2 total for the entire workflow**, rather than per user. They are
uploaded sequentially, at least 60 seconds apart, with no second upload until
the previous parse finishes. No ledger transaction is created from parsed
receipts. Ordinary scenario writes and synthetic accounts persist.

OCR normally runs with **one replica**, managed by Argo CD. A bill upload
publishes a RabbitMQ job; it does not start a scaled-to-zero Deployment.
The worker unloads its model process after five idle minutes and reloads it
on the next bill while keeping its RabbitMQ consumer available. Argo no longer
ignores the OCR replica count, so self-heal restores the declared one replica.
Maintenance commands that explicitly stop the project or reset data still
pause workloads for the duration of those operations.

The in-cluster laptop-health service, its host mounts and its OCR scaling RBAC
have been removed. The manual workflow does not wait for hardware telemetry or
arm a watchdog, and it does not change the OCR replica count. Builds retain one
BuildKit task at a time and their configured CPU and memory limits.

Unfinished OCR messages requeue; the broker accepts at most three waiting jobs
plus one in flight. Full queues reject publishers instead of discarding older
receipts. Dead letters are also bounded. The storage backpressure and scanner
inbox recovery changes require their corresponding application image rollout;
check the deployed image before relying on those behaviors.

For an optional host-side guarded run, use local sensors explicitly:

```bash
python3 requests/laptop_guard.py run --local-sensors --report /tmp/guard.json -- \
  python3 requests/run_realistic_test.py --users 5 --duration 120 --bills-total 0 --out /tmp/realistic.json
```

This optional local supervisor stops its generator only; it does not control
cluster OCR replicas.

### Data layer datasources

The **Data — Overview**, **Postgres** and **Redis** dashboards need two datasources that the
Argo-managed Grafana Deployment provides but that are not stored in git:

- **Postgres** (`postgres-ds`) — built-in datasource pointing at
  `postgres-primary:5432`. It must be the primary: statistics are not
  replicated, so row counts and scan figures on the replica are all zero.
  Explore can read, insert, update and delete rows in auth, finance, groups
  and activity. The role setup also grants access to future tables and
  sequences created by the provisioning role in these schemas.
  For existing databases, rerun `python3 scripts/configure-postgres-roles.py`
  and reconnect pooled sessions to pick up the new transaction default.
- **Redis** (`redis-ds`) — the `redis-datasource` plugin, installed through
  `GF_INSTALL_PLUGINS` and pointed at `redis:6379`. In Explore, use CLI mode
  for `SET`, `GET` and `DEL`. The datasource shares the application credential.
- **Prometheus and VictoriaLogs** support queries through Explore. Metrics
  and logs enter through the existing scrape and Vector pipelines.

Restrict datasource query permissions to trusted administrators. Queries
can reveal password hashes, change account roles and delete application
data. Disable automatic refresh before running writes.

Credentials are not in the provisioning files. The Grafana Deployment reads
`postgres-grafana-secrets` and `redis-secrets` into `POSTGRES_DS_*` / `REDIS_PASSWORD`
environment variables, and the YAML references them with `$__env{...}`.
Render and apply the ConfigMap with:

```bash
./k8s/apply-observability.sh datasources
```

The per-prefix Redis counters use `KEYS <prefix>*`, which is O(N) and blocks
the server. They are in the collapsed **Key counts by prefix (on demand)** row
on the Redis dashboard and run only when it is expanded. Use `SCAN` before
pointing the same panel at a much larger dataset.

### Log format

Every service emits one-line JSON to stdout unconditionally (the Rust services
via `tracing`, the Python OCR worker via its stdout handler). That is what lets
Vector fill the `service`, `level`, `logger`, `thread` and `pod` columns in
ClickHouse. For a human-readable local run, set `RUST_LOG` and pipe through
`jq`.

Vector drops health-probe noise (`kube-probe`, `GET /health`, `GET /v2/`),
the registry's duplicate `response completed` line, and the command-service
cache-evict request line before anything reaches ClickHouse. If a real line
goes missing, check `k8s/infrastructure/vector.yaml` → `filter_noise`.

### Where pod metrics come from

Prometheus scrapes two things: each app's `/actuator/prometheus`, and the
kubelet's cAdvisor endpoint (`/metrics/cadvisor`). The second is the source of
every `container_*` metric. The scrape config is
`observability/prometheus/prometheus.yml` (rendered into the
`prometheus-config` ConfigMap by `./k8s/apply.sh`). If the *Pods* dashboard is
empty:

```bash
# 1. is the kubelet scrape target up?
kubectl -n pfa port-forward svc/prometheus 9090:9090 &
curl -s localhost:9090/api/v1/targets \
  | jq -r '.data.activeTargets[] | "\(.labels.job) \(.health) \(.lastError)"'
#    expect: kubelet-cadvisor up
# 2. do any container series exist?
curl -s 'localhost:9090/api/v1/query?query=count(container_memory_working_set_bytes)' | jq '.data.result'
# 3. did Prometheus pick up the config? (config maps are not auto-reloaded)
kubectl -n pfa rollout restart deploy/prometheus
```

The scrape needs RBAC (`ClusterRole pfa-prometheus`: `nodes/metrics`,
`nodes/proxy`) and the `prometheus` ServiceAccount — both live in
`k8s/infrastructure/prometheus.yaml`. Without them the target shows
`403 Forbidden` and there are no pod metrics at all.

### Useful queries (Prometheus or any dashboard panel)

```promql
# memory per pod in pfa
sum by (pod) (container_memory_working_set_bytes{namespace="pfa",container!="",container!="POD"})

# CPU cores per pod (compare with the pod's limit)
sum by (pod) (rate(container_cpu_usage_seconds_total{namespace="pfa",container!="",container!="POD"}[5m]))

# containers restarted in the last hour
sum by (pod) (changes(container_start_time_seconds{namespace="pfa",container!=""}[1h]))

# network per pod
sum by (pod) (rate(container_network_receive_bytes_total{namespace="pfa"}[5m]))

# request rate and error ratio for the gateway
sum(rate(http_server_requests_seconds_count{job="api-gateway"}[5m]))
sum(rate(http_server_requests_seconds_count{job="api-gateway",status=~"5.."}[5m]))
```

Rule of thumb: `container_memory_working_set_bytes` vs the pod's `limits.memory`
in `k8s/apps/*.yaml` is what decides an `OOMKilled`. `kubectl -n pfa top pod`
gives the same numbers as a point-in-time snapshot.

## OCR / GPU

```bash
# is the job reaching the service?
kubectl -n pfa logs deploy/ocr-service --tail=50 | grep -E 'OCR job|Bill parsing'

# GPU visible inside the pod
kubectl -n pfa exec deploy/ocr-service -- nvidia-smi
kubectl -n pfa exec deploy/ocr-service -- nvidia-smi --query-gpu=memory.used,utilization.gpu --format=csv

# trigger a job (upload a bill; returns 202 and publishes to RabbitMQ)
TOKEN=$(curl -s -H 'Host: finance.local' -X POST http://127.0.0.1/api/auth/login \
  -H 'Content-Type: application/json' -d '{"email":"you@example.com","password":"..."}' \
  | python3 -c 'import sys,json;print(json.load(sys.stdin)["token"])')
curl -s -H 'Host: finance.local' -H "Authorization: Bearer $TOKEN" \
  -F 'file=@requests/sample-documents/busTicket.jpg' \
  http://127.0.0.1/api/bill/process/<userId>

# device plugin
kubectl -n kube-system logs ds/nvidia-device-plugin-daemonset --tail=20
```

## Cloudflare tunnel

```bash
kubectl -n pfa logs deploy/cloudflared --tail=30
kubectl -n pfa rollout restart deploy/cloudflared
# the tunnel's ingress rules come from the Cloudflare dashboard (remote config)
```

Changing a secret (`CLOUDFLARE_TUNNEL_TOKEN`, DB password, …): edit `.env`, then

```bash
./k8s/seal-secrets.sh cloudflared-secrets --apply   # or '--apply' for all
kubectl -n pfa rollout restart deploy/cloudflared    # Reloader also does this
```

Each workload reads its own Secret (`cloudflared-secrets`, `postgres-secrets`,
`redis-secrets`, `clickhouse-secrets`, `minio-secrets`, `grafana-secrets`,
`pfa-ci-secrets`, and `<service>-secrets` per app), so restart only the pods
whose credentials actually changed — or run `k8s/sync-env.sh`, which discovers
consumers at runtime.

## Common failures

| Symptom | Cause | Fix |
|---|---|---|
| `502 Bad Gateway` from ingress | firewalld drops pod-to-pod traffic | trust `10.42.0.0/16` + `10.43.0.0/16` (see README) |
| pod `Pending`, OCR never starts | no `nvidia.com/gpu` allocatable | check device plugin; `./k8s/apply.sh --skip-ocr` |
| `too many open files` in pods | inotify limit | `sysctl fs.inotify.max_user_instances=8192` (persisted in `/etc/sysctl.d/99-k3s-inotify.conf`) |
| k3s won't start after install | SELinux label `user_tmp_t` | `sudo restorecon -v /usr/local/bin/k3s` |
| `column users.password does not exist` | Hibernate created `auth.users` first | `db-init/007_create_auth_users.sql` |
| OCR parse fails with no reliable amount | unreadable receipt total | review the receipt or upload a clearer image; use structured CSV for statement batches |
| image not found / `ErrImagePull` (legacy `finance/<svc>:latest`) | image not imported into containerd | `docker save … -o /tmp/i.tar && sudo k3s ctr images import /tmp/i.tar` |
| `ImagePullBackOff` on `127.0.0.1:30500/...` | containerd lacks the registry mTLS config | `sudo ./k8s/ci/setup-registry.sh`, confirm with `curl --cacert .certs/ca.crt --cert .certs/client.crt --key .certs/client.key https://127.0.0.1:30500/v2/` |
| runner shows Offline in GitHub | PAT expired or lacks Administration write | new PAT → `.env` → `./k8s/ci/apply.sh` |
| build fails with "Push rejected / non-fast-forward" | branch moved during the build | fixed by rebase-retry; if seen again, check for overlapping runs |
| build fails with `Resource not accessible by personal access token` | PAT lacks Actions write (only affects dispatching) | add **Actions: Read and write** to the token |
| Argo application `OutOfSync` / `Unknown` | repo credential or branch wrong | `kubectl -n argocd logs deploy/argocd-repo-server`; check `targetRevision` |
| Argo reverts a manual image change | `selfHeal: true` | change the image in `k8s/apps/<svc>.yaml` and let CI/Argo apply it |
| pod stuck `ContainerCreating` after k3s restart | containerd still starting | wait ~30 s; `kubectl -n pfa get events` |
| buildkitd crash-loops with permission errors | SELinux or PVC ownership | `kubectl -n pfa logs deploy/buildkitd`; the `fix-perms` initContainer should chown 1000 |

## Reset

```bash
# CI + Argo only: drops argocd, the runner secret, registries.yaml
./k8s/cleanup.sh --ci

# app namespace + all local-path volume data (registry, buildkit cache, DBs)
./k8s/cleanup.sh --app

# everything, including the k3s install
./k8s/cleanup.sh --all --yes

# ad hoc, without the script
kubectl delete namespace pfa
kubectl delete namespace argocd
sudo rm -f /etc/rancher/k3s/registries.yaml
sudo /usr/local/bin/k3s-uninstall.sh
```

`--ci` leaves the in-cluster images in the registry volume; `--app` is what
actually deletes them (the PVC lives in namespace pfa).


### PostgreSQL service identities and TLS

PostgreSQL primary and replica use the pinned official PostgreSQL 15.20 Alpine
3.24 image. The unused pgvector extension and its seed table are removed.
Application connections and replication verify the server hostname against the
private PostgreSQL CA. Plaintext connections and remote administrator logins
are rejected; operator access remains available through the primary pod's
local Unix socket as `pfa_admin`. The pods give UID 999 the local name
`pfa_operator` so peer authentication can resolve it on Alpine. The generated
passwd file lives in an `emptyDir`; the database volume does not change.

#### Removing pgvector from an existing database

The application never queries pgvector or `finance.financial_rules`. Before
switching an existing PVC to the official PostgreSQL image, run
`db-init/005_remove_unused_pgvector.sql` against the primary while the current
pgvector image is still running. The init directory only runs automatically
for an empty data directory; replication will carry the DDL to the standby.
This cleanup was completed before changing the image. The SQL remains in
`db-init` so a fresh database doesn't recreate the extension.

#### PostgreSQL Trixie to Alpine image update

The Alpine candidate keeps PostgreSQL 15 and uses the existing pod security
context UID/GID 999, preserving the volume owner. Its OS libc changes from glibc
to musl, which may change collation behavior. The PostgreSQL major version is
unchanged, but the libc change can affect collation-dependent indexes. This
candidate was checked with disposable local data, including primary startup and
replica `pg_basebackup`; no live PVC was migrated. Reinitialize disposable
development data when adopting the candidate. Before reusing an existing
production PVC, validate collation versions and rebuild affected indexes during
a maintenance window.

1. Take and verify a restorable database backup, then schedule a write outage.
2. Compare `pg_database.datcollversion` with
   `pg_database_collation_actual_version(oid)` for each database and collation.
   Do not proceed if the checks fail.
3. Rebuild indexes that depend on the changed libc collation (use
   `REINDEX DATABASE` for each affected database during the outage), then run
   `ALTER DATABASE <name> REFRESH COLLATION VERSION` for each database with a
   mismatch. Confirm there are no remaining mismatches.
4. Change the primary and replica to the same image. Confirm primary readiness,
   replica WAL replay, replication lag, and read-only query behavior.
5. Resume writes only after primary and replica checks pass. If checks fail,
   keep writes stopped and restore using the tested rollback procedure; do not
   attach the newer primary's data directory to an older PostgreSQL image.

The local Trivy 0.76.2 scan reduced findings from 581 to 101 package/CVE
instances (critical 2 to 1, high 154 to 38). One critical Go standard-library
finding remains in the bundled `gosu`. Refresh the GitHub scan before treating
the image as remediated.

The local ignored `.env` holds separate `AUTH_DB_USER`/`AUTH_DB_PASSWORD`,
`COMMAND_DB_USER`/`COMMAND_DB_PASSWORD`, `QUERY_DB_USER`/`QUERY_DB_PASSWORD`,
`GRAFANA_DB_USER`/`GRAFANA_DB_PASSWORD` and
`REPLICATION_DB_USER`/`REPLICATION_DB_PASSWORD` values. The sealer maps these
into workload-specific Secrets; it never falls back to the administrator for
application accounts. `DB_USER`/`DB_PASSWORD` are for the primary administrator
only. Keep private CA material under the ignored `.certs/postgres/` directory.

After initializing a database or rotating a scoped database credential, run:

```bash
python3 scripts/configure-postgres-roles.py --kubeconfig "$HOME/.kube/k3s.yaml"
```

The bootstrap apply script runs this after the primary is available, before
waiting for the replica. It grants only each service's required privileges and
updates the replica's persisted connection information with the dedicated
replication account and certificate verification. Query and Grafana are
read-only; command/query/Grafana cannot read stored password hashes.
Grafana provisioning contains only Secret-backed environment references.


### Registry maintenance permissions

The cleanup account cannot patch Argo Applications or the CI runner template.
Admission policies permit only the runner activity check, the fixed registry
GC commands and removal of finance tag links. Database pod execution, changed
images/commands/probes, added secret mounts and service-account changes are
denied. Only the registry read-only environment value may change; Argo ignores
that value during maintenance while continuing to reconcile all other fields.
The cleanup job runs without root or Linux capabilities.

Verify these boundaries without changing Deployments or application data:

```bash
python3 scripts/verify-registry-gc-boundaries.py --kubeconfig "$HOME/.kube/k3s.yaml"
```

PostgreSQL certificates are issued for one year. Keep the private CA and server
material in the ignored `.certs/postgres/` directory with a private backup. Renew
before the final 30 days using `python3 scripts/provision-postgres-tls.py --renew`;
commit its SealedSecret and public CA output, merge, then verify primary and
replica rollouts and `pg_stat_ssl`. Ordinary renewal retains the CA, so client
trust does not change. A CA replacement requires a separate staged trust rollout.

External runtime images are digest-pinned. When updating a version, resolve its
vendor digest and review the scheduled security scan. Service builds publish
BuildKit digest metadata as run artifacts; promotion retains the source tag and
adds its immutable digest. Registry retention also preserves every deployed tag,
including `tag@digest` references, before collecting old builds.

To enable host controls on the verified single-server SQLite k3s installation,
run `sudo python3 scripts/harden-k3s-host.py` for a check, then run it with
`--apply`. The helper follows the current k3s enable/rotate/restart procedure,
backs up the stopped control-plane datastore and keys under root-only
`/var/backups/pfa-k3s-security-*`, and verifies all Secret values are unchanged.
It appends a managed configuration drop-in, enables Secretbox encryption and
rewrites existing Secrets, records metadata-only audit events with bounded
rotation, and enables kubelet default seccomp. Preserve the backup and final
encryption keys together. Do not restore an old database into a running server.
Use the k3s recovery procedure with the corresponding datastore/config/keys.

Certificate renewal refuses missing original CA/server material and mismatched
certificate/key pairs. Restore the private backup before renewal if those files
are missing; renewal must retain the existing client trust anchor.

The security inventory workflow reports package findings to GitHub code scanning
and publishes a dependency SBOM. Its successful completion means the inventory
ran, not that every package is free of vulnerabilities. Review applicability and
upgrade paths before closing findings. The initial cluster configuration fixes
and the remaining package/frontend findings are recorded in
`docs/cluster-security-remediation-2026-11-28.json`.

If registry maintenance is interrupted after switching to read-only mode, restore
writes with `kubectl -n pfa set env deploy/registry
REGISTRY_STORAGE_MAINTENANCE_READONLY='{enabled: false}'` (one command), then wait
for the Deployment rollout. Only this value is ignored by GitOps; auto-prune and
self-healing remain enabled for all seven PFA applications.

Argo project allowlists also filter the resource tree. Workload projects must
permit core `Pod` and `apps/ReplicaSet` to show Deployment children in the UI.
Keep these explicit kinds alongside the workload controllers; restricting the
list to only Git-managed parent resources hides running pods. Validate the
Application `resource-tree` API and its pod groups after project-policy changes.
