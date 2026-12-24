[Understand Varavu](../README.md) / [Host and K3s](README.md) / [Previous · containerd and Pod Security](containerd-and-pods.md) · [Next · Scheduling, limits, and `home-safe`](scheduling-and-limits.md)

# How do Flannel and Istio CNI chain together to wire up every pod's network?

When `kubelet` creates a new pod sandbox, `containerd` invokes the node's **CNI (Container Network Interface)** plugin list from `/var/lib/rancher/k3s/agent/etc/cni/net.d/`. On a stock K3s node, that configuration only runs **Flannel** (which assigns a `10.42.0.x` IP, creates the `veth` pair, and attaches the host end to `cni0`). In Varavu, `argocd/istio/cni.yaml` installs **`istio-cni-node` as a chained CNI plugin** directly into K3s's CNI directory so that for every pod labeled `sidecar.istio.io/inject: "true"`, Istio's CNI plugin programs the pod's Envoy `iptables` redirects at sandbox creation time—eliminating the need for a privileged `istio-init` container inside application pods.

```mermaid
sequenceDiagram
  participant Kubelet as kubelet / containerd
  participant Conflist as /var/lib/rancher/k3s/agent/etc/cni/net.d/10-flannel.conflist
  participant Flannel as Flannel + bridge + host-local IPAM
  participant IstioCNI as istio-cni chained plugin (from istio-cni-node)
  participant PodNet as New pod network namespace

  Kubelet->>Conflist: CNI ADD for new pod sandbox
  Conflist->>Flannel: 1. Run flannel/bridge/portmap plugins
  Flannel->>PodNet: Allocate 10.42.0.x, create veth pair, attach host end to cni0, set default route -> 10.42.0.1
  Flannel-->>Conflist: Return Pod IP + interface result
  Conflist->>IstioCNI: 2. Run chained istio-cni plugin (passes previous result)
  alt Pod has sidecar.istio.io/inject="true" (and not cert-only bypass)
    IstioCNI->>PodNet: Program pod-local iptables (OUTPUT -> 15001, PREROUTING -> 15006, exclude UID 1337)
  else Uninjected pod (Postgres, Redis, cloudflared, CI, etc.)
    IstioCNI-->>Conflist: No-op (leaves pod netns untouched)
  end
  IstioCNI-->>Kubelet: Sandbox ready -> start initContainers & app/Envoy containers
```

Because `istio-cni` runs in the privileged node-level `istio-cni-node` DaemonSet (namespace `istio-system`) rather than inside each application pod, application pods in `pfa` never ask for `NET_ADMIN` or `NET_RAW` and stay compliant with `pod-security.kubernetes.io/enforce: baseline`.

## Exact K3s CNI paths configured in Varavu

K3s does **not** use the standard `/opt/cni/bin` and `/etc/cni/net.d` directories used by kubeadm clusters. [argocd/istio/cni.yaml](../../../argocd/istio/cni.yaml) explicitly configures the Helm chart for K3s:

```yaml
global:
  platform: k3s
cniBinDir: /var/lib/rancher/k3s/data/cni
cniConfDir: /var/lib/rancher/k3s/agent/etc/cni/net.d
ambient:
  enabled: false
```

- **`cniBinDir` (`/var/lib/rancher/k3s/data/cni`):** Where `istio-cni-node` installs the `istio-cni` binary alongside K3s's built-in `flannel`, `bridge`, `host-local`, `loopback`, and `portmap` plugins.
- **`cniConfDir` (`/var/lib/rancher/k3s/agent/etc/cni/net.d`):** Where `istio-cni-node` appends its plugin entry into K3s's `10-flannel.conflist` file (as warned in [argocd/istio/README.md](../../../argocd/istio/README.md): *"The CNI modifies Flannel's configuration on the node."*).
- **`ambient.enabled: false` and `PILOT_ENABLE_AMBIENT: "false"`:** Varavu explicitly uses classic Envoy sidecars, not Istio Ambient mode (`ztunnel`).

## What Flannel manages on this single-node laptop

| Flannel component | Default value in K3s | Role on Varavu's single node |
|---|---|---|
| Pod CIDR | `10.42.0.0/16` (node slice `10.42.0.0/24`) | Local IPAM (`host-local`) hands each pod an IP from `10.42.0.2..254`; `10.42.0.1` sits on `cni0` |
| Service CIDR | `10.43.0.0/16` | Virtual `ClusterIP`s (`10.43.0.1` = `kubernetes`, `10.43.0.10` = `kube-dns`), handled by `kube-proxy`, not Flannel |
| `cni0` bridge | Created on first pod start | L2 switch connecting all local pod `veth` interfaces on the laptop |
| `flannel.1` VXLAN | UDP `8472` | Created by Flannel for multi-node overlays; unused while cluster has 1 node (`jose-fedora`) |
| `firewalld` trust | `10.42.0.0/16` + `10.43.0.0/16` in `trusted` zone | Added by [k8s/setup-k3s-nvidia.sh](../../../k8s/setup-k3s-nvidia.sh) so Fedora does not drop forwarded bridge packets |

## How Prometheus opts out of Istio CNI traffic capture while keeping the sidecar

Look at [k8s/infrastructure/prometheus.yaml](../../../k8s/infrastructure/prometheus.yaml):

```yaml
labels:
  sidecar.istio.io/inject: "true"
annotations:
  traffic.sidecar.istio.io/includeInboundPorts: ""
  traffic.sidecar.istio.io/includeOutboundIPRanges: ""
```

Those two empty-string annotations tell `istio-cni` to inject **zero** inbound and outbound redirect rules into Prometheus's network namespace. Prometheus therefore gets a rotating Istio mTLS client certificate written to `/etc/prom-certs` without routing any of its Kubernetes API, kubelet cAdvisor, RabbitMQ, or Vector scrapes through Envoy.

## Worked example: inspecting a pod's CNI setup during a `frontend` rollout

When Argo Rollouts creates a preview `frontend` pod:

1. `containerd` runs `10-flannel.conflist`.
2. Flannel allocates a free `10.42.0.x` IP, attaches `veth` to `cni0`, and sets the pod's default route via `10.42.0.1`.
3. `istio-cni` sees `sidecar.istio.io/inject: "true"` and configures pod-local `iptables` redirects for `istio-proxy` (UID `1337`).
4. `istio-proxy` starts first (`holdApplicationUntilProxyStarts: true` in [argocd/istio/istiod.yaml](../../../argocd/istio/istiod.yaml)), fetches its `pfa/frontend` SPIFFE cert from `istiod:15012`, and signals readiness before `wait-for-edge` and `frontend` Nginx start handling HTTP.

## Realistic failure case: `istio-cni-node` CrashLoop or wrong CNI paths after an upgrade

- **Symptom:** Newly created pods hang in `ContainerCreating` with events like `failed to find plugin "istio-cni" in path [/var/lib/rancher/k3s/data/cni]` or `istio-cni` fails to contact the local CNI socket.
- **Root cause:** Either `pfa-istio-cni` was uninstalled/upgraded out of order while `10-flannel.conflist` still referenced `istio-cni`, or Istio CNI was installed with default `/etc/cni/net.d` paths instead of K3s's `/var/lib/rancher/k3s/agent/etc/cni/net.d`.
- **Prevention:** Follow the exact install and rollback ordering in [argocd/istio/README.md](../../../argocd/istio/README.md)—keep `istio-cni-node` and `istiod` running until all injected workloads have drained before removing the mesh.

## Safe read-only verification commands

```bash
# 1. Inspect K3s's Flannel + chained Istio CNI config on the Fedora host
sudo cat /var/lib/rancher/k3s/agent/etc/cni/net.d/10-flannel.conflist
sudo ls -la /var/lib/rancher/k3s/data/cni/

# 2. Check Flannel interfaces on the host
ip -d link show cni0 flannel.1 2>/dev/null || true

# 3. Verify istio-cni-node DaemonSet health and logs
export KUBECONFIG="$HOME/.kube/k3s.yaml"
kubectl -n istio-system get ds,pods -l k8s-app=istio-cni-node -o wide
kubectl -n istio-system logs ds/istio-cni-node --tail=20
```

Illustrative snippet from `10-flannel.conflist` showing the chained plugin:

```json
{
  "name": "cbr0",
  "cniVersion": "1.0.0",
  "plugins": [
    { "type": "flannel", "delegate": { "hairpinMode": true, "isDefaultGateway": true } },
    { "type": "portmap", "capabilities": { "portMappings": true } },
    { "type": "istio-cni" }
  ]
}
```

---

Previous: [containerd, registries, and Pod Security Admission](containerd-and-pods.md) · Next: [Scheduling, requests, limits, and `home-safe`](scheduling-and-limits.md)
