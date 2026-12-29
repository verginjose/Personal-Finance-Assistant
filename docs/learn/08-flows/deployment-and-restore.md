[Understand Varavu](../README.md) / [End-to-end flows](README.md) / [Previous · Account switching](account-switching.md) / [Next · Live sync validation](live-sync-validation.md)

# How do code changes deploy to k3s and how are PostgreSQL backups verified?

Pushing a change to `master` triggers [.github/workflows/build.yml](../../../.github/workflows/build.yml) on an in-cluster self-hosted GitHub Actions runner, which wakes an on-demand BuildKit daemon, builds only changed services, pushes immutable digest-pinned images to the local cluster registry, and opens a validated promotion Pull Request (PR) with GitHub native auto-merge enabled. Once required checks pass and GitHub merges the PR, Argo CD syncs `k8s/apps` and Argo Rollouts promotes Rust services through Istio weighted canaries (`10% -> 50% -> 100%`) and the frontend through blue-green preview checks, while host systemd timers back up PostgreSQL twice daily and test-restore the latest dump every Sunday inside an isolated `--network none` rootless Podman container.

This guide connects Continuous Integration (CI), GitOps Continuous Delivery (CD), and disaster-recovery verification across [.github/workflows/build.yml](../../../.github/workflows/build.yml), [argocd/apps/20-apps.yaml](../../../argocd/apps/20-apps.yaml), [k8s/apps/canary-analysis.yaml](../../../k8s/apps/canary-analysis.yaml), [backup-postgres.sh](../../../k8s/host/backup-postgres.sh), and [test-postgres-restore.sh](../../../k8s/host/test-postgres-restore.sh).

```mermaid
flowchart LR
  Git["Push to master"] --> Detect["GitHub-hosted change detection"]
  Detect --> Build["K3s or Compose runner → BuildKit → shared registry"]
  Build --> Promote["open-promotion-pr.sh -> validate-promotion.py -> auto-merge"]
  Promote --> Merge["GitHub merges k8s/apps/*.yaml digest bump"]
  Merge --> Argo["Argo CD (pfa-apps) syncs Rollouts"]
  Argo --> Canary["Argo Rollouts: Istio 10% -> analysis -> 50% -> analysis -> 100%"]
  PG["PostgreSQL Primary"] --> Backup["varavu-backup.timer (00:00, 12:00) -> pg_dump"]
  Backup --> Restore["varavu-restore-check.timer (Sun 12:30) -> rootless Podman restore"]
```

Notice the strict separation of privileges: the CI runner has **no cluster deployment permissions** (it only builds images and opens a PR), while Argo CD never runs builds (it only reconciles signed/merged manifests from Git).

## Phase 1: CI detection, on-demand BuildKit, and local registry push

GitHub checks the changed paths on Ubuntu. When the selected list is empty,
the run finishes even if the laptop is offline. Builds and promotions need
the laptop. The [Compose CI handoff](../../../k8s/ci/README.md#run-ci-with-k3s-paused)
lets the same registry keep receiving images while K3s is paused. The scaling
and registry cleanup steps below describe K3s. Compose runs its own BuildKit
daemon for the lifetime of the CI project. A promotion can merge while Argo CD
is offline. The [Fedora deployment timer](../../../k8s/ci/README.md#automatic-deployment-after-merge)
runs during manual CI sessions. It deploys changed images to the active Compose app and stages them for stopped Compose apps. Argo CD
reconciles K3s when the cluster resumes.

When a commit lands on `master` or `k8s/local-deployment` (ignoring `**.md` changes), [.github/workflows/build.yml](../../../.github/workflows/build.yml) uses the serialized concurrency group `pfa-host-intensive`. Jobs after detection target `[self-hosted, linux, x64, pfa]`:
1. **`detect` job**: Diffs `github.event.before..after` across the five image-based application services (`auth-service`, `edge-router`, `command-service`, `query-service`, `ocr-service`) — or selects all four core backend/edge services if `build.yml`, `build-services.py`, or `buildkit.yaml` changed — and runs `python3 -I -m unittest discover -s k8s/ci/tests -v`.
2. **`build` job**:
   - Calls `python3 k8s/ci/buildkit-demand.py start` to wake `buildkitd.pfa-system.svc.cluster.local:1234`.
   - Verifies the cached `buildctl` tarball in `/opt/buildctl` against pinned `BUILDCTL_SHA256` before extracting.
   - Runs `python3 k8s/ci/build-services.py --services "$SERVICES" --jobs 2`, compiling Rust crates via the internal pull-through `cargo-proxy.pfa.svc.cluster.local:8443` and pushing images through `registry-proxy.pfa.svc.cluster.local:5001` (which permits pushes only to the six `finance/*` repos and denies `DELETE`).
   - Uploads `image-digests/*.json` (`containerimage.digest` SHA-256 metadata) as a 3-day workflow artifact.
   - Reclaims BuildKit cache immediately (`buildctl prune` for `ocr-base` layers and `--keep-storage 61440`).
3. **`stop-builder` job (`if: always()`)**: Runs `python3 k8s/ci/buildkit-demand.py stop` so idle BuildKit does not hold memory on the laptop host. (Because `build.yml` prunes before stopping, [buildkit-prune-cron.yaml](../../../k8s/ci/buildkit-prune-cron.yaml) is kept `suspend: true`.)
4. **Registry garbage collection**: Separately, the hourly Kubernetes CronJob [registry-gc-cron.yaml](../../../k8s/ci/registry-gc-cron.yaml) (`17 * * * *`) checks whether `Runner.Worker` is running in `deploy/ci-runner` (deferring if a build is active), trims each repository to the latest 2 tags (`registry-gc.sh --retention-only --keep=2`), dry-runs `registry garbage-collect`, and only if blobs are eligible switches `deploy/registry` to `REGISTRY_STORAGE_MAINTENANCE_READONLY={enabled: true}`, collects untagged blobs, and restores write access via an `EXIT` trap.

## Phase 2: Promotion PR, validation, and GitHub auto-merge

The `promote` job (granted `contents: write` and `pull-requests: write` only for that job):
1. Downloads `image-digests/*.json` and rewrites `image:` in `k8s/apps/<svc>.yaml` to the loopback NodePort pull address with both 12-char commit tag and immutable digest:
   `127.0.0.1:30500/finance/<svc>:<TAG>@sha256:<digest>`
2. Commits the manifest diff to branch `ci/tag-bump-<run_id>-<attempt>` and runs [open-promotion-pr.sh](../../../k8s/ci/open-promotion-pr.sh) to open (or reuse) the PR against `master`.
3. Runs [enable-promotion-automerge.sh](../../../k8s/ci/enable-promotion-automerge.sh):
   - Executes `k8s/ci/validate-promotion.py` to verify the commit only touches expected image references matching `SOURCE_SHA`.
   - Re-checks the PR via GitHub API (`state == "open"`, `commits == 1`, `head.ref` matches `^ci/tag-bump-`, authored by `github-actions[bot]`).
   - Calls GitHub GraphQL `enablePullRequestAutoMerge` (`mergeMethod: MERGE`).
4. GitHub runs required branch-protection checks (including [.github/workflows/native-validation.yml](../../../.github/workflows/native-validation.yml) and CodeQL) and merges the PR automatically once green.

## Phase 3: Argo CD sync and Argo Rollouts canary / blue-green promotion

1. **Argo CD sync**: [argocd/apps/20-apps.yaml](../../../argocd/apps/20-apps.yaml) (`pfa-apps`, sync-wave `2`) tracks `master` at path `k8s/apps` with `automated: { prune: true, selfHeal: true }` and `ignoreDifferences` for Istio `VirtualService` route weights, `DestinationRule` pod-template hashes, and `frontend` / `frontend-preview` service selectors owned by Argo Rollouts.
2. **Rust services Istio canary (`auth-service`, `command-service`, `query-service`)**:
   - Defined as `argoproj.io/v1alpha1 Rollout` (e.g., [k8s/apps/command-service.yaml](../../../k8s/apps/command-service.yaml), `replicas: 2`, `maxUnavailable: 0`, `maxSurge: 1`).
   - Traffic shifts through Istio `VirtualService` `forwarded-hosts` and `DestinationRule` subsets `stable` / `canary`: **10% weight** -> `rust-canary-health` analysis -> **50% weight** -> `rust-canary-health` analysis -> **100% promotion**.
   - [k8s/apps/canary-analysis.yaml](../../../k8s/apps/canary-analysis.yaml) runs three metrics per step:
     - `canary-traffic`: launches a one-shot Job (`canary-traffic.py`) after 45s to ensure real synthetic traffic hits the canary across Prometheus lookback windows.
     - `http-5xx-fraction`: queries Prometheus (`istio_requests_total`, destination reporter, 270s window, `>= 10` requests) after 300s; requires `all(result, # <= 0.02)` across 3 samples.
     - `p95-milliseconds`: queries Prometheus `histogram_quantile(0.95, ...)` on `istio_request_duration_milliseconds_bucket`; requires `all(result, # <= 500)` ms.
   - Any metric failure (`failureLimit: 0`) automatically aborts the Rollout and shifts Istio traffic back to `100% stable`.
3. **Frontend blue-green (`k8s/apps/frontend.yaml`)**:
   - Uses `strategy.blueGreen` with `activeService: frontend`, `previewService: frontend-preview`, `scaleDownDelaySeconds: 30`, and pre-promotion `AnalysisTemplate` `frontend-preview` checking `/manifest.webmanifest` (`$.name == "Varavu"`) and `/service-worker.js` (contains `addEventListener`) twice before cutting over active traffic.
4. **Post-rollout synthetic check**: The `cluster-test` CronJob ([k8s/apps/cluster-test.yaml](../../../k8s/apps/cluster-test.yaml)) runs every 30 minutes (`0,30 * * * *` `Asia/Kolkata`) against `http://frontend`, and [uptime.yml](../../../.github/workflows/uptime.yml) probes public endpoints every 5 minutes from GitHub Actions.

## Phase 4: PostgreSQL backups and automated Sunday restore checks

1. **Scheduled backups (`varavu-backup.timer`)**: [varavu-backup.timer](../../../k8s/host/varavu-backup.timer) triggers [backup-postgres.sh](../../../k8s/host/backup-postgres.sh) at `00:00` and `12:00` daily (`Persistent=true` catches up missed slots after laptop sleep; `--before-stop` also runs before shutting down the Finance host).
   - Uses `umask 077` and `flock -w 1800` on `$HOME/pfa-backups/.backup.lock` to serialize concurrent runs.
   - Streams `kubectl -n pfa exec postgres-primary-0 -c postgres -- sh -ec 'pg_dump --no-password -U "$POSTGRES_USER" "$POSTGRES_DB"'` into a temporary file, verifies the footer `-- PostgreSQL database dump complete` in the last 12 lines, atomically moves it to `pfa-<UTC-timestamp>-<rand>.sql`, and updates `/var/lib/varavu-backup/last-success` for `varavu-laptop-metrics.service` Prometheus alerts.
2. **Automated restore verification (`varavu-restore-check.timer`)**: Every Sunday at `12:30` (`Persistent=true`, [varavu-restore-check.timer](../../../k8s/host/varavu-restore-check.timer)), `varavu-restore-check.service` runs [test-postgres-restore.sh](../../../k8s/host/test-postgres-restore.sh):
   - Selects the newest completed `pfa-*.sql` dump, verifies its completion trailer, and computes its SHA-256 checksum.
   - Launches an ephemeral rootless Podman container using the exact pinned PostgreSQL 15.20 digest (`--network none --user postgres --cap-drop=all --security-opt=no-new-privileges --read-only --tmpfs /tmp:size=1g`).
   - Streams the dump on `stdin`, verifies `DUMP_SHA` inside the container, initializes a fresh cluster with `initdb`, creates cluster-wide grant roles (`pfa_auth`, `pfa_query`, `pfa_command`, `pfa_grafana`), replays the SQL with `psql -v ON_ERROR_STOP=1` (suppressing SQL row details from systemd journals on error), runs sanity counts against `auth.users`, `finance.transaction_entries`, and `groups.group_members`, and cleanly stops and removes the container (`--rm`).

## Failure cases and edge behavior

| Failure condition | Behavior |
|---|---|
| Canary exceeds 2% 5xx rate, >500 ms p95 latency, or <10 requests | `AnalysisRun` fails (`inconclusiveLimit: 0`, `failureLimit: 0`), Argo Rollouts aborts and restores 100% traffic to `stable`. |
| Stalled CI run on a dead runner blocks `pfa-host-intensive` | Operator dispatches `build.yml` manually on `master` with `recover_stalled_run: true` and a single service (`all` is rejected). |
| `pg_dump` truncated mid-backup | Trailer check (`^-- PostgreSQL database dump complete`) fails, `EXIT` trap deletes the temp file, and `/var/lib/varavu-backup/last-success` is not updated so backup-staleness alerts fire. |
| Sunday restore check fails on schema or SQL error | Exits non-zero (systemd marks `varavu-restore-check.service` failed) while keeping table data out of system logs. |
