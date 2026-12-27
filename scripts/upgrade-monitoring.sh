#!/usr/bin/env bash
# Upgrade an existing encrypted installation without restarting the app.
set -euo pipefail
umask 077
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin
unset DOCKER_CONTEXT DOCKER_HOST
src=$(cd "$(dirname "$0")/.." && pwd -P)
cd /opt/varavu-compose
(( EUID == 0 )) && systemctl is-active --quiet varavu && [[ -s /run/varavu/live.json ]] || {
  echo 'Start the encrypted Compose installation first and run with sudo.' >&2; exit 1;
}
exec 9>/run/varavu-migration.lock
flock -n 9
test -s /run/varavu-laptop-metrics/host.prom
test -s /run/varavu-laptop-metrics/website.prom
config=/run/varavu/metrics/prometheus.yml
encrypted=/etc/varavu/metrics.prometheus.yml.cred
tmp=$(mktemp -d /run/varavu/monitoring.XXXXXXXX)
trap 'rm -f "$tmp"/{original,next,encrypted}; rmdir "$tmp"' EXIT
cp "$config" "$tmp/original"
python3 -I - "$src" "$config" > "$tmp/next" <<'PY'
import sys,yaml,runpy
from pathlib import Path
src=Path(sys.argv[1])
cfg=yaml.safe_load(open(sys.argv[2]))
render=runpy.run_path(str(src/'observability/prometheus/render-cloud.py'))['render']
jobs=render('https://example.grafana.net/api/prom/push','1')['scrape_configs']
cfg['scrape_configs']=[j for j in cfg['scrape_configs'] if j['job_name']!='laptop']+[j for j in jobs if j['job_name']=='laptop']
yaml.safe_dump(cfg,sys.stdout,sort_keys=False)
PY
docker exec -i prometheus promtool check config --syntax-only /dev/stdin < "$tmp/next"
systemd-creds encrypt --with-key=host --name=metrics.prometheus.yml "$tmp/next" "$tmp/encrypted"
install -m644 "$src/compose.monitoring.yml" .
install -m644 "$src/scripts/container-metrics.py" scripts/
install -m755 "$src/scripts/runtime.sh" scripts/
install -m644 "$src/k8s/finance-deployment.py" k8s/
install -m644 "$src"/scripts/varavu-sampler.{service,timer} /etc/systemd/system/
systemctl daemon-reload
scripts/runtime.sh monitor
systemctl enable --now varavu-sampler.timer
systemctl start varavu-sampler.service
reload() {
  cat "$1" > "$config"  # Preserve the inode of Docker's file bind mount.
  docker kill --signal HUP prometheus >/dev/null
}
reload "$tmp/next"
for attempt in {1..25}; do
  if curl -fsSG http://127.0.0.1:9090/api/v1/query --data-urlencode 'query=count(varavu_container_up and on() (up{job="laptop"} == 1))' |
    python3 -I -c 'import json,sys; sys.exit(not any(float(i["value"][1])>=15 for i in json.load(sys.stdin)["data"]["result"]))'; then
    install -m600 "$tmp/encrypted" "$encrypted.new"
    mv -f "$encrypted.new" "$encrypted"
    echo 'Host metrics and Compose sampler online.'
    exit 0
  fi
  sleep 3
done
reload "$tmp/original"
echo 'Metrics check failed. Restored previous scrape configuration.' >&2
exit 1
