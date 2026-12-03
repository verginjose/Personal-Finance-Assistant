#!/usr/bin/env bash
set -euo pipefail

image="${1:?usage: smoke.sh IMAGE}"
network="pfa-postgres-smoke-${RANDOM}"
primary="${network}-primary"
replica="${network}-replica"
volume="${network}-data"
cleanup() {
  docker rm -f "$replica" "$primary" >/dev/null 2>&1 || true
  docker volume rm "$volume" >/dev/null 2>&1 || true
  docker network rm "$network" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker network create "$network" >/dev/null
docker volume create "$volume" >/dev/null
docker run -d --name "$primary" --hostname primary --network "$network" \
  -e POSTGRES_USER=pfa_admin -e POSTGRES_PASSWORD=smoke-only \
  -e POSTGRES_DB=pfa -e POSTGRES_HOST_AUTH_METHOD=trust \
  "$image" postgres -c wal_level=replica -c max_wal_senders=5 >/dev/null

ready=false
for _ in $(seq 1 90); do
  if docker exec "$primary" psql -U pfa_admin -d pfa -Atc 'select 1' >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
done
test "$ready" = true

docker exec "$primary" psql -U pfa_admin -d pfa -v ON_ERROR_STOP=1 \
  -c 'CREATE ROLE replicator WITH REPLICATION LOGIN' \
  -c 'CREATE TABLE smoke_replication(value integer)' \
  -c 'INSERT INTO smoke_replication VALUES (42)' >/dev/null
docker exec "$primary" bash -ec \
  'echo "host replication replicator 0.0.0.0/0 trust" >> "$PGDATA/pg_hba.conf"; psql -U pfa_admin -d pfa -c "select pg_reload_conf()" >/dev/null'
docker run --rm --network "$network" -v "$volume":/var/lib/postgresql/data \
  --entrypoint bash "$image" -euc \
  'mkdir -p "$PGDATA"; chown -R postgres:postgres "$PGDATA"; gosu postgres pg_basebackup -h primary -U replicator -D "$PGDATA" -Fp -Xs -P -R'
docker run -d --name "$replica" --hostname replica --network "$network" \
  -v "$volume":/var/lib/postgresql/data \
  -e POSTGRES_USER=pfa_admin -e POSTGRES_PASSWORD=smoke-only -e POSTGRES_DB=pfa \
  "$image" postgres -c hot_standby=on >/dev/null

state=""
for _ in $(seq 1 90); do
  state="$(docker exec "$replica" psql -U pfa_admin -d pfa -Atc 'select pg_is_in_recovery()' 2>/dev/null || true)"
  [[ "$state" == t ]] && break
  sleep 1
done
value="$(docker exec "$replica" psql -U pfa_admin -d pfa -Atc 'select value from smoke_replication')"
test "$state" = t
test "$value" = 42
printf 'replica_in_recovery=%s replicated_row=%s\n' "$state" "$value"
