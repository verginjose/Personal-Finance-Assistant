[Understand Varavu](../README.md) / 00 · Start Here / [Next · Architecture](architecture.md)

# Start here: how Varavu fits together

If you are opening this repository for the first time—or debugging a production issue—this section gives you the mental model, where every file lives, what the acronyms mean, and one end-to-end walkthrough of a shared expense across two devices.

```mermaid
flowchart LR
  S["00 · Start Here"] --> A["architecture.md"]
  A --> R["repo-map.md"]
  R --> G["glossary.md"]
  G --> F["follow-one-expense.md"]
  F --> N["01 · Network"]
```

Start with the [platform comparison](architecture.md) and run `varavu status` from the laptop if you have a configured installation. Follow the expense walkthrough using the database path for your deployment.

## Reading order

| # | Guide | Question answered |
|---|---|---|
| 1 | [Architecture](architecture.md) | Which process handles a tap, and what owns each piece of data? |
| 2 | [Repository map](repo-map.md) | Which folder and file should I open first for any change? |
| 3 | [Glossary](glossary.md) | What do CQRS, WAL, LSN, mTLS, SSE, DLX, and Varavu-specific terms mean? |
| 4 | [Follow one expense](follow-one-expense.md) | What happens when Alex adds Dinner for ₹500, edits it to ₹700, and deletes it? |

## Prerequisites and companion docs

- No prior Kubernetes or Rust experience is required to start; each guide introduces acronyms on first use.
- Distinguish **checked-in defaults** (what lives in `k8s/`, `argocd/`, and Rust/JS source) from **local Compose** ([docker-compose.yml](../../../docker-compose.yml)), **historical files** (such as `observability/clickhouse/`), **optional components** (`k8s/optional/cloudflared.yaml`), and **live runtime facts** that require cluster or Cloudflare dashboard access.
- Operational shortcuts live in [k8s/SERVICES.md](../../../k8s/SERVICES.md), [k8s/RUNBOOK.md](../../../k8s/RUNBOOK.md), and [k8s/CHEATSHEET.md](../../../k8s/CHEATSHEET.md).
