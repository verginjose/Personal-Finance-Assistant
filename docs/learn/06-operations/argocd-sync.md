[Understand Varavu](../README.md) / [Operations](README.md) / [Previous · GitHub Actions](github-actions.md) / [Next · Secrets and rotation](secrets-and-rotation.md)

# How do Argo CD, Argo Rollouts, and Istio coordinate cluster reconciliation?

Argo CD is the sole reconciler of cluster state for Varavu. A single root Application (`pfa-root` in [argocd/root.yaml](../../../argocd/root.yaml)) implements the app-of-apps pattern over `argocd/apps/`, managing six layered child Applications on `targetRevision: master` with `automated.prune: true` and `automated.selfHeal: true`. Meanwhile, Istio and Argo Rollouts themselves are installed as standalone components outside the auto-pruned PFA tree so a sync error cannot delete shared Custom Resource Definitions (CRDs).

For progressive delivery, `auth-service`, `command-service`, and `query-service` use Istio-weighted Argo Rollouts canaries (10% → 50% with Prometheus analysis), `frontend` uses a blue-green Rollout, and `ocr-service` uses a single-replica zero-surge Rollout to release the single GPU cleanly.

```mermaid
flowchart TB
  Git["GitHub master\n(push webhook HMAC -> /api/webhook\n+ 60s poll fallback)"] --> Root["pfa-root (argocd)\npath: argocd/apps"]
  Root -->|"wave 0"| S["pfa-secrets\nk8s/sealed -> pfa"]
  Root -->|"wave 1"| I["pfa-infra\nk8s/infrastructure +\nk8s/config/infra -> pfa"]
  Root -->|"wave 2"| A["pfa-apps\nk8s/apps -> pfa\n(PruneLast + ignoreDifferences)"]
  Root -->|"wave 2"| Sys["pfa-system\nk8s/system -> pfa-system\n(ignore buildkitd replicas)"]
  Root -->|"wave 3"| CI["pfa-ci\nk8s/ci -> pfa\n(ignore registry readonly)"]
  Root -->|"wave 4"| Edge["pfa-edge\nk8s/edge -> pfa"]
  Manual["Standalone installers\n(outside pfa-root auto-prune)"] --> Istio["argocd/istio/install.sh\n(base, cni, istiod, kiali@0)"]
  Manual --> Roll["argocd/rollouts/install.sh\n(argo-rollouts controller + CRDs)"]
```

The diagram reflects [argocd/root.yaml](../../../argocd/root.yaml), [argocd/apps/](../../../argocd/apps/20-apps.yaml), [argocd/istio/README.md](../../../argocd/istio/README.md), and [argocd/rollouts/README.md](../../../argocd/rollouts/README.md). Actual sync status, webhook deliveries, and active Rollout steps require querying the running cluster.

## App-of-apps layering and AppProject guardrails

Each child Application belongs to a dedicated `AppProject` in [argocd/projects.yaml](../../../argocd/projects.yaml), while the `default` project explicitly denies all sources, destinations, and resources (`sourceRepos: []`, `destinations: []`):

| Application | Sync wave | Source path(s) | Destination namespace | Notable `ignoreDifferences` / sync options |
|---|---|---|---|---|
| [pfa-secrets](../../../argocd/apps/05-secrets.yaml) | `0` | `k8s/sealed` | `pfa` (`pfa-secrets` project also allows `pfa-system` for `SealedSecret` only) | `CreateNamespace=false` |
| [pfa-infra](../../../argocd/apps/10-infra.yaml) | `1` | `k8s/infrastructure` + `k8s/config/infra` | `pfa` (project also allows `kube-system` for CoreDNS custom ConfigMap) | Multi-source Application; `clickhouse-init` (historical) and `grafana-datasources` note in comments (see below) |
| [pfa-apps](../../../argocd/apps/20-apps.yaml) | `2` | `k8s/apps` | `pfa` | `PruneLast=true`, `RespectIgnoreDifferences=true`; ignores Rollouts-managed `rollouts-pod-template-hash` on `frontend`/`frontend-preview` Services and Rust `DestinationRule` subsets, plus canary route weights on `VirtualService/forwarded-hosts` |
| [pfa-system](../../../argocd/apps/25-system.yaml) | `2` | `k8s/system` | `pfa-system` | Ignores `/spec/replicas` on `Deployment/buildkitd` so on-demand CI scaling is not reverted |
| [pfa-ci](../../../argocd/apps/30-ci.yaml) | `3` | `k8s/ci` | `pfa` | Ignores `REGISTRY_STORAGE_MAINTENANCE_READONLY` env value on `Deployment/registry` so `registry-gc` can toggle read-only mode |
| [pfa-edge](../../../argocd/apps/40-edge.yaml) | `4` | `k8s/edge` | `pfa` | Deliberately excludes optional `k8s/optional/cloudflared.yaml` |

Two subtle details from [argocd/apply.sh](../../../argocd/apply.sh) and [argocd/projects.yaml](../../../argocd/projects.yaml):
- **Optional Argo controllers scaled to 0:** `argocd/apply.sh` scales `argocd-applicationset-controller`, `argocd-dex-server`, and `argocd-notifications-controller` to `0` replicas on the laptop cluster to save memory.
- **UI resource-tree visibility:** Workload `AppProject` allowlists explicitly include core `Pod` and `apps/ReplicaSet` alongside parent controllers so child pods appear in Argo CD's resource tree.
- **Historical comments vs. current manifests:** Comments in [10-infra.yaml](../../../argocd/apps/10-infra.yaml) still mention ClickHouse, whereas `k8s/infrastructure/` now deploys [victorialogs.yaml](../../../k8s/infrastructure/victorialogs.yaml) and `k8s/config/infra/` includes [grafana-datasources.yaml](../../../k8s/config/infra/grafana-datasources.yaml) referencing Secret-backed `$__env{...}` variables.

## Sync triggers: GitHub webhook + polling fallback

- **Event-driven push webhook:** GitHub sends push events to `https://argocd.verginjose.cloud/api/webhook` (which has a narrow Cloudflare Access path-bypass policy). Argo CD authenticates the raw payload via `X-Hub-Signature-256` against `webhook.github.secret` in `Secret/argocd-secret` (configured from `ARGOCD_WEBHOOK_SECRET` in `.env` by `argocd/apply.sh`).
- **Repository credential preference:** `argocd/apply.sh` prefers a read-only SSH deploy key (`ARGO_DEPLOY_KEY_FILE`) over the runner GitHub App or a PAT so runner credentials and Git read credentials remain isolated.
- **Polling fallback:** Argo CD defaults to 180 seconds; [k8s/ci/README.md](../../../k8s/ci/README.md) documents patching `argocd-cm` to `timeout.reconciliation: "60s"` with `15s` jitter (cluster state, not committed in a manifest—reapply if `argocd-cm` is recreated).

## Progressive delivery: Argo Rollouts and Istio

From [argocd/rollouts/README.md](../../../argocd/rollouts/README.md) and [argocd/istio/README.md](../../../argocd/istio/README.md):

- **Rust services (`auth-service`, `command-service`, `query-service`):** 2 stable replicas; canary steps send **10%** then **50%** via Istio `VirtualService/forwarded-hosts` and `DestinationRule` subsets. Each step launches a bounded 300-request synthetic read Job after 45 seconds, then evaluates `rust-canary-health` at 5 minutes across 3 Prometheus range samples (15 seconds apart, 270-second lookback):
  - **Pass:** 3 passes for both metrics (≤2% HTTP 5xx and ≤500 ms p95).
  - **Abort:** 3 failures for either metric automatically abort and shift traffic back to stable.
  - **Inconclusive (pause):** Fewer than 10 estimated requests per window, missing data, or mixed samples pause the Rollout for operator inspection.
- **Frontend:** Blue-green Rollout (`frontend` active Service + `frontend-preview` Service). A pre-promotion analysis reads the preview manifest and service worker twice before switching selectors, keeping the old ReplicaSet up for 30 seconds during convergence.
- **OCR (`ocr-service`):** Single GPU, single replica, `maxSurge: 0`, `maxUnavailable: 1`—terminates the old pod to free `nvidia.com/gpu: 1` before scheduling the replacement.
- **Istio 1.32.2 sidecars:** Opt-in per pod (`sidecar.istio.io/inject: "true"`), strict mTLS via `PeerAuthentication` (with a plaintext exception on `frontend` port 80 for Traefik/Cloudflared ingress), service-account `AuthorizationPolicy` rules, and optional Kiali (`./argocd/istio/kiali.sh on`, scaled to 0 by default).

## Worked example: opting into the `k8s/home-safe` overlay

By default, `pfa-apps` points at `path: k8s/apps` (2 replicas each for Auth, Command, and Query). To switch to the laptop-friendly `home-safe` profile ([k8s/home-safe/README.md](../../../k8s/home-safe/README.md)):

1. Preview rendered diffs locally with `kubectl kustomize k8s/home-safe` and verify compatible service images are promoted.
2. Point `pfa-apps` at `k8s/home-safe` in Git (`argocd/apps/20-apps.yaml`), which patches Auth and Query to 1 replica, sets `PFA_HOME_SAFE=true` on Auth and OCR, lowers DB pools (`5`/`10`/`8` + `3`), and sets `TOKIO_WORKER_THREADS=2`.
3. Roll back by reverting `path` back to `k8s/apps`.

## Realistic failure case: HTTP 503 (`UC` on `PassthroughCluster`) after changing a domain or port

When Nginx or Traefik forwards a browser `Host` header across Istio sidecar hops, Envoy matches it against `VirtualService/forwarded-hosts` ([k8s/apps/mesh-routes.yaml](../../../k8s/apps/mesh-routes.yaml)). If a new hostname alias is missing from `forwarded-hosts`, direct pod-to-service health checks still pass, while real browser traffic fails with HTTP `503` (`UC` on `PassthroughCluster`). Always verify rendered manifests with `kubectl kustomize k8s/apps`, `kubectl apply --dry-run=server -k k8s/apps`, and real Host-header requests through `frontend` → `edge-router`.

## Safe read-only verification

Validate manifests and canary PromQL rules without modifying cluster state:

```bash
kubectl kustomize k8s/apps >/dev/null
kubectl apply --dry-run=server -k k8s/apps
kubectl -n argocd get applications
kubectl -n pfa get rollouts.argoproj.io
kubectl -n pfa get analysisruns
kubectl -n pfa get pods -l sidecar.istio.io/inject=true
```
