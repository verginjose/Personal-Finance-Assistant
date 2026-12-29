#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
root=/srv/varavu
fail() { echo "$*" >&2; exit 1; }
case ${1:-} in
  compose|offline|k3s|stop|live-images)
    (( EUID == 0 )) || fail "Run with sudo"
    exec 8>/run/varavu-switch.lock
    flock -n 8 || fail "Another switch is in progress" ;;
esac
case ${1:-} in
  status) systemctl show -p Id,ActiveState,UnitFileState k3s.service varavu.service; exit ;;
  live-images)
    if systemctl is-active --quiet k3s; then
      export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
      export HOME=/root
      unset DOCKER_HOST DOCKER_CONTEXT COMPOSE_FILE COMPOSE_PROJECT_NAME
      systemctl start docker.service
      systemd-run --wait --pipe --collect --working-directory="$PWD" \
        -p RuntimeDirectory=varavu -p RuntimeDirectoryMode=0700 -p UMask=0077 \
        --setenv=KUBECONFIG=/etc/rancher/k3s/k3s.yaml \
        /usr/bin/bash "$PWD/scripts/runtime.sh" refresh-images >&2
    fi
    systemd-creds decrypt --name=live.json /etc/varavu/live.json.cred - | python3 -I -c '
import json, subprocess, sys
services = json.load(sys.stdin)["services"]
out = {}
for app in ("auth-service", "command-service", "query-service", "edge-router"):
    ref = services[app]["image"]
    img_id = subprocess.check_output(["docker", "image", "inspect", "-f", "{{.Id}}", ref], text=True).strip()
    out[app] = {"ref": ref, "id": img_id}
print(json.dumps(out))
'
    exit ;;
  compose|offline)
    if systemctl is-active --quiet k3s; then
      export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
      export HOME=/root
      unset DOCKER_HOST DOCKER_CONTEXT COMPOSE_FILE COMPOSE_PROJECT_NAME
      systemctl start docker.service
      k8s/host/backup-postgres.sh --before-stop
      # The registry is only reachable before pause. Fail here with K3s still serving.
      systemd-run --wait --pipe --collect --working-directory="$PWD" \
        -p RuntimeDirectory=varavu -p RuntimeDirectoryMode=0700 -p UMask=0077 \
        --setenv=KUBECONFIG=/etc/rancher/k3s/k3s.yaml \
        /usr/bin/bash "$PWD/scripts/runtime.sh" refresh-images
      python3 -I k8s/finance-deployment.py pause
      /usr/local/bin/k3s-killall.sh
      systemctl stop k3s-node-ip.service 2>/dev/null || true
    fi
    if [[ $1 == offline ]]; then exec systemctl stop varavu.service; fi
    exec systemctl start varavu.service ;;
  stop) exec systemctl stop varavu.service ;;
  k3s)
    systemctl start k3s.service
    export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
    kubectl wait --for=condition=Ready nodes --all --timeout=180s
    python3 -I k8s/finance-deployment.py resume
    # Pod readiness alone also succeeds on a standby waiting for missing WAL.
    for attempt in {1..60}; do
      if kubectl -n pfa --request-timeout=5s exec postgres-primary-0 -c postgres -- \
          psql -X -U pfa_admin -d postgres -Atqc \
          "SELECT count(*) FROM pg_stat_replication WHERE state='streaming'" 2>/dev/null | grep -qx 1; then
        echo "PostgreSQL standby streaming"
        exit 0
      fi
      sleep 3
    done
    fail "K3s started but PostgreSQL replication is unhealthy. Run varavu debug k3s." ;;
esac
(( EUID == 0 )) || fail "Run service actions through systemd"
# systemd owns the lifetime of this directory, including failed starts.
if [[ ${1:-} == up || ${1:-} == preflight || ${1:-} == refresh-images ]]; then
  [[ ${RUNTIME_DIRECTORY:-} == /run/varavu && $(stat -c %u:%a /run/varavu) == 0:700 ]] || fail "Missing private runtime directory"
  [[ $(findmnt -no FSTYPE -T /run/varavu) == tmpfs ]] || fail "Runtime credentials require tmpfs"
  umask 077
  install -d -m 755 /run/varavu/{metrics,pg-security,postgres-tls}
  for file in compose.env live.json rabbitmq.conf metrics/{prometheus.yml,token,postgres-password} \
      postgres-tls/{ca.crt,tls.crt,tls.key} pg-security/{passwd,pg_hba.conf,pg_ident.conf}; do
    label=${file//\//.}
    systemd-creds decrypt --name="$label" "/etc/varavu/$label.cred" - > "/run/varavu/$file"
    [[ -s /run/varavu/$file ]] || fail "Empty credential $label"
  done
  chown 999:999 /run/varavu/postgres-tls/tls.key
  # Only individual files or subdirectories are mounted into containers.
  chmod 444 /run/varavu/{metrics/*,pg-security/*,postgres-tls/*.crt,rabbitmq.conf}
fi
export PFA_METRICS_DIR=/run/varavu/metrics
dc=(docker compose -p varavu --env-file /run/varavu/compose.env -f docker-compose.yml -f compose.grafana-cloud.yml -f compose.shared.yml -f compose.monitoring.yml -f /run/varavu/live.json --profile observability)
case ${1:-} in
  refresh-images) exec python3 -I scripts/prepare-runtime.py --refresh-images ;;
  config) exec "${dc[@]}" config -q ;;
  preflight)
    "${dc[@]}" config -q
    "${dc[@]}" pull laptop-metrics postgres-primary postgres-replica redis redis-init minio minio-init rabbitmq cloudflared prometheus postgres-exporter
    ocr=$(python3 -I -c 'import json; print(json.load(open("/run/varavu/live.json"))["services"]["ocr-service"]["image"])')
    exec docker run --rm --network none --gpus all --entrypoint nvidia-smi "$ocr" -L ;;
  monitor) exec "${dc[@]}" up -d --no-deps laptop-metrics ;;
  down) exec "${dc[@]}" down --timeout 120 ;;
  up|bind|backup) ;;
  *) fail "Usage: $0 status|compose|stop|offline|k3s|backup" ;;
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
storage=$(python3 -IB scripts/runtime_spec.py storage)
declare -A seen=() expected=()
while read -r name; do expected[$name]=1; done <<< "$storage"
while read -r name path; do
  [[ $name =~ ^[a-z-]+$ && ${expected[$name]+present} && -d $root/$name ]] || fail "Invalid volume"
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
[[ ${#seen[@]} == ${#expected[@]} ]] || fail "Incomplete migration manifest"
case $1 in
  backup)
    umask 077
    : "${BACKUP_DIR:?Set an independent backup directory}"
    archive=$(mktemp "$BACKUP_DIR/varavu-XXXXXXXX.tar")
    tar --acls --xattrs --selinux --numeric-owner -cf "$archive" -C "$root" .
    tar --compare -f "$archive" -C "$root"
    echo "$archive" ;;
  up)
    [[ -s $root/postgres-primary/pgdata/PG_VERSION ]] || fail "Missing postgres-primary"
    [[ -d $root/rabbitmq/mnesia/rabbit@rabbitmq-0 ]] || fail "RabbitMQ identity mismatch"
    for file in /run/varavu/postgres-tls/{tls.crt,tls.key,ca.crt} /run/varavu/metrics/{prometheus.yml,token,postgres-password}; do
      [[ -s $file && -f $file ]] || fail "Missing $file"
    done
    "${dc[@]}" up -d --no-build --wait --wait-timeout 240 postgres-primary
    # auth-service connects as least-privilege pfa_auth (USAGE only on schema auth),
    # so ensure 030_refresh_sessions exists and is granted before starting apps.
    "${dc[@]}" exec -T postgres-primary sh -ec 'psql -X -v ON_ERROR_STOP=1 -U pfa_admin -d "$POSTGRES_DB"' <<'SQL'
CREATE TABLE IF NOT EXISTS auth.refresh_sessions (
    sid uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    token_hash bytea NOT NULL UNIQUE,
    previous_hash bytea,
    rotation_nonce uuid,
    grace_until timestamptz,
    expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS refresh_sessions_owner ON auth.refresh_sessions(user_id);
CREATE INDEX IF NOT EXISTS refresh_sessions_expiry ON auth.refresh_sessions(expires_at);
CREATE INDEX IF NOT EXISTS refresh_sessions_previous ON auth.refresh_sessions(previous_hash);
DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pfa_auth') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON auth.refresh_sessions TO pfa_auth;
    END IF;
END
$$;
SQL
    resync_replica() {
      local auto_file="$root/postgres-replica/pgdata/postgresql.auto.conf"
      local conninfo=""
      if [[ -s $auto_file ]]; then
        conninfo=$(python3 -I - "$auto_file" <<'PY'
import re, sys
text = open(sys.argv[1]).read()
m = re.search(r"primary_conninfo\s*=\s*'((?:''|[^'])*)'", text)
if m:
    print(m.group(1).replace("''", "'"))
PY
)
      fi
      if [[ -z $conninfo ]]; then
        local pw
        pw=$(python3 -I -c 'import secrets; print(secrets.token_hex(32))')
        "${dc[@]}" exec -T postgres-primary psql -X -v ON_ERROR_STOP=1 -U pfa_admin -d postgres \
          -c "ALTER ROLE pfa_replicator WITH PASSWORD '${pw}';" >/dev/null
        conninfo="host=postgres-primary port=5432 user=pfa_replicator password=${pw} sslmode=verify-full sslrootcert=/etc/postgres-tls/ca.crt application_name=pfa-replica"
      fi
      local stage
      stage=$(mktemp -d "$root/postgres-replica/.resync.XXXXXXXX")
      if ! "${dc[@]}" exec -T -e "REPLICA_CONNINFO=$conninfo" postgres-primary \
          sh -ec 'pg_basebackup -d "$REPLICA_CONNINFO" -Ft -X fetch -D -' \
          | tar -xf - -C "$stage"; then
        rm -rf -- "$stage"
        fail "pg_basebackup failed while resyncing postgres-replica"
      fi
      [[ -s $stage/PG_VERSION ]] || { rm -rf -- "$stage"; fail "Incomplete pg_basebackup"; }
      python3 -I - "$stage/postgresql.auto.conf" "$conninfo" <<'PY'
import pathlib, sys
p, conn = pathlib.Path(sys.argv[1]), sys.argv[2].replace("'", "''")
p.write_text(f"primary_conninfo = '{conn}'\n")
PY
      touch "$stage/standby.signal"
      chown -R 999:999 "$stage"
      chmod 700 "$stage"
      chmod 600 "$stage/postgresql.auto.conf"
      if command -v chcon >/dev/null && command -v selinuxenabled >/dev/null && selinuxenabled; then
        chcon -R --reference="$root/postgres-primary/pgdata" "$stage"
      fi
      mkdir -p "$root/postgres-replica/pgdata"
      find "$root/postgres-replica/pgdata" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
      mv "$stage"/* "$stage"/.[!.]* "$root/postgres-replica/pgdata/" 2>/dev/null || true
      rmdir "$stage"
      chown 999:999 "$root/postgres-replica/pgdata"
      chmod 700 "$root/postgres-replica/pgdata"
    }
    if [[ ! -s $root/postgres-replica/pgdata/PG_VERSION || ! -f $root/postgres-replica/pgdata/standby.signal ]]; then
      echo "PostgreSQL replica data missing; seeding standby from primary..." >&2
      resync_replica
    fi
    "${dc[@]}" up -d --no-build --wait --wait-timeout 240 auth-service command-service query-service ocr-service edge-router prometheus laptop-metrics
    checks=$(python3 -IB scripts/runtime_spec.py checks)
    while read -r endpoint; do
      curl -fsS --max-time 5 --retry 12 --retry-all-errors --retry-delay 2 "http://127.0.0.1:$endpoint" >/dev/null
    done <<< "$checks"
    streaming() {
      "${dc[@]}" exec -T postgres-primary psql -U pfa_admin -d postgres -Atqc \
        "SELECT count(*) FROM pg_stat_replication WHERE state='streaming'" | grep -qx 1
    }
    resynced=false
    for attempt in {1..15}; do
      if streaming; then break; fi
      if [[ $attempt -eq 15 ]]; then
        echo "PostgreSQL replica not streaming; resyncing standby from primary..." >&2
        "${dc[@]}" logs --tail 20 postgres-replica >&2 || true
        "${dc[@]}" stop postgres-replica
        resync_replica
        "${dc[@]}" start postgres-replica
        resynced=true
      fi
      sleep 2
    done
    if [[ $resynced == true ]]; then
      for attempt in {1..30}; do
        if streaming; then break; fi
        if [[ $attempt -eq 30 ]]; then
          "${dc[@]}" logs --tail 25 postgres-replica >&2 || true
          fail "PostgreSQL replica is not streaming after resync"
        fi
        sleep 2
      done
    fi
    "${dc[@]}" up -d --no-build --no-deps cloudflared ;;
esac
