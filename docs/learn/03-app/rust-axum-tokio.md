[Understand Varavu](../README.md) / [Application layer](README.md) / [Previous · Android Capacitor](android-capacitor.md) / [Next · Auth & sessions](auth-and-sessions.md)

# How are Varavu's three Rust services structured at runtime?

`auth-service`, `command-service`, and `query-service` are all asynchronous Rust binaries built on Tokio, Axum, Tower middleware, SQLx, and `redis::aio::ConnectionManager`. Each binary starts two HTTP listeners—one for API traffic and one for management/metrics probes—shares cheaply cloned state (`App`), bounds concurrent requests and database connections, offloads CPU-heavy password hashing off the async executor, and drains gracefully on `SIGTERM`.

Understanding this shared runtime skeleton makes it easy to navigate any of the three crates and predict how they behave under burst load, database slowdowns, or Kubernetes rolling updates.

```mermaid
flowchart TB
  subgraph Process["Single Rust binary (Tokio multi-thread runtime)"]
    API["API TcpListener (8082 / 8081 / 8084)"] --> CL["Tower ConcurrencyLimitLayer (256 or 200)"]
    CL --> Obs["observe middleware (JSON logs + Prometheus histograms)"]
    Obs --> Router["Axum Router + State(App)"]
    Mgmt["Management TcpListener (9090)"] --> Probes["/actuator/health/* + /actuator/prometheus"]
    Router --> State["App (Arc / Clone pools)"]
    State --> PG["sqlx::PgPool (TLS verify-full)"]
    State --> RD["redis::aio::ConnectionManager"]
    State -. "auth-service only" .-> Sem["Semaphore(4) + tokio::task::spawn_blocking (BCrypt)"]
    BG["Background tokio::spawn tasks (command-service: jobs + Redis Pub/Sub)"] --> State
  end
```

The diagram shows the runtime pipeline inside each Rust service. Every request crosses a concurrency cap and an observability layer before reaching an Axum handler that borrows cloned pool handles from `App`.

## 1. Entry points and shared crate layout

Each service follows the same layout documented in [docs/rust-module-layout.md](../../rust-module-layout.md):

- `main.rs` is a four-line `#[tokio::main]` wrapper calling `run().await`.
- `lib.rs` wires modules (`app`, `config`, `error`, `health`, `observability`, `routes`, `startup`, plus domain folders).
- `startup.rs` initializes structured JSON logging (`tracing_subscriber::fmt().json()`), installs the Prometheus metrics recorder (`metrics_exporter_prometheus`), connects PostgreSQL and Redis pools, spawns background tasks where needed, binds both TCP listeners, and joins both `axum::serve` futures with graceful shutdown.
- `routes.rs` builds the `(api_router, management_router)` pair and wraps the API router in Tower and Axum middleware layers.

## 2. Comparing the three runtimes side by side

| Property | `auth-service` ([startup.rs](../../../auth-service/rust/startup.rs), [routes.rs](../../../auth-service/rust/routes.rs)) | `command-service` ([startup.rs](../../../command-service/rust/startup.rs), [routes.rs](../../../command-service/rust/routes.rs)) | `query-service` ([startup.rs](../../../query-service/rust/startup.rs), [routes.rs](../../../query-service/rust/routes.rs)) |
|---|---|---|---|
| API port / Management port | `8082` / `9090` | `8081` / `9090` | `8084` / `9090` |
| `ConcurrencyLimitLayer` | `256` in-flight requests | `200` in-flight requests | `200` in-flight requests |
| Request body limit | `1 MiB` (`DefaultBodyLimit::max(1024 * 1024)`) | Default Axum limit; `12 MiB` on storage upload routes | Read-only (`GET`) |
| PostgreSQL pools | Primary (`DB_MAX_CONNECTIONS` default `20`, acquire timeout `10s`) | Primary (`DB_MAX_CONNECTIONS` default `20`, acquire timeout `10s`) | Replica read-only (`DB_MAX_CONNECTIONS` default `50`, K8s sets `50`, acquire `10s`) + Primary read-only fallback (`DB_PRIMARY_MAX_CONNECTIONS` default `5`, acquire `3s`, verifies `NOT pg_is_in_recovery()`) |
| Redis connection | `ConnectionManager` | `ConnectionManager` (`3s` connect, `2s` response timeout) + dedicated Pub/Sub listener | `ConnectionManager` (`3s` connect, `2s` response timeout) |
| Background tasks | None | 4 `jobs::spawn_all` loops (recurring, outbox, maintenance, subscription refresh), Redis Pub/Sub listener, dependency metrics collector | None (on-demand FX cache protected by `tokio::sync::Mutex`) |
| K8s Rollout replicas & memory limit | `2` replicas, `256Mi` ([auth-service.yaml](../../../k8s/apps/auth-service.yaml)) | `2` replicas, `512Mi` ([command-service.yaml](../../../k8s/apps/command-service.yaml)) | `2` replicas, `256Mi` ([query-service.yaml](../../../k8s/apps/query-service.yaml)) |

## 3. Why `App` is cheaply cloneable

Axum passes `State(app): State<App>` to handlers by cloning `App` on every request. In all three services, every field in `App` is either a `Copy` flag/integer or a reference-counted handle:

- `sqlx::PgPool` wraps an internal `Arc` to the connection pool.
- `redis::aio::ConnectionManager` wraps a multiplexed async Redis connection that automatically reconnects on drop.
- `PrometheusHandle`, `Storage`, `Events`, and `Semaphore` are `Arc`-backed.

Cloning `App` therefore copies only pointers and small scalars—never opens a socket or allocates a new pool.

## 4. Protecting the Tokio executor from blocking work

Tokio's worker threads multiplex thousands of async I/O futures, so running a CPU-bound loop on a worker thread would stall unrelated HTTP requests and health probes. In [auth-service/rust/auth/password.rs](../../../auth-service/rust/auth/password.rs), BCrypt hashing and verification (cost 10, taking tens of milliseconds of CPU) are isolated behind two guards:

1. An `Arc<Semaphore>` with `4` permits (`hash_slots: Arc::new(Semaphore::new(4))` in [auth-service/rust/startup.rs](../../../auth-service/rust/startup.rs)) caps concurrent BCrypt operations so a login storm cannot starve CPU cores or delay `/internal/verify`.
2. Each BCrypt call runs inside `tokio::task::spawn_blocking`, keeping the async reactor threads free for JWT verification and Redis I/O.

## 5. Request validation, error mapping, and graceful shutdown

- **JSON error consistency**: Standard `axum::Json` returns HTTP `422` on malformed JSON. [command-service/rust/request.rs](../../../command-service/rust/request.rs) wraps it in `JsonBody<T>` so deserialization errors map to HTTP `400` (`Malformed request body: ...`), preserving the HTTP contract expected by clients.
- **Database TLS**: All three Kubernetes manifests set `PGSSLMODE=verify-full` and mount the `postgres-ca` ConfigMap at `/etc/postgres-ca/ca.crt`, so SQLx refuses unencrypted or unverified database connections.
- **Graceful shutdown**: Each service listens for both `SIGINT` (`Ctrl-C`) and `SIGTERM` (`SignalKind::terminate`) inside `shutdown()` and passes it to `axum::serve(...).with_graceful_shutdown(shutdown())`. `command-service` additionally closes its RabbitMQ channel/connection (`storage.close_rabbit().await`) after the HTTP listeners drain.
- **Management endpoints**: All services expose `/actuator/health/liveness`, `/actuator/health/readiness`, `/actuator/health`, and `/actuator/prometheus`. On `auth-service`, Kubernetes probes port `9090`; on `command-service` and `query-service`, both the API port and port `9090` expose those routes so probes and Prometheus scrapes work seamlessly.
