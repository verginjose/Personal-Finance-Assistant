#!/usr/bin/env bash
set -euo pipefail
cd "$HOME/varavu"
sudo install -d -m755 /opt/varavu-oci /var/lib/varavu-oci-metrics
sudo install -d -m700 /etc/varavu-oci /var/lib/varavu-oci-logs
sudo install -m600 integrations/compose-loki /etc/varavu-oci/compose-loki
sudo install -m644 monitor/*.py /opt/varavu-oci/
sudo sed -i "s/'runtime':'compose'/'runtime':'oci'/" /opt/varavu-oci/compose-loki.py
sudo install -m644 monitor/varavu-oci.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now varavu-oci.timer
sudo docker compose up -d --no-deps oci-host >/tmp/varavu-oci-host.log 2>&1 || { tail /tmp/varavu-oci-host.log; exit 1; }
python3 - <<'PY'
import yaml
from pathlib import Path
path=Path('integrations/oci.yml')
cfg=yaml.safe_load(path.read_text())
if not any(j['job_name']=='oci-host' for j in cfg['scrape_configs']):
    cfg['scrape_configs'].append({'job_name':'oci-host','static_configs':[{'targets':['oci-host:9100']}],
    'metric_relabel_configs':[{'source_labels':['__name__'],'action':'keep','regex':'varavu_.*|node_cpu_seconds_total|node_load1|node_memory_(MemTotal|MemAvailable|SwapTotal|SwapFree)_bytes'}]})
    path.write_text(yaml.safe_dump(cfg))
PY
sudo docker exec prometheus promtool check config /etc/prometheus/prometheus.yml
sudo docker kill --signal HUP prometheus
