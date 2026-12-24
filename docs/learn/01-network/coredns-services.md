[Understand Varavu](../README.md) / [Network](README.md) / [Previous · Linux packet path](linux-packet-path.md) · [Next · Ingress and Nginx](ingress-and-nginx.md)

# How do CoreDNS and Kubernetes Services turn names like `edge-router` or `postgres-primary` into reachable endpoints?

Varavu's services use the exact same short hostnames (`edge-router`, `auth-service`, `command-service`, `query-service`, `postgres-primary`, `postgres-replica`, `redis`, `rabbitmq`, `minio`) in both Docker Compose and Kubernetes. In K3s, that works because every pod receives a `/etc/resolv.conf` pointing at CoreDNS (`10.43.0.10`, the `kube-dns` Service) with search domains that expand short names into `<service>.pfa.svc.cluster.local`, which resolves to a stable `ClusterIP` (`10.43.0.0/16`) backed by live pod endpoints.

```mermaid
flowchart TB
  Pod["App pod in namespace pfa"] -->|"1. Lookup 'postgres-primary' (ndots:5)"| Resolv["/etc/resolv.conf -> 10.43.0.10:53"]
  Resolv -->|"2. Query postgres-primary.pfa.svc.cluster.local"| CoreDNS["CoreDNS (kube-system)"]
  CoreDNS -->|"Internal *.cluster.local"| K8sAPI["K3s Service/Endpoint cache"]
  CoreDNS -->|"tail2d69d0.ts.net"| NX["Local NXDOMAIN (tailscale-nxdomain.server)"]
  CoreDNS -->|"External names (github.com, etc.)"| Upstream["forward . 1.1.1.1 8.8.8.8 (forward.override)"]
  K8sAPI -->|"3. A record -> ClusterIP (10.43.x.y)"| Pod
  Pod -->|"4. TCP 10.43.x.y:5432"| KP["kube-proxy / Envoy endpoint table"]
  KP -->|"5. Ready pod IP (10.42.0.z:5432)"| Target["postgres-primary-0"]
```

CoreDNS sits in `kube-system` and handles three distinct query classes configured by K3s defaults plus [k8s/infrastructure/coredns-custom.yaml](../../../k8s/infrastructure/coredns-custom.yaml): in-cluster Kubernetes Services return their `ClusterIP`, Tailscale search-domain noise returns `NXDOMAIN` locally without leaving the host, and genuine external names forward straight to `1.1.1.1` and `8.8.8.8`.

## Why Varavu customizes CoreDNS (`coredns-custom.yaml`)

By default, K3s runs CoreDNS with `dnsPolicy: Default`, which copies the host's `/etc/resolv.conf` when the CoreDNS pod starts. On a laptop that moves between Wi-Fi networks—and also runs Tailscale—two subtle failures appear unless overridden:

1. **Stale Wi-Fi DNS upstream (`forward.override`):** When the laptop moves to a new router, the old gateway DNS IP snapshotted into CoreDNS stops answering. Every external lookup fails with `lookup ... on 10.43.0.10:53: server misbehaving`. [k8s/infrastructure/coredns-custom.yaml](../../../k8s/infrastructure/coredns-custom.yaml) overrides the upstream with:
   ```text
   forward . 1.1.1.1 8.8.8.8
   ```
   K3s imports `/etc/coredns/custom/*.override` ahead of its built-in `forward . /etc/resolv.conf`.
2. **Tailscale MagicDNS search-domain leakage (`tailscale-nxdomain.server`):** Pods inherit the host's search domain `tail2d69d0.ts.net` alongside Kubernetes's default `ndots:5`. Any external hostname with fewer than five dots (like `api.github.com`) gets queried as `api.github.com.tail2d69d0.ts.net` before trying the bare name. The custom server block answers `NXDOMAIN` locally (and exports Prometheus metrics on `:9153`), preventing futile upstream queries to `1.1.1.1`/`8.8.8.8`.

Note that `cluster-test` and the canary traffic `Job` go one step further and set `dnsConfig.options: [{name: ndots, value: "1"}]` plus a trailing dot (`http://frontend.pfa.svc.cluster.local.`) in [k8s/apps/cluster-test.yaml](../../../k8s/apps/cluster-test.yaml) and [k8s/apps/canary-analysis.yaml](../../../k8s/apps/canary-analysis.yaml) so short Python jobs do not burn extra DNS round-trips on search domains.

## Service types and selectors in Varavu

| Service | Namespace | Type | Port(s) | Special behavior |
|---|---|---|---|---|
| `frontend` & `frontend-preview` | `pfa` | `ClusterIP` | `80 -> 80` | Argo Rollouts blue-green controller dynamically manages the pod-template-hash selector on both Services ([frontend.yaml](../../../k8s/apps/frontend.yaml)) |
| `edge-router` | `pfa` | `ClusterIP` | `8080 -> 8080`, `9090 -> 9090` (`appProtocol: http`) | Port `9090` declares `appProtocol: http` so Istio can enforce HTTP path `/metrics` in `AuthorizationPolicy`; `local-test` (`127.0.0.1:8085`) has **no** Service |
| `auth-service` | `pfa` | `ClusterIP` | `8082 -> 8082`, `9090 -> 9090` (`appProtocol: http`) | Backed by 2 replicas in default Rollout (1 in `k8s/home-safe`) |
| `command-service`, `query-service`, `ocr-service` | `pfa` | `ClusterIP` | `8081`, `8084`, `8100` | `command-service` and `query-service` default to 2 replicas (`stable`/`canary` subsets via `DestinationRule`); `ocr-service` is always 1 replica |
| `postgres-primary`, `postgres-replica`, `redis`, `rabbitmq`, `minio`, `victorialogs` | `pfa` | `ClusterIP` | `5432`, `6379`, `5672/15672/15692`, `9000/9001`, `9428` | Paired with `StatefulSet`s; `serviceName` matches the Service name |
| `registry` | `pfa` | **`NodePort`** | `5000 -> 5000` (`nodePort: 30500`) | Must be a `NodePort` because host `containerd` runs outside the pod network and cannot resolve `registry.pfa.svc.cluster.local`; it pulls via `https://127.0.0.1:30500` ([registry.yaml](../../../k8s/ci/registry.yaml)) |
| `buildkitd` | `pfa-system` | `ClusterIP` | `1234 -> 1234` | Cross-namespace lookup required: `ci-runner` in `pfa` must use `buildkitd.pfa-system.svc.cluster.local:1234` |
| `laptop-metrics` | `pfa-system` | **No Service** | Container port `9100` | Prometheus discovers its pod IP directly via Kubernetes SD ([laptop-metrics.yaml](../../../k8s/system/laptop-metrics.yaml)) |

## `ClusterIP` vs Docker Compose DNS

In `docker-compose.yml`, all containers join the single `finance-network` bridge, and Docker's embedded DNS (`127.0.0.11`) returns each container's direct bridge IP—there is no virtual `ClusterIP`, no `EndpointSlice`, and no `readinessProbe`-driven endpoint removal. In K3s:

- A Service's `ClusterIP` never changes for the lifetime of the Service object, even when pods restart and receive new `10.42.0.x` IPs.
- A pod is only added to the Service's `EndpointSlice` after its `readinessProbe` succeeds, and is removed as soon as termination starts (`SIGTERM`) or readiness fails.

## Worked example: `frontend` startup and `wait-for-edge`

Look at the `initContainer` in [k8s/apps/frontend.yaml](../../../k8s/apps/frontend.yaml):

```yaml
command: ["sh", "-c", "until nslookup edge-router.pfa.svc.cluster.local >/dev/null 2>&1; do echo waiting for edge-router; sleep 2; done"]
```

Why is this `initContainer` there? Nginx resolves static `proxy_pass http://edge-router:8080;` targets **once at startup**. If `frontend` boots during a fresh deploy before the `edge-router` Service exists, Nginx immediately exits with `host not found in upstream "edge-router"` and enters `CrashLoopBackOff`. And notice why the init script uses the FQDN (Fully Qualified Domain Name) `edge-router.pfa.svc.cluster.local`: BusyBox `nslookup` queries every search domain on a short name and can return a non-zero exit code even when the first search domain succeeded.

## Realistic failure case: CoreDNS edited without restarting, or `allow-dns-egress` missing

1. **Forgotten CoreDNS rollout after ConfigMap edit:** Editing `k8s/infrastructure/coredns-custom.yaml` updates the `coredns-custom` ConfigMap, but CoreDNS does not always reload overridden `forward` files immediately. As the manifest header notes, run `kubectl -n kube-system rollout restart deploy/coredns` after changing it.
2. **Broken DNS in a new namespace:** In namespace `pfa`, `default-deny` blocks all egress, and `allow-dns-egress` explicitly opens UDP/TCP `53` to `kube-system`. In `pfa-system`, each workload (`buildkitd`, `vector`) repeats its own UDP/TCP `53` egress rule. Forgetting that rule on a new workload makes every short-name lookup time out after 5 seconds even if TCP to the target IP would have been allowed.

## Safe read-only verification commands

```bash
export KUBECONFIG="$HOME/.kube/k3s.yaml"

# 1. Check CoreDNS pods and custom ConfigMap
kubectl -n kube-system get pods -l k8s-app=kube-dns -o wide
kubectl -n kube-system get configmap coredns-custom -o yaml

# 2. Verify live Endpoints / EndpointSlices for key services in pfa
kubectl -n pfa get endpoints frontend edge-router auth-service command-service query-service postgres-primary

# 3. Inspect DNS resolution from inside a pod (read-only)
kubectl -n pfa exec deploy/edge-router -c edge-router -- cat /etc/resolv.conf
```

Illustrative `/etc/resolv.conf` inside a `pfa` pod:

```text
search pfa.svc.cluster.local svc.cluster.local cluster.local tail2d69d0.ts.net
nameserver 10.43.0.10
options ndots:5
```

---

Previous: [Linux packet path](linux-packet-path.md) · Next: [Ingress and Nginx](ingress-and-nginx.md)
