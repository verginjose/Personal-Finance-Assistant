#!/usr/bin/env bash
# Keep Portainer local until the Cloudflare Access and admin checks pass.
set -euo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin
unset DOCKER_CONTEXT DOCKER_HOST COMPOSE_FILE COMPOSE_PROJECT_NAME
root=/opt/varavu-portainer
host=portainer.verginjose.cloud
network=varavu-portainer-mgmt
drop=/etc/systemd/system/varavu.service.d/portainer.conf
dc=(docker compose --project-name varavu-portainer --env-file /dev/null -f "$root/compose.portainer.yml")
fail() { echo "$*" >&2; exit 1; }
access_ready() {
  python3 -I - "$host" <<'PY'
import http.client
import sys
from urllib.parse import urlsplit

host = sys.argv[1]
for path in ('/', '/api/status'):
    conn = http.client.HTTPSConnection(host, timeout=10)
    conn.request('GET', path)
    resp = conn.getresponse()
    loc = urlsplit(resp.getheader('Location', ''))
    if not (resp.status in (302,303,307) and loc.scheme == 'https'
            and loc.hostname == 'josev.cloudflareaccess.com'
            and loc.path == '/cdn-cgi/access/login/' + host):
        raise SystemExit('Expected a Cloudflare Access login redirect for ' + path)
    conn.close()
PY
}
local_ready() {
  curl --noproxy '*' -kfsS --max-time 3 https://127.0.0.1:9443/api/status >/dev/null
}
admin_ready() {
  [[ $(curl --noproxy '*' -ksS --max-time 3 -o /dev/null -w '%{http_code}' https://127.0.0.1:9443/api/users/admin/check) == 204 ]]
}
linked() {
  [[ $(docker inspect -f '{{if index .NetworkSettings.Networks "varavu-portainer-mgmt"}}yes{{end}}' cloudflared) == yes ]]
}
connect() {
  [[ $(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' cloudflared) == varavu ]] || fail 'Expected the Varavu tunnel connector'
  [[ $(docker network inspect -f '{{index .Labels "com.docker.compose.project"}}' "$network") == varavu-portainer ]] || fail 'Unexpected network owner'
  [[ $(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' varavu-portainer) == varavu-portainer ]] || fail 'Unexpected Portainer container'
  local_ready && admin_ready || fail 'Initialize the admin at https://127.0.0.1:9443 first'
  access_ready || fail 'Configure the protected Cloudflare hostname first'
  if ! linked; then docker network connect "$network" cloudflared; fi
  echo "Connected the existing tunnel to https://$host"
}
[[ $EUID == 0 ]] || fail 'Use sudo ./scripts/portainer.sh install|connect|status|disconnect|stop'
case ${1:-} in
  install)
    cd "$(dirname "$0")/.."
    [[ -S /var/run/docker.sock ]] || fail 'Docker socket unavailable'
    [[ ! -L $root ]] || fail 'Unexpected installation path'
    install -d -m 0755 "$root"
    install -m 0644 compose.portainer.yml "$root/"
    install -m 0755 scripts/portainer.sh "$root/"
    "${dc[@]}" config -q
    "${dc[@]}" up -d
    for i in {1..30}; do
      if local_ready 2>/dev/null; then
        echo 'Open https://127.0.0.1:9443 and initialize the administrator now.'
        exit 0
      fi
      sleep 1
    done
    fail 'Check sudo docker logs --tail 30 varavu-portainer' ;;
  connect)
    connect
    install -d -m 0755 "$(dirname "$drop")"
    # A missing management UI must never prevent the finance app starting.
    printf '[Service]\nExecStartPost=-%s/portainer.sh reconnect\n' "$root" > "$drop"
    systemctl daemon-reload ;;
  reconnect)
    for i in {1..10}; do
      if local_ready 2>/dev/null; then break; fi
      sleep 1
    done
    connect ;;
  status)
    "${dc[@]}" ps
    if linked; then echo 'Tunnel network connected'; access_ready; else echo 'Tunnel disconnected'; fi ;;
  disconnect|stop)
    if [[ -f $drop ]]; then rm -- "$drop"; systemctl daemon-reload; fi
    if docker inspect cloudflared >/dev/null 2>&1 && linked; then docker network disconnect "$network" cloudflared; fi
    if [[ $1 == stop ]]; then "${dc[@]}" stop; fi ;;
  restart) "${dc[@]}" restart portainer ;;
  *) fail 'Usage: sudo ./scripts/portainer.sh install|connect|status|disconnect|restart|stop' ;;
esac
