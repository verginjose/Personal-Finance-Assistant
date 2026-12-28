#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
if (( EUID != 0 )); then exec sudo ./enable-loki.sh "$@"; fi
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin
unset DOCKER_HOST DOCKER_CONTEXT
systemctl is-active --quiet varavu && [[ -s /run/varavu/live.json ]] || { echo 'Start Varavu Compose first.' >&2; exit 1; }
install -m 0644 runtime_spec.py /opt/varavu-compose/scripts/
install -m 0644 compose-loki.py /opt/varavu-compose/scripts/
if [[ ! -s /etc/varavu/compose-loki.cred || ${1:-} == --rotate ]]; then
  python3 -IB /opt/varavu-compose/scripts/compose-loki.py configure
fi
install -m 0644 systemd/varavu-loki.{service,timer} /etc/systemd/system/
systemctl daemon-reload
systemctl start varavu-loki.service
systemctl enable --now varavu-loki.timer
echo 'Loki forwarding enabled. Check the Compose Investigation dashboard.'
