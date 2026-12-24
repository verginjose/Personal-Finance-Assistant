[Understand Varavu](../README.md) / [Host and K3s](README.md) / [Previous · K3s control plane](k3s-control-plane.md) · [Next · CNI chaining and Flannel](cni-and-flannel.md)

# How does K3s `containerd` pull images from the in-cluster registry and enforce Pod Security?

K3s does **not** use the host Docker daemon or Docker's image store (`/var/lib/docker`). Instead, K3s runs its own embedded **`containerd`** daemon storing compressed image blobs and unpacked container snapshots under `/var/lib/rancher/k3s/agent/containerd/`. Every application manifest in `k8s/apps/` references a digest-pinned image on `127.0.0.1:30500/finance/<service>:<sha>@sha256:<digest>`, pulled over mutually authenticated TLS (mTLS) from the in-cluster OCI (Open Container Initiative) registry—while Pod Security Admission (PSA), read-only root filesystems, dropped Linux capabilities, and seccomp profiles constrain what each container process can do once started.

```mermaid
flowchart LR
  subgraph CI["Build & push inside cluster"]
    Runner["ci-runner (pfa)"] -->|"mTLS :1234 (CI CA)"| BK["buildkitd (pfa-system, rootless + seccomp)"]
    BK -->|"TLS :5001 (no registry cred)"| RProxy["registry-proxy (pfa, push-only guard)"]
    RProxy -->|"mTLS :5000 (registry-client CA)"| Reg["registry pod (pfa, PVC registry-data 50Gi)"]
  end

  subgraph HostPull["Host containerd image pull"]
    Kubelet["kubelet (host)"] -->|"CRI PullImage 127.0.0.1:30500/..."| CTRD["k3s containerd (reads /etc/rancher/k3s/registries.yaml)"]
    CTRD -->|"HTTPS + client.cert on 127.0.0.1:30500"| NP["NodePort 30500 -> registry:5000"]
    NP --> Reg
  end

  subgraph Sandbox["Pod execution & PSA"]
    CTRD -->|"creates pod sandbox + containers"| AppPod["pfa pods (PSA: enforce baseline, warn/audit restricted)"]
    CTRD -->|"host-access daemons"| SysPod["pfa-system pods (PSA: privileged + Localhost seccomp)"]
  end
```

Because `containerd` runs on the host outside the pod network, it cannot resolve `registry.pfa.svc.cluster.local`. Instead, [k8s/ci/setup-registry.sh](../../../k8s/ci/setup-registry.sh) installs `/etc/rancher/k3s/registries.yaml` and copies the dedicated `registry-client` keypair into `/etc/rancher/k3s/registry-certs/`, teaching `containerd` to dial `https://127.0.0.1:30500` over the `registry` `NodePort` Service.

## Why images cost disk twice and how digest pinning works

- **Registry PVC vs `containerd` store:** The in-cluster registry stores compressed, content-addressed layers in `/var/lib/rancher/k3s/storage/pvc-*_pfa_registry-data` (50 GiB PVC, [k8s/ci/registry.yaml](../../../k8s/ci/registry.yaml)). When `kubelet` pulls an image, `containerd` copies the compressed blobs **and** unpacks overlayfs snapshots into `/var/lib/rancher/k3s/agent/containerd/`. As [k8s/README.md](../../../k8s/README.md) notes, each deployed image therefore occupies disk in both places, and deleting tags from the registry only frees space once garbage collection (`k8s/ci/registry-gc.sh` or the hourly `registry-gc` CronJob) runs.
- **Digest pinning + `imagePullPolicy: IfNotPresent`:** Every application image (e.g., `127.0.0.1:30500/finance/query-service:<sha>@sha256:...`) and every external runtime image (`postgres`, `redis`, `minio`, `prometheus`, `grafana`, `victorialogs`, `busybox`, `python`, `cloudflared`, `node-exporter`) is pinned by immutable SHA-256 digest. That makes `imagePullPolicy: IfNotPresent` both deterministic (a tag can never silently drift) and offline-friendly (pods restart from local `containerd` cache without re-pulling).
- **Offline fallback (`build-images.sh`):** If you ever build images locally with Docker instead of in-cluster BuildKit, `docker save ... | sudo k3s ctr images import -` imports tarballs directly into K3s's `k8s.io` containerd namespace.

## Pod Security Admission: `pfa` (`baseline`) vs `pfa-system` (`privileged`)

Varavu splits workloads across two namespaces specifically so security exemptions stay tightly isolated:

| Namespace | PSA labels | Why workloads live here | Notable hardening inside containers |
|---|---|---|---|
| `pfa` ([k8s/00-namespace.yaml](../../../k8s/00-namespace.yaml)) | `enforce: baseline`, `warn: restricted`, `audit: restricted` | All 6 app services, databases, Redis, RabbitMQ, MinIO, Prometheus, Grafana, VictoriaLogs, `cloudflared`, CI runner, registry | `allowPrivilegeEscalation: false`, `capabilities.drop: ["ALL"]`, `seccompProfile: RuntimeDefault`, `automountServiceAccountToken: false` (except Prometheus/Vector), `readOnlyRootFilesystem: true` on apps/Prometheus/Grafana/VictoriaLogs/cloudflared; Rust services run as UID/GID `65534` (`nobody`), Nginx runs as UID `101` adding only `NET_BIND_SERVICE` |
| `pfa-system` ([k8s/system/00-namespace.yaml](../../../k8s/system/00-namespace.yaml)) | `enforce: privileged`, `warn: privileged`, `audit: privileged` | Only three reviewed host/build daemons that `baseline` rejects: `vector` (hostPath `/var/log/pods`), `laptop-metrics` (read-only host `/proc` & `/sys` counters), and `buildkitd` (SELinux `spc_t` + custom Localhost seccomp) | `laptop-metrics` still runs non-root (`65534`), read-only rootfs, `drop: [ALL]`, no hostNetwork/hostPID; `buildkitd` runs as UID `1000` with a custom seccomp deny-list at `/var/lib/kubelet/seccomp/profiles/buildkitd.json` ([k8s/system/seccomp/README.md](../../../k8s/system/seccomp/README.md)) |

Two intentional exceptions in `pfa` are documented directly in the manifests:
1. **`ocr-service` stays UID `0` (root)** because PaddleOCR writes under `/root/.paddleocr` and the CUDA stack expects a root home, though it still enforces `readOnlyRootFilesystem: true`, `allowPrivilegeEscalation: false`, `capabilities.drop: ["ALL"]`, and `RuntimeDefault` seccomp ([k8s/apps/ocr-service.yaml](../../../k8s/apps/ocr-service.yaml)).
2. **Short-lived `volume-permissions` / `fix-perms` `initContainer`s** on MinIO, RabbitMQ, and BuildKit run briefly as UID `0` with only `[CHOWN, FOWNER, DAC_OVERRIDE]` to hand root-owned `local-path` directories over to the non-root main container.

## Worked example: how a new `command-service` image reaches a running pod

1. You push a Rust change under `command-service/` to `master`.
2. `ci-runner` submits the Dockerfile build to `buildkitd.pfa-system.svc.cluster.local:1234` over mTLS.
3. `buildkitd` pulls Cargo crates via `cargo-proxy:8443` and pushes the new image through `registry-proxy:5001` into `registry:5000`, outputting the immutable digest.
4. The workflow updates `k8s/apps/command-service.yaml` with `127.0.0.1:30500/finance/command-service:<sha>@sha256:<digest>` and commits it.
5. Argo CD syncs the `Rollout`; `kubelet` asks `containerd` to pull that exact digest from `https://127.0.0.1:30500` using `/etc/rancher/k3s/registries.yaml` client certs; `containerd` verifies the digest, unpacks the snapshot, and launches `command-service` as UID `65534` alongside its `istio-proxy` sidecar.

## Realistic failure case: `ImagePullBackOff` on `127.0.0.1:30500/...` after a host reset

- **Symptom:** New or updated pods stall in `ImagePullBackOff` with `x509: certificate signed by unknown authority`, `remote error: tls: certificate required`, or `http: server gave HTTP response to HTTPS client` when pulling from `127.0.0.1:30500`.
- **Root cause:** Either `/etc/rancher/k3s/registries.yaml` or `/etc/rancher/k3s/registry-certs/{ca.crt,client.cert,client.key}` is missing/out of sync with the `ci-tls-registry` Secret, or K3s was not restarted after `setup-registry.sh` updated `registries.yaml` (K3s only reads `registries.yaml` on daemon startup).
- **Also watch for:** On `buildkitd` in `pfa-system`, if `/var/lib/kubelet/seccomp/profiles/buildkitd.json` was not installed on the Fedora node, `buildkitd` fails at `CreateContainerConfigError` before even starting.

## Safe read-only verification commands

```bash
# 1. Inspect K3s containerd registry mirror/mTLS config on the host
sudo cat /etc/rancher/k3s/registries.yaml 2>/dev/null || true
ls -la /var/lib/kubelet/seccomp/profiles/buildkitd.json 2>/dev/null || true

# 2. Verify the in-cluster registry answers mTLS on 127.0.0.1:30500
curl --cacert .certs/ca.crt --cert .certs/client.crt --key .certs/client.key \
  -fsS https://127.0.0.1:30500/v2/_catalog

# 3. List images currently cached in K3s containerd (read-only)
sudo k3s ctr images ls | grep '127.0.0.1:30500/finance/' | head -n 15

# 4. Verify PSA namespace labels and deployed image digests
export KUBECONFIG="$HOME/.kube/k3s.yaml"
kubectl get ns pfa pfa-system --show-labels
kubectl -n pfa get rollouts.argoproj.io,deploy -o custom-columns='NAME:.metadata.name,IMAGE:.spec.template.spec.containers[0].image'
```

---

Previous: [K3s control plane and start/stop lifecycle](k3s-control-plane.md) · Next: [CNI chaining and Flannel](cni-and-flannel.md)
