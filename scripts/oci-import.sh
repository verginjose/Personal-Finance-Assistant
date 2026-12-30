#!/usr/bin/env bash
# Import an OCI PostgreSQL + MinIO export stream into offline Fedora storage.
# Run as root with the tar.gz archive on stdin. Never print credentials.
set -euo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
unset DOCKER_HOST DOCKER_CONTEXT
if [[ $EUID != 0 || -t 0 ]]; then echo "Requires root and a piped tar.gz archive on stdin" >&2; exit 1; fi
exec 8>/run/varavu-switch.lock
flock -n 8
exec 9>/run/varavu-migration.lock
flock -n 9
for unit in varavu k3s; do
  [[ $(systemctl show -p ActiveState --value "$unit") == inactive ]] || { echo "Stop $unit first" >&2; exit 1; }
done
[[ -z $(docker ps -q --filter label=com.docker.compose.project=varavu) ]] || { echo "Compose containers still running" >&2; exit 1; }
if pgrep -f '^/[^ ]*containerd-shim.*-namespace k8s.io' >/dev/null; then
  echo "Kubernetes containers still running" >&2
  exit 1
fi
dst=/srv/varavu
[[ ! -e $dst/postgres-primary/pgdata/postmaster.pid && -d $dst/minio/.minio.sys ]] || { echo "Unexpected Fedora storage state" >&2; exit 1; }
[[ $(cat "$dst/postgres-primary/pgdata/PG_VERSION") == 15 ]] || { echo "Expected PostgreSQL 15" >&2; exit 1; }

tmp=$(mktemp -d /var/tmp/varavu-oci-import.XXXXXXXX)
creds=$(mktemp -d /run/varavu-oci-import.XXXXXXXX)
container=
minio_stage=
cleanup() {
  if [[ -n $container ]]; then
    docker stop -t 30 "$container" >/dev/null 2>&1 || true
    docker rm -f "$container" >/dev/null 2>&1 || true
  fi
  rm -rf -- "$tmp" "$creds"
  if [[ -n $minio_stage ]]; then rm -rf -- "$minio_stage"; fi
}
trap cleanup EXIT

cat >"$tmp/incoming.tar.gz"
test -s "$tmp/incoming.tar.gz"
mkdir -p "$tmp/imported"
tar xzf "$tmp/incoming.tar.gz" --no-same-owner -C "$tmp/imported"
(
  cd "$tmp/imported"
  sha256sum -c database.sha256 >/dev/null
  sha256sum --quiet -c minio.sha256
  test -s users.count
  test -d minio/.minio.sys
)

systemd-creds decrypt --name=compose.env /etc/varavu/compose.env.cred - | python3 -I -c '
import json,sys,pathlib
values=dict(line.rstrip().split("=",1) for line in sys.stdin if "=" in line)
d=pathlib.Path(sys.argv[1])
for k in ["DB_USER","DB_NAME"]:
 (d/k).write_text(json.loads(values[k]).replace("$$","$"))
' "$creds"
user=$(cat "$creds/DB_USER")
db=$(cat "$creds/DB_NAME")
[[ $db =~ ^[A-Za-z0-9_]+$ && $user =~ ^[A-Za-z0-9_]+$ ]] || { echo "Unexpected DB identifiers" >&2; exit 1; }
expected_users=$(tr -d '[:space:]' <"$tmp/imported/users.count")
expected_sessions=$(tr -d '[:space:]' <"$tmp/imported/sessions.count")
[[ $expected_users =~ ^[0-9]+$ ]] || { echo "Invalid users.count" >&2; exit 1; }

image=ghcr.io/verginjose/pfa-postgres@sha256:819563eddf8f7bb6bc2f2436be6a5628db113b54222f09373e7390e46794f460
printf 'local all all trust\n' >"$creds/oci-import.conf"
systemd-creds decrypt --name=pg-security.passwd /etc/varavu/pg-security.passwd.cred - >"$creds/passwd"
chmod 644 "$creds/oci-import.conf" "$creds/passwd"
pg_owner=$(stat -c %u:%g "$dst/postgres-primary/pgdata")

# Safety backup of Fedora's current database before swapping.
mkdir -m 700 -p /srv/varavu-backups
stamp=$(date -u +%Y%m%dT%H%M%SZ)
backup="/srv/varavu-backups/pre-oci-import-$stamp.dump"

container=$(docker run -d --network none --user "$pg_owner" \
  -v "$dst/postgres-primary/pgdata:/var/lib/postgresql/data:z" \
  -v "$creds/oci-import.conf:/tmp/oci-import.conf:ro,Z" \
  -v "$creds/passwd:/etc/passwd:ro,Z" \
  --entrypoint postgres "$image" \
  -D /var/lib/postgresql/data -c listen_addresses= -c ssl=off \
  -c wal_keep_size=2GB -c hba_file=/tmp/oci-import.conf -c unix_socket_directories=/tmp)
for i in {1..60}; do
  if [[ $(docker inspect -f '{{.State.Running}}' "$container" 2>/dev/null || echo false) != true ]]; then
    docker logs "$container" >&2 || true
    echo "PostgreSQL exited unexpectedly" >&2
    exit 1
  fi
  docker exec "$container" pg_isready -h /tmp -U "$user" -d "$db" -q && break
  [[ $i -lt 60 ]] || { docker logs "$container" >&2 || true; echo "PostgreSQL did not become ready" >&2; exit 1; }
  sleep 1
done

docker exec "$container" pg_dump -h /tmp -U "$user" -d "$db" -Fc --no-acl >"$backup"
chmod 600 "$backup"

incoming_db="${db}_oci_in"
prev_db="${db}_oci_prev"
docker exec "$container" psql -X -h /tmp -U "$user" -d postgres -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE IF EXISTS \"$incoming_db\";" \
  -c "CREATE DATABASE \"$incoming_db\" TEMPLATE template0;"
docker exec -i "$container" pg_restore -h /tmp -U "$user" -d "$incoming_db" \
  --single-transaction --exit-on-error --no-owner --no-privileges <"$tmp/imported/database.dump"

actual_users=$(docker exec "$container" psql -X -At -h /tmp -U "$user" -d "$incoming_db" -v ON_ERROR_STOP=1 \
  -c 'SELECT count(*) FROM auth.users')
actual_sessions=$(docker exec "$container" psql -X -At -h /tmp -U "$user" -d "$incoming_db" -v ON_ERROR_STOP=1 \
  -c 'SELECT count(*) FROM auth.refresh_sessions')
[[ $actual_users == "$expected_users" ]] || { echo "User count mismatch: $actual_users != $expected_users" >&2; exit 1; }
[[ $actual_sessions == "$expected_sessions" ]] || { echo "Session count mismatch: $actual_sessions != $expected_sessions" >&2; exit 1; }

# Re-apply Fedora's scoped role privileges (matching scripts/configure-postgres-roles.py).
docker exec -i "$container" psql -X -h /tmp -U "$user" -d "$incoming_db" -v ON_ERROR_STOP=1 <<SQL
BEGIN;
DO \$\$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pfa_auth') THEN
    REVOKE ALL ON DATABASE "$incoming_db" FROM PUBLIC;
    GRANT CONNECT ON DATABASE "$incoming_db" TO pfa_auth, pfa_command, pfa_query, pfa_grafana;
    REVOKE ALL ON SCHEMA public FROM PUBLIC;
    GRANT USAGE ON SCHEMA public TO pfa_auth, pfa_command, pfa_query, pfa_grafana;
    REVOKE ALL ON SCHEMA auth, finance, groups, activity FROM PUBLIC;
    GRANT USAGE ON SCHEMA auth TO pfa_auth, pfa_command, pfa_query, pfa_grafana;
    GRANT SELECT, INSERT, UPDATE ON auth.users TO pfa_auth;
    GRANT SELECT, INSERT, UPDATE, DELETE ON auth.refresh_sessions TO pfa_auth;
    GRANT SELECT(id, email, username, role, enabled, account_non_locked, profile_picture, default_currency) ON auth.users TO pfa_command, pfa_query;
    GRANT USAGE ON SCHEMA finance, groups, activity TO pfa_command, pfa_query, pfa_grafana;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA finance, groups, activity TO pfa_command;
    GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA finance, groups, activity TO pfa_command;
    GRANT SELECT ON ALL TABLES IN SCHEMA finance, groups, activity TO pfa_query;
    ALTER DEFAULT PRIVILEGES IN SCHEMA finance, groups, activity GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO pfa_command;
    ALTER DEFAULT PRIVILEGES IN SCHEMA finance, groups, activity GRANT USAGE, SELECT ON SEQUENCES TO pfa_command;
    ALTER DEFAULT PRIVILEGES IN SCHEMA finance, groups, activity GRANT SELECT ON TABLES TO pfa_query;
    REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA auth, finance, groups, activity FROM pfa_grafana;
    GRANT SELECT ON ALL TABLES IN SCHEMA auth, finance, groups, activity TO pfa_grafana;
    REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA auth, finance, groups, activity FROM pfa_grafana;
    ALTER DEFAULT PRIVILEGES IN SCHEMA auth, finance, groups, activity REVOKE ALL ON TABLES FROM pfa_grafana;
    ALTER DEFAULT PRIVILEGES IN SCHEMA auth, finance, groups, activity GRANT SELECT ON TABLES TO pfa_grafana;
    ALTER DEFAULT PRIVILEGES IN SCHEMA auth, finance, groups, activity REVOKE ALL ON SEQUENCES FROM pfa_grafana;
  END IF;
END
\$\$;
COMMIT;
SQL

docker exec "$container" psql -X -h /tmp -U "$user" -d postgres -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE IF EXISTS \"$prev_db\";" \
  -c "ALTER DATABASE \"$db\" RENAME TO \"$prev_db\";" \
  -c "ALTER DATABASE \"$incoming_db\" RENAME TO \"$db\";" \
  -c "DROP DATABASE IF EXISTS \"$prev_db\";"

docker stop -t 30 "$container" >/dev/null
docker rm -f "$container" >/dev/null
container=

# Atomically swap MinIO uploads, preserving existing ownership.
# Unmount any stale K3s PVC bind mount pointing at the old minio inode first.
minio_pvc=$(awk '$1 == "minio" {print $2}' "$dst/storage.map")
if [[ -n $minio_pvc ]] && mountpoint -q "$minio_pvc"; then
  umount "$minio_pvc"
fi
minio_owner=$(stat -c %u:%g "$dst/minio")
minio_stage=$(mktemp -d "$dst/.minio-import.XXXXXXXX")
cp -a "$tmp/imported/minio/." "$minio_stage/"
chown -R "$minio_owner" "$minio_stage"
python3 -I -c '
import ctypes, os, sys
rename = ctypes.CDLL(None, use_errno=True).renameat2
if rename(-100, os.fsencode(sys.argv[1]), -100, os.fsencode(sys.argv[2]), 2):
    raise OSError(ctypes.get_errno(), "MinIO exchange failed")
' "$minio_stage" "$dst/minio"
rm -rf -- "$minio_stage"
minio_stage=
echo "Imported OCI database ($actual_users users) and MinIO into Fedora. Pre-import backup: $backup"
