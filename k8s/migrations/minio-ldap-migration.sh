#!/usr/bin/env bash
# Explicit, one-time maintenance. See minio-ldap-migration.md.
set -euo pipefail
umask 077

if [[ $# != 1 || ${1:-} != --confirm-ldap-unused ]]; then
  echo "Usage: bash $0 --confirm-ldap-unused" >&2
  echo "Confirm LDAP is unused and take a storage backup first." >&2
  exit 2
fi

command -v mc >/dev/null
# Restrict this procedure to the documented local port-forward alias.
if ! mc alias list pfa-minio --json | python3 -c '
import json, sys
data = json.load(sys.stdin)
if data.get("URL", data.get("url")) != "http://127.0.0.1:19000":
    sys.exit(1)
'; then
  echo "Expected pfa-minio alias pointing to http://127.0.0.1:19000" >&2
  exit 1
fi

mc admin info pfa-minio
mc ls pfa-minio
backup_dir="$(mktemp -d "${TMPDIR:-/tmp}/pfa-minio-config.XXXXXXXX")"
backup="$backup_dir/config.txt"
if ! mc admin config export pfa-minio > "$backup" || [[ ! -s "$backup" ]]; then
  echo "Configuration export failed; no reset attempted." >&2
  exit 1
fi
echo "Private configuration backup: $backup (move to secure storage)"
if ! grep -E '^identity_ldap(:_)?[[:space:]]' "$backup" | grep -q 'sts_trusted_proxies='; then
  echo "Expected incompatible LDAP key not found in export; no reset attempted."
  exit 0
fi
read -r -p "Reset unused LDAP subsystem on pfa-minio? Type RESET: " answer
[[ "$answer" == RESET ]] || { echo "Cancelled."; exit 1; }
mc admin config reset pfa-minio identity_ldap:_
mc admin info pfa-minio
mc ls pfa-minio
echo "Reset completed. Follow the runbook for restart and post-restart validation."
