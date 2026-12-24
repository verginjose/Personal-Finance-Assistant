[Understand Varavu](../README.md) / [07 · Observability](README.md) / [Previous · Host and kernel logs](host-and-kernel-logs.md) / [Next · Network and proxy logs](network-and-proxy-logs.md)

# Where do K3s, kubelet, and container logs live—and what survives a crash?

Every container in K3s writes to `stdout` and `stderr`. Containerd captures those streams into CRI-formatted files on the Fedora node under `/var/log/pods/`, which both `kubectl logs` and the Vector DaemonSet read. Control-plane errors, scheduling failures, probe rejections, and volume mount failures live separately in `k3s.service`, containerd's own log, and short-lived Kubernetes Events.

```mermaid
flowchart TD
  App["Container stdout & stderr"] --> Shim["containerd-shim"]
  Shim --> CRI["/var/log/pods/ns_pod_uid/container/*.log"]
  CRI --> KubeAPI["kubectl logs / --previous"]
  CRI -->|"hostPath readOnly (labeled pods)"| Vec["Vector (pfa-system)"]
  Vec --> VL["VictoriaLogs (7d PVC)"]
  K3s["K3s server, kubelet & scheduler"] --> J["journalctl -u k3s"]
  K3s --> Ev["Kubernetes Events (short TTL)"]
  CD["K3s containerd daemon"] --> CDLog["/var/lib/rancher/k3s/agent/containerd/containerd.log"]
```

Understanding this split prevents the most common mistake during a crash: checking `kubectl logs` on a newly recreated pod shows only the *new* container's startup lines, while the crash reason lives in `--previous`, `kubectl describe pod`, VictoriaLogs, or `journalctl -u k3s`.

## Where each Kubernetes layer writes

| Layer | Location | Collected by Vector? | Read-only command |
|---|---|---|---|
| K3s control plane & kubelet | Host journal (`k3s.service`) | No | `journalctl -u k3s --since "30m ago" --utc -n 80 --no-pager` |
| K3s embedded containerd | `/var/lib/rancher/k3s/agent/containerd/containerd.log` | No | `sudo tail -n 80 /var/lib/rancher/k3s/agent/containerd/containerd.log` |
| Container stdout/stderr (CRI files) | `/var/log/pods/<ns>_<pod>_<uid>/<container>/0.log` (symlinked from `/var/log/containers/`) | Yes, **only** if pod has `app.kubernetes.io/part-of=personal-finance-assistant` (and `app != vector`) | `kubectl -n pfa logs <pod> -c <container> --since=15m` |
| Kubernetes Events | K3s API server datastore | No | `kubectl -n pfa get events --sort-by=.metadata.creationTimestamp` |
| Pod resource/restart metrics | Kubelet `/metrics/cadvisor` + `workload-state` (`kube-state-metrics`) sidecar | Metrics scraped by Prometheus | PromQL: `kube_pod_container_status_restarts_total{namespace="pfa"}` |

## Current vs `--previous` container logs and sidecars

Every Istio-injected workload in `pfa` (`frontend`, `edge-router`, `auth-service`, `command-service`, `query-service`, `ocr-service`, `prometheus`) runs **multiple containers** (application container + `istio-proxy`, plus `workload-state` on `prometheus`, and `initContainers` such as `wait-for-edge` on `frontend` or `basebackup` on `postgres-replica`). Always pass `-c <container>` explicitly.

```sh
# See container names, restart counts, exit codes, and OOMKilled reasons
kubectl -n pfa describe pod "$POD"

# Read logs from the container that just crashed (before the current restart)
kubectl -n pfa logs "$POD" -c command-service --previous --tail=80

# Read an initContainer that failed before the main app ever started
kubectl -n pfa logs "$POD" -c basebackup --tail=80

# Inspect the Envoy sidecar on an Istio-injected pod
kubectl -n pfa logs "$POD" -c istio-proxy --since=15m --tail=80
```

## Scheduling, probes, image pulls, and volume errors

When a pod never reaches `Running` or keeps restarting without printing an application stack trace, Kubernetes Events and `kubectl describe pod` hold the answer:

- **Scheduling failures (`FailedScheduling`)**: Single-node cluster limits such as insufficient memory/CPU, or `nvidia.com/gpu: 1` already held by an old `ocr-service` pod (note [`ocr-service.yaml`](../../../k8s/apps/ocr-service.yaml) uses `maxSurge: 0, maxUnavailable: 1` specifically so the single GPU is released before the successor starts).
- **Probe failures (`Unhealthy`)**: Kubelet logs liveness/readiness/startup failures as Events. Remember Vector drops routine `kube-probe`, `/health`, and `/actuator/health` lines from app logs, so the probe *failure* shows up in `kubectl describe pod` and K3s kubelet logs even when app logs look quiet.
- **Image pull failures (`ErrImagePull` / `ImagePullBackOff`)**: Application images pull from the in-cluster NodePort registry at `127.0.0.1:30500/finance/<service>` via containerd mTLS (`/etc/rancher/k3s/registries.yaml`). If `registry` is down or client certs expired, check `kubectl describe pod` and `containerd.log`.
- **Volume and PVC errors (`FailedMount` / `FailedAttachVolume`)**: `local-path` PVCs are `ReadWriteOnce` (`postgres-primary`, `postgres-replica`, `redis`, `rabbitmq`, `minio`, `prometheus`, `grafana`, `victorialogs`, `registry`, `buildkitd`, `ocr-service`). Multi-pod attach conflicts or disk full conditions appear in Events and kubelet journal entries.

```sh
# Filter Warning events across all namespaces
kubectl get events -A --field-selector type=Warning --sort-by=.metadata.creationTimestamp | tail -30

# Check PVC bindings and node disk/memory pressure conditions
kubectl -n pfa get pvc
kubectl describe node | grep -A 8 -E 'Conditions:|Allocated resources:'
```

## Log rotation and what survives deletion or reboot

Kubelet rotates container logs in `/var/log/pods/` according to K3s defaults (typically 10 MiB per file; exact host kubelet `containerLogMaxSize` and `containerLogMaxFiles` flags are not pinned in this repo and remain **unverified** on the live node).

| Event | `/var/log/pods` & `kubectl logs` | Kubernetes Events | VictoriaLogs (7d / 2 GiB PVC) | Host `journalctl` |
|---|---|---|---|---|
| **Container crashes & restarts in same pod** | Current container starts fresh; **1 prior generation** survives via `--previous` until rotated or replaced by another crash | Survives ~1h API TTL | Survives (if pod was labeled and Vector shipped the batch before exit) | Survives (if persistent) |
| **Pod deleted / replaced by Rollout / CronJob TTL expires** | **Deleted** immediately when kubelet cleans up the pod (CronJobs `cluster-test`, `registry-gc`, `buildkit-prune` set `ttlSecondsAfterFinished: 180`) | Survives briefly (~1h) until API TTL expires | **Survives** up to 7d/2GiB for labeled pods (`cluster-test` yes; **`registry-gc` and `buildkit-prune` no** because their pod templates omit `part-of`!) | Survives |
| **Node reboot or `./stop.sh`** | Old terminated pod logs may be pruned by kubelet on startup | Ephemeral events expire on TTL | **Survives** on `victorialogs` PVC (except any unshipped lines stuck in Vector's in-memory batch during sudden power loss) | Survives across boots only if `/var/log/journal` is persistent |
| **Vector pod restarts** | Unaffected | Unaffected | Previously ingested logs survive; Vector's `/var/lib/vector` uses `emptyDir` ([`vector.yaml`](../../../k8s/system/vector.yaml)), so checkpoints reset and re-reading files can duplicate lines (or skip rotated files) | Unaffected |

## Summary

Use `kubectl describe pod` and `kubectl get events` for lifecycle, probe, scheduling, and volume failures; use `kubectl logs --previous -c <container>` for the last crash before a restart; and rely on VictoriaLogs once a pod has been replaced or TTL-cleaned—keeping in mind that unlabeled namespaces (`kube-system`, `istio-system`, `argocd`, `argo-rollouts`) and unlabeled CronJob pods never reach VictoriaLogs. Next, trace how traffic is logged across proxies and the mesh in [Network and proxy logs](network-and-proxy-logs.md).
