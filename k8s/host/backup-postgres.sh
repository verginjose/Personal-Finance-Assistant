#!/usr/bin/env bash
# Run as the Fedora user with kubectl access. Keep completed dumps private.
set -euo pipefail
umask 077
mode=${1:-}
case "$mode" in
    --if-overdue|--before-stop|--compose|--k3s) directory="$HOME/pfa-backups" ;;
    *) directory=${1:-"$HOME/pfa-backups"} ;;
esac
mkdir -p -- "$directory"
# Serialize scheduled, startup and shutdown runs. Only published files count.
exec 9>"$directory/.backup.lock"
flock -w 1800 9
if [[ $mode == --before-stop ]]; then
    # A second stop after Finance has already been removed is a no-op.
    primary=$(kubectl --request-timeout=30s -n pfa get statefulset postgres-primary --ignore-not-found -o name)
    if [[ -z $primary ]]; then
        echo "PostgreSQL is already stopped. Skipping backup."
        exit 0
    fi
elif [[ $mode == --if-overdue ]]; then
    # Compare against the latest scheduled wall-clock boundary, including
    # missed slots while the laptop was off.
    now=$(date +%s)
    hour=$(date -d "@$now" +%H)
    boundary=$(date -d "$(date -d "@$now" +%F) $((10#$hour / 12 * 12)):00" +%s)
    export LC_ALL=C
    shopt -s nullglob
    dumps=("$directory"/pfa-*.sql)
    if (( ${#dumps[@]} )); then
        last=$(stat -c %Y "${dumps[-1]}")
        if (( last >= boundary && last <= now )) &&
            tail -n 12 "${dumps[-1]}" | grep -q '^-- PostgreSQL database dump complete'; then
            echo "PostgreSQL backup is current."
            exit 0
        fi
    fi
fi
temporary=$(mktemp "$directory/.postgres-XXXXXXXX")
trap 'rm -f -- "$temporary"' EXIT
if [[ $mode == --compose ]]; then
    [[ $(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' postgres-primary) == varavu ]]
    client=(docker exec postgres-primary)
else
    client=(kubectl -n pfa exec postgres-primary-0 -c postgres --)
fi
"${client[@]}" sh -ec \
    'pg_dump --no-password -U "$POSTGRES_USER" "$POSTGRES_DB"' > "$temporary"
tail -n 12 "$temporary" | grep -q '^-- PostgreSQL database dump complete'
destination="$directory/pfa-$(date -u +%Y%m%dT%H%M%SZ)-${temporary##*.postgres-}.sql"
mv -- "$temporary" "$destination"
echo "Dump completed at $destination"
if [[ ! -d /var/lib/varavu-backup ]]; then
    echo "Backup saved. Laptop metrics helper is not installed." >&2
    exit 0
fi
marker=$(mktemp /var/lib/varavu-backup/.success-XXXXXXXX)
trap 'rm -f -- "$marker"' EXIT
date +%s > "$marker"
chmod 0644 "$marker"
mv -f -- "$marker" /var/lib/varavu-backup/last-success
