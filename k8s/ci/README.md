# CI: build → registry → deploy

A GitHub-hosted job checks the changed paths. When images change, the
`pfa` self-hosted runner builds them on the Fedora host in K3s or
[Docker Compose](#run-ci-with-k3s-paused). The runner pushes images through a
restricted proxy. GitHub promotes the digests through a pull request, and Argo CD
applies them when K3s is running.

```
git push
  └─ GitHub Actions (hosted detection, then self-hosted image jobs)
       ├─ detect which service directories changed
       ├─ buildctl → buildkitd pod → push registry.pfa.svc:5000/finance/<svc>:<sha>
       └─ PennyPilot commits tags on ci/tag-bump-<run>-<attempt>
            └─ github-actions[bot] opens a promotion pull request
                 └─ validated bot PR merges after checks pass
                      └─ Argo CD syncs k8s/apps → Deployment rolls out
```

The runner holds **no cluster permissions**: it builds and proposes image tags through PRs.
Argo CD is the only thing that mutates the cluster.

Both hops are **mutual TLS**:

```
runner --mTLS 1234--> buildkitd --mTLS 5000--> registry <--mTLS 30500-- containerd
```

Every client presents a certificate signed by the CI CA. NetworkPolicies in
`network-policies.yaml` restrict which pods may open each connection at all.
There is no plaintext listener left in the chain.

The build itself is unchanged: the same Dockerfiles run, so the Rust services
still compile with Cargo inside the image.

The **Build and push selected images** Actions step lists each image tag before
starting. BuildKit output is prefixed with the service name, and a successful
step summary lists each pushed image with its digest. The runner uses one
workflow job with two concurrent BuildKit requests, so the Actions page keeps
the shared runner visible while the step log shows which images are building.
The larger OCR image is built after those requests finish.

## One-time setup

### 1. Generate the mTLS material

```bash
./k8s/ci/gen-tls-certs.sh
```

Writes the plaintext CA and certificates to `.certs/` (gitignored — **keep
this directory**) and the encrypted Secrets to
`k8s/sealed/ci-tls-secrets.yaml` (commit it). The three Secrets are:

| Secret | Keys | Used by |
|---|---|---|
| `ci-tls-registry` | `tls.crt`, `tls.key`, `ca.crt` | registry server |
| `ci-tls-buildkitd` | `server.crt`, `server.key`, `client.crt`, `client.key`, `ca.crt` | buildkitd server + its registry client |
| `ci-tls-client` | `ca.crt`, `client.cert`, `client.key` | runner, CronJobs, mirror pods, host containerd |

Certificate lifetime is 10 years and nothing renews it automatically.
`gen-tls-certs.sh --force` rotates everything; that invalidates all mounts and
restarts the three workloads.

### 2. Tell containerd the registry is mTLS (needs root)

kubelet/containerd run on the host, so they cannot resolve `registry.pfa.svc`.
Use the NodePort on loopback instead — it never changes with DHCP, and the
registry certificate carries a `127.0.0.1` SAN. The script copies the CA and
the client certificate from `.certs/` into `/etc/rancher/k3s/registry-certs/`
and rewrites `/etc/rancher/k3s/registries.yaml`:

```
! sudo ./k8s/ci/setup-registry.sh
```

k3s takes ~30 s to come back; give it a minute, then check
`kubectl get pods -n pfa`. The manifests pull from `127.0.0.1:30500` and
BuildKit pushes to `registry.pfa.svc:5000`, so neither depends on the node's
LAN IP.

**Ordering matters once.** Run this in the same window as the registry
roll-out (`apply.sh` / an Argo sync of `k8s/ci`). If one side has switched to
HTTPS and the other has not, image *pulls* fail until both agree. Running pods
are unaffected and cached images keep working.

### 3. Configure the runner registration App

Use the existing GitHub App installed on this repository with
**Administration: read/write** only. Set `CI_APP_ID`, `CI_APP_LOGIN`, and
`CI_APP_PRIVATE_KEY` in the gitignored `.env`, then run
`./k8s/seal-secrets.sh` to update `k8s/sealed/pfa-ci-secrets.yaml`.
The runner reads the sealed `APP_ID`, `APP_LOGIN`, and `APP_PRIVATE_KEY` keys.
Registration does not need Contents or Pull requests permissions, or a PAT.

**Recommended split:** Argo CD does not need this App at all. Create a
read-only SSH deploy key on the repository, set
`ARGO_DEPLOY_KEY_FILE=/path/to/key` in `.env`, and re-run `./argocd/apply.sh`;
it then registers `pfa-repo` from the deploy key instead of the App. After that,
remove Repository → **Contents: read** from the App, leaving only
**Administration: read/write**, and rotate the App private key. A leaked App
key can then only manage runners — it cannot read code — while the deploy key
cannot manage anything. `./k8s/ci/debug.sh` flags unexpected runner
registrations.

Registration runs in a native sidecar that mints a one-hour registration token
and refreshes it every 45 minutes; the long-running runner container never
receives the App private key, and a container restart always finds a fresh
token.

### 4. Allow workflow-created pull requests

In **Repository Settings → Actions → General → Workflow permissions**, enable
**Allow GitHub Actions to create and approve pull requests**. Organization policy
must permit it as well. In **Repository Settings → General**, enable
**Allow auto-merge**: the promote job enables auto-merge on its validated PR and
GitHub merges it once the required checks pass. Ordinary source PRs are
unchanged. No review token or separate approver identity is used; GitHub enforces
the required checks (see "Branch protection for promotion" below).

`build.yml` grants `contents: read` by default and grants `contents: write` plus
`pull-requests: write` only to `promote`, which pushes the proposal branch, opens
the PR and enables auto-merge. Its short-lived `GITHUB_TOKEN` is revoked when the
job ends, before the checks finish. The helper reuses an existing
open PR when retried and fails the job with a setup hint if PR creation is denied.
No GitHub CLI installation or extra runner credential is needed.

`runner.yaml` sets `CI_COMMITTER_NAME=PennyPilot` and the existing CI email for
Git commit attribution. PR authorship remains `github-actions[bot]` because the
PR is created with that token. The commit and PR title is
`chore(deploy): promote built images to <sha>`.

### 5. Deploy

```bash
./k8s/ci/apply.sh
```

### 6. Backfill all images once

The Deployments still point at `finance/<svc>:latest` (the containerd-imported
images). Dispatch the build from protected `master` only; the workflow rejects
manual dispatches from other refs before running build steps on the in-cluster
runner. A `service=all` run builds and pushes every image, then rewrites the
manifests:

```bash
gh workflow run build-and-deploy --ref master -f service=all
gh run watch
```

After that, normal pushes only rebuild the services whose directories changed —
in particular the ~10 GB `ocr-service` image is only rebuilt when
`ocr-service/**` changes.

## Day to day

```bash
git push            # done
```

Deploys can also be triggered from the Actions tab (`workflow_dispatch`); select
`master` as the branch because manual builds on other refs are rejected.

### Load testing

Load tests run locally with [`./requests/run_load_test.sh`](../../README.md#4-run-the-load-test)
instead of a GitHub Actions workflow. The wrapper manages the pinned `uv`
environment, loopback port-forward and `laptop_guard.py`.
See [load test coverage](../../requests/LOAD_TEST.md).

### Base images

The service Dockerfiles take their base images from the registry mirror
(`base/rust`, `base/debian`, `base/nginx`) rather than Docker Hub, so
a cold BuildKit cache costs a loopback pull instead of an internet download.
The CI build passes `BASE_IMAGE_REGISTRY=$PUSH_REGISTRY/base`; outside the
cluster the Dockerfiles default to `docker.io/library`, so `docker compose
build` is unchanged.

After changing a base image tag in any Dockerfile, re-seed the mirror:

```bash
./k8s/ci/mirror-base-images.sh             # copies what is missing
./k8s/ci/mirror-base-images.sh --force     # re-copies existing tags
./k8s/ci/mirror-base-images.sh --dry-run
```

The script runs `skopeo` as a one-shot pod and copies linux/amd64 only (the
cluster is single-arch). Both GC paths are scoped so the mirror survives:
`registry-gc.sh` trims tags only under `finance/`, and the BuildKit ocr-base
rule matches `finance/ocr-base` specifically.

## Deployment: Argo CD

Argo CD watches `k8s/apps` on `master` and syncs automatically (auto-prune,
`selfHeal: true`). Set it up with:

```bash
./argocd/apply.sh     # installs Argo CD if absent, registers the repo,
                      # and applies the webhook secret from .env
```

It uses the GitHub App credentials from `.env` (`CI_APP_*`) to read the private
repo, stored in the `argocd/pfa-repo` Secret; `ARGOCD_GITHUB_TOKEN` or
`GITHUB_PAT` are the fallbacks.

```bash
# UI
kubectl -n argocd port-forward svc/argocd-server 8080:443   # https://localhost:8080
kubectl -n argocd get secret argocd-initial-admin-secret -o jsonpath='{.data.password}' | base64 -d

# state
kubectl -n argocd get applications
```

### Sync trigger: the GitHub push webhook

Deploys are event-driven, not poll-driven. The event is sent by **GitHub
itself** — not by the CI workflow — from the webhook configured in
*repo → Settings → Webhooks*. A merge is just a push to the deployment branch,
so merging the CI tag-bump PR is what fires the deploy:

```
push to master ─ GitHub webhook ─▶ https://argocd.verginjose.cloud/api/webhook
               ─ HMAC verified ─▶ Argo re-reads k8s/apps and auto-syncs
```

| Setting | Value |
|---|---|
| Payload URL | `https://argocd.verginjose.cloud/api/webhook` |
| Content type | `application/json` |
| Events | push only |
| Secret | shared with `webhook.github.secret` below |

Argo validates `X-Hub-Signature-256` (HMAC-SHA256 of the raw body) with
`webhook.github.secret` from `Secret/argocd-secret`; an unsigned or mis-signed
request gets `400`. Keep the same value in `.env` as
`ARGOCD_WEBHOOK_SECRET` — `argocd/apply.sh` patches it idempotently and
restarts `argocd-server` only when it changes. Without it, deliveries fail and
sync falls back to the poll interval.

Cloudflare Access covers the whole hostname, so the webhook only reaches Argo
because a separate Access application with a **Bypass / Everyone** policy
covers exactly the path `/api/webhook`. Keep that bypass path-narrow: Argo's
HMAC validation is the actual authentication on that endpoint.

Push events for other refs also arrive at Argo (e.g. `ci/tag-bump-*`); Argo
ignores them because they do not match `targetRevision`. Restrict further with
`webhook.github.allowedIps` only if needed — GitHub's hook IP ranges change.

**Fallback polling.** `argocd-cm` sets `timeout.reconciliation: 60s` and
`timeout.reconciliation.jitter: 15s` (default 180s) so a missed delivery still
syncs within about a minute. These are cluster state, not in any manifest —
reapply after recreating the ConfigMap:

```bash
kubectl -n argocd patch cm argocd-cm --type merge -p '{"data":{
  "timeout.reconciliation":"60s",
  "timeout.reconciliation.jitter":"15s"}}'
kubectl -n argocd rollout restart statefulset/argocd-application-controller
```

**Which branch deploys.** `targetRevision: master`. CI builds on a push to
`master` or `k8s/local-deployment`, but it never pushes the tag bump to either
branch: it pushes a `ci/tag-bump-<run-id>-<attempt>` branch and merges the validated bot PR
(see the `promote` job in `.github/workflows/build.yml`). A push to
`k8s/local-deployment` therefore builds an image but does not deploy it until
merged into `master`. Change the field in `argocd/apps/*.yaml` if you want
feature-branch deploys.

**Infrastructure is now managed by Argo** through `argocd/apps/10-infra.yaml`
(`k8s/infrastructure` + `k8s/config/infra`). Secrets come from the committed
SealedSecrets in `k8s/sealed/`. The two ConfigMaps that embed a password
(`clickhouse-init`, `grafana-datasources`) are still rendered by `k8s/apply.sh`.

## Design notes

| Decision | Why |
|---|---|
| Registry is a **NodePort** | containerd runs outside the pod network and cannot resolve ClusterIPs. Whatever `image:` says must be resolvable from the host. |
| **mTLS on every hop** | buildkitd used to accept builds from anything in the cluster (it ran a plain, unauthenticated TCP listener) and the registry accepted unauthenticated pushes. A client certificate is now required on 1234 and 5000; NetworkPolicies narrow it further. |
| Registry probes are **tcpSocket** | kubelet HTTP probes cannot present a client certificate, so an HTTP(S) probe against an mTLS listener always fails. |
| Client cert is **shared** by runner, buildkitd, CronJobs and containerd | Single-tenant homelab; one identity keeps the Secret count down. Split it per workload if that stops being true. |
| Tags are **commit SHAs**, not `latest` | Immutable: a rebuild is visible, rollback is `git revert`, and kubelet never reuses a stale cache entry. |
| Runner is **not** privileged, no docker socket | Builds happen in the rootless BuildKit pod. Under SELinux Enforcing on Fedora this is safer than docker-in-docker. |
| BuildKit cache lives on a **40 Gi PVC** | Cargo dependency builds dominate build time; the cache makes rebuilds minutes instead of tens of minutes. |
| Registry credential lives in **registry-proxy**, not buildkitd | The daemon runs with `--oci-worker-no-process-sandbox`, so a build step shares its namespaces and could read any mounted key. The proxy enforces "push only into the six service repos, never DELETE" and is the only holder of `ci-tls-registry-client`. |
| Cargo goes through **cargo-proxy**, a pull-through cache | With it, buildkitd needs no internet egress at all: the daemon can only reach the registry proxy and the Cargo cache. Removes the exfiltration path the missing sandbox otherwise leaves open. |
| buildkitd uses a **node-local seccomp deny-list** instead of `Unconfined` | Blocks `ptrace`, cross-process memory reads, eBPF, io_uring, userfaultfd and module loading from build steps. Install with `k8s/system/seccomp/README.md`. |
| `max-parallel: 1` | Node has ~8 GiB free; two Rust builds plus the running stack can OOM. |
| Path-based service detection | Avoids rebuilding the 10 GB CUDA OCR image on every frontend tweak. |

## Operations

**Registry is filling up.** `registry:2` has no retention policy. Inspect and
collect garbage:

```bash
./k8s/ci/registry-gc.sh --dry-run
./k8s/ci/registry-gc.sh
```

Each image variant keeps every layer until GC; with 50 Gi and a 10 GB OCR image
you will eventually need it.

**A build fails on push with `unexpected status`.** The registry is not
reachable over HTTPS with the client certificate. Recheck step 2, then:

```bash
curl --cacert .certs/ca.crt --cert .certs/client.crt --key .certs/client.key \
     https://127.0.0.1:30500/v2/          # must return {}
```

A `certificate required` / handshake error means the client material is wrong;
`x509: certificate is valid for ...` means a SAN does not match the host you
dialled. The certs cover `registry`, `registry.pfa*` and `127.0.0.1`.

**Certificates expired.** Everything is valid for 10 years from
`gen-tls-certs.sh`. Rotating before then: `./k8s/ci/gen-tls-certs.sh --force`,
commit the sealed file, then re-run `sudo ./k8s/ci/setup-registry.sh` and let
Argo roll the registry/buildkitd/runner.

**BuildKit pod crash-loops.** Check `kubectl -n pfa logs deploy/buildkitd`.
The usual causes are SELinux (the pod sets `seLinuxOptions.type: spc_t` and
`seccompProfile: Unconfined` for this reason), the PVC being owned by root —
the `fix-perms` initContainer handles the latter — and a missing/unreadable
`ci-tls-buildkitd` Secret.

**Runner is offline in GitHub's UI.** Check the registration App installation,
private key, and Administration permission; check `kubectl -n pfa logs deploy/ci-runner`.

**Runner has no cluster permissions.** The interim `Deploy to the cluster` step
and its `ci-deployer` Role/RoleBinding were removed once Argo CD took over
reconciliation. `runner.yaml` is only a ServiceAccount plus the runner
Deployment — if the runner ever needs `kubectl`, something is wrong with Argo.

## Health and teardown

```bash
./k8s/ci/debug.sh          # cluster, workloads, registry, BuildKit, runner, Argo, CI runs
./k8s/cleanup.sh --ci      # remove Argo CD, pfa-ci-secrets, host registry certs + registries.yaml
./k8s/cleanup.sh --app     # remove namespace pfa (including registry + cache PVCs)
```

`--ci` leaves the registry volume data (it lives in the `pfa` namespace).

## Files

| File | Contents |
|---|---|
| `registry.yaml` | 50 Gi PVC + `registry:2` Deployment + ConfigMap + NodePort 30500 |
| `../system/buildkit.yaml` | rootless BuildKit Deployment (mTLS 1234), 40 Gi cache PVC, in `pfa-system` |
| `runner.yaml` | ServiceAccount + `myoung34/github-runner` Deployment + client cert mount + buildctl PVC |
| `registry-proxy.yaml` | nginx push/pull proxy: holds the registry client certificate, enforces method and repository rules |
| `cargo-proxy.yaml` | nginx pull-through cache for crates.io (HTTPS, CI-CA certificate) |
| `network-policies.yaml` | Ingress/egress allow-lists for every CI pod |
| `gen-tls-certs.sh` | Generates the CA/certs into `.certs/` and seals them into `k8s/sealed/ci-tls-secrets.yaml` |
| `apply.sh` | Deploys the TLS Secrets, policies and three workloads |
| `setup-registry.sh` | (root) installs host certs, writes `/etc/rancher/k3s/registries.yaml`, restarts k3s |
| `registry-gc.sh` | Tag retention (finance/* only) + garbage-collects untagged manifests |
| `mirror-base-images.sh` | Seeds `base/*` in the registry with the Docker Hub base images |
| `debug.sh` | Read-only health report for the whole chain |
| `argocd/` | Argo CD install + the `pfa-apps` Application |
| `.github/workflows/build.yml` | The pipeline |


### Check promotion automation locally

```bash
bash -n k8s/ci/open-promotion-pr.sh k8s/ci/enable-promotion-automerge.sh
python3 -I -m unittest discover -s k8s/ci/tests -v
```

The tests mock GitHub responses and cover PR creation, auto-merge enablement for
the exact commit, rejected heads/branches/fork PRs, GraphQL failures, unsafe
files, and incorrect image tags.


### Automated promotion validation and auto-merge

The promote job opens a `ci/tag-bump-*` PR, validates the locally generated
commit, and enables GitHub's native auto-merge for it. GitHub performs the merge
once the required checks pass, so the job (and its short-lived token) exits
immediately instead of polling. No review token or separate approver identity is
used.

`validate-promotion.py` checks that the commit contains only the six service
image references (tagged with the successful build's source SHA) and the OCR
probe path changes. `enable-promotion-automerge.sh` then validates that the PR is
authored by `github-actions[bot]`, contains one generated commit, targets this
workflow's branch in the same repository, and still points to the expected SHA,
before calling the GraphQL `enablePullRequestAutoMerge` mutation for that exact
commit. A moved head, a fork, or an unvalidated manifest leaves the PR open and
fails the job.

### Branch protection for promotion

The merge gate must be enforced by GitHub, not only by the helper script. On
`master`, enable:

- **Require a pull request before merging**, with **0** required approvals. The
  bot prepares and merges its own PR, so requiring an approval would block it.
- **Require status checks to pass** and select the three contexts
  `Analyze (actions)`, `Analyze (javascript-typescript)` and `Analyze (python)`. These come from
  CodeQL default setup, which runs on the bot-authored PR.
- **Include administrators**, so the same rules apply to admin pushes.

Leave *Require branches to be up to date* disabled; auto-merge does not need it,
and the promotion commit is a manifest-only change.

Keep branch protection enabled for the repository as well as configuring the
`master` rule. If protection evaluation is disabled, the rule can still appear
in settings while GitHub reports the branch as unprotected. Promotion then fails
with `Pull request is in clean status` when enabling native auto-merge. Verify
`gh api repos/verginjose/Personal-Finance-Assistant/branches/master/protection`
returns the required checks, rather than a disabled-protection error.

If CodeQL default setup is moved to a checked-in workflow, a PR authored by
`GITHUB_TOKEN` will not trigger it and promotion merges stop (fail closed) until
the trigger is adjusted. No branch-protection bypass is used.

## Parallel service builds

One CI job starts up to two independent image builds through
`build-services.py`, so a second runner is unnecessary. Logs carry the service
name. BuildKit also admits two tasks; they share the existing four-core,
3 GiB container budget. Rust builds use two Cargo jobs each and independent
target caches. Cargo coordinates its shared registry cache with its own locks.
OCR image builds run alone after other services because their CUDA/Python
layers are much larger. Cache pruning runs only after every build finishes.
All requested images must succeed before their digest artifact is uploaded
and the existing promotion PR is opened.

Rust Dockerfiles use one source COPY instead of three: the native snapshotter
otherwise copies the large Rust filesystem for each COPY. Their dockerignore
files keep targets and retired sources outside the build context while retaining
the integration tests.


## Run CI with K3s paused

Use this optional stack on the **Fedora machine that owns the registry**.
The laptop can build while the finance app runs on Fedora Compose or on OCI.
It must stay powered on and connected to GitHub. No app traffic moves when
you start the CI project.

```mermaid
flowchart LR
  Push["GitHub push"] --> Detect["Hosted change detection"]
  Detect -->|Image changes| Jobs["Jobs with the pfa label"]
  Jobs --> Runner["Compose runner"]
  Runner -->|mTLS| Builder["Rootless BuildKit"]
  Builder --> Cargo["Cargo proxy"]
  Builder --> Proxy["Registry proxy"]
  Proxy -->|mTLS| Reg["Compose registry"]
  Reg --> Data[("registry-data claim")]
  K3s["K3s registry when Compose CI is stopped"] --> Data
```

The registry has **one writer at a time**. Both runtimes use the same
local-path `registry-data` directory and the same mTLS address on
`127.0.0.1:30500`. Compose has separate BuildKit and Cargo caches. Sharing
BuildKit’s live database across container runtimes can corrupt its state.
The [Compose project](compose.yml) keeps registry client credentials in the
push proxy. The runner has no Docker socket, registry administration key or
Kubernetes service account token. The builder stays up until the project stops.

### Prepare while K3s is running

Use the trusted deployment checkout on the single Fedora node with Docker
Compose v2+, Skopeo, PyYAML, kubectl, rootful Docker and the existing mTLS
[host registry setup](setup-registry.sh). Back up the registry and confirm
the local-path claim is bound. Wait for active builds and registry maintenance
to finish before switching.

```bash
kubectl -n pfa get pvc registry-data
scripts/activate-ci.sh prepare
```

[Preparation](../../scripts/compose-ci.py) reads the bound registry path,
the pinned images and the mounted TLS secrets. It stages configuration in
`/etc/varavu-ci` and imports the pinned proxy image into Docker while the
registry is online. Repeat after a certificate rotation, an image change or a
PVC replacement. The systemd drop-in blocks K3s startup while Docker owns the
claim. Keep the prepared files on the host and out of backups shared with others.

### Start when K3s is offline

Use the [normal runtime switch](../../scripts/shared-runtime.md) if you need
to change platforms. Check that K3s and its pods have stopped. Use a fresh
repository **runner registration token** issued by the CI GitHub App or a
repository administrator. Pass the token over stdin. Never pass a GitHub
App private key, personal access token or kubeconfig to the container.

```bash
scripts/activate-ci.sh up
scripts/activate-ci.sh status
gh api 'repos/{owner}/{repo}/actions/runners' --jq '.runners[] | [.name,.status,.busy]'
gh run list -w build.yml --limit 10
```

Check for `pfa-compose-fedora` online. The runner takes queued jobs with
the same labels as the K3s runner. A cancelled run needs a fresh dispatch if
its image is still needed. Check the selected services and the original SHA
before cancelling any queued job. A newer run may cover different services.
Use a single-service manual build to verify the proxy push and promotion PR.
Expect Argo CD to pick up the promoted digest after K3s returns.

### Automatic deployment after merge

Run [the activation script](../../scripts/activate-ci.sh) as your normal Fedora
operator with sudo, GitHub CLI runner administration access and non-interactive
SSH to the known host `varavu-oci`. Use the same trusted checkout for all steps.
Preparation installs a root-owned snapshot of the deployment helper. Repeat
preparation when updating the helper. The first `up` records the current
`master` images as a baseline before the runner starts. It leaves existing
deployments intact. Subsequent starts preserve the baseline and catch up on
merged image changes. To deploy an existing service again, dispatch a new
build on master that changes its image reference.

The Fedora systemd timer checks the public repository about every two minutes.
It reads the five manifests at a single master commit and never executes
downloaded code. A change to a pinned local image on master, including a
revert, triggers deployment. Unmerged PRs have no effect.

* When `varavu.service` is active, the helper refreshes changed Fedora services
  including local OCR and persists the encrypted image configuration.
* When Fedora is offline, the helper checks the four OCI app containers over
  SSH. It transfers the changed backend and router images, verifies Docker
  image IDs and recreates only those services. If OCI is stopped, the update
  stays pending. Cloudflare Workers and Modal use separate release processes.
* During a K3s handoff stop this timer using `down`. Argo CD handles K3s.
  The timer requires the Fedora host and Compose registry to remain online.
  It does not migrate data or synchronize inactive installations.

The helper checks API health, attempts rollback on rollout failure and saves
the new baseline only after success. Inspect `scripts/activate-ci.sh status`
for failed retries. If a switch or deployment is running, wait for it to
finish. The timer runs only for this session. After a reboot use `up` again.
Avoid manual image sync from an older inactive Fedora installation over OCI.

### Return the registry to K3s

Wait for the runner to be idle and the promotion job to finish, then run:

```bash
scripts/activate-ci.sh down
```

The command preserves the registry and cache volumes. It releases the K3s
guard only after Compose stops successfully. Use the normal platform switch
to resume K3s. If shutdown fails, inspect `status` and retry `down` before
starting K3s. Do not delete the guard or run a second registry on the same
claim. Registry retention and garbage collection resume with the K3s CronJobs.
