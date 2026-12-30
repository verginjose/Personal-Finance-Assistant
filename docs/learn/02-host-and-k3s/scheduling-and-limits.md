[Understand Varavu](../README.md) / [Host and K3s](README.md) / [Previous · CNI chaining and Flannel](cni-and-flannel.md) · [Next · Probes, hooks, and Argo Rollouts](probes-and-rollouts.md)

# How does Kubernetes schedule workloads and bound CPU/memory on Varavu's 16-vCPU laptop?

On a single-node laptop that also runs your desktop environment, Kubernetes `kube-scheduler` still checks every pod's **resource `requests`**, `nodeSelector`, and **tolerations** before admitting it to `jose-fedora`, while Linux **cgroups v2** enforces every container's **`limits`** (CPU quota throttling and hard memory OOMKill). Varavu explicitly right-sizes its Rust, Go, database, and CI workloads—leaving CPU cores for the desktop and preventing thermal throttling—and provides an opt-in `k8s/home-safe/` overlay that tightens replica counts, database pools, Tokio worker threads, and thermal admission for sustained multi-user traffic on laptop hardware.

```mermaid
flowchart TB
  subgraph Scheduler["kube-scheduler admission (uses requests + tolerations)"]
    Req["Sum of pod CPU/RAM requests + nvidia.com/gpu: 1"] --> Fit{"Fits node allocatable?"}
    Fit -->|"Yes"| Bound["Pod scheduled to jose-fedora"]
    Fit -->|"No (e.g., no GPU or RAM exhausted)"| Pending["Pod stays Pending"]
  end

  subgraph Runtime["Runtime enforcement (Linux cgroups v2 + Go/Erlang/PG tuning)"]
    Bound --> CPU["CPU limit -> CFS quota throttling (e.g., buildkitd 2 cores, postgres-primary 6 cores)"]
    Bound --> Mem["Memory limit -> kernel OOMKill if working set exceeds limit"]
    Mem --> Soft["Soft runtime caps stay below cgroup limit (GOMEMLIMIT, RabbitMQ 0.7 watermark, VictoriaLogs 60%)"]
  end

  subgraph HomeSafe["Optional k8s/home-safe overlay + varavu-thermal-guard"]
    TG["Fedora thermal guard (CPU/GPU/NVMe/RAM/swap -> Redis 12s TTL)"] -->|"normal 50 / warm 25 / hot 10 RPS"| AuthHS["auth-service + ocr-service (PFA_HOME_SAFE=true)"]
  end
```

`requests` govern **scheduling** (whether a pod fits on the node), whereas `limits` govern **runtime isolation** (how much CPU a container can burst to and the memory ceiling where the kernel OOM-kills it). Several workloads add application-level soft caps below their cgroup memory limit so garbage collectors or memory allocators reclaim memory gracefully instead of tripping an abrupt OOMKill.

## Resource budgets across Varavu's manifests

All numbers below come directly from the checked-in manifests (`k8s/apps/`, `k8s/infrastructure/`, `k8s/system/`, `k8s/optional/`, `k8s/ci/`):

| Workload | Default replicas | CPU request / limit | Memory request / limit | Notable tuning in manifest |
|---|---|---|---|---|
| `frontend` | 1 (Rollout) | `25m` / `250m` | `32Mi` / `128Mi` | Nginx static + reverse proxy |
| `edge-router` | 1 (Deployment) | `50m` / `1` | `32Mi` / `256Mi` | `GOMEMLIMIT=192MiB` keeps Go heap below `256Mi` cgroup limit under 500-user load |
| `auth-service` | 2 (Rollout; `1` in `home-safe`) | `150m` / `4` | `32Mi` / `256Mi` | Rust binary; BCrypt login bursts use up to 4 cores |
| `command-service` | 2 (Rollout) | `250m` / `3` | `64Mi` / `512Mi` | Write path capped at 3 of 16 vCPUs to keep desktop responsive |
| `query-service` | 2 (Rollout; `1` in `home-safe`) | `250m` / `3` | `64Mi` / `256Mi` | Rust idles ~2 MiB; `DB_MAX_CONNECTIONS=50` default (`8` + `3` primary in `home-safe`) |
| `ocr-service` | 1 (Rollout) | `500m` / `4` | `1Gi` / `6Gi` + `nvidia.com/gpu: 1` | Toleration for `nvidia.com/gpu:NoSchedule`; unloads model after 5 idle minutes |
| `postgres-primary` | 1 (StatefulSet) | `500m` / `6` | `1Gi` / `4Gi` | `shared_buffers=512MB`, `max_connections=200`, `synchronous_commit=off` |
| `postgres-replica` | 1 (StatefulSet) | `250m` / `3` | `512Mi` / `3Gi` | `shared_buffers=512MB`, `max_connections=200` (must be >= primary) |
| `redis` | 1 (StatefulSet) | `100m` / `500m` | `128Mi` / `256Mi` | Single AOF instance (`--appendonly yes`) |
| `rabbitmq` | 1 (StatefulSet) | `50m` / `500m` | `256Mi` / `1Gi` | `vm_memory_high_watermark.relative = 0.7`, `paging_ratio = 0.5`, `RABBITMQ_CTL_ERL_ARGS="+S 1:1 +A 2"` |
| `minio` | 1 (StatefulSet) | `100m` / `500m` | `128Mi` / `256Mi` | Chainguard MinIO serving `receipts` and `profiles` buckets |
| `victorialogs` | 1 (StatefulSet) | `20m` / `500m` | `64Mi` / `256Mi` | `-memory.allowedPercent=60`, `-retentionPeriod=7d` |
| `prometheus` | 1 (Deployment) | `100m` / `500m` | `256Mi` / `512Mi` | `GOMEMLIMIT=384MiB` (+ `workload-state` container `5m/100m`, `24Mi/96Mi`) |
| `grafana` | 1 (Deployment) | `100m` / `500m` | `256Mi` / `768Mi` | `GF_DATABASE_WAL=true` reduces SQLite write amplification on Btrfs/NVMe |
| `cloudflared` (optional) | 1 (Deployment) | `10m` / `200m` | `32Mi` / `256Mi` | Raised from `128Mi` after an observed reconnect OOMKill |
| `buildkitd` (`pfa-system`) | 0 idle (scaled on build) | `500m` / `2` | `1Gi` / `3Gi` | `max-parallelism = 1`, capped at 2 cores to avoid laptop thermal throttling |
| `laptop-metrics` (`pfa-system`) | 1 (DaemonSet) | `10m` / `100m` | `24Mi` / `64Mi` | `nodeSelector: {kubernetes.io/os: linux}` |

Remember that every Istio-injected pod also runs an `istio-proxy` (Envoy) sidecar container with its own requests/limits in addition to the application container listed above.

## Default `k8s/apps/` vs optional `k8s/home-safe/` overlay

[k8s/home-safe/kustomization.yaml](../../../k8s/home-safe/kustomization.yaml) and [k8s/home-safe/README.md](../../../k8s/home-safe/README.md) define an opt-in Kustomize overlay designed for running Varavu safely under load on laptop thermals:

- **Reduced replicas and thread pools:** Patches `auth-service` and `query-service` to `replicas: 1`, sets `TOKIO_WORKER_THREADS=2` on Auth, Command, and Query, and tightens PostgreSQL pools (`DB_MAX_CONNECTIONS`: Auth `5`, Command `10`, Query `8` + `DB_PRIMARY_MAX_CONNECTIONS=3`).
- **Thermal-aware rate limiting (`PFA_HOME_SAFE=true`):** Paired with `varavu-thermal-guard.service` (which samples CPU, GPU, NVMe, available RAM, and swap-out every 3 seconds and writes `pfa:home-safe:thermal` to Redis with a 12-second TTL):
  - **Normal:** 50 RPS public budget
  - **Warm / recovery:** 25 RPS (requires 3 minutes of cool valid samples to step up)
  - **Hot / stale telemetry (missing key):** 10 RPS, and analytics + OCR submissions return `503` with `Retry-After` while `ocr-service` pauses new RabbitMQ deliveries.

## Worked example: why `GOMEMLIMIT` and `vm_memory_high_watermark` prevent surprise OOMKills

Kubernetes kills a container (`OOMKilled`, exit code `137`) the moment its **working set memory** (`container_memory_working_set_bytes`) crosses `limits.memory`. Go's default garbage collector targets a percentage of live heap and can overshoot a small container limit during burst traffic. Setting `GOMEMLIMIT=192MiB` on `edge-router` (limit `256Mi`) and `GOMEMLIMIT=384MiB` on `prometheus` (limit `512Mi`) instructs Go's runtime to run GC aggressively before hitting the kernel cgroup ceiling. Likewise, RabbitMQ reads the `1Gi` cgroup limit and triggers flow control at `0.7` (`~717 MiB`) and paging at `0.5` (`~512 MiB`) rather than letting the BEAM VM crash into `1Gi`.

## Realistic failure case: `OOMKilled` (`137`) or CPU starvation from probes

1. **Historical `cloudflared` OOMKill:** With a `128Mi` limit, `cloudflared` spiked memory while reconnecting and refreshing tunnel routes, got OOM-killed by the kernel, and caused a brief public outage—which is why [k8s/a1/optional/cloudflared.yaml](../../../k8s/a1/optional/cloudflared.yaml) bumped the limit to `256Mi`.
2. **RabbitMQ idle CPU from probe VMs:** As explained in [k8s/RUNBOOK.md](../../../k8s/RUNBOOK.md), every `rabbitmq-diagnostics -q ping` probe spawns a short-lived Erlang VM. Under a `500m` CPU limit, eight pings per minute can look like busy broker traffic unless `RABBITMQ_CTL_ERL_ARGS="+S 1:1 +A 2"` constrains the CLI scheduler count.

## Safe read-only verification commands

```bash
export KUBECONFIG="$HOME/.kube/k3s.yaml"

# 1. Inspect node capacity, allocatable resources, and total allocated requests
kubectl describe node | sed -n '/Capacity:/,/Events:/p'

# 2. Check live CPU and memory consumption per pod (requires metrics-server)
kubectl top node
kubectl -n pfa top pods --containers

# 3. Spot any pods that recently restarted or were OOMKilled
kubectl -n pfa get pods -o custom-columns='POD:.metadata.name,READY:.status.containerStatuses[*].ready,RESTARTS:.status.containerStatuses[*].restartCount,LAST-REASON:.status.containerStatuses[*].lastState.terminated.reason'

# 4. Render the optional home-safe overlay offline without applying it
kubectl kustomize k8s/home-safe >/dev/null && echo "home-safe renders cleanly"
```

---

Previous: [CNI chaining and Flannel](cni-and-flannel.md) · Next: [Probes, lifecycle hooks, and Argo Rollouts](probes-and-rollouts.md)
