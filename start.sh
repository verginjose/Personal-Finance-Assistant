#!/usr/bin/env bash
# Run the local Finance deployment's start command.
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Existing local shortcuts may still pass the project name.
if [[ "${1:-}" == finance ]]; then
  shift
fi

if [[ -f /etc/systemd/system/varavu.service && $# == 0 ]]; then
  exec sudo /opt/varavu-compose/scripts/runtime.sh compose
fi

exec "${ROOT_DIR}/k8s/start.sh" "$@"
