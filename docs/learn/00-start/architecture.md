[Understand Varavu](../README.md) / [00 · Start](README.md) / [Next · Repo map](repo-map.md)

# Where does a saved expense go on each platform?

Start with the [three deployment diagrams](../../../README.md#architecture-overview). Follow the same transaction through each one. A browser downloads the UI from Workers Static Assets. Android loads its bundled JavaScript. The public API reaches the active backend through the tunnel.

```mermaid
sequenceDiagram
    participant User as App
    participant Edge as API router
    participant Auth
    participant Cmd as Command
    participant DB as PostgreSQL primary
    participant Cache as Redis
    participant Q as Query
    participant Replica as Fedora replica
    User->>Edge: Save an expense
    Edge->>Auth: Verify session and permissions
    Auth-->>Edge: Trusted identity
    Edge->>Cmd: Authenticated write
    Cmd->>DB: Commit expense and change record
    Cmd->>Cache: Advance the user's cache generation
    Cmd-->>Edge: Saved entry
    Edge-->>User: Confirm save
    User->>Edge: Open the ledger
    Edge->>Q: Authorized read
    Q->>Cache: Check cached version and write position
    alt Fedora with a caught-up replica
        Q->>Replica: Read the ledger
    else OCI or primary required
        Q->>DB: Read from the primary
    end
    Q-->>Edge: Ledger entries
    Edge-->>User: Show the saved expense
```

The sequence shows a cache miss. On a hit, Query can serve a matching cached result without reading the ledger again. On Fedora a replica can lag behind a committed write. On OCI both pools point at the same database, so an old cached total can still matter even without replication.

## Compare the three platforms

| Boundary | OCI | Fedora Compose | Fedora K3s |
|---|---|---|---|
| Where the API runs | Compose on the app VM | Containers on the laptop | Pods behind Kubernetes Services |
| Where the ledger lives | PostgreSQL on the data VM | Laptop primary and streaming replica | Primary and replica backed by local persistent volumes |
| How a receipt reaches OCR | Command stores it in MinIO, publishes the image through CloudAMQP and wakes Modal | Local RabbitMQ and GPU worker with MinIO access | RabbitMQ and the GPU worker pod with MinIO access |
| First health check | `varavu oci doctor` | `sudo varavu doctor` | `kubectl -n pfa get rollouts,pods,svc` |
| Deployment source | [OCI overlays](../06-operations/oci-compose.md) and [CLI](../../../scripts/varavu) | [Shared Compose overlay](../../../compose.shared.yml) and [runtime script](../../../scripts/runtime.sh) | [Application manifests](../../../k8s/apps/Kustomization) and [Istio policies](../../../k8s/apps/mesh-policies.yaml) |

### What moves when you switch?

```mermaid
flowchart LR
  Compose["Fedora Compose"] -->|Bind mounts| Disk[("/srv/varavu")]
  K3s["Fedora K3s"] -->|Persistent volumes| Disk
  Disk <-->|"Planned transfer of PostgreSQL and MinIO"| Data[("OCI data VM")]
  OCI["OCI app VM"] -->|Private network| Data
```

On Fedora, systemd keeps Compose and K3s mutually exclusive. Both use the same primary, replica, Redis, RabbitMQ, MinIO and model-cache directories. On OCI the data VM owns a separate copy. The laptop can be offline while OCI serves users.

Run `varavu status` first. Use `varavu switch oci`, `varavu switch compose` or `varavu switch k3s` as the laptop user with SSH access. These commands can stop services and replace the destination data. Confirm which copy contains the newest transactions before switching. Running the CLI with `sudo` selects the Fedora-only path and skips OCI checks. See [switching and recovery](../06-operations/dual-runtime-and-cli.md) and the [OCI runbook](../06-operations/oci-compose.md).

## Trace a stale total

If a new expense appears in search but the summary looks old, compare the same signed-in user's summary with `/api/query/summary?consistency=primary`, keeping currency, date filters and user ID identical. Record the normal response first because the primary read can refresh the cache. Check the write and invalidation if only the primary is correct. If both readings disagree with the expense, inspect currency, filters and whether the entry is included in reports.

The [ledger check](../../../k8s/cluster-test/check.py) uses this distinction. Cleanup deletes expired synthetic records directly in SQL. The test takes a fresh primary baseline, then verifies ordinary reads after create, update, amount patch and deletion.

## Read the repository by boundary

| Question | Start here |
|---|---|
| Where does the app start? | [Web shell](../../../frontend/js/app.js) and [Android asset build](../../../mobile/build-web.mjs) |
| Why did an API request reach Auth? | [Worker](../../../frontend/worker.js), [Traefik routes](../../../edge-router/routes.yaml) and [Auth verification](../../../auth-service/rust/auth/verify.rs) |
| Who may change an expense? | [Command routes](../../../command-service/rust/routes.rs) and the group handler's require_expense_editor |
| Where do balances come from? | [Query routes](../../../query-service/rust/routes.rs) and [balance_rows](../../../query-service/rust/groups.rs) |
| What runs asynchronously? | [Command jobs](../../../command-service/rust/jobs.rs) and [receipt recovery](../../ocr-rabbitmq-recovery.md) |
| Which environment am I looking at? | Compare [Compose](../../../docker-compose.yml) with [Kubernetes resources](../../../k8s/apps/Kustomization) |

Run `kubectl kustomize k8s/apps` locally. In this checkout, Auth, Command and Query render as two-replica Argo Rollouts, Frontend and OCR render as one-replica Rollouts, and Edge Router renders as a one-replica Deployment. Check the desired replica count separately from available pods in a test cluster. When a Ready pod returns a gateway error, check service endpoints, [network reachability](../../../k8s/apps/network-policies.yaml) and [workload identity](../../../k8s/apps/mesh-policies.yaml). An injected Envoy proxy enforces mesh policy where configured. Follow the [opt-in installation and rollback guide](../../../argocd/istio/README.md) before changing it.
