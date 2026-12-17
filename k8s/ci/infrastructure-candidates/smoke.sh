#!/usr/bin/env bash
set -euo pipefail
case "${1:-}" in
  buildkit|grafana|postgres|rabbitmq|registry-gc|registry-os|runner) exec bash "$(dirname "$0")/smoke-$1.sh" ;;
  *) echo 'Unknown component' >&2; exit 1 ;;
esac
