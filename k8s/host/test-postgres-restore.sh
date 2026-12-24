#!/usr/bin/env bash
# Stream only the dump into an isolated, disposable PostgreSQL cluster.
set -euo pipefail
umask 077
export LC_ALL=C
shopt -s nullglob
dumps=("$HOME"/pfa-backups/pfa-*.sql)
(( ${#dumps[@]} )) || { echo 'No completed dumps found' >&2; exit 1; }
dump=${dumps[-1]}
echo "Checking restore of $(basename "$dump")"
tail -n 12 "$dump" | grep -q '^-- PostgreSQL database dump complete' || {
    echo "Incomplete PostgreSQL dump" >&2
    exit 1
}
# Same upstream digest as k8s/ci/postgres-image/Dockerfile.
image=docker.io/library/postgres:15.20-alpine3.24@sha256:71280c83ff4f237f613c69f706729310e1ab65f70f6c06824bc53ba6b7480875
checksum=$(sha256sum < "$dump")
podman run --rm -i -e "DUMP_SHA=${checksum%% *}" --network none --user postgres --cap-drop=all \
    --security-opt=no-new-privileges --read-only --image-volume=ignore \
    --tmpfs /tmp:rw,nosuid,nodev,size=1g,mode=1777 \
    --entrypoint sh "$image" -ec '
        export PGDATA=/tmp/pgdata PGHOST=/tmp PGUSER=pfa_admin PGDATABASE=postgres
        cat > /tmp/restore.sql
        echo "$DUMP_SHA  /tmp/restore.sql" | sha256sum -c - >/dev/null
        initdb --locale=C --encoding=UTF8 -U "$PGUSER" -A trust --no-sync >/dev/null
        pg_ctl -o "-F -k /tmp -c listen_addresses= -c log_min_error_statement=panic" -l /tmp/postgres.log -w start
        # pg_dump does not include cluster-wide roles referenced by grants.
        psql -X -v ON_ERROR_STOP=1 -qc "CREATE ROLE pfa_auth; CREATE ROLE pfa_query; CREATE ROLE pfa_command; CREATE ROLE pfa_grafana;"
        psql -X -q -v ON_ERROR_STOP=1 -f /tmp/restore.sql >/dev/null 2>/tmp/restore-errors || {
            echo "Restore failed. SQL error details suppressed to keep data out of the journal." >&2
            exit 1
        }
        psql -X -v ON_ERROR_STOP=1 -qc "SELECT count(*) FROM auth.users; SELECT count(*) FROM finance.transaction_entries; SELECT count(*) FROM groups.group_members;" >/dev/null
        pg_ctl -m fast -w stop
    ' < "$dump"
echo "Restore and table checks passed for $(basename "$dump")"
