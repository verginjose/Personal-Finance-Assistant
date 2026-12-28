#!/usr/bin/env bash
# Stage an offline copy. Original PVCs remain untouched.
set -euo pipefail
umask 077
storage=$(python3 -IB "$(dirname "$0")/runtime_spec.py" storage)
mapfile -t names <<< "$storage"
base=/var/lib/rancher/k3s/storage
dest=/srv/varavu
fail() { echo "$*" >&2; exit 1; }

if [[ ${1:-} == plan ]]; then
  for name in "${names[@]}"; do
    claim=data-$name-0
    if [[ $name == paddle-model-cache ]]; then claim=$name; fi
    pv=$(kubectl -n pfa get pvc "$claim" -o jsonpath='{.spec.volumeName}')
    [[ $pv == pvc-* ]] || fail "Missing claim $claim"
    path=$(kubectl get pv "$pv" -o jsonpath='{.spec.local.path}')
    [[ $path == "$base/${pv}_pfa_${claim}" ]] || fail "Unexpected path for $claim"
    printf '%s %s\n' "$name" "$path"
  done
  exit
fi
[[ ${1:-} == stage && $# == 2 ]] || fail "Usage: $0 plan | stage PLAN"
(( EUID == 0 )) || fail "Staging requires root"
exec 9>/run/varavu-migration.lock
flock -n 9 || fail "Migration already running"
offline() {
  [[ $(systemctl show -p ActiveState --value k3s.service) == inactive ]] || fail "Stop K3s first"
  [[ $(systemctl is-enabled k3s.service || true) == disabled ]] || fail "Disable K3s boot first"
  # K3s can leave containerd shims and mounted PVCs after a service stop.
  if pgrep -f '^/[^ ]*containerd-shim.*-namespace k8s.io' >/dev/null; then
    fail "Kubernetes containers still running"
  fi
  if grep -qsF '/rancher/k3s/storage/pvc-' /proc/[0-9]*/mountinfo; then
    fail "PVC mounts still in use"
  fi
}
offline
mapfile -t lines < "$2"
[[ ${#lines[@]} == ${#names[@]} ]] || fail "Incomplete plan"
for i in "${!names[@]}"; do
  name=${names[i]}
  claim=data-$name-0
  if [[ $name == paddle-model-cache ]]; then claim=$name; fi
  read -r key path extra <<< "${lines[i]}"
  [[ $key == "$name" && -z $extra && $path =~ ^$base/pvc-[0-9a-f-]{36}_pfa_${claim}$ ]] || fail "Bad mapping for $name"
  [[ -d $path && $(realpath "$path") == "$path" ]] || fail "Invalid source $path"
  case $name in
    postgres-*) [[ -s $path/pgdata/PG_VERSION && ! -e $path/pgdata/postmaster.pid ]] || fail "Check $name shutdown" ;;
    rabbitmq) [[ -d $path/mnesia/rabbit@rabbitmq-0 ]] || fail "Check RabbitMQ node name" ;;
    minio) [[ -d $path/.minio.sys ]] || fail "Missing MinIO metadata" ;;
    redis) [[ -d $path/appendonlydir ]] || fail "Missing Redis AOF" ;;
  esac
  sources[i]=$path
done
[[ ! -e $dest && ! -L $dest ]] || fail "Destination already exists"
tmp=$(mktemp -d /srv/.varavu-stage.XXXXXXXX)
echo "Staging in $tmp"
for i in "${!names[@]}"; do
  offline
  rsync -aHAX --numeric-ids "${sources[i]}/" "$tmp/${names[i]}/"
done
for i in "${!names[@]}"; do
  changes=$(rsync -aHAXnci --delete --numeric-ids "${sources[i]}/" "$tmp/${names[i]}/")
  [[ -z $changes ]] || fail "Verification failed for ${names[i]}"
  printf '%s %s\n' "${names[i]}" "${sources[i]}" >> "$tmp/storage.map"
done
offline
mv -T "$tmp" "$dest"
echo "Verified offline copy. Original PVC paths still need bind mounts before K3s can resume."
