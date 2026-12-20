#!/usr/bin/env bash
# Run as the Fedora user with kubectl access. Keep completed dumps private.
set -euo pipefail
umask 077
directory=${1:-"$HOME/pfa-backups"}
mkdir -p -- "$directory"
temporary=$(mktemp "$directory/.postgres-XXXXXXXX")
trap 'rm -f -- "$temporary"' EXIT
kubectl -n pfa exec postgres-primary-0 -- sh -ec \
    'pg_dump --no-password -U "$POSTGRES_USER" "$POSTGRES_DB"' > "$temporary"
tail -n 12 "$temporary" | grep -q '^-- PostgreSQL database dump complete'
destination="$directory/pfa-$(date -u +%Y%m%dT%H%M%SZ)-${temporary##*.postgres-}.sql"
mv -- "$temporary" "$destination"
echo "Dump completed at $destination"
marker=$(mktemp /var/lib/varavu-backup/.success-XXXXXXXX)
trap 'rm -f -- "$marker"' EXIT
date +%s > "$marker"
chmod 0644 "$marker"
mv -f -- "$marker" /var/lib/varavu-backup/last-success
