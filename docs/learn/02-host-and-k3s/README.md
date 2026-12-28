[Understand Varavu](../README.md) / [Previous · NetworkPolicies](../01-network/network-policies.md) / Host and K3s / [Next · Fedora & systemd](fedora-systemd.md)

# How does a single Fedora laptop reliably host Varavu's Kubernetes cluster?

Varavu runs on a **single-node K3s cluster on Fedora Linux** with SELinux (Security-Enhanced Linux) enforcing, a consumer NVMe (Non-Volatile Memory Express) SSD, Wi-Fi networking, and one NVIDIA GPU (Graphics Processing Unit) dedicated to OCR (Optical Character Recognition). Turning a laptop into an always-on Kubernetes host requires solving problems cloud VMs (Virtual Machines) hide: preventing lid-close suspend, keeping the K3s node IP stable across Wi-Fi switches, hardening the single-server SQLite control plane, managing `containerd` and the Flannel/Istio CNI (Container Network Interface) chain, bounding CPU/RAM so builds and databases do not starve the desktop, persisting data across stops on `local-path` PVCs (PersistentVolumeClaims), and passing the host GPU into `ocr-service`.

```mermaid
flowchart TB
  subgraph Hardware["Fedora laptop hardware"]
    CPU["16 vCPU + RAM + NVMe SSD (LUKS/Btrfs)"]
    GPU["Single NVIDIA GPU (/dev/nvidia0)"]
    WiFi["Wi-Fi NIC + dummy0 (10.99.99.1/32)"]
  end

  subgraph HostOS["Fedora Linux + systemd"]
    Logind["systemd-logind (lid-close = ignore)"]
    Units["Host units: k3s-node-ip, varavu-laptop-metrics, website-probe, backup/restore timers, optional thermal-guard"]
    K3sSvc["k3s.service (API + scheduler + controller-manager + SQLite + kubelet + containerd)"]
  end

  subgraph Cluster["Single-node K3s cluster"]
    CNI["Flannel (cni0) + chained Istio CNI"]
    Storage["local-path-provisioner (/var/lib/rancher/k3s/storage)"]
    DevPlug["nvidia-device-plugin (nvidia.com/gpu: 1)"]
    NS["Namespaces: pfa (PSA baseline), pfa-system (PSA privileged), istio-system, argocd, argo-rollouts"]
  end

  Hardware --> HostOS
  K3sSvc --> CNI
  K3sSvc --> Storage
  GPU --> DevPlug
  CNI & Storage & DevPlug --> NS
```

Every Kubernetes workload in Varavu rests directly on these Fedora host primitives. `k3s.service` packages both the control plane (API server, controllers, scheduler, SQLite datastore) and the node agent (`kubelet`, `containerd`, `kube-proxy`, Flannel) into one binary supervised by `systemd`, while dedicated host units keep the node IP fixed, gather hardware/thermal telemetry, and back up PostgreSQL to `~/pfa-backups`.

## Repository defaults vs optional host features vs Compose

| Area | Repository default (K3s) | Optional in repo | Local Docker Compose (`docker-compose.yml`) |
|---|---|---|---|
| **Node runtime** | Single-node K3s on Fedora (`setup-k3s-nvidia.sh`) | `kind` (no GPU, no bundled Traefik) | Host Docker daemon (`finance-network` bridge) |
| **Application scaling & admission** | `k8s/apps/` (Auth/Command/Query 2 replicas; Frontend/OCR 1 replica) | `k8s/home-safe/` overlay (1 replica each, tighter DB pools, Redis thermal admission + `varavu-thermal-guard.service`) | 1 container per service, no Rollouts |
| **GPU / OCR** | `ocr-service` requests `nvidia.com/gpu: 1` | `./k8s/apply.sh --skip-ocr` or CPU fallback (`FLAGS_fraction_of_gpu_memory_to_use=0`) | Optional GPU compose config |
| **Host telemetry & backups** | Installed via `k8s/host/install-laptop-metrics.sh` & `install-backup.sh` | `--gpu-temperature` systemd drop-in (`gpu-temperature.conf`) | Not used |
| **Control-plane hardening** | Opt-in host script `scripts/harden-k3s-host.py --apply` (Secretbox encryption, audit log, kubelet `seccompDefault`) | Base K3s install before running script | N/A |

## Reading order

Read these nine guides from the Linux host OS upward to container runtimes, scheduling, rollouts, storage, and GPU acceleration:

1. [Fedora host and systemd units](fedora-systemd.md) — Lid-close handling, SELinux labeling, inotify sysctls, and every Varavu system and user `systemd` unit/timer under `k8s/host/`.
2. [Node IP (`dummy0`) and host routing](node-ip-and-routing.md) — Why `k3s-node-ip.service` anchors K3s to `10.99.99.1/32` before `k3s.service` starts, and how host loopback NodePorts work.
3. [K3s control plane and start/stop lifecycle](k3s-control-plane.md) — Single-binary SQLite K3s internals, Secretbox hardening (`harden-k3s-host.py`), kubeconfig layout, and why `./stop.sh --yes --all` must reap `containerd-shim`s.
4. [containerd, registries, and Pod Security Admission](containerd-and-pods.md) — How K3s `containerd` pulls digest-pinned images over mTLS from `127.0.0.1:30500`, why `pfa` enforces `baseline` PSA while `pfa-system` runs `privileged`, and the custom BuildKit seccomp profile.
5. [CNI chaining and Flannel](cni-and-flannel.md) — How K3s's Flannel CNI sets up `cni0`/`flannel.1` and how `istio-cni-node` chains onto it without privileged pod init containers.
6. [Scheduling, requests, limits, and `home-safe`](scheduling-and-limits.md) — CPU/memory budgets across the 16-vCPU laptop, `GOMEMLIMIT`, OOMKill boundaries, and how `k8s/home-safe/` throttles concurrency and pool sizes.
7. [Probes, lifecycle hooks, and Argo Rollouts](probes-and-rollouts.md) — Startup/readiness/liveness probes across Rust, Nginx, PostgreSQL, RabbitMQ (`postStart` + Erlang CLI CPU), and blue-green/canary rollouts with Prometheus `AnalysisTemplate` gates.
8. [Volumes, `local-path` PVCs, and backups](volumes-and-storage.md) — Every PVC under `/var/lib/rancher/k3s/storage`, shared `/srv/varavu/` mounts, `fsGroupChangePolicy: OnRootMismatch`, `emptyDir` mounts for read-only root filesystems, and automated `pg_dump` + rootless Podman restore verification.
9. [Linux bind mounts, SELinux confinement, `flock`, and `renameat2`](linux-storage-and-atomicity.md) — How kernel bind mounts (and why `findmnt` beats `Path.is_mount()`), custom SELinux container domains (`varavu_portainer.te`), advisory `flock` locks, and atomic `renameat2(RENAME_EXCHANGE)` swaps protect shared storage without disabling host security.
10. [NVIDIA GPU runtime and OCR scheduling](gpu-runtime.md) — `nvidia-ctk` containerd v3 template pitfall, `nvidia-device-plugin`, `nvidia.com/gpu: 1` scheduling, `maxSurge: 0` GPU release during updates, and CPU/no-GPU fallback.

## Prerequisites and related runbooks

- Read [Section 01 · Network](../01-network/README.md) for the packet and service-mesh layers sitting on top of this host.
- Operational procedures live in [k8s/START-STOP.md](../../../k8s/START-STOP.md), [k8s/RUNBOOK.md](../../../k8s/RUNBOOK.md), [k8s/README.md](../../../k8s/README.md), [k8s/home-safe/README.md](../../../k8s/home-safe/README.md), and [argocd/rollouts/README.md](../../../argocd/rollouts/README.md).
- Live host facts (kernel version, exact disk usage on `/var/lib/rancher/k3s`, active systemd units, GPU model/driver version, and whether `harden-k3s-host.py` has been applied) must be verified on the Fedora machine itself.

## Quick worked orientation

When you run `./start.sh` after booting the Fedora laptop, `k3s-node-ip.service` has already configured `dummy0` (`10.99.99.1/32`), `k3s.service` starts the control plane and `containerd`, existing `local-path` PVCs remount PostgreSQL/Redis/MinIO/Registry/OCR caches in place, `finance-deployment.py restore` brings workloads up, `backup-postgres.sh --if-overdue` checks whether a noon/midnight dump was missed while powered off, and local UI port-forwards open automatically.

## Common host failure check

If pods fail to start right after a reboot or OS update, check the host layer before debugging application code:

1. `systemctl is-active k3s-node-ip.service k3s.service` — is `dummy0` up and K3s active?
2. `kubectl get nodes -o wide` — is `INTERNAL-IP` still `10.99.99.1` and `STATUS` `Ready`?
3. `kubectl get node -o jsonpath='{.items[0].status.allocatable}'` — is `nvidia.com/gpu: "1"` advertised?
4. `df -h / /var/lib/rancher/k3s` — did disk pressure trigger kubelet eviction?

## Read-only orientation commands

```bash
export KUBECONFIG="$HOME/.kube/k3s.yaml"
systemctl status k3s-node-ip.service k3s.service --no-pager -l | head -n 30
kubectl get nodes -o wide
kubectl -n pfa get pvc
kubectl -n pfa get rollouts.argoproj.io,deploy,sts
```

---

Previous: [Kubernetes NetworkPolicies](../01-network/network-policies.md) · Next: [Fedora host and systemd units](fedora-systemd.md)
