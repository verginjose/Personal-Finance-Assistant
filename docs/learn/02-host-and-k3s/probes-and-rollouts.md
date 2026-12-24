[Understand Varavu](../README.md) / [Host and K3s](README.md) / [Previous · Scheduling, limits, and `home-safe`](scheduling-and-limits.md) · [Next · Volumes, `local-path` PVCs, and backups](volumes-and-storage.md)

# How do Kubernetes probes, lifecycle hooks, and Argo Rollouts keep deployments safe without downtime?

A pod showing `Running` only means its process started—not that it can serve traffic or survive an upgrade. Varavu combines **three kubelet probes** (`startupProbe`, `readinessProbe`, `livenessProbe`), **`postStart` / `initContainer` hooks**, and **Argo Rollouts** progressive delivery (blue-green for `frontend`, Prometheus-gated canary for the three Rust services, and `maxSurge: 0` stop-first replacement for single-GPU `ocr-service`) so broken releases are caught automatically before all users see them.

```mermaid
flowchart LR
  Commit["Git tag bump on master"] --> ArgoCD["Argo CD syncs Rollout"]
  ArgoCD --> Choice{"Workload strategy"}

  Choice -->|"frontend (Blue-Green)"| BG["Start preview pod -> frontend-preview Service"]
  BG --> BGCheck["AnalysisTemplate frontend-preview (manifest + service-worker x2)"]
  BGCheck -->|"Pass"| BGPromote["Switch frontend Service selector; hold old RS 30s"]
  BGCheck -->|"Fail"| BGAbort["Keep stable active"]

  Choice -->|"auth / command / query (Canary)"| C10["Start canary pod (maxSurge: 1) -> Istio 10% weight"]
  C10 --> Job1["45s: canary-traffic Job (300 reads) -> 5m: Prometheus 5xx<=2% & p95<=500ms (3 samples)"]
  Job1 -->|"Pass"| C50["Shift Istio to 50% weight -> repeat analysis"]
  C50 -->|"Pass"| C100["Promote 100% stable"]
  Job1 & C50 -->|"3 failures"| CAbort["Abort & restore 100% stable"]

  Choice -->|"ocr-service (Single GPU)"| OCR["maxSurge: 0, maxUnavailable: 1 -> stop old pod -> free GPU -> start new pod"]
```

Every workload uses the rollout strategy that matches its hardware and protocol constraints: stateless Rust APIs behind Istio use weighted canary steps; `frontend` sits outside mesh routing (`cloudflared` and K3s Ingress talk directly to `svc/frontend`) so it uses Service-selector blue-green; and `ocr-service` owns the sole NVIDIA GPU and a `ReadWriteOnce` model-cache PVC so it terminates the old pod before scheduling its successor.

## Probe design across Varavu workloads

| Workload | `startupProbe` | `readinessProbe` | `livenessProbe` | Why it is configured this way |
|---|---|---|---|---|
| `auth-service` | `GET :9090/actuator/health/liveness` (`5s` x `40`) | `GET :9090/actuator/health/readiness` (`10s`) | `GET :9090/actuator/health/liveness` (`15s`) | Dedicated management port `9090` isolates probes from port `8082` traffic |
| `command-service` / `query-service` | `GET :8081` / `:8084` `/actuator/health/liveness` (`5s` x `40`) | `/actuator/health/readiness` (`10s`) | `/actuator/health/liveness` (`15s`) | Up to 200s startup runway; `terminationGracePeriodSeconds: 30` drains in-flight requests |
| `edge-router` | `GET :9090/ping` (`5s` x `40`) | `GET :9090/ping` (`10s`) | `GET :9090/ping` (`15s`) | Plain Deployment (`maxUnavailable: 0, maxSurge: 1`); management port `9090` |
| `frontend` | None | `GET :80/` (`initialDelay: 3s`, `10s`) | `GET :80/` (`initialDelay: 15s`, `20s`) | `initContainer: wait-for-edge` blocks startup until `edge-router` DNS resolves |
| `ocr-service` | `GET :8100/health` (`initialDelay: 30s`, `10s` x `30` = ~5.5 min) | `GET :8100/ready` (`15s`) | `GET :8100/health` (`30s`) | Long startup runway for PaddleOCR model load; `/ready` verifies RabbitMQ consumer; `terminationGracePeriodSeconds: 5` releases GPU promptly |
| `postgres-primary` / `replica` | None | `exec: pg_isready` (`10s` / `15s` delay) | `exec: pg_isready` (`30s` / `40s` delay) | Local Unix socket check avoids TLS auth overhead |
| `redis` | None | `exec: redis-cli ... ping` | `exec: redis-cli ... ping` | Authenticates with `$REDIS_PASSWORD` from `redis-secrets` |
| `rabbitmq` | None | `exec: rabbitmq-diagnostics -q ping` (`10s`) | `exec: rabbitmq-diagnostics -q ping` (`30s`) | Plus `lifecycle.postStart` runs `ensure-service-user.sh` to reconcile user + queue max-length policies (`ocr-jobs` max 3, `overflow: reject-publish`) |
| `registry` | None | `tcpSocket: 5000` (`10s`) | `tcpSocket: 5000` (`20s`) | Must be TCP, not HTTP: `registry` requires mTLS client certs that kubelet probes do not present ([registry.yaml](../../../k8s/ci/registry.yaml)) |
| `buildkitd` (`pfa-system`) | None | `exec: buildctl --tlscacert ... debug info` | None | Uses `debug info` (not `debug workers`, which reruns architecture probes under seccomp) |

## How Argo Rollouts canary analysis works (`rust-canary-health`)

Defined in [k8s/apps/canary-analysis.yaml](../../../k8s/apps/canary-analysis.yaml) and documented in [argocd/rollouts/README.md](../../../argocd/rollouts/README.md):

1. **Steps:** `setWeight: 10` -> `rust-canary-health` -> `setWeight: 50` -> `rust-canary-health` -> promote (`100%`). Allow ~10 minutes total for both stages (`progressDeadlineSeconds: 600` per step).
2. **Bounded synthetic traffic (`canary-traffic` Job):** Starts 45 seconds into each step (`sidecar.istio.io/inject: "false"`, `ndots: 1`, `activeDeadlineSeconds: 210`). It sends 300 authenticated read requests through `http://frontend.pfa.svc.cluster.local.` using synthetic accounts so the canary always receives enough traffic even on a quiet laptop without creating ledger or receipt fixtures.
3. **Prometheus range queries (`initialDelay: 300s`):** Evaluates three samples 15 seconds apart (`now() - 30s` to `now()`, step `15s`), each covering a 270-second lookback of destination Envoy metrics (`istio_requests_total`, `istio_request_duration_milliseconds_bucket`) filtered to `revision="{{args.revision}}"` and `source_app=~"edge-router|ocr-service"`:
   - **`http-5xx-fraction`:** Pass if all 3 samples `<= 0.02` (2% 5xx); fail/abort if all 3 `> 0.02`.
   - **`p95-milliseconds`:** Pass if all 3 samples `<= 500` ms; fail/abort if all 3 `> 500` ms.
   - **Minimum volume guard:** Each window requires `>= 10` estimated requests. Fewer than 10 requests, missing data, or mixed pass/fail across the 3 samples returns **Inconclusive** and pauses the rollout for operator inspection rather than blindly promoting or aborting.
4. **Faster canary scrapes:** While a canary pod exists (`release-track: canary`), Prometheus scrapes its Envoy sidecar every 5 seconds instead of the steady-state 30 seconds.

## Worked example: `frontend` blue-green promotion

1. A commit updates `frontend/` and CI bumps the digest in [k8s/apps/frontend.yaml](../../../k8s/apps/frontend.yaml).
2. Argo Rollouts spins up a new ReplicaSet wired to `Service/frontend-preview` while live users stay on `Service/frontend`.
3. `AnalysisTemplate/frontend-preview` makes two HTTP checks (5s apart after 10s delay) against `http://frontend-preview.pfa.svc.cluster.local/manifest.webmanifest` (expecting `$.name == "Varavu"`) and `/service-worker.js` (expecting `addEventListener`).
4. Once both pass, Argo Rollouts atomically switches `Service/frontend`'s `rollouts-pod-template-hash` selector to the new pod and keeps the old ReplicaSet running for `scaleDownDelaySeconds: 30` so in-flight requests drain cleanly.

## Realistic failure case: canary pauses as `Inconclusive` or `registry` fails an HTTP probe

1. **Canary stuck `Paused` (`Inconclusive`):** If `canary-traffic` fails to generate >= 10 requests hitting the canary pod during the 270s window (for example, `synthetic-credentials` is missing or Prometheus lost its Envoy scrape target), `rust-canary-health` neither passes nor aborts—it pauses the Rollout at 10% weight so you can inspect `kubectl -n pfa describe analysisrun <name>` and either fix/promote or run `kubectl argo rollouts abort <service> -n pfa`.
2. **Changing `registry` probe from `tcpSocket` to `httpGet`:** Because `registry` enforces `clientcas` (mTLS client cert required) and `kubelet` cannot attach a custom client cert to `httpGet`, switching to an HTTP probe puts `registry` into an endless `Unhealthy` restart loop even though the server is healthy.

## Safe read-only verification commands

```bash
export KUBECONFIG="$HOME/.kube/k3s.yaml"

# 1. Inspect Rollouts, their revisions, and current strategy phase
kubectl -n pfa get rollouts.argoproj.io
kubectl -n pfa get pods -L rollouts-pod-template-hash

# 2. Inspect recent AnalysisRuns (blue-green and canary gates)
kubectl -n pfa get analysisruns

# 3. Check active Istio route weights managed by Argo Rollouts
kubectl -n pfa get virtualservice forwarded-hosts -o yaml | grep -E 'name:|subset:|weight:'

# 4. Verify Argo Rollouts controller metrics in Prometheus
kubectl -n pfa exec deploy/prometheus -c prometheus -- \
  promtool query instant http://localhost:9090 'up{job="argo-rollouts"}'
```

---

Previous: [Scheduling, requests, limits, and `home-safe`](scheduling-and-limits.md) · Next: [Volumes, `local-path` PVCs, and backups](volumes-and-storage.md)
