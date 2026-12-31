# Per-service environment

Use the [OCI runbook](../k8s/oci/README.md) to provision Secrets in `pfa`. The environment files are reference lists. Check the actual `envFrom` and `secretKeyRef` entries in [service manifests](../k8s/apps) before provisioning. Never commit credentials.

Auth, Command and Query each read their own `<service>-secrets`. PostgreSQL and Redis use `postgres-secrets` and `redis-secrets`. Command also selects individual keys from `storage-service-secrets`.

## Non-secret configuration

Review both the service ConfigMap and explicit container environment variables in `k8s/apps/<service>.yaml`. For example, [Query](../k8s/apps/query-service.yaml) sets `DB_HOST` directly on the container.

## External storage and OCR

The `MINIO_*` names configure the S3-compatible R2 endpoint. Use CloudAMQP over AMQPS and the Modal wake URL. The hosted [worker](../ocr-service/modal_app.py) has separate credentials.

[Command](../k8s/apps/command-service.yaml) requires the following keys in `storage-service-secrets`
(`MINIO_ENDPOINT`, `MINIO_ACCESS_KEY`, `MINIO_ROOT_PASSWORD`, `RABBITMQ_URL`,
`OCR_MODAL_WAKE_URL`).
