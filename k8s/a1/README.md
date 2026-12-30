# Varavu on one A1

The Fedora project runs the GitHub build runner, BuildKit and two proxies. It
does not run an application, a promotion timer or a registry. GitHub still
runs change detection and PR validation. The private A1 K3s node stores
images and runs Argo CD and Argo Rollouts. Use this directory only with a
single ARM64 node and local-path storage.

## Bootstrap

Use the Tailscale IPv4 address of the A1 as A1_IP. Verify its OpenSSH host key
against the OCI boot console before connecting. Grant Fedora TCP 22 and 30500
over Tailscale. Keep cloud ingress closed. Restrict kube-proxy NodePorts to
loopback and the Tailscale address. Disable ServiceLB and Traefik. Use
10.42.0.0/16 for pods to match the PostgreSQL access policy.

On a fresh node without existing registry settings, run
`bash scripts/ci/a1-registry.sh "$A1_IP"` once from the repository root.
It restarts K3s. Keep the local .certs directory private. The registry and
containerd receive leaf credentials only. The registry PVC requests 8 GiB
on the existing boot disk. Local-path does not enforce that as a quota.
Monitor disk use. Automated registry GC is not deployed.

Install the repository versions of Argo Rollouts and Argo CD. Use the
pfa-apps project from argocd/projects.yaml. Register read-only repository
access for private repositories. Never apply the Fedora root Application on
the A1. It includes the laptop runner and unrelated infrastructure.

## Fedora builds

Run these commands in a trusted checkout, with the legacy CI session stopped.

```bash
./scripts/varavu ci prepare --a1 "$A1_IP"
./scripts/varavu ci status
./scripts/varavu doctor
```

After the workflow and overlays reach master, use the following commands.
The new runner uses the varavu-a1 label. The build tests Rust natively and
cross-compiles for Linux AArch64. No host binfmt configuration is needed.

```bash
./scripts/varavu ci start
./scripts/varavu build all
./scripts/varavu runs build
```

Select the successful run for the intended commit and follow the [promotion and verification steps](../../scripts/README.md#release).

```bash
# Once CI is idle
./scripts/varavu ci stop
```

The [CLI guide](../../scripts/README.md) covers runner lifecycle and registry checks. The [local Fedora cluster](../../scripts/README.md#local-k3s) is for development. It has a separate image store. Keep existing backups and the last writable copy until data verification is complete.

## Cutover gates

1. Confirm all four digest-pinned images on master exist in the A1 registry
   and are ARM64. Old Fedora digests cannot be used. Apply argocd/a1/registry.yaml
   only after its source path exists on master.
2. Provision PostgreSQL TLS and the postgres-ca, postgres-init and
   postgres-security ConfigMaps, postgres-secrets and redis-secrets. Match
   the service credentials to the database roles. Apply the data Application.
   Restore a fresh logical dump, verify role grants, record counts and writes.
3. Pre-create private receipts and profiles buckets on R2. Keep public access
   disabled. Copy both MinIO buckets and verify object keys, counts and bytes.
   Provide storage-service-secrets with MINIO_ENDPOINT (HTTPS account origin),
   MINIO_ACCESS_KEY, MINIO_ROOT_PASSWORD (R2 secret), RABBITMQ_URL (AMQPS)
   and OCR_MODAL_WAKE_URL. Configure the Modal worker with matching access.
   Provide auth-service-secrets, command-service-secrets and query-service-secrets
   separately. Never commit plaintext credentials or reuse sealed secrets
   encrypted for another cluster.
4. Apply argocd/a1/apps.yaml. Verify readiness, real requests through the
   edge router, uploads and downloads, OCR completion and monitoring before
   switching the Cloudflare tunnel. Keep the Fedora copy for rollback. If
   either site accepts writes after migration, reconcile before reverting.
