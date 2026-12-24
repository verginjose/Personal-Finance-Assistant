[Understand Varavu](../README.md) / [Operations](README.md) / [Previous · Argo CD sync](argocd-sync.md) / [Next · Android release](android-release.md)

# How are secrets sealed, scoped per workload, and rotated without committing plaintext to Git?

Varavu never commits plaintext passwords, tokens, or private keys to Git. Local plaintext credentials live in the gitignored `.env`, `env/*.local.env`, and `.certs/` directories on the operator machine. Before anything enters Git, [k8s/seal-secrets.sh](../../../k8s/seal-secrets.sh) or [k8s/ci/gen-tls-certs.sh](../../../k8s/ci/gen-tls-certs.sh) encrypts each workload-scoped Kubernetes `Secret` with the cluster's Bitnami Sealed Secrets public key (`kubeseal`) into `k8s/sealed/*.yaml`. Argo CD (`pfa-secrets`) applies those `SealedSecret` objects, the in-cluster controller decrypts them into real `Secret`s, and Stakater Reloader restarts only the pods whose Secret changed.

```mermaid
flowchart LR
  Local["Gitignored operator files:\n.env, env/*.local.env, .certs/"] -->|"seal-secrets.sh /\ngen-tls-certs.sh"| Kubeseal["kubeseal\n(controller public cert)"]
  Kubeseal -->|"Commit ciphertext only"| Git["k8s/sealed/*.yaml"]
  Git -->|"Argo CD pfa-secrets\n(wave 0)"| SS["SealedSecret CRs"]
  SS -->|"Decrypts in kube-system"| Ctrl["sealed-secrets-controller\n(0.41.2)"]
  Ctrl -->|"Creates scoped Secret"| K8sSec["Kubernetes Secret\n(pfa or pfa-system)"]
  K8sSec -->|"reloader.stakater.com/auto"| Reloader["Reloader\n(rolls affected pods)"]
```

The diagram captures the workflow in [k8s/seal-secrets.sh](../../../k8s/seal-secrets.sh), [k8s/sealed-secrets/controller.yaml](../../../k8s/sealed-secrets/controller.yaml), [k8s/reloader/reloader.yaml](../../../k8s/reloader/reloader.yaml), and [argocd/apps/05-secrets.yaml](../../../argocd/apps/05-secrets.yaml). Never print or paste Secret values into issues, logs, or commits.

## Scoped Secrets inventory (no shared catch-all Secret)

Each workload receives only the credentials it consumes (see [k8s/secrets.example.yaml](../../../k8s/secrets.example.yaml) and [k8s/seal-secrets.sh](../../../k8s/seal-secrets.sh)):

| Sealed file in `k8s/sealed/` | Namespace | Consumers & purpose |
|---|---|---|
| `auth-service-secrets.yaml`, `command-service-secrets.yaml`, `query-service-secrets.yaml`, `ocr-service-secrets.yaml` | `pfa` | Per-service credentials merged from `env/<service>.env` + `.env`. `seal-secrets.sh` enforces scoped DB credentials (`AUTH_DB_*`, `COMMAND_DB_*`, `QUERY_DB_*`) and refuses to fall back to the `DB_USER` administrator. Includes shared `INTERNAL_API_TOKEN` for `/internal/*` and OCR HTTP endpoints. |
| `storage-service-secrets.yaml` | `pfa` | **Historical Secret name retained:** holds `MINIO_ACCESS_KEY`, `MINIO_ROOT_PASSWORD`, `RABBITMQ_USER`, and `RABBITMQ_PASSWORD` mounted by `command-service` ([command-service.yaml](../../../k8s/apps/command-service.yaml)) because Sealed Secrets ciphertext is cryptographically bound to the Secret name. |
| `postgres-secrets.yaml`, `postgres-replica-secrets.yaml`, `postgres-grafana-secrets.yaml`, `postgres-tls.yaml` | `pfa` | Separate admin, replication (`REPLICATION_DB_*`), read-only Grafana (`GRAFANA_DB_*`), and 1-year TLS server cert/key bundles. |
| `redis-secrets.yaml`, `thermal-redis-acl.yaml` | `pfa` | Main Redis password and the optional `pfa-thermal` Access Control List (ACL) user (`home-safe` overlay). |
| `minio-secrets.yaml`, `rabbitmq-secrets.yaml`, `grafana-secrets.yaml` | `pfa` | Infrastructure service credentials. |
| `pfa-ci-secrets.yaml` | `pfa` | GitHub App `APP_ID`, `APP_LOGIN`, and flattened `APP_PRIVATE_KEY` for `ci-runner`'s token-minting sidecar. `GITHUB_PAT` is **never** sealed into the cluster. |
| `ci-tls-secrets.yaml` | `pfa` & `pfa-system` | Multi-document file produced by [k8s/ci/gen-tls-certs.sh](../../../k8s/ci/gen-tls-certs.sh) (10-year lifetime): `ci-tls-registry`, `ci-tls-registry-client`, `ci-tls-registry-proxy`, `ci-tls-cargo-proxy`, `ci-tls-buildkitd`, and `ci-tls-client`. |
| `cloudflared-secrets.yaml` | `pfa` | Optional Cloudflare Tunnel token (skipped by `seal-secrets.sh` if unset in `.env`). |
| `synthetic-credentials.yaml` | `pfa` | Synthetic test account credentials used by canary traffic and Cluster Test Jobs. |
| `clickhouse-secrets.yaml`, `clickhouse-secrets-pfa-system.yaml` | `pfa` & `pfa-system` | **Historical artifacts:** Checked in from the earlier ClickHouse log backend (replaced by [victorialogs.yaml](../../../k8s/infrastructure/victorialogs.yaml)). They still appear in `k8s/sealed/` and `k8s/seal-secrets.sh` until explicitly retired. |

At rest on the K3s host, `scripts/harden-k3s-host.py` can also enable Secretbox encryption for the K3s SQLite datastore (backing up datastore + encryption keys to root-only `/var/backups/pfa-k3s-security-*`; see [k8s/RUNBOOK.md](../../../k8s/RUNBOOK.md)).

## Rotation procedures by credential type

1. **Ordinary app/infra password (e.g., `INTERNAL_API_TOKEN` or `REDIS_PASSWORD`):**
   - Update `.env` locally.
   - Re-seal the affected Secrets: `./k8s/seal-secrets.sh command-service-secrets query-service-secrets ocr-service-secrets` (add `--apply` if testing immediately, then commit and push so Argo CD reconciles).
   - Reloader rolls pods annotated with `reloader.stakater.com/auto: "true"` or `secret.reloader.stakater.com/reload`.
2. **Scoped PostgreSQL password (`AUTH_DB_*`, `COMMAND_DB_*`, `QUERY_DB_*`, `GRAFANA_DB_*`, `REPLICATION_DB_*`):**
   - Re-seal and apply the affected Secrets, then run `python3 scripts/configure-postgres-roles.py --kubeconfig "$HOME/.kube/k3s.yaml"` so PostgreSQL roles and replica connection settings match the new password.
3. **Grafana admin password:**
   - Updating `grafana-secrets` only takes effect on an empty Grafana database. On an existing PVC, also run `kubectl -n pfa exec deploy/grafana -- grafana cli admin reset-admin-password '<new-password>'`.
4. **PostgreSQL TLS certificates (1-year validity):**
   - Renew before the final 30 days using `python3 scripts/provision-postgres-tls.py --renew` (requires the original private CA in `.certs/postgres/`; ordinary renewal keeps the CA so client trust does not break). Commit the updated `k8s/sealed/postgres-tls.yaml` and `k8s/config/infra/postgres-ca.yaml`, merge, and check `pg_stat_ssl`.
5. **CI mTLS certificates (10-year validity):**
   - Targeted rotation: `./k8s/ci/gen-tls-certs.sh --registry-client` or `--proxy-certs`.
   - Full CA rotation: `./k8s/ci/gen-tls-certs.sh --force`, commit `k8s/sealed/ci-tls-secrets.yaml`, **and** run `sudo ./k8s/ci/setup-registry.sh` on the host in the same maintenance window so host `containerd` and the registry agree on the new CA.

## Worked example: rotating `RABBITMQ_PASSWORD` safely

Because RabbitMQ persists its Mnesia user table on its PVC and `command-service` reads its copy from `storage-service-secrets`, rotating `RABBITMQ_PASSWORD` touches three SealedSecrets:

1. Update `RABBITMQ_PASSWORD` in `.env` (and any service URL in `env/ocr-service.env` if overridden).
2. Run `./k8s/seal-secrets.sh rabbitmq-secrets storage-service-secrets ocr-service-secrets`.
3. Commit and push `k8s/sealed/{rabbitmq-secrets,storage-service-secrets,ocr-service-secrets}.yaml`.
4. Argo CD applies the three SealedSecrets; Reloader rolls `command-service` and `ocr-service`. Restart `rabbitmq-0` so its `postStart` hook (`ensure-service-user.sh` in [rabbitmq.yaml](../../../k8s/infrastructure/rabbitmq.yaml)) updates the persisted Mnesia password without losing queues.

## Realistic failure case: SealedSecret fails to decrypt after a cluster rebuild

Sealed Secrets encryption binds every ciphertext to the cluster's sealing private key (`kube-system/sealed-secrets-key*`), the Secret's **namespace**, and its **name** (strict scope by default). If K3s is wiped and rebuilt with a brand-new `sealed-secrets-controller` key without restoring the old sealing key, every `SealedSecret` reports `Status: False` (`no key could decrypt secret`). Recovery requires either restoring the backed-up sealing key Secret into `kube-system` and restarting the controller, or re-running `./k8s/seal-secrets.sh` and `./k8s/ci/gen-tls-certs.sh --reseal` against the new cluster's public cert.

## Safe read-only verification

Inspect SealedSecret sync conditions and controller health without decoding secret values:

```bash
kubectl -n kube-system get deploy sealed-secrets-controller
kubectl -n pfa get sealedsecrets
kubectl -n pfa describe sealedsecret command-service-secrets | sed -n '/Status:/,$p'
kubectl -n pfa-system get sealedsecrets
```
