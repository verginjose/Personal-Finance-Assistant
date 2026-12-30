# Per-service environment

Each `<service>.env` file declares **which variables that service's Secret
gets** (`<service>-secrets` in namespace `pfa`). For OCI A1 deployments,
provision the required Secrets directly in the cluster per `k8s/a1/README.md`:

```
env/<service>.env  ->  Secret <service>-secrets  (namespace pfa)
```

The infrastructure layer uses the same per-workload Secret split (`postgres-secrets`,
`redis-secrets`, `storage-service-secrets`), each holding only the keys those pods
read. There is no catch-all Secret, so rotating one credential never restarts the
whole stack.

## Format

One entry per line. Blank lines and `#` comments are ignored.

| Line | Meaning |
|---|---|
| `DB_PASSWORD` | Variable name to inject from `.env` |
| `RABBITMQ_PASSWORD=...` | Literal override; use a unique non-default credential |

## Non-secret configuration

Everything that is not a credential lives in a committed ConfigMap per service
(`<service>-config`) inside `k8s/apps/<service>.yaml` (and `k8s/a1/apps/kustomization.yaml`
patches for A1). Hostnames, ports, and feature toggles are changed there, via git.

## Storage credentials after consolidation

`storage-service.env` documents the keys expected in `storage-service-secrets`
(`MINIO_ENDPOINT`, `MINIO_ACCESS_KEY`, `MINIO_ROOT_PASSWORD`, `RABBITMQ_URL`,
`OCR_MODAL_WAKE_URL`). Command selects only the object-storage/broker/Modal keys
from this bundle.
