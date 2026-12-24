[Varavu](../../README.md) / Learning guides

# Understand Varavu

Where should you start if a shared bill looks different on two phones? Follow one expense from the screen to PostgreSQL, then follow the signal that tells the other screen to refresh.

```mermaid
flowchart LR
  UI[Browser or Android] --> Front[Frontend Nginx]
  Front --> Edge[API router]
  Edge --> Auth
  Edge --> Command
  Edge --> Query
  Command --> Primary[(PostgreSQL)]
  Primary -. replication .-> Replica[(Replica)]
  Replica --> Query
  Command -. live events .-> Redis
  Redis -. fan out .-> Command
  Command -. stream via edge .-> UI
```

The diagram shows the intended application route. A device initiates the stream. Follow the arrows back to the screen for responses and asynchronous updates. The configured public tunnel origin and running replicas require separate verification.

## Reading order

1. [Architecture and service boundaries](00-start/architecture.md)
2. [Follow Dinner from ₹500 to ₹700 and deletion](00-start/follow-one-expense.md)
3. [Read after write and replica lag](04-data/read-after-write.md)
4. [Stream delivery and reconnect](05-async/sse-and-reconnect.md)
5. [Reproduce the browser run and check Android](08-flows/live-sync-validation.md)
6. [Find logs, metrics and alerts](07-observability/README.md)

For an incident, start with [the cluster runbook](../../k8s/RUNBOOK.md). For code ownership, see [Rust module layout](../rust-module-layout.md). For local writes, see [offline ledger reliability](../offline-ledger-reliability.md).

## Evidence and coverage

| Area | Evidence | Limits |
|---|---|---|
| Service layout | Rendered application manifests | Live cluster state unknown |
| Expense conflicts and recovery | Automated browser and unit tests | Mock server, desktop Chromium |
| Redis delivery | Two in-memory hubs | Real replica isolation and failover unverified |
| Logs and metrics | Kubernetes manifests and dashboards | Ingestion, retention in practice and contact points unverified |
| Optional mesh | [Istio runbook](../../argocd/istio/README.md) | Check injection per pod |
| Further study | [Accounting](../transaction-accounting.md), [OCR recovery](../ocr-rabbitmq-recovery.md), [mobile builds](../../mobile/README.md) | Comprehensive route, job, host and business-flow guides remain incomplete |

When changing a route, follow the gateway middleware, service handler, migration, event, cache and rendering code together. Re-render manifests, rerun the linked tests and refresh the screenshots using synthetic accounts. Keep measured results separate from diagrams of intended behavior.
