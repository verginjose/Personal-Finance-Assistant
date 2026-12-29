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
import socket
import sys
from urllib.parse import urlsplit

host = sys.argv[1]
for path in ('/', '/api/status'):
    conn = http.client.HTTPSConnection(host, timeout=10)
    try:
        conn.request('GET', path)
        resp = conn.getresponse()
    except socket.gaierror:
        raise SystemExit(f'DNS lookup failed for {host}. Check the published tunnel route and proxied DNS record, then retry sudo ./scripts/portainer.sh connect.') from None
    except (OSError, http.client.HTTPException) as exc:
        raise SystemExit(f'Cannot verify Cloudflare Access for {host}: {exc}') from None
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
[[ $EUID == 0 ]] || fail 'Use sudo ./scripts/portainer.sh install|start|pause|connect|status|disconnect|stop'
case ${1:-} in
  start)
    [[ -f $root/compose.portainer.yml ]] || fail 'Install Portainer first. See scripts/portainer.md'
    "${dc[@]}" up -d --no-recreate portainer
    for i in {1..30}; do
      if local_ready 2>/dev/null; then
        echo 'Shared Docker dashboard: https://127.0.0.1:9443'
        exit 0
      fi
      sleep 1
    done
    fail 'Portainer did not become ready. Check sudo docker logs varavu-portainer' ;;
  pause)
    # Preserve the management network, Access settings and persistent data.
    "${dc[@]}" stop portainer ;;
  install)
    cd "$(dirname "$0")/.."
    [[ -S /var/run/docker.sock ]] || fail 'Docker socket unavailable'
    [[ ! -L $root ]] || fail 'Unexpected installation path'
    if [[ ${2:-} == --install-policy ]]; then
      [[ $(getenforce) == Enforcing ]] || fail 'Expected an enforcing Fedora host'
      [[ $(stat -Lc %C /var/run/docker.sock) == *:container_var_run_t:* ]] || fail 'Unexpected socket type'
      tmp=$(mktemp -d)
      trap 'rm -f "$tmp/varavu_portainer.mod" "$tmp/varavu_portainer.pp"; rmdir "$tmp"' EXIT
      checkmodule -M -m -o "$tmp/varavu_portainer.mod" scripts/varavu_portainer.te
      semodule_package -o "$tmp/varavu_portainer.pp" -m "$tmp/varavu_portainer.mod"
      semodule -i "$tmp/varavu_portainer.pp"
    fi
    modules=$(semodule -l)
    grep -qE '^varavu_portainer([[:space:]]|$)' <<<"$modules" ||
      fail 'Dedicated Portainer policy missing. Run ./scripts/setup.sh --portainer-policy to opt in.'
    install -d -m 0755 "$root"
    install -m 0644 compose.portainer.yml "$root/"
    install -m 0755 scripts/portainer.sh "$root/"
    "${dc[@]}" config -q
    "${dc[@]}" up -d
    for i in {1..30}; do
      if local_ready 2>/dev/null; then
        [[ $(docker inspect -f '{{.ProcessLabel}}' varavu-portainer) == *:varavu_portainer_t:* ]] ||
          fail 'Unexpected Portainer process label'
        echo 'Local Portainer is ready at https://127.0.0.1:9443'
        exit 0
      fi
      sleep 1
    done
    docker logs --tail 4 varavu-portainer 2>&1 | grep -E 'failed validating flags|invalid trusted origin' >&2 || true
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
  *) fail 'Usage: sudo ./scripts/portainer.sh install|start|pause|connect|status|disconnect|restart|stop' ;;
esac
