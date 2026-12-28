#!/usr/bin/env bash
# Post-migration setup only. Keep Grafana credentials in the invoking user's session.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
case ${1:-} in
  -h|--help)
    echo 'Run ./scripts/setup.sh as your regular user after the Compose migration.'
    echo 'Use --portainer-policy to install the dedicated Fedora SELinux module.'
    echo 'Use --monitoring-only to leave Portainer untouched.'
    echo 'Use --refresh to recheck previously verified Grafana rules.'
    exit ;;
  ''|--refresh|--monitoring-only|--portainer-policy) ;;
  *) echo 'Usage: ./scripts/setup.sh [--refresh|--monitoring-only|--portainer-policy]' >&2; exit 2 ;;
esac
if (( EUID == 0 )); then echo 'Run ./scripts/setup.sh without sudo. It requests sudo when needed.' >&2; exit 1; fi
systemctl is-active --quiet varavu || { echo 'Start the existing Varavu Compose service first.' >&2; exit 1; }
state=${XDG_STATE_HOME:-$HOME/.local/state}/varavu
mkdir -p "$state"
exec 8>"$state/setup.lock"
flock -n 8 || { echo 'Another setup is running.' >&2; exit 1; }
sudo -v
pending=()
echo '[1/4] Host and container monitoring'
if sudo ./scripts/upgrade-monitoring.sh; then
  echo '[2/4] Grafana Cloud alert rules'
  digest=$(sha256sum observability/grafana/cloud/{runtime_rules,import_cloud}.py | sha256sum | cut -d' ' -f1)
  if [[ ${1:-} != --refresh && -f $state/alerts.verified && $(cat "$state/alerts.verified") == "$digest" ]]; then
    echo 'Already verified. Use --refresh to check again.'
  else
    echo 'Use a Grafana service-account token with folder read, metrics query and alert provisioning access.'
    echo 'Press Enter at the token prompt to defer this step.'
    if python3 -B observability/grafana/cloud/runtime_rules.py --apply; then
      printf '%s\n' "$digest" > "$state/alerts.verified"
    else
      pending+=('Grafana alerts')
    fi
  fi
else
  echo 'Monitoring upgrade failed. Leaving alert rules unchanged.' >&2
  pending+=('monitoring' 'Grafana alerts')
fi

if [[ ${1:-} == --monitoring-only ]]; then
  (( ${#pending[@]} == 0 )) || exit 1
  exit 0
fi
policy=()
if [[ ${1:-} == --portainer-policy ]]; then policy=(--install-policy); fi
echo '[3/4] Portainer CE'
admin_ready() {
  [[ $(curl --noproxy '*' -ksS --max-time 4 -o /dev/null -w '%{http_code}' https://127.0.0.1:9443/api/users/admin/check) == 204 ]]
}
if sudo ./scripts/portainer.sh install "${policy[@]}"; then
  if ! admin_ready; then
    echo 'Open https://127.0.0.1:9443 on this laptop and create the administrator now.'
    read -rp 'Press Enter once initialized, or type skip to finish later. ' answer || answer=skip
  fi
  if [[ ${answer:-} == skip ]] || ! admin_ready; then
    pending+=('Portainer administrator' 'Cloudflare')
  else
    echo '[4/4] Existing Cloudflare Tunnel'
    cat <<'INSTRUCTIONS'
In Cloudflare Zero Trust, protect portainer.verginjose.cloud on all paths
with the restricted operator Access policy used for argocd.verginjose.cloud.
Then add the published route to the existing tunnel using HTTP, portainer:9000.
Enable Protect with Access for the Portainer application. Keep all other routes.
INSTRUCTIONS
    read -rp 'Press Enter when configured, or type skip to leave it local. ' choice || choice=skip
    if [[ $choice != '' ]] || ! sudo ./scripts/portainer.sh connect; then
      pending+=('Cloudflare')
    fi
  fi
else
  pending+=('Portainer' 'Cloudflare')
fi
if (( ${#pending[@]} )); then
  printf 'Pending: %s\n' "${pending[@]}"
  echo 'Rerun ./scripts/setup.sh to resume. Do not rerun the data migration.'
  exit 1
fi
echo 'Monitoring and alerts verified. Sign in through https://portainer.verginjose.cloud to test remote access.'
