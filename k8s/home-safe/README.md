# Home-safe application profile

This opt-in overlay is the first implementation of PR #260. Render it with
`kubectl kustomize k8s/home-safe`. The overlay keeps the infrastructure and
persistent volumes in their existing Argo applications. Auth and Query each
use one replica. Auth, Command and Query have pool maxima of 5, 10 and 8
respectively; Query also has a separate primary pool of 3. Command reserves
one connection from its pool for outbox notifications. The three Rust services
use two Tokio worker threads each. Command and OCR retain one replica each.

With the overlay enabled, Auth applies the shared Redis public budget before
token validation. Normal traffic gets 50 requests per second, warm and recovery
traffic gets 25, and hot or stale telemetry gets 10. Analytics and OCR
submissions return 503 with Retry-After while telemetry is degraded. Logout
remains outside admission control. The rate limiter ignores load-test bypass
flags for this profile. Set `PFA_HOME_PUBLIC_RPS` or `PFA_HOME_ACTIVE_USERS`
to an integer from 1 to 50 to lower the respective default cap. Its 120-second lease is renewed by authenticated API
activity other than notification endpoints. Tabs and devices for the same
account share a lease. Background activity using other authenticated routes
can still renew the lease.

## Fedora thermal guard

The guard starts in the hot state and publishes a state with a 12-second TTL.
Sensor failure, critical heat, low available RAM or observed swap-out triggers
the hot state. Sustained elevated measurements trigger the warm state.
Recovery requires three minutes of cool, valid samples before applying the
25 RPS recovery limit and another three minutes before restoring 50 RPS.

From the repository root on Fedora, run the installer with a private Redis
host or IP reachable from the laptop.

```bash
sudo ./k8s/host/install-thermal-guard.sh --redis-host PRIVATE_REDIS_HOST
```

The installer installs missing Python and Redis-compatible CLI dependencies,
checks for the existing NVIDIA driver tools, and prompts for the scoped Redis
password without displaying it. It verifies Redis connectivity, writes the
guard files and root-only credential, then enables and starts the service.
Use `--redis-port` for a nondefault port, `--password-file` for unattended
setup, or `--install-only` to stage files without starting the service.

The Redis operator must first provision an ACL user named `pfa-thermal` in
the private Redis instance used by Auth and Command. Persist the user in the
operator-managed Redis configuration. An ACL file entry has the following
form, where `PASSWORD_SHA256` is the SHA-256 digest of the scoped password.

```text
user pfa-thermal on #PASSWORD_SHA256 ~pfa:home-safe:thermal -@all +set
```

Verify service status and watch for a successful state transition after the
cooldown.

```bash
systemctl status varavu-thermal-guard.service
sudo journalctl -u varavu-thermal-guard.service -f
```

Confirm that the host reports valid CPU, GPU and NVMe sensors and that polling
does not keep the GPU awake. To stop the guard and disable it at boot, use
`sudo systemctl disable --now varavu-thermal-guard.service`. The Redis state
expires and an enabled home-safe overlay enters degraded mode. To uninstall
after rolling the application back, remove the installed unit, the two guard
scripts and their two configuration files, then reload systemd and retire
the scoped Redis user.

## Staging and rollback

Promote compatible Auth, Query, Command, and OCR images before setting
the existing `pfa-apps` Argo application path to `k8s/home-safe`. Review
rendered resources, Argo diff, pod readiness, replica and connection budgets,
and ordinary client startup before enabling public use. Verify private Redis
reachability and TTL expiry first. Roll back the Argo path to `k8s/apps` with
the local-only Query build and then disable the guard and remove its scoped
Redis credential if retiring the profile.

The worker checks thermal admission before starting a delivery. An in-progress
job can finish. While paused, the worker holds at most one unacknowledged
delivery, which the broker can redeliver after disconnect.
Shared in-flight limits, one outstanding OCR job per account, trusted
end-to-end client IP validation, private metrics, and guarded live acceptance
remain rollout prerequisites from PR #260. Query uses the existing native
currency reporting, budget thresholds and goal forecasts. Comparative trends,
recurring cost guidance and anomaly rules still require validated fixtures.


## Resource tuning and acceptance

The default infrastructure is shared with the non-home-safe profile. Do not
lower PostgreSQL global limits or monitoring resolution merely by enabling
this application overlay. After measuring the 50-user workload, test the
following infrastructure changes on a staging copy of the GitOps manifests:

- Primary and replica: shared_buffers=256MB; max_connections=60 on both.
  Lower primary max_connections before lowering the replica setting; raise
  the replica first on rollback. Allow for admin and background connections.
  Test primary work_mem=4MB and maintenance_work_mem=128MB, monitor temporary
  file usage, cache hit ratio, query latency and replication lag. Do not
  alter durability, WAL or backup settings.
- Prometheus: 30s scrape/evaluation and 60s cAdvisor scrape interval.
  Adjust Grafana rate windows and requests/loadtest_monitor.py (at least
  four scrape intervals for rates); keep the host thermal guard's 3s
  sampling and 12s TTL unchanged. Render both Compose and Kubernetes
  configuration through the existing deployment paths. Do not apply live
  patches that Argo would undo.
- Compare a 15-minute idle baseline, then the same 50-user soak, checking
  working-set memory, CPU core-seconds, p95 latency, connection acquire
  waits, replication lag, outbox age and host thermal state. Roll back
  if latency, correctness or thermal protection regresses.

Regression acceptance for this PR:
- Add and edit transactions from page 1 and after scrolling several pages
  on desktop and Android; verify the saved row is visible without reload,
  respecting active filters. Exercise offline save, replay, receipt and
  bulk import; ensure pending transactions are not duplicated.
- Run the Rust unit tests, formatting checks and ledger integration suite.
  Confirm that outbox rows written during a worker outage drain on startup,
  that rollback emits no committed wake-up, and that reconnect and fallback
  polling process rows even if notification delivery is interrupted.
- Verify recurring jobs skip a failed row for the rest of a scheduled pass
  while processing later IDs; failed rows are retried at the next pass.
- Exercise read-your-writes under replica lag; verify the highest numeric
  LSN is awaited and the existing one-second wait budget is preserved.
