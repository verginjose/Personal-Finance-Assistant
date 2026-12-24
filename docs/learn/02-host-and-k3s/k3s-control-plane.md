[Understand Varavu](../README.md) / [Host and K3s](README.md) / [Previous · Node IP and routing](node-ip-and-routing.md) · [Next · containerd and Pod Security](containerd-and-pods.md)

# What runs inside K3s's single-binary control plane and how do `./start.sh` and `./stop.sh` control it?

Unlike a multi-node Kubernetes cluster with separate static pods for `kube-apiserver`, `etcd`, `kube-controller-manager`, and `kube-scheduler`, K3s compiles the **entire Kubernetes control plane and node agent into one host process** (`/usr/local/bin/k3s`, supervised by `k3s.service`) backed by an embedded **SQLite** datastore at `/var/lib/rancher/k3s/server/db/state.db`. That single-process architecture keeps laptop overhead low, while Varavu's wrapper scripts ([k8s/start.sh](../../../k8s/start.sh), [k8s/stop.sh](../../../k8s/stop.sh), [k8s/host/stop-finance-host.sh](../../../k8s/host/stop-finance-host.sh)) and hardening helper ([scripts/harden-k3s-host.py](../../../scripts/harden-k3s-host.py)) handle clean startup, Secret encryption at rest, metadata auditing, and safe teardown without losing data.

```mermaid
flowchart TB
  subgraph K3sProc["k3s.service (single host binary on 10.99.99.1)"]
    API["kube-apiserver (:6443, audit log + Secretbox)"]
    DB["Embedded SQLite (/var/lib/rancher/k3s/server/db/state.db)"]
    Ctrl["kube-controller-manager + kube-scheduler + cloud-controller (svclb)"]
    Agent["kubelet (:10250, seccompDefault) + kube-proxy + Flannel + NetworkPolicy controller"]
    CTRD["Embedded containerd (/run/k3s/containerd/containerd.sock)"]
  end

  subgraph InCluster["Cluster controllers running as pods"]
    Argo["Argo CD (argocd: repo-server, app-controller, server, redis)"]
    Rollouts["Argo Rollouts (argo-rollouts)"]
    Sealed["Sealed Secrets controller + Reloader (kube-system)"]
    Istiod["Istiod + Istio CNI (istio-system)"]
    Core["CoreDNS + Traefik + local-path-provisioner + metrics-server (kube-system)"]
  end

  CLI["kubectl (~/.kube/k3s.yaml)"] -->|"HTTPS :6443"| API
  API <--> DB
  Ctrl <--> API
  Agent <--> API
  Agent --> CTRD
  InCluster <-->|"HTTPS 10.43.0.1:443 -> 10.99.99.1:6443"| API
```

`k3s.service` runs on the host and hosts the API server, scheduler, controllers, SQLite state, `kubelet`, and `containerd`. Higher-level GitOps, progressive delivery, secret decryption, and service-mesh controllers (Argo CD, Argo Rollouts, Sealed Secrets, Reloader, Istio) run inside the cluster as ordinary pods talking back to `kube-apiserver`.

## Kubeconfig, datastore, and host hardening (`harden-k3s-host.py`)

- **Dedicated kubeconfig (`~/.kube/k3s.yaml`):** [k8s/setup-k3s-nvidia.sh](../../../k8s/setup-k3s-nvidia.sh) copies `/etc/rancher/k3s/k3s.yaml` (root-only) into `~/.kube/k3s.yaml` (`0600`) rather than overwriting `~/.kube/config`, so a `kind` cluster can coexist. Both `start.sh` and `stop.sh` look for `KUBECONFIG` / `~/.kube/k3s.yaml` automatically, and `start.sh` intentionally drops privileges back to `SUDO_USER` if you accidentally invoke `sudo ./k8s/start.sh` (preventing root-owned port-forwards and broken `$HOME/.kube`).
- **Single-server SQLite datastore:** All Kubernetes objects (Deployments, Rollouts, Services, Secrets, Argo Applications, PVC bindings) persist in `/var/lib/rancher/k3s/server/db/state.db`. Stopping K3s removes processes, never desired state or PVC files.
- **Opt-in host control-plane hardening ([scripts/harden-k3s-host.py](../../../scripts/harden-k3s-host.py)):**
  When run on the verified single-server SQLite install (`sudo python3 scripts/harden-k3s-host.py --apply`), the script backs up `/var/lib/rancher/k3s/server/{db,tls,cred,token,agent-token}` and `/etc/rancher/k3s` into a root-only `/var/backups/pfa-k3s-security-<timestamp>/` archive and configures:
  1. **Secretbox encryption at rest:** Writes `/etc/rancher/k3s/config.yaml.d/90-pfa-security.yaml` with `secrets-encryption: true` and `secrets-encryption-provider: secretbox`, then runs `k3s secrets-encrypt enable` and `rotate-keys` to re-encrypt every existing Secret in SQLite and verifies the SHA-256 fingerprint of all Secret values is unchanged.
  2. **Metadata-only API audit logging:** Writes `/var/lib/rancher/k3s/server/audit-policy.yaml` (`level: Metadata`, omitting `RequestReceived`) and configures bounded rotation (`audit.log`, 50 MB max size, 3 backups, 7 days).
  3. **Kubelet default seccomp:** Writes `/var/lib/rancher/k3s/agent/etc/kubelet.conf.d/99-pfa-security.conf` (`seccompDefault: true`) so any pod omitting an explicit `seccompProfile` inherits `RuntimeDefault`.

> **Runtime fact requiring live host verification:** Whether `scripts/harden-k3s-host.py --apply` has been executed on your laptop—and the current `k3s secrets-encrypt status`—can only be checked on the Fedora host.

## Two stop modes vs destructive cleanup

| Command | What it stops or removes | What survives |
|---|---|---|
| `./stop.sh --yes` | Runs a pre-stop PostgreSQL dump (`backup-postgres.sh --before-stop`), scales Kiali to `0`, pauses Argo and removes Finance workloads via `k8s/finance-deployment.py stop`, and stops local port-forwards. **K3s stays running.** | All PVCs under `/var/lib/rancher/k3s/storage`, container images, K3s control plane, persisted stop snapshot |
| `./stop.sh --yes --all` | Does everything above, then calls [k8s/host/stop-finance-host.sh](../../../k8s/host/stop-finance-host.sh) to remove legacy `pfa-*` Docker containers and stop K3s via `sudo /usr/local/bin/k3s-killall.sh` (verifying zero `containerd-shim` processes remain). | All PVCs, containerd/registry images, SQLite state, backups in `~/pfa-backups` |
| `./k8s/cleanup.sh --app` / `--all` | **Destructive:** deletes namespace `pfa` (and all PVCs/databases!) or uninstalls K3s completely. Never part of routine shutdown. | Only external backups and Git |

Notice a subtle safety gate in [k8s/START-STOP.md](../../../k8s/START-STOP.md): `./stop.sh` runs `backup-postgres.sh --before-stop` **before** removing PostgreSQL. If that dump fails, teardown aborts so you do not shut down without a fresh backup. Direct OS power-off or manual `systemctl stop k3s` bypasses that hook.

## Worked example: clean stop and cold start verification

Follow the lifecycle from [k8s/START-STOP.md](../../../k8s/START-STOP.md):

1. Run `./stop.sh --yes --all`. `backup-postgres.sh` writes a fresh `.sql` dump, `finance-deployment.py stop` snapshots and removes Finance resources, `start.sh --stop-port-forwards` reaps local `kubectl port-forward` PIDs recorded in `${XDG_RUNTIME_DIR:-/tmp}/pfa-port-forward-*.pid`, and `k3s-killall.sh` stops `k3s.service` plus every `containerd-shim`.
2. Run `./start.sh`. It starts `k3s.service` via `sudo systemctl start k3s`, waits for API readiness and node `Ready`, calls `finance-deployment.py restore`, waits up to 5 minutes for all Deployments, Argo Rollouts, StatefulSets, and DaemonSets in `pfa` to report ready, verifies backup freshness (`--if-overdue`), confirms `pfa-apps` status in Argo CD, spawns background port-forwards (`3001` frontend, `3000` Grafana, `9090` Prometheus, `9000/9001` MinIO, `15672` RabbitMQ, `8080` Argo CD over plain HTTP `:80`), and probes `https://verginjose.cloud/`.

## Realistic failure case: manual `systemctl stop k3s` leaving orphaned `containerd-shim`s

- **Symptom:** You ran `sudo systemctl stop k3s` directly, `systemctl is-active k3s` reports `inactive`, yet host ports `:80` or `:30500` remain bound and containers keep consuming RAM and GPU VRAM.
- **Root cause:** K3s configures its systemd unit with `KillMode=process` so upgrading/restarting the K3s supervisor does not kill running workload containers. Stopping the unit alone leaves every `containerd-shim` alive.
- **Fix:** Always use `./stop.sh --yes --all` (or `sudo /usr/local/bin/k3s-killall.sh`), and verify `pgrep -af 'rancher/k3s.*containerd-shim'` returns zero lines before starting again.

## Safe read-only verification commands

```bash
# 1. Check K3s service state and ensure no orphaned shims when stopped (or count active pods when running)
systemctl status k3s --no-pager -l | head -n 20
pgrep -af 'rancher/k3s.*containerd-shim' | wc -l

# 2. Check API readiness and K3s server version
export KUBECONFIG="$HOME/.kube/k3s.yaml"
kubectl get --raw=/readyz && echo
kubectl version --short 2>/dev/null || kubectl version

# 3. Inspect Secretbox encryption status on the host (read-only, requires root)
sudo k3s secrets-encrypt status

# 4. Check Argo CD Applications and kube-system controllers
kubectl -n argocd get applications
kubectl -n kube-system get pods
```

Illustrative `k3s secrets-encrypt status` output when `harden-k3s-host.py --apply` has been applied:

```text
Encryption Status: Enabled
Current Rotation Stage: reencrypt_finished
Server Encryption Hashes: All hashes match
```

---

Previous: [Node IP and routing](node-ip-and-routing.md) · Next: [containerd, registries, and Pod Security Admission](containerd-and-pods.md)
