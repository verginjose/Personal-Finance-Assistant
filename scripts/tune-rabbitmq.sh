#!/usr/bin/env bash
# Tune RabbitMQ, optionally including other frequent probes on the migrated stack.
set -euo pipefail
if (( EUID != 0 )); then exec sudo "$0" "$@"; fi
targets=(rabbitmq)
case "$*" in
  "") ;;
  --all) targets+=(minio redis postgres-primary postgres-replica) ;;
  *) echo "Usage: $0 [--all]" >&2; exit 2 ;;
esac
umask 077
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin
unset DOCKER_CONTEXT DOCKER_HOST COMPOSE_FILE COMPOSE_PROJECT_NAME
src=$(cd "$(dirname "$0")/.." && pwd -P)
cd /opt/varavu-compose
exec 9>/run/varavu-migration.lock
flock -n 9 || { echo "Storage busy" >&2; exit 1; }
trap 'echo "Tuning stopped at line $LINENO" >&2' ERR
systemctl is-active --quiet varavu
[[ $(systemctl show -p ActiveState --value k3s) == inactive ]]
[[ $(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' rabbitmq) == varavu ]]
[[ $(docker inspect -f '{{range .Mounts}}{{if eq .Destination "/var/lib/rabbitmq"}}{{.Source}}{{end}}{{end}}' rabbitmq) == /srv/varavu/rabbitmq ]]
[[ -d /srv/varavu/rabbitmq/mnesia/rabbit@rabbitmq-0 ]]
if [[ ${1:-} == --all ]]; then
  for name in "${targets[@]:1}"; do
    [[ $(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$name") == varavu ]]
    case "$name" in
      postgres-*) dest=/var/lib/postgresql/data
        [[ -s /srv/varavu/$name/pgdata/PG_VERSION ]] ;;
      *) dest=/data ;;
    esac
    docker inspect -f '{{range .Mounts}}{{println .Source .Destination}}{{end}}' "$name" |
      grep -Fx "/srv/varavu/$name $dest" >/dev/null
  done
  [[ -f /srv/varavu/postgres-replica/pgdata/standby.signal ]]
fi
export PFA_METRICS_DIR=/run/varavu/metrics
dc=(docker compose -p varavu --env-file /run/varavu/compose.env -f docker-compose.yml -f compose.grafana-cloud.yml -f compose.shared.yml -f compose.monitoring.yml -f /run/varavu/live.json --profile observability)
tmp=$(mktemp -d .rabbitmq.XXXXXXXX)
trap 'rm -f "$tmp/original" "$tmp/next"; rmdir "$tmp"' EXIT
cp -p docker-compose.yml "$tmp/original"
python3 -I - "$src/docker-compose.yml" "$tmp/next" "${targets[@]}" <<'PY'
from pathlib import Path
import sys, yaml
candidate = Path('docker-compose.yml').read_text()
new = Path(sys.argv[1]).read_text()
expected = yaml.safe_load(candidate)
desired = yaml.safe_load(new)['services']
for name in sys.argv[3:]:
    current = expected['services'][name]
    probe = current['healthcheck']
    target = desired[name]['healthcheck']
    if name == 'rabbitmq':
        current.setdefault('environment', {}).update(desired[name]['environment'])
        current['healthcheck'] = target
    else:
        for key in ('interval', 'start_interval', 'start_period', 'retries'):
            probe[key] = target[key]
    # Preserve comments, interpolation and all unrelated installed services.
    marker = f'\n  {name}:\n'
    prefix, body = candidate.split(marker, 1)
    _, replacement = new.split(marker, 1)
    candidate = prefix + marker + replacement.split('\n\n', 1)[0] + '\n\n' + body.split('\n\n', 1)[1]
if yaml.safe_load(candidate) != expected:
    raise SystemExit('Unexpected local Compose settings. Original file preserved.')
Path(sys.argv[2]).write_text(candidate)
PY
docker exec rabbitmq /bin/bash -ec 'exec 3<>/dev/tcp/127.0.0.1/5672'
# Avoid interrupting receipt processing or dropping queued work.
docker exec -e 'RABBITMQ_CTL_ERL_ARGS=+S 1:1 +A 2' rabbitmq rabbitmqctl -q list_queues messages --no-table-headers |
  awk '/^[[:space:]]*[0-9]+[[:space:]]*$/ {seen=1; total+=$1} END {if(!seen || total) {print "Cannot verify empty queues. Retry when idle."; exit 1}}'
apply_services() {
  "${dc[@]}" config -q || return 1
  local name
  for name in "${targets[@]}"; do
    "${dc[@]}" up -d --no-build --pull never --no-deps --wait --wait-timeout 120 --timeout 60 "$name" || return 1
  done
}
mv "$tmp/next" docker-compose.yml
if ! apply_services; then
  echo 'Restoring previous Compose configuration.' >&2
  mv "$tmp/original" docker-compose.yml
  apply_services
  exit 1
fi
docker inspect -f '{{.Name}} {{.State.Health.Status}} {{.Config.Healthcheck.Interval}} ns' "${targets[@]}"
if [[ ${1:-} == --all ]]; then
  for attempt in {1..30}; do
    if "${dc[@]}" exec -T postgres-primary psql -U pfa_admin -d postgres -Atqc \
        "SELECT count(*) FROM pg_stat_replication WHERE state='streaming'" | grep -qx 1; then break; fi
    [[ $attempt -lt 30 ]] || { echo 'PostgreSQL replication check failed after update.' >&2; exit 1; }
    sleep 2
  done
  for endpoint in 3001/ 3001/api/auth/health 8081/actuator/health/readiness 8084/actuator/health/readiness; do
    curl -fsS --max-time 5 --retry 6 --retry-all-errors --retry-delay 2 "http://127.0.0.1:$endpoint" >/dev/null
  done
fi
for attempt in {1..18}; do
  if curl -fsS --max-time 5 'http://127.0.0.1:9090/api/v1/targets?state=active' |
    python3 -I -c '
import json, sys
targets = json.load(sys.stdin)["data"]["activeTargets"]
down = [t["labels"]["job"] for t in targets if t["health"] != "up"]
if down or not targets:
    sys.exit("Check Prometheus targets " + ", ".join(down))
print(len(targets), "Prometheus targets up")
'; then break; fi
  [[ $attempt -lt 18 ]] || exit 1
  sleep 5
done
echo 'Health checks updated. Allow five minutes for CPU graphs to settle.'
