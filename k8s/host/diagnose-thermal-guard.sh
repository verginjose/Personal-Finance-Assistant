#!/usr/bin/env bash
set -euo pipefail

unit=varavu-thermal-guard.service
environment=/etc/varavu/thermal-guard.env
credential=/etc/varavu/thermal-redis-password

if (( EUID != 0 )); then
    printf 'Run with sudo: sudo %s\n' "$0" >&2
    exit 1
fi

if ! command -v redis-cli >/dev/null && ! command -v valkey-cli >/dev/null; then
    printf 'Install valkey-cli or redis-cli, then rerun this script.\n' >&2
    exit 1
fi

cli="$(command -v redis-cli || command -v valkey-cli)"
if command -v timeout >/dev/null; then
    cli=(timeout 5 "$cli")
else
    cli=("$cli")
fi
set -a
source "$environment"
set +a
export REDISCLI_AUTH="$(cat -- "$credential")"

redis_host="$PFA_THERMAL_REDIS_HOST"
redis_port="${PFA_THERMAL_REDIS_PORT:-6379}"
printf 'Configured Redis endpoint: %s:%s\n' "$redis_host" "$redis_port"
printf 'Checking TCP reachability...\n'
if command -v nc >/dev/null; then
    if ! timeout 5 nc -zvw3 "$redis_host" "$redis_port"; then
        printf 'Redis TCP endpoint is unreachable from this laptop.\n' >&2
        exit 1
    fi
else
    printf 'nc is unavailable, skipping the separate TCP check.\n'
fi

printf 'Checking Redis thermal-state write...\n'
"${cli[@]}" -e --raw \
    -h "$redis_host" \
    -p "$redis_port" \
    --user pfa-thermal \
    SET pfa:home-safe:thermal hot EX 12

printf '\nRecent thermal guard logs:\n'
journalctl -u "$unit" -n 30 --no-pager
