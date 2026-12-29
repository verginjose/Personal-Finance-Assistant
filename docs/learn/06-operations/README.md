[Understand Varavu](../README.md) / [Previous · SSE and reconnect](../05-async/sse-and-reconnect.md) / [Next · Build and registry](build-and-registry.md)

# How do I operate each deployment?

Run `varavu status` before changing a running system. Use the [three architecture diagrams](../../../README.md#architecture-overview) to locate the process you want to inspect.

- **OCI** runs the API on one VM and PostgreSQL and MinIO on another. Begin with [daily operations](oci-compose.md#daily-operations).
- **Fedora Compose** runs single instances from local images. See [shared storage and systemd](dual-runtime-and-cli.md).
- **Fedora K3s** runs the workloads described below. Start with [build and registry](build-and-registry.md).

The laptop deployment runs as a GitOps-managed K3s cluster on a Fedora laptop with one NVIDIA GPU and local Non-Volatile Memory Express (NVMe) storage. Code changes are built inside the cluster by an on-demand rootless BuildKit pod, promoted through validated GitHub pull requests, reconciled by Argo CD and Argo Rollouts, protected by Sealed Secrets and mutual Transport Layer Security (mTLS), and backed up automatically to local SQL dumps.

This section bridges [Async & background processing](../05-async/README.md) and [Observability](../07-observability/README.md). Every guide separates checked-in repository defaults from optional overlays (like `k8s/home-safe`), historical artifacts left in Git, and live runtime state that requires cluster, GitHub, or host access to verify.

```mermaid
flowchart LR
  Dev["Developer push\n(master)"] --> GHA["GitHub Actions\n(self-hosted runner in pfa)"]
  GHA -->|"Start on demand + mTLS 1234"| BK["buildkitd (pfa-system)\nreplicas 0 -> 1 -> 0"]
  BK -->|"HTTPS 5001\n(push 6 repos only)"| RProxy["registry-proxy"]
  RProxy -->|"mTLS 5000"| Reg["registry (NodePort 30500)"]
  GHA -->|"Digest artifact"| Select["varavu deploy RUN_ID"]
  Select -->|"Bot PR + auto-merge"| Git["GitHub master\n(k8s/apps/*.yaml)"]
  Git -->|"Push webhook (HMAC)"| Argo["Argo CD (pfa-root)"]
  Argo -->|"Sync + Rollouts"| Cluster["K3s workloads (pfa / pfa-system)"]
  Cluster -->|"mTLS pull 127.0.0.1:30500"| Reg
```

The diagram shows the checked-in continuous delivery loop defined across [.github/workflows/build.yml](../../../.github/workflows/build.yml), [k8s/ci/](../../../k8s/ci/README.md), [k8s/system/buildkit.yaml](../../../k8s/system/buildkit.yaml), and [argocd/](../../../argocd/root.yaml). Live runner registration, webhook delivery status, and cluster health must be checked directly against GitHub and the node.

## Prerequisites

- Familiarity with the service topology in [Architecture and service boundaries](../00-start/architecture.md)
- For read-only verification on the cluster: `kubectl` with `KUBECONFIG="$HOME/.kube/k3s.yaml"`
- For local validation without a cluster: `python3`, `bash`, `node`, and optionally `kubectl kustomize`

## Reading order

1. [In-cluster builds, proxies, and the private registry](build-and-registry.md) — How on-demand rootless BuildKit, `registry-proxy`, `cargo-proxy`, mTLS loopback pulls, and automated garbage collection work together.
2. [GitHub Actions workflows and promotion gates](github-actions.md) — How the self-hosted runner, cloud-hosted validation/security/uptime workflows, and validated auto-merge promotion PRs split privileges.
3. [Argo CD, app-of-apps, Rollouts, and Istio sync](argocd-sync.md) — How `pfa-root` reconciles six layered Applications, how canary/blue-green Rollouts interact with `ignoreDifferences`, and where standalone mesh/Rollouts installers sit.
4. [Secrets management, Sealed Secrets, and credential rotation](secrets-and-rotation.md) — How `.env`, `k8s/seal-secrets.sh`, scoped Secrets, Reloader, PostgreSQL TLS, CI mTLS, and legacy artifacts work.
5. [Android builds, signing, and automated GitHub Releases](android-release.md) — How Capacitor APKs are versioned, verified, signed in the `android-release` environment, and published without overwriting releases.
6. [Start, stop, backups, and disaster recovery](start-stop-and-recovery.md) — How `./start.sh`, `./stop.sh`, `k8s/finance-deployment.py`, scheduled `pg_dump` backups, and rootless Podman restore checks preserve data across shutdowns.
7. [Dual-runtime K3s + Compose and the `varavu` CLI](dual-runtime-and-cli.md) — Mental model for running K3s and Docker Compose over shared `/srv/varavu` storage, encrypted systemd credentials, image digest sync, `runtime_spec.py` parity, and atomic updates/restores.
8. [Systemd credentials, sandboxing, and unit dependencies](systemd-creds-and-hardening.md) — Deep dive into `systemd-creds`, `LoadCredentialEncrypted=`, tmpfs `RuntimeDirectory=`, `DynamicUser=yes`, cgroup limits, and `Conflicts=` / `PartOf=` / `Requisite=` orchestration.
9. [Single-source specs, config generators, and CI drift prevention](parity-and-generators.md) — How `runtime_spec.py`, `render.py --check`, `check-offline-capabilities.py`, and `test_postgres_init.py` enforce zero drift across K3s, Compose, Grafana Cloud, and offline clients.
10. [Laptop capacity, thermals, and NVMe care](capacity-and-nvme.md) — How host metrics (`laptop_metrics.py`), the `laptop-metrics` DaemonSet, `laptop_guard.py`, and the optional `k8s/home-safe` thermal guard protect CPU, GPU, RAM, and NVMe endurance.
11. [Incident triage and operational runbooks](incident-runbooks.md) — Practical checklists for common failures (ImagePullBackOff, stuck Argo sync, read-only registry, RabbitMQ auth, canary aborts, host thermal trips) and pointers to existing repo runbooks.
12. [OCI Always Free Docker Compose](oci-compose.md) — Set up the VM, connect with SSH or Termius, migrate the data, switch the tunnel and check the CPU threshold.

## Scope and evidence boundaries

| Operational layer | Checked-in source of truth | Runtime state requiring live inspection |
|---|---|---|
| CI & registry | [k8s/ci/README.md](../../../k8s/ci/README.md), [build-services.py](../../../k8s/ci/build-services.py), [registry.yaml](../../../k8s/ci/registry.yaml), [buildkit.yaml](../../../k8s/system/buildkit.yaml) | Runner online status, registry PVC free space, BuildKit cache size |
| Workflows | [.github/workflows/](../../../.github/workflows/build.yml) | Branch protection rules, `android-release` environment secrets, recent run logs |
| GitOps & Rollouts | [argocd/root.yaml](../../../argocd/root.yaml), [argocd/projects.yaml](../../../argocd/projects.yaml), [argocd/rollouts/README.md](../../../argocd/rollouts/README.md), [argocd/istio/README.md](../../../argocd/istio/README.md) | Live Application Sync/Health status, webhook delivery log, active canary AnalysisRuns |
| Secrets & host | [k8s/seal-secrets.sh](../../../k8s/seal-secrets.sh), [k8s/start.sh](../../../k8s/start.sh), [k8s/stop.sh](../../../k8s/stop.sh), [k8s/host/](../../../k8s/host/backup-postgres.sh) | Contents of gitignored `.env` and `.certs/`, systemd timers, NVMe SMART counters |

## Worked example: one code commit from push to live pods

1. You merge a change under `query-service/` to `master`.
2. `.github/workflows/build.yml` runs on the in-cluster `ci-runner` pod, detects `["query-service"]`, scales `pfa-system/buildkitd` from `0` to `1`, builds the image using cached mirrored bases and `cargo-proxy`, pushes `finance/query-service:<12-char-sha>@sha256:...` through `registry-proxy`, prunes temporary BuildKit cache, and scales `buildkitd` back to `0`.
3. Choose the successful run with `varavu runs build` and request `varavu deploy RUN_ID`. The `promote` job opens `ci/tag-bump-<run>-<attempt>`, edits only `k8s/apps/query-service.yaml`, validates the diff with `validate-promotion.py`, and enables GitHub native auto-merge.
4. Once the required CodeQL checks pass, GitHub merges the PR into `master` and fires the HMAC-signed push webhook to Argo CD.
5. `pfa-apps` syncs the new image digest; Argo Rollouts shifts 10% then 50% Istio traffic with Prometheus canary analysis before promoting the new ReplicaSet.

## Realistic failure case: manual `kubectl edit` silently disappears within a minute

An operator patches a Deployment image or env var directly with `kubectl` to test a quick fix. Because every PFA Argo Application sets `automated.selfHeal: true` and `argocd-cm` polls every 60 seconds (even without a webhook), Argo CD overwrites the live edit back to Git (except for explicitly ignored fields like `buildkitd`'s replica count, `registry`'s `REGISTRY_STORAGE_MAINTENANCE_READONLY`, and Rollouts-owned weights/hashes). Lasting changes must be committed to Git.

## Safe read-only verification

Run these local manifest and script checks without touching a cluster:

```bash
kubectl kustomize k8s/apps >/dev/null
kubectl kustomize k8s/home-safe >/dev/null
python3 -I -m unittest discover -s k8s/ci/tests -v
```

With an authorized cluster context, get a read-only operational overview:

```bash
./k8s/ci/debug.sh
```
