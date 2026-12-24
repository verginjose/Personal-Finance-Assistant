[Understand Varavu](../README.md) / [Network](README.md) / [Previous · Wi-Fi, NAT, and conntrack](wifi-nat-conntrack.md) · [Next · CoreDNS and Kubernetes Services](coredns-services.md)

# What virtual interfaces and kernel hooks does a packet cross inside the Linux host?

Every Kubernetes pod runs in its own Linux **network namespace** (`netns`) with its own `lo` loopback device, routing table, and `eth0` interface. On Varavu's single-node K3s host, packets moving between two pods never touch a physical NIC (Network Interface Card)—they travel in kernel memory across `veth` (virtual Ethernet) pairs, the host `cni0` bridge, kernel `iptables`/`nftables` chains managed by `kube-proxy`, K3s's built-in `NetworkPolicy` controller (`kube-router`), and Istio's per-pod Envoy redirection rules.

```mermaid
flowchart LR
  subgraph PodA["frontend pod netns (10.42.0.a)"]
    Nginx["nginx process"] -->|"TCP to 10.43.x.y:8080"| OutHook["Pod iptables OUTPUT -> 15001"]
    OutHook --> EnvoyA["istio-proxy Envoy (outbound mTLS)"]
    EnvoyA -->|"Pod IP -> 10.42.0.b:8080"| EthA["eth0 (pod end of veth)"]
  end

  subgraph HostNet["Host root netns (Fedora kernel)"]
    VethA["vethA (host end)"] --> CNI0["cni0 Linux bridge (10.42.0.1/24)"]
    CNI0 -->|"FORWARD: NetworkPolicy + firewalld"| VethB["vethB (host end)"]
    Dummy["dummy0 (10.99.99.1/32)"] -. "API / kubelet / NodePort" .- CNI0
    Flannel["flannel.1 (VXLAN UDP 8472)"] -. "only used for cross-node pods" .- CNI0
  end

  subgraph PodB["edge-router pod netns (10.42.0.b)"]
    EthB["eth0 (pod end of veth)"] --> InHook["Pod iptables PREROUTING -> 15006"]
    InHook --> EnvoyB["istio-proxy Envoy (inbound mTLS verify)"]
    EnvoyB -->|"lo 127.0.0.1:8080"| Traefik["edge-router Traefik (:8080)"]
  end

  EthA <--> VethA
  VethB <--> EthB
```

For two Istio-injected pods on the same node, the application container writes to a Service `ClusterIP` (`10.43.x.y`), but **Envoy intercepts the connection inside the source pod's network namespace before the packet ever reaches `kube-proxy`**. Envoy resolves the backend pod IP (`10.42.0.b`) directly from Istio's xDS (Envoy Discovery Service) table, wraps it in mTLS, and sends it out `eth0` across `vethA` -> `cni0` -> `vethB` -> `PodB eth0`, where `PodB`'s `PREROUTING` redirect hands it to `PodB`'s Envoy on port `15006`.

## Key Linux network devices on the Varavu K3s node

| Interface | Namespace | Address / role | Used when |
|---|---|---|---|
| `lo` (`127.0.0.1/8`) | Each pod AND host root netns | Per-namespace loopback (not shared between host and pods!) | Envoy <-> app container inside a pod; host `containerd` -> `127.0.0.1:30500` NodePort; `kubectl port-forward` -> pod `127.0.0.1:8085` (`local-test`) |
| `dummy0` | Host root netns | Static `10.99.99.1/32` ([k3s-node-ip.service](../../../k8s/host/k3s-node-ip.service)) | K3s node `InternalIP`, API server endpoint (`6443`), kubelet metrics (`10250`) |
| `veth*` | One end in pod (`eth0`), one end in host | Point-to-point virtual cable connecting each pod to the host | Every packet entering or leaving any non-hostNetwork pod |
| `cni0` | Host root netns | Linux L2 bridge (`10.42.0.1/24` default on K3s single node) | Switches packets between all local pod `veth` ends; serves as default gateway for pods |
| `flannel.1` | Host root netns | VXLAN (Virtual Extensible Local Area Network) tunnel device (UDP `8472`) | Encapsulates pod-to-pod frames between **different** Kubernetes nodes; idle on Varavu's single-node laptop |
| `wlp*` / `enp*` | Host root netns | Physical Wi-Fi or Ethernet NIC (DHCP LAN IP) | Outbound internet traffic (Cloudflare Tunnel, GitHub, crates.io, `1.1.1.1`/`8.8.8.8` DNS) |

## `kube-proxy` vs Envoy: who chooses the backend pod IP?

This distinction is vital when debugging Varavu:

| Traffic class | Example in Varavu | Who translates Service IP -> Pod IP? | Does `kube-proxy` DNAT run? |
|---|---|---|---|
| **Non-meshed pod -> Kubernetes Service** | `cloudflared` -> `frontend:80`, `command-service` -> `postgres-primary:5432`, `prometheus` -> `rabbitmq:15692` | `kube-proxy` (`iptables` / `nftables` `KUBE-SERVICES` rules in host/pod netns) | **Yes** — kernel DNATs `10.43.x.y:port` to a ready endpoint `10.42.0.z:targetPort` |
| **Meshed pod -> Meshed Service** | `frontend` -> `edge-router:8080`, `edge-router` -> `query-service:8084` | **Envoy sidecar** (via Istio xDS EDS—Endpoint Discovery Service) | **No** — pod-local `OUTPUT` rule sends TCP straight to Envoy (`15001`), which dials the chosen backend Pod IP directly (`stable` or `canary` subset) |
| **Host process -> NodePort** | Host `containerd` -> `127.0.0.1:30500` (`registry`) | `kube-proxy` `KUBE-NODEPORTS` chain | **Yes** — DNATs host loopback `30500` to `registry` pod IP `:5000` |
| **`kubectl port-forward`** | Developer laptop -> `localhost:3001` (`svc/frontend`) | K3s API server + `kubelet` stream (`nsenter` into pod netns) | **No** — `kubelet` opens a socket directly inside the target pod's `lo` loopback, bypassing `kube-proxy` and `NetworkPolicy` |

Notice a subtle consequence documented in [k8s/ci/network-policies.yaml](../../../k8s/ci/network-policies.yaml): for `registry-gc` calling the Kubernetes API (`10.43.0.1:443` -> `10.99.99.1:6443`), policies allow **both** `10.43.0.0/16:443` and `10.99.99.1/32:6443` because depending on hook order, the policy chain may see the packet before or after `kube-proxy`'s DNAT.

## Same-node vs cross-node packet paths

- **Same-node (Varavu's actual single-node laptop):**
  1. Source pod sends frame out `eth0` -> host `vethA` -> `cni0` bridge.
  2. Host kernel checks L2 forwarding / bridge netfilter (`br_netfilter`) so `iptables` `FORWARD` chains (K3s `NetworkPolicy` and `firewalld`) evaluate the packet.
  3. Frame exits `cni0` -> host `vethB` -> destination pod `eth0`. Zero VXLAN overhead, zero physical NIC traversal.
- **Cross-node (if Varavu were scaled to two nodes with Flannel VXLAN):**
  1. Source pod sends frame out `eth0` -> `vethA` -> `cni0`.
  2. Host routing table sees the destination pod subnet (`10.42.1.0/24`) lives on Node 2 and routes via `flannel.1`.
  3. `flannel.1` wraps the inner L2/IP packet inside an outer UDP packet (`port 8472`) addressed to Node 2's `InternalIP`, sends it across the physical LAN, and Node 2's `flannel.1` decapsulates it into Node 2's `cni0` -> `vethB`.
  4. Cross-node traffic also reduces effective MTU (Maximum Transmission Unit) by 50 bytes (typically `1450` instead of `1500`) to make room for the VXLAN header.

## Worked example: `edge-router` calling `query-service:8084`

Trace a single `GET /query/transactions` request on the single-node laptop (pod IPs below are *illustrative*):

1. **Inside `edge-router` pod (`10.42.0.12`):** Traefik opens a TCP socket to `query-service:8084` (CoreDNS returns `ClusterIP` e.g. `10.43.55.10`).
2. **Pod `OUTPUT` hook:** Istio CNI pre-programmed iptables in `edge-router`'s netns when the pod started ([argocd/istio/cni.yaml](../../../argocd/istio/cni.yaml)). The rule intercepts outbound TCP not owned by UID `1337` (`istio-proxy`) and redirects it to `127.0.0.1:15001` (Envoy's outbound listener).
3. **Envoy L7 routing:** Envoy reads `SO_ORIGINAL_DST` (`10.43.55.10:8084`), matches the `forwarded-hosts` `VirtualService` rule for `port: 8084` + `sourceLabels: {app: edge-router}`, picks one of the two `query-service` pods (e.g. `10.42.0.21:8084`) respecting Argo Rollouts canary weights, and opens (or reuses) a `STRICT` mTLS connection as UID `1337`.
4. **Host bridge & `NetworkPolicy`:** Because UID `1337` bypasses the `OUTPUT` redirect, the encrypted TCP segments leave `edge-router` `eth0` -> `vethA` -> `cni0`. In the host `FORWARD` chain, K3s's `NetworkPolicy` checks `edge-router-ingress` egress (`app: query-service` TCP `8084`) and `query-service-ingress` ingress (`app: edge-router` TCP `8084`), and `firewalld` permits `10.42.0.0/16` via the `trusted` zone.
5. **Inside `query-service` pod (`10.42.0.21`):** The packet arrives at `eth0`. Pod `PREROUTING` redirects inbound TCP `8084` to `127.0.0.1:15006` (Envoy inbound). Envoy terminates mTLS, checks `AuthorizationPolicy` (`pfa/edge-router` allowed on `8084`), and forwards plaintext HTTP over pod `lo` to `query-service` on `:8084`.

## Realistic failure case: orphan `containerd-shim` holding a pod IP after manual `systemctl stop k3s`

As warned in [k8s/START-STOP.md](../../../k8s/START-STOP.md), K3s's systemd unit uses `KillMode=process`. If you run `sudo systemctl stop k3s` directly instead of `./stop.sh --yes --all` (which calls `/usr/local/bin/k3s-killall.sh` via [k8s/host/stop-finance-host.sh](../../../k8s/host/stop-finance-host.sh)):

- **Symptom:** After restarting K3s, new pods collide with stale `veth` pairs, hold conflicting host ports (e.g., Traefik `:80` or registry `:30500`), or fail with CNI IP allocation errors.
- **Root cause:** Orphaned `containerd-shim` processes kept the old pod network namespaces and `veth` devices alive while the K3s daemon was stopped.

## Safe read-only verification commands

```bash
# 1. List host bridge, dummy0, flannel.1, and veth interfaces
ip -brief link show
bridge link show dev cni0 2>/dev/null || ip link show master cni0

# 2. Check the host routing table for pod CIDR (10.42.0.0/16) and dummy0 (10.99.99.1)
ip -4 route show

# 3. Compare Pod IPs vs Service ClusterIPs in namespace pfa
export KUBECONFIG="$HOME/.kube/k3s.yaml"
kubectl -n pfa get pods -o custom-columns='POD:.metadata.name,IP:.status.podIP,NODE:.spec.nodeName'
kubectl -n pfa get svc -o custom-columns='SERVICE:.metadata.name,TYPE:.spec.type,CLUSTER-IP:.spec.clusterIP,PORTS:.spec.ports[*].port'

# 4. Confirm Istio CNI DaemonSet is running on the node
kubectl -n istio-system get ds,pods -l k8s-app=istio-cni-node -o wide
```

Illustrative `ip -4 route show` excerpt on a single-node K3s laptop:

```text
default via 192.168.1.1 dev wlp0s20f3 proto dhcp
10.42.0.0/24 dev cni0 proto kernel scope link src 10.42.0.1
10.99.99.1 dev dummy0 proto kernel scope link src 10.99.99.1
```

---

Previous: [Wi-Fi, NAT, and conntrack](wifi-nat-conntrack.md) · Next: [CoreDNS and Kubernetes Services](coredns-services.md)
