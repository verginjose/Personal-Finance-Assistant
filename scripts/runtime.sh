#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
root=/srv/varavu
fail() { echo "$*" >&2; exit 1; }
case ${1:-} in
  status) systemctl show -p Id,ActiveState,UnitFileState k3s.service varavu.service; exit ;;
  compose) exec systemctl start varavu.service ;;
  stop) exec systemctl stop varavu.service ;;
  k3s) exec systemctl start k3s.service ;;
esac
(( EUID == 0 )) || fail "Run service actions through systemd"
export PFA_METRICS_DIR=/etc/varavu/metrics
dc=(docker compose -p varavu --env-file /etc/varavu/compose.env -f docker-compose.yml -f compose.grafana-cloud.yml -f compose.shared.yml --profile observability)
case ${1:-} in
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
    "${dc[@]}" up -d --no-build --wait --wait-timeout 240 frontend auth-service command-service query-service ocr-service edge-router prometheus cloudflared ;;
esac
