# Varavu CLI

Use the [A1 runbook](../k8s/a1/README.md) for initial node setup and data cutover. The CLI targets that cluster over Tailscale and verified key-based SSH. Docker Compose on Fedora runs only the CI project.

## Install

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

```bash
varavu ci start
varavu ci status
varavu runs build
# Only if a new build is needed
varavu build all
varavu ci logs buildkitd -f
```

Builds use the merged `master` revision. Select `auth-service`, `command-service`, `query-service`, `edge-router` or `all`. A matching push can already have queued a build. The label `varavu-a1` selects the Fedora runner.

```bash
varavu deploy "$RUN_ID" --check
varavu deploy "$RUN_ID"
varavu runs deploy
varavu status
```

Set `RUN_ID` to a successful build with a digest artifact. Preview verifies every image digest and Linux ARM64 configuration against the registry. Deploy requests a promotion PR. After merge, Argo CD reconciles enrolled applications. Check rollout health separately. The registry remains online when `varavu ci stop` stops the idle runner and builder.

## External services

Use `varavu web build` and `varavu web publish` for the Worker, `varavu modal publish` for hosted OCR and `varavu grafana sync --check` to preview dashboard changes. R2 and CloudAMQP are configured separately from the cluster.
