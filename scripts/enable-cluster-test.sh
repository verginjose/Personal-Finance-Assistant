#!/usr/bin/env bash
# Stage the Compose test while K3s still owns the synthetic account secret.
set -euo pipefail
if (( EUID != 0 )); then exec sudo "$0" "$@"; fi
umask 077
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin
export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
unset DOCKER_CONTEXT DOCKER_HOST
cd "$(dirname "$0")/.."
app=/opt/varavu-compose
etc=/etc/varavu
dest=/usr/local/lib/varavu-cluster-test
config=metrics.prometheus.yml
systemctl is-active --quiet k3s && ! systemctl is-active --quiet varavu || {
  echo 'Run while K3s is active and Varavu Compose is stopped.' >&2; exit 1;
}
[[ -s $etc/$config.cred && -d $app/scripts ]] || { echo 'Missing prepared Compose installation.' >&2; exit 1; }
exec 9>/run/varavu-migration.lock
flock -n 9 || exit 1
tmp=$(mktemp -d "$etc"/.cluster-test.XXXXXXXX)
trap 'rm -f "$tmp"/{seed,config}; rmdir "$tmp"' EXIT
kubectl -n pfa get secret synthetic-credentials -o 'jsonpath={.data.seed}' |
  python3 -I -c 'import base64,sys
seed=base64.b64decode(sys.stdin.read(),validate=True)
if not seed: raise SystemExit("Empty synthetic seed")
sys.stdout.buffer.write(seed)' |
  systemd-creds encrypt --with-key=host --name=cluster-test-seed - "$tmp/seed"
# Keep the current remote-write credentials and all unrelated scrape settings.
systemd-creds decrypt --name="$config" "$etc/$config.cred" - |
  python3 -IB -c 'import runpy,sys,yaml
cfg=yaml.safe_load(sys.stdin)
job, = (j for j in cfg["scrape_configs"] if j["job_name"]=="laptop")
runpy.run_path("observability/prometheus/render-cloud.py")["cluster_test_metrics"](job["metric_relabel_configs"])
yaml.safe_dump(cfg,sys.stdout,sort_keys=False)' |
  systemd-creds encrypt --with-key=host --name="$config" - "$tmp/config"
install -d -m755 "$dest" "$dest/receipts"
install -m644 k8s/cluster-test/{check.py,routes.txt,receipt.png} "$dest/"
install -m644 scripts/cluster-test-runner.py "$dest/runner.py"
install -m644 requests/large-receipt-image-dataset-SRD/*.jpg "$dest/receipts/"
install -m644 scripts/runtime_spec.py "$app/scripts/"
install -m644 scripts/container-metrics.py "$app/scripts/"
install -m644 observability/prometheus/render-cloud.py "$app/observability/prometheus/"
install -m644 scripts/systemd/varavu-cluster-test.{service,timer} /etc/systemd/system/
mv "$tmp/seed" "$etc/cluster-test-seed.cred"
mv "$tmp/config" "$etc/$config.cred"
systemctl daemon-reload
systemctl enable varavu-cluster-test.timer
echo 'Cluster Test staged. The timer starts with Varavu Compose.'
