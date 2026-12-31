# Varavu on one A1

The Fedora project runs the GitHub build runner, BuildKit and two proxies. It
does not run an application, a promotion timer or a registry. GitHub still
runs change detection and PR validation. The private A1 K3s node stores
images and runs Argo CD and Argo Rollouts. Use this directory only with a
single ARM64 node and local-path storage.

## Bootstrap

Use the Tailscale IPv4 address of the A1 as OCI_IP. Verify its OpenSSH host key
against the OCI boot console before connecting. Grant Fedora TCP 22 and 30500
over Tailscale. Keep cloud ingress closed. Restrict kube-proxy NodePorts to
loopback and the Tailscale address. Disable ServiceLB and the bundled K3s Traefik ingress. The app deploys its own Traefik edge router. Use
10.42.0.0/16 for pods to match the PostgreSQL access policy.

The [registry bootstrap script](../../scripts/ci/oci-registry.sh) expects the node name `varavu-a1`, the SSH key `~/.ssh/varavu-oci-dev` and registry certificates under `.certs/`.
On a fresh node without existing registry settings, run
`bash scripts/ci/oci-registry.sh "$OCI_IP"` once from the repository root.
It restarts K3s. Keep the local .certs directory private. The registry and
containerd receive leaf credentials only. The registry PVC requests 8 GiB
on the existing boot disk. Local-path does not enforce that as a quota.
Monitor disk use. Automated registry GC is not deployed.

Install [Argo Rollouts](../../argocd/rollouts/install.sh) and Argo CD. Use the
pfa-apps project from argocd/projects.yaml. Register read-only repository
access for private repositories. Register the [OCI applications](../../argocd/oci) individually as their dependencies become available.

## Fedora builds

Run these commands in a trusted checkout, with the runner stopped.

```bash
./scripts/varavu ci prepare --oci "$OCI_IP"
./scripts/varavu ci status
./scripts/varavu doctor
```

The runner uses the varavu-oci label. The build tests Rust natively and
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

The [CLI guide](../../scripts/README.md) covers runner lifecycle and registry checks. Keep existing backups and the last writable copy until data verification is complete.

## Cutover gates

1. Confirm all four digest-pinned images on master exist in the A1 registry
   and are ARM64. Register [the registry application](../../argocd/oci/registry.yaml) once its source exists on master.
2. Provision PostgreSQL TLS and the postgres-ca, postgres-init and
   postgres-security ConfigMaps, postgres-secrets and redis-secrets. Match
   the service credentials to the database roles. Apply the [data Application](../../argocd/oci/data.yaml).
   Restore a fresh logical dump, verify role grants, record counts and writes.
3. Pre-create private receipts and profiles buckets on R2. Keep public access
   disabled. For migrations, copy existing objects and verify keys, counts and bytes.
   Provide storage-service-secrets with MINIO_ENDPOINT (HTTPS account origin),
   MINIO_ACCESS_KEY, MINIO_ROOT_PASSWORD (R2 secret), RABBITMQ_URL (AMQPS)
   and OCR_MODAL_WAKE_URL. Set the broker URL and matching internal token in the [Modal secret](../../ocr-service/modal_app.py).
   Provide auth-service-secrets, command-service-secrets and query-service-secrets
   separately. Never commit plaintext credentials or reuse sealed secrets
   encrypted for another cluster.
4. Provision `synthetic-credentials` with a private `seed` for the [cluster test](../cluster-test/README.md). Apply [the application manifests via Argo CD](../../argocd/oci/apps.yaml). Verify readiness, real requests through the
   edge router, uploads and downloads, OCR completion and monitoring before
   switching the Cloudflare tunnel. Keep the previous data copy for rollback. If
   either site accepts writes after migration, reconcile before reverting.


## Public routing and monitoring

The [optional manifests](optional) sit outside the three Argo CD sources. Provision `cloudflared-secrets` separately. Configure the tunnel for `api.verginjose.cloud` with origin `http://edge-router.pfa.svc.cluster.local:8080`. Verify the public shell and `https://verginjose.cloud/api/query/health`, then test authenticated traffic through the Worker. Check [Prometheus targets](../../observability/prometheus/README.md) and [Cloud logs](../../observability/grafana/cloud/README.md) after a rollout.
