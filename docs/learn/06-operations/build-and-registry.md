[Understand Varavu](../README.md) / [Operations](README.md) / [Previous · Section overview](README.md) / [Next · GitHub Actions](github-actions.md)

# How do in-cluster BuildKit, the mTLS proxies, and the private registry build and store images?

Varavu builds all six service container images inside the local K3s cluster without mounting a Docker socket or running a privileged runner. Instead, a self-hosted runner calls an **on-demand rootless BuildKit daemon** (`pfa-system/buildkitd`) over mutual Transport Layer Security (mTLS), BuildKit pulls Rust crates through `cargo-proxy` and pushes images through `registry-proxy`, and host `containerd` pulls the resulting images over mTLS from loopback NodePort `127.0.0.1:30500`.

This architecture separates privileges across four narrow identities so a compromised build step cannot exfiltrate credentials, access the internet directly, overwrite base images, or delete registry manifests.

```mermaid
flowchart LR
  Runner["ci-runner (pfa)\nSecret: ci-tls-client"] -->|"mTLS :1234\n(CI CA)"| BK["buildkitd (pfa-system)\nno internet egress\n40 Gi cache PVC"]
  BK -->|"HTTPS :8443\n(CI CA secret)"| Cargo["cargo-proxy (pfa)\n4 Gi PVC cache"]
  Cargo -->|"HTTPS GET only"| Crates["index.crates.io /\nstatic.crates.io"]
  BK -->|"HTTPS :5001\n(push 6 service repos only)"| RProxy["registry-proxy (pfa)\nSecret: ci-tls-registry-client"]
  RProxy -->|"mTLS :5000\n(registry-client CA)"| Reg["registry (pfa)\n50 Gi PVC, NodePort 30500"]
  Host["Host k3s containerd\n/etc/rancher/k3s/registry-certs"] -->|"mTLS 127.0.0.1:30500"| Reg
  GC["registry-gc CronJob\nSecret: ci-tls-registry-client"] -->|"mTLS :5000 + exec"| Reg
```

The diagram reflects [k8s/system/buildkit.yaml](../../../k8s/system/buildkit.yaml), [k8s/ci/registry.yaml](../../../k8s/ci/registry.yaml), [k8s/ci/registry-proxy.yaml](../../../k8s/ci/registry-proxy.yaml), [k8s/ci/cargo-proxy.yaml](../../../k8s/ci/cargo-proxy.yaml), and [k8s/ci/registry-gc-cron.yaml](../../../k8s/ci/registry-gc-cron.yaml). Live certificate expiry dates and PVC disk utilization require inspecting the cluster and host.

## Component roles and privilege boundaries

| Component | Namespace | Key security / resource design |
|---|---|---|
| `buildkitd` ([buildkit.yaml](../../../k8s/system/buildkit.yaml)) | `pfa-system` | Runs rootless (`uid 1000`), `replicas: 0` at rest (scaled on demand by [buildkit-demand.py](../../../k8s/ci/buildkit-demand.py)), `cpu: "2"`, `memory: 3Gi`, `max-parallelism = 1`, 40 GiB `local-path` PVC (`buildkit-cache`). Uses `--oci-worker-no-process-sandbox` + `--oci-worker-snapshotter=native`, SELinux `spc_t`, and node-local seccomp deny-list `profiles/buildkitd.json` (which is why it lives in `pfa-system`, outside `pfa`'s Baseline Pod Security Admission). Has **no** registry client key and **no** direct internet egress. |
| `registry-proxy` ([registry-proxy.yaml](../../../k8s/ci/registry-proxy.yaml)) | `pfa` | Unprivileged Nginx (`uid 101`, read-only rootfs) listening on TLS `:5001`. Holds `ci-tls-registry-client` on behalf of BuildKit and enforces method/path rules: `GET`/`HEAD` on `/v2/` (pulls including `base/*` and `finance/ocr-base`), `POST`/`PUT`/`PATCH` only on `/v2/finance/<six services>/(blobs|manifests)/`, `DELETE` only on `/blobs/uploads/` (cancel upload session). Never allows manifest or blob deletion. |
| `cargo-proxy` ([cargo-proxy.yaml](../../../k8s/ci/cargo-proxy.yaml)) | `pfa` | Unprivileged Nginx pull-through cache on TLS `:8443` with a 4 GiB PVC (`cargo-cache`, 60-day crate cache, 1-hour index cache). BuildKit verifies it using `--secret id=ci_ca,src=/certs/ca.crt`. |
| `registry` ([registry.yaml](../../../k8s/ci/registry.yaml)) | `pfa` | Custom patched `ghcr.io/verginjose/pfa-registry-os-patched@sha256:...` (`Recreate` strategy, 50 GiB PVC, NodePort `30500`, `delete.enabled: true`). Requires client certs signed by `registry-client-ca` (`clientcas: [/tls/client-ca.crt]`), intentionally rejecting the runner's BuildKit client cert. Uses `tcpSocket` probes because kubelet HTTP probes cannot present client certificates. |
| Host `containerd` | Host OS | Configured once via `sudo ./k8s/ci/setup-registry.sh`, copying `.certs/` into `/etc/rancher/k3s/registry-certs/` and writing `/etc/rancher/k3s/registries.yaml` for `127.0.0.1:30500`. Loopback avoids DHCP LAN IP drift. |

## On-demand builds and parallel concurrency

In [build-services.py](../../../k8s/ci/build-services.py):

- Only six service names are accepted: `auth-service`, `edge-router`, `command-service`, `query-service`, `frontend`, `ocr-service`.
- Ordinary services run with up to **2 concurrent `buildctl` requests** (`--jobs 2`) inside one workflow job, prefixing stdout with `[<service>]`. BuildKit itself serializes heavy execution via `max-parallelism = 1` and a 2-core / 3 GiB container cap so the laptop does not thermally throttle or OOM.
- `ocr-service` builds **alone** after the ordinary services finish because its CUDA/Python layers are much larger (~10 GB). Its heavy `finance/ocr-base` image is only rebuilt manually via `./k8s/start.sh --build-ocr-base`, not on every push.
- Base images (`base/rust`, `base/debian`, `base/nginx`) are mirrored into the local registry with `./k8s/ci/mirror-base-images.sh` so cold BuildKit caches pull over loopback. Outside the cluster, Dockerfiles default `BASE_IMAGE_REGISTRY` to `docker.io/library`, leaving local `docker compose build` unchanged.
- Every build writes `image-digests/<service>.json` and verifies a valid `sha256:<64 hex>` digest before succeeding.

## Cache pruning and registry garbage collection

Two separate cleanup mechanisms keep the 40 GiB BuildKit PVC and 50 GiB registry PVC from filling the laptop NVMe:

1. **BuildKit cache cleanup:** Because `buildkitd` scales to `0` when idle, the standalone [buildkit-prune-cron.yaml](../../../k8s/ci/buildkit-prune-cron.yaml) CronJob is checked in with **`suspend: true`**. Instead, [.github/workflows/build.yml](../../../.github/workflows/build.yml) runs `buildctl prune` right after all builds finish (while idle, releasing pull leases): it runs 3 passes of `description~=registry\.pfa\.svc\.cluster\.local:5000/finance/ocr-base` (since `maxPruneBatch = 10` and an image has ~16 layers, while carefully sparing `base/*` mirrors) plus a 60 GB backstop (`--keep-storage 61440`), then scales `buildkitd` back to `0`.
2. **Hourly registry garbage collection ([registry-gc-cron.yaml](../../../k8s/ci/registry-gc-cron.yaml) + [registry-gc.sh](../../../k8s/ci/registry-gc.sh)):** Runs at minute `:17` every hour (`17 * * * *`), using the `pfa-registry-gc-tools` helper image and a tightly scoped `registry-gc` Role:
   - First checks `kubectl -n pfa exec deploy/ci-runner -- pgrep -f Runner.Worker`. If a CI build is active, it defers cleanly to the next hour so a push never gets `405 Method Not Allowed`.
   - Runs `registry-gc.sh --retention-only --keep=2` on `finance/*` repositories only (never `base/*`). It inventories every image currently referenced by running pods in `pfa` and protects them even if older than the 2 newest tags, normalizes mixed timezones to UTC before sorting, and drops only tag links when two tags share one manifest digest.
   - Runs `registry garbage-collect --dry-run --delete-untagged` inside `deploy/registry`. If 0 blobs/manifests are eligible, it exits without touching the registry.
   - Otherwise, sets `REGISTRY_STORAGE_MAINTENANCE_READONLY={enabled: true}` on `deploy/registry` (a field explicitly ignored by Argo CD in [30-ci.yaml](../../../argocd/apps/30-ci.yaml)), waits for rollout, runs live `registry garbage-collect --delete-untagged`, and restores `{enabled: false}` inside an `EXIT` trap.

## Worked example: pushing `query-service` and `command-service` together

1. `detect` outputs `["command-service","query-service"]`.
2. `buildkit-demand.py start` patches `pfa-system/deployments/buildkitd/scale` to `replicas: 1` using the runner's short-lived projected token (600-second expiry, RBAC restricted to `buildkitd` only via [buildkit-control.yaml](../../../k8s/ci/buildkit-control.yaml)).
3. `build-services.py` starts two `buildctl` processes concurrently, pushing `registry-proxy.pfa.svc.cluster.local:5001/finance/command-service:<sha12>` and `.../finance/query-service:<sha12>`. `registry-proxy` validates the repository names and proxies them to `registry:5000` over mTLS.
4. After both digest JSON files are verified and uploaded as `image-digests-<attempt>`, the job prunes `ocr-base` layers and the final cleanup step scales `buildkitd` back to `0` (retaining its 40 GiB PVC cache).

## Realistic failure case: interrupted `registry-gc` leaves the registry read-only

If the `registry-gc` CronJob pod is forcefully killed (`SIGKILL` or node power loss) while `REGISTRY_STORAGE_MAINTENANCE_READONLY={enabled: true}` is set, the `EXIT` trap cannot run. Subsequent `buildctl` pushes fail with HTTP `405 Method Not Allowed`, and Argo CD will **not** fix it automatically because [30-ci.yaml](../../../argocd/apps/30-ci.yaml) ignores that env var during maintenance.

**Recovery:** Restore write mode with a single command (see [k8s/RUNBOOK.md](../../../k8s/RUNBOOK.md)):

```bash
kubectl -n pfa set env deploy/registry 'REGISTRY_STORAGE_MAINTENANCE_READONLY={enabled: false}'
kubectl -n pfa rollout status deploy/registry --timeout=120s
```

## Safe read-only verification

Run the build and registry-retention unit tests locally:

```bash
python3 -I -m unittest discover -s k8s/ci/tests -v
```

On the cluster/host, verify registry mTLS reachability, disk usage, and read-only flag without modifying anything:

```bash
curl --cacert .certs/ca.crt --cert .certs/client.crt --key .certs/client.key -fsS https://127.0.0.1:30500/v2/_catalog | jq .
kubectl -n pfa get deploy registry -o jsonpath='{.spec.template.spec.containers[0].env}'; echo
kubectl -n pfa exec deploy/registry -- du -sh /var/lib/registry
kubectl -n pfa-system get deploy buildkitd -o jsonpath='replicas={.spec.replicas} ready={.status.readyReplicas}{"\n"}'
```
