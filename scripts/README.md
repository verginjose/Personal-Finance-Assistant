# Varavu CLI

Use the [OCI runbook](../k8s/oci/README.md) for initial node setup and data cutover. The CLI targets that cluster over Tailscale and verified key-based SSH. Docker Compose on Fedora runs only the CI project.

[OCI release](#release) · [External services](#external-services)

## Install

For OCI, prepare the Fedora runner once.

```bash
./scripts/varavu install
varavu ci prepare --oci "$OCI_IP"
varavu status
varavu doctor
```

Set `OCI_IP` to the node's Tailscale IPv4 address. Install creates a link from `~/.local/bin/varavu` to this trusted checkout. The address is saved in `~/.local/state/varavu/oci-ip`. A missing address stops remote commands. Never include credentials or a kubeconfig in Git.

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
