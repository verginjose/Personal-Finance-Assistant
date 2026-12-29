[Understand Varavu](../README.md) / [Network](README.md) / [Previous · Overview](README.md) · [Next · Cloudflare Tunnel](cloudflare-tunnel.md)

# Where do DNS names resolve and where does TLS terminate in Varavu?

Varavu does not have a single DNS (Domain Name System) resolver or a single TLS (Transport Layer Security) boundary. Instead, name resolution splits cleanly into **public internet DNS** (for `verginjose.cloud` and its subdomains), **host-local naming** (`/etc/hosts` for `finance.local` and `127.0.0.1` for port-forwards), and **in-cluster CoreDNS** (`*.pfa.svc.cluster.local`). Likewise, encryption terminates and re-encrypts at four separate trust domains: Cloudflare Edge TLS for public clients, Istio mTLS (mutual Transport Layer Security) between the six meshed application pods, private-CA (Certificate Authority) TLS for PostgreSQL, and dedicated-CA mTLS for the in-cluster OCI (Open Container Initiative) image registry and BuildKit.

```mermaid
flowchart TB
subgraph Public["Cloudflare"]
    Browser["Browser"] -->|"HTTPS"| Worker["Worker"]
    Worker -->|"Static content"| Assets["Assets"]
    Worker -->|"API over HTTPS"| CF["API hostname"]
    CF -->|"Encrypted tunnel"| CFD["cloudflared pod"]
  end
  subgraph Mesh["K3s application network"]
    CFD -->|"HTTP :8080"| Edge["edge-router and Envoy"]
    Edge -->|"Mesh mTLS"| Apps["Auth, Command and Query"]
  end
  subgraph DataPlane["Stateful & CI trust domains (private CAs)"]
    Apps -->|"PostgreSQL TLS verify-full :5432"| PG["postgres-primary / replica"]
    Apps -->|"Plaintext TCP (NetworkPolicy-scoped)"| State["Redis :6379 / RabbitMQ :5672 / MinIO :9000"]
    Kubelet["Host containerd"] -->|"Registry mTLS :30500 (127.0.0.1 SAN)"| Reg["registry pod :5000"]
  end
```

The diagram groups connections by where their identities are verified. Clients validate the public certificate at Cloudflare. K3s workloads authenticate one another through the mesh, and PostgreSQL uses a separate CA.

## DNS resolution domains in Varavu

| Name / pattern | Who resolves it | What it returns | Repo source or runtime boundary |
|---|---|---|---|
| `verginjose.cloud`, `grafana.verginjose.cloud`, `argocd.verginjose.cloud` | Client's recursive resolver -> Cloudflare authoritative DNS | Cloudflare Anycast edge IPs (proxied CNAME to the tunnel) | Managed in Cloudflare DNS (runtime fact; not stored in Git) |
| `mobile.verginjose.cloud` | Bundled inside Android Capacitor WebView | Synthetic local origin served from app assets (`androidScheme: https`), not a public server | [mobile/capacitor.config.json](../../../mobile/capacitor.config.json) and [frontend/nginx.conf](../../../frontend/nginx.conf) |
| `finance.local` | Laptop `/etc/hosts` | `127.0.0.1` | Documented in [k8s/RUNBOOK.md](../../../k8s/RUNBOOK.md) and [k8s/edge/ingress.yaml](../../../k8s/edge/ingress.yaml) |
| `edge-router`, `postgres-primary`, `redis`, `minio`, `rabbitmq` | CoreDNS (`10.43.0.10:53`) in K3s; Docker embedded DNS in Compose | Service `ClusterIP` (`10.43.0.0/16`) in K3s; container IP on `finance-network` in Compose | Service manifests in `k8s/apps/` and `k8s/infrastructure/` |
| External domains from pods (e.g., GitHub, Cloudflare edge, crates.io) | CoreDNS -> `1.1.1.1` / `8.8.8.8` | Public A/AAAA records | Pinned in [k8s/infrastructure/coredns-custom.yaml](../../../k8s/infrastructure/coredns-custom.yaml) |

## TLS termination and identity boundaries

| Boundary | Initiator | Destination & port | TLS mode | Verification & identity |
|---|---|---|---|---|
| Browser -> Cloudflare | User browser / Android | Cloudflare edge `443` | Public HTTPS (TLS 1.2/1.3) | Browser verifies public cert for `verginjose.cloud` |
| Cloudflare <-> `cloudflared` | `cloudflared` pod (outbound!) | Cloudflare tunnel endpoints `UDP/TCP 7844`, `TCP 443` | Tunnel-authenticated TLS / QUIC | Authenticated by `CLOUDFLARE_TUNNEL_TOKEN` from `cloudflared-secrets` |
| Connector to API gateway | `cloudflared` pod | `edge-router.pfa.svc.cluster.local:8080` | HTTP on the tunnel origin hop. The [gateway policy](../../../k8s/apps/mesh-policies.yaml) permits plaintext on this port. |
| Gateway to Rust services | `edge-router` | Auth, Command and Query Services | Istio mutual TLS in the meshed K3s installation |

| Prometheus -> meshed app metrics | `prometheus` container | Pod IPs on `9090`, `8081`, `8084`, `8100` | HTTPS with rotating Istio client cert | Certificate-only Envoy writes certs to `/etc/prom-certs`; server SAN check skipped for direct pod-IP scrapes ([argocd/istio/README.md](../../../argocd/istio/README.md)) |
| Host `containerd` -> `registry` | Host `containerd` process | `127.0.0.1:30500` (NodePort -> `5000`) | Dedicated-CA mTLS | `/etc/rancher/k3s/registries.yaml` presents `registry-client` cert; registry server cert carries `127.0.0.1` SAN ([setup-registry.sh](../../../k8s/ci/setup-registry.sh)) |
| `ci-runner` -> `buildkitd` | `ci-runner` pod (`pfa`) | `buildkitd.pfa-system.svc.cluster.local:1234` | Dedicated-CA mTLS | `buildkitd` requires client cert signed by CI CA ([buildkit.yaml](../../../k8s/system/buildkit.yaml)) |
| Local `docker-compose.yml` | Host / sibling containers | Compose `finance-network` | Plaintext between containers | Local dev only; does not mirror Istio mTLS or PostgreSQL private-CA TLS |

> **Runtime facts requiring live verification:** The exact public certificate issuer/expiry on `verginjose.cloud`, Cloudflare's SSL/TLS encryption mode (e.g., Full vs Flexible), and the remaining validity of `.certs/postgres/` and `.certs/` on the laptop (PostgreSQL certificates are issued for one year per [k8s/RUNBOOK.md](../../../k8s/RUNBOOK.md)) must be checked against the live host and domain.

## Worked example: `GET https://verginjose.cloud/api/query/health`

1. **Public DNS:** The user's device resolves `verginjose.cloud` via its ISP or mobile DNS resolver and receives a Cloudflare edge IP (not your laptop's home IP).
2. **Edge TLS:** The browser completes a TLS handshake with Cloudflare's nearest point of presence (PoP) and sends `GET /api/query/health` with `Host: verginjose.cloud`.
3. **Worker:** It forwards the API request to `api.verginjose.cloud`, preserving the path and query string.
4. **Tunnel:** The connector forwards the request to `edge-router:8080`. Compose resolves this through Docker DNS. K3s uses CoreDNS.
5. **Service:** Traefik routes the health check to Query. For authenticated ledger reads, it also passes the request through Auth.

6. **PostgreSQL check:** When `query-service` touches PostgreSQL, it resolves `postgres-replica` via CoreDNS and negotiates PostgreSQL TLS (`PGSSLMODE=verify-full`) directly—outside Istio—verifying the server certificate against `/etc/postgres-ca/ca.crt`.

## Realistic failure case: expired or mismatched PostgreSQL CA/certificate

Because `auth-service`, `command-service`, `query-service`, and `postgres-replica` all enforce `PGSSLMODE=verify-full` and PostgreSQL rejects plaintext connections in `pg_hba.conf`, an expired server certificate (1-year lifetime) or a CA mismatch after a partial rotation causes every Rust pod to fail database connections immediately with a TLS verification error, even though TCP port `5432` and `NetworkPolicy` are completely open.

- **How it looks:** Pods stay Running (or fail `readinessProbe`), logs show TLS handshake / certificate verification errors, and `postgres-primary-0` stays healthy locally because `pg_isready` uses the local Unix socket inside the pod.
- **How Varavu avoids partial breaks:** [k8s/RUNBOOK.md](../../../k8s/RUNBOOK.md) documents `python3 scripts/provision-postgres-tls.py --renew`, which preserves the existing CA trust anchor during routine renewal so clients do not need a staged CA cutover.

## Safe read-only verification commands

```bash
# 1. Inspect public DNS and edge TLS certificate (requires internet access)
dig +short verginjose.cloud
echo | openssl s_client -servername verginjose.cloud -connect verginjose.cloud:443 2>/dev/null \
  | openssl x509 -noout -subject -issuer -dates

# 2. Check local /etc/hosts override for K3s Traefik Ingress
grep -E 'finance\.local' /etc/hosts || true

# 3. Verify PostgreSQL TLS mode and active encrypted sessions inside the cluster
export KUBECONFIG="$HOME/.kube/k3s.yaml"
kubectl -n pfa get configmap postgres-ca
kubectl -n pfa exec postgres-primary-0 -c postgres -- \
  psql -U pfa_admin -d "${DB_NAME:-postgres}" -c "SELECT ssl, version, count(*) FROM pg_stat_ssl GROUP BY 1, 2;"

# 4. Inspect Istio PeerAuthentication modes across the six application pods
kubectl -n pfa get peerauthentications -o wide
```

Illustrative output for `pg_stat_ssl` when all remote clients negotiate TLS 1.3 and local socket probes remain non-SSL:

```text
 ssl | version | count
-----+---------+-------
 t   | TLSv1.3 |    14
 f   |         |     1
```

---

Previous: [Network overview](README.md) · Next: [Cloudflare Tunnel](cloudflare-tunnel.md)
