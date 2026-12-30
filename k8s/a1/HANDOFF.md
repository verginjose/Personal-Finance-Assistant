# Varavu OCI A1 Migration — Next Agent Handoff

For routine releases use the [OCI procedure](../../scripts/README.md#release). Run IDs below describe a historical migration.

Use this runbook to continue the Varavu migration from Fedora Compose + legacy OCI E2 Micro VMs to the single-node OCI **VM.Standard.A1.Flex** (2 OCPU, 12 GB RAM, ARM64, Hyderabad) K3s cluster.

See [k8s/a1/README.md](README.md) for bootstrap details and cutover gates.

## Current State

- **Completed:**
  - OCI A1 instance provisioned and reachable over Tailscale SSH.
  - K3s, Argo CD, Argo Rollouts, and private A1 container registry deployed and healthy.
  - Laptop K3s stopped and disabled.
  - CLI (`scripts/varavu`), docs, and A1 overlay cleanup committed and pushed to `master`.
- **In Progress / Blocked:**
  - GitHub Actions ARM64 build run **`52714505330`** (`build.yml`) is **queued**.
  - Selected services: `auth-service`, `command-service`, `edge-router`, `query-service`.
  - Required runner labels: `self-hosted, linux, x64, pfa, varavu-a1`.
  - Registered runners as of handoff: `pfa-compose-fedora` (offline, labels `pfa, compose`) and `pfa-k3s-official` (offline, label `pfa`). Neither has `varavu-a1` yet because the A1 CI runner has not been started.
- **Preserved (Do Not Touch Yet):**
  - Existing Fedora Compose application and data must remain running until A1 cutover is verified.

## Step-by-Step Continuation

### 1. Start the Fedora A1 CI Runner

Verify the A1 CI runner configuration and start it so it registers with the `varavu-a1` label and picks up queued run `52714505330`:

```bash
./scripts/varavu ci status
# If not yet prepared for A1, run once with the A1 Tailscale IP:
# ./scripts/varavu ci prepare --a1 "$A1_IP"
./scripts/varavu ci start
./scripts/varavu ci status
```

Confirm on GitHub that a runner with label `varavu-a1` is online:

```bash
gh api repos/verginjose/Personal-Finance-Assistant/actions/runners \
  --jq '.runners[] | [.name,.status,.busy,[.labels[].name]]'
```

### 2. Monitor the Queued ARM64 Build

```bash
./scripts/varavu runs build
./scripts/varavu ci logs buildkitd -f
read -r -p "Successful build run ID? " RUN_ID
gh run view "$RUN_ID" --json status,conclusion,jobs
```

Wait until all four ARM64 images (`auth-service`, `command-service`, `edge-router`, `query-service`) are built and pushed to the A1 registry.

### 3. Deploy Built Images & Stop CI

```bash
./scripts/varavu deploy "${RUN_ID:?Select the verified build ID}" --check
./scripts/varavu deploy "${RUN_ID:?Select the verified build ID}"
./scripts/varavu ci stop
```

### 4. Configure Cloudflare R2 & Migrate Object Storage

1. Pre-create private `receipts` and `profiles` buckets on Cloudflare R2 (public access disabled).
2. Copy both MinIO buckets to R2 and verify object keys, counts, and total bytes.
3. Create `storage-service-secrets` on A1 with `MINIO_ENDPOINT` (R2 HTTPS account origin), `MINIO_ACCESS_KEY`, `MINIO_ROOT_PASSWORD`, `RABBITMQ_URL` (AMQPS), and `OCR_MODAL_WAKE_URL`.
4. Update the Modal OCR worker with matching R2 credentials.

### 5. Provision Data Layer & Migrate PostgreSQL

1. Provision PostgreSQL TLS and `postgres-ca`, `postgres-init`, `postgres-security` ConfigMaps, plus `postgres-secrets` and `redis-secrets` on A1.
2. Apply the A1 data Argo CD Application.
3. Take a fresh logical dump from the current primary, restore it into A1 PostgreSQL, and verify role grants, row counts, and write access.

### 6. Deploy Application & Cut Over Traffic

1. Provision `auth-service-secrets`, `command-service-secrets`, and `query-service-secrets` on A1 (never reuse sealed secrets from another cluster).
2. Apply `argocd/a1/apps.yaml`.
3. Verify pod readiness, real HTTP requests through `edge-router`, receipt/profile uploads and downloads, OCR completion, and observability/Prometheus targets.
4. Switch the Cloudflare Tunnel to A1.
5. Only after confirming production traffic and writes on A1, stop and retire the legacy Fedora Compose services and old OCI E2 Micro VMs.
