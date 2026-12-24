[Understand Varavu](../README.md) / [Network](README.md) / [Previous · Istio and Envoy sidecars](istio-envoy.md) · [Next · Host & K3s overview](../02-host-and-k3s/README.md)

# How do Kubernetes NetworkPolicies enforce default-deny L3/L4 boundaries across `pfa` and `pfa-system`?

Istio only wraps Varavu's six application workloads (plus Prometheus's cert-only sidecar). PostgreSQL, Redis, RabbitMQ, MinIO, VictoriaLogs, Grafana, `cloudflared`, BuildKit, Vector, and the CI runner sit **outside** the service mesh. Kubernetes `NetworkPolicy` objects provide the **Layer 3/Layer 4 kernel firewall** across **every** pod in both `pfa` and `pfa-system`: both namespaces start with a `default-deny` policy blocking all Ingress and Egress, and every permitted connection must be explicitly opened on **both** the caller's Egress policy and the receiver's Ingress policy.

```mermaid
flowchart LR
  subgraph KubeSys["kube-system"]
    CoreDNS["CoreDNS (UDP/TCP 53, :9153)"]
    K3sTr["K3s Traefik (:80/:8000)"]
  end

  subgraph PFA["Namespace pfa (default-deny Ingress + Egress)"]
    CFD["cloudflared"] -->|":80"| Front["frontend"]
    Front -->|":8080"| Edge["edge-router"]
    Edge -->|":8082"| Auth["auth-service"]
    Edge -->|":8081"| Cmd["command-service"]
    Edge -->|":8084"| Qry["query-service"]
    Qry -->|":8100"| OCR["ocr-service"]
    OCR -->|":8081"| Cmd
    Auth & Cmd & Qry & Graf["grafana"] -->|":5432"| PG1["postgres-primary"]
    Qry -->|":5432"| PG2["postgres-replica"]
    PG2 -->|":5432"| PG1
    Auth & Cmd & Qry & Graf -->|":6379"| Redis["redis"]
    Cmd & OCR -->|":5672"| RMQ["rabbitmq"]
    Cmd & OCR -->|":9000"| MinIO["minio"]
    Prom["prometheus"] -. "scrapes app/infra + :15090 + 10.99.99.1:10250" .-> Edge
  end

  subgraph PFASys["Namespace pfa-system (default-deny Ingress + Egress)"]
    BK["buildkitd (:1234)"]
    Vec["vector (:9090)"]
    LM["laptop-metrics (:9100)"]
  end

  subgraph IstioSys["istio-system"]
    Istiod["istiod (:15012)"]
  end

  K3sTr -->|":80"| Front
  CFD -. ":80/:8000" .-> K3sTr
  Vec -->|":9428"| VLogs["victorialogs (pfa)"]
  Prom -->|":9090 / :9100"| Vec
  Prom -->|":9100"| LM
  Edge -. ":15012 (istio-sidecar)" .-> Istiod
  PFA -. "allow-dns-egress :53" .-> CoreDNS
```

Every arrow in the diagram is backed by an explicit pair of Kubernetes `NetworkPolicy` rules enforced in the Linux kernel by K3s's built-in network policy controller (`kube-router`). Because a `NetworkPolicy` only affects pods in its own namespace, cross-namespace links—such as `vector` (`pfa-system`) shipping logs to `victorialogs` (`pfa`), `ci-runner` (`pfa`) submitting builds to `buildkitd` (`pfa-system`), or injected pods (`pfa`) talking to `istiod` (`istio-system`)—require matching `namespaceSelector` + `podSelector` rules on both ends.

## Where Varavu's NetworkPolicies live

| File | Namespace | Scope |
|---|---|---|
| [k8s/apps/network-policies.yaml](../../../k8s/apps/network-policies.yaml) | `pfa` | `default-deny`, `allow-dns-egress`, all six apps, `postgres-primary`, `postgres-replica`, `redis`, `rabbitmq`, `minio`, `victorialogs`, `prometheus`, `grafana`, `cloudflared` |
| [k8s/apps/istio-egress.yaml](../../../k8s/apps/istio-egress.yaml) | `pfa` | `istio-sidecar`: allows `prometheus` -> `:15090` ingress and injected pods -> `istio-system/istiod:15012` egress |
| [k8s/apps/cluster-test.yaml](../../../k8s/apps/cluster-test.yaml) | `pfa` | `cluster-test-client`: allows synthetic test Jobs egress to `frontend:80` and internet `443` |
| [k8s/ci/network-policies.yaml](../../../k8s/ci/network-policies.yaml) | `pfa` | CI isolation chain: `ci-runner`, `buildkit-prune`, `registry-proxy`, `cargo-proxy`, `registry`, `registry-gc`, `mirror-base-images` |
| [k8s/system/network-policies.yaml](../../../k8s/system/network-policies.yaml) | `pfa-system` | `default-deny`, `buildkitd`, `vector`, `laptop-metrics` |

## How `NetworkPolicy` and Istio complement each other

| Property | Kubernetes `NetworkPolicy` | Istio `PeerAuthentication` + `AuthorizationPolicy` |
|---|---|---|
| **OSI layer** | Layer 3 / Layer 4 (Pod IP, CIDR, TCP/UDP port) | Layer 7 (SPIFFE mTLS identity, HTTP method, HTTP path) |
| **Enforcement point** | Host Linux kernel (`iptables`/`ipset` in `FORWARD` chain) | Per-pod Envoy sidecar (`istio-proxy`) |
| **Applies to stateful & CI pods?** | **Yes** — covers Postgres, Redis, RabbitMQ, MinIO, Registry, BuildKit, Vector, `cloudflared` | **No** — only the 6 opt-in meshed apps (plus Prometheus cert sidecar) |
| **Requires both sides?** | **Yes** — caller Egress AND receiver Ingress must both match | Receiver enforces `AuthorizationPolicy`; caller needs Istio route + TCP `15012` |
| **Host-originated traffic (kubelet probes, containerd NodePort pulls)** | Locally routed on host, normally bypasses `FORWARD`; `registry` policy also whitelists `10.99.99.1/32` and `127.0.0.1/32` defensively | Bypasses Envoy for kubelet probes rewritten by Istio |

## Notable policy details in Varavu

1. **Tight CI build isolation ([k8s/ci/network-policies.yaml](../../../k8s/ci/network-policies.yaml)):**
   `ci-runner -> buildkitd:1234 -> registry-proxy:5001 -> registry:5000`, and `buildkitd -> cargo-proxy:8443 -> internet:443`. BuildKit itself has **zero general internet egress** and **zero direct access to `registry:5000`**; a malicious build step cannot exfiltrate data directly or delete registry tags.
2. **Pre-DNAT vs post-DNAT Kubernetes API rules:**
   Policies for `prometheus`, `vector`, and `registry-gc` permit **both** `10.43.0.0/16:443` (Service `ClusterIP` `10.43.0.1:443`) and `10.99.99.1/32:6443` (the static `dummy0` node API endpoint) so enforcement succeeds regardless of whether `kube-proxy` DNAT runs before or after the policy hook.
3. **Internet egress (`0.0.0.0/0:443`) is scarce:**
   In `pfa`, only `query-service` (currency/external APIs), `ocr-service` (initial Paddle model downloads if uncached), `grafana` (plugin/external hooks if needed), `cloudflared` (`443` + UDP/TCP `7844`), `cluster-test`, `ci-runner`, `cargo-proxy`, and `mirror-base-images` have `0.0.0.0/0` egress. `auth-service`, `command-service`, `frontend`, `edge-router`, and all databases have **zero** internet egress.
4. **No `NetworkPolicy` in Docker Compose:** `docker-compose.yml` puts every container on one flat `finance-network` bridge where any container can reach any other container's port. Always test new service calls against `k8s/apps/network-policies.yaml` before deploying to K3s.

## Worked example: adding a new metrics scrape or service call

Per repository rules ([AGENTS.md](../../../AGENTS.md)), suppose you add a new internal HTTP call from `query-service` to `command-service` on port `8081`:

1. **Caller Egress (`k8s/apps/network-policies.yaml`):** Add `podSelector: {app: command-service}` port `8081` under `query-service-ingress`'s `egress:` block.
2. **Receiver Ingress (`k8s/apps/network-policies.yaml`):** Add `podSelector: {app: query-service}` port `8081` under `command-service-ingress`'s `ingress:` block.
3. **Mesh Authorization (`k8s/apps/mesh-policies.yaml`):** Add `pfa/query-service` under `AuthorizationPolicy/command-service` port `8081`.
4. **Mesh Routing (`k8s/apps/mesh-routes.yaml`):** Add `- port: 8081` + `sourceLabels: {app: query-service}` to the `command-service` route in `VirtualService/forwarded-hosts` if forwarding external `Host` headers.
5. **Render & dry-run:** Run `kubectl kustomize k8s/apps` and (with cluster access) `kubectl apply --dry-run=server -k k8s/apps`.

## Realistic failure case: opening Ingress on the destination but forgetting Egress on the caller

- **Symptom:** A newly wired service call hangs for the full dial timeout (for example, `15s` on `edge-router` or `5s` on `reqwest`/SQLx) and fails with `connection timed out` rather than `connection refused` or `403`.
- **Root cause:** `default-deny` drops unmatched packets silently (`DROP`, not `REJECT`). If `command-service-ingress` allows the caller on Ingress, but the caller's own `NetworkPolicy` does not list `command-service:8081` in its `egress:` block, the SYN packet is silently dropped before leaving the caller's `veth`.
- **Fast triage rule:** A **hang/timeout** points to L3/L4 `NetworkPolicy` or `firewalld`; an **instant `403`** points to Istio `AuthorizationPolicy`; an **instant `503 UC`** points to Istio `PeerAuthentication` / `PassthroughCluster`; an **instant `connection refused`** points to a crashed/unbound target process.

## Safe read-only verification commands

```bash
export KUBECONFIG="$HOME/.kube/k3s.yaml"

# 1. List all NetworkPolicies across pfa and pfa-system
kubectl -n pfa get networkpolicies
kubectl -n pfa-system get networkpolicies

# 2. Inspect both sides of a specific link (e.g., frontend <-> edge-router)
kubectl -n pfa describe networkpolicy frontend-ingress edge-router-ingress

# 3. Verify namespace metadata labels used by cross-namespace namespaceSelectors
kubectl get ns pfa pfa-system kube-system istio-system argo-rollouts --show-labels

# 4. Validate k8s/apps renders cleanly offline
kubectl kustomize k8s/apps >/dev/null && echo "kustomize ok"
```

---

Previous: [Istio and Envoy sidecars](istio-envoy.md) · Next: [Host & K3s overview](../02-host-and-k3s/README.md)
