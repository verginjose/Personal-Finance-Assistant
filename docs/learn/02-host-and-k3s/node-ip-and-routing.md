[Understand Varavu](../README.md) / [Host and K3s](README.md) / [Previous · Fedora & systemd](fedora-systemd.md) · [Next · K3s control plane](k3s-control-plane.md)

# Why does Varavu bind K3s to a fake `dummy0` interface at `10.99.99.1`?

By default, K3s picks the IP address of the host's default-route interface—on a laptop, that is your Wi-Fi interface's DHCP (Dynamic Host Configuration Protocol) address. The moment you take the laptop to another Wi-Fi network, disconnect Wi-Fi, or tether to a phone, that IP changes. In Kubernetes, the node's `InternalIP` is baked into the `kubernetes` API Service endpoint (`10.43.0.1:443 -> <InternalIP>:6443`), TLS (Transport Layer Security) server certificates, kubelet scrape targets (`:10250`), and `NetworkPolicy` IP allowlists. Varavu eliminates that entire class of breakage by creating a permanent Linux `dummy0` interface holding `10.99.99.1/32` before K3s boots.

```mermaid
flowchart LR
  subgraph BootOrder["Boot sequence (systemd)"]
    FS["local-fs.target"] --> DummySvc["k3s-node-ip.service (oneshot: ip link add dummy0 + 10.99.99.1/32)"]
    DummySvc -->|"Before=k3s.service network-pre.target"| K3s["k3s.service (node-ip: 10.99.99.1)"]
  end

  subgraph Dependents["What relies on 10.99.99.1 staying constant"]
    KubeAPI["kubernetes Service (10.43.0.1:443 -> 10.99.99.1:6443)"]
    PromNP["prometheus NetworkPolicy -> 10.99.99.1:10250 & :6443"]
    VecNP["vector NetworkPolicy -> 10.99.99.1:6443"]
    RegNP["registry & ci-runner & registry-gc NetworkPolicies -> 10.99.99.1"]
  end

  subgraph WiFi["Host Wi-Fi NIC (volatile DHCP IP)"]
    Out["Default route -> Internet (Cloudflare, GitHub, 1.1.1.1/8.8.8.8)"]
  end

  K3s --> Dependents
  K3s -. "internet egress uses default route" .-> WiFi
```

`dummy0` carries a `/32` host address (`10.99.99.1/32`) that belongs exclusively to the local kernel and never depends on link carrier state or DHCP. Even if Wi-Fi is completely turned off (airplane mode), `dummy0` stays `UP`, K3s starts cleanly, `kubectl` works, and all in-cluster workloads communicate normally.

## How `k3s-node-ip.service` works

Look closely at [k8s/host/k3s-node-ip.service](../../../k8s/host/k3s-node-ip.service):

- **Ordering:** `DefaultDependencies=no`, `After=local-fs.target`, `Before=k3s.service network-pre.target`, `Wants=network-pre.target`. This guarantees `dummy0` exists *before* networking or K3s initializes.
- **Idempotency:**
  1. `ExecStart=-/usr/bin/ip link add dummy0 type dummy` — the leading `-` tells `systemd` to ignore an error if `dummy0` already exists.
  2. `ExecStart=/usr/bin/ip addr replace 10.99.99.1/32 dev dummy0` — sets or refreshes the exact `/32` address without failing on duplicates.
  3. `ExecStart=/usr/bin/ip link set dummy0 up` — brings the interface administratively up.
- **Matching K3s server config (runtime host file):** As noted in the unit's header comments, `/etc/rancher/k3s/config.yaml` on the Fedora host sets `node-ip: "10.99.99.1"`. That host file is **not** checked into Git (it is a runtime host configuration fact that must be verified on the laptop).

## Every manifest in this repo that hardcodes `10.99.99.1`

Because `10.99.99.1` is static, Kubernetes `NetworkPolicy` manifests can restrict host/control-plane access to a single `/32` IP instead of opening wide RFC 1918 subnets:

| Workload | Policy file | Allowed destination on `10.99.99.1/32` | Purpose |
|---|---|---|---|
| `prometheus` (`pfa`) | [k8s/apps/network-policies.yaml](../../../k8s/apps/network-policies.yaml) | Egress TCP `10250`, `6443` | Scrapes kubelet `/metrics/cadvisor` and queries K8s service discovery |
| `vector` (`pfa-system`) | [k8s/system/network-policies.yaml](../../../k8s/system/network-policies.yaml) | Egress TCP `6443` | `kubernetes_logs` source watches pod/node metadata |
| `ci-runner` (`pfa`) | [k8s/ci/network-policies.yaml](../../../k8s/ci/network-policies.yaml) | Egress TCP `6443` | Scales `buildkitd` via narrow RBAC during CI builds |
| `registry-gc` (`pfa`) | [k8s/ci/network-policies.yaml](../../../k8s/ci/network-policies.yaml) | Egress TCP `6443` | Patches registry maintenance env and runs garbage-collect |
| `registry` (`pfa`) | [k8s/ci/network-policies.yaml](../../../k8s/ci/network-policies.yaml) | Ingress TCP `5000` from `10.99.99.1/32` and `127.0.0.1/32` | Defensive allowance for host `containerd` NodePort image pulls |

## Host loopback (`127.0.0.1`) vs `dummy0` (`10.99.99.1`)

Why does `containerd` pull images from `127.0.0.1:30500` instead of `10.99.99.1:30500`, while K3s uses `10.99.99.1` as the node IP?

- **Why K3s cannot use `127.0.0.1` as `node-ip`:** Pods inside their own network namespaces treat `127.0.0.1` as *the pod itself*, not the host. If `kubernetes` endpoints pointed at `127.0.0.1:6443`, pods would dial themselves and fail. `10.99.99.1` is routable from every pod via `cni0` back to the host kernel.
- **Why `containerd` uses `127.0.0.1:30500`:** `containerd` runs in the **host** network namespace, where `127.0.0.1` reaches the host's `KUBE-NODEPORTS` chain cleanly and matches the `127.0.0.1` SAN (Subject Alternative Name) embedded in the registry's TLS certificate ([k8s/ci/setup-registry.sh](../../../k8s/ci/setup-registry.sh)).

## Worked example: booting offline (no Wi-Fi) for local development

1. You power on the laptop on a train with Wi-Fi disabled.
2. `k3s-node-ip.service` runs before `k3s.service` and brings up `dummy0` with `10.99.99.1/32`.
3. `k3s.service` binds its API server, advertises `INTERNAL-IP=10.99.99.1`, and starts all pods using already-cached images from containerd or `127.0.0.1:30500`.
4. `prometheus` scrapes `10.99.99.1:10250` for cAdvisor metrics, `vector` annotates logs via `10.99.99.1:6443`, and you reach Varavu locally at `http://finance.local` or `http://localhost:3001` with zero Wi-Fi dependency (only `cloudflared` and GitHub CI stay disconnected until Wi-Fi returns).

## Realistic failure case: `k3s-node-ip.service` disabled or `/etc/rancher/k3s/config.yaml` missing `node-ip`

- **Symptom:** Either `k3s.service` fails to start on boot because `/etc/rancher/k3s/config.yaml` asks for `node-ip: "10.99.99.1"` while `dummy0` does not exist yet, **or** `node-ip` was never set so K3s grabs your Wi-Fi IP (e.g., `192.168.1.42`). In the second case, `prometheus` (`kubelet-cadvisor` target) and `vector` immediately fail with connection timeouts because their `NetworkPolicy` rules only allow `10.99.99.1/32`, not `192.168.1.42/32`.
- **Verification:** Compare `kubectl get node -o wide` (`INTERNAL-IP`) against `ip -4 addr show dummy0` and `/etc/rancher/k3s/config.yaml`.

## Safe read-only verification commands

```bash
# 1. Confirm k3s-node-ip.service is enabled and active, and dummy0 holds 10.99.99.1/32
systemctl is-enabled k3s-node-ip.service
systemctl is-active k3s-node-ip.service
ip -4 addr show dummy0

# 2. Confirm K3s node InternalIP and kubernetes Service endpoint match 10.99.99.1
export KUBECONFIG="$HOME/.kube/k3s.yaml"
kubectl get node -o custom-columns='NAME:.metadata.name,INTERNAL-IP:.status.addresses[?(@.type=="InternalIP")].address,STATUS:.status.conditions[?(@.type=="Ready")].status'
kubectl -n default get endpoints kubernetes

# 3. Inspect host K3s config for node-ip (requires root if file is 0600)
sudo grep -H 'node-ip' /etc/rancher/k3s/config.yaml /etc/rancher/k3s/config.yaml.d/*.yaml 2>/dev/null || true
```

Illustrative expected output:

```text
NAME          INTERNAL-IP   STATUS
jose-fedora   10.99.99.1    True

NAME         ENDPOINTS           AGE
kubernetes   10.99.99.1:6443     ...
```

---

Previous: [Fedora host and systemd units](fedora-systemd.md) · Next: [K3s control plane and start/stop lifecycle](k3s-control-plane.md)
