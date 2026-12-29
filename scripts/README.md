# Varavu CLI

Use `varavu build` to produce images. Use `varavu deploy` to release the images from one successful GitHub run. **A build ends at the registry.** It never changes Kubernetes manifests, restarts application containers or sends images to OCI.

## Install on an existing Fedora host

From the trusted repository root, run as your usual GitHub and SSH user.

```bash
./scripts/varavu install
varavu --help
```

Installation asks for sudo, ends any previous manual CI session, updates managed host files and backs up a shadowing user CLI. It leaves CI stopped. See the [host guide](shared-runtime.md) for initial migration. The updated **Application images** workflow must be on `master` before the CLI can dispatch it.

## Build, inspect, deploy

```bash
varavu ci start
varavu build auth-service
varavu runs build
```

The build uses the **remote master commit**, so commit and merge local edits first. A push that changes service code can also produce a build. If one already exists, select it instead of rebuilding. The first column of `runs build` is the run ID. Wait for `success`, then substitute that ID below.

```bash
RUN_ID=123456789
varavu deploy "$RUN_ID" --check
varavu deploy "$RUN_ID"
varavu runs deploy
varavu ci logs sync -f
```

The preview reads GitHub metadata and the digest artifact. It lists every service and platform in the batch. A deployment checks that the local registry still has each digest and selects the manual deploy operation in [Application images](../.github/workflows/build.yml). It reuses the selected build attempt without compiling code. The workflow verifies the source and opens a manifest-only PR when the image references differ. Required checks and merge happen asynchronously.

Keep CI running until the PR merges and the sync log reports completion. A successful deployment workflow means the proposal succeeded. Check rollout health separately. Use `varavu ci stop` when finished. A build-only session can end as soon as the build finishes.

| Command | Scope |
|---|---|
| `varavu ci prepare` | Prepare registry access while K3s is online. Reuse existing preparation if still current. |
| `varavu ci start` / `status` / `stop` | Control the CI session. K3s uses its own registry and runner. With K3s offline, Compose owns the registry. |
| `varavu build SERVICE` | Build one of `auth-service`, `command-service`, `query-service`, `edge-router`, `ocr-service` or `all`. |
| `varavu runs build` / `varavu runs deploy` | List the corresponding GitHub runs on master. Deploy takes a **build** run ID. |
| `varavu deploy RUN_ID --check` | Inspect a batch with no deployment request. |
| `varavu deploy RUN_ID` | Propose every image in that batch. To release a single service, choose a single-service build. |
| `varavu switch TARGET --check` | Preview a runtime and data handoff. Switching is separate from releasing code. |
| `varavu debug ci --watch 5` | Watch runners, recent builds, containers and Portainer. Add `--json` for scripts. |
| `varavu ci logs buildkitd -f` | Follow the Compose builder. Use `ci logs sync` for deployment activity. |

## One workflow, two operations

GitHub Actions lists both operations under **Application images**. The CLI supplies the operation and attempt for you. For a manual run on GitHub, choose master and set these inputs.

| Operation | Inputs | Result |
|---|---|---|
| `build` (default) | Pick a service or `all`. Leave the build ID and attempt empty. | Images and a digest artifact |
| `deploy` | Supply a successful build ID and its attempt number. The service field is ignored. | Manifest PR for the complete batch |

The separate **Infrastructure images** workflow maintains base and support images. Select `verify-registry-gc` for a scan without publishing.

## What happens after merge?

* K3s uses Argo CD to reconcile the pinned images when the cluster is online.
* During a CI session the Fedora timer reads merged manifests about every two minutes. It updates running Compose services and stages images for stopped installations. It retries failed syncs. A later session can catch up on a previously approved merge.
* OCI receives the three backend images and the router. Local GPU OCR runs on Fedora. Image releases leave databases, uploads and CPU floor services alone.

A successful detection-only run has no deployable artifact. Artifacts expire after three days. Registry cleanup may remove images sooner. If the artifact or image is unavailable, build again and select the new ID. A rerun replaces the selectable attempt. Preview again after a rerun.

## Command changes

| Previous command | Use now |
|---|---|
| `varavu ci build SERVICE` | `varavu build SERVICE` |
| `varavu oci deploy SERVICE` | `varavu build SERVICE`, then `varavu deploy RUN_ID` when ready |
| `varavu oci sync-images` | Use `varavu deploy RUN_ID` for a release. Merged image sync is automatic during a session. |
| `varavu oci deploy frontend` | `varavu web build` creates `frontend/dist`. `varavu web publish` uploads the existing bundle to Cloudflare. |
| `varavu oci deploy ocr` | `varavu modal publish` publishes the hosted OCR worker. |
| `varavu oci deploy grafana` | `varavu grafana sync --oci-only` |

For diagnostics, switching and recovery see [the runtime guide](shared-runtime.md). For the shared dashboard see [Portainer](portainer.md).
