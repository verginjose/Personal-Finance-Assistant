#!/usr/bin/env bash
set -euo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
[[ $EUID == 0 && ! -t 1 ]] || exit 1
creds=$(mktemp -d /run/varavu-integrations.XXXXXXXX)
trap 'rm -rf -- "$creds"' EXIT
cd "$creds"
systemd-creds decrypt --name=compose.env /etc/varavu/compose.env.cred - | python3 -I -c '
import json,sys
values=dict(line.rstrip().split("=",1) for line in sys.stdin if "=" in line)
for k in ["CLOUDFLARE_TUNNEL_TOKEN","BREVO_API_KEY","BREVO_SENDER_EMAIL"]:
 assert json.loads(values[k])
 print(k+"="+values[k])
' >public.env
for label in metrics.token metrics.prometheus.yml compose-loki; do
  if [[ -s /etc/varavu/$label.cred ]]; then
    systemd-creds decrypt --name="$label" "/etc/varavu/$label.cred" "$label"
  fi
done
tar czf - .
