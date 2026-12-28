#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
root=/srv/varavu
fail() { echo "$*" >&2; exit 1; }
case ${1:-} in
  status) systemctl show -p Id,ActiveState,UnitFileState k3s.service varavu.service; exit ;;
  compose)
    if systemctl is-active --quiet k3s; then
      (( EUID == 0 )) || fail "Use sudo to pause K3s first"
      export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
      export HOME=/root
      unset DOCKER_HOST DOCKER_CONTEXT COMPOSE_FILE COMPOSE_PROJECT_NAME
      exec 8>/run/varavu-switch.lock
      flock -n 8 || fail "Another switch is in progress"
      systemctl start docker.service
      k8s/host/backup-postgres.sh --before-stop
      # The registry is only reachable before pause. Fail here with K3s still serving.
      python3 -I scripts/prepare-runtime.py --refresh-images
      python3 -I k8s/finance-deployment.py pause
      /usr/local/bin/k3s-killall.sh
    fi
    exec systemctl start varavu.service ;;
  stop) exec systemctl stop varavu.service ;;
  k3s)
    (( EUID == 0 )) || fail "Use sudo for K3s recovery"
    systemctl start k3s.service
    export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
    kubectl wait --for=condition=Ready nodes --all --timeout=180s
    exec python3 -I k8s/finance-deployment.py resume ;;
esac
(( EUID == 0 )) || fail "Run service actions through systemd"
export PFA_METRICS_DIR=/etc/varavu/metrics
live=/etc/varavu/live.json
if [[ ${1:-} == config && -n ${2:-} ]]; then live=$2; fi
dc=(docker compose -p varavu --env-file /etc/varavu/compose.env -f docker-compose.yml -f compose.grafana-cloud.yml -f compose.shared.yml -f "$live" --profile observability)
case ${1:-} in
  config) exec "${dc[@]}" config -q ;;
  pull) exec "${dc[@]}" pull postgres-primary postgres-replica redis redis-init minio minio-init rabbitmq cloudflared prometheus postgres-exporter ;;
  down) exec "${dc[@]}" down --timeout 120 ;;
  up|bind|backup) ;;
  *) fail "Usage: $0 status|compose|stop|k3s|backup" ;;
esac
exec 9>/run/varavu-migration.lock
flock -n 9 || fail "Storage busy"
if [[ $1 != bind ]]; then
  [[ $(systemctl show -p ActiveState --value k3s.service) == inactive ]] || fail "Stop K3s first"
fi
if pgrep -f '^/[^ ]*containerd-shim.*-namespace k8s.io' >/dev/null; then
  fail "Kubernetes containers still running"
fi
running=$(docker ps -q --filter label=com.docker.compose.project=varavu)
[[ -z $running ]] || fail "Stop Compose first"
[[ -s $root/storage.map ]] || fail "Missing migration manifest"
declare -A seen=()
while read -r name path; do
  [[ $name =~ ^(postgres-primary|postgres-replica|redis|minio|rabbitmq|paddle-model-cache)$ && -d $root/$name ]] || fail "Invalid volume"
  [[ $path =~ ^/var/lib/rancher/k3s/storage/pvc-[a-f0-9-]+_pfa_[a-z0-9-]+$ && -d $path ]] || fail "Invalid PVC"
  claim=data-$name-0
  if [[ $name == paddle-model-cache ]]; then claim=$name; fi
  [[ $path == *_pfa_"$claim" && ! ${seen[$name]+present} ]] || fail "Incorrect mapping for $name"
  seen[$name]=1
  if [[ $1 == bind ]]; then
    if ! mountpoint -q "$path"; then mount --bind "$root/$name" "$path"; fi
    [[ $root/$name -ef $path ]] || fail "Wrong mount at $path"
  fi

done < "$root/storage.map"
[[ ${#seen[@]} == 6 ]] || fail "Incomplete migration manifest"
case $1 in
  backup)
    umask 077
    : "${BACKUP_DIR:?Set an independent backup directory}"
    archive=$(mktemp "$BACKUP_DIR/varavu-XXXXXXXX.tar")
    tar --acls --xattrs --selinux --numeric-owner -cf "$archive" -C "$root" .
    tar --compare -f "$archive" -C "$root"
    echo "$archive" ;;
  up)
    for db in postgres-primary postgres-replica; do
      [[ -s $root/$db/pgdata/PG_VERSION ]] || fail "Missing $db"
    done
    [[ -f $root/postgres-replica/pgdata/standby.signal ]] || fail "Replica not in standby"
    [[ -d $root/rabbitmq/mnesia/rabbit@rabbitmq-0 ]] || fail "RabbitMQ identity mismatch"
    for file in /etc/varavu/postgres-tls/{tls.crt,tls.key,ca.crt} /etc/varavu/metrics/{prometheus.yml,token,postgres-password}; do
      [[ -s $file && -f $file ]] || fail "Missing $file"
    done
    "${dc[@]}" up -d --no-build --wait --wait-timeout 240 frontend auth-service command-service query-service ocr-service edge-router prometheus
    for endpoint in 3001/ 3001/api/auth/health 8081/actuator/health/readiness 8084/actuator/health/readiness; do
      curl -fsS --max-time 5 --retry 12 --retry-all-errors --retry-delay 2 "http://127.0.0.1:$endpoint" >/dev/null
    done
    for attempt in {1..30}; do
      if "${dc[@]}" exec -T postgres-primary psql -U pfa_admin -d postgres -Atqc \
          "SELECT count(*) FROM pg_stat_replication WHERE state='streaming'" | grep -qx 1; then break; fi
      [[ $attempt -lt 30 ]] || fail "PostgreSQL replica is not streaming"
      sleep 2
    done
    "${dc[@]}" up -d --no-build --no-deps cloudflared ;;
esac
