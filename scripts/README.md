# Varavu CLI

Use the [A1 runbook](../k8s/a1/README.md) for initial node setup and data cutover. The CLI targets that cluster over Tailscale and verified key-based SSH. Docker Compose on Fedora runs only the CI project.

[Local K3s](#local-k3s) · [OCI release](#release) · [External services](#external-services)

## Local K3s

Use the laptop cluster for development. Run commands from the repository root on the single Fedora node with Docker BuildKit, K3s and the local overlays already installed. Install the CLI with `./scripts/varavu install`. The OCI setup below is independent.

```bash
varavu k3s start
kubectl config current-context
kubectl cluster-info
kubectl get nodes -o wide
varavu k3s status
```

Confirm the API endpoint and node belong to the laptop before changing workloads. On this Fedora setup, NetworkManager autoconnects `dummy0` with `10.99.99.1/32`. Compare `ip -4 addr show dummy0` with the K3s internal IP. Keep one owner for this interface. Avoid installing the legacy systemd unit alongside NetworkManager.

### Build and deploy local images

The [local overlay](../k8s/local/apps/kustomization.yaml) uses `docker.io/finance/<service>:local` with `IfNotPresent`. Docker and K3s use separate image stores. Import each image before replacing its pod. Each service has one replica, so expect a brief interruption. Local command-service uses configured external R2, CloudAMQP and Modal resources. Use test data.

Run this Bash block for one service. To update all four, replace the first assignment with `services=(auth-service command-service query-service edge-router)`.

```bash
services=(command-service)
(
  set -eo pipefail
  sudo -v
  for service in "${services[@]}"; do
    image="docker.io/finance/$service:local"
    docker build -t "$image" "./$service"
    docker save "$image" | sudo k3s ctr -n k8s.io images import -
    kubectl -n pfa delete pod -l "app=$service" --timeout=120s
    kubectl -n pfa wait --for=create pod -l "app=$service" --timeout=60s
    kubectl -n pfa wait --for=condition=Ready pod -l "app=$service" --timeout=180s
  done
)
```

Check the running image IDs, rollout state and real service responses. Argo CD cannot detect different image contents behind the same tag.

```bash
kubectl -n pfa get pods -o custom-columns='NAME:.metadata.name,IMAGE:.status.containerStatuses[*].imageID'
kubectl -n pfa get rollouts
kubectl -n argocd get applications
for svc in auth-service:9090 command-service:8081 query-service:8084; do
  kubectl get --raw "/api/v1/namespaces/pfa/services/$svc/proxy/actuator/health/readiness"
done
kubectl get --raw /api/v1/namespaces/pfa/services/edge-router:9090/proxy/ping
```

Check Prometheus agent targets and exercise an authenticated API request through the router. For a local rollback, rebuild and import the last working source revision and recreate the affected pod.

### Local manifests

`varavu k3s apply apps --dry-run` renders the overlay. Validate it against the local API with `kubectl apply --dry-run=server -k k8s/local/apps`. For persistent changes merge the manifests into `master` and check Argo CD. A direct `varavu k3s apply apps` can be reverted by self-healing. The local router mounts [Traefik configuration](../k8s/local/apps/edge-router-config.yaml) over the image files. Recreate the router pod after a configuration change because file watching is disabled.

### Command-service stays Progressing after a network change

```bash
kubectl -n pfa logs -l app=command-service --tail=30
kubectl -n kube-system logs deployment/coredns --tail=30
grep nameserver /run/systemd/resolve/resolv.conf
```

A stable node IP leaves upstream DNS dependent on the current network. If CoreDNS logs timeouts to the previous router and host DNS works, refresh the resolver. This can briefly interrupt cluster DNS.

```bash
kubectl -n kube-system rollout restart deployment/coredns
kubectl -n kube-system rollout status deployment/coredns --timeout=90s
kubectl -n pfa wait --for=condition=Ready pod -l app=command-service --timeout=180s
```

Repeat the checks above and confirm RabbitMQ consumption resumes. If DNS works but readiness still fails, check R2 and broker connectivity. Stop the local cluster with `varavu k3s stop`. This leaves OCI running.

## Install

For OCI A1, prepare the Fedora runner once.

```bash
./scripts/varavu install
varavu ci prepare --a1 "$A1_IP"
varavu status
varavu doctor
```

Set `A1_IP` to the node's Tailscale IPv4 address. Install creates a link from `~/.local/bin/varavu` to this trusted checkout. The address is saved in `~/.local/state/varavu/a1-ip`. A missing address stops remote commands. Never include credentials or a kubeconfig in Git.

## Inspect the node

| Command | Result |
|---|---|
| `varavu status` | Node and Argo CD applications |
| `varavu ps` | Pods in the pfa namespace |
| `varavu stats` | CPU and memory use |
| `varavu doctor` | Kubernetes API readiness and registry mTLS |
| `varavu logs command-service -f` | Service logs from A1 |
| `varavu parity` | Offline check of rendered A1 workloads |

API readiness cannot prove public routing. Verify a real authenticated request and receipt download after each rollout.

## Release

For OCI A1, start CI and check for an existing build of the intended master commit.

```bash
varavu ci start
varavu ci status
varavu runs build
```

If no matching build exists, request one. Use `varavu build command-service` for a single service.

```bash
varavu build all
varavu runs build
```

Builds use the merged `master` revision. Select `auth-service`, `command-service`, `query-service`, `edge-router` or `all`. A matching push can already have queued a build. The label `varavu-a1` selects the Fedora runner.

```bash
read -r -p "Successful build run ID? " RUN_ID
varavu deploy "$RUN_ID" --check
```

Confirm the printed commit, services and digests before requesting promotion.

```bash
varavu deploy "$RUN_ID"
varavu runs deploy
```

Set `RUN_ID` to a successful build with a digest artifact. Preview verifies every image digest and Linux ARM64 configuration against the registry. Deploy requests a promotion PR. After merge, Argo CD reconciles enrolled applications. Check rollout health separately. The registry remains online when `varavu ci stop` stops the idle runner and builder.

After the promotion PR merges, run `varavu status`, `varavu ps` and `varavu logs command-service`. Check Prometheus targets, an authenticated API call and a receipt download. Stop idle CI with `varavu ci stop`.

## External services

Use `varavu web build` and `varavu web publish` for the Worker, `varavu modal publish` for hosted OCR and `varavu grafana sync --check` to preview dashboard changes. R2 and CloudAMQP are configured separately from the cluster.
