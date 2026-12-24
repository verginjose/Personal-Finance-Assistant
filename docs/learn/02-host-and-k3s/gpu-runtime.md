[Understand Varavu](../README.md) / [Host and K3s](README.md) / [Previous · Volumes, `local-path` PVCs, and backups](volumes-and-storage.md) · [Next · Application layer](../03-app/README.md)

# How does K3s pass the laptop's single NVIDIA GPU into `ocr-service` (and what happens without one)?

Standard Kubernetes containers cannot see host GPU (Graphics Processing Unit) hardware or CUDA (Compute Unified Device Architecture) libraries. Giving `ocr-service` access to the laptop's single NVIDIA GPU requires **three host-to-cluster links** working in sequence: the Fedora NVIDIA kernel driver + `nvidia-container-toolkit`, a K3s-specific `containerd` runtime template (`config.toml.tmpl`) that wires in the `nvidia` runtime, and the `nvidia-device-plugin` DaemonSet in `kube-system` that advertises `nvidia.com/gpu: 1` to `kube-scheduler`. Because the laptop only has **one** GPU and `ocr-service` mounts a `ReadWriteOnce` model cache, updates must release the GPU before starting a replacement pod.

```mermaid
flowchart TB
  subgraph Host["Fedora laptop host"]
    Driver["NVIDIA Linux kernel driver (/dev/nvidia0, /dev/nvidiactl)"]
    CTK["nvidia-container-toolkit (nvidia-ctk)"]
    Tmpl["/var/lib/rancher/k3s/agent/etc/containerd/config.toml.tmpl (runtimes.nvidia = default)"]
    CTRD["K3s containerd (generates config.toml from .tmpl on start)"]
  end

  subgraph K8s["K3s cluster"]
    DevPlugin["nvidia-device-plugin DaemonSet (kube-system)"]
    Sched["kube-scheduler (sees allocatable nvidia.com/gpu: 1)"]
    OCR["ocr-service Rollout (replicas: 1, maxSurge: 0, limits: nvidia.com/gpu: 1)"]
  end

  Driver --> CTK
  CTK -->|"copied from /etc/containerd/conf.d/99-nvidia.toml if v3"| Tmpl
  Tmpl --> CTRD
  CTRD --> DevPlugin
  DevPlugin -->|"registers extended resource"| Sched
  Sched -->|"binds /dev/nvidia0 + CUDA libs into container"| OCR
```

Notice the exact chain of responsibility: the NVIDIA **container runtime** (`containerd` + `nvidia-container-toolkit`) injects `/dev/nvidia*` devices and driver userspace libraries into containers, while the **device plugin** (`nvidia-device-plugin`) tells Kubernetes how many GPUs exist on the node and guarantees exclusive allocation so two pods cannot claim the same GPU simultaneously.

## The `nvidia-ctk` + containerd v3 pitfall on K3s

Both [k8s/setup-k3s-nvidia.sh](../../../k8s/setup-k3s-nvidia.sh) and [k8s/README.md](../../../k8s/README.md) highlight a real Fedora/K3s trap:

1. K3s auto-generates `/var/lib/rancher/k3s/agent/etc/containerd/config.toml` every time `k3s.service` starts—unless a custom template exists at `/var/lib/rancher/k3s/agent/etc/containerd/config.toml.tmpl`.
2. Running `nvidia-ctk runtime configure --runtime=containerd --set-as-default --config=/var/lib/rancher/k3s/agent/etc/containerd/config.toml.tmpl` with **containerd config v3** often writes a complete config drop-in to `/etc/containerd/conf.d/99-nvidia.toml` instead of editing the `--config` target.
3. K3s's embedded `containerd` does **not** read `/etc/containerd/conf.d/`.
4. `setup-k3s-nvidia.sh` checks whether `runtimes.nvidia` actually landed in `config.toml.tmpl`; if not, it copies `/etc/containerd/conf.d/99-nvidia.toml` directly into `config.toml.tmpl` and restarts `k3s.service`.

After `k3s.service` restarts with the NVIDIA runtime registered, installing the upstream `nvidia-device-plugin` DaemonSet (`v0.17.0` in [k8s/README.md](../../../k8s/README.md)) advertises `"nvidia.com/gpu": "1"` in the node's `status.allocatable`.

## How `ocr-service` uses and protects the single GPU

Look at [k8s/apps/ocr-service.yaml](../../../k8s/apps/ocr-service.yaml) and [argocd/rollouts/README.md](../../../argocd/rollouts/README.md):

| Setting | Value in `ocr-service.yaml` | Why it is set this way |
|---|---|---|
| `resources.limits` | `nvidia.com/gpu: 1`, `cpu: "4"`, `memory: 6Gi` | Claims the laptop's sole GPU; Kubernetes extended resources (`nvidia.com/gpu`) must be integers and automatically equal requests |
| `FLAGS_fraction_of_gpu_memory_to_use` | `"0.65"` | Caps PaddlePaddle's VRAM allocation at 65% so desktop compositing and driver buffers do not hit GPU OOM |
| `NVIDIA_VISIBLE_DEVICES` / `NVIDIA_DRIVER_CAPABILITIES` | `all` / `compute,utility` | Exposes compute CUDA + `nvidia-smi` utility inside the container |
| `replicas` & Rollout `strategy` | `replicas: 1`; `canary: {maxSurge: 0, maxUnavailable: 1}` | Releases the only GPU and the `ReadWriteOnce` `paddle-model-cache` PVC **before** scheduling the replacement pod; `terminationGracePeriodSeconds: 5` speeds up release |
| `tolerations` | `key: nvidia.com/gpu`, `operator: Exists`, `effect: NoSchedule` | Allows scheduling even if a GPU taint is later placed on the node |
| Idle model unloading | Unloads model subprocess after 5 idle minutes (per [k8s/RUNBOOK.md](../../../k8s/RUNBOOK.md)) | Frees GPU VRAM and lets the laptop GPU sleep between receipts while keeping the RabbitMQ consumer pod online (`replicas: 1`) |
| Host GPU temperature monitoring | Optional `gpu-temperature.conf` drop-in on `varavu-laptop-metrics.service` | Checks `/sys/bus/pci/devices/*/power/runtime_status == "active"` before calling `nvidia-smi`, so telemetry never wakes an idle GPU |

## Optional / no-GPU / `kind` / CPU fallback behavior

- **Automatic skip in `./k8s/apply.sh`:** When no node advertises `nvidia.com/gpu`, `apply.sh` skips `apps/ocr-service.yaml` automatically (override with `--with-ocr` or `--skip-ocr`).
- **Running OCR on CPU:** Remove `nvidia.com/gpu: 1` from `resources.limits` and set `FLAGS_fraction_of_gpu_memory_to_use: "0"` in `ocr-service-config`; PaddlePaddle falls back to CPU inference (significantly slower).
- **`kind` limitation:** As noted in [k8s/README.md](../../../k8s/README.md), `kind` cannot pass a host NVIDIA GPU into its node container, so `kind` clusters always fall into the no-GPU path.
- **Home-safe thermal pause:** With `k8s/home-safe/` enabled (`PFA_HOME_SAFE=true`), `ocr-service` checks `pfa:home-safe:thermal` in Redis before starting a new RabbitMQ delivery; an in-progress receipt finishes while new bill uploads return `503` with `Retry-After` until the laptop cools down.

> **Runtime facts requiring live host/cluster verification:** Your laptop's exact NVIDIA GPU model, VRAM size, Fedora driver version, whether `nvidia-device-plugin` is running, and current GPU utilization/temperature must be inspected live on the host or inside the `ocr-service` pod.

## Worked example: upgrading `ocr-service` on a single-GPU node

1. You change Python code in `ocr-service/app/` and push to `master`. CI builds only the thin application layer on top of the pre-built `finance/ocr-base` CUDA image (rebuilt manually only via `./k8s/start.sh --build-ocr-base` when `requirements.txt` changes) and bumps the digest in `k8s/apps/ocr-service.yaml`.
2. Argo CD syncs the `Rollout`. Because `maxSurge: 0` and `maxUnavailable: 1`, Argo Rollouts terminates the existing `ocr-service` pod first (`SIGTERM`, 5s grace period), requeuing any unfinished RabbitMQ message.
3. Once the old pod exits, both `nvidia.com/gpu: 1` and `paddle-model-cache` become free.
4. `kube-scheduler` schedules the new `ocr-service` pod onto `jose-fedora`, `startupProbe` (`/health`, up to ~5.5 min) allows PaddleOCR to initialize from the cached PVC, and `readinessProbe` (`/ready`) confirms the RabbitMQ consumer is listening on `ocr-jobs`.

## Realistic failure case: `ocr-service` stuck `Pending` or `nvidia-smi` missing inside pod

1. **`0/1 nodes are available: 1 Insufficient nvidia.com/gpu`:**
   - **Cause A:** `nvidia-device-plugin-daemonset` is not installed or crashed in `kube-system`, so `status.allocatable` has no `nvidia.com/gpu` key.
   - **Cause B:** Someone changed the rollout strategy to `maxSurge: 1` (or an orphaned `containerd-shim` after manual `systemctl stop k3s` is still holding the GPU), so the old pod occupies the sole GPU and the new pod can never schedule.
2. **Device plugin CrashLooping with `could not load NVML library`:**
   - **Cause:** `containerd` is still using `runc` instead of `runtimes.nvidia` because `nvidia-ctk` wrote `/etc/containerd/conf.d/99-nvidia.toml` instead of `/var/lib/rancher/k3s/agent/etc/containerd/config.toml.tmpl`, or `k3s.service` was not restarted after updating the template.

## Safe read-only verification commands

```bash
# 1. Verify host NVIDIA driver and K3s containerd NVIDIA template
nvidia-smi --query-gpu=name,driver_version,memory.total,memory.used,temperature.gpu --format=csv
sudo grep -n 'runtimes\.nvidia' /var/lib/rancher/k3s/agent/etc/containerd/config.toml.tmpl 2>/dev/null || true

# 2. Verify Kubernetes sees nvidia.com/gpu: 1 allocatable and device plugin is healthy
export KUBECONFIG="$HOME/.kube/k3s.yaml"
kubectl get nodes -o jsonpath='{.items[0].status.allocatable}{"\n"}'
kubectl -n kube-system get ds,pods -l name=nvidia-device-plugin-ds -o wide 2>/dev/null || \
  kubectl -n kube-system get pods | grep -i nvidia || true

# 3. Verify GPU visibility and consumer readiness inside the ocr-service pod
kubectl -n pfa get rollouts.argoproj.io ocr-service
kubectl -n pfa exec svc/ocr-service -c ocr-service -- nvidia-smi --query-gpu=memory.used,utilization.gpu --format=csv
kubectl -n pfa exec svc/ocr-service -c ocr-service -- wget -qO- http://127.0.0.1:8100/ready
```

Illustrative `status.allocatable` excerpt showing GPU registration:

```json
{"cpu":"16","ephemeral-storage":"...","memory":"...","nvidia.com/gpu":"1","pods":"110"}
```

---

Previous: [Volumes, `local-path` PVCs, and backups](volumes-and-storage.md) · Next: [Application layer](../03-app/README.md)
