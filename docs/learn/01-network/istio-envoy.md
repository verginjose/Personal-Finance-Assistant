[Understand Varavu](../README.md) / [Network](README.md) / [Previous · Traefik API gateway (`edge-router`)](traefik-api.md) · [Next · Kubernetes NetworkPolicies](network-policies.md)

# How do Istio and Envoy sidecars authenticate and route traffic inside Varavu?

Istio 1.32.2 adds a **zero-trust Layer 7 service mesh** to Varavu's six application workloads (`frontend`, `edge-router`, `auth-service`, `command-service`, `query-service`, `ocr-service`) while keeping injection strictly **opt-in** so databases, Redis, RabbitMQ, MinIO, CI pods, and `cloudflared` stay untouched. Istio splits cleanly into a **control plane** (`istiod` + `istio-cni-node` in `istio-system`) that issues X.509 workload identities and pushes routing config, and a **data plane** (one `istio-proxy` Envoy sidecar container per injected pod) that transparently intercepts TCP, enforces `STRICT` mTLS (mutual Transport Layer Security), checks `AuthorizationPolicy` rules, and performs weighted canary traffic splits for Argo Rollouts.

```mermaid
flowchart TB
  subgraph ControlPlane["Control plane (istio-system)"]
    Istiod["istiod (1 replica, port 15012 xDS + CA)"]
    CNI["istio-cni-node DaemonSet (programs pod iptables)"]
    Kiali["kiali (optional, replicas: 0 by default)"]
  end

  subgraph DataPlane["Data plane (namespace pfa, opt-in sidecar.istio.io/inject=true)"]
    Front["frontend + Envoy (SA: pfa/frontend, :80 PERMISSIVE)"]
    Edge["edge-router + Envoy (SA: pfa/edge-router, STRICT)"]
    Auth["auth-service + Envoy (SA: pfa/auth-service, STRICT)"]
    Cmd["command-service + Envoy (SA: pfa/command-service, STRICT)"]
    Qry["query-service + Envoy (SA: pfa/query-service, STRICT)"]
    OCR["ocr-service + Envoy (SA: pfa/ocr-service, STRICT)"]
    Prom["prometheus (cert-only Envoy -> /etc/prom-certs)"]
  end

  Istiod -. "TCP 15012: SPIFFE certs + xDS routes" .-> Front
  Istiod -. "TCP 15012" .-> Edge
  Istiod -. "TCP 15012" .-> Auth
  Istiod -. "TCP 15012" .-> Cmd
  Istiod -. "TCP 15012" .-> Qry
  Istiod -. "TCP 15012" .-> OCR
  Istiod -. "TCP 15012" .-> Prom

  Front -->|"mTLS :8080"| Edge
  Edge -->|"mTLS :8082 (stable/canary)"| Auth
  Edge -->|"mTLS :8081 (stable/canary)"| Cmd
  Edge -->|"mTLS :8084 (stable/canary)"| Qry
  Qry -->|"mTLS :8100"| OCR
  OCR -->|"mTLS :8081"| Cmd
  Prom -. "HTTPS pod-IP scrapes (client cert) + HTTP :15090" .-> DataPlane
```

The dotted lines from `istiod` represent control-plane traffic on TCP `15012` (explicitly allowed by [k8s/apps/istio-egress.yaml](../../../k8s/apps/istio-egress.yaml)): application HTTP requests never pass through `istiod`. Once Envoy receives its SPIFFE (Secure Production Identity Framework for Everyone) certificate and xDS routing table, all solid arrows execute directly sidecar-to-sidecar in the data plane.

## Control plane installation on K3s (`argocd/istio/`)

Istio is installed via standalone Argo CD applications outside the auto-pruned `pfa-root` tree ([argocd/istio/install.sh](../../../argocd/istio/install.sh) and [argocd/istio/README.md](../../../argocd/istio/README.md)):

1. **`pfa-istio-base`** ([base.yaml](../../../argocd/istio/base.yaml)): Installs Istio CRDs (Custom Resource Definitions).
2. **`pfa-istio-cni`** ([cni.yaml](../../../argocd/istio/cni.yaml)): Runs `istio-cni-node` as a chained CNI (Container Network Interface) plugin configured for K3s paths (`cniBinDir: /var/lib/rancher/k3s/data/cni`, `cniConfDir: /var/lib/rancher/k3s/agent/etc/cni/net.d`, `ambient.enabled: false`). Using the CNI plugin means application pods do **not** need a privileged `istio-init` container with `NET_ADMIN`, keeping namespace `pfa` compliant with Kubernetes `baseline` Pod Security Admission.
3. **`pfa-istio-istiod`** ([istiod.yaml](../../../argocd/istio/istiod.yaml)): Runs 1 replica of `istiod` with `holdApplicationUntilProxyStarts: true` so application containers do not fire startup network calls before Envoy is listening on `15001`/`15006`.
4. **`pfa-kiali`** ([kiali.yaml](../../../argocd/istio/kiali.yaml)): Optional read-only mesh graph UI (`replicas: 0` by default; toggled on via `./start.sh --with-kiali` or `./argocd/istio/kiali.sh on`).

## Workload identities, `PeerAuthentication`, and `AuthorizationPolicy`

Every meshed app has its own Kubernetes `ServiceAccount` in [k8s/apps/mesh-accounts.yaml](../../../k8s/apps/mesh-accounts.yaml) with `automountServiceAccountToken: false` on the app container—Envoy uses a projected token to obtain a short-lived X.509 certificate carrying the SPIFFE URI `spiffe://cluster.local/ns/pfa/sa/<service-account>`.

[k8s/apps/mesh-policies.yaml](../../../k8s/apps/mesh-policies.yaml) enforces the exact call matrix:

| Destination workload | `PeerAuthentication` mode | Allowed callers (`AuthorizationPolicy`) | Ports & HTTP path constraints |
|---|---|---|---|
| `frontend` | `STRICT` overall, port `80` **`PERMISSIVE`** | Any source on port `80` (restricted at L3/L4 by `frontend-ingress` `NetworkPolicy` to `kube-system`, `cloudflared`, `argo-rollouts`, `cluster-test`) | Port `80` (plaintext ingress exception) |
| `edge-router` | `STRICT` | `pfa/frontend` on `8080`; `pfa/prometheus` on `9090` (`GET /metrics` only) | `8080`, `9090` (`appProtocol: http`) |
| `auth-service` | `STRICT` | `pfa/edge-router` on `8082`; `pfa/prometheus` on `9090` (`GET /actuator/prometheus` only) | `8082`, `9090` (`appProtocol: http`) |
| `command-service` | `STRICT` | `pfa/edge-router` & `pfa/ocr-service` on `8081`; `pfa/prometheus` on `8081` (`GET /actuator/prometheus`) | `8081` |
| `query-service` | `STRICT` | `pfa/edge-router` on `8084`; `pfa/prometheus` on `8084` (`GET /actuator/prometheus`) | `8084` |
| `ocr-service` | `STRICT` | `pfa/query-service` on `8100`; `pfa/prometheus` on `8100` (`GET /metrics`) | `8100` |

Notice **Prometheus's special certificate-only sidecar** in [k8s/infrastructure/prometheus.yaml](../../../k8s/infrastructure/prometheus.yaml): Prometheus sets `includeInboundPorts: ""` and `includeOutboundIPRanges: ""` so Envoy intercepts **no** Prometheus traffic, and instead writes rotating mTLS certs via `OUTPUT_CERTS: /etc/istio-output-certs` into an in-memory `emptyDir` mounted at `/etc/prom-certs`. Prometheus then scrapes meshed pod IPs directly over HTTPS using that client cert, while scraping Envoy's own stats over plaintext TCP `15090` (scoped by `istio-sidecar` `NetworkPolicy`).

## Why `forwarded-hosts` `VirtualService` and `DestinationRule` exist

This is one of the most important mesh subtleties in Varavu ([k8s/apps/mesh-routes.yaml](../../../k8s/apps/mesh-routes.yaml) and [k8s/apps/destination-rules.yaml](../../../k8s/apps/destination-rules.yaml)):

- Browser and Ingress requests arrive with `Host: verginjose.cloud`, `Host: finance.local`, or `Host: 127.0.0.1` (mapped from `localhost` by Nginx's `$mesh_host`).
- Nginx and `edge-router` preserve that original `Host` header across internal hops.
- By default, Envoy routes outbound HTTP by matching the `Host` header against known Kubernetes Service hostnames. If `verginjose.cloud` is not bound to a mesh route, Envoy sends the connection to `PassthroughCluster` (plaintext, no mTLS) — which the destination's `STRICT` `PeerAuthentication` immediately rejects!
- The namespace-local (`exportTo: ["."]`) `forwarded-hosts` `VirtualService` explicitly binds `verginjose.cloud`, `finance.local`, `"127.0.0.1"`, and the four Service FQDNs on ports `8080`, `8082`, `8081`, and `8084` (matching `sourceLabels`), keeping traffic on authenticated mTLS clusters **and** giving Argo Rollouts named routes (`auth-service`, `command-service`, `query-service`) to shift weights between `stable` and `canary` subsets defined in `DestinationRule`.

## Worked example: Canary traffic split on `query-service`

When a new `query-service` image tag merges to `master`:

1. Argo CD syncs the `Rollout` in [k8s/apps/query-service.yaml](../../../k8s/apps/query-service.yaml).
2. Argo Rollouts starts one canary pod (`maxSurge: 1`, `maxUnavailable: 0`) labeled with the new `rollouts-pod-template-hash` and updates `DestinationRule/query-service` subset `canary` to match that hash.
3. Argo Rollouts patches `VirtualService/forwarded-hosts` route `query-service` to `weight: 90` (`stable`) and `weight: 10` (`canary`).
4. `istiod` pushes the updated xDS route weights over TCP `15012` to `edge-router`'s Envoy sidecar.
5. `edge-router` Traefik itself never changes config—its Envoy sidecar sends 10% of `GET /api/query/*` traffic over mTLS to the canary pod while Prometheus scrapes destination Envoy metrics (`istio_requests_total`, `istio_request_duration_milliseconds_bucket`) every 5 seconds for `rust-canary-health`.

## Realistic failure case: `503 UC` on `PassthroughCluster` or `403 RBAC: access denied`

1. **`503 UC` (Upstream Connection termination) on `PassthroughCluster`:** Happens if you access the app via a hostname not listed in `forwarded-hosts` (for example, hitting `frontend` with a raw IP or new domain). Direct `wget http://edge-router:8080/...` checks still pass because `edge-router.pfa.svc.cluster.local` is in `hosts:`, hiding the bug until you test with `--header='Host: <public-host>'` as required by [argocd/istio/README.md](../../../argocd/istio/README.md).
2. **`403 RBAC: access denied` from Envoy:** Happens if a new service-to-service call is added (or Prometheus scrapes a new metric path) without adding the caller's `ServiceAccount` (`pfa/<name>`) and HTTP path to [k8s/apps/mesh-policies.yaml](../../../k8s/apps/mesh-policies.yaml), or if a Service port omits `appProtocol: http` when `AuthorizationPolicy` filters by `methods:`/`paths:`.
3. **Missing certificates / pods stuck starting:** Check [k8s/apps/istio-egress.yaml](../../../k8s/apps/istio-egress.yaml) — if TCP `15012` egress to `istio-system/istiod` is blocked, Envoy cannot fetch its SPIFFE certificate and `holdApplicationUntilProxyStarts: true` holds the app container indefinitely.

## Safe read-only verification commands

```bash
export KUBECONFIG="$HOME/.kube/k3s.yaml"

# 1. Confirm control plane and all six injected app pods (expect 2/2; Prometheus 3/3)
kubectl -n istio-system get pods
kubectl -n pfa get pods -l sidecar.istio.io/inject=true -o wide

# 2. Inspect PeerAuthentication, AuthorizationPolicy, VirtualService, DestinationRule
kubectl -n pfa get peerauthentications,authorizationpolicies,virtualservices,destinationrules

# 3. Verify mTLS counters directly on query-service's Envoy proxy
kubectl -n pfa exec deploy/query-service -c istio-proxy -- \
  pilot-agent request GET stats/prometheus 2>/dev/null | grep 'istio_requests_total.*mutual_tls' | head -n 5

# 4. Test an internal call with the real public Host header (tests forwarded-hosts)
kubectl -n pfa exec svc/frontend -c frontend -- \
  wget -qO- --header='Host: verginjose.cloud' http://edge-router:8080/api/query/health
```

Note: In this checkout, `query-service` is an Argo `Rollout` (not a `Deployment`), so if `deploy/query-service` is absent on your cluster, use `svc/query-service` or a specific pod name returned by `kubectl -n pfa get pods -l app=query-service`.

---

Previous: [Traefik API gateway (`edge-router`)](traefik-api.md) · Next: [Kubernetes NetworkPolicies](network-policies.md)
