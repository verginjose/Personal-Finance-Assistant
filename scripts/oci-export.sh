#!/usr/bin/env bash
# Stream an offline export to SSH. Never write credentials to the terminal.
set -euo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
unset DOCKER_HOST DOCKER_CONTEXT
if [[ $EUID != 0 || -t 1 ]]; then echo "Requires root and a private output pipe" >&2; exit 1; fi
exec 8>/run/varavu-switch.lock
flock -n 8
exec 9>/run/varavu-migration.lock
flock -n 9
for unit in varavu k3s; do
  [[ $(systemctl show -p ActiveState --value "$unit") == inactive ]] || exit 1
done
[[ -z $(docker ps -q --filter label=com.docker.compose.project=varavu) ]]
src=/srv/varavu
[[ ! -e $src/postgres-primary/pgdata/postmaster.pid && -d $src/minio/.minio.sys ]]
[[ $(cat "$src/postgres-primary/pgdata/PG_VERSION") == 15 ]]
tmp=$(mktemp -d /var/tmp/varavu-oci.XXXXXXXX)
creds=$(mktemp -d /run/varavu-oci.XXXXXXXX)
container=
cleanup() {
  if [[ -n $container ]]; then docker stop -t 30 "$container" >&2 || true; fi
  rm -rf -- "$tmp" "$creds"
}
trap cleanup EXIT
cd "$tmp"
systemd-creds decrypt --name=compose.env /etc/varavu/compose.env.cred - | python3 -I -c '
import json,sys,pathlib
values=dict(line.rstrip().split("=",1) for line in sys.stdin if "=" in line)
d=pathlib.Path(sys.argv[1])
for k in ["DB_USER","DB_NAME"]:
 (d/k).write_text(json.loads(values[k]).replace("$$","$"))
' "$creds"
user=$(cat "$creds/DB_USER")
db=$(cat "$creds/DB_NAME")
image=ghcr.io/verginjose/pfa-postgres@sha256:819563eddf8f7bb6bc2f2436be6a5628db113b54222f09373e7390e46794f460
cp -a --reflink=auto "$src/postgres-primary/pgdata" pgdata
# Use an isolated disposable clone with no network and no host socket.
printf 'local all all trust\n' >pgdata/oci-local.conf
chown -R 70:70 pgdata
container=$(docker run -d --rm --network none --user 70:70 -v "$tmp/pgdata:/var/lib/postgresql/data:Z" --entrypoint postgres "$image" -D /var/lib/postgresql/data -c listen_addresses= -c ssl=off -c hba_file=/var/lib/postgresql/data/oci-local.conf -c unix_socket_directories=/tmp)
for i in {1..60}; do
  docker exec "$container" pg_isready -h /tmp -U "$user" -d "$db" -q && break
  sleep 1
done
docker exec "$container" pg_dump -h /tmp -U "$user" -d "$db" -Fc --no-acl > database.dump
docker exec "$container" psql -X -At -v ON_ERROR_STOP=1 -h /tmp -U "$user" -d "$db" -c 'select count(*) from auth.users' >users.count
docker exec "$container" psql -X -At -v ON_ERROR_STOP=1 -h /tmp -U "$user" -d "$db" -c 'select count(*) from auth.refresh_sessions' >sessions.count
docker stop -t 30 "$container" >&2
container=
(cd "$src"; find minio -type f -print0 | sort -z | xargs -0 -r sha256sum) >minio.sha256
sha256sum database.dump >database.sha256
tar czf - database.dump database.sha256 users.count sessions.count minio.sha256 -C "$src" minio
