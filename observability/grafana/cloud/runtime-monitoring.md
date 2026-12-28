# Varavu runtime monitoring

Run `./scripts/setup.sh` for the combined monitoring, alert and Portainer setup. It can resume deferred steps. Run `./scripts/setup.sh --refresh` to recheck Grafana after a successful run.

On the migrated Fedora laptop, run `./scripts/setup.sh --monitoring-only` as the
regular user from the repository root. It asks for sudo for the local portion.
It then prompts privately for a Grafana service account token with permission
to read the metrics datasource, read all three folders and provision rules
in each. No Grafana admin token is used for routine platform changes.

The host step adds a 64 MiB limited Node Exporter container and a systemd
sampler every 30 seconds. The sampler reads Docker status and Fedora cgroup v2
counters and publishes a text file, without putting the Docker socket inside
a container. Existing application containers continue running. Prometheus
receives a configuration reload. Its encrypted copy is updated after validation.

The alert step waits for 15 service samples, the laptop exporter and a fresh
Compose heartbeat in Grafana Cloud. Existing rules are backed up privately under
~/.local/state/varavu. Changes use individual UID updates, preserving paused
states and unrelated rules. If the API fails, rerun
`python3 -B observability/grafana/cloud/runtime_rules.py --apply` to resume.
Omit --apply for a plan. Do not run the legacy single-folder rule import.

Varavu Production holds shared rules and the active runtime dashboard.
Varavu - Docker Compose holds the container dashboard and rules.
Varavu - Kubernetes holds the pod dashboard and K3s-only rules, including
Vector/Loki checks since only K3s sends those logs. Host alerts remain shared.
The website probe is host based but its metrics still need an active scraper.
The backup freshness rule observes the existing host marker. It does not
schedule database dumps or make the K3s backup timer work with Docker.

The local Prometheus self-scrape is the runtime signal. Compose sets
runtime=compose. K3s uses the original unlabeled series or runtime=k3s.
Samples older than 100 seconds expire. During handover, both platform groups
are suppressed until one runtime remains. When both Prometheus heartbeats expire,
application and host checks stop paging. They resume automatically with fresh samples.
The shared metrics outage alert requires ten consecutive minutes without
Prometheus while Loki continues receiving Compose forwarder or K3s Vector
heartbeats within each six-minute window. A final heartbeat at shutdown
expires before the alert can fire. If both telemetry paths fail, including
during a WAN outage, Grafana cannot distinguish that from shutdown.
Individual missing inputs still alert while the runtime
reports. Host sensor checks continue during overlap. Compose container
unavailability waits five minutes and overlap alerts after two minutes.
Run `python3 -B observability/grafana/cloud/runtime_rules.py --apply`
from the repository root to upgrade existing rules.
A rule with no applicable data can appear Normal while its runtime is idle.
No contact points or notification policies are rewritten.

Use the [Varavu CLI](../../../scripts/shared-runtime.md) to manage services. Switching to Compose
stops the entire K3s node. Logs can include private operational data.

To retire the new monitoring, restore the saved rules and remove only the
new runtime-health rules first. Disable varavu-sampler.timer before removing
the exporter. Preserve the original backup and host probes throughout.

## Compose logs

Run `./scripts/enable-loki.sh` on the Compose host. Use the public push URL,
numeric Logs instance ID and an access policy token scoped to logs:write for
this stack. Enter them only at the prompts. The installer sends a test line
and encrypts the credential with the systemd host key. Use `--rotate` to
replace it. No Grafana admin token is needed.

The timer reads only the named application and infrastructure services in the
varavu project every 30 seconds. It excludes Portainer and filters common
sensitive messages, emails, query parameters and health checks. Redaction is
best effort. Review what the application logs before enabling cloud delivery.
Container logs remain subject to local Docker retention. The forwarder retries
up to five minutes of history, at most 200 lines per container per pass.
High-volume output or longer outages can lose lines. K3s uses its own Vector
collector. Check the Compose Investigation dashboard or query Loki with
`{runtime="compose",service="varavu-forwarder"}`. Inspect failures with
`sudo journalctl -u varavu-loki.service -n 30`. To stop forwarding run
`sudo systemctl disable --now varavu-loki.timer`.
