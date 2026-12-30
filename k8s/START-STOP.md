> **Historical reference.** For current deployments see [local K3s](../scripts/README.md#local-k3s) or [OCI A1](../scripts/README.md#release).

# Start, stop, and prove nothing was lost

Everything on this cluster — databases, receipts, images, build cache, the
registry, Argo CD's state — lives on PVCs under
`/var/lib/rancher/k3s/storage`. Stopping k3s (or shutting the laptop down)
removes the **processes**, never the **data**. This document is the procedure to
verify that for yourself, and the routine to use before closing the laptop.

```bash
export KUBECONFIG="$HOME/.kube/k3s.yaml"
cd ~/IdeaProjects/Personal-Finance-Assistant
```

## TL;DR

```bash
./start.sh                  # start k3s if needed, then restore Finance and start UI forwards
./stop.sh --yes             # stop Finance and retain its data volumes
./stop.sh --yes --all       # also stop k3s and its shared controllers
```

`./k8s/cleanup.sh` is the **destructive** script. It is not part of this
procedure.

## 1. Record a baseline before you stop

```bash
DB_USER=$(sed -n 's/^DB_USER=//p' .env); DB_NAME=$(sed -n 's/^DB_NAME=//p' .env)

kubectl -n pfa exec postgres-primary-0 -- \
  psql -U "$DB_USER" -d "$DB_NAME" -c 'select count(*) as transactions from finance.transaction_entries;'

kubectl -n pfa get pvc --no-headers | wc -l     # expect 11
kubectl -n pfa get pods --no-headers | wc -l    # expect 22
```

## PostgreSQL backups and restore checks

Run `bash k8s/host/install-backup.sh` as the laptop user with the metrics
helper installed, a working K3s context and rootless Podman. Installation
takes a dump and checks it immediately. The first restore downloads the
pinned PostgreSQL 15 image. The user timers run at local midnight and noon
for backups and Sunday 12:30 for restore tests. Missed timer events run when
the user manager starts again.

- `./start.sh` checks the newest completed dump after waiting for workloads.
  It backs up if the latest noon or midnight slot was missed. A failed
  startup dump prints a warning and leaves the application running.
- `./stop.sh` and `./stop.sh --all` take a fresh dump before pausing Argo
  and removing PostgreSQL. A failed dump aborts teardown. Fix the reported
  error and retry. Direct OS shutdown, power loss and manual systemctl
  commands bypass these script hooks.
- Dumps are private plain SQL files in `~/pfa-backups`. Keep separate
  off-device copies and monitor free space. Nothing deletes old dumps.

The weekly check streams the latest dump into a disposable container with
no network or host data mounts. It checks the transfer hash, creates the
roles needed by grants, restores with SQL errors fatal and queries three
core tables. The 1 GiB tmpfs must fit both the SQL file and restored data.
Increase it as the database grows. This verifies a logical restore and does
not recover role passwords, object storage or the entire cluster.

```bash
systemctl --user list-timers 'varavu-*'
systemctl --user start varavu-backup.service
systemctl --user start varavu-restore-check.service
journalctl --user -u varavu-backup.service -u varavu-restore-check.service -n 30
```

## 2. Verify the scripts (no side effects)

```bash
bash -n k8s/start.sh && bash -n k8s/stop.sh && echo "syntax ok"
./k8s/stop.sh --help
./k8s/start.sh --help
```

## 3. Stop

```bash
./stop.sh                # prompts before stopping Finance
./stop.sh --yes          # skip the confirmation prompt
./stop.sh --yes --all    # stop k3s too and ask for sudo if needed
```

Useful variants:

```bash
./k8s/stop.sh --cancel-runs   # cancel running/queued GitHub Actions builds first
./k8s/stop.sh --gc            # prune old registry tags before stopping
```

The standard stop removes Finance workloads and saves their configuration in
the cluster for the next start. To confirm that a stop with `--all` also
stopped k3s:

```bash
systemctl is-active k3s                                # expect: inactive
pgrep -af 'rancher/k3s.*containerd-shim' | wc -l       # expect: 0
kubectl get nodes           # expect: connection refused — correct, the cluster is down
```

`systemctl is-active` alone is **not** enough: the k3s unit uses
`KillMode=process`, so its containerd shims can survive as orphans with every
container still running. `stop.sh --all` uses `sudo /usr/local/bin/k3s-killall.sh` when available
and checks for remaining shims. If you stopped
k3s by hand and see a non-zero count, run that script before `./k8s/start.sh`,
or the old containers will still hold their pod IPs and host ports.

## 4. Start again

```bash
./k8s/start.sh
```

Expected output, in order:

1. `ok k3s is already running` (or it starts it)
2. `ok node Ready (jose-fedora)`
3. `ok N workloads Ready` — a cold start takes 1–3 minutes
4. `ok pfa-apps: Synced Healthy`
5. one `ok … port-forward` line per UI (frontend, Grafana, Prometheus, MinIO,
   RabbitMQ, Argo CD)
6. the access table and the credentials table (passwords hidden; run
   `./k8s/start.sh --secrets` for just the credentials)

If it reports workloads that are not ready, run `./k8s/ci/debug.sh` for the full
picture. Add `--no-port-forward` if you do not want the forwards.

## 5. Prove the data survived

```bash
# must match the number recorded in step 1
kubectl -n pfa exec postgres-primary-0 -- \
  psql -U "$DB_USER" -d "$DB_NAME" -c 'select count(*) as transactions from finance.transaction_entries;'

# other stores
kubectl -n pfa exec minio-0 -- ls /data/receipts | head
kubectl -n pfa exec redis-0 -- redis-cli -a "$(sed -n 's/^REDIS_PASSWORD=//p' .env)" \
  --no-auth-warning dbsize

# the app itself
curl -s https://verginjose.cloud/ -o /dev/null -w '%{http_code}\n'   # expect 200
```

If the transaction count differs, stop and investigate before doing anything
else. (A `select count(*)` changing because the app wrote rows is normal; a
count that drops to 0 or the table missing is not.)

## What is preserved, and where

| Data | Location |
|---|---|
| Postgres / Redis / RabbitMQ / MinIO / ClickHouse | `/var/lib/rancher/k3s/storage/pvc-*_pfa_data-*` |
| Registry images | `/var/lib/rancher/k3s/storage/pvc-*_pfa_registry-data` |
| BuildKit layer cache | `/var/lib/rancher/k3s/storage/pvc-*_pfa_buildkit-cache` |
| Paddle OCR models | `/var/lib/rancher/k3s/storage/pvc-*_pfa_paddle-model-cache` |
| Desired state (Deployments, StatefulSets, Argo app) | `/var/lib/rancher/k3s/server/db` |
| Credentials | `.env` in the repo (gitignored) |

## Troubleshooting

| Symptom after restart | Cause | Fix |
|---|---|---|
| Pods `ImagePullBackOff` on `127.0.0.1:30500/...` | registry pod not ready yet, or the mTLS `registries.yaml`/certs are missing | wait ~1 min; `curl --cacert .certs/ca.crt --cert .certs/client.crt --key .certs/client.key -s https://127.0.0.1:30500/v2/` must return `{}`; if it does, rerun `sudo k8s/ci/setup-registry.sh` |
| `kubectl: connection refused` after `start.sh` | API server still booting | wait 30 s; `systemctl status k3s`; `journalctl -u k3s -n 50` |
| One StatefulSet won't start | its PVC is still bound but the pod is ordered behind another | `kubectl -n pfa get pods`; `kubectl -n pfa describe pod <pod>` |
| `pfa-apps` shows `OutOfSync` | Argo has not polled yet (≤3 min) or the repo credential expired | `kubectl -n argocd get app pfa-apps -o yaml`; refresh the PAT if it rotated |
| `start.sh` says namespace `pfa` missing | the app was deleted (`cleanup.sh --app`) | `./k8s/apply.sh` to redeploy |
| Builds queue forever in GitHub | runner offline (k3s stopped) | start the cluster; the runner reconnects automatically |

## What *does* delete data

```bash
./k8s/cleanup.sh --ci            # Argo CD, runner secret, registries.yaml — images kept
./k8s/cleanup.sh --app           # namespace pfa → ALL PVCs and databases
./k8s/cleanup.sh --images        # containerd/Docker images, .pipeline artifacts
./k8s/cleanup.sh --cluster       # uninstall k3s
./k8s/cleanup.sh --all --yes     # everything
```

Only `--app` / `--all` touch your finance data. Take the `pg_dump` from step 1
first if there is anything you would miss.
