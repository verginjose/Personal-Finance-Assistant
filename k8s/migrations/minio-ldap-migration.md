# MinIO LDAP configuration migration

The Chainguard MinIO image can reject a persisted LDAP configuration containing
`sts_trusted_proxies` in the `identity_ldap:_` subsystem. The symptom is
"Unable to load LDAP configuration (LDAP configuration will be disabled!)".
The StatefulSet does not provision LDAP; nevertheless, verify that LDAP is not
in use before resetting anything. If LDAP is used, stop and plan a compatible
configuration migration with the identity administrator instead.

This is a one-time, operator-controlled migration of persisted server
configuration, not an Argo CD sync hook. Do not remove the PVC, buckets, objects,
or .minio.sys. Even an empty object store may contain IAM users, policies and
server settings. Back up any existing data and IAM configuration before maintenance.

## Empty development instance (fast path)

If there are no objects to preserve, and you have verified that LDAP is unused,
there is no need to recreate the PVC. Configure the local alias using steps 1–3
below, then run the targeted reset directly:

```sh
mc admin info pfa-minio
mc admin config reset pfa-minio identity_ldap:_
kubectl rollout restart statefulset/minio -n pfa
kubectl rollout status statefulset/minio -n pfa
kubectl logs -n pfa minio-0 --since=5m
```

This clears only the persisted LDAP subsystem. Preserve all other IAM settings.
Reestablish port forwarding and verify `mc ls pfa-minio` and application uploads.
If the error persists, investigate the image/config compatibility before considering
storage replacement. No automatic storage reset is performed by GitOps.

## Procedure

1. Check that the target Kubernetes context is correct and that MinIO is ready:
   `kubectl get pods -n pfa -l app=minio`.
2. In a separate terminal run
   `kubectl port-forward -n pfa svc/minio 19000:9000`.
3. Use an installed, compatible MinIO Client (mc) with a dedicated local alias
   named `pfa-minio` pointing to `http://127.0.0.1:19000`.
   Authenticate with the authorized administrator credentials from
   the `minio-secrets` Secret in namespace `pfa`. Do not paste credentials
   into tickets, logs, Git, or shell history. Protect the local mc config.
4. Run `mc admin info pfa-minio` and `mc ls pfa-minio`.
5. Review LDAP usage with the operator; confirm that resetting the entire LDAP
   subsystem will not disrupt existing users or authentication. Run the migration
   below only after this confirmation. The script exports the current server
   configuration to a private local file before resetting the LDAP subsystem.
6. Restart during a maintenance window:
   `kubectl rollout restart statefulset/minio -n pfa`, then
   `kubectl rollout status statefulset/minio -n pfa`.
   Reestablish port forwarding if the pod restart interrupts it.
7. Check `kubectl logs -n pfa minio-0 --since=5m` for the LDAP error and repeat
   `mc admin info pfa-minio` and `mc ls pfa-minio`. Test receipt upload and
   download in the application. Remove the temporary mc alias when finished.

If reset or export fails, stop rather than deleting persisted files. If recovery
is needed, review the private export and restore compatible settings using
the supported mc configuration import procedure; blindly restoring the old
configuration may reproduce the error. Keep backups outside the repository.

Run from the repository root:

```sh
bash k8s/migrations/minio-ldap-migration.sh --confirm-ldap-unused
```

The script does not restart workloads automatically. The configuration reset
persists on the existing MinIO volume if successful. Runtime validation of this
migration is still required.
