# Varavu

[Web app](https://verginjose.cloud) · [Android releases](https://github.com/verginjose/Personal-Finance-Assistant/releases) · [API reference](endpoints.md) · [OpenAPI](openapi.yaml) · [Architecture guide](docs/learn/README.md)

Varavu tracks income, spending, subscriptions, budgets and savings goals. You can split bills, settle group balances and scan receipts. The browser supports an opt-in encrypted offline vault. Android packages the shared frontend with a SQLCipher ledger and native camera support.

## Architecture overview

```mermaid
flowchart LR
    Browser --> Worker[Cloudflare Worker]
    Android -->|API| Worker
    Worker -->|Static assets| Web[Web bundle]
    Worker -->|/api/| Tunnel[api.verginjose.cloud via Cloudflare Tunnel]
    subgraph OCI[OCI A1 · single-node K3s]
        Tunnel --> Edge[Traefik edge-router]
        Edge -->|ForwardAuth and sessions| Auth
        Edge -->|Writes, files, notifications| Command
        Edge -->|Reads| Query
        Auth & Command & Query --> PG[(PostgreSQL primary)]
        Auth & Command & Query --> Redis
    end
    Command --> R2[Private Cloudflare R2]
    Command -->|ocr-jobs| MQ[CloudAMQP]
    MQ --> Modal[Modal OCR]
    Modal -->|ocr-results| MQ
    MQ --> Command
    Command -->|Wake| Modal
```

The [Worker](frontend/worker.js) forwards API requests to the tunnel hostname. The connector routes to [edge-router](edge-router/README.md) on port 8080. Kubernetes Services and NetworkPolicies govern internal traffic. There is no service mesh.

## Where to make changes

| Area | Start here |
|---|---|
| Web assets and offline storage | [Frontend](frontend/README.md) and [Worker configuration](wrangler.jsonc) |
| Android packaging, signing and sync | [Mobile](mobile/README.md) |
| API routes and sessions | [Traefik routes](edge-router/routes.yaml) and [Auth](auth-service/README.md) |
| Writes, outbox and private files | [Command](command-service/rust) |
| Reads, analytics and caching | [Query](query-service/rust) |
| Schema and credentials | [Database initialization](db-init) and [environment keys](env/README.md) |
| Receipt processing | [Command broker](command-service/rust/storage/broker.rs) and [Modal worker](ocr-service/modal_app.py) |
| Production manifests and monitoring | [K3s](k8s/README.md) and [Grafana Cloud](observability/grafana/cloud/README.md) |

## Transaction entry, search, and events

- **Personal and group writes.** Home opens either the personal transaction form
  or the group expense form. Command records a group expense and its splits
  together. Its outbox worker then creates the linked personal ledger entries.
- **Transaction search.** Query searches active entries for the signed-in user
  using case-insensitive name and note fragments. PostgreSQL trigram indexes on
  both fields support selective partial matches, including the first 5–10
  letters of a name. Results retain their date ordering and page counts.
- **Group spending.** Query checks accepted membership, aggregates expense and
  split amounts by month and currency, and excludes settlements. It caches the
  named shares for 60 seconds per group and viewer. The group generation and
  WAL position version that Redis entry after a write. The browser
  reuses the response when switching months, currencies, or all time.
- **Receipt OCR.** Command uploads the receipt to R2, queues a job and wakes Modal. Command consumes the result and clients receive updates over server-sent events (SSE).

## Development and testing

Run Cargo from the service directory containing `Cargo.toml`. For example, to test Query from the repository root, run the following.

```sh
(cd query-service && cargo test --locked)
```

See the [Rust code guide](docs/rust-code-guide.md) for test crates. The [synthetic CronJob](k8s/cluster-test/README.md) exercises the deployed API. Review the [load test](requests/run_load_test.sh) before running it against a dedicated test target because it writes data.

## Deployment

Fedora runs the GitHub Actions runner and BuildKit. The [image workflow](.github/workflows/build.yml) pushes ARM64 images to the private OCI registry. Promotion opens a pull request for the image digests in [k8s/apps](k8s/apps). After merge, [Argo CD](argocd/oci) reconciles `master`.

Start with [node setup](k8s/oci/README.md) or [release an existing build](scripts/README.md#release). The Worker, Android APK and Modal worker have separate release paths.
