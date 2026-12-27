#!/usr/bin/env bash
# Run as the regular Fedora user. Only the host upgrade needs root.
set -euo pipefail
cd "$(dirname "$0")/.."
if (( EUID == 0 )); then echo 'Run without sudo. The host step will request it.' >&2; exit 1; fi
sudo ./scripts/upgrade-monitoring.sh
exec python3 -B observability/grafana/cloud/runtime_rules.py --apply
