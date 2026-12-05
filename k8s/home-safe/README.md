# Home-safe application profile

This opt-in overlay is the first implementation of PR #260. Render it with
`kubectl kustomize k8s/home-safe`. The overlay keeps the infrastructure and
persistent volumes in their existing Argo applications. Auth and Query each
use one replica and Query opens at most 12 database connections per replica.
Command and OCR retain one replica each.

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
