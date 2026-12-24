[Understand Varavu](../README.md) / [Operations](README.md) / [Previous · Build and registry](build-and-registry.md) / [Next · Argo CD sync](argocd-sync.md)

# How do Varavu's GitHub Actions workflows split work between the in-cluster runner and GitHub-hosted runners?

Only image builds and image-tag promotions (`build-and-deploy` in [.github/workflows/build.yml](../../../.github/workflows/build.yml)) run on the self-hosted runner inside the laptop cluster (`[self-hosted, linux, x64, pfa]`). Every pull-request validation, Android build/release, infrastructure image scan, security inventory, and external uptime probe runs on ephemeral `ubuntu-latest` GitHub-hosted runners—keeping unreviewed PR code off the laptop and avoiding unnecessary CPU/thermal load.

In Varavu's GitOps delivery chain, the self-hosted runner has **no** cluster-deployment permissions: it builds images, proposes a manifest-only pull request (`ci/tag-bump-<run>-<attempt>`), validates its own commit, and enables GitHub native auto-merge. GitHub merges the PR only after required CodeQL checks pass, and Argo CD handles the actual rollout.

```mermaid
flowchart TB
  subgraph SelfHosted["Self-hosted runner (pfa/ci-runner)"]
    Detect["detect job\n(diff paths or manual ref=master)"] --> Build["build job\n(start buildkitd, build-services.py,\nupload digest artifact, prune)"]
    Build --> StopBK["stop-builder job\n(if: always() -> replicas=0)"]
    Build --> Promote["promote job\n(contents:write, pull-requests:write)\nvalidate-promotion.py + enable auto-merge"]
  end
  subgraph CloudHosted["GitHub-hosted (ubuntu-latest)"]
    NV["native-validation.yml\n(PR: Rust fmt/test/clippy,\nPG audit tests, contract tests)"]
    AP["android-preview.yml\n(PR: debug + unsigned APKs)"]
    AR["android-release.yml\n(master: signed GitHub Release)"]
    Sec["security-scan.yml\n(weekly Mon 03:35 UTC:\nTrivy + SBOM + SARIF)"]
    Infra["publish-infrastructure.yml\n+ registry-gc-tools-scan.yml\n(GHCR patched images)"]
    Up["uptime.yml\n(every 5m: external probe)"]
  end
  Promote -->|"PR passes CodeQL"| Merge["Merge to master -> Argo webhook"]
```

The diagram summarizes all eight workflow files under [.github/workflows/](../../../.github/workflows/build.yml). Actual branch protection settings, CodeQL default setup status, and recent run histories require checking the repository on GitHub.

## Workflow inventory

| Workflow | Trigger | Runner | Purpose & key safeguards |
|---|---|---|---|
| [build.yml](../../../.github/workflows/build.yml) | Push to `master` or `k8s/local-deployment` (ignoring `**.md`), or `workflow_dispatch` | `self-hosted, linux, x64, pfa` | Builds changed services, uploads digest artifacts, opens validated promotion PR, enables auto-merge. Manual dispatches are rejected unless `github.ref == 'refs/heads/master'`. Serialized under concurrency group `pfa-host-intensive` (or `pfa-host-intensive-recovery` for single-service stalled-run recovery). |
| [native-validation.yml](../../../.github/workflows/native-validation.yml) | Pull requests touching Rust/Python services, `db-init`, `k8s/apps`, `observability`, `requests` | `ubuntu-latest` | Runs `cargo fmt --check`, `cargo test --locked`, `cargo clippy -- -D warnings` (`CARGO_BUILD_JOBS=2`), spins up an ephemeral `postgres:15.20-alpine3.24` container for `command-service` audit regressions and `db-init` verification, plus Python contract/guard/Grafana tests. |
| [android-preview.yml](../../../.github/workflows/android-preview.yml) | PRs touching `mobile/**` or `frontend/**`, or manual dispatch | `ubuntu-latest` | Validates offline capabilities, frontend unit tests, builds & lints debug + unsigned release APKs; holds **no** signing secrets. |
| [android-release.yml](../../../.github/workflows/android-release.yml) | Push to `master` touching `frontend/**` or `mobile/**` (excluding tests/READMEs), or manual dispatch | `ubuntu-latest` | Builds unsigned + debug APKs, then signs and publishes to GitHub Releases in the protected `android-release` environment (see [Android release](android-release.md)). |
| [publish-infrastructure.yml](../../../.github/workflows/publish-infrastructure.yml) | Manual dispatch or push to specific security branches | `ubuntu-latest` | Builds, smoke-tests, Trivy-scans, and publishes patched infrastructure images (`buildkit`, `grafana`, `postgres`, `rabbitmq`, `registry-gc`, `registry-os`, `runner`) to GitHub Container Registry (GHCR). |
| [registry-gc-tools-scan.yml](../../../.github/workflows/registry-gc-tools-scan.yml) | PRs touching `k8s/ci/registry-gc-tools/**` or `registry-gc-cron.yaml` | `ubuntu-latest` | Smoke-tests `kubectl` minor skew (`v1.36`/`v1.37`) and fails on any fixable Trivy vulnerability. |
| [security-scan.yml](../../../.github/workflows/security-scan.yml) | Weekly Monday `03:35 UTC` + manual dispatch | `ubuntu-latest` | Scans lockfiles (`HIGH,CRITICAL`, `ignore-unfixed: true`), uploads Static Analysis Results Interchange Format (SARIF) and a CycloneDX Software Bill of Materials (SBOM), and discovers + scans every pinned external `@sha256:` image across `k8s/` and `docker-compose.yml`. |
| [uptime.yml](../../../.github/workflows/uptime.yml) | Every 5 minutes (`*/5 * * * *`) + manual dispatch | `ubuntu-latest` | Sparse-checkouts `k8s/host` and runs `python3 -IB k8s/host/website_probe.py --external`. |

## Self-hosted runner isolation (`runner.yaml`)

[k8s/ci/runner.yaml](../../../k8s/ci/runner.yaml) hardens the runner pod (`pfa/ci-runner`) in five layers:

1. **Native sidecar token minter:** An `initContainer` (`mint-registration-token`, `restartPolicy: Always`, `uid 1002`) holds the GitHub App `APP_ID` and `APP_PRIVATE_KEY` (`pfa-ci-secrets`, scoped to **Repository → Administration: read/write** only—never a Personal Access Token (PAT)). It mints a 1-hour runner registration token and refreshes it every 45 minutes into a shared `emptyDir`. The job-executing `runner` container (`uid 1001`) never receives `APP_*`.
2. **Minimal Kubernetes access:** `automountServiceAccountToken: false`. Only a 600-second projected token mounted at `/var/run/pfa-buildkit` is present, bound by [buildkit-control.yaml](../../../k8s/ci/buildkit-control.yaml) exclusively to `get` and `patch` on `pfa-system/deployments/buildkitd/scale`.
3. **No registry client certificate:** `/certs` mounts `ci-tls-client` (accepted by `buildkitd`, explicitly rejected by `registry`). A compromised build step cannot directly push or delete registry manifests.
4. **Verified `buildctl` tarball cache:** `/opt/buildctl` is a 256 MiB PVC caching the *tarball* only (`buildkit-v0.35.1.linux-amd64.tar.gz`). On every run, `build.yml` verifies `BUILDCTL_SHA256` before extracting `buildctl` into a fresh temp directory, so an earlier job cannot poison the cached binary.
5. **Pinned third-party Actions:** Every `uses:` reference (`actions/checkout`, `upload-artifact`, `download-artifact`, `trivy-action`, `upload-sarif`) is pinned to a full 40-character commit SHA.

## Promotion validation and auto-merge gate

In `build.yml`, default workflow permissions are `contents: read`. Only the `promote` job requests `contents: write` and `pull-requests: write`:

1. It downloads `image-digest-*`, rewrites only `k8s/apps/<svc>.yaml` with `127.0.0.1:30500/finance/<svc>:<sha12>@sha256:...` (and switches `ocr-service` readiness probe from `/health` to `/ready` if needed), commits as `PennyPilot`, and pushes `ci/tag-bump-<run>-<attempt>`.
2. [open-promotion-pr.sh](../../../k8s/ci/open-promotion-pr.sh) creates (or reuses on retry) the PR authored by `github-actions[bot]`.
3. [enable-promotion-automerge.sh](../../../k8s/ci/enable-promotion-automerge.sh) runs [validate-promotion.py](../../../k8s/ci/validate-promotion.py) to confirm the source commit is an ancestor, only the six `k8s/apps/<svc>.yaml` files changed, every changed line is either an expected image reference matching `<source_sha[:12]>` or the OCR readiness probe path, and the PR on GitHub is open, non-draft, 1 commit, same repo, `ci/tag-bump-*` branch, authored by `github-actions[bot]`, and still at `EXPECTED_HEAD_SHA`.
4. Only then does it call GitHub's GraphQL `enablePullRequestAutoMerge` mutation and exit immediately so its short-lived `GITHUB_TOKEN` revokes before checks finish. GitHub branch protection on `master` requires 0 approvals plus the three CodeQL default-setup checks (`Analyze (actions)`, `Analyze (javascript-typescript)`, `Analyze (python)`).

## Worked example: pushing to `k8s/local-deployment` vs. `master`

- **Push to `k8s/local-deployment`:** `build.yml` detects changed services, builds and pushes images, and opens a promotion PR targeting `k8s/local-deployment`. Because Argo CD watches `targetRevision: master`, those images are **not** deployed until merged into `master`.
- **Push to `master` touching `.github/workflows/build.yml`:** Notice the extra rule in `detect`: edits to `.github/workflows/build.yml`, `k8s/ci/build-services.py`, or `k8s/system/buildkit.yaml` automatically select `auth-service edge-router command-service query-service` so build-pipeline changes are immediately exercised.

## Realistic failure case: `Pull request is in clean status` when enabling auto-merge

As documented in [k8s/ci/README.md](../../../k8s/ci/README.md), if GitHub branch protection rules exist on `master` but branch protection evaluation is disabled at the repository level (or no required checks apply), GitHub treats the PR as immediately mergeable ("clean") and rejects `enablePullRequestAutoMerge` with `Pull request is in clean status`, failing the `promote` job and leaving the PR open.

Similarly, if a previous `build-and-deploy` run hung on a dead runner and holds the `pfa-host-intensive` concurrency lock, a manual `workflow_dispatch` on `master` can select **one** service and set `recover_stalled_run: true` to use the separate `pfa-host-intensive-recovery` lock (attempting `service=all` with `recover_stalled_run=true` is rejected by `detect`).

## Safe read-only verification

Validate the shell scripts and Python promotion tests locally:

```bash
bash -n k8s/ci/open-promotion-pr.sh k8s/ci/enable-promotion-automerge.sh
python3 -I -m unittest discover -s k8s/ci/tests -v
```

Check runner health on the cluster and branch protection on GitHub (read-only):

```bash
kubectl -n pfa get pods -l app=ci-runner
kubectl -n pfa logs deploy/ci-runner -c runner --tail=20
gh api repos/verginjose/Personal-Finance-Assistant/branches/master/protection --jq '.required_status_checks.contexts'
```
